import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));

import { spawn } from "node:child_process";
import { AntigravityAgent } from "./antigravity.js";
import type { TokenUsage } from "./types.js";

const mockSpawn = vi.mocked(spawn);

function createMockProcess() {
  const proc = Object.assign(new EventEmitter(), {
    pid: 4242,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
  return proc as typeof proc & ReturnType<typeof spawn>;
}

function emit(proc: ReturnType<typeof createMockProcess>, text: string) {
  proc.stdout.emit("data", Buffer.from(text));
}

function finalOutput(extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    success: true,
    summary: "ok",
    key_changes_made: ["did a thing"],
    key_learnings: [],
    ...extra,
  });
}

describe("AntigravityAgent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("has the antigravity agent name", () => {
    expect(new AntigravityAgent().name).toBe("antigravity");
  });

  it("spawns agy in print mode with the augmented prompt", () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    void new AntigravityAgent().run("test prompt", "/work/dir");

    expect(mockSpawn).toHaveBeenCalledWith(
      "agy",
      ["--print", "--yes", "-p", expect.stringContaining("test prompt")],
      {
        cwd: "/work/dir",
        detached: process.platform !== "win32",
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
      },
    );
    const promptArg = mockSpawn.mock.calls[0][1] as string[];
    expect(promptArg[3]).toContain("gnhf final output contract");
    expect(promptArg[3]).toContain("key_changes_made");
  });

  it("uses a custom binary path and passes through extra args", () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    void new AntigravityAgent({
      bin: "/custom/agy",
      extraArgs: ["--model", "gemini-3-pro"],
    }).run("p", "/work/dir");

    const [bin, args] = mockSpawn.mock.calls[0];
    expect(bin).toBe("/custom/agy");
    expect(args).toEqual([
      "--model",
      "gemini-3-pro",
      "--print",
      "--yes",
      "-p",
      expect.any(String),
    ]);
  });

  it("does not add --yes when the user already supplied it", () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    void new AntigravityAgent({ extraArgs: ["--yes"] }).run("p", "/dir");

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args.filter((a) => a === "--yes")).toHaveLength(1);
  });

  it("resolves with the parsed structured output on clean exit", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = new AntigravityAgent().run("p", "/dir");
    emit(proc, finalOutput());
    proc.emit("close", 0);

    const result = await promise;
    expect(result.output.success).toBe(true);
    expect(result.output.summary).toBe("ok");
    expect(result.output.key_changes_made).toEqual(["did a thing"]);
  });

  it("recovers JSON when agy wraps it in prose and fences", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = new AntigravityAgent().run("p", "/dir");
    emit(proc, "Here is my result:\n```json\n");
    emit(proc, `${finalOutput()}\n`);
    emit(proc, "```\nDone!");
    proc.emit("close", 0);

    const result = await promise;
    expect(result.output.success).toBe(true);
  });

  it("reports estimated token usage", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const usages: TokenUsage[] = [];
    const promise = new AntigravityAgent().run("p", "/dir", {
      onUsage: (u) => usages.push(u),
    });
    emit(proc, finalOutput());
    proc.emit("close", 0);

    const result = await promise;
    expect(result.usage.estimated).toBe(true);
    expect(result.usage.inputTokens).toBeGreaterThan(0);
    expect(result.usage.outputTokens).toBeGreaterThan(0);
    // initial input-only estimate emitted before any output arrived
    expect(usages[0].outputTokens).toBe(0);
  });

  it("rejects on non-zero exit", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = new AntigravityAgent().run("p", "/dir");
    proc.stderr.emit("data", Buffer.from("boom"));
    proc.emit("close", 1);

    await expect(promise).rejects.toThrow(/agy exited with code 1: boom/);
  });

  it("raises PermanentAgentError on quota exhaustion", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = new AntigravityAgent().run("p", "/dir");
    proc.stderr.emit("data", Buffer.from("Error: RESOURCE_EXHAUSTED quota"));
    proc.emit("close", 1);

    await expect(promise).rejects.toThrow(/quota or billing/i);
  });

  it("rejects when output has no schema-matching JSON", async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);

    const promise = new AntigravityAgent().run("p", "/dir");
    emit(proc, "I could not complete the task.");
    proc.emit("close", 0);

    await expect(promise).rejects.toThrow(/did not contain valid JSON/);
  });
});
