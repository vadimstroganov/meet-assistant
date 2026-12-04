import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import {
  OUTPUT_LANGUAGE_PLACEHOLDER, UNASSIGNED_OWNER, languageName, renderPromptTemplate,
} from "../src/core/prompt";

test("known codes become language names and regions are ignored", () => {
  expect(languageName("en")).toBe("English");
  expect(languageName("ru")).toBe("Russian");
  expect(languageName("pt-BR")).toBe("Portuguese");
  expect(languageName(" RU ")).toBe("Russian");
});

test("an unknown value is passed through so a full language name also configures the prompt", () => {
  expect(languageName("Bahasa Indonesia")).toBe("Bahasa Indonesia");
  expect(languageName("xx")).toBe("xx");
});

test("rendering substitutes every occurrence of the placeholder", () => {
  const rendered = renderPromptTemplate(
    `Write in ${OUTPUT_LANGUAGE_PLACEHOLDER}. Only ${OUTPUT_LANGUAGE_PLACEHOLDER}.`,
    "ru"
  );
  expect(rendered).toBe("Write in Russian. Only Russian.");
});

test("a custom prompt without the placeholder is left untouched", () => {
  const custom = "Write the summary as haiku.";
  expect(renderPromptTemplate(custom, "ru")).toBe(custom);
});

/**
 * The shipped prompts and the code that reads their output must agree on both
 * halves of the contract: the language is configuration (a placeholder, never a
 * hardcoded language), and the owner sentinel is the fixed literal the grouping
 * in `renderActionItems`/`getActionItems` falls back to.
 */
test("the shipped summary prompt carries the language placeholder", () => {
  for (const name of ["summary.md"]) {
    const tpl = readFileSync(new URL(`../prompts/${name}`, import.meta.url)).toString();
    expect(tpl).toContain(OUTPUT_LANGUAGE_PLACEHOLDER);
  }
});

test("the summary prompt asks for the same unassigned-owner literal the code falls back to", () => {
  const tpl = readFileSync(new URL("../prompts/summary.md", import.meta.url)).toString();
  expect(tpl).toContain(`"${UNASSIGNED_OWNER}"`);
});
