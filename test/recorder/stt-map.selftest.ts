import { mapResponse, splitText } from "../../src/recorder/stt/map";
import { buildRequests, SR } from "../../src/recorder/stt/requests";
const [req] = buildRequests("remote-1", [{ start: 10 * SR, end: 13 * SR }, { start: 40 * SR, end: 43 * SR }]);
console.log(JSON.stringify(req.pieces.map((p) => [p.reqStart / SR, p.callStart / SR, p.len / SR])));
const r = {
  text: "", language: "ru", requestId: null,
  segments: [
    { start: 0.2, end: 6.5, text: " Привет, как дела? Всё хорошо, спасибо." },
    { start: 6.6, end: 7.0, text: " Продолжение следует..." },
  ],
  words: [
    { start: 0.2, end: 0.6, word: "Привет" }, { start: 0.7, end: 0.9, word: "как" }, { start: 0.9, end: 1.3, word: "дела" },
    { start: 4.1, end: 4.4, word: "Всё" }, { start: 4.4, end: 4.9, word: "хорошо" }, { start: 5.0, end: 5.6, word: "спасибо" },
    { start: 6.6, end: 7.0, word: "Продолжение" },
  ],
};
console.log(mapResponse(req, r as any));
console.log(splitText("Да — конечно. Ок", [["Да", "—"], ["конечно"], ["Ок"]]));
