import { describe, expect, it, vi } from "vitest";
import { PanelRunner, type PanelMember } from "./panel.js";
import type {
  Agent,
  AgentOutput,
  AgentResult,
  AgentRunOptions,
  TokenUsage,
} from "./agents/types.js";
import { PermanentAgentError } from "./agents/types.js";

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

function throwingAgent(name: string): Agent {
  return {
    name,
    run: vi.fn(async () => {
      throw new Error(`${name} failed`);
    }),
  };
}

function permanentAgent(name: string): Agent {
  return {
    name,
    run: vi.fn(async () => {
      throw new PermanentAgentError(`${name} out of credit`, "credit");
    }),
  };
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

function member(
  model: string,
  plan: Agent,
  implement: Agent,
  discuss?: Agent,
): PanelMember {
  return {
    model,
    plan,
    implement,
    discuss:
      discuss ?? fakeAgent(`${model}-discuss`, { opinion: `op ${model}` }),
  };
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
      discussRounds: 0,
    });

    const result = await runner.run("OBJECTIVE", "/cwd");

    expect(result.output.summary).toBe("done B"); // chose index 1 -> codex
    expect(implA.run).not.toHaveBeenCalled();
    expect(implB.run).toHaveBeenCalledOnce();
    expect(implB.lastPrompt).toContain("SYNTH PLAN");
    expect(implB.lastPrompt).toContain("OBJECTIVE");
    expect(planA.lastPrompt).toContain("Panel planning mode");
    expect(judge.lastPrompt).toContain("plan A");
    expect(judge.lastPrompt).toContain("plan B");
  });

  it("survives a planning agent that throws", async () => {
    const planA = fakeAgent("a-plan", planOut("A"));
    const implA = fakeAgent("a-impl", implementOut("done A"));
    const implB = fakeAgent("b-impl", implementOut("done B"));
    const judge = fakeAgent("judge", {
      chosen_index: 0,
      synthesized_plan: "S",
      rationale: "only A survived",
    });

    const runner = new PanelRunner({
      members: [
        member("a", planA, implA),
        member("b", throwingAgent("b-plan"), implB),
      ],
      judge,
      discussRounds: 0,
    });

    const result = await runner.run("OBJ", "/cwd");
    expect(result.output.summary).toBe("done A");
    expect(implB.run).not.toHaveBeenCalled();
  });

  it("rejects when every planning agent fails", async () => {
    const judge = fakeAgent("judge", {
      chosen_index: 0,
      synthesized_plan: "S",
      rationale: "",
    });
    const runner = new PanelRunner({
      members: [
        member(
          "a",
          throwingAgent("a-plan"),
          fakeAgent("ai", implementOut("a")),
        ),
        member(
          "b",
          throwingAgent("b-plan"),
          fakeAgent("bi", implementOut("b")),
        ),
      ],
      judge,
      discussRounds: 0,
    });

    await expect(runner.run("OBJ", "/cwd")).rejects.toThrow(
      /all planning agents failed/,
    );
  });

  it("rethrows PermanentAgentError when every planner hits one", async () => {
    const judge = fakeAgent("judge", {
      chosen_index: 0,
      synthesized_plan: "S",
      rationale: "",
    });
    const runner = new PanelRunner({
      members: [
        member(
          "a",
          permanentAgent("a-plan"),
          fakeAgent("ai", implementOut("a")),
        ),
        member(
          "b",
          permanentAgent("b-plan"),
          fakeAgent("bi", implementOut("b")),
        ),
      ],
      judge,
      discussRounds: 0,
    });

    await expect(runner.run("OBJ", "/cwd")).rejects.toBeInstanceOf(
      PermanentAgentError,
    );
  });

  it("throws a generic error when planners fail for mixed reasons", async () => {
    const judge = fakeAgent("judge", {
      chosen_index: 0,
      synthesized_plan: "S",
      rationale: "",
    });
    const runner = new PanelRunner({
      members: [
        member(
          "a",
          permanentAgent("a-plan"),
          fakeAgent("ai", implementOut("a")),
        ),
        member(
          "b",
          throwingAgent("b-plan"),
          fakeAgent("bi", implementOut("b")),
        ),
      ],
      judge,
      discussRounds: 0,
    });

    await expect(runner.run("OBJ", "/cwd")).rejects.toThrow(
      /all planning agents failed/,
    );
  });

  it("instructs the judge not to modify files", async () => {
    const judge = fakeAgent("judge", {
      chosen_index: 0,
      synthesized_plan: "S",
      rationale: "",
    });
    const runner = new PanelRunner({
      members: [
        member(
          "a",
          fakeAgent("a-plan", planOut("A")),
          fakeAgent("ai", implementOut("a")),
        ),
        member(
          "b",
          fakeAgent("b-plan", planOut("B")),
          fakeAgent("bi", implementOut("b")),
        ),
      ],
      judge,
      discussRounds: 0,
    });

    await runner.run("OBJ", "/cwd");
    expect(judge.lastPrompt).toMatch(/do NOT modify files/i);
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
      discussRounds: 0,
    });

    const result = await runner.run("OBJ", "/cwd");
    expect(result.output.summary).toBe("done A"); // fell back to index 0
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
      discussRounds: 0,
    });

    const result = await runner.run("OBJ", "/cwd");
    expect(result.usage.inputTokens).toBe(135); // 10+20+5+100
    expect(result.usage.outputTokens).toBe(58); // 1+2+5+50
    expect(result.usage.estimated).toBe(true);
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
      discussRounds: 0,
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
      discussRounds: 0,
    });
    expect(runner.name).toBe("panel:claude,codex");
  });

  describe("discuss phase (--panel-discuss)", () => {
    it("runs N discuss rounds and feeds opinions to the judge", async () => {
      const discussA = fakeAgent("a-discuss", { opinion: "OPINION-A" });
      const discussB = fakeAgent("b-discuss", { opinion: "OPINION-B" });
      const judge = fakeAgent("judge", {
        chosen_index: 0,
        synthesized_plan: "S",
        rationale: "",
      });

      const runner = new PanelRunner({
        members: [
          member(
            "a",
            fakeAgent("a-plan", planOut("A")),
            fakeAgent("a-impl", implementOut("done")),
            discussA,
          ),
          member(
            "b",
            fakeAgent("b-plan", planOut("B")),
            fakeAgent("b-impl", implementOut("x")),
            discussB,
          ),
        ],
        judge,
        discussRounds: 2,
      });

      await runner.run("OBJ", "/cwd");

      expect(discussA.run).toHaveBeenCalledTimes(2);
      expect(discussB.run).toHaveBeenCalledTimes(2);
      // round 2's prompt to A carries round 1's opinions (incl. B's)
      expect(discussA.lastPrompt).toContain("OPINION-B");
      expect(discussA.lastPrompt).toContain("Round 1");
      // the judge sees the discussion transcript
      expect(judge.lastPrompt).toContain("OPINION-A");
      expect(judge.lastPrompt).toContain("OPINION-B");
      expect(judge.lastPrompt).toContain("Discussion");
    });

    it("continues when a discuss agent throws in a round", async () => {
      const discussA = fakeAgent("a-discuss", { opinion: "OPINION-A" });
      const judge = fakeAgent("judge", {
        chosen_index: 0,
        synthesized_plan: "S",
        rationale: "",
      });
      const runner = new PanelRunner({
        members: [
          member(
            "a",
            fakeAgent("a-plan", planOut("A")),
            fakeAgent("a-impl", implementOut("done A")),
            discussA,
          ),
          member(
            "b",
            fakeAgent("b-plan", planOut("B")),
            fakeAgent("b-impl", implementOut("x")),
            throwingAgent("b-discuss"),
          ),
        ],
        judge,
        discussRounds: 1,
      });

      const result = await runner.run("OBJ", "/cwd");
      expect(result.output.summary).toBe("done A");
      expect(judge.lastPrompt).toContain("OPINION-A");
    });

    it("skips discussion when fewer than 2 plans survive", async () => {
      const discussA = fakeAgent("a-discuss", { opinion: "OPINION-A" });
      const judge = fakeAgent("judge", {
        chosen_index: 0,
        synthesized_plan: "S",
        rationale: "",
      });
      const runner = new PanelRunner({
        members: [
          member(
            "a",
            fakeAgent("a-plan", planOut("A")),
            fakeAgent("a-impl", implementOut("done A")),
            discussA,
          ),
          member(
            "b",
            throwingAgent("b-plan"),
            fakeAgent("b-impl", implementOut("x")),
            fakeAgent("b-discuss", { opinion: "OPINION-B" }),
          ),
        ],
        judge,
        discussRounds: 2,
      });

      await runner.run("OBJ", "/cwd");
      expect(discussA.run).not.toHaveBeenCalled();
    });

    it("does not run discuss agents when discussRounds is 0", async () => {
      const discussA = fakeAgent("a-discuss", { opinion: "x" });
      const runner = new PanelRunner({
        members: [
          member(
            "a",
            fakeAgent("a-plan", planOut("A")),
            fakeAgent("a-impl", implementOut("done")),
            discussA,
          ),
          member(
            "b",
            fakeAgent("b-plan", planOut("B")),
            fakeAgent("b-impl", implementOut("x")),
          ),
        ],
        judge: fakeAgent("judge", {
          chosen_index: 0,
          synthesized_plan: "S",
          rationale: "",
        }),
        discussRounds: 0,
      });

      await runner.run("OBJ", "/cwd");
      expect(discussA.run).not.toHaveBeenCalled();
    });
  });
});
