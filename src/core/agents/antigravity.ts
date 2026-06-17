import { execFileSync, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import {
  buildAgentOutputSchema,
  validateAgentOutput,
  type Agent,
  type AgentOutput,
  type AgentOutputSchema,
  type AgentResult,
  type AgentRunOptions,
  type TokenUsage,
  PermanentAgentError,
} from "./types.js";
import { parseAgentJson } from "./json-extract.js";
import { setupAbortHandler } from "./stream-utils.js";

// Google's Antigravity CLI (`agy`) is young: it has no stable `--json-schema`
// flag and `--output-format json` is still in flux, so we treat it as a plain
// "print" agent. We inject the output schema into the prompt and recover the
// final JSON object with json-extract (the same tier as pi/copilot), rather
// than relying on native structured output (the claude/codex tier).
//
// FLAGS TO VERIFY against `agy --help` before shipping (the CLI is pre-1.0):
//   --print        non-interactive one-shot mode
//   --yes          auto-approve tool calls (so the loop never blocks on a prompt)
//   -p "<prompt>"  the prompt
// When `agy --acp` lands (google-antigravity/antigravity-cli#31), prefer
// `gnhf --agent acp:agy` and delete this adapter.

interface AntigravityAgentDeps {
  bin?: string;
  extraArgs?: string[];
  platform?: NodeJS.Platform;
  schema?: AgentOutputSchema;
}

// agy reports no authoritative token usage, so we approximate from character
// counts (~4 chars/token) and mark the result estimated so totals render `~`.
function estimateTokens(charCount: number): number {
  return Math.ceil(charCount / 4);
}

function shouldUseWindowsShell(
  bin: string,
  platform: NodeJS.Platform,
): boolean {
  if (platform !== "win32") {
    return false;
  }

  if (/\.(cmd|bat)$/i.test(bin)) {
    return true;
  }

  if (/[\\/]/.test(bin)) {
    return false;
  }

  try {
    const resolved = execFileSync("where", [bin], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const firstMatch = resolved
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return firstMatch ? /\.(cmd|bat)$/i.test(firstMatch) : false;
  } catch {
    return false;
  }
}

function terminateAntigravityProcess(
  child: ReturnType<typeof spawn>,
  platform: NodeJS.Platform,
): void {
  if (platform === "win32" && child.pid) {
    try {
      execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
        stdio: "ignore",
      });
    } catch {
      // Best-effort: the process may have already exited.
    }
    return;
  }

  if (child.pid) {
    try {
      process.kill(-child.pid, "SIGTERM");
      return;
    } catch {
      // Fall back to the direct child if it was not started as a process group.
    }
  }

  child.kill("SIGTERM");
}

function buildAntigravityPrompt(
  prompt: string,
  schema: AgentOutputSchema,
): string {
  return `${prompt}

## gnhf final output contract

When the iteration is complete, your final response must be only valid JSON matching this JSON Schema. Do not wrap it in Markdown fences. Do not include prose before or after the JSON object.

${JSON.stringify(schema, null, 2)}`;
}

function buildAntigravityArgs(prompt: string, extraArgs?: string[]): string[] {
  const userArgs = extraArgs ?? [];
  const userSpecifiedApproval = userArgs.some(
    (arg) => arg === "--yes" || arg === "-y",
  );

  return [
    ...userArgs,
    "--print",
    ...(userSpecifiedApproval ? [] : ["--yes"]),
    "-p",
    prompt,
  ];
}

// Errors that won't get better by retrying (quota/billing). Conservative on
// purpose -- tune the pattern once real agy quota-exhaustion stderr is known.
function isPermanentAntigravityError(stderr: string): boolean {
  return /resource[_\s]?exhausted|quota|billing|credit balance/i.test(stderr);
}

export class AntigravityAgent implements Agent {
  name = "antigravity";

  private bin: string;
  private extraArgs?: string[];
  private platform: NodeJS.Platform;
  private schema: AgentOutputSchema;

  constructor(deps: AntigravityAgentDeps = {}) {
    this.bin = deps.bin ?? "agy";
    this.extraArgs = deps.extraArgs;
    this.platform = deps.platform ?? process.platform;
    this.schema =
      deps.schema ?? buildAgentOutputSchema({ includeStopField: false });
  }

  run(
    prompt: string,
    cwd: string,
    options?: AgentRunOptions,
  ): Promise<AgentResult> {
    const { onUsage, onMessage, signal, logPath } = options ?? {};

    return new Promise((resolve, reject) => {
      const logStream = logPath ? createWriteStream(logPath) : null;
      const augmentedPrompt = buildAntigravityPrompt(prompt, this.schema);

      const child = spawn(
        this.bin,
        buildAntigravityArgs(augmentedPrompt, this.extraArgs),
        {
          cwd,
          detached: this.platform !== "win32",
          shell: shouldUseWindowsShell(this.bin, this.platform),
          stdio: ["ignore", "pipe", "pipe"],
          env: process.env,
        },
      );

      if (
        setupAbortHandler(signal, child, reject, () =>
          terminateAntigravityProcess(child, this.platform),
        )
      ) {
        return;
      }

      // Surface an input-token estimate immediately so the renderer shows a
      // non-zero, clearly-estimated total while the iteration runs.
      const inputTokens = estimateTokens(augmentedPrompt.length);
      const emitUsage = (outputChars: number): TokenUsage => {
        const usage: TokenUsage = {
          inputTokens,
          outputTokens: estimateTokens(outputChars),
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          estimated: true,
        };
        onUsage?.({ ...usage });
        return usage;
      };
      emitUsage(0);

      let stdout = "";
      let stderr = "";

      child.stderr!.on("data", (data: Buffer) => {
        stderr += data.toString();
      });

      child.stdout!.on("data", (data: Buffer) => {
        logStream?.write(data);
        const text = data.toString();
        stdout += text;
        const visible = text.trim();
        if (visible) onMessage?.(visible);
      });

      child.on("error", (err) => {
        reject(new Error(`Failed to spawn agy: ${err.message}`));
      });

      child.on("close", (code) => {
        logStream?.end();

        if (code !== 0) {
          const detail = `agy exited with code ${code}: ${stderr}`;
          reject(
            isPermanentAntigravityError(stderr)
              ? new PermanentAgentError(
                  "antigravity quota or billing error - see gnhf.log",
                  detail,
                )
              : new Error(detail),
          );
          return;
        }

        if (!stdout.trim()) {
          reject(new Error("agy returned no output"));
          return;
        }

        let validated: AgentOutput | null = null;
        const parsed = parseAgentJson(stdout, (value) => {
          try {
            validated = validateAgentOutput(value, this.schema);
            return true;
          } catch {
            return false;
          }
        });

        if (parsed === null || validated === null) {
          reject(
            new Error(
              `agy output did not contain valid JSON matching the gnhf schema`,
            ),
          );
          return;
        }

        resolve({ output: validated, usage: emitUsage(stdout.length) });
      });
    });
  }
}
