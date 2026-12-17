import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { promisify } from "node:util";

const exec = promisify(execFile);
const commandEnvironment = { ...process.env, LC_ALL: "C" };
export const globalFirewallComment = "Legacy Hosting global ban";

export type FirewallPolicy = {
  activeIps: string[];
  unbanIps: string[];
};

export type ManagedFirewallRule = {
  number: number;
  ipAddress: string;
};

export function parseManagedFirewallRules(output: string) {
  const rules: ManagedFirewallRule[] = [];
  for (const line of output.split("\n")) {
    if (!line.includes(`# ${globalFirewallComment}`)) continue;
    const number = line.match(/^\[\s*(\d+)\]/)?.[1];
    const rule = line.split("#", 1)[0] ?? "";
    const deny = rule.split("DENY IN", 2)[1]?.trim();
    const ipAddress = deny?.split(/\s+/, 1)[0];
    if (!number || !ipAddress || !isIP(ipAddress)) continue;
    rules.push({ number: Number(number), ipAddress });
  }
  return rules;
}

export function firewallReconciliationPlan(
  status: string,
  activeIps: string[],
) {
  const desired = new Set(activeIps.filter((ipAddress) => isIP(ipAddress)));
  const current = parseManagedFirewallRules(status);
  const kept = new Set<string>();
  const deleteRules: number[] = [];
  for (const rule of current) {
    if (!desired.has(rule.ipAddress) || kept.has(rule.ipAddress))
      deleteRules.push(rule.number);
    else kept.add(rule.ipAddress);
  }
  return {
    deleteRules: deleteRules.sort((left, right) => right - left),
    addIps: [...desired].filter((ipAddress) => !kept.has(ipAddress)).sort(),
  };
}

async function unbanFail2BanAddress(ipAddress: string) {
  if (!isIP(ipAddress)) return;
  try {
    await exec("fail2ban-client", ["set", "sshd", "unbanip", ipAddress], {
      env: commandEnvironment,
      maxBuffer: 1024 * 1024,
    });
  } catch {
    // A node may not have observed this address locally. Global UFW
    // reconciliation below still removes the centrally managed rule.
  }
}

export async function reconcileGlobalFirewall(policy: FirewallPolicy) {
  if (process.platform !== "linux") return;
  if (typeof process.getuid !== "function" || process.getuid() !== 0)
    throw new Error("Global firewall reconciliation requires root privileges");

  for (const ipAddress of new Set(policy.unbanIps)) {
    await unbanFail2BanAddress(ipAddress);
  }

  const { stdout } = await exec("ufw", ["status", "numbered"], {
    env: commandEnvironment,
    maxBuffer: 5 * 1024 * 1024,
  });
  if (firewallInactive(stdout)) {
    if (!inactiveWarningShown)
      console.warn(
        `${new Date().toISOString()} ufw is inactive; global bans are not applied on this node`,
      );
    inactiveWarningShown = true;
    return;
  }
  inactiveWarningShown = false;
  const plan = firewallReconciliationPlan(stdout, policy.activeIps);
  const failures: string[] = [];
  for (const number of plan.deleteRules) {
    try {
      await exec("ufw", ["--force", "delete", String(number)], {
        env: commandEnvironment,
        maxBuffer: 1024 * 1024,
      });
    } catch (error) {
      failures.push(`delete rule ${number}: ${errorText(error)}`);
    }
  }
  let ruleCount = countFirewallRules(stdout) - plan.deleteRules.length;
  for (const ipAddress of plan.addIps) {
    const options = { env: commandEnvironment, maxBuffer: 1024 * 1024 };
    const deny = firewallDenyArguments(ipAddress, ruleCount);
    try {
      try {
        await exec("ufw", deny, options);
      } catch (error) {
        // An IPv6 address cannot be prepended while there are only IPv4 rules.
        if (deny[0] !== "prepend" || !/Invalid position/i.test(errorText(error)))
          throw error;
        await exec("ufw", deny.slice(1), options);
      }
      ruleCount += 1;
    } catch (error) {
      failures.push(`deny ${ipAddress}: ${errorText(error)}`);
    }
  }
  if (failures.length)
    throw new Error(`Global firewall reconciliation incomplete:\n${failures.join("\n")}`);
}

let inactiveWarningShown = false;

function errorText(error: unknown) {
  return error instanceof Error ? error.message.trim() : String(error);
}

export function firewallInactive(status: string) {
  return /^Status:\s*inactive/im.test(status);
}

export function countFirewallRules(status: string) {
  return status.split("\n").filter((line) => /^\[\s*\d+\]/.test(line)).length;
}

/**
 * `ufw insert 1` fails with "Invalid position '1'" when there are no rules yet, so an
 * empty rule list gets a plain deny and otherwise the rule is prepended (ufw >= 0.36).
 */
export function firewallDenyArguments(ipAddress: string, existingRules: number) {
  const rule = ["deny", "from", ipAddress, "to", "any", "comment", globalFirewallComment];
  return existingRules > 0 ? ["prepend", ...rule] : rule;
}
