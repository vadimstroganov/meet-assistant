import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { captionLines, tileEntries } from "../../extension/src/names/meet-dom";

(globalThis as unknown as { CSS: { escape: (s: string) => string } }).CSS ??= { escape: (s: string) => s.replace(/[^\w-]/g, (c) => `\\${c}`) };

// Measured on 2026-09-23: with the people panel open (the host admitting guests), the structural caption reader
// took the panel rows - avatar, name, "More actions" button - for caption lines, learned their classes, and missed
// the real captions until the panel closed.
test("people-panel rows are never read as captions, even when the panel comes first", () => {
  const win = new Window({ url: "https://meet.google.com/abc-defg-hij" });
  const doc = win.document as unknown as Document;
  doc.body.innerHTML = `
    <div role="region" aria-label="Участники">
      <div class="row"><img src="a.png"><div><span class="nm">Boris Test</span></div>
        <div class="acts"><button aria-label="Дополнительные действия"><i aria-hidden="true">more_vert</i></button></div></div>
      <div class="row"><img src="b.png"><div><span class="nm">Anna Test</span></div>
        <div class="acts"><button>Разрешить</button></div></div>
    </div>
    <div role="region" aria-label="Субтитры">
      <div class="cap"><div class="who"><img src="c.png"><span class="spk">Boris Test</span></div><div class="txt">Спасибо, Анна.</div></div>
    </div>`;
  const first = captionLines(doc, null);
  expect(first.lines.map((l) => [l.speaker, l.text])).toEqual([["Boris Test", "Спасибо, Анна."]]);
  // Classes learned from a panel row in an earlier page must not bring the panel back either.
  const stale = captionLines(doc, { line: ".row", speaker: ".nm", text: ".acts" });
  expect(stale.lines.map((l) => l.speaker)).toEqual(["Boris Test"]);
});

// The same panel as Meet renders it while the host admits guests: its rows carry data-participant-id like the tiles,
// so the tile reader walks them too. Neither reader may take a control, a badge or a tooltip for a person.
test("people-panel rows with device ids: the tile reader keeps names only, captions stay the captions", () => {
  const win = new Window({ url: "https://meet.google.com/abc-defg-hij" });
  const doc = win.document as unknown as Document;
  doc.body.innerHTML = `
    <div role="region" aria-label="Участники">
      <div class="row" data-participant-id="spaces/s/devices/453"><img src="a.png">
        <div><span class="notranslate">Посетитель</span><span class="notranslate">Boris Test</span></div>
        <div class="acts"><button aria-label="Дополнительные действия"><i aria-hidden="true">more_vert</i></button>
          <div role="tooltip">Дополнительные действия</div></div></div>
      <div class="row" data-participant-id="spaces/s/devices/454"><img src="b.png">
        <div><span class="nm">Anna Test</span><span class="notranslate" aria-hidden="true">Посетитель</span></div>
        <div class="acts"><button>Разрешить</button><div role="tooltip">Разрешить</div></div></div>
    </div>
    <div role="region" aria-label="Субтитры">
      <div class="cap"><div class="who"><img src="c.png"><span class="spk">Boris Test</span></div><div class="txt">Спасибо, Анна.</div></div>
    </div>`;
  expect(tileEntries(doc)).toEqual([{ name: "Boris Test", device: "spaces/s/devices/453", self: false }]);
  expect(captionLines(doc, null).lines.map((l) => [l.speaker, l.text])).toEqual([["Boris Test", "Спасибо, Анна."]]);
});
