// The one filter that decides what is a person's name, shared by the tile reader and the service. The rejected strings
// marked "measured" are exactly what production rosters carried on 2026-09-23/24.
import { expect, test } from "bun:test";
import { isSelfMarked, normName, participantName } from "../../extension/src/names/labels";

test("Meet UI labels, tooltips and icon ligatures are not names", () => {
  const rejected = [
    "Дополнительные действия",                                                             // measured: self panel row
    "More actions",
    "Посетитель",                                                                          // measured: guest badge
    "Visitor",
    "Этот пользователь не вошел в аккаунт Google. Он может быть не тем, за кого себя выдает.", // measured: badge tooltip
    "Открепить презентацию пользователя Ruslan Test с главного экрана",                      // measured: tile control
    "Вы", "You", "(Вы)", "(You)", "Вы (показ)",
    "Организатор", "Organizer", "Host",
    "Разрешить", "Admit",
    "Показ", "Presentation",
    "more_vert", "mic_off",
    "devicesmore_vertДополнительные действия",                                             // measured: glued ligature
    "", "   ", "x".repeat(81),
    "  ДОПОЛНИТЕЛЬНЫЕ   действия ",
    "Вы показываете экран всем", "You're presenting to everyone",                          // wording assumed
    "Полноэкранный режим",                                                                 // measured: mufhg3ie tile
    "Full screen", "Fullscreen",
    "Ваши аннотации будут видны всем.",                                                    // measured
    "Закрепить мою презентацию на главном экране",                                          // measured
    "Подключение…", "Готово.", "Нажмите ОК.", "Click to pin it.",
    // Badges and controls, wording assumed.
    "Соорганизатор", "Co-host", "Организатор встречи", "Organizer of the meeting", "Meeting host", "Гость", "Guest",
    "Закреплено", "Pinned", "Закрепить", "Pin", "Открепить", "Unpin", "Поднятая рука", "Hand raised",
    "Ваша презентация", "Your presentation",
    "Презентация пользователя Ruslan Test", "Ruslan Test is presenting",
  ];
  for (const raw of rejected) expect([raw, participantName(raw)]).toEqual([raw, null]);
  for (const raw of [null, undefined, 42, {}]) expect(participantName(raw)).toBeNull();
});

test("real names pass unchanged", () => {
  const kept = [
    "Vadim Test", "Boris Test", "Anna Test", "Ruslan Test", "Ekaterina Demo", "Oleg Test", "Elena Test", "Probe Guest",
    "Ёлкина Мария", "Max", "Pin Wang", "Anna-Maria O'Neil", "Paulina K", "Guest Lecturer",
  ];
  for (const raw of kept) expect(participantName(raw)).toBe(raw);
});

test("a name may end in an initial or an abbreviation", () => {
  // Guests and external people show up like this; before, the tooltip rule dropped them and their captions with them.
  const kept = ["Alena T.", "Ivan P.", "Smith J.", "Иванов И.И.", "Иванов И. И.", "Martin Luther King Jr.", "Juan Pérez Ph.D.", "A."];
  for (const raw of kept) expect(participantName(raw)).toBe(raw);
  expect(participantName("Alena T. (Вы)")).toBe("Alena T.");
  expect(participantName("Иванов И.И. (показ)")).toBe("Иванов И.И.");
});

test("the self mark and a presentation suffix come off; only the self mark marks self", () => {
  expect(participantName("Vadim Test (Вы)")).toBe("Vadim Test");
  expect(isSelfMarked("Vadim Test (Вы)")).toBe(true);
  expect(isSelfMarked("Vadim Test (You)")).toBe(true);
  expect(participantName("Ruslan Test (показ)")).toBe("Ruslan Test");  // measured 2026-09-24
  expect(isSelfMarked("Ruslan Test (показ)")).toBe(false);
  expect(participantName("Guest Demo (Presentation)")).toBe("Guest Demo");
  expect(participantName("Vadim Test (Вы) (показ)")).toBe("Vadim Test");
  expect(isSelfMarked("Vadim Test (Вы) (показ)")).toBe(true);
  expect(isSelfMarked("Vadim Test")).toBe(false);
  expect(isSelfMarked(undefined)).toBe(false);
  expect(participantName("  Anna \n Test ")).toBe("Anna Test");
  expect(normName("  Anna \n Test ")).toBe("Anna Test");
});
