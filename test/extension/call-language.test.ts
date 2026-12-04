// The language a call is spoken in: one list shared by the popup, the relay, Meet's captions and the service.
import { expect, test } from "bun:test";
import { DEFAULT_LANGUAGE, LANGUAGES, callLanguage, captionsLanguage } from "../../extension/src/shared";

test("Russian is the default and the first choice, English the second", () => {
  expect(DEFAULT_LANGUAGE).toBe("ru");
  expect(LANGUAGES.map((l) => l.code)).toEqual(["ru", "en"]);
  expect(LANGUAGES.map((l) => l.name)).toEqual(["Русский", "English"]);
});

test("only a listed code is a call language", () => {
  expect(callLanguage("en")).toBe("en");
  expect(callLanguage("ru")).toBe("ru");
  for (const bad of ["", "EN", "en-US", "de", "auto", " en", null, undefined, 7, {}]) expect(callLanguage(bad)).toBeNull();
});

test("Meet's captions are asked for in the call's language", () => {
  expect(captionsLanguage("ru")).toBe("ru-RU");
  expect(captionsLanguage("en")).toBe("en-US");
  expect(captionsLanguage("xx")).toBe("ru-RU"); // anything unlisted falls back to the default
});
