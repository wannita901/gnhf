import { describe, expect, it, vi } from "vitest";
import { PanelRunner, type PanelMember } from "./panel.js";
import {
  PermanentAgentError,
  type Agent,
  type AgentOutput,
  type AgentResult,
  type AgentRunOptions,
  type TokenUsage,
} from "./agents/types.js";

function usage(input: number, output: number, estimated = false): TokenUsage {
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    ...(estimated ? { estimated: true } : {}),
  };
}

// A fake agent that records the prompt it was run with and returns a fixed result.
function fakeAgent(
  name: string,
  output: Record<string, unknown>,
  u: TokenUsage = usage(10, 5),
): Agent & { lastPrompt?: string } {
  const agent: Agent & { lastPrompt?: string } = {
    name,
    run: vi.fn(async (prompt: string, _cwd: string, opts?: AgentRunOptions) => {
      agent.lastPrompt = prompt;
      opts?.onUsage?.(u);
      return {
        output: output as unknown as AgentOutput,
        usage: u,
      } satisfies AgentResult;
    }),
  };
  return agent;
}

function planOut(plan: string) {
  return { plan, approach: `approach: ${plan}` };
}

function implementOut(summary: string): Record<string, unknown> {
  return {
    success: true,
    summary,
    key_changes_made: [summary],
    key_learnings: [],
  };
}

function member(model: string, plan: Agent, implement: Agent): PanelMember {
  return { model, plan, implement };
}

describe("PanelRunner", () => {
  it("plans in parallel, judges, then the chosen owner implements", async () => {
    const planA = fakeAgent("claude-plan", planOut("plan A"));
    const planB = fakeAgent("codex-plan", planOut("plan B"));
    const implA = fakeAgent("claude-impl", implementOut("done A"));
    const implB = fakeAgent("codex-impl", implementOut("done B"));
    const judge = fakeAgent("judge", {
      chosen_index: 1,
      synthesized_plan: "SYNTH PLAN",
      rationale: "B is best",
    });

    const runner = new PanelRunner({
      members: [member("claude", planA, implA), member("codex", planB, implB)],
      judge,
    });

    const result = await runner.run("OBJECTIVE", "/cwd");

    expect(result.output.summary).toBe("done B"); // chose index 1 -> codex
    expect(implA.run).not.toHaveBeenCalled();
    expect(implB.run).toHaveBeenCalledOnce();
    // implementer prompt carries the synthesized plan + original objective
    expect(implB.lastPrompt).toContain("SYNTH PLAN");
    expect(implB.lastPrompt).toContain("OBJECTIVE");
    // plan agents got a plan-mode prompt
    expect(planA.lastPrompt).toContain("Panel planning mode");
    // judge saw both plans
    expect(judge.lastPrompt).toContain("plan A");
    expect(judge.lastPrompt).toContain("plan B");
  });

  it("survives a planning agent that throws", async () => {
    const planA = fakeAgent("a-plan", planOut("A"));
    const planB: Agent = {
      name: "b-plan",
      run: vi.fn(async () => {
        throw new Error("boom");
      }),
    };
    const implA = fakeAgent("a-impl", implementOut("done A"));
    const implB = fakeAgent("b-impl", implementOut("done B"));
    const judge = fakeAgent("judge", {
      chosen_index: 0,
      synthesized_plan: "S",
      rationale: "only A survived",
    });

    const runner = new PanelRunner({
      members: [member("a", planA, implA), member("b", planB, implB)],
      judge,
    });

    const result = await runner.run("OBJ", "/cwd");
    expect(result.output.summary).toBe("done A");
    expect(implB.run).not.toHaveBeenCalled();
  });

  it("rejects when every planning agent fails", async () => {
    const fail = (): Agent => ({
      name: "x",
      run: vi.fn(async () => {
        throw new Error("nope");
      }),
    });
    const judge = fakeAgent("judge", {
      chosen_index: 0,
      synthesized_plan: "S",
      rationale: "",
    });
    const runner = new PanelRunner({
      members: [
        member("a", fail(), fakeAgent("ai", implementOut("a"))),
        member("b", fail(), fakeAgent("bi", implementOut("b"))),
      ],
      judge,
    });

    await expect(runner.run("OBJ", "/cwd")).rejects.toThrow(
      /all planning agents failed/,
    );
  });

  it("rethrows PermanentAgentError when every planner hits one", async () => {
    const permanent = (): Agent => ({
      name: "x",
      run: vi.fn(async () => {
        throw new PermanentAgentError(
          "out of credit",
          "credit balance too low",
        );
      }),
    });
    const judge = fakeAgent("judge", {
      chosen_index: 0,
      synthesized_plan: "S",
      rationale: "",
    });
    const runner = new PanelRunner({
      members: [
        member("a", permanent(), fakeAgent("ai", implementOut("a"))),
        member("b", permanent(), fakeAgent("bi", implementOut("b"))),
      ],
      judge,
    });

    await expect(runner.run("OBJ", "/cwd")).rejects.toThrow(
      PermanentAgentError,
    );
  });

  it("does not mask a mixed failure as permanent", async () => {
    const permanent = (): Agent => ({
      name: "p",
      run: vi.fn(async () => {
        throw new PermanentAgentError(
          "out of credit",
          "credit balance too low",
        );
      }),
    });
    const transient = (): Agent => ({
      name: "t",
      run: vi.fn(async () => {
        throw new Error("nope");
      }),
    });
    const runner = new PanelRunner({
      members: [
        member("a", permanent(), fakeAgent("ai", implementOut("a"))),
        member("b", transient(), fakeAgent("bi", implementOut("b"))),
      ],
      judge: fakeAgent("judge", {
        chosen_index: 0,
        synthesized_plan: "S",
        rationale: "",
      }),
    });

    await expect(runner.run("OBJ", "/cwd")).rejects.toThrow(
      /all planning agents failed/,
    );
  });

  it("runs the judge inside isolatePlanStage too", async () => {
    const calls: string[] = [];
    const planA = fakeAgent("a-plan", planOut("A"));
    planA.run = vi.fn(async (prompt: string) => {
      calls.push("plan");
      (planA as { lastPrompt?: string }).lastPrompt = prompt;
      return {
        output: planOut("A") as unknown as AgentOutput,
        usage: usage(1, 1),
      } satisfies AgentResult;
    });
    const judge: Agent = {
      name: "judge",
      run: vi.fn(async () => {
        calls.push("judge");
        return {
          output: {
            chosen_index: 0,
            synthesized_plan: "S",
            rationale: "",
          } as unknown as AgentOutput,
          usage: usage(1, 1),
        } satisfies AgentResult;
      }),
    };
    const runner = new PanelRunner({
      members: [member("a", planA, fakeAgent("a-impl", implementOut("done")))],
      judge,
      isolatePlanStage: async (_cwd, run) => {
        calls.push("before");
        try {
          return await run();
        } finally {
          calls.push("after");
        }
      },
    });

    await runner.run("OBJ", "/cwd");
    expect(calls).toEqual(["before", "plan", "judge", "after"]);
  });

  it("falls back to the first plan when the judge index is out of range", async () => {
    const implA = fakeAgent("a-impl", implementOut("done A"));
    const implB = fakeAgent("b-impl", implementOut("done B"));
    const judge = fakeAgent("judge", {
      chosen_index: 99,
      synthesized_plan: "S",
      rationale: "",
    });
    const runner = new PanelRunner({
      members: [
        member("a", fakeAgent("a-plan", planOut("A")), implA),
        member("b", fakeAgent("b-plan", planOut("B")), implB),
      ],
      judge,
    });

    const result = await runner.run("OBJ", "/cwd");
    expect(result.output.summary).toBe("done A"); // fell back to index 0
  });

  it("falls back to the first plan when the judge throws", async () => {
    const implA = fakeAgent("a-impl", implementOut("done A"));
    const implB = fakeAgent("b-impl", implementOut("done B"));
    const judge: Agent = {
      name: "judge",
      run: vi.fn(async () => {
        throw new Error("judge boom");
      }),
    };
    const runner = new PanelRunner({
      members: [
        member("a", fakeAgent("a-plan", planOut("A")), implA),
        member("b", fakeAgent("b-plan", planOut("B")), implB),
      ],
      judge,
    });

    const result = await runner.run("OBJ", "/cwd");
    expect(result.output.summary).toBe("done A"); // first plan implemented
    expect(implB.run).not.toHaveBeenCalled();
  });

  it("still aborts when the judge throws on an aborted signal", async () => {
    const controller = new AbortController();
    const judge: Agent = {
      name: "judge",
      run: vi.fn(async () => {
        controller.abort();
        throw new Error("aborted mid-judge");
      }),
    };
    const implA = fakeAgent("a-impl", implementOut("done A"));
    const runner = new PanelRunner({
      members: [member("a", fakeAgent("a-plan", planOut("A")), implA)],
      judge,
    });

    await expect(
      runner.run("OBJ", "/cwd", { signal: controller.signal }),
    ).rejects.toThrow(/Agent was aborted/);
    expect(implA.run).not.toHaveBeenCalled();
  });

  it("wraps the plan stage in isolatePlanStage when provided", async () => {
    const calls: string[] = [];
    const planA = fakeAgent("a-plan", planOut("A"));
    planA.run = vi.fn(async (prompt: string) => {
      calls.push("plan");
      (planA as { lastPrompt?: string }).lastPrompt = prompt;
      return {
        output: planOut("A") as unknown as AgentOutput,
        usage: usage(1, 1),
      } satisfies AgentResult;
    });
    const runner = new PanelRunner({
      members: [member("a", planA, fakeAgent("a-impl", implementOut("done")))],
      judge: fakeAgent("judge", {
        chosen_index: 0,
        synthesized_plan: "S",
        rationale: "",
      }),
      isolatePlanStage: async (_cwd, run) => {
        calls.push("before");
        try {
          return await run();
        } finally {
          calls.push("after");
        }
      },
    });

    await runner.run("OBJ", "/cwd");
    expect(calls).toEqual(["before", "plan", "after"]);
  });

  it("aggregates token usage across plan, judge, and implement", async () => {
    const planA = fakeAgent("a-plan", planOut("A"), usage(10, 1));
    const planB = fakeAgent("b-plan", planOut("B"), usage(20, 2));
    const impl = fakeAgent("a-impl", implementOut("done"), usage(100, 50));
    const judge = fakeAgent(
      "judge",
      { chosen_index: 0, synthesized_plan: "S", rationale: "" },
      usage(5, 5, true),
    );
    const runner = new PanelRunner({
      members: [
        member("a", planA, impl),
        member("b", planB, fakeAgent("b-impl", implementOut("x"))),
      ],
      judge,
    });

    const result = await runner.run("OBJ", "/cwd");
    // 10+20+5+100 input, 1+2+5+50 output
    expect(result.usage.inputTokens).toBe(135);
    expect(result.usage.outputTokens).toBe(58);
    expect(result.usage.estimated).toBe(true); // judge reported estimated
  });

  it("throws if the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const runner = new PanelRunner({
      members: [
        member(
          "a",
          fakeAgent("a-plan", planOut("A")),
          fakeAgent("a-impl", implementOut("a")),
        ),
      ],
      judge: fakeAgent("judge", {
        chosen_index: 0,
        synthesized_plan: "S",
        rationale: "",
      }),
    });

    await expect(
      runner.run("OBJ", "/cwd", { signal: controller.signal }),
    ).rejects.toThrow(/Agent was aborted/);
  });

  it("names itself after its panel members", () => {
    const runner = new PanelRunner({
      members: [
        member(
          "claude",
          fakeAgent("p", planOut("A")),
          fakeAgent("i", implementOut("a")),
        ),
        member(
          "codex",
          fakeAgent("p2", planOut("B")),
          fakeAgent("i2", implementOut("b")),
        ),
      ],
      judge: fakeAgent("judge", {
        chosen_index: 0,
        synthesized_plan: "S",
        rationale: "",
      }),
    });
    expect(runner.name).toBe("panel:claude,codex");
  });
});
