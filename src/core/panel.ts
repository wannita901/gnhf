import {
  type Agent,
  type AgentResult,
  type AgentRunOptions,
  type DiscussOutput,
  type JudgeOutput,
  type PlanOutput,
  type TokenUsage,
  PermanentAgentError,
} from "./agents/types.js";
import {
  buildDiscussPrompt,
  buildImplementPrompt,
  buildJudgePrompt,
  buildPlanPrompt,
  type DiscussRound,
  type PanelPlan,
} from "../templates/panel-prompts.js";

// One model in the panel. `plan` is built with the plan output schema; `implement`
// is the normal iteration agent. The same model owns both — the author of the
// judge-selected plan is the one that implements it.
export interface PanelMember {
  model: string;
  plan: Agent;
  discuss: Agent;
  implement: Agent;
}

export interface PanelRunnerDeps {
  members: PanelMember[];
  judge: Agent;
  // Number of --panel-discuss rounds (0 = no debate, the default).
  discussRounds: number;
}

const ABORT_MESSAGE = "Agent was aborted";

// Sub-agents each open their own JSONL log; createWriteStream truncates, so they
// must not share one path. The implementer keeps the base iteration-N.jsonl path
// (matching solo runs); plan/judge get derived sibling files.
function subLogPath(
  base: string | undefined,
  suffix: string,
): string | undefined {
  if (!base) return undefined;
  return base.endsWith(".jsonl")
    ? `${base.slice(0, -".jsonl".length)}.${suffix}.jsonl`
    : `${base}.${suffix}`;
}

function emptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };
}

/**
 * Runs one iteration as a panel: N agents plan in parallel (read-only), a judge
 * selects a base plan and synthesizes an improved one, then the author of the
 * chosen base implements + tests it. Implements `Agent` so the orchestrator
 * drives it exactly like a single agent.
 */
export class PanelRunner implements Agent {
  name: string;
  private members: PanelMember[];
  private judge: Agent;
  private discussRounds: number;

  constructor(deps: PanelRunnerDeps) {
    this.members = deps.members;
    this.judge = deps.judge;
    this.discussRounds = deps.discussRounds;
    this.name = `panel:${deps.members.map((m) => m.model).join(",")}`;
  }

  async run(
    prompt: string,
    cwd: string,
    options?: AgentRunOptions,
  ): Promise<AgentResult> {
    const { onUsage, onMessage, signal, logPath } = options ?? {};

    const usageByKey = new Map<string, TokenUsage>();
    let estimated = false;
    const reportUsage = (key: string, usage: TokenUsage) => {
      usageByKey.set(key, usage);
      if (usage.estimated) estimated = true;
      onUsage?.(this.sumUsage(usageByKey, estimated));
    };

    // ---- Plan stage: every member proposes a plan in parallel (read-only) ----
    onMessage?.(`panel: planning with ${this.members.length} agents`);
    const planPrompt = buildPlanPrompt(prompt);
    const settled = await Promise.allSettled(
      this.members.map((member, i) =>
        member.plan
          .run(planPrompt, cwd, {
            signal,
            onUsage: (u) => reportUsage(`plan-${i}`, u),
            onMessage,
            logPath: subLogPath(logPath, `plan-${i}`),
          })
          .then((result) => ({ memberIndex: i, result })),
      ),
    );

    // An abort must tear down the whole iteration, not be mistaken for a
    // survivable per-agent planning failure.
    if (signal?.aborted) throw new Error(ABORT_MESSAGE);

    const survivors = settled
      .filter(
        (
          s,
        ): s is PromiseFulfilledResult<{
          memberIndex: number;
          result: AgentResult;
        }> => s.status === "fulfilled",
      )
      .map((s) => s.value);

    if (survivors.length === 0) {
      // Preserve the orchestrator's immediate-abort contract: if every planner
      // hit a permanent error (e.g. quota/credit exhaustion), rethrow it rather
      // than collapsing to a generic error the orchestrator would retry.
      const reasons = settled
        .filter((s): s is PromiseRejectedResult => s.status === "rejected")
        .map((s) => s.reason);
      const permanent = reasons.find(
        (r): r is PermanentAgentError => r instanceof PermanentAgentError,
      );
      if (permanent && reasons.every((r) => r instanceof PermanentAgentError)) {
        throw permanent;
      }
      throw new Error("panel: all planning agents failed");
    }

    const plans: (PanelPlan & { memberIndex: number })[] = survivors.map(
      (s, idx) => {
        const out = s.result.output as unknown as Partial<PlanOutput>;
        return {
          index: idx,
          memberIndex: s.memberIndex,
          model: this.members[s.memberIndex]!.model,
          plan: typeof out.plan === "string" ? out.plan : "",
          approach: typeof out.approach === "string" ? out.approach : "",
        };
      },
    );

    // ---- Discuss stage (optional): members react to each other's plans ----
    // Needs 2+ survivors to be a debate; otherwise it is skipped.
    const rounds: DiscussRound[] = [];
    if (this.discussRounds > 0 && plans.length >= 2) {
      for (let round = 1; round <= this.discussRounds; round++) {
        onMessage?.(`panel: discussion round ${round}/${this.discussRounds}`);
        const discussPrompt = buildDiscussPrompt(prompt, plans, rounds);
        const settledOpinions = await Promise.allSettled(
          plans.map((p) =>
            this.members[p.memberIndex]!.discuss.run(discussPrompt, cwd, {
              signal,
              onUsage: (u) =>
                reportUsage(`discuss-r${round}-${p.memberIndex}`, u),
              onMessage,
              logPath: subLogPath(
                logPath,
                `discuss-r${round}-${p.memberIndex}`,
              ),
            }).then((result) => ({ model: p.model, result })),
          ),
        );
        if (signal?.aborted) throw new Error(ABORT_MESSAGE);

        const opinions = settledOpinions
          .filter(
            (
              s,
            ): s is PromiseFulfilledResult<{
              model: string;
              result: AgentResult;
            }> => s.status === "fulfilled",
          )
          .map((s) => {
            const out = s.value.result
              .output as unknown as Partial<DiscussOutput>;
            return {
              round,
              model: s.value.model,
              opinion: typeof out.opinion === "string" ? out.opinion : "",
            };
          })
          .filter((o) => o.opinion.trim().length > 0);

        if (opinions.length > 0) rounds.push(opinions);
      }
    }

    // ---- Judge stage: pick a base plan and synthesize an improved one ----
    onMessage?.("panel: judge selecting and synthesizing a plan");
    const judgeRes = await this.judge.run(
      buildJudgePrompt(prompt, plans, rounds),
      cwd,
      {
        signal,
        onUsage: (u) => reportUsage("judge", u),
        onMessage,
        logPath: subLogPath(logPath, "judge"),
      },
    );
    if (signal?.aborted) throw new Error(ABORT_MESSAGE);

    const judged = judgeRes.output as unknown as Partial<JudgeOutput>;
    const chosen =
      typeof judged.chosen_index === "number" &&
      Number.isInteger(judged.chosen_index) &&
      judged.chosen_index >= 0 &&
      judged.chosen_index < plans.length
        ? plans[judged.chosen_index]!
        : plans[0]!;
    const synthesizedPlan =
      typeof judged.synthesized_plan === "string" &&
      judged.synthesized_plan.trim()
        ? judged.synthesized_plan
        : `${chosen.plan}\n\n${chosen.approach}`;

    // ---- Implement stage: the chosen plan's author implements + tests it ----
    onMessage?.(`panel: implementing with ${chosen.model}`);
    const implResult = await this.members[chosen.memberIndex]!.implement.run(
      buildImplementPrompt(prompt, synthesizedPlan),
      cwd,
      {
        signal,
        onUsage: (u) => reportUsage("implement", u),
        onMessage,
        logPath,
      },
    );

    return {
      output: implResult.output,
      usage: this.sumUsage(usageByKey, estimated),
    };
  }

  async close(): Promise<void> {
    const agents = [
      ...this.members.flatMap((m) => [m.plan, m.discuss, m.implement]),
      this.judge,
    ];
    for (const agent of agents) {
      try {
        await agent.close?.();
      } catch {
        // Best-effort cleanup only.
      }
    }
  }

  private sumUsage(
    usageByKey: Map<string, TokenUsage>,
    estimated: boolean,
  ): TokenUsage {
    const total = emptyUsage();
    for (const usage of usageByKey.values()) {
      total.inputTokens += usage.inputTokens;
      total.outputTokens += usage.outputTokens;
      total.cacheReadTokens += usage.cacheReadTokens;
      total.cacheCreationTokens += usage.cacheCreationTokens;
    }
    if (estimated) total.estimated = true;
    return total;
  }
}
