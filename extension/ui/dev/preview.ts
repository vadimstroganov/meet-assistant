// Serves the popup and the meetings page with a fake `chrome` (mock-chrome.ts) so every state can be looked at in a
// normal browser tab: bun run extension/ui/dev/preview.ts, then http://127.0.0.1:47399/popup.html?s=recording
// (scenarios are listed in mock-chrome.ts). Builds on every request, so edits show up on reload.

import { existsSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";

const ui = join(import.meta.dir, "..");
const PORT = Number(process.env.PREVIEW_PORT ?? 47399);
// In the preview the popup floats on a grey desk, like a real popup under the toolbar.
const DESK = `<style>html{background:#dfe6e2!important}@media(prefers-color-scheme:dark){html{background:#111325!important}}body.popup{margin:24px auto;border-radius:12px;box-shadow:0 14px 40px rgb(0 0 0/.22)}</style>`;

async function bundle(entry: string): Promise<string> {
  const result = await Bun.build({ entrypoints: [entry], target: "browser", format: entry.endsWith("mock-chrome.ts") ? "iife" : "esm", minify: false });
  if (!result.success) throw new Error(result.logs.map(String).join("\n"));
  return result.outputs[0]!.text();
}

Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(request) {
    const path = new URL(request.url).pathname.replace(/^\/+/u, "") || "popup.html";
    try {
      if (path.endsWith(".html")) {
        const html = readFileSync(join(ui, path), "utf8")
          .replace("</head>", `${path === "popup.html" ? DESK : ""}<script src="mock.js"></script></head>`);
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
      if (path === "mock.js") return new Response(await bundle(join(ui, "dev", "mock-chrome.ts")), { headers: { "content-type": "text/javascript", "cache-control": "no-store" } });
      if (path === "popup.js" || path === "meetings.js") return new Response(await bundle(join(ui, path.replace(".js", ".ts"))), { headers: { "content-type": "text/javascript", "cache-control": "no-store" } });
      const file = normalize(join(ui, path));
      if (!file.startsWith(ui) || !existsSync(file)) return new Response("not found", { status: 404 });
      return new Response(Bun.file(file), { headers: { "cache-control": "no-store" } });
    } catch (error) {
      return new Response(String(error), { status: 500 });
    }
  },
});
console.log(`preview on http://127.0.0.1:${PORT}/popup.html?s=recording and /meetings.html?s=list`);
