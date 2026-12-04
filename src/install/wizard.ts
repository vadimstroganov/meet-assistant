// The installer's questions and the checks behind them (docs/design-v2.md §4.3): the DeepInfra key is proven with a
// half-second silent transcription (cost: nothing measurable), the Voyage key with one tiny embedding, and the AI CLIs
// are asked who they are signed in as, with the login shell's environment, never with a model call.

import { wav16kMono } from "../recorder/audio-codec";
import { ENDPOINT as DEEPINFRA_ENDPOINT, MODEL as DEEPINFRA_MODEL } from "../recorder/stt/deepinfra";
import type { Env, Run } from "../platform/process";
import { whichOn } from "../platform/shell-env";

export type KeyCheck =
  | { ok: true }
  | { ok: false; kind: "rejected" | "no_balance" | "rate_limited" | "unreachable"; message: string };

const VERIFY_TIMEOUT_MS = 30_000;

/** A 0.5 s silent WAV to DeepInfra's Whisper: 200 proves the key; 401/403 reject it; 402 means no balance. */
export async function verifyDeepinfraKey(key: string, fetchFn: typeof fetch): Promise<KeyCheck> {
  const form = new FormData();
  form.append("file", new Blob([wav16kMono(new Int16Array(8000))], { type: "audio/wav" }), "silence.wav");
  form.append("model", DEEPINFRA_MODEL);
  form.append("response_format", "json");
  let response: Response;
  try {
    response = await fetchFn(DEEPINFRA_ENDPOINT, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS) });
  } catch (error) {
    return { ok: false, kind: "unreachable", message: `DeepInfra did not answer (${error instanceof Error ? error.message : String(error)}); the key is kept unchecked` };
  }
  if (response.ok) return { ok: true };
  if (response.status === 401 || response.status === 403) return { ok: false, kind: "rejected", message: "DeepInfra rejected this key (check it at https://deepinfra.com/dash/api_keys)" };
  if (response.status === 402) return { ok: false, kind: "no_balance", message: "DeepInfra accepted the key but the account has no balance: add funds, recorded calls wait until then" };
  if (response.status === 429) return { ok: false, kind: "rate_limited", message: "DeepInfra is rate limiting right now; the key is kept unchecked" };
  return { ok: false, kind: "unreachable", message: `DeepInfra answered HTTP ${response.status}; the key is kept unchecked` };
}

/** One tiny embedding with the configured model: 200 proves the key; 429 usually means no payment method yet. */
export async function verifyVoyageKey(key: string, model: string, dim: number, url: string, fetchFn: typeof fetch): Promise<KeyCheck> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ input: ["meet assistant"], model, input_type: "document", output_dimension: dim }),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, kind: "unreachable", message: `Voyage did not answer (${error instanceof Error ? error.message : String(error)}); the key is kept unchecked` };
  }
  if (response.ok) return { ok: true };
  if (response.status === 401 || response.status === 403) return { ok: false, kind: "rejected", message: "Voyage rejected this key (check it at https://dashboard.voyageai.com)" };
  if (response.status === 429) return { ok: false, kind: "rate_limited", message: "Voyage limits accounts without a payment method to a few requests a minute: add one at https://dashboard.voyageai.com (the free tokens stay free)" };
  return { ok: false, kind: "unreachable", message: `Voyage answered HTTP ${response.status}; the key is kept unchecked` };
}

export interface ClaudeIdentity {
  path: string;
  loggedIn: boolean;
  email: string | null;
  plan: string | null;
  authMethod: string | null;
}

export interface CodexIdentity {
  path: string;
  loggedIn: boolean;
  /** "chatgpt" (a subscription) or "api-key" (billed to the API). */
  method: "chatgpt" | "api-key" | null;
}

/** `claude auth status` (JSON; exit 0 when signed in), run with the captured login-shell environment. */
export async function detectClaude(run: Run, env: Env, configured: string | null): Promise<ClaudeIdentity | null> {
  const path = configured && configured.startsWith("/") ? configured : whichOn(configured ?? "claude", env.PATH);
  if (path === null) return null;
  const result = await run([path, "auth", "status"], { env, timeoutMs: 15_000 });
  if (result.code === 127) return null;
  try {
    const status = JSON.parse(result.stdout) as { loggedIn?: unknown; email?: unknown; subscriptionType?: unknown; authMethod?: unknown };
    return {
      path,
      loggedIn: status.loggedIn === true,
      email: typeof status.email === "string" ? status.email : null,
      plan: typeof status.subscriptionType === "string" ? status.subscriptionType : null,
      authMethod: typeof status.authMethod === "string" ? status.authMethod : null,
    };
  } catch {
    return { path, loggedIn: result.code === 0, email: null, plan: null, authMethod: null };
  }
}

/** `codex login status`: exit 0 and "Logged in using ChatGPT" (subscription) or an API key (billed). */
export async function detectCodex(run: Run, env: Env, configured: string | null): Promise<CodexIdentity | null> {
  const path = configured && configured.startsWith("/") ? configured : whichOn(configured ?? "codex", env.PATH);
  if (path === null) return null;
  const result = await run([path, "login", "status"], { env, timeoutMs: 15_000 });
  if (result.code === 127) return null;
  const text = `${result.stdout}\n${result.stderr}`;
  const method = /chatgpt/i.test(text) ? "chatgpt" : /api key/i.test(text) ? "api-key" : null;
  return { path, loggedIn: result.code === 0, method };
}

/** Claude model and effort for a plan: Max → opus, Pro and unknown → sonnet; medium effort either way. */
export function claudeDefaultsForPlan(plan: string | null): { model: string; effort: string } {
  return plan === "max" ? { model: "opus", effort: "medium" } : { model: "sonnet", effort: "medium" };
}

/** Models that cost extra beyond a subscription (or are unavailable on it): refused unless allow_paid_models. */
export function isPaidOnlyModel(model: string): boolean {
  const m = model.trim().toLowerCase();
  return m === "best" || m === "fable" || m === "opusplan" || m.endsWith("[1m]");
}

export function describeClaude(identity: ClaudeIdentity): string {
  if (!identity.loggedIn) return `claude (${identity.path}): not signed in (run \`claude\` and log in)`;
  const who = [identity.email, identity.plan === null ? null : `${identity.plan} plan`].filter(Boolean).join(", ");
  return `claude (${identity.path}): signed in${who === "" ? "" : ` as ${who}`}`;
}

export function describeCodex(identity: CodexIdentity): string {
  if (!identity.loggedIn) return `codex (${identity.path}): not signed in (run \`codex login\`)`;
  return `codex (${identity.path}): signed in${identity.method === "chatgpt" ? " with ChatGPT" : identity.method === "api-key" ? " with an API key (billed per use)" : ""}`;
}
