// Prompt builders for --panel fusion. They wrap the orchestrator's normal
// iteration prompt (which already carries notes/history, the iteration number,
// and any commit-repair instructions) so the panel reuses all of that context
// without the orchestrator needing to know a panel is running.

export interface PanelPlan {
  // Position shown to the judge (0-based, over the surviving plans only).
  index: number;
  model: string;
  plan: string;
  approach: string;
}

// One agent's opinion in a --panel-discuss round.
export interface PanelOpinion {
  round: number; // 1-based
  model: string;
  opinion: string;
}

export type DiscussRound = PanelOpinion[];

function renderPlans(plans: PanelPlan[]): string {
  return plans
    .map(
      (p) =>
        `### Plan ${p.index} (by ${p.model})\nplan: ${p.plan}\napproach: ${p.approach}`,
    )
    .join("\n\n");
}

function renderRounds(rounds: DiscussRound[]): string {
  return rounds
    .map(
      (round, i) =>
        `### Round ${i + 1}\n` +
        round.map((o) => `- ${o.model}: ${o.opinion}`).join("\n"),
    )
    .join("\n\n");
}

export function buildPlanPrompt(taskPrompt: string): string {
  return `## Panel planning mode

You are one of several agents independently proposing a plan for the next iteration of the task below. This is a PLANNING step only:

- Do NOT modify files, run builds/tests, or make commits.
- Inspect the repo and the task's notes/history as needed (read-only), then propose the single best next step.

Output ONLY JSON with two fields:
- plan: a one or two sentence summary of the next step you propose
- approach: the concrete technical steps you would take

---

${taskPrompt}`;
}

export function buildDiscussPrompt(
  taskPrompt: string,
  plans: PanelPlan[],
  priorRounds: DiscussRound[],
): string {
  const priorBlock = priorRounds.length
    ? `\n\n## Opinions so far\n\n${renderRounds(priorRounds)}`
    : "";

  return `## Panel discussion mode

Several agents independently proposed plans for the next iteration of the task below. Review all the plans${priorRounds.length ? " and the opinions expressed so far" : ""}, then give your opinion to the judge: which plan(s) are strongest, what is worth combining, and what risks to avoid. Do NOT modify files or rewrite a full plan — just advise.

Output ONLY JSON with one field:
- opinion: your concise opinion for the judge

## Proposed plans

${renderPlans(plans)}${priorBlock}

## Task

${taskPrompt}`;
}

export function buildJudgePrompt(
  taskPrompt: string,
  plans: PanelPlan[],
  rounds: DiscussRound[] = [],
): string {
  const discussionBlock = rounds.length
    ? `\n\n## Discussion\n\n${renderRounds(rounds)}`
    : "";

  return `## Panel judge mode

Several agents independently proposed plans for the next iteration of the task below${rounds.length ? ", then discussed them" : ""}. Compare them, then choose the strongest base plan and synthesize an improved plan that folds in the best ideas from the others. This is a selection/synthesis step only: do NOT modify files, run builds/tests, or make commits.

Output ONLY JSON with:
- chosen_index: the index of the base plan you build on (must be one of the indices listed below)
- synthesized_plan: the improved, self-contained plan the implementer will follow (concrete steps; may merge ideas across plans)
- rationale: a brief explanation of your choice

## Proposed plans

${renderPlans(plans)}${discussionBlock}

## Task

${taskPrompt}`;
}

export function buildImplementPrompt(
  taskPrompt: string,
  synthesizedPlan: string,
): string {
  return `${taskPrompt}

## Selected plan (from the panel + judge)

Implement the following plan, synthesized from several agents' proposals. Follow it for this iteration:

${synthesizedPlan}`;
}
