(() => {
  // src/recorder/wire-contract.ts
  var MAIN_HELLO = "gmc2-hello";
  var linkProofInput = (linkSecret, nonce) => `${linkSecret}:${nonce}`;
  // extension/src/shared.ts
  function userCcOffHolds(offIn, inCall) {
    return offIn !== null && offIn === inCall;
  }
  function framedOutsideMeet(isTop, ancestors) {
    if (isTop || ancestors === undefined || ancestors.length === 0)
      return false;
    return ancestors[ancestors.length - 1] !== "https://meet.google.com";
  }
  var MAX_BATCH_SAMPLES = 160000;
  function isAllZero(buffer) {
    const words = new Uint32Array(buffer, 0, buffer.byteLength >>> 2);
    for (let i = 0;i < words.length; i++)
      if (words[i] !== 0)
        return false;
    const tail = new Uint8Array(buffer, words.length * 4);
    for (let i = 0;i < tail.length; i++)
      if (tail[i] !== 0)
        return false;
    return true;
  }
  async function linkProof(digest, secret, nonce) {
    const bytes = await digest("SHA-256", new TextEncoder().encode(linkProofInput(secret, nonce)));
    return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  var TITLE_MAX = 200;
  function callTitle(value) {
    if (typeof value !== "string")
      return null;
    const title = value.replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim();
    const length = [...title].length;
    return length >= 1 && length <= TITLE_MAX ? title : null;
  }
  var LANGUAGES = [
    { code: "ru", name: "Русский", captions: "ru-RU", script: "Cyrillic" },
    { code: "en", name: "English", captions: "en-US", script: "Latin" }
  ];
  var DEFAULT_LANGUAGE = "ru";
  var DEFAULT_LANGUAGE_KEY = "defaultLanguage";
  function callLanguage(value) {
    return LANGUAGES.find((l) => l.code === value)?.code ?? null;
  }
  function isPageMessage(value) {
    if (typeof value !== "object" || value === null)
      return false;
    const m = value;
    if (typeof m.page !== "string")
      return false;
    if (m.type === "event")
      return typeof m.name === "string" && typeof m.t === "number" && typeof m.data === "object";
    const samples = m.samples;
    return m.type === "pcm" && typeof m.key === "string" && typeof m.kind === "string" && typeof m.seq === "number" && typeof m.t0 === "number" && typeof samples === "number" && Number.isInteger(samples) && samples >= 1 && samples <= MAX_BATCH_SAMPLES && Array.isArray(m.rms) && m.pcm instanceof ArrayBuffer && m.pcm.byteLength === (m.zero === true ? 0 : samples * 2);
  }

  // extension/src/health.ts
  var VOICE_RMS = 0.003;
  var WINDOW_MS = 100;
  var FRESH_MS = 30000;
  var SELF_LIVE_MS = 15000;
  var NO_PAGE_MS = 1e4;
  var NO_AUDIO_MS = 15000;
  var FAILING_MS = 1e4;
  var REMOTE_SILENT_MS = 30000;
  var CAPTION_SETTLE_MS = 3000;
  var CAPTION_WINDOW_MS = 20000;
  var CAPTIONS_NEEDED = 3;
  var SELF_VOICED_BEFORE_MS = 3000;
  var CARRIED_BEFORE_MS = 5000;
  var CARRIED_AFTER_MS = 500;
  var ROOM_PROOF_MS = 60000;
  var ROOM_REVISIONS = 20;
  var ROOM_UTTERANCES = 3;
  var KEEP_MS = 60000;
  var STALL = { windowMs: 45000, voicedMs: 15000, repeatMs: 5 * 60000, max: 3 };
  var PENDING_LIMIT = 2000;
  var SEVERITY = ["no_page", "no_audio", "disk_full", "service_down", "remote_silent"];

  class HealthTracker {
    now;
    startedAt;
    connectedAt = null;
    lastFreshAt = 0;
    lastSelfAt = 0;
    remoteVoicedAt = 0;
    remoteVoiced = [];
    selfVoiced = [];
    shareVoiced = [];
    selfLive = [];
    pending = [];
    remoteCaptions = [];
    evidence = new Map;
    room = new Set;
    failingSince = null;
    lastError;
    lastCaptionAt = 0;
    lost = 0;
    lostBefore = 0;
    constructor(now = Date.now) {
      this.now = now;
      this.startedAt = now();
    }
    pageConnected() {
      this.connectedAt ??= this.now();
    }
    batch(kind, t0, samples, sampleRate, rms, share = false) {
      const now = this.now();
      const end = t0 + samples / sampleRate * 1000;
      if (now - end < FRESH_MS) {
        this.lastFreshAt = now;
        if (kind === "self")
          this.lastSelfAt = now;
      }
      if (share) {
        rms.forEach((r, i) => {
          if (r > VOICE_RMS)
            this.shareVoiced.push(t0 + i * WINDOW_MS);
        });
        this.shareVoiced = this.shareVoiced.filter((start) => start >= now - KEEP_MS);
        return;
      }
      for (let i = 0;i < rms.length; i++) {
        if (!(rms[i] > VOICE_RMS))
          continue;
        const start = t0 + i * WINDOW_MS;
        if (kind === "self")
          this.selfVoiced.push(start);
        else {
          this.remoteVoicedAt = Math.max(this.remoteVoicedAt, start + WINDOW_MS);
          this.remoteVoiced.push(start + WINDOW_MS);
        }
      }
      if (kind === "self") {
        if (rms.some((x) => x !== 0))
          this.selfLive.push({ from: t0, to: end });
        this.selfLive = this.selfLive.filter((s) => s.to >= now - KEEP_MS);
        this.selfVoiced = this.selfVoiced.filter((start) => start >= now - KEEP_MS);
      } else
        this.remoteVoiced = this.remoteVoiced.filter((voicedEnd) => voicedEnd >= now - KEEP_MS);
    }
    captions(items, sentAt) {
      if (!Array.isArray(items))
        return;
      const now = this.now();
      const t = typeof sentAt === "number" && Number.isFinite(sentAt) ? Math.min(now, sentAt) : now;
      for (const item of items) {
        if (typeof item?.d !== "string")
          continue;
        this.pending.push({ d: item.d, t, u: typeof item.u === "number" ? item.u : null });
        this.lastCaptionAt = Math.max(this.lastCaptionAt, t);
      }
      this.pending = this.pending.filter((c) => c.t >= now - KEEP_MS).slice(-PENDING_LIMIT);
    }
    captionsStalled(since, windowMs, voicedMs) {
      const now = this.now();
      const from = Math.max(since, this.lastCaptionAt);
      if (now - from < windowMs)
        return false;
      const to = now - CAPTION_SETTLE_MS;
      return this.remoteVoiced.filter((end) => end > from && end <= to).length * WINDOW_MS >= voicedMs;
    }
    newCall() {
      this.lostBefore = this.lost;
    }
    evicted(batches) {
      if (typeof batches === "number" && Number.isFinite(batches))
        this.lost = Math.max(this.lost, batches);
    }
    delivery(ok, error) {
      if (ok) {
        this.failingSince = null;
        this.lastError = undefined;
      } else {
        this.failingSince ??= this.now();
        this.lastError = error;
      }
    }
    callActive(inCall) {
      return inCall || this.now() - this.lastSelfAt < SELF_LIVE_MS;
    }
    state(ctx) {
      const now = this.now();
      this.settleCaptions(ctx.speaker, now);
      const active = this.callActive(ctx.inCall);
      const live = active && ctx.recording;
      const found = new Map;
      if (this.connectedAt === null) {
        const since = active ? Math.max(ctx.joinedAt, this.startedAt) : this.startedAt;
        if (ctx.helloGaveUp || active && now - since > NO_PAGE_MS)
          found.set("no_page", since);
      } else if (live) {
        const since = Math.max(this.lastFreshAt, ctx.joinedAt, ctx.recordingFrom, this.connectedAt);
        if (now - since > NO_AUDIO_MS)
          found.set("no_audio", since);
      }
      if (ctx.recording && this.failingSince !== null && now - this.failingSince > FAILING_MS) {
        found.set(this.lastError === "disk_full" ? "disk_full" : "service_down", this.failingSince);
      }
      if (live) {
        const heard = this.remoteCaptions.filter((c) => c.t >= now - CAPTION_SETTLE_MS - CAPTION_WINDOW_MS && c.t <= now - CAPTION_SETTLE_MS && !this.inRoom(c.d, now));
        const since = Math.max(this.remoteVoicedAt, ctx.joinedAt, ctx.recordingFrom);
        if (heard.length >= CAPTIONS_NEEDED && now - since > REMOTE_SILENT_MS)
          found.set("remote_silent", since);
      }
      const problem = SEVERITY.find((p) => found.has(p)) ?? null;
      return { problem, since: problem === null ? null : found.get(problem), lost: this.lost - this.lostBefore };
    }
    inRoom(device, now) {
      if (this.room.has(device))
        return true;
      const e = this.evidence.get(device);
      return e !== undefined && e.micOnly > 0 && e.carried === 0 && e.quiet === 0 && now - this.remoteVoicedAt <= ROOM_PROOF_MS;
    }
    settleCaptions(speaker, now) {
      const ready = this.pending.filter((c) => c.t <= now - CAPTION_SETTLE_MS);
      if (ready.length > 0) {
        this.pending = this.pending.filter((c) => c.t > now - CAPTION_SETTLE_MS);
        for (const c of ready) {
          const who = speaker(c.d);
          if (who === "self")
            continue;
          const before = (voiced) => voiced.some((start) => start + WINDOW_MS >= c.t - SELF_VOICED_BEFORE_MS && start <= c.t);
          const mic = before(this.selfVoiced);
          if (who === "unknown") {
            if (!mic && !before(this.shareVoiced))
              this.remoteCaptions.push({ d: c.d, t: c.t });
            continue;
          }
          const e = this.evidence.get(c.d) ?? { micOnly: 0, carried: 0, quiet: 0, utterances: new Set, unconfirmed: [] };
          this.evidence.set(c.d, e);
          if (this.remoteVoiced.some((end) => end >= c.t - CARRIED_BEFORE_MS && end - WINDOW_MS <= c.t + CARRIED_AFTER_MS))
            e.carried++;
          else if (mic && this.remoteVoicedAt >= c.t - ROOM_PROOF_MS)
            e.unconfirmed.push({ t: c.t, u: c.u });
          else if (!mic && this.selfLive.some((s) => s.from <= c.t && c.t < s.to))
            e.quiet++;
          this.remoteCaptions.push({ d: c.d, t: c.t });
        }
      }
      for (const [device, e] of this.evidence) {
        e.unconfirmed = e.unconfirmed.filter((r) => {
          if (r.t < now - ROOM_PROOF_MS - CAPTION_SETTLE_MS)
            return false;
          if (this.remoteVoicedAt - WINDOW_MS <= r.t + CARRIED_AFTER_MS)
            return true;
          e.micOnly++;
          if (r.u !== null)
            e.utterances.add(r.u);
          return false;
        });
        if (e.micOnly >= ROOM_REVISIONS && e.utterances.size >= ROOM_UTTERANCES && e.micOnly >= e.carried + e.quiet)
          this.room.add(device);
      }
      this.remoteCaptions = this.remoteCaptions.filter((c) => c.t >= now - KEEP_MS);
    }
  }

  // extension/src/names/labels.ts
  var normName = (s) => (s ?? "").normalize("NFC").replace(/\s+/gu, " ").trim();
  var SELF_WORD = /^\(?\s*(?:you|вы)\s*\)?$/iu;
  var SUFFIXES = /(?:\s*\((?:you|вы|показ|презентация|presentation)\))+\s*$/iu;
  var LIGATURE = /[a-z0-9]{2,}_[a-z0-9]{2,}/u;
  var UI_SENTENCE = /^(?:вы\s|you['’]re\s|you\s+are\s)/iu;
  var PRESENTING = /^презентация\s+пользователя\s|\sis\s+presenting$/iu;
  var INITIAL_END = /(?:^|[\s.])(?:\p{Lu}\p{Ll}?\.)+$/u;
  var fold = (s) => normName(s).toLowerCase().replace(/ё/gu, "е");
  var UI_LABELS = new Set([
    "дополнительные действия",
    "more actions",
    "посетитель",
    "visitor",
    "полноэкранный режим",
    "full screen",
    "fullscreen",
    "организатор",
    "organizer",
    "host",
    "разрешить",
    "admit",
    "показ",
    "presentation",
    "презентация",
    "соорганизатор",
    "co-host",
    "организатор встречи",
    "organizer of the meeting",
    "meeting host",
    "гость",
    "guest",
    "закреплено",
    "pinned",
    "закрепить",
    "pin",
    "открепить",
    "unpin",
    "поднятая рука",
    "hand raised",
    "ваша презентация",
    "your presentation"
  ].map(fold));
  function isSelfMarked(raw) {
    const suffixes = typeof raw === "string" ? SUFFIXES.exec(normName(raw))?.[0] : undefined;
    return suffixes !== undefined && /\((?:you|вы)\)/iu.test(suffixes);
  }
  function participantName(raw) {
    if (typeof raw !== "string")
      return null;
    const n = normName(normName(raw).replace(SUFFIXES, ""));
    if (!n || n.length > 80 || LIGATURE.test(n) || SELF_WORD.test(n) || UI_LABELS.has(fold(n)))
      return null;
    if (UI_SENTENCE.test(n) || PRESENTING.test(n))
      return null;
    if (n.split(" ").length > 5 || /[!?…]$/u.test(n) || n.endsWith(".") && !INITIAL_END.test(n))
      return null;
    return n;
  }

  // extension/src/names/meet-dom.ts
  var now = () => Date.now();
  var MEETING_PATH = /^\/(?:_?meet\/)?([a-z]{3}-[a-z]{4}-[a-z]{3})\/?$/;
  var meetingCode = (pathname) => MEETING_PATH.exec(pathname)?.[1] ?? null;
  var CONTROL = 'button,[role="button"]';
  var OVERLAY = '[role="dialog"],[role="menu"],[role="listbox"]';
  var EXCLUDED_ROLES = new Set(["menu", "listbox", "dialog", "option", "menuitem", "button"]);
  var LIGATURE_LIKE = /^[a-z0-9]+(?:_[a-z0-9]+)+$/;
  var role = (el) => (el.getAttribute("role") ?? "").trim().toLowerCase();
  function hasExactTextNode(el, token) {
    const walker = el.ownerDocument.createTreeWalker(el, 4);
    for (let n = walker.nextNode();n !== null; n = walker.nextNode()) {
      if ((n.nodeValue ?? "").trim() === token)
        return true;
    }
    return false;
  }
  function controlsWithLigature(root, token) {
    const hits = [...root.querySelectorAll(CONTROL)].filter((el) => !el.matches(':disabled,[aria-disabled="true"]') && hasExactTextNode(el, token));
    return hits.filter((el) => !hits.some((other) => other !== el && el.contains(other)));
  }
  function meetDocuments(win) {
    const docs = [win.document];
    try {
      const pip = win.documentPictureInPicture?.window;
      if (pip?.document)
        docs.push(pip.document);
    } catch {}
    return docs;
  }
  var hasLeaveControl = (docs) => docs.some((d) => controlsWithLigature(d, "call_end").length > 0);
  function isLeaveClick(e) {
    for (const t of e.composedPath()) {
      if (t instanceof Element && t.matches(CONTROL) && hasExactTextNode(t, "call_end"))
        return true;
    }
    return false;
  }
  var CC_ENABLE = /\b(?:turn|switch)\s+on\s+(?:live\s+)?captions?\b|\benable\s+(?:live\s+)?captions?\b|включить\s+субтитры/iu;
  var CC_DISABLE = /\b(?:turn|switch)\s+off\s+(?:live\s+)?captions?\b|\bdisable\s+(?:live\s+)?captions?\b|(?:выключить|отключить)\s+субтитры/iu;
  function captionControl(doc) {
    const outside = (el) => el.closest(OVERLAY) === null;
    const off = controlsWithLigature(doc, "closed_caption_off").filter(outside);
    const on = controlsWithLigature(doc, "closed_caption").filter(outside);
    if (off.length + on.length === 1)
      return { el: off[0] ?? on[0], on: on.length === 1, tier: 1 };
    if (off.length + on.length > 1)
      return null;
    const b = doc.querySelector('button[jsname="RrG0hf"]');
    if (b === null)
      return null;
    const label = `${b.getAttribute("aria-label") ?? ""} ${b.getAttribute("data-tooltip") ?? ""}`;
    const en = CC_ENABLE.test(label), dis = CC_DISABLE.test(label);
    return en === dis ? null : { el: b, on: dis, tier: 2 };
  }
  function hiddenWithin(el, stop) {
    for (let c = el;c !== null && c !== stop; c = c.parentElement) {
      if (c.getAttribute("aria-hidden") === "true")
        return true;
    }
    return false;
  }
  function withinMatch(el, stop, selector) {
    for (let c = el;c !== null && c !== stop; c = c.parentElement) {
      if (c.matches(selector))
        return true;
    }
    return false;
  }
  function visibleText(el) {
    const walker = el.ownerDocument.createTreeWalker(el, 4);
    let out = "";
    for (let n = walker.nextNode();n !== null; n = walker.nextNode()) {
      if (n.parentElement && !hiddenWithin(n.parentElement, el.parentElement ?? el))
        out += n.nodeValue ?? "";
    }
    return normName(out);
  }
  var DEVICE_ID = /^spaces\/[^/]+\/devices\/[^/]+$/u;
  var CONTROL_OR_MENU = 'button, [role="button"], [role="menu"]';
  var NOT_A_NAME = `${CONTROL_OR_MENU}, [role="tooltip"]`;
  function selfMarked(tile) {
    if (isSelfMarked(tile.getAttribute("aria-label")))
      return true;
    if (!/вы|you/iu.test(tile.textContent ?? ""))
      return false;
    for (const el of tile.querySelectorAll("*")) {
      if (el.childElementCount > 0 || hiddenWithin(el, tile) || withinMatch(el, tile, NOT_A_NAME))
        continue;
      if (SELF_WORD.test(normName(el.textContent)))
        return true;
    }
    return false;
  }
  function tooltipName(tile) {
    const labels = new Set([...tile.querySelectorAll(CONTROL)].flatMap((c) => [c.getAttribute("aria-label"), c.getAttribute("data-tooltip")].map((l) => normName(l).toLowerCase())));
    for (const tip of tile.querySelectorAll('[role="tooltip"]')) {
      const box = tip.parentElement;
      if (withinMatch(tip, tile, CONTROL_OR_MENU) || box !== null && box !== tile && box.querySelector(CONTROL) !== null)
        continue;
      if (labels.has(normName(tip.textContent).toLowerCase()))
        continue;
      const name = participantName(tip.textContent);
      if (name !== null)
        return name;
    }
    return null;
  }
  function tileEntries(doc) {
    const out = [];
    const seen = new Set;
    for (const tile of doc.querySelectorAll("[data-participant-id]")) {
      let name = null, self = false;
      for (const s of tile.querySelectorAll("span.notranslate")) {
        if (hiddenWithin(s, tile) || withinMatch(s, tile, NOT_A_NAME))
          continue;
        const t = visibleText(s);
        name = participantName(t);
        if (name !== null) {
          self = isSelfMarked(t);
          break;
        }
      }
      name ??= tooltipName(tile);
      self ||= selfMarked(tile);
      if (name === null && !self)
        continue;
      const id = tile.getAttribute("data-participant-id") ?? "";
      const device = DEVICE_ID.test(id) ? id : null;
      const key = `${name}\x00${device}\x00${self}`;
      if (seen.has(key))
        continue;
      seen.add(key);
      out.push({ name, device, self });
    }
    return out;
  }
  function bootstrapSelfName(doc) {
    for (const sc of doc.querySelectorAll("script")) {
      const t = sc.textContent ?? "";
      if (!t.includes("AF_initDataCallback"))
        continue;
      const m = t.match(/"[\w.+-]+@[\w.-]+","https:\/\/lh3[^"]+","([^"]+)"/);
      if (m?.[1]?.trim())
        return m[1].trim();
    }
    return null;
  }
  var MEASURED_CAPTION_SELECTORS = { line: ".nMcdL", speaker: ".NWpY1d", text: ".ygicle" };
  function insideExcluded(el) {
    for (let c = el;c !== null; c = c.parentElement) {
      if (c.tagName === "BUTTON" || EXCLUDED_ROLES.has(role(c)))
        return true;
    }
    return false;
  }
  var hasControls = (el) => el.querySelector('button, [role="button"]') !== null;
  function readByClasses(root, sel, tier) {
    const out = [];
    for (const el of root.querySelectorAll(sel.line)) {
      if (insideExcluded(el) || hasControls(el))
        continue;
      const speaker = normName(el.querySelector(sel.speaker)?.textContent);
      const textEl = el.querySelector(sel.text);
      if (speaker && textEl)
        out.push({ el, speaker, text: textEl.textContent ?? "", tier });
    }
    return out;
  }
  function textLeaves(root) {
    if (root.tagName === "BUTTON" || EXCLUDED_ROLES.has(role(root)))
      return [];
    if (root.childElementCount === 0)
      return (root.textContent ?? "").trim() ? [root] : [];
    return [...root.children].flatMap(textLeaves);
  }
  function lineShape(line) {
    const kids = [...line.children];
    if (kids.length < 2)
      return null;
    for (const avatar of kids) {
      if (avatar.tagName !== "IMG" && avatar.querySelector("img") === null)
        continue;
      const speakerBranches = avatar.tagName === "IMG" ? kids.filter((k) => k !== avatar) : [avatar];
      for (const textEl of kids) {
        if (textEl === avatar || !(textEl.textContent ?? "").trim())
          continue;
        for (const sb of speakerBranches) {
          if (sb === textEl)
            continue;
          const speakerEl = textLeaves(sb).find((l) => {
            const n = normName(l.textContent);
            return n.length > 0 && n.length <= 80 && !LIGATURE_LIKE.test(n);
          });
          if (speakerEl)
            return { speakerEl, textEl };
        }
      }
    }
    return null;
  }
  function readStructural(doc) {
    const regions = [...doc.querySelectorAll('[role="region"][aria-label]')].filter((r) => !insideExcluded(r) && r.querySelector("img") !== null);
    const deepest = regions.filter((r) => !regions.some((o) => o !== r && r.contains(o)));
    for (const region of deepest) {
      const lines = [];
      let learned = null;
      for (const img of region.querySelectorAll("img")) {
        if (insideExcluded(img))
          continue;
        let cand = img.parentElement;
        for (let i = 0;cand !== null && cand !== region && i < 4; i += 1, cand = cand.parentElement) {
          const shape = lineShape(cand);
          if (shape === null)
            continue;
          if (hasControls(cand))
            break;
          if (!lines.some((l) => l.el === cand)) {
            lines.push({ el: cand, speaker: normName(shape.speakerEl.textContent), text: shape.textEl.textContent ?? "", tier: 2 });
            const cls = (e) => e.classList[0] ? `.${CSS.escape(e.classList[0])}` : null;
            const [l, s, t] = [cls(cand), cls(shape.speakerEl), cls(shape.textEl)];
            if (l && s && t)
              learned = { line: l, speaker: s, text: t };
          }
          break;
        }
      }
      if (lines.length > 0)
        return { lines, learned };
    }
    return { lines: [], learned: null };
  }
  function captionLines(doc, learned) {
    const t1 = readByClasses(doc, MEASURED_CAPTION_SELECTORS, 1);
    if (t1.length > 0)
      return { lines: t1, learned };
    if (learned !== null) {
      const tl = readByClasses(doc, learned, 2);
      if (tl.length > 0)
        return { lines: tl, learned };
    }
    return readStructural(doc);
  }
  var MEASURED_CHAT_SELECTORS = { group: ".Ss4fHf", message: ".RLrADb[data-message-id]", sender: ".poVWob", time: ".MuzmKe", text: '[jsname="dTKtvb"]', id: "data-message-id", own: ".ydIQ1d" };
  var TIME_TEXT = /^\d{1,2}:\d{2}(?:\s?[AP]M)?$/iu;
  var BLOCK_TAGS = new Set(["DIV", "P"]);
  function chatTextOf(node, out) {
    for (const c of node.childNodes) {
      if (c.nodeType === 3)
        out.push(c.textContent ?? "");
      else if (c.nodeType !== 1)
        continue;
      else if (c.tagName === "BR")
        out.push(`
`);
      else if (BLOCK_TAGS.has(c.tagName)) {
        out.push(`
`);
        chatTextOf(c, out);
        out.push(`
`);
      } else
        chatTextOf(c, out);
    }
  }
  function chatText(el) {
    const out = [];
    chatTextOf(el, out);
    return out.join("").split(`
`).map((l) => l.trim()).filter((l) => l !== "").join(`
`);
  }
  function chatByClasses(root, sel) {
    const out = [];
    for (const group of root.querySelectorAll(sel.group)) {
      const own = group.matches(sel.own);
      const sender = normName(group.querySelector(sel.sender)?.textContent);
      if (!sender && !own)
        continue;
      const shown = normName(group.querySelector(sel.time)?.textContent) || null;
      for (const el of group.querySelectorAll(sel.message)) {
        const textEl = el.querySelector(sel.text);
        if (textEl === null)
          continue;
        const text = chatText(textEl);
        if (!text)
          continue;
        out.push({ el, key: el.getAttribute(sel.id), sender: own ? "You" : sender, text, self: own, priv: false, shown, tier: 1 });
      }
    }
    return out;
  }
  function chatStructural(doc) {
    const regions = [...doc.querySelectorAll('[role="region"][aria-label]')].filter((r) => !insideExcluded(r));
    for (const region of regions) {
      const lines = [];
      for (const el of region.children) {
        if (hasControls(el))
          continue;
        const leaves = textLeaves(el).map((l) => ({ l, t: (l.textContent ?? "").trim() }));
        const time = leaves.find((x) => TIME_TEXT.test(x.t));
        if (time === undefined)
          continue;
        const rest = leaves.filter((x) => x !== time);
        const name = rest.length >= 2 ? rest.find((x) => x.t.length <= 80 && !LIGATURE_LIKE.test(x.t) && (SELF_WORD.test(x.t) || participantName(x.t) !== null)) : undefined;
        const body = rest.filter((x) => x !== name).map((x) => x.t).filter(Boolean);
        if (body.length === 0)
          continue;
        const sender = name === undefined ? "You" : normName(name.t);
        lines.push({ el, key: null, sender, text: body.join(`
`), self: name === undefined || SELF_WORD.test(sender) || isSelfMarked(sender), priv: false, shown: time.t, tier: 2 });
      }
      if (lines.length > 0)
        return lines;
    }
    return [];
  }
  function chatMessages(doc) {
    const t1 = chatByClasses(doc, MEASURED_CHAT_SELECTORS);
    return t1.length > 0 ? t1 : chatStructural(doc);
  }

  // extension/src/names/names-watch.ts
  var JOIN_STABLE_MS = 1500;
  var GONE_STABLE_MS = 5000;
  var CC_CLICK_COOLDOWN_MS = 4000;
  var CHECK_MIN_GAP_MS = 250;
  function selfDevice(entries, devices, selfName) {
    const own = normName(selfName);
    const marked = [...new Set(entries.flatMap((e) => e.self && e.device !== null ? [e.device] : []))].filter((d) => own === "" || devices[d] === undefined || devices[d] === own);
    if (marked.length === 1)
      return marked[0];
    if (own === "")
      return null;
    const named = (marked.length > 0 ? marked : Object.keys(devices)).filter((d) => devices[d] === own);
    return named.length === 1 ? named[0] : null;
  }
  function watchNames(o) {
    const { win, emit } = o;
    const doc = win.document;
    let phase = "idle";
    let presentSince = 0, goneSince = 0, lastCheck = 0, joinedAt = 0;
    let selfName = o.configuredSelfName;
    let rosterKey = "", rosterNames = [];
    let learned = o.learned;
    const chatSeen = new WeakMap;
    let chatSeq = 0;
    const lineState = new WeakMap;
    let lineSeq = 0;
    const keyPrefix = Math.random().toString(36).slice(2, 6);
    let initialScan = true;
    let userHoldUntil = 0;
    let userOff = false, lastClick = 0, lastCcOn = null, flips = [], ccReported = "";
    const ccEmit = (state) => {
      if (state === ccReported)
        return;
      ccReported = state;
      emit({ type: "captions.state", t: now(), state });
    };
    function scanChat(t) {
      try {
        const lines = chatMessages(doc);
        for (const line of lines) {
          const sig = `${line.sender}\x00${line.text}`;
          if (chatSeen.get(line.el) === sig)
            continue;
          chatSeen.set(line.el, sig);
          emit({
            type: "chat",
            t,
            k: line.key ?? `${keyPrefix}-c${++chatSeq}`,
            s: line.sender,
            x: line.text,
            ...line.self ? { self: 1 } : {},
            ...line.priv ? { p: 1 } : {},
            ...initialScan ? { b: 1 } : {},
            ...line.shown !== null ? { shown: line.shown } : {}
          });
        }
        return lines.length === 0 ? 0 : lines[0].tier;
      } catch {
        return 0;
      }
    }
    function scanCaptions(t) {
      const r = captionLines(doc, learned);
      if (r.learned && r.learned !== learned) {
        learned = r.learned;
        o.saveLearned(r.learned);
      }
      for (const line of r.lines) {
        let st = lineState.get(line.el);
        const first = st === undefined;
        if (st === undefined || st.s !== line.speaker) {
          st = { k: `${keyPrefix}-${++lineSeq}`, s: line.speaker, text: "" };
          lineState.set(line.el, st);
        }
        if (line.text === st.text)
          continue;
        let p = 0;
        const max = Math.min(st.text.length, line.text.length);
        while (p < max && st.text.charCodeAt(p) === line.text.charCodeAt(p))
          p += 1;
        emit({ type: "cap", t, k: st.k, s: line.speaker, p, a: line.text.slice(p), ...first && initialScan ? { b: 1 } : {} });
        st.text = line.text;
      }
      initialScan = false;
      return r.lines.length === 0 ? 0 : r.lines[0].tier;
    }
    function keepCaptions() {
      const t = now();
      const remotes = rosterNames.filter((n) => n !== selfName).length;
      const rosterUnknown = rosterNames.length === 0 && t - joinedAt > 20000;
      const policy = o.captionsPolicy();
      const want = policy !== "never" && (rosterUnknown || (policy === "always" ? remotes >= 1 : remotes >= 2));
      const cc = captionControl(doc);
      if (cc === null) {
        if (want)
          ccEmit("unavailable");
        return 0;
      }
      const changed = cc.on !== lastCcOn;
      const held = t < (o.heldUntil?.() ?? 0);
      if (changed)
        o.shown?.(cc.on);
      if (lastCcOn !== null && changed && !held) {
        flips = [...flips.filter((f) => t - f < 60000), t];
      }
      lastCcOn = cc.on;
      if (cc.on) {
        ccEmit("on");
        return cc.tier;
      }
      if (!want || userOff || o.userOffKept?.() === true || t < userHoldUntil || held)
        return cc.tier;
      if (flips.length > 4) {
        ccEmit("unstable");
        return cc.tier;
      }
      if (t - lastClick < CC_CLICK_COOLDOWN_MS)
        return cc.tier;
      if (changed)
        return cc.tier;
      lastClick = t;
      cc.el.click();
      ccEmit("clicked");
      return cc.tier;
    }
    function check(force = false) {
      const t = now();
      if (!force && t - lastCheck < CHECK_MIN_GAP_MS)
        return;
      lastCheck = t;
      const code = meetingCode(win.location.pathname);
      if (code === null) {
        if (phase === "in_call")
          emit({ type: "call.ended", t, reason: "url" });
        phase = "idle";
        presentSince = 0;
        goneSince = 0;
        return;
      }
      const present = hasLeaveControl(meetDocuments(win));
      if (phase !== "in_call") {
        phase = "lobby";
        if (!present) {
          presentSince = 0;
          return;
        }
        presentSince ||= t;
        if (t - presentSince < JOIN_STABLE_MS)
          return;
        phase = "in_call";
        goneSince = 0;
        joinedAt = t;
        selfName ??= bootstrapSelfName(doc);
        userOff = false;
        flips = [];
        lastCcOn = null;
        ccReported = "";
        emit({ type: "call.joined", t, code, title: doc.title.replace(/^Meet\s*[–-]\s*/u, ""), selfName });
      }
      if (present)
        goneSince = 0;
      else {
        goneSince ||= t;
        if (t - goneSince >= GONE_STABLE_MS) {
          emit({ type: "call.ended", t, reason: "control_gone" });
          phase = "lobby";
          presentSince = 0;
          goneSince = 0;
          return;
        }
      }
      const entries = tileEntries(doc);
      const names = [...new Set(entries.flatMap((e) => e.name === null ? [] : [e.name]))];
      const devices = {};
      for (const e of entries)
        if (e.device !== null && e.name !== null && devices[e.device] === undefined)
          devices[e.device] = e.name;
      const self = selfDevice(entries, devices, selfName);
      const key = [...names.slice().sort(), ...Object.entries(devices).map(([d, n]) => `${d}=${n}`).sort(), `self=${self ?? ""}`].join("\x00");
      if (key !== rosterKey) {
        rosterKey = key;
        rosterNames = names;
        emit({ type: "roster", t, names, ...Object.keys(devices).length > 0 ? { devices } : {}, ...self !== null ? { self } : {} });
      }
      const cc = keepCaptions();
      const chatTier = scanChat(t);
      const capTier = scanCaptions(t);
      if (force)
        emit({ type: "dom.health", t, leave: present, cc, capTier, chatTier, tiles: names.length });
    }
    const mo = new win.MutationObserver(() => {
      const t = now();
      if (phase === "in_call")
        scanCaptions(t);
      check();
    });
    mo.observe(doc.documentElement, { subtree: true, childList: true, characterData: true });
    const interval = win.setInterval(() => check(), 1000);
    const health = win.setInterval(() => {
      if (phase === "in_call")
        check(true);
    }, 60000);
    const onInput = (e) => {
      if (phase !== "in_call")
        return;
      try {
        if (e.type === "click" && isLeaveClick(e))
          emit({ type: "call.leave_click", t: now() });
      } catch {}
      if (!e.isTrusted)
        return;
      const cc = captionControl(doc);
      if (cc === null)
        return;
      const before = cc.on;
      const onButton = e.type === "click" && e.composedPath().includes(cc.el);
      const k = e;
      const shortcut = e.type === "keydown" && typeof k.key === "string" && k.key.toLowerCase() === "c" && !k.ctrlKey && !k.metaKey && !k.altKey;
      if (onButton || shortcut)
        userHoldUntil = now() + 3000;
      win.setTimeout(() => {
        const after = captionControl(doc);
        if (after === null)
          return;
        if (!onButton && (after.on === before || now() < (o.heldUntil?.() ?? 0)))
          return;
        userOff = !after.on;
        if (userOff)
          ccEmit("user_off");
        o.userCc?.(after.on);
        o.shown?.(after.on);
      }, 800);
    };
    doc.addEventListener("click", onInput, true);
    doc.addEventListener("keydown", onInput, true);
    const onPagehide = () => {
      if (phase === "in_call")
        emit({ type: "call.ended", t: now(), reason: "pagehide" });
    };
    win.addEventListener("pagehide", onPagehide);
    check(true);
    return () => {
      mo.disconnect();
      win.clearInterval(interval);
      win.clearInterval(health);
      doc.removeEventListener("click", onInput, true);
      doc.removeEventListener("keydown", onInput, true);
      win.removeEventListener("pagehide", onPagehide);
    };
  }

  // extension/src/isolated.ts
  var top = window === window.top;
  var elsewhere = framedOutsideMeet(top, location.ancestorOrigins);
  var port = null;
  var page = null;
  var dead = false;
  var retry = new Map;
  var RETRY_LIMIT = 900;
  var names = [];
  var NAMES_LIMIT = 5000;
  var timers = [];
  var inFlight = new Set;
  var stopNames = null;
  var serviceOk = true;
  var health = new HealthTracker;
  function shutdown() {
    dead = true;
    stopNames?.();
    for (const timer of timers)
      clearInterval(timer);
    retry.clear();
    names.length = 0;
    port?.close();
  }
  function alive() {
    if (dead)
      return false;
    if (!chrome.runtime?.id) {
      shutdown();
      return false;
    }
    return true;
  }
  function toBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const native = bytes.toBase64;
    if (typeof native === "function")
      return native.call(bytes);
    let binary = "";
    for (let i = 0;i < bytes.length; i += 32768)
      binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return btoa(binary);
  }
  function pcmWire({ pcm, zero, ...rest }) {
    return zero === true || isAllZero(pcm) ? { ...rest, zero: true } : { ...rest, pcm64: toBase64(pcm) };
  }
  async function deliver(message) {
    if (!alive())
      return false;
    const wire = message.type === "pcm" ? pcmWire(message) : message;
    let reply;
    try {
      reply = await chrome.runtime.sendMessage(wire);
    } catch (error) {
      if (String(error).includes("Extension context invalidated"))
        shutdown();
    }
    serviceOk = reply?.ok === true;
    health.delivery(serviceOk, reply?.error);
    return serviceOk;
  }
  async function forward(id, message) {
    if (inFlight.has(id))
      return;
    inFlight.add(id);
    const ok = await deliver(message).finally(() => inFlight.delete(id));
    if (ok) {
      retry.delete(id);
      port?.postMessage({ ack: id });
    } else if (!dead) {
      retry.set(id, message);
      if (retry.size > RETRY_LIMIT)
        retry.delete(retry.keys().next().value);
    }
  }
  var autoCapture = true;
  var recording = true;
  var recordingFrom = Date.now();
  var resumedAt = 0;
  var batchEnd = (m) => m.type === "pcm" ? m.t0 + m.samples / m.sampleRate * 1000 : Infinity;
  function onPage(event, candidate) {
    const data = event.data;
    if (typeof data !== "object" || data === null)
      return;
    if ("welcome" in data) {
      if (port !== null || typeof data.welcome !== "string")
        return;
      port = candidate;
      page = data.welcome;
      health.pageConnected();
      for (const other of offered)
        if (other !== candidate)
          other.close();
      if (!elsewhere && typeof data.recording === "boolean" && data.recording !== recording) {
        recording = data.recording;
        recordingFrom = Date.now();
        if (!recording)
          names.length = 0;
      }
      const handed = callLanguage(data.language?.language);
      if (chosen === null && handed !== null) {
        chosen = { code: typeof data.language?.meeting === "string" ? data.language.meeting : null, language: handed };
        if (recording && chosen.code === currentCode())
          queue("call.language", { language: handed });
      }
      candidate.postMessage({ recording });
      if (ccShown !== null)
        candidate.postMessage({ cc: ccShown });
      if (userCcKnown)
        candidate.postMessage({ ccOff: userCcOff });
      else if (typeof data.ccOff === "string")
        userCcOff = data.ccOff;
      candidate.postMessage({ zero: 1 });
      candidate.postMessage({ language: languageFor(currentCode()), meeting: currentCode() });
      if (defaultKnown)
        candidate.postMessage({ defaultLanguage });
      candidate.postMessage({ resend: 1 });
      flushNames();
      syncBadge();
      return;
    }
    if (candidate !== port || !("message" in data) || typeof data.id !== "number")
      return;
    if (!isPageMessage(data.message) || data.message.page !== page)
      return;
    observe(data.message);
    if (data.message.type === "pcm")
      syncBadge(true);
    if (!recording || batchEnd(data.message) < resumedAt) {
      port.postMessage({ ack: data.id });
      return;
    }
    forward(data.id, data.message);
  }
  var offered = [];
  var attempts = 0;
  async function hello() {
    if (port !== null || dead || attempts++ >= 40)
      return;
    const channel = new MessageChannel;
    const mine = channel.port1;
    offered.push(mine);
    mine.onmessage = (event) => onPage(event, mine);
    const nonce = crypto.randomUUID();
    const proof = await linkProof(crypto.subtle.digest.bind(crypto.subtle), "__MA_TEMPLATE_LINK_SECRET__", nonce);
    const target = window.origin !== "null" ? window.origin : "*";
    window.postMessage({ [MAIN_HELLO]: { nonce, proof } }, target, [channel.port2]);
  }
  timers.push(setInterval(() => {
    if (!alive())
      return;
    port?.postMessage({ ping: 1 });
    for (const [id, message] of [...retry].slice(0, 30))
      forward(id, message);
    flushNames();
    syncBadge();
    checkStall();
  }, 1000));
  var FALLBACK_AFTER_MS = 20000;
  var liveSubs = new Set;
  var ccShown = null;
  var ownPending = false;
  var channelLive = false;
  var notLiveSince = Date.now();
  var joinedAt = 0;
  var ccHeldUntil = 0;
  var ccOnSince = 0;
  var ownLiveSince = 0;
  var ownYieldedAt = 0;
  var stalledAt = 0;
  var stalls = 0;
  var userCcOff = null;
  var userCcKnown = false;
  function setUserCcOff(code) {
    userCcKnown = true;
    if (code === userCcOff)
      return;
    userCcOff = code;
    port?.postMessage({ ccOff: code });
  }
  var inCall = false;
  var lastJoined = null;
  var lastRoster = null;
  var override = null;
  var chosen = null;
  var devices = new Map;
  var space = null;
  var spaceOf = (device) => /^spaces\/([^/]+)\//u.exec(device)?.[1] ?? null;
  function observe(message) {
    if (message.type === "pcm") {
      if (top)
        health.batch(message.kind, message.t0, message.samples, message.sampleRate, message.rms, message.share === true);
      return;
    }
    const data = message.data;
    if (message.name === "meet.captions") {
      if (top)
        health.captions(data.items, message.t);
    } else if (message.name === "meet.cc_cycle") {
      ccHeldUntil = Date.now() + 7000;
    } else if (message.name === "transport.evicted") {
      health.evicted(data.batches);
    } else if (message.name === "meet.captions_sub") {
      const key = `${String(data.label)}#${String(data.id)}#${String(data.sub)}`;
      if (data.state === "live" || data.state === "meet_on")
        liveSubs.add(key);
      else
        liveSubs.delete(key);
      if (channelLive && liveSubs.size === 0)
        notLiveSince = Date.now();
      channelLive = liveSubs.size > 0;
      if (data.via === "own") {
        ownPending = data.state === "asked";
        ownLiveSince = data.state === "live" ? ownLiveSince || Date.now() : 0;
        if (data.state === "yielded")
          ownYieldedAt = Date.now();
        else if (data.state === "live" || data.state === "asked")
          ownYieldedAt = 0;
      }
    } else if (message.name === "meet.device" && typeof data.d === "string" && typeof data.name === "string" && data.name.trim()) {
      devices.set(data.d, { name: data.name.trim(), state: typeof data.state === "number" ? data.state : null });
      space = spaceOf(data.d) ?? space;
    }
  }
  function checkStall() {
    if (!top || port === null || !recording || !inCall || stalls >= STALL.max)
      return;
    const since = ccShown === true ? ccOnSince : ownLiveSince > 0 ? ownLiveSince : ownYieldedAt;
    if (since === 0)
      return;
    const from = Math.max(since, joinedAt, recordingFrom, stalledAt === 0 ? 0 : stalledAt + STALL.repeatMs - STALL.windowMs);
    if (!health.captionsStalled(from, STALL.windowMs, STALL.voicedMs))
      return;
    stalledAt = Date.now();
    stalls += 1;
    queue("captions.stalled", { cc: ccShown === true, n: stalls });
    port.postMessage({ stalled: 1 });
  }
  function captionsPolicy() {
    if (port === null || !recording || channelLive || ownPending || joinedAt === 0)
      return "never";
    return Date.now() - Math.max(notLiveSince, joinedAt, recordingFrom) > FALLBACK_AFTER_MS ? "always" : "never";
  }
  var flushing = false;
  async function flushNames() {
    if (page === null || flushing)
      return;
    flushing = true;
    try {
      while (names.length > 0 && !dead) {
        const next = names[0];
        next.page = page;
        if (!await deliver(next))
          return;
        names.shift();
      }
    } finally {
      flushing = false;
    }
  }
  function queue(name, data, t = Date.now()) {
    names.push({ type: "event", page: page ?? "", t: Math.round(t), name, data });
    if (names.length > NAMES_LIMIT)
      names.shift();
    if (names.length === 1)
      flushNames();
  }
  var currentCode = () => inCall && lastJoined !== null ? lastJoined.code : meetingCode(location.pathname);
  var titleFor = (code) => override !== null && override.code === code ? override.title : null;
  var languageFor = (code) => chosen !== null && chosen.code === code ? chosen.language : null;
  var defaultLanguage = DEFAULT_LANGUAGE;
  var defaultKnown = false;
  function setDefaultLanguage(value) {
    const language = callLanguage(value);
    if (language === null || defaultKnown && language === defaultLanguage)
      return;
    defaultLanguage = language;
    defaultKnown = true;
    port?.postMessage({ defaultLanguage });
  }
  function onName(e) {
    if (e.type === "call.joined") {
      joinedAt = Date.now();
      inCall = true;
      health.newCall();
      stalls = 0;
      stalledAt = 0;
      lastJoined = e;
      if (override !== null && override.code !== e.code)
        override = null;
      if (chosen !== null && chosen.code !== e.code) {
        chosen = null;
        port?.postMessage({ language: null, meeting: e.code });
      }
    } else if (e.type === "call.ended") {
      inCall = false;
      setUserCcOff(null);
    } else if (e.type === "roster")
      lastRoster = e;
    if (e.type === "call.joined" || e.type === "call.ended")
      syncBadge();
    if (!recording)
      return;
    queue(e.type, e, e.t);
    const title = e.type === "call.joined" ? titleFor(e.code) : null;
    if (title !== null)
      queue("call.title", { title });
    if (e.type === "call.joined")
      queue("call.language", { language: languageFor(e.code) });
  }
  function meetTitle(code) {
    if (code === null)
      return null;
    const raw = inCall && lastJoined !== null ? lastJoined.title : document.title;
    const title = raw.replace(/^Meet\s*[–-]\s*/u, "").trim();
    return title === "" || title === "Meet" || title === code ? null : title;
  }
  function participants() {
    const self = lastJoined?.selfName ?? null;
    const selfDevice2 = lastRoster?.self;
    const tiles = new Set(inCall ? lastRoster?.names ?? [] : []);
    const out = new Map;
    for (const [device, d] of devices) {
      if (spaceOf(device) !== space || d.name === self || device === selfDevice2)
        continue;
      out.set(d.name, (out.get(d.name) ?? false) || d.state === 1 || d.state === 3 || tiles.has(d.name));
    }
    for (const [device, name] of Object.entries(inCall ? lastRoster?.devices ?? {} : {})) {
      if (name !== self && device !== selfDevice2)
        out.set(name, true);
    }
    return [...out].map(([name, present]) => ({ name, present }));
  }
  function speaker(device) {
    const selfDevice2 = lastRoster?.self;
    if (device === selfDevice2)
      return "self";
    const name = devices.get(device)?.name ?? lastRoster?.devices?.[device] ?? null;
    if (name === null)
      return "unknown";
    const self = lastJoined?.selfName ?? null;
    if (self !== null)
      return name === self ? "self" : "remote";
    return selfDevice2 !== undefined ? "remote" : "unknown";
  }
  function currentHealth() {
    return health.state({
      helloGaveUp: port === null && attempts > 40,
      inCall,
      joinedAt: inCall ? joinedAt : 0,
      recording,
      recordingFrom,
      speaker
    });
  }
  var BADGE_HEARTBEAT_MS = 5000;
  var badgeShown = "off";
  var badgeProblem = null;
  var badgeSentAt = 0;
  function syncBadge(heartbeatOnly = false) {
    if (!top || dead)
      return;
    const now2 = Date.now();
    if (heartbeatOnly && (badgeShown === "off" || now2 - badgeSentAt < BADGE_HEARTBEAT_MS))
      return;
    const { problem } = currentHealth();
    const state = !recording || !health.callActive(inCall) ? "off" : problem === null ? "rec" : "warn";
    const shown = state === "warn" ? problem : null;
    if (state === badgeShown && shown === badgeProblem && (state === "off" || now2 - badgeSentAt < BADGE_HEARTBEAT_MS))
      return;
    badgeShown = state;
    badgeProblem = shown;
    badgeSentAt = now2;
    const message = { control: "badge", state, problem: shown, call: `${page ?? "none"}:${lastJoined?.t ?? 0}`, at: now2 };
    chrome.runtime.sendMessage(message).catch(() => {
      return;
    });
  }
  function tabState() {
    const code = currentCode();
    const joined = inCall && lastJoined !== null ? lastJoined.t : null;
    return {
      phase: joined !== null ? "in_call" : code !== null ? "lobby" : "idle",
      code,
      title: titleFor(code) ?? meetTitle(code),
      language: languageFor(code) ?? defaultLanguage,
      languageChosen: languageFor(code) !== null,
      joinedAt: joined,
      recording,
      recordingSince: recording ? Math.max(recordingFrom, joined ?? 0) : null,
      participants: participants(),
      autoCapture,
      service: serviceOk ? "ok" : "failing",
      health: currentHealth()
    };
  }
  function setRecording(on) {
    if (on === recording)
      return;
    if (!on) {
      queue("capture.stopped", { reason: "user" });
      recording = false;
    } else {
      recording = true;
      recordingFrom = resumedAt = Date.now();
      if (inCall && lastJoined !== null) {
        queue("call.joined", { ...lastJoined, t: resumedAt, resumed: true }, resumedAt);
        if (lastRoster !== null)
          queue("roster", { ...lastRoster, t: resumedAt }, resumedAt);
      }
      const title = titleFor(currentCode());
      if (title !== null)
        queue("call.title", { title });
      queue("call.language", { language: languageFor(currentCode()) });
      port?.postMessage({ resend: 1 });
    }
    port?.postMessage({ recording: on });
    chrome.runtime.sendMessage({ control: "frames.record", on }).catch(() => {
      return;
    });
    syncBadge();
  }
  function setTitle(value) {
    const title = callTitle(value);
    if (title === null)
      return;
    override = { title, code: currentCode() };
    if (recording)
      queue("call.title", { title });
  }
  function setLanguage(value) {
    const language = callLanguage(value);
    const code = currentCode();
    if (language === null || language === languageFor(code))
      return;
    chosen = { language, code };
    if (recording)
      queue("call.language", { language });
    port?.postMessage({ language, meeting: code });
  }
  var ready = chrome.storage.local.get(["autoCapture", "learnedCaptions", DEFAULT_LANGUAGE_KEY]).catch(() => ({})).then((stored) => {
    setDefaultLanguage(stored[DEFAULT_LANGUAGE_KEY]);
    autoCapture = stored.autoCapture !== false;
    recording = autoCapture && !elsewhere;
    recordingFrom = Date.now();
    if (dead)
      return;
    timers.push(setInterval(() => void hello(), 500));
    hello();
    if (!top)
      return;
    stopNames = watchNames({
      win: window,
      emit: onName,
      configuredSelfName: null,
      captionsPolicy,
      learned: stored.learnedCaptions ?? null,
      saveLearned: (selectors) => void chrome.storage.local.set({ learnedCaptions: selectors }).catch(() => {
        return;
      }),
      shown: (on) => {
        if (ccShown === true && !on)
          notLiveSince = Date.now();
        if (on && ccShown !== true)
          ccOnSince = Date.now();
        ccShown = on;
        port?.postMessage({ cc: on });
      },
      heldUntil: () => ccHeldUntil,
      userCc: (on) => {
        if (inCall && lastJoined !== null)
          setUserCcOff(on ? null : lastJoined.code);
      },
      userOffKept: () => userCcOffHolds(userCcOff, lastJoined?.code)
    });
  });
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (dead || area !== "local" || !(DEFAULT_LANGUAGE_KEY in changes))
      return;
    ready.then(() => {
      if (!dead)
        setDefaultLanguage(changes[DEFAULT_LANGUAGE_KEY]?.newValue);
    });
  });
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || typeof message !== "object" || message === null || dead)
      return false;
    const m = message;
    if (!top) {
      if (m.frames === "record" && typeof m.on === "boolean" && !elsewhere) {
        const on = m.on;
        ready.then(() => {
          if (on === recording)
            return;
          recording = on;
          if (on)
            recordingFrom = resumedAt = Date.now();
          port?.postMessage({ recording: on });
        });
      }
      return false;
    }
    if (typeof m.ui !== "string" || !m.ui.startsWith("tab."))
      return false;
    ready.then(() => {
      if (m.ui === "tab.record" && typeof m.on === "boolean")
        setRecording(m.on);
      else if (m.ui === "tab.title")
        setTitle(m.title);
      else if (m.ui === "tab.language")
        setLanguage(m.language);
      reply(tabState());
    });
    return true;
  });
})();
