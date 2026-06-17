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

export function buildJudgePrompt(
  taskPrompt: string,
  plans: PanelPlan[],
): string {
  const rendered = plans
    .map(
      (p) =>
        `### Plan ${p.index} (by ${p.model})\nplan: ${p.plan}\napproach: ${p.approach}`,
    )
    .join("\n\n");

  return `## Panel judge mode

Several agents independently proposed plans for the next iteration of the task below. Compare them, then choose the strongest base plan and synthesize an improved plan that folds in the best ideas from the others. This is a SELECTION step only:

- Do NOT modify files, run builds/tests, or make commits.
- Inspect the repo and the task's notes/history as needed (read-only).

Output ONLY JSON with:
- chosen_index: the index of the base plan you build on (must be one of the indices listed below)
- synthesized_plan: the improved, self-contained plan the implementer will follow (concrete steps; may merge ideas across plans)
- rationale: a brief explanation of your choice

## Proposed plans

${rendered}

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
