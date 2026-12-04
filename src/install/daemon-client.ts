// Talking to the running daemon from the CLI and the installer: the same loopback HTTP the extension uses, with the
// same proof first (a process on the port that cannot prove the secret is not ours and never gets the bearer).

import { randomUUID } from "node:crypto";
import type { ServiceStatus } from "../../extension/src/shared";
import { serviceProof } from "../recorder/secret";
import { ROUTES } from "../recorder/wire-contract";

export interface DaemonAddress {
  port: number;
  /** null: no secret yet (then only the hello can be tried, and nothing is ours). */
  secret: string | null;
  fetch: typeof fetch;
}

export type HelloResult = "ours" | "foreign" | "no-secret" | "down";

const origin = (port: number) => `http://127.0.0.1:${port}`;

/** Who holds the port: our daemon (it proves the secret), someone else, a daemon without a secret, or nobody. */
export async function hello(address: DaemonAddress, timeoutMs = 2_000): Promise<HelloResult> {
  const nonce = randomUUID();
  let response: Response;
  try {
    response = await address.fetch(`${origin(address.port)}${ROUTES.hello}?nonce=${nonce}`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return "down";
  }
  if (response.status === 503) return "no-secret";
  if (!response.ok || address.secret === null) return "foreign";
  const body = (await response.json().catch(() => null)) as { proof?: unknown } | null;
  return body?.proof === serviceProof(address.secret, nonce) ? "ours" : "foreign";
}

export type DaemonReply<T> = { ok: true; status: number; body: T } | { ok: false; down: boolean; error: string };

/** A bearer request to our daemon (only after it proved the secret). */
export async function callDaemon<T = unknown>(address: DaemonAddress, method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 5_000): Promise<DaemonReply<T>> {
  const who = await hello(address);
  if (who === "down") return { ok: false, down: true, error: "the service is not running" };
  if (who === "no-secret") return { ok: false, down: false, error: "the service has no secret: run meet-assistant install --repair" };
  if (who === "foreign") return { ok: false, down: false, error: `another program answers on port ${address.port}` };
  let response: Response;
  try {
    response = await address.fetch(`${origin(address.port)}${path}`, {
      method,
      headers: { authorization: `Bearer ${address.secret}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { ok: false, down: true, error: error instanceof Error ? error.message : String(error) };
  }
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // plain text answer
  }
  if (response.status === 404) return { ok: false, down: false, error: `the running service does not know ${method} ${path} (an older version?)` };
  return { ok: true, status: response.status, body: parsed as T };
}

export async function daemonStatus(address: DaemonAddress): Promise<DaemonReply<ServiceStatus>> {
  return callDaemon<ServiceStatus>(address, "GET", ROUTES.status);
}
