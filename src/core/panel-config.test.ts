import { describe, expect, it } from "vitest";
import { PanelConfigError, resolvePanel } from "./panel-config.js";

describe("resolvePanel", () => {
  it("uses an explicit multi-model list verbatim (N = count)", () => {
    const r = resolvePanel({ panel: "claude,codex" });
    expect(r.models).toEqual(["claude", "codex"]);
    expect(r.judge).toBe("claude");
    expect(r.warnings).toEqual([]);
  });

  it("allows duplicate models in the list", () => {
    const r = resolvePanel({ panel: "claude,claude,codex" });
    expect(r.models).toEqual(["claude", "claude", "codex"]);
  });

  it("expands a single model to panel-size copies (default 3)", () => {
    expect(resolvePanel({ panel: "claude" }).models).toEqual([
      "claude",
      "claude",
      "claude",
    ]);
    expect(resolvePanel({ panel: "codex", panelSize: 2 }).models).toEqual([
      "codex",
      "codex",
    ]);
  });

  it("treats the bare flag (true) as the default agent xN", () => {
    const r = resolvePanel({ panel: true });
    expect(r.models).toEqual(["claude", "claude", "claude"]);
  });

  it("honors a panel-eligible default agent for the bare flag", () => {
    expect(resolvePanel({ panel: true, defaultAgent: "codex" }).models).toEqual(
      ["codex", "codex", "codex"],
    );
    // ineligible default falls back to claude
    expect(
      resolvePanel({ panel: true, defaultAgent: "opencode" }).models,
    ).toEqual(["claude", "claude", "claude"]);
  });

  it("warns and lets the model list win when --panel-size conflicts", () => {
    const r = resolvePanel({ panel: "claude,codex,pi", panelSize: 2 });
    expect(r.models).toHaveLength(3);
    expect(r.warnings.some((w) => w.includes("--panel-size 2 ignored"))).toBe(
      true,
    );
  });

  it("does not warn when --panel-size matches the explicit count", () => {
    const r = resolvePanel({ panel: "claude,codex", panelSize: 2 });
    expect(r.warnings).toEqual([]);
  });

  it("warns when the panel has fewer than 2 agents", () => {
    const r = resolvePanel({ panel: "claude", panelSize: 1 });
    expect(r.models).toEqual(["claude"]);
    expect(r.warnings.some((w) => w.includes("needs 2+"))).toBe(true);
  });

  it("rejects server/acp/unknown agents", () => {
    expect(() => resolvePanel({ panel: "claude,rovodev" })).toThrow(
      PanelConfigError,
    );
    expect(() => resolvePanel({ panel: "opencode" })).toThrow(PanelConfigError);
    expect(() => resolvePanel({ panel: "acp:gemini" })).toThrow(
      PanelConfigError,
    );
    expect(() => resolvePanel({ panel: "bogus" })).toThrow(PanelConfigError);
  });

  it("rejects panel-size < 1", () => {
    expect(() => resolvePanel({ panel: "claude", panelSize: 0 })).toThrow(
      PanelConfigError,
    );
  });

  it("resolves an explicit judge and rejects an ineligible one", () => {
    expect(resolvePanel({ panel: "claude,codex", judge: "codex" }).judge).toBe(
      "codex",
    );
    expect(() =>
      resolvePanel({ panel: "claude,codex", judge: "opencode" }),
    ).toThrow(PanelConfigError);
  });

  it("resolves discuss rounds (absent=0, bare=1, value=N)", () => {
    expect(resolvePanel({ panel: "claude,codex" }).discussRounds).toBe(0);
    expect(
      resolvePanel({ panel: "claude,codex", panelDiscuss: true }).discussRounds,
    ).toBe(1);
    expect(
      resolvePanel({ panel: "claude,codex", panelDiscuss: 3 }).discussRounds,
    ).toBe(3);
  });

  it("rejects discuss rounds < 1 when explicitly given", () => {
    expect(() =>
      resolvePanel({ panel: "claude,codex", panelDiscuss: 0 }),
    ).toThrow(PanelConfigError);
  });

  it("warns that discuss is skipped on a sub-2-agent panel", () => {
    const r = resolvePanel({
      panel: "claude",
      panelSize: 1,
      panelDiscuss: 1,
    });
    expect(r.discussRounds).toBe(1);
    expect(r.warnings.some((w) => w.includes("--panel-discuss needs 2+"))).toBe(
      true,
    );
  });
});
