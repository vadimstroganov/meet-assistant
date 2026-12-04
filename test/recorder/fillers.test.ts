import { expect, test } from "bun:test";
import { isFiller } from "../../src/recorder/stt/filters";

test("the fillers Whisper writes into other people's pauses are recognised, real sentences are not", () => {
  for (const t of ["Спасибо.", "Угу.", "Пока!", "До новых встреч!", "Всем пока.", "ага"]) expect(isFiller(t)).toBe(true);
  for (const t of ["Спасибо, Анна. У меня вопрос по бюджету.", "Да.", "Так договорились.", "Пока исходим из того, что ресурса не будет."]) {
    expect(isFiller(t)).toBe(false);
  }
});
