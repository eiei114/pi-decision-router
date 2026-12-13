import { appendAuditEvent } from "./audit.ts";
import { loadConfig, type DecisionRouterConfig } from "./config.ts";
import { chooseFallback } from "./fallback.ts";
import { runChildAgent, type ChildAgentRun, type ModelHint } from "./child-agent.ts";
import type { DecisionAnswer, DecisionBatchResult, DecisionRequest } from "./types.ts";

export interface RouterOptions {
  config?: DecisionRouterConfig;
  runChild?: typeof runChildAgent;
}

export class DecisionRouter {
  readonly config: DecisionRouterConfig;
  private readonly runChild: typeof runChildAgent;

  constructor(options: RouterOptions = {}) {
    this.config = options.config || loadConfig();
    this.runChild = options.runChild || runChildAgent;
  }

  async decide(request: DecisionRequest, signal?: AbortSignal, model?: ModelHint): Promise<DecisionBatchResult> {
    const auditedAt = new Date().toISOString();
    if (!this.config.enabled) {
      const answers = request.questions.map((question) => chooseFallback(question));
      const result: DecisionBatchResult = {
        answers,
        child: { attempted: false, status: "disabled" },
        auditedAt,
      };
      await this.audit(request, result);
      return result;
    }

    let child: ChildAgentRun = {
      answers: [],
      plan: { command: "disabled", argsPrefix: [], shell: false, source: "disabled" },
      error: "child agent disabled",
    };
    if (this.config.childEnabled) {
      try {
        child = await this.runChild(
          {
            enabled: true,
            timeoutMs: this.config.timeoutMs,
            piBin: this.config.piBin,
            provider: this.config.provider,
            model: this.config.model,
          },
          { questions: request.questions, context: request.context.slice(0, this.config.maxContextChars), cwd: request.cwd, model },
          signal,
        );
      } catch (error) {
        child = {
          answers: [],
          plan: { command: "unavailable", argsPrefix: [], shell: false, source: "error" },
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const childById = new Map(child.answers.map((answer) => [answer.id, answer]));
    const answers = request.questions.map((question) => childById.get(question.id) || chooseFallback(question));
    const usedFallback = answers.some((answer) => answer.source === "fallback");
    const result: DecisionBatchResult = {
      answers,
      child: {
        attempted: this.config.childEnabled,
        status: child.answers.length > 0 && !usedFallback ? "selected" : usedFallback ? "fallback" : "error",
        ...(child.model ? { model: child.model } : {}),
        ...(child.plan ? { command: child.plan.command } : {}),
        ...(child.error ? { error: child.error } : {}),
      },
      auditedAt,
    };
    await this.audit(request, result);
    return result;
  }

  private async audit(request: DecisionRequest, result: DecisionBatchResult): Promise<void> {
    try {
      await appendAuditEvent(this.config.auditLogPath, {
        timestamp: result.auditedAt,
        cwd: request.cwd,
        toolName: request.toolName,
        questions: request.questions,
        answers: result.answers,
        child: result.child,
      });
    } catch {
      // A decision must not become interactive again because its audit path is unavailable.
    }
  }
}

/** Code points of an answer `reason` the decision notice keeps before the trailing `…`. */
export const DECISION_REASON_MAX_CODE_POINTS = 160;

// `label`, `value` and `reason` are model output, so a newline, tab or control
// character in them would break the one-answer-per-line notice. Collapse every
// run to a single space, the way the JSONL audit log keeps one record per line.
function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim();
}

// Counts code points, not UTF-16 units, so the cut never splits a surrogate pair.
function cutToCodePoints(text: string, limit: number): string {
  const points = Array.from(text);
  return points.length > limit ? `${points.slice(0, limit).join("")}…` : text;
}

export function formatDecisionResult(result: DecisionBatchResult): string {
  const lines = result.answers.map((answer) => {
    const value = oneLine(Array.isArray(answer.value) ? answer.value.join(", ") : answer.value);
    const reason = cutToCodePoints(oneLine(answer.reason), DECISION_REASON_MAX_CODE_POINTS);
    // `id` and `source` are local and bounded by construction, so they stay verbatim.
    return `- ${answer.id}: ${oneLine(answer.label)} (${value}) [${answer.source}] — ${reason}`;
  });
  // Each answer names its own source, so a mixed batch must not be reported as one label.
  const childCount = result.answers.filter((answer) => answer.source === "child-agent").length;
  const fallbackCount = result.answers.length - childCount;
  const source =
    childCount === result.answers.length
      ? "child-agent"
      : fallbackCount === result.answers.length
        ? "fallback"
        : `mixed: ${childCount} child-agent, ${fallbackCount} fallback`;
  return [`Automated decision (${source}):`, ...lines].join("\n");
}

export function modelHintFromContext(context: { model?: { provider?: string; id?: string } }): ModelHint | undefined {
  if (!context.model?.provider && !context.model?.id) return undefined;
  return { provider: context.model.provider, id: context.model.id };
}

export type { DecisionAnswer };
