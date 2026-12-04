// Models a background job may use on a personal subscription. Claude's `best` and `fable` aliases need paid usage
// credits, the `[1m]` long-context variants bill extra usage, and `opusplan` switches models mid-run: none of that may
// happen unattended unless the user opts in with `allow_paid_models` (docs/design-v2.md §7, review finding 8).

import type { SummaryResult } from "../summarize/schema";

const PAID_ALIASES = new Set(["best", "fable", "opusplan"]);

/** Why `model` is refused, or null when it may run. */
export function paidModelProblem(model: string, allowPaidModels: boolean): string | null {
  if (allowPaidModels) return null;
  const m = model.trim().toLowerCase();
  if (PAID_ALIASES.has(m) || m.startsWith("fable") || m.endsWith("[1m]")) {
    return `claude_model "${model}" can bill paid usage credits; choose sonnet or opus, or set allow_paid_models to true`;
  }
  return null;
}

/** The fallback model for a claude run: sonnet, unless the configured model already is a sonnet. */
export function claudeFallbackModel(model: string): string | null {
  return /sonnet/i.test(model) ? null : "sonnet";
}

/** When the hourly limit stops a fallback, resume it before trying the same unavailable model again. */
export interface DeferredModelFallback { key?: string }

export async function runWithModelFallback<Model extends string | null>(options: {
  key: string;
  primary: Model;
  fallback?: Model;
  beforeAttempt?: () => void;
  deferred?: DeferredModelFallback;
  fallbackOnOverload?: boolean;
  run: (model: Model) => Promise<SummaryResult>;
}): Promise<SummaryResult> {
  const { key, primary, fallback, beforeAttempt, deferred, run } = options;
  const remembered = fallback !== undefined && deferred?.key === key;
  if (!remembered) {
    beforeAttempt?.();
    const result = await run(primary);
    if (result.ok || fallback === undefined ||
        (result.kind !== "model_unavailable" && !(options.fallbackOnOverload && result.kind === "overloaded"))) return result;
  }
  try {
    beforeAttempt?.();
  } catch (error) {
    if (deferred) deferred.key = key;
    throw error;
  }
  if (deferred?.key === key) delete deferred.key;
  return run(fallback!);
}
