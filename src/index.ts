import { collectPm2Processes } from "./collectors/pm2.js";
import { collectSystemMetrics } from "./collectors/system.js";
import { collectNginxTraffic } from "./collectors/nginx.js";
import { collectFail2BanBans } from "./collectors/fail2ban.js";
import {
  claimCommand,
  sendCommandProgress,
  sendCommandResult,
  sendHeartbeat,
  type AgentCommand,
  type CommandResultMetadata,
} from "./core/api.js";
import { config } from "./core/config.js";
import { agentRunsCommands } from "./core/mode.js";
import { AGENT_VERSION } from "./version.js";
import {
  CommandCancelledError,
  executeCommand,
} from "./core/commands.js";
import { reconcileGlobalFirewall } from "./core/firewall.js";

let stopping = false;

async function delay(milliseconds: number) {
  const until = Date.now() + milliseconds;
  while (!stopping && Date.now() < until) {
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(1_000, until - Date.now())),
    );
  }
}

async function heartbeat() {
  const [system, processes, applicationTraffic, firewallBans] = await Promise.all([
    collectSystemMetrics(),
    collectPm2Processes(),
    agentRunsCommands(config.LH_AGENT_MODE)
      ? collectNginxTraffic()
      : Promise.resolve([]),
    collectFail2BanBans(),
  ]);
  const response = await sendHeartbeat({
    agentVersion: AGENT_VERSION,
    mode: config.LH_AGENT_MODE,
    sentAt: new Date().toISOString(),
    system,
    processes,
    applicationTraffic,
    firewallBans,
  });
  if (response.firewallPolicy) {
    // The heartbeat has landed; a firewall problem must not be reported as a failed heartbeat.
    try {
      await reconcileGlobalFirewall(response.firewallPolicy);
    } catch (error) {
      console.error(
        `${new Date().toISOString()} firewall reconcile failed`,
        error instanceof Error ? error.message : error,
      );
    }
  }
}

async function execute(command: AgentCommand) {
  let succeeded = false;
  let cancelled = false;
  let output = "";
  let metadata: CommandResultMetadata | undefined;
  let bufferedOutput = "";
  let progressQueue = Promise.resolve();
  const controller = new AbortController();

  function queueProgress(force = false) {
    if (!force && !bufferedOutput) return;
    const chunk = bufferedOutput.slice(0, 65_536);
    bufferedOutput = bufferedOutput.slice(chunk.length);
    progressQueue = progressQueue
      .then(async () => {
        const response = await sendCommandProgress(
          command.id,
          command.leaseToken,
          chunk,
        );
        if (response.cancelRequested) controller.abort();
      })
      .catch((error) => {
        console.error(
          `${new Date().toISOString()} command progress failed`,
          error instanceof Error ? error.message : error,
        );
      });
    if (bufferedOutput) queueProgress();
  }

  const progressTimer = setInterval(() => queueProgress(true), 1_000);
  try {
    const result = await executeCommand(command, {
      signal: controller.signal,
      buildTimeoutMs: config.LH_BUILD_TIMEOUT_MS,
      onOutput(chunk) {
        bufferedOutput = `${bufferedOutput}${chunk}`;
        if (bufferedOutput.length >= 32_768) queueProgress();
      },
    });
    output = result.output;
    metadata = result.metadata;
    succeeded = true;
  } catch (error) {
    cancelled = error instanceof CommandCancelledError;
    output = cancelled
      ? "Cancellation requested; the active process was terminated."
      : error instanceof Error
        ? error.message
        : String(error);
  } finally {
    clearInterval(progressTimer);
    queueProgress(true);
    await progressQueue;
  }
  await sendCommandResult(
    command.id,
    command.leaseToken,
    succeeded,
    output,
    metadata,
    cancelled,
  );
  console.log(
    `${new Date().toISOString()} command ${command.id} ${
      succeeded ? "succeeded" : "failed"
    }`,
  );
}

async function heartbeatLoop() {
  while (!stopping) {
    const started = Date.now();
    try {
      await heartbeat();
      console.log(`${new Date().toISOString()} heartbeat sent`);
    } catch (error) {
      console.error(
        `${new Date().toISOString()} heartbeat failed`,
        error instanceof Error ? error.message : error,
      );
    }
    await delay(
      Math.max(
        1_000,
        config.LH_HEARTBEAT_INTERVAL_MS - (Date.now() - started),
      ),
    );
  }
}

const runningCommands = new Set<Promise<void>>();
let slotFreed: (() => void) | null = null;

function startCommand(command: AgentCommand) {
  const running = execute(command)
    .catch((error) => {
      console.error(
        `${new Date().toISOString()} command ${command.id} result failed`,
        error instanceof Error ? error.message : error,
      );
    })
    .finally(() => {
      runningCommands.delete(running);
      slotFreed?.();
    });
  runningCommands.add(running);
}

async function waitForFreeSlot() {
  while (!stopping && runningCommands.size >= config.LH_AGENT_CONCURRENCY) {
    await new Promise<void>((resolve) => {
      slotFreed = resolve;
      setTimeout(resolve, 1_000);
    });
    slotFreed = null;
  }
}

// Claims one command at a time while a slot is free, so the poll rate stays
// the same as a single worker; up to LH_AGENT_CONCURRENCY commands run at once.
async function commandLoop() {
  while (!stopping) {
    await waitForFreeSlot();
    if (stopping) break;
    try {
      const response = await claimCommand();
      if (response.command) {
        console.log(
          `${new Date().toISOString()} command ${response.command.id} (${response.command.type}) started, ${runningCommands.size + 1}/${config.LH_AGENT_CONCURRENCY} slots busy`,
        );
        startCommand(response.command);
        continue;
      }
    } catch (error) {
      console.error(
        `${new Date().toISOString()} command poll failed`,
        error instanceof Error ? error.message : error,
      );
    }
    await delay(config.LH_COMMAND_POLL_INTERVAL_MS);
  }
  // Graceful stop: let running commands finish and report their results.
  await Promise.allSettled([...runningCommands]);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopping = true;
  });
}

console.log(
  `Legacy Hosting Agent ${AGENT_VERSION} started for node ${config.LH_NODE_ID} in ${config.LH_AGENT_MODE} mode (${config.LH_AGENT_CONCURRENCY} command slots)`,
);
await Promise.all([
  heartbeatLoop(),
  ...(agentRunsCommands(config.LH_AGENT_MODE) ? [commandLoop()] : []),
]);
