import { test, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { REPO_ROOT as PROJECT_ROOT } from "./helpers";

/**
 * The documentation is split across `README.md` and `docs/*.md`, so a link is the only thing
 * holding a fact and its reader together. Dead links and stale `#anchors` are the failure mode of
 * a split document: nothing throws, nothing fails to build, the page just quietly loses its
 * continuation. Review does not catch them either, which is why they are pinned here.
 */
function trackedMarkdown(): string[] {
  const listing = Bun.spawnSync(["git", "ls-files", "-z", "*.md", "docs/*.md"], {
    cwd: PROJECT_ROOT,
  });
  if (!listing.success) return [];
  return listing.stdout.toString().split("\0").filter(Boolean);
}

/** GitHub heading slug: lowercase, drop punctuation, spaces to hyphens. */
function headingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  for (const line of markdown.split("\n")) {
    const heading = line.match(/^#{1,6} +(.*)$/);
    if (!heading?.[1]) continue;
    slugs.add(
      heading[1]
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N} _-]/gu, "")
        .replace(/ /g, "-")
    );
  }
  return slugs;
}

const files = trackedMarkdown();

test("the documentation set is tracked and reachable from the README", () => {
  expect(files).toContain("README.md");
  const pages = files.filter((path) => path.startsWith("docs/") && path !== "docs/README.md");
  expect(pages.length).toBeGreaterThan(0);

  const indexPath = join(PROJECT_ROOT, "docs/README.md");
  const entry = readFileSync(join(PROJECT_ROOT, "README.md"), "utf8")
    + (existsSync(indexPath) ? readFileSync(indexPath, "utf8") : "");
  const unreachable = pages.filter((page) => !entry.includes(page.replace(/^docs\//, "")));
  expect(unreachable).toEqual([]);
});

test("every relative markdown link resolves to a file and an existing heading", () => {
  const broken: string[] = [];
  for (const file of files) {
    const text = readFileSync(join(PROJECT_ROOT, file), "utf8");
    for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const target = match[1]!;
      if (/^(https?:|mailto:)/.test(target)) continue;
      const [pathPart, anchor] = target.split("#") as [string, string?];
      const targetPath = pathPart === ""
        ? join(PROJECT_ROOT, file)
        : resolve(dirname(join(PROJECT_ROOT, file)), pathPart);
      if (!existsSync(targetPath)) {
        broken.push(`${file} -> ${target} (missing ${relative(PROJECT_ROOT, targetPath)})`);
        continue;
      }
      if (anchor === undefined || !targetPath.endsWith(".md")) continue;
      if (!headingSlugs(readFileSync(targetPath, "utf8")).has(anchor)) {
        broken.push(`${file} -> ${target} (no such heading)`);
      }
    }
  }
  expect(broken).toEqual([]);
});
