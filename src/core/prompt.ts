/**
 * Contract shared by the editable prompt files in `prompts/` and the code that
 * feeds them. Two things must agree across that boundary:
 *
 * 1. the output language, which is configuration (`output_language`) and is
 *    substituted into the template instead of being hardcoded in the prompt;
 * 2. the owner sentinel, which is a fixed literal so that action items stay
 *    groupable no matter which language the summaries are written in.
 */

/** Placeholder replaced with the human-readable name of `output_language`.
 *  A custom prompt without the placeholder is passed through untouched: the
 *  language rule is then whatever that prompt states. */
export const OUTPUT_LANGUAGE_PLACEHOLDER = "{{OUTPUT_LANGUAGE}}";

/**
 * Owner of an action item nobody was assigned to. Deliberately NOT localized:
 * it is a grouping key for `get_action_items`/`list_owners`, and translating it
 * per configuration would split one bucket into one per language.
 */
export const UNASSIGNED_OWNER = "unassigned";

/** Codes worth spelling out for the model; anything else is passed through as
 *  written, so `output_language: "Bahasa Indonesia"` also works. */
const LANGUAGE_NAMES: Record<string, string> = {
  ar: "Arabic",
  cs: "Czech",
  de: "German",
  en: "English",
  es: "Spanish",
  fr: "French",
  he: "Hebrew",
  hi: "Hindi",
  it: "Italian",
  ja: "Japanese",
  ko: "Korean",
  nl: "Dutch",
  pl: "Polish",
  pt: "Portuguese",
  ro: "Romanian",
  ru: "Russian",
  sv: "Swedish",
  tr: "Turkish",
  uk: "Ukrainian",
  zh: "Chinese",
};

/** Maps a language code to the name written into the prompt. Regions are
 *  dropped for the lookup (`pt-BR` → Portuguese), unknown values are kept
 *  verbatim so a full language name configures the prompt just as well. */
export function languageName(language: string): string {
  const trimmed = language.trim();
  const code = trimmed.toLowerCase().split(/[-_]/)[0] ?? "";
  return LANGUAGE_NAMES[code] ?? trimmed;
}

/** Substitutes the configured output language into a prompt template. */
export function renderPromptTemplate(template: string, language: string): string {
  return template.replaceAll(OUTPUT_LANGUAGE_PLACEHOLDER, languageName(language));
}
