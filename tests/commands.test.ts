import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentCommand } from "../src/core/api.js";
import {
  commandBaseEnvironment,
  configurePersistentPaths,
  environmentForProcess,
  finalizePersistentFiles,
  nginxConfiguration,
  safeStoragePath,
} from "../src/core/commands.js";

type Application = NonNullable<AgentCommand["application"]>;
type ApplicationProcess = Application["processes"][number];

const processConfiguration: ApplicationProcess = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "api",
  processName: "team-bifrost-api",
  type: "api",
  workingDirectory: "V2/Bifrost-API",
  start: { command: "node", args: ["dist/server.js"] },
  internalPort: 3003,
  primary: false,
  public: true,
  routes: ["/api/*", "/health", "/ready"],
  enabled: true,
  startOrder: 1,
  instances: 1,
  restartDelayMs: 1000,
  inheritEnvironment: true,
  healthPath: "/health",
  hostVariable: "BIFROST_API_HOST",
  portVariable: "BIFROST_API_PORT",
  environment: { DATABASE_HOST: "db.internal", PORT: "9999" },
  hostname: "tg.legacyh.dev",
  rootDomain: "legacyh.dev",
};

const application = {
  environment: { NODE_ENV: "production", SHARED_SECRET: "shared" },
  generatedEnvironment: {
    LH_PROCESS_API_HOST: "127.0.0.1",
    LH_PROCESS_API_PORT: "3003",
    BIFROST_API_HOST: "127.0.0.1",
    BIFROST_API_PORT: "3003",
  },
} as Application;

test("the agent always replaces user PORT values with the assigned process port", () => {
  const environment = environmentForProcess(application, processConfiguration);
  assert.equal(environment.PORT, "3003");
  assert.equal(environment.BIFROST_API_PORT, "3003");
  assert.equal(environment.DATABASE_HOST, "db.internal");
  assert.equal(environment.SHARED_SECRET, "shared");
});

test("processes can opt out of shared secrets while keeping generated connectivity variables", () => {
  const environment = environmentForProcess(application, {
    ...processConfiguration,
    inheritEnvironment: false,
    environment: {},
  });
  assert.equal(environment.SHARED_SECRET, undefined);
  assert.equal(environment.LH_PROCESS_API_PORT, "3003");
  assert.equal(environment.PORT, "3003");
});

test("nginx routes multiple automatically assigned ports on one hostname", () => {
  const configuration = nginxConfiguration("tg.legacyh.dev", [
    { prefix: "/api/*", port: 3003, processName: "api" },
    { prefix: "/health", port: 3003, processName: "api" },
    { prefix: "/", port: 3002, processName: "web" },
  ]);
  assert.match(configuration, /location \^~ \/api\//);
  assert.match(configuration, /127\.0\.0\.1:3003/);
  assert.match(configuration, /location \/ \{/);
  assert.match(configuration, /127\.0\.0\.1:3002/);
  assert.match(configuration, /proxy_no_cache 1/);
});

test(
  "storage validation accepts public and internal background application roots",
  { skip: process.platform === "win32" ? "the node agent runs on Linux" : false },
  () => {
    assert.equal(
      safeStoragePath("/home/legacyhosting.xyz/api.legacyhosting.xyz"),
      "/home/legacyhosting.xyz/api.legacyhosting.xyz",
    );
    assert.equal(
      safeStoragePath("/home/internal/angel-52365c02/lh-discord"),
      "/home/internal/angel-52365c02/lh-discord",
    );
  },
);

test(
  "storage validation rejects background paths outside the managed namespace",
  { skip: process.platform === "win32" ? "the node agent runs on Linux" : false },
  () => {
    assert.throws(
      () => safeStoragePath("/home/internal/angel-52365c02/lh-discord/extra"),
      /Unsafe application storage path/,
    );
    assert.throws(
      () => safeStoragePath("/home/internal/../root/lh-discord"),
      /Unsafe application storage path/,
    );
  },
);

test(
  "a generated persistent file is moved behind a symlink after first creation",
  { skip: process.platform === "win32" ? "requires Linux symlink semantics" : false },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lh-agent-persistent-"));
    try {
      const source = join(root, "V2", "var", "secrets", "settings.key");
      const setup = await configurePersistentPaths(root, [
        { path: "V2/var/secrets/settings.key", type: "file" },
      ]);
      assert.equal(setup.pendingFiles.length, 1);
      await mkdir(join(root, "V2", "var", "secrets"), { recursive: true });
      await writeFile(source, "generated-secret\n", { mode: 0o600 });

      const output = await finalizePersistentFiles(setup.pendingFiles, 1_000);
      assert.match(output, /Persistent file initialized/);
      assert.equal((await lstat(source)).isSymbolicLink(), true);
      assert.equal(await readFile(source, "utf8"), "generated-secret\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("agent credentials and PM2 identity never reach customer commands", () => {
  const environment = commandBaseEnvironment({
    PATH: "/usr/bin",
    HOME: "/root",
    PM2_HOME: "/root/.pm2",
    LH_AGENT_TOKEN: "secret",
    LH_API_URL: "https://api.example",
    LH_NODE_ID: "node",
    name: "lh-agent",
    "lh-agent": "{}",
    pm_id: "3",
    unique_id: "x",
  });
  assert.deepEqual(environment, { PATH: "/usr/bin", HOME: "/root", PM2_HOME: "/root/.pm2" });
});

test("node-wide sections run one at a time and survive a failing section", async () => {
  const { nodeExclusive } = await import("../src/core/commands.js");
  let active = 0;
  let maximum = 0;
  const section = (fail: boolean) =>
    nodeExclusive(async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      if (fail) throw new Error("section failed");
      return "ok";
    });
  const results = await Promise.allSettled([
    section(false),
    section(true),
    section(false),
  ]);
  assert.equal(maximum, 1);
  assert.deepEqual(
    results.map((result) => result.status),
    ["fulfilled", "rejected", "fulfilled"],
  );
});
