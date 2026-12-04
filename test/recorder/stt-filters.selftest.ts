import { decide, collapseLoops, dropRepeatedShort } from "../../src/recorder/stt/filters";
import { buildRequests, toCall, SR } from "../../src/recorder/stt/requests";
import { wav16kMono } from "../../src/recorder/stt/deepinfra";

const cases: [string, number, string][] = [
  ["Продолжение следует...", 60, "drop"],
  ["Продолжение следует...", 2000, "drop"],
  ["Да.", 180, "keep"],
  ["Да.", 100, "keep"],
  ["Да.", 40, "drop"],
  ["Нет", 120, "keep"],
  ["Спасибо.", 220, "keep"],
  ["Спасибо.", 60, "drop"],
  ["Спасибо большое!", 400, "keep"],
  ["Субтитры сделал DimaTorzok", 3000, "drop"],
  ["Субтитры создавал DimaTorzok", 3000, "drop"],
  ["Редактор субтитров А.Синецкая Корректор А.Егорова", 3000, "drop"],
  ["Хорошо, давайте так и сделаем. Продолжение следует...", 1500, "keep"],
  ["♪♪♪", 3000, "drop"],
  ["[Музыка]", 3000, "drop"],
  ["ДИНАМИЧНАЯ МУЗЫКА", 3000, "drop"],
  ["Дякую.", 0, "drop"],
  ["Tchau.", 40, "drop"],
  ["Obrigado.", 20, "drop"],
  ["Мы обсудили релиз и дедлайн на пятницу, Лиза проверит мерж-реквест.", 1500, "keep"],
  ["Мы обсудили релиз и дедлайн на пятницу, Лиза проверит мерж-реквест.", 300, "drop"],
  ["Ну вот, короче, я посмотрел логи в OpenSearch, там ошибка в воркере повторяется каждые пять минут и падает по таймауту.", 1100, "keep"],
  ["Спасибо за внимание.", 700, "keep"],
  ["Подписывайтесь на канал!", 3000, "drop"],
];
let bad = 0;
for (const [text, voicedMs, want] of cases) {
  const d = decide({ channelId: "c", start: 0, end: 1, text }, { activeMs: voicedMs, voicedMs }, false);
  const got = d.keep ? "keep" : "drop";
  if (got !== want) bad++;
  console.log(got === want ? "ok " : "BAD", want, voicedMs, JSON.stringify(text), d.keep ? `-> ${JSON.stringify(d.text)} ${d.flags}` : d.reason);
}
console.log(collapseLoops("да да да да да да да да хорошо"), collapseLoops("да да да, конечно"), collapseLoops("я думаю я думаю я думаю я думаю что так"));
const items = [0, 5, 10, 15].map((t) => ({ start: t, end: t + 1, text: "Спасибо.", voicedMs: t === 10 ? 400 : 100 } as any));
dropRepeatedShort(items);
console.log(items.map((i) => i.dropped ?? "kept"));

const reqs = buildRequests("remote-1", [
  { start: 1 * SR, end: 3 * SR }, { start: 4 * SR, end: 5 * SR }, { start: 20 * SR, end: 22 * SR }, { start: 700 * SR, end: 1400 * SR },
]);
console.log(JSON.stringify(reqs.map((r) => ({ s: r.samples / SR, p: r.pieces.map((p) => [p.reqStart / SR, p.callStart / SR, p.len / SR]) }))));
console.log("map", toCall(reqs[0], 0.5), toCall(reqs[0], 4.2), toCall(reqs[0], 4.5), toCall(reqs[0], 5.2));
console.log("wav bytes", wav16kMono(new Int16Array(16000)).length);
process.exit(bad ? 1 : 0);
