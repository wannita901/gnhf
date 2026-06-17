import { isAgentName, type AgentName } from "./config.js";

// Spawn-per-iteration agents only. Server/ACP agents (rovodev, opencode, acp:*)
// share a per-run session/HTTP server and would collide when run concurrently;
// supporting them needs per-member session isolation, deferred past v1.
export const PANEL_ELIGIBLE_AGENTS: readonly AgentName[] = [
  "claude",
  "codex",
  "copilot",
  "pi",
  "antigravity",
];

const DEFAULT_PANEL_SIZE = 3;
const DEFAULT_PANEL_AGENT: AgentName = "claude";

export class PanelConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PanelConfigError";
  }
}

export interface ResolvedPanel {
  models: AgentName[];
  judge: AgentName;
  discussRounds: number;
  warnings: string[];
}

function isPanelEligible(name: string): name is AgentName {
  return (
    isAgentName(name) && (PANEL_ELIGIBLE_AGENTS as string[]).includes(name)
  );
}

function eligibleList(): string {
  return PANEL_ELIGIBLE_AGENTS.join(", ");
}

/**
 * Resolve the panel from CLI options.
 * - `panel` is commander's value for `--panel [models]`: a comma-separated
 *   string, or `true` for the bare flag (falls back to the default agent ×N).
 * - An explicit model list sets N (duplicates allowed). Otherwise `--panel-size`
 *   (default 3) sets N for the same-model panel.
 * - If both an explicit list and a conflicting `--panel-size` are given, the
 *   list wins and a warning is returned.
 */
export function resolvePanel(opts: {
  panel: string | boolean;
  panelSize?: number;
  judge?: string;
  panelDiscuss?: number | boolean;
  defaultAgent?: string;
}): ResolvedPanel {
  const warnings: string[] = [];
  const fallback =
    opts.defaultAgent && isPanelEligible(opts.defaultAgent)
      ? opts.defaultAgent
      : DEFAULT_PANEL_AGENT;

  const explicit =
    typeof opts.panel === "string"
      ? opts.panel
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

  let models: string[];
  if (explicit.length >= 2) {
    // A multi-model list sets N exactly; --panel-size is redundant here.
    if (opts.panelSize !== undefined && opts.panelSize !== explicit.length) {
      warnings.push(
        `--panel-size ${opts.panelSize} ignored: --panel lists ${explicit.length} model(s)`,
      );
    }
    models = explicit;
  } else {
    // Bare flag (0 models) or a single model -> same model xN.
    const model = explicit.length === 1 ? explicit[0]! : fallback;
    const n = opts.panelSize ?? DEFAULT_PANEL_SIZE;
    if (!Number.isInteger(n) || n < 1) {
      throw new PanelConfigError(`--panel-size must be at least 1 (got ${n})`);
    }
    models = Array.from({ length: n }, () => model);
  }

  for (const model of models) {
    if (!isPanelEligible(model)) {
      throw new PanelConfigError(
        `Agent "${model}" cannot be used in a panel. Eligible agents: ${eligibleList()}.`,
      );
    }
  }

  if (models.length < 2) {
    warnings.push(
      `panel has only ${models.length} agent; fusion needs 2+ models for diversity`,
    );
  }

  const judge = opts.judge ?? models[0]!;
  if (!isPanelEligible(judge)) {
    throw new PanelConfigError(
      `Judge agent "${judge}" cannot be used. Eligible agents: ${eligibleList()}.`,
    );
  }

  let discussRounds = 0;
  if (opts.panelDiscuss !== undefined && opts.panelDiscuss !== false) {
    discussRounds = opts.panelDiscuss === true ? 1 : opts.panelDiscuss;
    if (!Number.isInteger(discussRounds) || discussRounds < 1) {
      throw new PanelConfigError(
        `--panel-discuss must be at least 1 (got ${discussRounds})`,
      );
    }
  }
  if (discussRounds > 0 && models.length < 2) {
    warnings.push(
      `--panel-discuss needs 2+ panel agents; discussion will be skipped`,
    );
  }

  return {
    models: models as AgentName[],
    judge: judge as AgentName,
    discussRounds,
    warnings,
  };
}
