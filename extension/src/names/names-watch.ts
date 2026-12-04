// repo-language: cyrillic-data (Meet's Russian UI labels quoted as measured).
// names-watch.ts — ISOLATED world. Emits NameEvents; never stops audio capture on a DOM heuristic.
import {
  bootstrapSelfName, captionControl, captionLines, chatMessages, hasLeaveControl, isLeaveClick, meetDocuments,
  meetingCode, normName, now, tileEntries, type CaptionSelectors, type TileEntry,
} from "./meet-dom";

export type NameEvent =
  | { type: "call.joined"; t: number; code: string; title: string; selfName: string | null }
  | { type: "call.leave_click"; t: number }
  | { type: "call.ended"; t: number; reason: "control_gone" | "url" | "pagehide" }
  // tile names incl. self; device -> name; self = the user's own device when the page shows which one it is
  | { type: "roster"; t: number; names: string[]; devices?: Record<string, string>; self?: string }
  | { type: "cap"; t: number; k: string; s: string; p: number; a: string; b?: 1 } // caption delta
  | { type: "captions.state"; t: number; state: "on" | "clicked" | "user_off" | "unavailable" | "unstable" }
  | { type: "dom.health"; t: number; leave: boolean; cc: 0 | 1 | 2; capTier: 0 | 1 | 2; chatTier: 0 | 1 | 2; tiles: number }
  | { type: "chat"; t: number; k: string; s: string; x: string; self?: 1; p?: 1; b?: 1; shown?: string };

export interface WatchOptions {
  win: Window;
  emit(e: NameEvent): void;
  configuredSelfName: string | null;
  // group = enable when >= 2 remote tiles; never = names come from elsewhere, leave the CC button to the user
  captionsPolicy(): "always" | "group" | "never";
  learned: CaptionSelectors | null;              // from chrome.storage.local
  saveLearned(s: CaptionSelectors): void;
  shown?(on: boolean): void;                     // Meet's CC button changed (and its state when a call starts)
  // Until then the page realm is switching CC off and on itself: those flips are not the user's, and the keeper waits.
  heldUntil?(): number;
  userCc?(on: boolean): void;                    // the user switched CC on or off themselves (see onInput)
  // The user switched CC off in this call, as kept outside this watcher: one started mid-call (the extension reloaded)
  // did not see them do it, and the keeper leaves CC off all the same.
  userOffKept?(): boolean;
}

const JOIN_STABLE_MS = 1500;   // listener content.js:77 ACTIVE_AFTER_MS
const GONE_STABLE_MS = 5000;   // > listener's 2500 (content.js:78): PiP / re-render headroom
const CC_CLICK_COOLDOWN_MS = 4000;
const CHECK_MIN_GAP_MS = 250;

/**
 * The user's own device: the one Meet marks "(Вы)", else the one device named like the user. The service drops every
 * caption of this device for the whole call, so a mark on a tile that names someone else is not trusted, and several
 * marked devices (the user presenting) are narrowed by the name; anything still ambiguous is left out.
 */
export function selfDevice(entries: TileEntry[], devices: Record<string, string>, selfName: string | null): string | null {
  const own = normName(selfName);
  const marked = [...new Set(entries.flatMap((e) => (e.self && e.device !== null ? [e.device] : [])))]
    .filter((d) => own === "" || devices[d] === undefined || devices[d] === own);
  if (marked.length === 1) return marked[0]!;
  if (own === "") return null;
  const named = (marked.length > 0 ? marked : Object.keys(devices)).filter((d) => devices[d] === own);
  return named.length === 1 ? named[0]! : null;
}

export function watchNames(o: WatchOptions): () => void {
  const { win, emit } = o;
  const doc = win.document;
  let phase: "idle" | "lobby" | "in_call" = "idle";
  let presentSince = 0, goneSince = 0, lastCheck = 0, joinedAt = 0;
  let selfName = o.configuredSelfName;
  let rosterKey = "", rosterNames: string[] = [];
  let learned = o.learned;
  const chatSeen = new WeakMap<Element, string>();
  let chatSeq = 0;
  const lineState = new WeakMap<Element, { k: string; s: string; text: string }>();
  let lineSeq = 0;
  // Keys must not repeat after an extension update re-injects the watcher into the same page (same page id).
  const keyPrefix = Math.random().toString(36).slice(2, 6);
  // Only lines already on screen when the watcher starts are "baseline" (their text predates us, so it carries no
  // timing). A line that appears later is real speech timing, even if Meet rendered it in a single mutation.
  let initialScan = true;
  // captions keeper
  let userHoldUntil = 0;
  let userOff = false, lastClick = 0, lastCcOn: boolean | null = null, flips: number[] = [], ccReported = "";

  const ccEmit = (state: Extract<NameEvent, { type: "captions.state" }>["state"]) => {
    if (state === ccReported) return;
    ccReported = state;
    emit({ type: "captions.state", t: now(), state });
  };

  function scanChat(t: number): 0 | 1 | 2 {
    try {
      const lines = chatMessages(doc);
      for (const line of lines) {
        const sig = `${line.sender}\u0000${line.text}`;
        if (chatSeen.get(line.el) === sig) continue; // already sent (an element re-rendered with the same message)
        chatSeen.set(line.el, sig);
        emit({ type: "chat", t, k: line.key ?? `${keyPrefix}-c${++chatSeq}`, s: line.sender, x: line.text, ...(line.self ? { self: 1 as const } : {}),
          ...(line.priv ? { p: 1 as const } : {}), ...(initialScan ? { b: 1 as const } : {}), ...(line.shown !== null ? { shown: line.shown } : {}) });
      }
      return lines.length === 0 ? 0 : lines[0]!.tier;
    } catch { return 0; } // a DOM heuristic never throws into the relay
  }

  function scanCaptions(t: number): 0 | 1 | 2 {
    const r = captionLines(doc, learned);
    if (r.learned && r.learned !== learned) { learned = r.learned; o.saveLearned(r.learned); }
    for (const line of r.lines) {
      let st = lineState.get(line.el);
      const first = st === undefined;
      if (st === undefined || st.s !== line.speaker) {         // element recycled for another speaker
        st = { k: `${keyPrefix}-${++lineSeq}`, s: line.speaker, text: "" };
        lineState.set(line.el, st);
      }
      if (line.text === st.text) continue;
      let p = 0;
      const max = Math.min(st.text.length, line.text.length);
      while (p < max && st.text.charCodeAt(p) === line.text.charCodeAt(p)) p += 1;
      emit({ type: "cap", t, k: st.k, s: line.speaker, p, a: line.text.slice(p), ...(first && initialScan ? { b: 1 as const } : {}) });
      st.text = line.text;
    }
    initialScan = false;
    return r.lines.length === 0 ? 0 : r.lines[0]!.tier;
  }

  function keepCaptions(): 0 | 1 | 2 {
    const t = now();
    const remotes = rosterNames.filter((n) => n !== selfName).length;
    const rosterUnknown = rosterNames.length === 0 && t - joinedAt > 20_000; // tiles unreadable → fail open
    const policy = o.captionsPolicy();
    const want = policy !== "never" && (rosterUnknown || (policy === "always" ? remotes >= 1 : remotes >= 2));
    const cc = captionControl(doc);
    if (cc === null) { if (want) ccEmit("unavailable"); return 0; }
    const changed = cc.on !== lastCcOn;
    const held = t < (o.heldUntil?.() ?? 0);
    if (changed) o.shown?.(cc.on);
    if (lastCcOn !== null && changed && !held) {
      flips = [...flips.filter((f) => t - f < 60_000), t];
    }
    lastCcOn = cc.on;
    if (cc.on) { ccEmit("on"); return cc.tier; }
    // The user's own click on CC wins: hold still while their toggle settles, then respect the state they chose.
    if (!want || userOff || o.userOffKept?.() === true || t < userHoldUntil || held) return cc.tier;
    if (flips.length > 4) { ccEmit("unstable"); return cc.tier; } // state semantics drifted: stop fighting
    if (t - lastClick < CC_CLICK_COOLDOWN_MS) return cc.tier;
    // Never in the check that first reads CC off: the page realm hears of that "off" by message, after the request the
    // click makes Meet send, and would take the stale "off" for the newer news.
    if (changed) return cc.tier;
    lastClick = t;
    cc.el.click();                                  // untrusted click works (step0 :639-641)
    ccEmit("clicked");
    return cc.tier;
  }

  function check(force = false): void {
    const t = now();
    if (!force && t - lastCheck < CHECK_MIN_GAP_MS) return;
    lastCheck = t;
    const code = meetingCode(win.location.pathname);
    if (code === null) {
      if (phase === "in_call") emit({ type: "call.ended", t, reason: "url" });
      phase = "idle"; presentSince = 0; goneSince = 0;
      return;
    }
    const present = hasLeaveControl(meetDocuments(win));
    if (phase !== "in_call") {
      phase = "lobby";
      if (!present) { presentSince = 0; return; }
      presentSince ||= t;
      if (t - presentSince < JOIN_STABLE_MS) return;
      phase = "in_call"; goneSince = 0; joinedAt = t;
      selfName ??= bootstrapSelfName(doc);
      userOff = false; flips = []; lastCcOn = null; ccReported = ""; // a new call in the same tab: a clean caption keeper
      emit({ type: "call.joined", t, code, title: doc.title.replace(/^Meet\s*[–-]\s*/u, ""), selfName });
    }
    if (present) goneSince = 0;
    else {
      goneSince ||= t;
      if (t - goneSince >= GONE_STABLE_MS) {
        emit({ type: "call.ended", t, reason: "control_gone" });
        phase = "lobby"; presentSince = 0; goneSince = 0;
        return;
      }
    }
    const entries = tileEntries(doc);
    const names = [...new Set(entries.flatMap((e) => (e.name === null ? [] : [e.name])))];
    // First name per device: tiles come before the people panel in the page, and a panel row never names better
    // (measured 2026-09-24: the panel's "Дополнительные действия" replaced the user's own name, last one winning).
    const devices: Record<string, string> = {};
    for (const e of entries) if (e.device !== null && e.name !== null && devices[e.device] === undefined) devices[e.device] = e.name;
    const self = selfDevice(entries, devices, selfName);
    // A device id that shows up later (a tile scrolled into view, the people panel opened) is news too.
    const key = [...names.slice().sort(), ...Object.entries(devices).map(([d, n]) => `${d}=${n}`).sort(), `self=${self ?? ""}`].join("\u0000");
    if (key !== rosterKey) {
      rosterKey = key;
      rosterNames = names;
      emit({ type: "roster", t, names, ...(Object.keys(devices).length > 0 ? { devices } : {}), ...(self !== null ? { self } : {}) });
    }
    const cc = keepCaptions();
    const chatTier = scanChat(t); // before scanCaptions: that one ends the initial scan
    const capTier = scanCaptions(t);
    if (force) emit({ type: "dom.health", t, leave: present, cc, capTier, chatTier, tiles: names.length });
  }

  // MutationObserver drives timing (timers are throttled in hidden tabs; captions keep mutating there).
  const mo = new (win as Window & typeof globalThis).MutationObserver(() => {
    const t = now();
    if (phase === "in_call") scanCaptions(t);   // exact mutation time for caption deltas; the chat waits for check()
    check();
  });
  mo.observe(doc.documentElement, { subtree: true, childList: true, characterData: true });
  const interval = win.setInterval(() => check(), 1000);     // debounce clock; >=1 s when hidden is fine
  const health = win.setInterval(() => { if (phase === "in_call") check(true); }, 60_000);
  // The user's own CC toggle, by any means: a click on the button, Meet's "c" shortcut, a menu or settings item. A
  // trusted click or key that changed the button within 800 ms is the user's choice, respected for the rest of the call;
  // the keeper's clicks and the page realm's blink are untrusted and never count.
  const onInput = (e: Event) => {
    if (phase !== "in_call") return;
    try {
      if (e.type === "click" && isLeaveClick(e)) emit({ type: "call.leave_click", t: now() }); // hint only: host menu may open
    } catch {
      // an odd target: the CC check below still runs
    }
    if (!e.isTrusted) return;
    const cc = captionControl(doc);
    if (cc === null) return;
    const before = cc.on;
    const onButton = e.type === "click" && e.composedPath().includes(cc.el);
    const k = e as KeyboardEvent;
    const shortcut = e.type === "keydown" && typeof k.key === "string" && k.key.toLowerCase() === "c" && !k.ctrlKey && !k.metaKey && !k.altKey;
    // Measured 2026-09-23: without this hold the keeper re-enabled captions a second after the user closed them,
    // before the 800 ms check below could record the choice.
    if (onButton || shortcut) userHoldUntil = now() + 3000;
    win.setTimeout(() => {
      const after = captionControl(doc);
      if (after === null) return;
      // Anything but the button itself counts only when CC changed, and not while the page realm blinks it.
      if (!onButton && (after.on === before || now() < (o.heldUntil?.() ?? 0))) return;
      userOff = !after.on;
      if (userOff) ccEmit("user_off");
      o.userCc?.(after.on);
      // Told again after every toggle of the user's: a quick on-off between two reads would otherwise go unseen.
      o.shown?.(after.on);
    }, 800);
  };
  doc.addEventListener("click", onInput, true);
  doc.addEventListener("keydown", onInput, true);
  const onPagehide = () => { if (phase === "in_call") emit({ type: "call.ended", t: now(), reason: "pagehide" }); };
  win.addEventListener("pagehide", onPagehide);
  check(true);
  return () => {
    mo.disconnect(); win.clearInterval(interval); win.clearInterval(health);
    doc.removeEventListener("click", onInput, true); doc.removeEventListener("keydown", onInput, true);
    win.removeEventListener("pagehide", onPagehide);
  };
}
