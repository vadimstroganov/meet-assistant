import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretIfMissing, linkSecret, loadSecret, serviceProof } from "../../src/recorder/secret";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-secret-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("loadSecret only reads: a missing or empty file is null and nothing is created", () => {
  const file = join(root, "absent", "secret");
  expect(loadSecret(file)).toBeNull();
  expect(existsSync(join(root, "absent"))).toBe(false);
  const empty = join(root, "empty-secret");
  writeFileSync(empty, "\n");
  expect(loadSecret(empty)).toBeNull();
  const present = join(root, "present-secret");
  writeFileSync(present, "abc123\n");
  expect(loadSecret(present)).toBe("abc123");
});

test("createSecretIfMissing creates 32 random bytes as hex, 0600 in a 0700 directory, once", () => {
  const dir = join(root, "config", "meet-assistant");
  const file = join(dir, "secret");
  const first = createSecretIfMissing(file);
  expect(first.created).toBe(true);
  expect(first.secret).toMatch(/^[0-9a-f]{64}$/);
  expect(readFileSync(file, "utf8")).toBe(`${first.secret}\n`);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(createSecretIfMissing(file)).toEqual({ secret: first.secret, created: false });
  expect(loadSecret(file)).toBe(first.secret);
});

test("the proof and the link key are derived from the secret, never equal to it", () => {
  const proof = serviceProof("s3cret", "0123456789abcdef");
  expect(proof).toMatch(/^[0-9a-f]{64}$/);
  expect(serviceProof("s3cret", "0123456789abcdef")).toBe(proof);
  expect(serviceProof("other", "0123456789abcdef")).not.toBe(proof);
  expect(linkSecret("s3cret")).not.toBe("s3cret");
});
