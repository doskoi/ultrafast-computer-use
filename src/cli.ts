#!/usr/bin/env node

import { AgentDesktopComputer } from "./agent-desktop.js";
import { ComputerUseAssistant } from "./assistant.js";
import { decideRequestFile, RESPONSE_VERSION } from "./bridge.js";
import { CuaDriverComputer } from "./cua-driver.js";
import { JevPolicy } from "./policy.js";
import type { ComputerDriver } from "./sky.js";

function write(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

const USAGE = [
  "Usage:",
  "  ultrafast-computer-use decide-file /tmp/request.json",
  "  ultrafast-computer-use run --driver cua-driver --pid N --window-id N --app NAME --goal TEXT [--execute] [--max-steps N]",
  "  ultrafast-computer-use run --driver agent-desktop --app NAME [--window-id ID] [--session ID] [--agent-id ID] [--surface KIND] [--root REF] [--timeout-ms N] --goal TEXT [--execute] [--max-steps N]",
].join("\n");

interface RunOptions {
  readonly driver: "cua-driver" | "agent-desktop";
  readonly pid?: number;
  readonly windowId?: string | number;
  readonly session?: string;
  readonly agentId?: string;
  readonly surface?: string;
  readonly root?: string;
  readonly timeoutMs?: number;
  readonly app: string;
  readonly goal: string;
  readonly execute: boolean;
  readonly maxSteps: number;
}

function integerFlag(value: string | undefined, name: string): number {
  if (value === undefined) throw new TypeError(`--${name} is required`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new TypeError(`--${name} must be a positive integer`);
  return parsed;
}

function parseRun(argv: readonly string[]): RunOptions {
  const flags = new Map<string, string>();
  let execute = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string;
    if (argument === "--execute") {
      execute = true;
      continue;
    }
    if (!argument.startsWith("--")) throw new TypeError(`Unexpected argument: ${argument}`);
    const key = argument.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new TypeError(`${argument} requires a value`);
    flags.set(key, value);
    index += 1;
  }
  const driver = flags.get("driver");
  if (driver !== "cua-driver" && driver !== "agent-desktop") {
    throw new TypeError("--driver must be cua-driver or agent-desktop");
  }
  const allowedFlags = driver === "cua-driver"
    ? new Set(["driver", "pid", "window-id", "app", "goal", "max-steps"])
    : new Set(["driver", "app", "window-id", "session", "agent-id", "surface", "root", "timeout-ms", "goal", "max-steps"]);
  for (const key of flags.keys()) {
    if (!allowedFlags.has(key)) throw new TypeError(`Unsupported option for ${driver}: --${key}`);
  }
  const goal = flags.get("goal");
  if (goal === undefined || goal.trim() === "") throw new TypeError("--goal is required");
  const app = flags.get("app");
  if (app === undefined || app.trim() === "") throw new TypeError("--app is required");
  const maxSteps = flags.has("max-steps") ? integerFlag(flags.get("max-steps"), "max-steps") : 20;
  if (driver === "cua-driver") {
    return {
      driver,
      pid: integerFlag(flags.get("pid"), "pid"),
      windowId: integerFlag(flags.get("window-id"), "window-id"),
      app,
      goal,
      execute,
      maxSteps,
    };
  }
  const windowId = flags.get("window-id");
  const session = flags.get("session");
  const agentId = flags.get("agent-id");
  const surface = flags.get("surface");
  const root = flags.get("root");
  const timeoutMs = flags.has("timeout-ms") ? integerFlag(flags.get("timeout-ms"), "timeout-ms") : undefined;
  return {
    driver,
    app,
    goal,
    execute,
    maxSteps,
    ...(windowId === undefined ? {} : { windowId }),
    ...(session === undefined ? {} : { session }),
    ...(agentId === undefined ? {} : { agentId }),
    ...(surface === undefined ? {} : { surface }),
    ...(root === undefined ? {} : { root }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function driverFor(options: RunOptions): ComputerDriver {
  if (options.driver === "cua-driver") {
    return new CuaDriverComputer({
      pid: options.pid as number,
      windowId: options.windowId as number,
      app: options.app,
    });
  }
  return new AgentDesktopComputer({
    app: options.app,
    ...(options.windowId === undefined ? {} : { windowId: options.windowId }),
    ...(options.session === undefined ? {} : { session: options.session }),
    ...(options.agentId === undefined ? {} : { agentId: options.agentId }),
    ...(options.surface === undefined ? {} : { surface: options.surface }),
    ...(options.root === undefined ? {} : { root: options.root }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}

async function runAssistant(options: RunOptions): Promise<void> {
  const policy = new JevPolicy();
  try {
    const driver = driverFor(options);
    const assistant = new ComputerUseAssistant(driver, policy);
    if (!options.execute) {
      const { snapshot, decision } = await assistant.suggest(options.goal);
      const targetRef = driver instanceof AgentDesktopComputer && decision.targetIndex !== null
        ? driver.refFor(decision.targetIndex)
        : undefined;
      write({
        ok: true,
        mode: "suggest",
        snapshot: { app: snapshot.app, fingerprint: snapshot.fingerprint, safeElementCount: snapshot.elements.length },
        decision,
        ...(targetRef === undefined ? {} : { targetRef }),
      });
      return;
    }
    const results = [];
    for await (const result of assistant.run(options.goal, { maxSteps: options.maxSteps })) results.push(result);
    write({ ok: true, mode: "execute", results });
  } finally {
    policy.close();
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "decide-file" && rest.length === 1) {
    write(await decideRequestFile(rest[0] as string));
    return;
  }
  if (command === "run") {
    await runAssistant(parseRun(rest));
    return;
  }
  write({
    version: RESPONSE_VERSION,
    ok: false,
    error: { code: "usage", message: USAGE },
  });
  process.exitCode = 64;
}

try {
  await main();
} catch (error) {
  const providerUnavailable = error instanceof Error && error.message.startsWith("TypeSafe Jev");
  write({
    version: RESPONSE_VERSION,
    ok: false,
    error: {
      code: providerUnavailable ? "provider_unavailable" : "command_failed",
      message: providerUnavailable
        ? "Configured decision providers are unavailable"
        : error instanceof Error ? error.message.slice(0, 500) : "Unknown command failure",
    },
  });
  process.exitCode = providerUnavailable ? 78 : 1;
}
