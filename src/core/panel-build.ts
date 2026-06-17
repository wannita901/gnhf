import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgent, type CreateAgentOptions } from "./agents/factory.js";
import {
  buildJudgeOutputSchema,
  buildPlanOutputSchema,
} from "./agents/types.js";
import { isAgentName, type AgentName, type Config } from "./config.js";
import { getHeadCommit, restoreWorkingTree, stashWorkingTree } from "./git.js";
import { PanelRunner, type PanelMember } from "./panel.js";
import { resolvePanel } from "./panel-config.js";
import type { RunInfo } from "./run.js";

export interface BuiltPanel {
  runner: PanelRunner;
  models: AgentName[];
  judge: AgentName;
  warnings: string[];
}

// Shared agent options minus the per-stage schema override.
type BaseAgentOptions = Omit<CreateAgentOptions, "schema" | "schemaPath">;

/**
 * Resolve `--panel`/`--panel-size`/`--judge` into a PanelRunner. Writes the plan
 * and judge output schemas into the run dir so file-based agents (codex) can
 * point `--output-schema` at the right shape per stage. Throws PanelConfigError
 * on an invalid panel.
 */
export function buildPanel(params: {
  panel: string | boolean;
  panelSize?: number;
  judge?: string;
  runInfo: RunInfo;
  config: Config;
  baseAgentOptions: BaseAgentOptions;
}): BuiltPanel {
  const resolved = resolvePanel({
    panel: params.panel,
    panelSize: params.panelSize,
    judge: params.judge,
    defaultAgent: isAgentName(params.config.agent)
      ? params.config.agent
      : undefined,
  });

  const planSchemaPath = join(params.runInfo.runDir, "output-plan-schema.json");
  const judgeSchemaPath = join(
    params.runInfo.runDir,
    "output-judge-schema.json",
  );
  writeFileSync(
    planSchemaPath,
    JSON.stringify(buildPlanOutputSchema(), null, 2),
    "utf-8",
  );
  writeFileSync(
    judgeSchemaPath,
    JSON.stringify(buildJudgeOutputSchema(), null, 2),
    "utf-8",
  );

  const pathOverride = (model: AgentName) =>
    params.config.agentPathOverride[model];
  const argsOverride = (model: AgentName) =>
    params.config.agentArgsOverride?.[model];

  const members: PanelMember[] = resolved.models.map((model) => ({
    model,
    plan: createAgent(
      model,
      params.runInfo,
      pathOverride(model),
      argsOverride(model),
      {
        ...params.baseAgentOptions,
        schema: buildPlanOutputSchema(),
        schemaPath: planSchemaPath,
      },
    ),
    implement: createAgent(
      model,
      params.runInfo,
      pathOverride(model),
      argsOverride(model),
      { ...params.baseAgentOptions },
    ),
  }));

  const judge = createAgent(
    resolved.judge,
    params.runInfo,
    pathOverride(resolved.judge),
    argsOverride(resolved.judge),
    {
      ...params.baseAgentOptions,
      schema: buildJudgeOutputSchema(),
      schemaPath: judgeSchemaPath,
    },
  );

  return {
    runner: new PanelRunner({
      members,
      judge,
      isolatePlanStage: async (cwd, run) => {
        const baseSha = getHeadCommit(cwd);
        const stashed = stashWorkingTree(cwd);
        try {
          return await run();
        } finally {
          restoreWorkingTree(cwd, stashed, baseSha);
        }
      },
    }),
    models: resolved.models,
    judge: resolved.judge,
    warnings: resolved.warnings,
  };
}
