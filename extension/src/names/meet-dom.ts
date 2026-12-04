// repo-language: cyrillic-data (Meet's Russian UI labels and self marks).
// meet-dom.ts — the ONLY file that knows Meet's DOM (the relay reads it; the page realm clicks CC with it). Tiered:
// tier 1 = measured selector, tier 2 = structural / language-free fallback; each reports its tier
// so the service can record `dom.health` per call and mark holes instead of guessing.
import { isSelfMarked, normName, participantName, SELF_WORD } from "./labels";

export { normName };

// Wall clock, the same one PCM batches are stamped with (Date.now() at send time in the page realm). The monotonic
// performance clock stops during a laptop sleep, which would put caption words minutes away from their audio.
export const now = (): number => Date.now();

// Meet's installed app (a PWA) opens its calls under /_meet/; since 2026-10-20 a Meet tab opens them under /meet/ too.
export const MEETING_PATH = /^\/(?:_?meet\/)?([a-z]{3}-[a-z]{4}-[a-z]{3})\/?$/;
export const meetingCode = (pathname: string): string | null => MEETING_PATH.exec(pathname)?.[1] ?? null;

const CONTROL = 'button,[role="button"]';
const OVERLAY = '[role="dialog"],[role="menu"],[role="listbox"]';
const EXCLUDED_ROLES = new Set(["menu", "listbox", "dialog", "option", "menuitem", "button"]);
const LIGATURE_LIKE = /^[a-z0-9]+(?:_[a-z0-9]+)+$/; // mic_off, more_vert, closed_caption_off …

const role = (el: Element): string => (el.getAttribute("role") ?? "").trim().toLowerCase();

function hasExactTextNode(el: Element, token: string): boolean {
  const walker = el.ownerDocument.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */);
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    if ((n.nodeValue ?? "").trim() === token) return true;
  }
  return false;
}

/** Enabled controls holding a Material Symbols ligature text node exactly equal to `token`. Innermost only. */
export function controlsWithLigature(root: ParentNode, token: string): HTMLElement[] {
  const hits = [...root.querySelectorAll<HTMLElement>(CONTROL)].filter((el) =>
    !el.matches(':disabled,[aria-disabled="true"]') && hasExactTextNode(el, token));
  return hits.filter((el) => !hits.some((other) => other !== el && el.contains(other)));
}

/** Documents to search: the page plus a Document Picture-in-Picture window if Meet opened one (unverified). */
export function meetDocuments(win: Window): Document[] {
  const docs = [win.document];
  try {
    const pip = (win as unknown as { documentPictureInPicture?: { window: Window | null } })
      .documentPictureInPicture?.window;
    if (pip?.document) docs.push(pip.document);
  } catch { /* not exposed to this world */ }
  return docs;
}

// ---------- joined call / leave --------------------------------------------------------------
/** Presence only (connected + enabled). NOT visibility: the bar can be auto-hidden or moved to PiP. */
export const hasLeaveControl = (docs: Document[]): boolean =>
  docs.some((d) => controlsWithLigature(d, "call_end").length > 0);

export function isLeaveClick(e: Event): boolean {
  for (const t of e.composedPath()) {
    if (t instanceof Element && t.matches(CONTROL) && hasExactTextNode(t, "call_end")) return true;
  }
  return false;
}

// ---------- captions control -----------------------------------------------------------------
const CC_ENABLE = /\b(?:turn|switch)\s+on\s+(?:live\s+)?captions?\b|\benable\s+(?:live\s+)?captions?\b|включить\s+субтитры/iu;
const CC_DISABLE = /\b(?:turn|switch)\s+off\s+(?:live\s+)?captions?\b|\bdisable\s+(?:live\s+)?captions?\b|(?:выключить|отключить)\s+субтитры/iu;
export interface CcControl { el: HTMLElement; on: boolean; tier: 1 | 2 }

export function captionControl(doc: Document): CcControl | null {
  const outside = (el: Element) => el.closest(OVERLAY) === null;
  const off = controlsWithLigature(doc, "closed_caption_off").filter(outside);
  const on = controlsWithLigature(doc, "closed_caption").filter(outside);
  if (off.length + on.length === 1) return { el: (off[0] ?? on[0])!, on: on.length === 1, tier: 1 };
  if (off.length + on.length > 1) return null; // ambiguous → never click
  const b = doc.querySelector<HTMLElement>('button[jsname="RrG0hf"]'); // measured, compiled id
  if (b === null) return null;
  const label = `${b.getAttribute("aria-label") ?? ""} ${b.getAttribute("data-tooltip") ?? ""}`;
  const en = CC_ENABLE.test(label), dis = CC_DISABLE.test(label);
  return en === dis ? null : { el: b, on: dis, tier: 2 }; // label names the ACTION
}

// ---------- roster (tiles; People panel is NOT required) --------------------------------------
function hiddenWithin(el: Element, stop: Element): boolean {
  for (let c: Element | null = el; c !== null && c !== stop; c = c.parentElement) {
    if (c.getAttribute("aria-hidden") === "true") return true;
  }
  return false;
}
/** `el.closest(selector)` that stops below `stop`: a tile that is itself clickable still has a name inside. */
function withinMatch(el: Element, stop: Element, selector: string): boolean {
  for (let c: Element | null = el; c !== null && c !== stop; c = c.parentElement) {
    if (c.matches(selector)) return true;
  }
  return false;
}
/** Text of `el` minus aria-hidden descendants (Material icon <i aria-hidden> ligatures like "mic_off"). */
function visibleText(el: Element): string {
  const walker = el.ownerDocument.createTreeWalker(el, 4 /* SHOW_TEXT */);
  let out = "";
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    if (n.parentElement && !hiddenWithin(n.parentElement, el.parentElement ?? el)) out += n.nodeValue ?? "";
  }
  return normName(out);
}

export function tileNames(doc: Document): string[] {
  return [...new Set(tileEntries(doc).flatMap((e) => (e.name === null ? [] : [e.name])))];
}

const DEVICE_ID = /^spaces\/[^/]+\/devices\/[^/]+$/u;
const CONTROL_OR_MENU = 'button, [role="button"], [role="menu"]';
const NOT_A_NAME = `${CONTROL_OR_MENU}, [role="tooltip"]`;

/**
 * The user's own tile or row: its aria-label ends in "(Вы)", or a visible leaf reads just "Вы"/"(Вы)" (the probe's
 * "short marker leaf under a participant row", step0-results.md session 3).
 */
function selfMarked(tile: Element): boolean {
  if (isSelfMarked(tile.getAttribute("aria-label"))) return true;
  if (!/вы|you/iu.test(tile.textContent ?? "")) return false;
  for (const el of tile.querySelectorAll("*")) {
    if (el.childElementCount > 0 || hiddenWithin(el, tile) || withinMatch(el, tile, NOT_A_NAME)) continue;
    if (SELF_WORD.test(normName(el.textContent))) return true;
  }
  return false;
}

/**
 * The tile's tooltip, when it is not a control's: a tooltip beside a button describes the button ("Дополнительные
 * действия" in a people-panel row, measured 2026-09-24). The tile itself may hold buttons, so only a closer parent counts.
 */
function tooltipName(tile: Element): string | null {
  // A control's tooltip repeats its label, wherever Meet mounts it: the fullscreen control's "Полноэкранный режим"
  // reached a roster as a name (measured 2026-09-24; where its tooltip sat in the DOM was not saved).
  const labels = new Set([...tile.querySelectorAll(CONTROL)]
    .flatMap((c) => [c.getAttribute("aria-label"), c.getAttribute("data-tooltip")].map((l) => normName(l).toLowerCase())));
  for (const tip of tile.querySelectorAll('[role="tooltip"]')) {
    const box = tip.parentElement;
    if (withinMatch(tip, tile, CONTROL_OR_MENU) || (box !== null && box !== tile && box.querySelector(CONTROL) !== null)) continue;
    if (labels.has(normName(tip.textContent).toLowerCase())) continue;
    const name = participantName(tip.textContent);
    if (name !== null) return name;
  }
  return null;
}

export interface TileEntry {
  name: string | null;   // null only on the user's own tile when it shows no name (just "Вы")
  device: string | null; // spaces/<space>/devices/<n>, the id the caption channel uses
  self: boolean;         // carries Meet's self mark
}

/**
 * Names on tiles (and people-panel rows), each with the device it belongs to when the element says so
 * (`data-participant-id="spaces/<space>/devices/<n>"`, the same id the caption channel uses). Every text passes the
 * shared name filter: a panel row's "Посетитель" badge or "More actions" tooltip names nobody (measured 2026-09-24).
 */
export function tileEntries(doc: Document): TileEntry[] {
  const out: TileEntry[] = [];
  const seen = new Set<string>();
  for (const tile of doc.querySelectorAll("[data-participant-id]")) {
    let name: string | null = null, self = false;
    for (const s of tile.querySelectorAll("span.notranslate")) {
      // People-panel rows carry data-participant-id too, with a "More actions" button and a "Visitor" badge before or
      // after the name: a rejected text does not end the search.
      if (hiddenWithin(s, tile) || withinMatch(s, tile, NOT_A_NAME)) continue;
      const t = visibleText(s);
      name = participantName(t);
      if (name !== null) { self = isSelfMarked(t); break; }
    }
    name ??= tooltipName(tile);
    self ||= selfMarked(tile);
    if (name === null && !self) continue;
    const id = tile.getAttribute("data-participant-id") ?? "";
    const device = DEVICE_ID.test(id) ? id : null;
    const key = `${name}\u0000${device}\u0000${self}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, device, self });
  }
  return out;
}

/** Account display name from bootstrap data (listener meet.js:52-59). Config wins over this. */
export function bootstrapSelfName(doc: Document): string | null {
  for (const sc of doc.querySelectorAll("script")) {
    const t = sc.textContent ?? "";
    if (!t.includes("AF_initDataCallback")) continue;
    const m = t.match(/"[\w.+-]+@[\w.-]+","https:\/\/lh3[^"]+","([^"]+)"/);
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return null;
}

// ---------- caption lines --------------------------------------------------------------------
export interface CapLine { el: Element; speaker: string; text: string; tier: 1 | 2 }
export interface CaptionSelectors { line: string; speaker: string; text: string }
export const MEASURED_CAPTION_SELECTORS: CaptionSelectors = { line: ".nMcdL", speaker: ".NWpY1d", text: ".ygicle" };

function insideExcluded(el: Element): boolean {
  for (let c: Element | null = el; c !== null; c = c.parentElement) {
    if (c.tagName === "BUTTON" || EXCLUDED_ROLES.has(role(c))) return true;
  }
  return false;
}

// A caption line never carries controls; a people-panel row always does ("More actions", "Admit"). Measured on
// 2026-09-23: with the panel open, the structural reader took its rows for captions and learned their classes.
const hasControls = (el: Element): boolean => el.querySelector('button, [role="button"]') !== null;

function readByClasses(root: ParentNode, sel: CaptionSelectors, tier: 1 | 2): CapLine[] {
  const out: CapLine[] = [];
  for (const el of root.querySelectorAll(sel.line)) {
    if (insideExcluded(el) || hasControls(el)) continue;
    const speaker = normName(el.querySelector(sel.speaker)?.textContent);
    const textEl = el.querySelector(sel.text);
    if (speaker && textEl) out.push({ el, speaker, text: textEl.textContent ?? "", tier });
  }
  return out;
}

function textLeaves(root: Element): Element[] {
  if (root.tagName === "BUTTON" || EXCLUDED_ROLES.has(role(root))) return [];
  if (root.childElementCount === 0) return (root.textContent ?? "").trim() ? [root] : [];
  return [...root.children].flatMap(textLeaves);
}

/** caption-dom-shape.ts:123-147 simplified: line = [avatar(img)+short name] beside a text branch. */
function lineShape(line: Element): { speakerEl: Element; textEl: Element } | null {
  const kids = [...line.children];
  if (kids.length < 2) return null;
  for (const avatar of kids) {
    if (avatar.tagName !== "IMG" && avatar.querySelector("img") === null) continue;
    const speakerBranches = avatar.tagName === "IMG" ? kids.filter((k) => k !== avatar) : [avatar];
    for (const textEl of kids) {
      if (textEl === avatar || !(textEl.textContent ?? "").trim()) continue;
      for (const sb of speakerBranches) {
        if (sb === textEl) continue;
        const speakerEl = textLeaves(sb).find((l) => {
          const n = normName(l.textContent);
          return n.length > 0 && n.length <= 80 && !LIGATURE_LIKE.test(n);
        });
        if (speakerEl) return { speakerEl, textEl };
      }
    }
  }
  return null;
}

/** Tier 2: deepest [role=region][aria-label] (aria-label text is localised; only its presence is used). */
function readStructural(doc: Document): { lines: CapLine[]; learned: CaptionSelectors | null } {
  const regions = [...doc.querySelectorAll('[role="region"][aria-label]')]
    .filter((r) => !insideExcluded(r) && r.querySelector("img") !== null);
  const deepest = regions.filter((r) => !regions.some((o) => o !== r && r.contains(o)));
  for (const region of deepest) {
    const lines: CapLine[] = [];
    let learned: CaptionSelectors | null = null;
    for (const img of region.querySelectorAll("img")) {
      if (insideExcluded(img)) continue;           // language menus mount here when CC turns on (step0 :672-679)
      let cand = img.parentElement;
      for (let i = 0; cand !== null && cand !== region && i < 4; i += 1, cand = cand.parentElement) {
        const shape = lineShape(cand);
        if (shape === null) continue;
        if (hasControls(cand)) break; // a people-panel row, not a caption line
        if (!lines.some((l) => l.el === cand)) {
          lines.push({ el: cand, speaker: normName(shape.speakerEl.textContent), text: shape.textEl.textContent ?? "", tier: 2 });
          const cls = (e: Element) => (e.classList[0] ? `.${CSS.escape(e.classList[0])}` : null);
          const [l, s, t] = [cls(cand), cls(shape.speakerEl), cls(shape.textEl)];
          if (l && s && t) learned = { line: l, speaker: s, text: t };
        }
        break;
      }
    }
    if (lines.length > 0) return { lines, learned };
  }
  return { lines: [], learned: null };
}

/** Tier 1 measured classes → learned classes (cached) → structural. Empty = no line rendered (yet). */
export function captionLines(doc: Document, learned: CaptionSelectors | null): { lines: CapLine[]; learned: CaptionSelectors | null } {
  const t1 = readByClasses(doc, MEASURED_CAPTION_SELECTORS, 1);
  if (t1.length > 0) return { lines: t1, learned };
  if (learned !== null) {
    const tl = readByClasses(doc, learned, 2);
    if (tl.length > 0) return { lines: tl, learned };
  }
  return readStructural(doc);
}

// ---------- chat panel -----------------------------------------------------------------------
export interface ChatLine { el: Element; key: string | null; sender: string; text: string; self: boolean; priv: boolean; shown: string | null; tier: 1 | 2 }
export interface ChatSelectors { group: string; message: string; sender: string; time: string; text: string; id: string; own: string }
// Measured 2026-10-15 (build boq_meetingsuiserver_20261009.05_p0): a group of one sender's consecutive messages, its
// name and clock leaves, each message with its id attribute, the text element (not the pin hint or button beside it).
export const MEASURED_CHAT_SELECTORS: ChatSelectors = { group: ".Ss4fHf", message: ".RLrADb[data-message-id]", sender: ".poVWob", time: ".MuzmKe", text: '[jsname="dTKtvb"]', id: "data-message-id", own: ".ydIQ1d" };
const TIME_TEXT = /^\d{1,2}:\d{2}(?:\s?[AP]M)?$/iu;

// A multi-line message is sibling divs (or lines split by <br>); a link or span stays on its line. happy-dom's
// innerText is unreliable, so build it: a block child starts and ends a line, an inline one is read in place.
const BLOCK_TAGS = new Set(["DIV", "P"]);
function chatTextOf(node: Node, out: string[]): void {
  for (const c of node.childNodes) {
    if (c.nodeType === 3) out.push(c.textContent ?? "");
    else if (c.nodeType !== 1) continue;
    else if ((c as Element).tagName === "BR") out.push("\n");
    else if (BLOCK_TAGS.has((c as Element).tagName)) {
      out.push("\n");
      chatTextOf(c, out);
      out.push("\n");
    } else chatTextOf(c, out);
  }
}
function chatText(el: Element): string {
  const out: string[] = [];
  chatTextOf(el, out);
  return out.join("").split("\n").map((l) => l.trim()).filter((l) => l !== "").join("\n");
}

function chatByClasses(root: ParentNode, sel: ChatSelectors): ChatLine[] {
  const out: ChatLine[] = [];
  for (const group of root.querySelectorAll(sel.group)) {
    const own = group.matches(sel.own);
    const sender = normName(group.querySelector(sel.sender)?.textContent);
    if (!sender && !own) continue; // no name and not the user's own group: nothing to attribute the text to
    const shown = normName(group.querySelector(sel.time)?.textContent) || null;
    for (const el of group.querySelectorAll(sel.message)) {
      const textEl = el.querySelector(sel.text);
      if (textEl === null) continue;
      const text = chatText(textEl);
      if (!text) continue;
      out.push({ el, key: el.getAttribute(sel.id), sender: own ? "You" : sender, text, self: own, priv: false, shown, tier: 1 });
    }
  }
  return out;
}

/** Tier 2: a region whose children each hold a clock-like leaf and text leaves, and (unless it is the user's own) a short name leaf; no controls. */
function chatStructural(doc: Document): ChatLine[] {
  const regions = [...doc.querySelectorAll('[role="region"][aria-label]')].filter((r) => !insideExcluded(r));
  for (const region of regions) {
    const lines: ChatLine[] = [];
    for (const el of region.children) {
      if (hasControls(el)) continue; // a people-panel row
      const leaves = textLeaves(el).map((l) => ({ l, t: (l.textContent ?? "").trim() }));
      const time = leaves.find((x) => TIME_TEXT.test(x.t));
      if (time === undefined) continue;
      const rest = leaves.filter((x) => x !== time);
      const name = rest.length >= 2 ? rest.find((x) => x.t.length <= 80 && !LIGATURE_LIKE.test(x.t) && (SELF_WORD.test(x.t) || participantName(x.t) !== null)) : undefined;
      const body = rest.filter((x) => x !== name).map((x) => x.t).filter(Boolean);
      if (body.length === 0) continue;
      const sender = name === undefined ? "You" : normName(name.t);
      lines.push({ el, key: null, sender, text: body.join("\n"), self: name === undefined || SELF_WORD.test(sender) || isSelfMarked(sender), priv: false, shown: time.t, tier: 2 });
    }
    if (lines.length > 0) return lines;
  }
  return [];
}

/** Every message rendered in the chat panel, visible or not: the measured selectors first, the shape of the panel when they fail. */
export function chatMessages(doc: Document): ChatLine[] {
  const t1 = chatByClasses(doc, MEASURED_CHAT_SELECTORS);
  return t1.length > 0 ? t1 : chatStructural(doc);
}
