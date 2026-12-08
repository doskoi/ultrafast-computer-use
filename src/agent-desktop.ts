import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { ReadOnlySafetyPolicy, sanitizeAccessibilityText } from "./ax.js";
import { StaleSnapshotError, type ComputerDriver } from "./sky.js";
import type { ComputerElement, ComputerSnapshot, Decision, ElementOperation, Operation } from "./types.js";

const execFileAsync = promisify(execFile);

export type AgentDesktopRunner = (args: readonly string[]) => Promise<unknown>;

export interface AgentDesktopNode {
  readonly role?: string;
  readonly name?: string;
  readonly ref_id?: string;
  readonly available_actions?: readonly string[];
  readonly children?: readonly AgentDesktopNode[];
}

export interface AgentDesktopData {
  readonly app?: string;
  readonly snapshot_id?: string;
  readonly tree?: AgentDesktopNode;
}

export interface AgentDesktopEnvelope {
  readonly ok?: boolean;
  readonly command?: string;
  readonly data?: AgentDesktopData;
  readonly error?: { readonly code?: string; readonly message?: string };
}

export interface AgentDesktopOptions {
  readonly app: string;
  readonly windowId?: string | number;
  readonly session?: string;
  readonly agentId?: string;
  readonly surface?: string;
  readonly root?: string;
  readonly timeoutMs?: number;
  readonly bin?: string;
  readonly run?: AgentDesktopRunner;
  readonly waitMs?: number;
  readonly safety?: ReadOnlySafetyPolicy;
}

const DEFAULT_BIN = process.env.AGENT_DESKTOP_BIN ?? "agent-desktop";

function parseNonEmptyOption(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.startsWith("-")) {
    throw new TypeError(`${name} must be a non-empty value without a leading dash`);
  }
  return trimmed;
}

function parseWindowId(value: string | number | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError("windowId must be a positive integer or non-empty window ID string");
    }
    return String(value);
  }
  return parseNonEmptyOption(value, "windowId");
}

function parseJsonObject(text: unknown): unknown {
  if (typeof text !== "string" || !text.trim()) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Runs one agent-desktop command and returns its JSON envelope. */
export async function runAgentDesktop(args: readonly string[], bin = DEFAULT_BIN): Promise<unknown> {
  try {
    const { stdout } = await execFileAsync(bin, [...args], { maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout) as unknown;
  } catch (error) {
    if (typeof error === "object" && error !== null && "stdout" in error) {
      const envelope = parseJsonObject((error as { readonly stdout?: unknown }).stdout);
      if (envelope !== undefined) return envelope;
    }
    throw error;
  }
}

function flatten(node: AgentDesktopNode, out: AgentDesktopNode[]): void {
  if (typeof node.ref_id === "string" && node.ref_id !== "") out.push(node);
  for (const child of node.children ?? []) flatten(child, out);
}

function describeNode(node: AgentDesktopNode): string {
  const role = (node.role ?? "element").toLowerCase();
  const name = node.name?.trim() ?? "";
  return sanitizeAccessibilityText(name === "" ? role : `${role} "${name}"`).slice(0, 600);
}

/** Builds a safe action space from one agent-desktop snapshot. */
export function snapshotFromAgentDesktop(
  app: string,
  envelope: AgentDesktopEnvelope,
  safety: ReadOnlySafetyPolicy = new ReadOnlySafetyPolicy(),
): { snapshot: ComputerSnapshot; refs: ReadonlyMap<number, string> } {
  if (!app.trim()) throw new TypeError("app must be a non-empty string");
  if (envelope.ok !== true) {
    throw new Error(envelope.error?.message ?? "agent-desktop snapshot failed");
  }
  const data = envelope.data;
  if (data?.tree === undefined) throw new Error("agent-desktop returned no snapshot tree");
  if (typeof data.snapshot_id !== "string" || data.snapshot_id.trim() === "") {
    throw new Error("agent-desktop did not return a snapshot_id");
  }
  const nodes: AgentDesktopNode[] = [];
  flatten(data.tree, nodes);
  const elements: ComputerElement[] = [];
  const refs = new Map<number, string>();
  for (const node of nodes) {
    const actions = node.available_actions ?? [];
    const scrollable = actions.includes("Scroll");
    const clickable = actions.includes("Click") || actions.includes("SetFocus") || actions.includes("Toggle");
    if (!clickable && !scrollable) continue;
    const description = describeNode(node);
    if (description === "" || !safety.allows(description)) continue;
    const operations: ElementOperation[] = [
      ...(clickable ? ["CLICK" as const] : []),
      ...(scrollable ? ["SCROLL_DOWN" as const, "SCROLL_UP" as const, "SCROLL_LEFT" as const, "SCROLL_RIGHT" as const] : []),
    ];
    const index = elements.length;
    elements.push({ index, description, operations });
    refs.set(index, node.ref_id as string);
    if (elements.length >= 200) break;
  }
  if (elements.length === 0) throw new Error("agent-desktop returned no safe actionable elements");
  const lines = [
    `Window: ${app}`,
    ...elements.map((element) => `- [${element.index}] ${element.description}`),
  ];
  const text = sanitizeAccessibilityText(lines.join("\n"));
  return {
    snapshot: {
      app,
      accessibilityText: text,
      modelText: text,
      elements,
      fingerprint: createHash("sha256").update(text).digest("hex"),
    },
    refs,
  };
}

function assertActionOk(result: unknown, action: string): void {
  if (typeof result !== "object" || result === null) {
    throw new Error(`agent-desktop ${action} returned an invalid response`);
  }
  const envelope = result as AgentDesktopEnvelope;
  if (envelope.ok === true) return;
  const code = envelope.error?.code;
  const message = envelope.error?.message ?? `agent-desktop ${action} failed`;
  if (code === "STALE_REF" || code === "SNAPSHOT_NOT_FOUND") {
    throw new StaleSnapshotError();
  }
  throw new Error(code ? `${code}: ${message}` : message);
}

/** ComputerDriver over the agent-desktop CLI. */
export class AgentDesktopComputer implements ComputerDriver {
  private readonly run: AgentDesktopRunner;
  private readonly waitMs: number;
  private readonly safety: ReadOnlySafetyPolicy;
  private readonly windowId: string | undefined;
  private readonly session: string | undefined;
  private readonly agentId: string | undefined;
  private readonly surface: string | undefined;
  private readonly root: string | undefined;
  private readonly timeoutMs: number | undefined;
  private refs: ReadonlyMap<number, string> = new Map();

  constructor(private readonly options: AgentDesktopOptions) {
    if (!options.app.trim()) throw new TypeError("app must be a non-empty string");
    this.windowId = parseWindowId(options.windowId);
    this.session = parseNonEmptyOption(options.session, "session");
    this.agentId = parseNonEmptyOption(options.agentId, "agentId");
    this.surface = parseNonEmptyOption(options.surface, "surface");
    this.root = parseNonEmptyOption(options.root, "root");
    if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0)) {
      throw new RangeError("timeoutMs must be a positive integer");
    }
    this.timeoutMs = options.timeoutMs;
    const bin = options.bin ?? DEFAULT_BIN;
    this.run = options.run ?? ((args) => runAgentDesktop(args, bin));
    this.waitMs = options.waitMs ?? 750;
    this.safety = options.safety ?? new ReadOnlySafetyPolicy();
  }

  private scopeArgs(): string[] {
    const args: string[] = [];
    if (this.session !== undefined) args.push("--session", this.session);
    if (this.agentId !== undefined) args.push("--agent-id", this.agentId);
    return args;
  }

  private snapshotArgs(): string[] {
    const args = ["snapshot", "--app", this.options.app, "-i", "--compact", ...this.scopeArgs()];
    if (this.windowId !== undefined) args.push("--window-id", this.windowId);
    if (this.surface !== undefined) args.push("--surface", this.surface);
    if (this.root !== undefined) args.push("--root", this.root);
    if (this.timeoutMs !== undefined) args.push("--timeout-ms", String(this.timeoutMs));
    return args;
  }

  refFor(index: number): string | undefined {
    return this.refs.get(index);
  }

  async observe(): Promise<ComputerSnapshot> {
    const raw = await this.run(this.snapshotArgs());
    const { snapshot, refs } = snapshotFromAgentDesktop(this.options.app, raw as AgentDesktopEnvelope, this.safety);
    this.refs = refs;
    return snapshot;
  }

  async execute(snapshot: ComputerSnapshot, decision: Decision): Promise<void> {
    const current = await this.observe();
    if (current.fingerprint !== snapshot.fingerprint) throw new StaleSnapshotError();
    if (decision.operation === "WAIT") {
      await sleep(this.waitMs);
      return;
    }
    if (decision.targetIndex === null) {
      throw new Error(`${decision.operation} requires a current element target`);
    }
    const target = current.elements.find((element) => (
      element.index === decision.targetIndex
      && element.operations.includes(decision.operation as ElementOperation)
    ));
    if (target === undefined) {
      throw new Error("Ultrafast selected an element outside the fresh safe action space");
    }
    const ref = this.refs.get(target.index);
    if (ref === undefined) throw new Error("agent-desktop ref is missing for the selected element");
    if (decision.operation === "CLICK") {
      assertActionOk(await this.run(["click", ...this.scopeArgs(), ref]), "click");
      return;
    }
    const directions: Partial<Record<Operation, "up" | "down" | "left" | "right">> = {
      SCROLL_DOWN: "down",
      SCROLL_UP: "up",
      SCROLL_LEFT: "left",
      SCROLL_RIGHT: "right",
    };
    const direction = directions[decision.operation];
    if (direction === undefined) throw new Error(`Operation ${decision.operation} is not executable`);
    assertActionOk(
      await this.run(["scroll", ...this.scopeArgs(), ref, "--direction", direction, "--amount", "3"]),
      "scroll",
    );
  }
}
