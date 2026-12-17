import { X509Certificate } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from "node:path";
import { execFile, spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import type { AgentCommand } from "./api.js";

const hostname =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const internalStorageSegment =
  /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
const executableAllowlist = new Set(["npm", "pnpm", "yarn", "bun", "node", "dotnet"]);
const nginxConfigurationDirectory = "/etc/nginx/conf.d";
const letsEncryptLiveDirectory = "/etc/letsencrypt/live";
type ExecutionContext = {
  onOutput?: (chunk: string) => void;
  signal?: AbortSignal;
  /** Limit for one install, build or check step of a deployment. */
  buildTimeoutMs?: number;
};
const executionContext = new AsyncLocalStorage<ExecutionContext>();

export const DEFAULT_BUILD_TIMEOUT_MS = 20 * 60_000;
/** clone/fetch move the whole repository over the network. */
const GIT_NETWORK_TIMEOUT_MS = 10 * 60_000;
const GIT_LOCAL_TIMEOUT_MS = 2 * 60_000;
const PM2_TIMEOUT_MS = 2 * 60_000;
const NGINX_TIMEOUT_MS = 60_000;
const CERTBOT_TIMEOUT_MS = 10 * 60_000;

/** No child process may hang a command slot forever. */
const DEFAULT_TIMEOUTS_MS: Record<string, number> = {
  git: GIT_LOCAL_TIMEOUT_MS,
  pm2: PM2_TIMEOUT_MS,
  nginx: NGINX_TIMEOUT_MS,
  certbot: CERTBOT_TIMEOUT_MS,
};

/**
 * The agent runs several commands at once. Work on node-wide state (the Nginx
 * configuration directory and its reload, certbot, which refuses a second
 * instance, and PM2's saved process list) runs one section at a time.
 * Sections never nest, so the lock cannot deadlock.
 */
let nodeExclusiveTail: Promise<unknown> = Promise.resolve();
export function nodeExclusive<T>(section: () => Promise<T>): Promise<T> {
  const result = nodeExclusiveTail.then(section, section);
  nodeExclusiveTail = result.catch(() => undefined);
  return result;
}

export class CommandCancelledError extends Error {
  constructor() {
    super("Command cancelled");
    this.name = "CommandCancelledError";
  }
}

export type CommandExecutionResult = {
  output: string;
  metadata?: {
    certificateExpiresAt?: string;
    deploymentCommitSha?: string;
  };
};

export function safeStoragePath(value: string) {
  const resolved = normalize(value);
  const parts = resolved.split(sep).filter(Boolean);
  const publicApplication =
    parts.length === 3 &&
    parts[0] === "home" &&
    hostname.test(parts[1]!) &&
    hostname.test(parts[2]!);
  const backgroundApplication =
    parts.length === 4 &&
    parts[0] === "home" &&
    parts[1] === "internal" &&
    internalStorageSegment.test(parts[2]!) &&
    internalStorageSegment.test(parts[3]!);
  if (parse(resolved).root !== sep || (!publicApplication && !backgroundApplication)) {
    throw new Error("Unsafe application storage path");
  }
  return resolved;
}

function safeRepositoryPath(root: string, value: string) {
  if (
    !value ||
    value.includes("\0") ||
    value.startsWith("/") ||
    value.startsWith("\\") ||
    value.split(/[\\/]+/).includes("..")
  ) {
    throw new Error("Unsafe repository-relative path");
  }
  const resolved = join(root, value);
  if (relative(root, resolved).startsWith(".."))
    throw new Error("Unsafe repository-relative path");
  return resolved;
}

function safeProcessName(value: string) {
  if (!/^[A-Za-z0-9_.-]{2,120}$/.test(value))
    throw new Error("Unsafe PM2 process name");
  return value;
}

function safeHostname(value: string | null) {
  if (!value || !hostname.test(value)) throw new Error("Unsafe hostname");
  return value;
}

function requireRootLinux() {
  if (process.platform !== "linux")
    throw new Error("Proxy and certificate commands require Linux");
  if (typeof process.getuid !== "function" || process.getuid() !== 0)
    throw new Error("Proxy and certificate commands require root privileges");
}

function safeRuntimeCommand(command: { command: string; args: string[] }) {
  if (!executableAllowlist.has(command.command))
    throw new Error(`Runtime executable ${command.command} is not allowed`);
  if (
    command.args.length > 30 ||
    command.args.some(
      (argument) => argument.includes("\0") || argument.length > 500,
    )
  ) {
    throw new Error("Runtime arguments are invalid");
  }
  return command;
}

async function exists(path: string) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function pathInformation(path: string) {
  try {
    return await lstat(path);
  } catch {
    return null;
  }
}

type PendingPersistentFile = {
  source: string;
  target: string;
  path: string;
};

async function capturePersistentFiles(
  storagePath: string,
  paths: NonNullable<AgentCommand["application"]>["persistentPaths"],
) {
  if (!paths.length || !(await exists(storagePath))) return;
  const persistentRoot = join(
    dirname(storagePath),
    `.lh-persistent-${storagePath.split(sep).at(-1)}`,
  );
  await mkdir(persistentRoot, { recursive: true });
  for (const item of paths.filter((candidate) => candidate.type === "file")) {
    const source = safeRepositoryPath(storagePath, item.path);
    const target = safeRepositoryPath(persistentRoot, item.path);
    const sourceInformation = await pathInformation(source);
    if (
      sourceInformation &&
      !sourceInformation.isSymbolicLink() &&
      !(await exists(target))
    ) {
      await mkdir(dirname(target), { recursive: true });
      await rename(source, target);
    }
  }
}

export async function configurePersistentPaths(
  storagePath: string,
  paths: NonNullable<AgentCommand["application"]>["persistentPaths"],
) {
  if (!paths.length)
    return { output: "", pendingFiles: [] as PendingPersistentFile[] };
  const persistentRoot = join(
    dirname(storagePath),
    `.lh-persistent-${storagePath.split(sep).at(-1)}`,
  );
  await mkdir(persistentRoot, { recursive: true });
  let output = "";
  const pendingFiles: PendingPersistentFile[] = [];
  for (const item of paths) {
    const source = safeRepositoryPath(storagePath, item.path);
    const target = safeRepositoryPath(persistentRoot, item.path);
    await mkdir(dirname(source), { recursive: true });
    await mkdir(dirname(target), { recursive: true });
    const sourceInformation = await pathInformation(source);
    let targetInformation = await pathInformation(target);
    if (sourceInformation?.isSymbolicLink()) await rm(source, { force: true });
    else if (sourceInformation && !targetInformation) {
      await rename(source, target);
      targetInformation = await pathInformation(target);
    } else if (sourceInformation)
      await rm(source, { recursive: true, force: true });
    if (item.type === "directory") {
      await mkdir(target, { recursive: true });
      await symlink(target, source, "dir");
      output += `\nPersistent directory: ${item.path}`;
    } else if (targetInformation) {
      await symlink(target, source, "file");
      output += `\nPersistent file: ${item.path}`;
    } else {
      pendingFiles.push({ source, target, path: item.path });
      output += `\nPersistent file awaiting first creation: ${item.path}`;
    }
  }
  return { output, pendingFiles };
}

export async function finalizePersistentFiles(
  files: PendingPersistentFile[],
  timeoutMs = 10_000,
) {
  const pending = [...files];
  const deadline = Date.now() + timeoutMs;
  let output = "";
  while (pending.length && Date.now() < deadline) {
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const item = pending[index]!;
      const sourceInformation = await pathInformation(item.source);
      if (!sourceInformation || sourceInformation.isSymbolicLink()) continue;
      await mkdir(dirname(item.target), { recursive: true });
      if (await exists(item.target)) await rm(item.source, { force: true });
      else await rename(item.source, item.target);
      await symlink(item.target, item.source, "file");
      output += `\nPersistent file initialized: ${item.path}`;
      pending.splice(index, 1);
    }
    if (pending.length)
      await new Promise((resolve) => setTimeout(resolve, 100));
  }
  for (const item of pending)
    output += `\nPersistent file has not been created yet: ${item.path}`;
  return output;
}

/**
 * Variables PM2 puts into the environment of every process it runs (see PM2's
 * Common.safeExtend). The agent itself runs under PM2, so its environment has them.
 */
const pm2ProcessVariables = new Set([
  "name", "version", "exec_mode", "env", "args", "pm_cwd", "exec_interpreter",
  "pm_exec_path", "node_args", "pm_out_log_path", "pm_err_log_path", "pm_pid_path",
  "pm_id", "pm_uptime", "status", "created_at", "windowsHide", "username",
  "merge_logs", "kill_retry_time", "prev_restart_delay", "instance_var",
  "unstable_restarts", "unstable_restart", "restart_time", "pmx_module", "command",
  "watch", "filter_env", "versioning", "vizion", "vizion_running", "vizion_runing",
  "MODULE_DEBUG", "pmx", "instances", "automation", "autostart", "autorestart",
  "stop_exit_codes", "treekill", "exit_code", "unique_id", "km_link",
  "NODE_APP_INSTANCE", "PM2_USAGE", "PM2_JSON_PROCESSING", "PM2_PROGRAMMATIC",
  "max_memory_restart", "kill_timeout", "restart_delay", "time", "out_file",
  "error_file", "pid_file", "cwd", "script", "interpreter", "namespace",
]);

// The agent's own credentials (LH_AGENT_TOKEN etc.) and its PM2 identity must never reach
// customer installs, builds or processes: `pm2 start` copies the caller's environment into
// the app. PM2 only filters its own variables when pm_id is present, so without this the
// app inherits the agent's pm_exec_path, pm_cwd and log files and PM2 starts the agent.
export function commandBaseEnvironment(source: NodeJS.ProcessEnv = process.env) {
  const environment: NodeJS.ProcessEnv = {};
  const ownProcessName = source.name;
  for (const [key, value] of Object.entries(source)) {
    if (/^LH_/i.test(key)) continue;
    if (/^(pm_|axm_|pmx_)/i.test(key)) continue;
    if (/^PM2_/.test(key) && key !== "PM2_HOME") continue;
    if (ownProcessName && key === ownProcessName) continue;
    if (pm2ProcessVariables.has(key)) continue;
    environment[key] = value;
  }
  return environment;
}

export function pm2Home(source: NodeJS.ProcessEnv = process.env) {
  return source.PM2_HOME || join(source.HOME || homedir(), ".pm2");
}

/** Arguments for `pm2 start`, with script, cwd, name, logs and pid file set for the app. */
export function pm2StartArguments(
  processName: string,
  start: { command: string; args: string[] },
  workingDirectory: string,
  options: { instances: number; restartDelayMs: number; home: string },
) {
  return [
    "start",
    start.command,
    "--name",
    processName,
    "--cwd",
    workingDirectory,
    "--output",
    join(options.home, "logs", `${processName}-out.log`),
    "--error",
    join(options.home, "logs", `${processName}-error.log`),
    "--pid",
    join(options.home, "pids", `${processName}.pid`),
    "--instances",
    String(options.instances),
    "--restart-delay",
    String(options.restartDelayMs),
    "--",
    ...start.args,
  ];
}

type Pm2ProcessDescription = {
  name?: string;
  pm2_env?: {
    pm_exec_path?: string;
    pm_cwd?: string;
    pm_out_log_path?: string;
    pm_err_log_path?: string;
  };
};

function isInside(root: string, candidate: string) {
  const path = relative(resolve(root), resolve(candidate));
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

/**
 * After `pm2 start`, the app must run from its own directory and must not be a copy of the
 * agent (its script, its directory or its log files). Returns the problems found.
 */
export function startedProcessProblems(
  processName: string,
  storagePath: string,
  list: Pm2ProcessDescription[],
  agent: { root: string; outLog?: string; errorLog?: string },
) {
  const matches = list.filter((item) => item.name === processName);
  if (!matches.length) return [`${processName} is not in the PM2 process list`];
  const problems: string[] = [];
  for (const item of matches) {
    const environment = item.pm2_env ?? {};
    const script = environment.pm_exec_path ?? "";
    const cwd = environment.pm_cwd ?? "";
    if (!cwd || !isInside(storagePath, cwd))
      problems.push(`${processName} runs in ${cwd || "an unknown directory"}, outside ${storagePath}`);
    if (!script || isInside(agent.root, script))
      problems.push(`${processName} runs the agent's script ${script || "(unknown)"}`);
    for (const log of [environment.pm_out_log_path, environment.pm_err_log_path])
      if (log && (log === agent.outLog || log === agent.errorLog))
        problems.push(`${processName} writes to the agent's log ${log}`);
  }
  return problems;
}

function agentInstallRoot() {
  const script = process.argv[1];
  return script ? dirname(dirname(resolve(script))) : process.cwd();
}

/** PM2 may print notices around the JSON; take the line that is the process list. */
export function parsePm2ProcessList(stdout: string) {
  for (const line of stdout.split("\n").reverse()) {
    const text = line.trim();
    if (!text.startsWith("[")) continue;
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed as Pm2ProcessDescription[];
    } catch {
      // A notice such as "[PM2] ..." is not the list.
    }
  }
  throw new Error("PM2 did not return a process list");
}

// `pm2 jlist` holds every app's environment, secrets included: read it without adding
// anything to the command output that is stored and shown to the team.
function readPm2ProcessList() {
  return new Promise<Pm2ProcessDescription[]>((resolveList, reject) => {
    execFile(
      "pm2",
      ["jlist"],
      {
        env: commandBaseEnvironment(),
        maxBuffer: 64 * 1024 * 1024,
        timeout: PM2_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) reject(new Error(`pm2 jlist failed (exit ${String(error.code ?? "?")})`));
        else {
          try {
            resolveList(parsePm2ProcessList(stdout));
          } catch (parseError) {
            reject(parseError);
          }
        }
      },
    );
  });
}

async function verifyStartedProcesses(processNames: string[], storagePath: string) {
  const list = await readPm2ProcessList();
  const problems = processNames.flatMap((name) =>
    startedProcessProblems(name, storagePath, list, {
      root: agentInstallRoot(),
      outLog: process.env.pm_out_log_path,
      errorLog: process.env.pm_err_log_path,
    }),
  );
  if (problems.length) {
    for (const name of processNames)
      await run("pm2", ["delete", name], { allowFailure: true });
    throw new Error(`Started processes failed verification:\n${problems.join("\n")}`);
  }
  return `\nVerified ${processNames.length} process(es) run from ${storagePath}.\n`;
}

async function run(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    allowFailure?: boolean;
    timeoutMs?: number;
  } = {},
) {
  return new Promise<string>((resolve, reject) => {
    const context = executionContext.getStore();
    if (context?.signal?.aborted) {
      reject(new CommandCancelledError());
      return;
    }
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...commandBaseEnvironment(), ...options.env },
      shell: false,
      windowsHide: true,
    });
    let output = "";
    let timedOut = false;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      child.kill("SIGKILL");
    };
    context?.signal?.addEventListener("abort", cancel, { once: true });
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUTS_MS[command];
    const timeout = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, timeoutMs)
      : null;
    const append = (chunk: Buffer) => {
      const text = chunk.toString();
      output = `${output}${text}`.slice(-180_000);
      context?.onOutput?.(text);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", reject);
    child.on("close", (code) => {
      if (timeout) clearTimeout(timeout);
      context?.signal?.removeEventListener("abort", cancel);
      if (cancelled) {
        reject(new CommandCancelledError());
        return;
      }
      if (timedOut) {
        reject(
          new Error(
            `${command} timed out after ${Math.round((timeoutMs ?? 0) / 1000)}s\n${output}`,
          ),
        );
        return;
      }
      if (code === 0 || options.allowFailure) resolve(output);
      else reject(new Error(`${command} exited with code ${code}\n${output}`));
    });
  });
}

async function withGitCredentials<T>(
  token: string,
  action: (environment: NodeJS.ProcessEnv) => Promise<T>,
) {
  const directory = await mkdtemp(join(tmpdir(), "lh-git-"));
  const askPass = join(directory, "askpass.sh");
  await writeFile(
    askPass,
    '#!/bin/sh\ncase "$1" in\n  *Username*) printf "%s\\n" "x-access-token" ;;\n  *Password*) printf "%s\\n" "$LH_GITHUB_TOKEN" ;;\nesac\n',
    { mode: 0o700 },
  );
  await chmod(askPass, 0o700);
  try {
    return await action({
      GIT_ASKPASS: askPass,
      GIT_TERMINAL_PROMPT: "0",
      LH_GITHUB_TOKEN: token,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function withCloudflareCredentials<T>(
  token: string,
  action: (credentialsPath: string) => Promise<T>,
) {
  if (!token || token.length > 4096 || /[\r\n\0]/.test(token))
    throw new Error("Invalid Cloudflare access token");
  const directory = await mkdtemp(join(tmpdir(), "lh-cloudflare-"));
  const credentialsPath = join(directory, "cloudflare.ini");
  await writeFile(
    credentialsPath,
    `dns_cloudflare_api_token = ${token}\n`,
    { mode: 0o600 },
  );
  await chmod(credentialsPath, 0o600);
  try {
    return await action(credentialsPath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

type ProxyRoute = { prefix: string; port: number; processName: string };

function normalizedRoutePrefix(value: string) {
  const withoutWildcard = value.endsWith("*") ? value.slice(0, -1) : value;
  const normalized = withoutWildcard.replace(/\/+$/, "") || "/";
  if (!/^\/[A-Za-z0-9._~!$&'()+,;=:@%/-]*$/.test(normalized))
    throw new Error("Invalid proxy route prefix");
  return normalized;
}

function proxyLocation(prefix: string, port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid application port");
  const settings = `
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_cache_bypass 1;
        proxy_no_cache 1;
        proxy_connect_timeout 60s;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;`;
  if (prefix === "/") return `    location / {${settings}\n    }`;
  return `    location = ${prefix} {${settings}\n    }

    location ^~ ${prefix}/ {${settings}\n    }`;
}

export function nginxConfiguration(host: string, routes: ProxyRoute[]) {
  if (!routes.length) throw new Error("At least one proxy route is required");
  const locations = routes
    .map((route) => ({
      ...route,
      prefix: normalizedRoutePrefix(route.prefix),
    }))
    .sort((left, right) => right.prefix.length - left.prefix.length)
    .map((route) => proxyLocation(route.prefix, route.port))
    .join("\n\n");
  return `# Managed by Legacy Hosting. Local changes will be overwritten.
server {
    listen 80;
    listen [::]:80;
    server_name ${host};

    location / {
        return 301 https://$host$request_uri;
    }
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
    server_name ${host};

    ssl_certificate ${letsEncryptLiveDirectory}/${host}/fullchain.pem;
    ssl_certificate_key ${letsEncryptLiveDirectory}/${host}/privkey.pem;

    client_max_body_size 100m;
    access_log /var/log/nginx/lh-${host}.access.log combined;

${locations}
}
`;
}

function installNginxConfiguration(
  host: string,
  routes: ProxyRoute[],
  commandId: string,
) {
  return nodeExclusive(() =>
    installNginxConfigurationNow(host, routes, commandId),
  );
}

async function installNginxConfigurationNow(
  host: string,
  routes: ProxyRoute[],
  commandId: string,
) {
  const target = join(nginxConfigurationDirectory, `lh-${host}.conf`);
  const temporary = join(
    nginxConfigurationDirectory,
    `.lh-${host}-${commandId}.tmp`,
  );
  const previous = (await exists(target)) ? await readFile(target) : null;
  await writeFile(temporary, nginxConfiguration(host, routes), { mode: 0o644 });
  await rename(temporary, target);
  try {
    const tested = await run("nginx", ["-t"], { timeoutMs: NGINX_TIMEOUT_MS });
    const reloaded = await run("nginx", ["-s", "reload"], { timeoutMs: NGINX_TIMEOUT_MS });
    return `${tested}${reloaded}`;
  } catch (error) {
    if (previous) await writeFile(target, previous, { mode: 0o644 });
    else await rm(target, { force: true });
    await run("nginx", ["-t"], { allowFailure: true, timeoutMs: NGINX_TIMEOUT_MS });
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

function removeNginxConfiguration(host: string) {
  return nodeExclusive(() => removeNginxConfigurationNow(host));
}

async function removeNginxConfigurationNow(host: string) {
  const target = join(nginxConfigurationDirectory, `lh-${host}.conf`);
  if (!(await exists(target))) return "";
  const previous = await readFile(target);
  await rm(target);
  try {
    const tested = await run("nginx", ["-t"], { timeoutMs: NGINX_TIMEOUT_MS });
    const reloaded = await run("nginx", ["-s", "reload"], { timeoutMs: NGINX_TIMEOUT_MS });
    return `${tested}${reloaded}`;
  } catch (error) {
    await writeFile(target, previous, { mode: 0o644 });
    await run("nginx", ["-t"], { allowFailure: true, timeoutMs: NGINX_TIMEOUT_MS });
    throw error;
  }
}

async function certificateExpiration(host: string) {
  const certificatePath = join(
    letsEncryptLiveDirectory,
    host,
    "fullchain.pem",
  );
  const certificate = new X509Certificate(await readFile(certificatePath));
  const expiration = new Date(certificate.validTo);
  if (Number.isNaN(expiration.getTime()))
    throw new Error("Could not read certificate expiration");
  return expiration.toISOString();
}

async function configureProxy(
  command: AgentCommand,
): Promise<CommandExecutionResult> {
  requireRootLinux();
  const application = command.application;
  if (!application?.tls)
    throw new Error("Proxy command is missing TLS credentials");
  const host = safeHostname(command.payload.hostname ?? application.hostname);
  const rootDomain = safeHostname(
    command.payload.rootDomain ?? application.rootDomain,
  );
  if (host !== rootDomain && !host.endsWith(`.${rootDomain}`))
    throw new Error("Hostname is outside its configured root domain");
  const email = application.tls.acmeEmail;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new Error("Invalid ACME account email");

  const logFields = {
    commandId: command.id,
    commandType: command.type,
    domainId: command.payload.domainId ?? null,
    hostname: host,
  };
  certificateLog("certificate.issuance_started", logFields);
  // certbot's dns-cloudflare plugin creates the _acme-challenge TXT record,
  // waits for propagation, lets the ACME server validate and removes it.
  certificateLog("certificate.dns_challenge_requested", {
    ...logFields,
    challenge: "dns-01",
    provider: "cloudflare",
  });
  let output: string;
  try {
    output = await withCloudflareCredentials(
    application.tls.cloudflareToken,
    (credentialsPath) =>
      nodeExclusive(() => run("certbot", [
        "certonly",
        "--non-interactive",
        "--agree-tos",
        "--email",
        email,
        "--dns-cloudflare",
        "--dns-cloudflare-credentials",
        credentialsPath,
        "--dns-cloudflare-propagation-seconds",
        "30",
        "--cert-name",
        host,
        "-d",
        host,
        "--keep-until-expiring",
      ], { timeoutMs: CERTBOT_TIMEOUT_MS })),
    );
  } catch (error) {
    certificateLog("certificate.acme_failed", {
      ...logFields,
      errorType: "certbot",
      message:
        error instanceof Error ? error.message.slice(0, 500) : "certbot failed",
    });
    throw error;
  }
  certificateLog("certificate.acme_challenge_completed", logFields);
  output += await installNginxConfiguration(
    host,
    command.payload.routes ?? [
      {
        prefix: "/",
        port: application.internalPort,
        processName: application.processName,
      },
    ],
    command.id,
  );
  const certificateExpiresAt = await certificateExpiration(host);
  certificateLog("certificate.issued", { ...logFields, certificateExpiresAt });
  return {
    output,
    metadata: { certificateExpiresAt },
  };
}

/** One JSON line per certificate stage in the agent's PM2 log. No secrets. */
function certificateLog(event: string, fields: Record<string, unknown>) {
  console.log(
    JSON.stringify({
      time: new Date().toISOString(),
      level: event.endsWith("_failed") ? "error" : "info",
      event,
      ...fields,
    }),
  );
}

type ApplicationConfiguration = NonNullable<AgentCommand["application"]>;
type ApplicationProcess = ApplicationConfiguration["processes"][number];

function configuredProcesses(application: ApplicationConfiguration) {
  if (application.processes.length) return application.processes;
  if (!application.runtime?.start)
    throw new Error("Application has no process start configuration");
  return [
    {
      id: application.id,
      name: "web",
      processName: application.processName,
      type: "web" as const,
      workingDirectory: ".",
      start: application.runtime.start,
      internalPort: application.internalPort,
      primary: true,
      public: true,
      routes: ["/"],
      enabled: true,
      startOrder: 0,
      instances: 1,
      restartDelayMs: 1000,
      inheritEnvironment: true,
      healthPath: "/health",
      hostVariable: null,
      portVariable: null,
      environment: {},
      hostname: application.hostname,
      rootDomain: application.rootDomain,
    },
  ];
}

export function environmentForProcess(
  application: ApplicationConfiguration,
  process: ApplicationProcess,
) {
  const generated = application.generatedEnvironment ?? {};
  const environment = process.inheritEnvironment
    ? { ...application.environment, ...generated }
    : { ...generated };
  delete environment.PORT;
  Object.assign(environment, process.environment);
  delete environment.PORT;
  if (process.internalPort) environment.PORT = String(process.internalPort);
  return environment;
}

async function writePersistentFile(command: AgentCommand) {
  const application = command.application;
  const path = command.payload.path;
  const content = command.payload.content;
  if (!application || typeof path !== "string" || typeof content !== "string")
    throw new Error("Persistent file command is incomplete");
  if (Buffer.byteLength(content, "utf8") > 65_536)
    throw new Error("Persistent file content is too large");
  if (
    !application.persistentPaths.some(
      (item) => item.type === "file" && item.path === path,
    )
  )
    throw new Error("Persistent file is not configured for this application");

  const storagePath = safeStoragePath(application.storagePath);
  const persistentRoot = join(
    dirname(storagePath),
    `.lh-persistent-${storagePath.split(sep).at(-1)}`,
  );
  const target = safeRepositoryPath(persistentRoot, path);
  const temporary = `${target}.lh-${command.id}`;
  const targetInformation = await pathInformation(target);
  if (
    targetInformation &&
    (targetInformation.isDirectory() || targetInformation.isSymbolicLink())
  )
    throw new Error("Persistent file target is not a regular file");

  await mkdir(dirname(target), { recursive: true });
  let output = "";
  if (targetInformation) {
    const backup = `${target}.backup-${Date.now()}`;
    await copyFile(target, backup);
    await chmod(backup, 0o600);
    output += "Previous persistent file backed up.\n";
  }
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(temporary, 0o600);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  const configured = await configurePersistentPaths(
    storagePath,
    application.persistentPaths,
  );
  output += `Persistent secret file initialized: ${path}`;
  output += configured.output;

  if (command.payload.restartProcesses) {
    for (const process of configuredProcesses(application).filter(
      (candidate) => candidate.enabled,
    )) {
      output += await run(
        "pm2",
        ["restart", safeProcessName(process.processName), "--update-env"],
        { env: environmentForProcess(application, process) },
      );
    }
    output += "\nApplication processes restarted.";
  }
  return output;
}

async function deploy(command: AgentCommand) {
  const application = command.application;
  if (
    !application?.repository ||
    !application.branch ||
    !application.runtime ||
    !application.github
  ) {
    throw new Error(
      "Deploy command is missing repository or runtime configuration",
    );
  }
  const storagePath = safeStoragePath(application.storagePath);
  const parent = dirname(storagePath);
  const repositoryUrl = `https://github.com/${application.repository}.git`;
  const branch = application.branch;
  const commit = command.payload.commitSha;
  if (commit && !/^[a-f0-9]{40}$/i.test(commit))
    throw new Error("Invalid deployment commit");
  await mkdir(parent, { recursive: true });
  let output = "";

  await capturePersistentFiles(storagePath, application.persistentPaths);

  await withGitCredentials(application.github.token, async (gitEnvironment) => {
    if (!(await exists(join(storagePath, ".git")))) {
      if (await exists(storagePath))
        throw new Error(
          "Application directory exists but is not a Git repository",
        );
      const temporaryPath = `${storagePath}.lh-${command.id}`;
      if (relative(parent, temporaryPath).startsWith(".."))
        throw new Error("Unsafe temporary deployment path");
      await rm(temporaryPath, { recursive: true, force: true });
      try {
        output += await run(
          "git",
          [
            "clone",
            "--branch",
            branch,
            "--single-branch",
            repositoryUrl,
            temporaryPath,
          ],
          { env: gitEnvironment, timeoutMs: GIT_NETWORK_TIMEOUT_MS },
        );
        await rename(temporaryPath, storagePath);
      } catch (error) {
        await rm(temporaryPath, { recursive: true, force: true });
        throw error;
      }
    } else {
      output += await run(
        "git",
        ["remote", "set-url", "origin", repositoryUrl],
        { cwd: storagePath, timeoutMs: GIT_LOCAL_TIMEOUT_MS },
      );
      output += await run("git", ["fetch", "--prune", "origin", branch], {
        cwd: storagePath,
        env: gitEnvironment,
        timeoutMs: GIT_NETWORK_TIMEOUT_MS,
      });
    }
    output += await run(
      "git",
      ["checkout", "-B", branch, commit || `origin/${branch}`],
      { cwd: storagePath, timeoutMs: GIT_LOCAL_TIMEOUT_MS },
    );
    output += await run(
      "git",
      ["reset", "--hard", commit || `origin/${branch}`],
      { cwd: storagePath, timeoutMs: GIT_LOCAL_TIMEOUT_MS },
    );
    output += await run("git", ["clean", "-fdx"], {
      cwd: storagePath,
      timeoutMs: GIT_LOCAL_TIMEOUT_MS,
    });
  });
  const revision = (await run("git", ["rev-parse", "HEAD"], {
    cwd: storagePath,
    timeoutMs: GIT_LOCAL_TIMEOUT_MS,
  })).trim();
  if (!/^[a-f0-9]{40}$/i.test(revision))
    throw new Error("Git returned an invalid deployment revision");

  const persistentPaths = await configurePersistentPaths(
    storagePath,
    application.persistentPaths,
  );
  output += persistentPaths.output;
  const buildEnvironment = {
    ...application.environment,
    ...application.generatedEnvironment,
  };
  delete buildEnvironment.PORT;
  const buildTimeoutMs =
    executionContext.getStore()?.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;

  const install = safeRuntimeCommand(application.runtime.install);
  output += `\n== install: ${install.command} ${install.args.join(" ")}\n`;
  output += await run(install.command, install.args, {
    cwd: storagePath,
    env: buildEnvironment,
    timeoutMs: buildTimeoutMs,
  });
  if (application.runtime.build) {
    const build = safeRuntimeCommand(application.runtime.build);
    output += `\n== build: ${build.command} ${build.args.join(" ")}\n`;
    output += await run(build.command, build.args, {
      cwd: storagePath,
      env: buildEnvironment,
      timeoutMs: buildTimeoutMs,
    });
  }
  for (const check of application.runtime.checks ?? []) {
    const command = safeRuntimeCommand(check);
    output += await run(command.command, command.args, {
      cwd: storagePath,
      env: buildEnvironment,
      timeoutMs: buildTimeoutMs,
    });
  }

  const processes = configuredProcesses(application);
  const startedProcessNames: string[] = [];
  for (const processName of application.cleanupProcessNames ?? []) {
    output += await run("pm2", ["delete", safeProcessName(processName)], {
      allowFailure: true,
    });
  }
  for (const process of processes) {
    output += await run("pm2", ["delete", safeProcessName(process.processName)], {
      allowFailure: true,
    });
  }
  for (const process of processes
    .filter((candidate) => candidate.enabled)
    .sort((left, right) => left.startOrder - right.startOrder)) {
    const processName = safeProcessName(process.processName);
    const start = safeRuntimeCommand(process.start);
    const workingDirectory = safeRepositoryPath(
      storagePath,
      process.workingDirectory,
    );
    output += `\n== start ${processName}\n`;
    output += await run(
      "pm2",
      pm2StartArguments(processName, start, workingDirectory, {
        instances: process.instances,
        restartDelayMs: process.restartDelayMs,
        home: pm2Home(),
      }),
      { env: environmentForProcess(application, process) },
    );
    startedProcessNames.push(processName);
  }
  output += await verifyStartedProcesses(startedProcessNames, storagePath);
  for (const proxy of application.proxies ?? []) {
    requireRootLinux();
    const hostname = safeHostname(proxy.hostname);
    output += proxy.routes.length
      ? await installNginxConfiguration(hostname, proxy.routes, command.id)
      : await removeNginxConfiguration(hostname);
  }
  output += await finalizePersistentFiles(persistentPaths.pendingFiles);
  output += await savePm2ProcessList();
  return { output, revision };
}

function savePm2ProcessList() {
  return nodeExclusive(() =>
    run("pm2", ["save"], { timeoutMs: PM2_TIMEOUT_MS }),
  );
}

async function processControl(command: AgentCommand) {
  const application = command.application;
  if (!application)
    throw new Error("Process command is missing application configuration");
  let output = "";
  for (const process of configuredProcesses(application).filter(
    (candidate) => candidate.enabled,
  )) {
    const processName = safeProcessName(process.processName);
    output +=
      command.type === "stop"
        ? await run("pm2", ["stop", processName])
        : await run("pm2", ["restart", processName, "--update-env"], {
            env: environmentForProcess(application, process),
          });
  }
  return output;
}

async function processLogs(command: AgentCommand) {
  const application = command.application;
  if (!application)
    throw new Error("Log command is missing application configuration");
  const lines = Number(command.payload.lines ?? 200);
  if (!Number.isInteger(lines) || lines < 10 || lines > 500)
    throw new Error("Invalid log line count");
  let output = "";
  for (const process of configuredProcesses(application)) {
    const processName = safeProcessName(process.processName);
    output += `\n===== ${process.name} (${processName}) =====\n`;
    output += await run(
      "pm2",
      [
        "logs",
        processName,
        "--lines",
        String(lines),
        "--nostream",
        "--raw",
      ],
      { timeoutMs: 20_000, allowFailure: true },
    );
  }
  return output;
}

async function removeApplication(command: AgentCommand) {
  const application = command.application;
  if (!application)
    throw new Error("Delete command is missing application configuration");
  const storagePath = safeStoragePath(application.storagePath);
  let output = "";
  for (const processName of application.cleanupProcessNames ?? []) {
    output += await run("pm2", ["delete", safeProcessName(processName)], {
      allowFailure: true,
    });
  }
  for (const process of configuredProcesses(application)) {
    output += await run("pm2", ["delete", safeProcessName(process.processName)], {
      allowFailure: true,
    });
  }
  for (const configuredHostname of application.hostnames) {
    requireRootLinux();
    const host = safeHostname(configuredHostname);
    output += await removeNginxConfiguration(host);
    output += await nodeExclusive(() =>
      run(
        "certbot",
        ["delete", "--non-interactive", "--cert-name", host],
        { allowFailure: true, timeoutMs: CERTBOT_TIMEOUT_MS },
      ),
    );
  }
  if (await exists(storagePath)) {
    const trash = join(
      dirname(storagePath),
      `.lh-trash-${storagePath.split(sep).at(-1)}-${Date.now()}`,
    );
    if (relative(dirname(storagePath), trash).startsWith(".."))
      throw new Error("Unsafe trash path");
    await rename(storagePath, trash);
    output += `\nMoved application data to ${trash}`;
  }
  output += await savePm2ProcessList();
  return output;
}

async function performCommand(
  command: AgentCommand,
): Promise<CommandExecutionResult> {
  if (command.type === "deploy") {
    const result = await deploy(command);
    return {
      output: result.output,
      metadata: { deploymentCommitSha: result.revision },
    };
  }
  if (
    command.type === "start" ||
    command.type === "restart" ||
    command.type === "stop"
  )
    return { output: await processControl(command) };
  if (command.type === "delete")
    return { output: await removeApplication(command) };
  if (
    command.type === "configure_proxy" ||
    command.type === "renew_certificate"
  )
    return configureProxy(command);
  if (command.type === "logs") return { output: await processLogs(command) };
  if (command.type === "write_persistent_file")
    return { output: await writePersistentFile(command) };
  throw new Error("Unsupported node command");
}

export async function executeCommand(
  command: AgentCommand,
  context: ExecutionContext = {},
) {
  return executionContext.run(context, () => performCommand(command));
}
