(() => {
  // src/recorder/wire-contract.ts
  var MAIN_HELLO = "gmc2-hello";
  var linkProofInput = (linkSecret, nonce) => `${linkSecret}:${nonce}`;

  // extension/src/shared.ts
  var TARGET_RATE = 16000;
  var BATCH_SECONDS = 2;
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
  function expandZero(batch) {
    if (batch.zero !== true)
      return batch;
    const { zero: _zero, ...rest } = batch;
    return { ...rest, pcm: new ArrayBuffer(batch.samples * 2) };
  }
  async function linkProof(digest, secret, nonce) {
    const bytes = await digest("SHA-256", new TextEncoder().encode(linkProofInput(secret, nonce)));
    return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  var LANGUAGES = [
    { code: "ru", name: "Русский", captions: "ru-RU", script: "Cyrillic" },
    { code: "en", name: "English", captions: "en-US", script: "Latin" }
  ];
  var DEFAULT_LANGUAGE = "ru";
  function callLanguage(value) {
    return LANGUAGES.find((l) => l.code === value)?.code ?? null;
  }
  function captionsLanguage(code) {
    return (LANGUAGES.find((l) => l.code === code) ?? LANGUAGES.find((l) => l.code === DEFAULT_LANGUAGE)).captions;
  }

  // extension/src/display-audio.ts
  var safe = (fn) => {
    try {
      fn();
    } catch {}
  };

  class DisplayAudio {
    tracks = new WeakSet;
    has(track) {
      return this.tracks.has(track);
    }
    sent(track) {
      return this.has(track) ? { kind: "source", share: true } : { kind: "self", share: false };
    }
    install(scope) {
      const marks = this.tracks;
      const devices = scope.MediaDevices?.prototype;
      const nativeDisplay = devices?.getDisplayMedia;
      if (devices !== undefined && typeof nativeDisplay === "function") {
        const mark = (stream) => safe(() => {
          for (const track of stream.getAudioTracks())
            marks.add(track);
        });
        devices.getDisplayMedia = function(...args) {
          const result = nativeDisplay.apply(this, args);
          safe(() => void result.then(mark, () => {
            return;
          }));
          return result;
        };
      }
      const trackProto = scope.MediaStreamTrack?.prototype;
      const nativeClone = trackProto?.clone;
      if (trackProto !== undefined && typeof nativeClone === "function") {
        trackProto.clone = function() {
          const copy = nativeClone.call(this);
          safe(() => {
            if (marks.has(this))
              marks.add(copy);
          });
          return copy;
        };
      }
      const streamProto = scope.MediaStream?.prototype;
      const nativeStreamClone = streamProto?.clone;
      if (streamProto !== undefined && typeof nativeStreamClone === "function") {
        streamProto.clone = function() {
          const copy = nativeStreamClone.call(this);
          safe(() => {
            const from = this.getAudioTracks(), to = copy.getAudioTracks();
            if (from.length === to.length)
              from.forEach((track, i) => {
                if (marks.has(track))
                  marks.add(to[i]);
              });
          });
          return copy;
        };
      }
    }
  }

  // extension/src/reoffer.ts
  var REOFFER_AFTER_MS = 60000;
  var REOFFER_WINDOW = 8;
  var REOFFER_SLOT_MS = 15000;
  var REOFFER_SCAN = 5000;
  var REOFFER_RATE = 100;
  var REOFFER_RATE_MS = 1000;

  class Reoffers {
    waiting = new Map;
    recent = [];
    fill(unacked, now, offer) {
      for (const [id, at] of this.waiting)
        if (!unacked.has(id) || now - at >= REOFFER_SLOT_MS)
          this.waiting.delete(id);
      while (this.recent.length > 0 && now - this.recent[0] >= REOFFER_RATE_MS)
        this.recent.shift();
      let scanned = 0;
      for (const [id, entry] of unacked) {
        if (this.waiting.size >= REOFFER_WINDOW || ++scanned > REOFFER_SCAN)
          break;
        if (now - entry.sentAt < REOFFER_AFTER_MS)
          continue;
        if (this.recent.length >= REOFFER_RATE)
          return this.recent.at(-1) + REOFFER_RATE_MS - now;
        entry.sentAt = now;
        this.waiting.set(id, now);
        this.recent.push(now);
        offer(id, entry);
      }
      return null;
    }
  }

  // extension/src/resample.ts
  var HALF_WIDTH = 16;
  var TAPS = HALF_WIDTH * 2;
  var PHASES = 256;

  class Resampler {
    inputRate;
    outputRate;
    step;
    table;
    buffer = new Float32Array(0);
    bufferStart = 0;
    nextOut = 0;
    constructor(inputRate, outputRate) {
      this.inputRate = inputRate;
      this.outputRate = outputRate;
      this.step = inputRate / outputRate;
      const cutoff = 0.45 * Math.min(inputRate, outputRate) / inputRate;
      this.table = new Float32Array(PHASES * TAPS);
      for (let p = 0;p < PHASES; p++) {
        const frac = p / PHASES;
        let norm = 0;
        for (let t = 0;t < TAPS; t++) {
          const d = frac + HALF_WIDTH - 1 - t;
          const w = kernel(d, cutoff);
          this.table[p * TAPS + t] = w;
          norm += w;
        }
        for (let t = 0;t < TAPS; t++)
          this.table[p * TAPS + t] /= norm;
      }
    }
    push(input) {
      const merged = new Float32Array(this.buffer.length + input.length);
      merged.set(this.buffer, 0);
      merged.set(input, this.buffer.length);
      const end = this.bufferStart + merged.length;
      const capacity = Math.max(0, Math.ceil((end - HALF_WIDTH) / this.step) - this.nextOut + 1);
      const out = new Float32Array(capacity);
      let produced = 0;
      for (;; ) {
        const pos = this.nextOut * this.step;
        const centre = Math.floor(pos);
        if (centre + HALF_WIDTH >= end || produced >= capacity)
          break;
        const row = Math.min(PHASES - 1, Math.round((pos - centre) * PHASES)) * TAPS;
        const first = centre - HALF_WIDTH + 1 - this.bufferStart;
        let acc = 0;
        for (let t = 0;t < TAPS; t++) {
          const i = first + t;
          if (i >= 0)
            acc += merged[i] * this.table[row + t];
        }
        out[produced++] = acc;
        this.nextOut++;
      }
      const keepFrom = Math.max(this.bufferStart, Math.floor(this.nextOut * this.step) - HALF_WIDTH);
      this.buffer = merged.slice(keepFrom - this.bufferStart);
      this.bufferStart = keepFrom;
      return out.subarray(0, produced);
    }
  }
  function kernel(d, cutoff) {
    if (Math.abs(d) >= HALF_WIDTH)
      return 0;
    const x = 2 * cutoff * d;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    const blackman = 0.42 + 0.5 * Math.cos(Math.PI * d / HALF_WIDTH) + 0.08 * Math.cos(2 * Math.PI * d / HALF_WIDTH);
    return sinc * blackman;
  }
  function toInt16(samples) {
    const out = new Int16Array(samples.length);
    for (let i = 0;i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    }
    return out;
  }

  // extension/src/meet-proto.ts
  var DEVICE = /^spaces\/[^/]+\/devices\/[^/]+$/u;
  var utf8 = new TextDecoder;
  var encoder = new TextEncoder;
  function varint(buf, at) {
    let x = 0, scale = 1;
    for (let k = 0;k < 10; k++) {
      if (at.i >= buf.length)
        throw new Error("truncated varint");
      const b = buf[at.i++];
      x += (b & 127) * scale;
      if ((b & 128) === 0)
        return x;
      scale *= 128;
    }
    throw new Error("varint too long");
  }
  function parse(buf) {
    const out = [];
    const at = { i: 0 };
    try {
      while (at.i < buf.length) {
        const key = varint(buf, at);
        const n = Math.floor(key / 8), wire = key % 8;
        if (n === 0)
          return null;
        if (wire === 0)
          out.push({ n, wire, value: varint(buf, at) });
        else if (wire === 2) {
          const len = varint(buf, at);
          if (at.i + len > buf.length)
            return null;
          out.push({ n, wire, value: buf.subarray(at.i, at.i + len) });
          at.i += len;
        } else if (wire === 1 || wire === 5) {
          const len = wire === 1 ? 8 : 4;
          if (at.i + len > buf.length)
            return null;
          out.push({ n, wire, value: buf.subarray(at.i, at.i + len) });
          at.i += len;
        } else
          return null;
      }
    } catch {
      return null;
    }
    return out;
  }
  var all = (fields, n) => fields.filter((f) => f.n === n);
  var bytes = (fields, n) => {
    const f = fields.find((x) => x.n === n && x.wire === 2);
    return f === undefined ? null : f.value;
  };
  var num = (fields, n) => {
    const f = fields.find((x) => x.n === n && x.wire === 0);
    return f === undefined ? null : f.value;
  };
  var text = (fields, n) => {
    const b = bytes(fields, n);
    return b === null ? null : utf8.decode(b);
  };
  var sub = (fields, n) => {
    const b = fields === null ? null : bytes(fields, n);
    return b === null ? null : parse(b);
  };
  function compressedBody(buf) {
    const fields = parse(buf);
    const z = fields === null ? null : bytes(fields, 2);
    return z !== null && isGzip(z) ? z : null;
  }
  var decodeCaptions = (buf) => decodeBody(sub(parse(buf), 1));
  var decodeCaptionsBody = (body) => decodeBody(parse(body));
  function decodeBody(body) {
    const frame = { captions: [], responses: [] };
    if (body === null)
      return frame;
    for (const e of all(body, 1)) {
      const entry = e.wire === 2 ? parse(e.value) : null;
      if (entry === null)
        continue;
      const utterance = num(entry, 1), version = num(entry, 2);
      const caption = sub(entry, 3);
      if (caption === null || utterance === null || version === null)
        continue;
      const device = text(caption, 6), said = text(caption, 3);
      if (device === null || !DEVICE.test(device) || said === null)
        continue;
      frame.captions.push({ utterance, version, text: said, device, final: num(caption, 2) === 1 });
    }
    for (const r of all(body, 2)) {
      const response = r.wire === 2 ? parse(r.value) : null;
      const id = response === null ? null : num(response, 1);
      if (id !== null)
        frame.responses.push(id);
    }
    return frame;
  }
  function decodeCaptionsChannel(buf) {
    const out = [];
    for (const e of all(parse(buf) ?? [], 1)) {
      const entry = e.wire === 2 ? parse(e.value) : null;
      if (entry === null)
        continue;
      const device = text(entry, 1), utterance = num(entry, 2), version = num(entry, 3), said = text(entry, 6);
      if (device === null || !DEVICE.test(device) || utterance === null || version === null || said === null)
        continue;
      const updated = sub(entry, 13);
      const seconds = updated === null ? null : num(updated, 1), nanos = updated === null ? null : num(updated, 2);
      const at = seconds === null ? undefined : seconds * 1000 + Math.floor((nanos ?? 0) / 1e6);
      out.push({ utterance, version, text: said, device, final: num(entry, 4) === 1, ...at !== undefined ? { at } : {} });
    }
    return out;
  }
  function readChatMessage(fields) {
    if (fields === null)
      return null;
    const id = text(fields, 1), said = text(sub(fields, 5) ?? [], 1);
    if (id === null || said === null)
      return null;
    const device = text(fields, 2);
    const sent = sub(fields, 4);
    const seconds = sent === null ? null : num(sent, 1);
    const at = seconds === null ? null : seconds * 1000 + Math.floor((num(sent, 2) ?? 0) / 1e6);
    const name = text(sub(fields, 8) ?? [], 1)?.trim() || null;
    return { id, device: device !== null && DEVICE.test(device) ? device : null, text: said, name, at, private: false };
  }
  function chatAt(body, path) {
    try {
      let at = parse(body);
      for (const n of path)
        at = sub(at, n);
      const message = readChatMessage(at);
      return message === null ? [] : [message];
    } catch {
      return [];
    }
  }
  var decodeCollectionsChat = (body) => chatAt(body, [1, 2, 13, 4, 2]);
  var decodeMessagesChat = (body) => chatAt(body, [1, 4, 1]);
  function readRequest(buf) {
    const request = sub(sub(parse(buf), 1), 2);
    const id = request === null ? null : num(request, 1);
    const toggle = sub(request, 2);
    if (id === null || toggle === null)
      return null;
    const config = bytes(toggle, 1);
    if (config === null)
      return null;
    const lang = config.length === 0 ? null : text(parse(config) ?? [], 2);
    return { id, lang };
  }
  function findDevices(buf, depth = 0, out = []) {
    const fields = parse(buf);
    if (fields === null || depth > 12)
      return out;
    const device = text(fields, 1);
    if (device !== null && DEVICE.test(device)) {
      const full = text(fields, 2)?.trim() || null;
      const short = text(fields, 29)?.trim() || null;
      const parentField = text(fields, 21);
      const parent = parentField !== null && DEVICE.test(parentField) ? parentField : full !== null && DEVICE.test(full) ? full : null;
      const usable = (n) => n !== null && !DEVICE.test(n) && !n.startsWith("http") ? n : null;
      const name = usable(full) ?? usable(short);
      if (name !== null || parent !== null) {
        out.push({ device, name, parent: parent !== device ? parent : null, state: num(fields, 4) });
        return out;
      }
    }
    for (const f of fields)
      if (f.wire === 2 && f.value.length >= 4)
        findDevices(f.value, depth + 1, out);
    return out;
  }
  function gzipFields(buf, depth = 0, out = []) {
    const fields = parse(buf);
    if (fields === null || depth > 6)
      return out;
    for (const f of fields) {
      if (f.wire !== 2)
        continue;
      const value = f.value;
      if (isGzip(value))
        out.push(value);
      else if (value.length >= 4)
        gzipFields(value, depth + 1, out);
    }
    return out;
  }
  var isGzip = (b) => b.length > 2 && b[0] === 31 && b[1] === 139;
  function putVarint(n, out) {
    while (n >= 128) {
      out.push(n % 128 | 128);
      n = Math.floor(n / 128);
    }
    out.push(n);
  }
  var putNum = (field, n, out) => {
    putVarint(field * 8, out);
    putVarint(n, out);
  };
  var putBytes = (field, b, out) => {
    putVarint(field * 8 + 2, out);
    putVarint(b.length, out);
    for (let i = 0;i < b.length; i++)
      out.push(b[i]);
  };
  var message = (fill) => {
    const out = [];
    fill(out);
    return out;
  };
  function captionsOnRequest(id, lang) {
    const l = encoder.encode(lang);
    const config = message((c) => {
      putBytes(2, l, c);
      putBytes(3, l, c);
    });
    const request = message((r) => {
      putNum(1, id, r);
      putBytes(2, message((t) => putBytes(1, config, t)), r);
    });
    return new Uint8Array(message((o) => putBytes(1, message((b) => putBytes(2, request, b)), o)));
  }
  var CAPTION_CONFIG = "client_config.caption_config";
  function captionConfigRequest(id, lang) {
    const l = encoder.encode(lang);
    const config = message((c) => putBytes(9, message((k) => {
      putBytes(1, l, k);
      putBytes(2, l, k);
    }), c));
    const update = message((u) => {
      putBytes(1, config, u);
      putBytes(2, message((m) => putBytes(1, encoder.encode(CAPTION_CONFIG), m)), u);
    });
    const request = message((r) => {
      putNum(1, id, r);
      putBytes(3, update, r);
    });
    return new Uint8Array(message((o) => putBytes(1, message((b) => putBytes(2, request, b)), o)));
  }
  function readCaptionConfig(buf) {
    const update = sub(sub(sub(parse(buf), 1), 2), 3);
    if (update === null || text(sub(update, 2) ?? [], 1) !== CAPTION_CONFIG)
      return null;
    const config = sub(sub(update, 1), 9);
    return config === null ? null : text(config, 1);
  }
  function sessionAnswers(body) {
    return all(parse(body) ?? [], 1).flatMap((f) => {
      const answer = f.wire === 2 ? parse(f.value) : null;
      const id = answer === null ? null : num(answer, 1);
      return id === null ? [] : [id];
    });
  }
  function plainBody(buf) {
    const fields = parse(buf);
    return fields === null ? null : bytes(fields, 1);
  }

  // extension/src/names/labels.ts
  var normName = (s) => (s ?? "").normalize("NFC").replace(/\s+/gu, " ").trim();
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

  // extension/src/names/meet-dom.ts
  var CONTROL = 'button,[role="button"]';
  var OVERLAY = '[role="dialog"],[role="menu"],[role="listbox"]';
  var EXCLUDED_ROLES = new Set(["menu", "listbox", "dialog", "option", "menuitem", "button"]);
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
  var CONTROL_OR_MENU = 'button, [role="button"], [role="menu"]';
  var NOT_A_NAME = `${CONTROL_OR_MENU}, [role="tooltip"]`;
  var BLOCK_TAGS = new Set(["DIV", "P"]);

  // extension/src/meet-channels.ts
  var CAPTIONS_LABEL = /^captions(_v\d+)?$/u;
  var V1_LABEL = "captions";
  var SESSION_LABEL = "media-session";
  var OWN_TIME_SLACK_MS = 120000;
  var FIRST_ASK_MS = 1500;
  var REASK_MS = 500;
  var ANSWER_MS = 1e4;
  var MAX_ASKS = 20;
  var FLUSH_MS = 1000;
  var WATCH_MS = 2000;
  var SAMPLE_LIMIT = 400;
  var nextRequestId = 1000001;
  var OWN = {
    openMs: 1000,
    bumpMs: 400,
    cycleMs: 2000,
    cycleGapMs: 1500,
    settleMs: 5000,
    reconcileMs: 2000,
    answerMs: 1e4,
    maxMisses: 3,
    quietMs: 60000
  };
  var MAIN_LABELS = new Set(["meet_messages", "copresent"]);
  var nativeSend = RTCDataChannel.prototype.send;
  var sampleCodes = new Set("".split(",").filter(Boolean));
  var meetingCode = () => /\/([a-z]{3}-[a-z]{4}-[a-z]{3})/u.exec(location.pathname)?.[1] ?? "";
  var nextSub = 1;
  var emit = () => {
    return;
  };
  var chosen = null;
  var meetLang = null;
  var fallback = captionsLanguage(DEFAULT_LANGUAGE);
  var lang = () => chosen ?? fallback;
  var flowing = (s) => s.meetOn ? meetLang ?? fallback : s.lang ?? lang();
  var subscriptions = new Map;
  var connections = new WeakMap;
  var mainPc = null;
  var own = null;
  var recording = null;
  var shown = null;
  var meetAsked = false;
  var meetAskedAt = 0;
  var offReads = 0;
  var cycling = false;
  var lastConfig = new WeakMap;
  var untold = [];
  var watchedPcs = new WeakSet;
  var watchedChannels = new WeakSet;
  var sampled = new WeakMap;
  var traffic = new WeakMap;
  var devices = new Map;
  var space = null;
  var spaceOf = (device) => /^spaces\/([^/]+)\//u.exec(device)?.[1] ?? null;
  var lastSeen = new Map;
  var pending = [];
  var safe2 = (fn) => {
    try {
      fn();
    } catch {}
  };
  function sample(channel, dir, bytes2, mine = false) {
    const n = sampled.get(channel) ?? 0;
    if (n >= SAMPLE_LIMIT || !sampleCodes.has(meetingCode()))
      return;
    sampled.set(channel, n + 1);
    let binary = "";
    const view = bytes2.subarray(0, 4096);
    for (let i = 0;i < view.length; i += 32768)
      binary += String.fromCharCode(...view.subarray(i, i + 32768));
    emit("dc.sample", { label: channel.label, id: channel.id, ...own?.channel === channel ? { own: 1 } : {}, dir, mine, bytes: bytes2.length, b64: btoa(binary) });
  }
  function count(channel, dir) {
    const t = traffic.get(channel);
    if (t !== undefined)
      t[dir] += 1;
  }
  function bytesOf(data) {
    if (data instanceof ArrayBuffer)
      return new Uint8Array(data);
    if (ArrayBuffer.isView(data))
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (data instanceof Blob)
      return data.arrayBuffer().then((b) => new Uint8Array(b));
    return null;
  }
  async function gunzip(bytes2) {
    const stream = new Blob([bytes2]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  function onCaption(c, source) {
    const key = `${source}|${c.device}|${c.utterance}`;
    const prev = lastSeen.get(key);
    if (prev !== undefined && (c.version <= prev.v || prev.text === c.text && prev.final === c.final))
      return;
    const now = Date.now();
    const at = c.at !== undefined && Math.abs(now - c.at) <= OWN_TIME_SLACK_MS ? c.at : null;
    lastSeen.set(key, { v: c.version, text: c.text, final: c.final, at: now });
    pending.push({ s: "meet", d: c.device, u: c.utterance, v: c.version, x: c.text, ...c.final ? { f: 1 } : {}, t: at ?? now, ...at !== null ? { o: 1 } : {} });
  }
  function flush() {
    if (pending.length > 0)
      emit("meet.captions", { items: pending.splice(0) });
    const old = Date.now() - 10 * 60000;
    for (const [key, seen] of lastSeen)
      if (seen.at < old)
        lastSeen.delete(key);
  }
  async function plainParts(bytes2, depth = 0) {
    if (depth > 3)
      return [];
    if (isGzip(bytes2))
      return plainParts(await gunzip(bytes2), depth + 1);
    const out = [bytes2];
    for (const z of gzipFields(bytes2))
      out.push(...await plainParts(z, depth + 1));
    return out;
  }
  async function onCollections(bytes2) {
    for (const plain of await plainParts(bytes2)) {
      for (const d of findDevices(plain)) {
        space = spaceOf(d.device) ?? space;
        const known = devices.get(d.device);
        const next = { name: d.name ?? known?.name ?? null, parent: d.parent ?? known?.parent ?? null, state: d.state ?? known?.state ?? null };
        if (known !== undefined && known.name === next.name && known.parent === next.parent && known.state === next.state)
          continue;
        devices.set(d.device, next);
        emit("meet.device", { d: d.device, name: next.name, parent: next.parent, state: next.state });
      }
    }
  }
  function resendChannelState() {
    for (const [device, d] of devices) {
      const of = spaceOf(device);
      if (of !== null && space !== null && of !== space)
        continue;
      emit("meet.device", { d: device, name: d.name, parent: d.parent, state: d.state, resent: 1 });
    }
    for (const s of subscriptions.values()) {
      if (s.state === "")
        continue;
      emit("meet.captions_sub", { state: s.state, label: s.channel.label, id: s.channel.id, sub: s.sub, lang: flowing(s), asks: s.asks, resent: 1 });
    }
    for (const [channel, r] of readOnly) {
      if (r.live)
        emit("meet.captions_sub", { state: "live", label: channel.label, id: channel.id, sub: r.sub, lang: meetLang, via: "channel", resent: 1 });
    }
    if (own !== null && own.state !== "") {
      emit("meet.captions_sub", { state: own.state, label: V1_LABEL, id: own.channel.id, sub: own.sub, lang: own.lang, via: "own", resent: 1 });
    }
    if (recording === true)
      tellUntold();
  }
  function tellUntold() {
    for (const u of untold.splice(0))
      emit("meet.captions_sub", { ...u, resent: 1 });
  }
  function emitEnd(data) {
    emit("meet.captions_sub", data);
    if (recording !== true)
      untold.push(data);
  }
  function setState(s, state, extra = {}) {
    if (s.state === state && s.told === flowing(s))
      return;
    s.state = state;
    s.told = flowing(s);
    emit("meet.captions_sub", { state, label: s.channel.label, id: s.channel.id, sub: s.sub, lang: s.told, asks: s.asks, ...extra });
  }
  function send(s, bytes2) {
    if (s.channel.readyState !== "open")
      return;
    nativeSend.call(s.channel, bytes2);
    count(s.channel, "out");
    sample(s.channel, "out", bytes2, true);
  }
  function ask(s) {
    s.timer = null;
    if (s.meetOn || s.channel.readyState !== "open" || s.asks >= MAX_ASKS)
      return;
    s.asked = nextRequestId++;
    s.askedAt = Date.now();
    s.asks++;
    s.live = false;
    s.lang = lang();
    send(s, captionsOnRequest(s.asked, s.lang));
    setState(s, "asked");
  }
  function askSoon(s, delayMs) {
    if (s.timer !== null)
      clearTimeout(s.timer);
    s.timer = setTimeout(() => safe2(() => ask(s)), delayMs);
  }
  function onFrame(s, frame) {
    if (s !== undefined && s.asked !== null && frame.responses.includes(s.asked)) {
      s.live = true;
      setState(s, "live");
      if (own !== null && own.pc === s.pc)
        endOwn(own, "yielded");
    }
    for (const c of frame.captions)
      onCaption(c, "meet");
  }
  var readOnly = new Map;
  function onCaptionsChannel(channel, bytes2) {
    const captions = decodeCaptionsChannel(bytes2);
    if (captions.length === 0)
      return;
    if (own?.channel === channel) {
      own.delivered = true;
      heard(own);
    } else if (channel.readyState === "open") {
      let r = readOnly.get(channel);
      if (r === undefined)
        readOnly.set(channel, r = { sub: nextSub++, live: false });
      if (!r.live) {
        r.live = true;
        emit("meet.captions_sub", { state: "live", label: channel.label, id: channel.id, sub: r.sub, lang: meetLang, via: "channel" });
      }
    }
    for (const c of captions)
      onCaption(c, "v1");
  }
  function onMeetSend(s, bytes2) {
    const request = readRequest(bytes2);
    if (request === null)
      return;
    if (request.lang !== null) {
      s.meetOn = true;
      followMeetLang(request.lang);
      setState(s, "meet_on");
      return;
    }
    s.meetOn = false;
    s.live = false;
    setState(s, "meet_off");
    askSoon(s, REASK_MS);
  }
  function followMeetLang(next) {
    if (next !== (meetLang ?? fallback))
      emit("meet.captions_lang", { lang: next });
    meetLang = next;
  }
  function watchdog() {
    const now = Date.now();
    for (const [channel, s] of subscriptions) {
      if (channel.readyState === "closed" || channel.readyState === "closing") {
        subscriptions.delete(channel);
        if (s.timer !== null)
          clearTimeout(s.timer);
        setState(s, "ended");
        continue;
      }
      if (!s.meetOn && !s.live && s.timer === null && channel.readyState === "open") {
        if (s.asked === null || now - s.askedAt > ANSWER_MS) {
          if (s.asked !== null)
            setState(s, "no_answer");
          ask(s);
        }
      }
    }
    safe2(() => reconcile(now));
    if (own !== null)
      watchOwn(own, now);
    else
      subscribe();
  }
  function ccOnScreen() {
    try {
      return captionControl(document)?.on ?? null;
    } catch {
      return null;
    }
  }
  function reconcile(now) {
    if (!meetAsked || cycling || now - meetAskedAt < OWN.reconcileMs || document.visibilityState !== "visible" || ccOnScreen() !== false) {
      offReads = 0;
      return;
    }
    offReads += 1;
    if (offReads < 2)
      return;
    offReads = 0;
    shown = false;
    captionsOff();
  }
  function setCallLanguage(code) {
    chosen = code === null ? null : captionsLanguage(code);
    reask();
  }
  function setDefaultLanguage(code) {
    if (callLanguage(code) === null)
      return;
    fallback = captionsLanguage(code);
    reask();
  }
  function reask() {
    for (const s of subscriptions.values()) {
      if (s.meetOn || s.asked === null || s.lang === lang() || s.channel.readyState !== "open")
        continue;
      askSoon(s, 0);
    }
    if (own !== null && own.asked !== null && own.lang !== lang())
      askOwn(own);
  }
  function mainConnection() {
    return mainPc;
  }
  function setRecording(on) {
    if (recording === on)
      return;
    recording = on;
    if (!on) {
      if (own !== null)
        endOwn(own, "paused");
    } else {
      tellUntold();
      subscribe();
    }
  }
  function setCaptionsShown(on) {
    if (!on && ccOnScreen() === true)
      return;
    if (shown === on && !(on === false && meetAsked))
      return;
    shown = on;
    if (on) {
      if (own !== null)
        endOwn(own, "yielded");
      return;
    }
    captionsOff();
  }
  function captionsOff() {
    meetAsked = false;
    offReads = 0;
    for (const [channel, r] of readOnly) {
      if (!r.live)
        continue;
      r.live = false;
      emitEnd({ state: "ended", label: channel.label, id: channel.id, sub: r.sub, lang: meetLang, via: "channel" });
    }
    setTimeout(() => safe2(subscribe), REASK_MS);
  }
  function captionsStalled() {
    if (cycling)
      return;
    const onScreen = ccOnScreen();
    if (onScreen === true) {
      cycleCaptions();
      return;
    }
    if (own !== null) {
      endOwn(own, "stalled");
      subscribe();
      return;
    }
    if (onScreen === null)
      shown = null;
    else
      shown = false;
    captionsOff();
  }
  function cycleCaptions() {
    cycling = true;
    emit("meet.cc_cycle", { step: "planned" });
    const click = (on) => {
      const cc = captionControl(document);
      if (cc === null || cc.on !== on)
        return false;
      cc.el.click();
      return true;
    };
    setTimeout(() => {
      let off = false;
      try {
        off = click(true);
      } catch {}
      emit("meet.cc_cycle", { step: off ? "off" : "skipped" });
      if (!off) {
        cycling = false;
        return;
      }
      setTimeout(() => {
        let on = false;
        try {
          on = click(false);
        } catch {}
        emit("meet.cc_cycle", { step: on ? "on" : "left_off" });
        setTimeout(() => {
          cycling = false;
        }, OWN.cycleGapMs);
      }, OWN.cycleGapMs);
    }, OWN.cycleMs);
  }
  function onCreated(pc, channel) {
    const c = connections.get(pc);
    if (c === undefined)
      return;
    if (channel.label === SESSION_LABEL)
      c.session = channel;
    else if (MAIN_LABELS.has(channel.label) && !c.main) {
      c.main = true;
      c.mainAt = Date.now();
      mainPc = pc;
      if (own !== null && own.pc !== pc)
        endOwn(own, "ended");
      meetAsked = false;
      setTimeout(() => safe2(subscribe), OWN.openMs);
    }
  }
  var v2Live = (pc) => [...subscriptions.values()].some((s) => s.pc === pc && (s.live || s.meetOn));
  function subscribe() {
    if (cycling)
      return;
    const pc = mainPc;
    const c = pc === null ? undefined : connections.get(pc);
    if (pc === null || c === undefined || own !== null || recording !== true || shown === true || meetAsked)
      return;
    if (!c.main || Date.now() - c.mainAt < OWN.openMs || c.misses >= OWN.maxMisses)
      return;
    if (c.session === null || c.session.readyState !== "open")
      return;
    if (v2Live(pc))
      return;
    if (pc.connectionState === "closed" || pc.signalingState === "closed")
      return;
    const onScreen = ccOnScreen();
    if (onScreen === true)
      return;
    if (onScreen === null && shown === null && Date.now() - c.mainAt < OWN.settleMs)
      return;
    const channel = c.native.call(pc, V1_LABEL, { ordered: true });
    const o = {
      pc,
      channel,
      sub: nextSub++,
      asked: null,
      askedAt: Date.now(),
      lang: null,
      live: false,
      delivered: false,
      heardAt: Date.now(),
      state: "",
      told: null
    };
    own = o;
    watchChannel(channel, "own");
    const start = () => safe2(() => {
      if (own === o)
        askOwn(o);
    });
    if (channel.readyState === "open")
      start();
    else
      channel.addEventListener("open", start, { once: true });
  }
  function askOwn(o) {
    const session = connections.get(o.pc)?.session;
    if (session == null || session.readyState !== "open")
      return;
    o.asked = nextRequestId++;
    o.askedAt = Date.now();
    o.lang = lang();
    sendSubscription(session, o.asked, o.lang, () => own === o);
    if (!o.live)
      setOwnState(o, "asked");
    else if (o.told !== o.lang)
      setOwnState(o, "live");
  }
  function sendSubscription(session, id, language, still) {
    const send2 = (requestId, l) => {
      if (session.readyState !== "open")
        return null;
      const bytes2 = captionConfigRequest(requestId, l);
      nativeSend.call(session, bytes2);
      count(session, "out");
      sample(session, "out", bytes2, true);
      const entry = { lang: l, ours: true };
      lastConfig.set(session, entry);
      return entry;
    };
    const first = send2(nextRequestId++, language === "en-US" ? "ru-RU" : "en-US");
    setTimeout(() => safe2(() => {
      if (first !== null && lastConfig.get(session) === first && still())
        send2(id, language);
    }), OWN.bumpMs);
  }
  function setOwnState(o, state) {
    if (o.state === state && o.told === o.lang)
      return;
    o.state = state;
    o.told = o.lang;
    emit("meet.captions_sub", { state, label: V1_LABEL, id: o.channel.id, sub: o.sub, lang: o.lang, via: "own" });
  }
  function heard(o) {
    o.heardAt = Date.now();
    const c = connections.get(o.pc);
    if (c !== undefined && o.delivered)
      c.misses = 0;
    if (o.live)
      return;
    o.live = true;
    setOwnState(o, "live");
  }
  function endOwn(o, state) {
    if (own === o)
      own = null;
    o.live = false;
    setOwnState(o, state);
    if (state === "paused")
      untold.push({ state, label: V1_LABEL, id: o.channel.id, sub: o.sub, lang: o.lang, via: "own" });
    try {
      o.channel.close();
    } catch {}
  }
  function watchOwn(o, now) {
    if (o.channel.readyState === "closed" || o.channel.readyState === "closing") {
      const c = connections.get(o.pc);
      if (c !== undefined && !o.delivered)
        c.misses += 1;
      endOwn(o, c !== undefined && c.misses >= OWN.maxMisses ? "gave_up" : "ended");
      subscribe();
      return;
    }
    const link = o.pc.connectionState;
    if (link !== undefined && link !== "connected") {
      o.askedAt = now;
      o.heardAt = now;
      return;
    }
    if (o.asked === null)
      return;
    if (!o.live) {
      if (now - o.askedAt <= OWN.answerMs)
        return;
      const c = connections.get(o.pc);
      if (c !== undefined)
        c.misses += 1;
      endOwn(o, c !== undefined && c.misses >= OWN.maxMisses ? "gave_up" : "no_answer");
      subscribe();
      return;
    }
    if (now - o.heardAt > OWN.quietMs) {
      o.heardAt = now;
      askOwn(o);
    }
  }
  function emitChat(messages, self) {
    const items = messages.map((m) => ({
      i: m.id,
      d: m.device,
      x: m.text,
      t: m.at,
      ...m.name !== null ? { n: m.name } : {},
      ...m.private ? { p: 1 } : {},
      ...self ? { self: 1 } : {}
    }));
    if (items.length > 0)
      emit("meet.chat", { items });
  }
  async function onChatCollections(bytes2) {
    if (!isGzip(bytes2))
      return;
    emitChat(decodeCollectionsChat(await gunzip(bytes2)), false);
  }
  async function onChatAnswer(bytes2) {
    const z = compressedBody(bytes2);
    const body = z !== null ? await gunzip(z) : plainBody(bytes2);
    if (body !== null)
      emitChat(decodeMessagesChat(body), true);
  }
  async function onSession(bytes2) {
    const o = own;
    if (o === null || o.asked === null || o.live)
      return;
    const z = compressedBody(bytes2);
    const body = z !== null ? await gunzip(z) : plainBody(bytes2);
    if (body !== null && sessionAnswers(body).includes(o.asked) && own === o)
      heard(o);
  }
  function watchChannel(channel, origin, pc = null) {
    if (watchedChannels.has(channel))
      return;
    watchedChannels.add(channel);
    traffic.set(channel, { in: 0, out: 0 });
    emit("dc.open", { label: channel.label, id: channel.id, origin, negotiated: channel.negotiated, ordered: channel.ordered });
    const label = channel.label;
    const isCaptions = CAPTIONS_LABEL.test(label);
    channel.addEventListener("message", (event) => {
      count(channel, "in");
      (async () => {
        const bytes2 = await bytesOf(event.data);
        if (bytes2 === null)
          return;
        sample(channel, "in", bytes2);
        if (label === "collections") {
          await onCollections(bytes2).catch(() => {
            return;
          });
          return onChatCollections(bytes2);
        }
        if (label === "meet_messages")
          return onChatAnswer(bytes2);
        if (label === SESSION_LABEL)
          return onSession(bytes2);
        if (!isCaptions)
          return;
        if (label === V1_LABEL)
          return onCaptionsChannel(channel, bytes2);
        const z = compressedBody(bytes2);
        onFrame(subscriptions.get(channel), z === null ? decodeCaptions(bytes2) : decodeCaptionsBody(await gunzip(z)));
      })().catch(() => {
        return;
      });
    });
    channel.addEventListener("close", () => {
      const t = traffic.get(channel);
      emit("dc.close", { label, id: channel.id, ...isCaptions && t !== undefined ? { in: t.in, out: t.out } : {} });
      const r = readOnly.get(channel);
      if (r?.live)
        emitEnd({ state: "ended", label, id: channel.id, sub: r.sub, lang: meetLang, via: "channel" });
      readOnly.delete(channel);
    });
    if (isCaptions && label !== V1_LABEL && origin === "local" && channel.negotiated) {
      const s = {
        channel,
        pc,
        meetOn: false,
        asked: null,
        askedAt: 0,
        asks: 0,
        timer: null,
        live: false,
        lang: null,
        told: null,
        state: "",
        sub: nextSub++
      };
      subscriptions.set(channel, s);
      const start = () => safe2(() => askSoon(s, FIRST_ASK_MS));
      if (channel.readyState === "open")
        start();
      else
        channel.addEventListener("open", start, { once: true });
    }
  }
  function watchPeerConnection(pc) {
    if (watchedPcs.has(pc))
      return;
    watchedPcs.add(pc);
    pc.addEventListener("datachannel", (event) => safe2(() => watchChannel(event.channel, "remote")));
    const native = pc.createDataChannel;
    connections.set(pc, { native, main: false, mainAt: 0, session: null, misses: 0 });
    Object.defineProperty(pc, "createDataChannel", {
      configurable: true,
      writable: true,
      value: function(...args) {
        const channel = native.apply(this, args);
        safe2(() => watchChannel(channel, "local", pc));
        safe2(() => onCreated(pc, channel));
        return channel;
      }
    });
  }
  function installMeetChannels(emitEvent, watchMs = WATCH_MS) {
    emit = emitEvent;
    RTCDataChannel.prototype.send = function(data) {
      safe2(() => {
        if (!watchedChannels.has(this))
          return;
        count(this, "out");
        const bytes2 = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
        if (bytes2 === null)
          return;
        sample(this, "out", bytes2);
        if (this.label === SESSION_LABEL) {
          const cc = readCaptionConfig(bytes2);
          if (cc === null)
            return;
          followMeetLang(cc);
          meetAsked = true;
          meetAskedAt = Date.now();
          const last = lastConfig.get(this);
          lastConfig.set(this, { lang: cc, ours: false });
          if (own !== null)
            endOwn(own, "yielded");
          if (last?.ours === true && !cycling)
            cycleCaptions();
          return;
        }
        const s = subscriptions.get(this);
        if (s !== undefined)
          onMeetSend(s, bytes2);
      });
      return nativeSend.call(this, data);
    };
    setInterval(() => safe2(flush), FLUSH_MS);
    setInterval(() => safe2(watchdog), watchMs);
  }

  // extension/src/main.ts
  var page = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  var safe3 = (fn) => {
    try {
      fn();
    } catch {}
  };
  var digest = crypto.subtle.digest.bind(crypto.subtle);
  var nativeConnect = AudioNode.prototype.connect;
  var nativeDisconnect = AudioNode.prototype.disconnect;
  var nativeCreateDestination = AudioContext.prototype.createMediaStreamDestination;
  var UNACKED_LIMIT_BYTES = 96 * 1024 * 1024;
  var port = null;
  var relayZero = false;
  var lastPing = 0;
  var nextId = 1;
  var unacked = new Map;
  var unackedBytes = 0;
  var evicted = 0;
  var evictedResent = 0;
  var resentAt = -Infinity;
  var usedNonces = new Set;
  var recordingChoice = null;
  var languageChoice = null;
  var ccOffChoice = null;
  var stillInCall = (main) => main !== null && main === mainConnection() && main.connectionState !== "closed";
  function post(id, message2) {
    if (port === null)
      return;
    try {
      port.postMessage({ id, message: message2.type === "pcm" && !relayZero ? expandZero(message2) : message2 });
    } catch {}
  }
  function send2(message2) {
    const id = nextId++;
    const bytes2 = message2.type === "pcm" ? Math.max(256, message2.pcm.byteLength) : 256;
    unacked.set(id, { message: message2, bytes: bytes2, sentAt: performance.now() });
    unackedBytes += bytes2;
    while (unackedBytes > UNACKED_LIMIT_BYTES && unacked.size > 1) {
      const [oldest, entry] = unacked.entries().next().value;
      unacked.delete(oldest);
      unackedBytes -= entry.bytes;
      evicted++;
    }
    post(id, message2);
    if (evicted > evictedResent && performance.now() - resentAt > 30000) {
      evictedResent = evicted;
      resentAt = performance.now();
      safe3(resendChannelState);
    }
  }
  var reoffers = new Reoffers;
  var reofferLater = null;
  function reoffer(fromAck = false) {
    if (port === null)
      return;
    const wait = reoffers.fill(unacked, performance.now(), (id, entry) => post(id, entry.message));
    if (wait !== null && fromAck && reofferLater === null)
      reofferLater = setTimeout(() => {
        reofferLater = null;
        safe3(reoffer);
      }, wait);
  }
  setInterval(() => safe3(reoffer), 5000);
  function onRelay(event) {
    const data = event.data;
    if (typeof data !== "object" || data === null)
      return;
    if ("ping" in data)
      lastPing = performance.now();
    else if ("ack" in data && typeof data.ack === "number") {
      const entry = unacked.get(data.ack);
      if (entry !== undefined) {
        unacked.delete(data.ack);
        unackedBytes -= entry.bytes;
      }
      safe3(() => reoffer(true));
    } else if ("resend" in data)
      safe3(resendChannelState);
    else if ("recording" in data && typeof data.recording === "boolean") {
      recordingChoice = data.recording;
      safe3(() => setRecording(data.recording));
    } else if ("language" in data && (data.language === null || typeof data.language === "string")) {
      const meeting = typeof data.meeting === "string" ? data.meeting : null;
      languageChoice = data.language === null ? null : { meeting, language: data.language };
      safe3(() => setCallLanguage(data.language));
    } else if ("defaultLanguage" in data && typeof data.defaultLanguage === "string")
      safe3(() => setDefaultLanguage(data.defaultLanguage));
    else if ("cc" in data && typeof data.cc === "boolean")
      safe3(() => setCaptionsShown(data.cc));
    else if ("ccOff" in data && (data.ccOff === null || typeof data.ccOff === "string")) {
      ccOffChoice = data.ccOff === null ? null : { meeting: data.ccOff, main: mainConnection() };
    } else if ("stalled" in data)
      safe3(captionsStalled);
    else if ("zero" in data && data.zero === 1)
      relayZero = true;
  }
  window.addEventListener("message", (event) => {
    const hello = event.data?.[MAIN_HELLO];
    if (event.source !== window || hello === undefined || event.ports.length !== 1)
      return;
    const offered = event.ports[0];
    const { nonce, proof } = hello;
    if (typeof nonce !== "string" || typeof proof !== "string" || usedNonces.has(nonce))
      return;
    usedNonces.add(nonce);
    linkProof(digest, "__MA_TEMPLATE_LINK_SECRET__", nonce).then((expected) => {
      if (expected !== proof || port !== null && performance.now() - lastPing < 3000)
        return;
      port?.close();
      port = offered;
      relayZero = false;
      port.onmessage = onRelay;
      lastPing = performance.now();
      port.postMessage({
        welcome: page,
        ...recordingChoice === null ? {} : { recording: recordingChoice },
        ...languageChoice === null ? {} : { language: languageChoice },
        ...ccOffChoice === null || !stillInCall(ccOffChoice.main) ? {} : { ccOff: ccOffChoice.meeting }
      });
      for (const [id, entry] of unacked)
        post(id, entry.message);
    }).catch(() => {
      return;
    });
  });
  function event(name, data = {}) {
    send2({ type: "event", page, t: Date.now(), name, data });
  }
  function processorFor(track) {
    const Ctor = globalThis.MediaStreamTrackProcessor;
    if (typeof Ctor !== "function")
      throw new Error("MediaStreamTrackProcessor unavailable");
    try {
      return new Ctor({ track, maxBufferSize: 500 });
    } catch {
      return new Ctor(track, 500);
    }
  }
  var readingTracks = new WeakSet;
  var flushers = new Set;
  var streamCounter = 0;
  function readTrack(track, kind, info, share = false) {
    if (readingTracks.has(track) || track.kind !== "audio" || track.readyState === "ended")
      return null;
    readingTracks.add(track);
    const key = `${kind}-${++streamCounter}`;
    let reader;
    try {
      reader = processorFor(track).readable.getReader();
    } catch (error) {
      readingTracks.delete(track);
      event("reader.failed", { key, error: String(error) });
      return null;
    }
    event("reader.started", { key, kind, trackId: track.id, label: track.label, enabled: track.enabled, ...info });
    let stopped = false;
    const batcher = new Batcher(key, kind, share);
    flushers.add(batcher);
    (async () => {
      try {
        for (;; ) {
          const { value: frame, done } = await reader.read();
          if (done)
            break;
          if (stopped) {
            frame.close();
            break;
          }
          try {
            batcher.push(frame);
          } catch (error) {
            event("reader.frame_error", { key, error: String(error) });
          } finally {
            frame.close();
          }
        }
      } catch (error) {
        event("reader.error", { key, error: String(error) });
      } finally {
        batcher.flush();
        flushers.delete(batcher);
        readingTracks.delete(track);
        event("reader.ended", { key, readyState: track.readyState, stopped });
      }
    })();
    return {
      stop() {
        if (stopped)
          return;
        stopped = true;
        readingTracks.delete(track);
        reader.cancel().catch(() => {
          return;
        });
      }
    };
  }
  window.addEventListener("pagehide", () => safe3(() => flushers.forEach((b) => b.flush())));

  class Batcher {
    key;
    kind;
    share;
    resampler = null;
    chunks = [];
    length = 0;
    t0Perf = null;
    seq = 0;
    lastEnd = null;
    offsetMs = null;
    dropped = 0;
    constructor(key, kind, share) {
      this.key = key;
      this.kind = kind;
      this.share = share;
    }
    push(frame) {
      const frames = frame.numberOfFrames;
      const channels = Math.max(1, frame.numberOfChannels);
      const mono = new Float32Array(frames);
      const plane = new Float32Array(frames);
      for (let c = 0;c < channels; c++) {
        frame.copyTo(plane, { planeIndex: c, format: "f32-planar" });
        for (let i = 0;i < frames; i++)
          mono[i] += plane[i] / channels;
      }
      const gapUs = this.lastEnd === null ? 0 : frame.timestamp - this.lastEnd;
      if (this.offsetMs === null || gapUs < -50000) {
        if (this.offsetMs !== null)
          event("stream.clock_reset", { key: this.key, jumpMs: Math.round(gapUs / 1000) });
        else
          event("stream.first_frame", { key: this.key, timestampUs: frame.timestamp, perfMs: performance.now(), rate: frame.sampleRate, channels, frames });
        this.flush();
        this.t0Perf = null;
        this.offsetMs = performance.now() - frame.timestamp / 1000;
      } else if (gapUs > 50000) {
        event("stream.gap", { key: this.key, gapMs: Math.round(gapUs / 1000) });
        this.flush();
        this.t0Perf = null;
      }
      if (this.resampler === null || this.resampler.inputRate !== frame.sampleRate) {
        this.flush();
        this.resampler = new Resampler(frame.sampleRate, TARGET_RATE);
      }
      if (this.t0Perf === null)
        this.t0Perf = frame.timestamp / 1000 + this.offsetMs;
      this.lastEnd = frame.timestamp + frames / frame.sampleRate * 1e6;
      const out = this.resampler.push(mono);
      this.chunks.push(out);
      this.length += out.length;
      if (this.length >= TARGET_RATE * BATCH_SECONDS)
        this.flush();
    }
    flush() {
      if (this.length === 0 || this.t0Perf === null) {
        this.t0Perf = null;
        this.chunks = [];
        this.length = 0;
        return;
      }
      const all2 = new Float32Array(this.length);
      let offset = 0;
      for (const chunk of this.chunks) {
        all2.set(chunk, offset);
        offset += chunk.length;
      }
      const rms = [];
      const window2 = TARGET_RATE / 10;
      for (let start = 0;start < all2.length; start += window2) {
        let sum = 0;
        const end = Math.min(all2.length, start + window2);
        for (let i = start;i < end; i++)
          sum += all2[i] * all2[i];
        rms.push(Math.round(Math.sqrt(sum / (end - start)) * 1e5) / 1e5);
      }
      const wallT0 = Date.now() - (performance.now() - this.t0Perf);
      const pcm = toInt16(all2).buffer;
      const zero = isAllZero(pcm);
      send2({
        type: "pcm",
        page,
        key: this.key,
        kind: this.kind,
        seq: this.seq++,
        sampleRate: TARGET_RATE,
        t0: Math.round(wallT0),
        samples: all2.length,
        rms,
        ...zero ? { zero: true, pcm: new ArrayBuffer(0) } : { pcm },
        ...this.share ? { share: true } : {}
      });
      this.t0Perf += all2.length / TARGET_RATE * 1000;
      this.chunks = [];
      this.length = 0;
      if (evicted > this.dropped) {
        event("transport.evicted", { batches: evicted });
        this.dropped = evicted;
      }
    }
  }
  var senderReaders = new WeakMap;
  var selfTracks = new WeakSet;
  var displayAudio = new DisplayAudio;
  function isCaptureTrack(track) {
    if (selfTracks.has(track))
      return true;
    try {
      const { groupId } = track.getSettings();
      return typeof groupId === "string" && groupId !== "";
    } catch {
      return false;
    }
  }
  function onLocalTrack(sender, track) {
    const current = senderReaders.get(sender);
    if (current?.track === track)
      return;
    if (current !== undefined) {
      current.reader?.stop();
      senderReaders.delete(sender);
      event("self.replaced", { next: track?.id ?? null });
    }
    if (track === null || track.kind !== "audio" || track.readyState !== "live")
      return;
    const { kind, share } = displayAudio.sent(track);
    if (!share)
      selfTracks.add(track);
    const reader = readTrack(track, kind, { enabled: track.enabled, ...share ? { share } : {} }, share);
    senderReaders.set(sender, { track, reader });
    track.addEventListener("ended", () => safe3(() => {
      const entry = senderReaders.get(sender);
      if (entry?.track === track) {
        entry.reader?.stop();
        senderReaders.delete(sender);
      }
    }));
  }
  function proxyConstructor(name, after) {
    const target = window;
    const Native = target[name];
    if (typeof Native !== "function")
      return;
    const proxy = new Proxy(Native, {
      construct(nativeCtor, args, newTarget) {
        const instance = Reflect.construct(nativeCtor, args, newTarget);
        safe3(() => after(instance, args));
        return instance;
      }
    });
    target[name] = proxy;
    safe3(() => Object.defineProperty(Native.prototype, "constructor", { value: proxy, writable: true, configurable: true }));
  }
  function hookSenders() {
    proxyConstructor("RTCPeerConnection", (pc) => {
      safe3(() => watchPeerConnection(pc));
      for (const name of ["addTrack", "addTransceiver"]) {
        const original = pc[name];
        if (typeof original !== "function")
          continue;
        Object.defineProperty(pc, name, {
          configurable: true,
          writable: true,
          value: function(...callArgs) {
            const result = original.apply(this, callArgs);
            safe3(() => {
              const sender = name === "addTrack" ? result : result?.sender;
              if (sender !== undefined)
                onLocalTrack(sender, sender.track ?? null);
            });
            return result;
          }
        });
      }
    });
    const proto = window.RTCRtpSender?.prototype;
    const nativeReplace = proto?.replaceTrack;
    if (proto !== undefined && typeof nativeReplace === "function") {
      proto.replaceTrack = function(track) {
        safe3(() => onLocalTrack(this, track));
        return nativeReplace.call(this, track);
      };
    }
  }
  var contextReaders = new WeakMap;
  var watchedContexts = new WeakSet;
  var nodeIds = new WeakMap;
  var nodeCounter = 0;
  var edgeEvents = 0;
  var idOf = (node) => {
    let id = nodeIds.get(node);
    if (id === undefined) {
      id = `${node.constructor?.name ?? "?"}#${++nodeCounter}`;
      nodeIds.set(node, id);
    }
    return id;
  };
  function watchContext(context) {
    if (watchedContexts.has(context))
      return;
    watchedContexts.add(context);
    event("context.seen", { id: idOf(context), rate: context.sampleRate, state: context.state, top: window === window.top });
    context.addEventListener("statechange", () => safe3(() => {
      event("context.state", { id: idOf(context), state: context.state });
      if (context.state !== "closed")
        return;
      for (const reader of contextReaders.get(context) ?? [])
        reader.stop();
      contextReaders.delete(context);
      mixTaps.delete(context);
    }));
  }
  function remember(context, reader) {
    if (reader === null)
      return;
    const list = contextReaders.get(context) ?? [];
    list.push(reader);
    contextReaders.set(context, list);
  }
  var sourceTaps = new WeakMap;
  var tappedSources = new WeakSet;
  function tapSourceNode(node, context, info, share) {
    if (!(context instanceof AudioContext))
      return;
    let dest = sourceTaps.get(node);
    if (dest === undefined) {
      dest = nativeCreateDestination.call(context);
      dest.channelCount = 1;
      dest.channelCountMode = "explicit";
      sourceTaps.set(node, dest);
      const track = dest.stream.getAudioTracks()[0];
      if (track !== undefined)
        remember(context, readTrack(track, "source", info, share));
    }
    if (!tappedSources.has(node)) {
      nativeConnect.call(node, dest);
      tappedSources.add(node);
    }
  }
  function onSource(via, node, tracks, context) {
    let share = false;
    for (const track of tracks) {
      const shared = displayAudio.has(track);
      const capture = !shared && isCaptureTrack(track);
      event("source.created", { via, trackId: track.id, label: track.label, capture, ...shared ? { share: true } : {}, context: context ? idOf(context) : null });
      if (capture)
        return;
      share ||= shared;
    }
    if (tracks.length === 0)
      return;
    const info = { via, label: tracks[0].label, rate: context?.sampleRate ?? null, ...share ? { share } : {} };
    if (node !== null && context !== null) {
      watchContext(context);
      tapSourceNode(node, context, info, share);
    } else {
      for (const track of tracks)
        readTrack(track, "source", info, share);
    }
  }
  function hookSourceNodes() {
    const proto = AudioContext.prototype;
    const nativeStreamSource = proto.createMediaStreamSource;
    proto.createMediaStreamSource = function(stream) {
      const node = nativeStreamSource.call(this, stream);
      safe3(() => onSource("createMediaStreamSource", node, stream.getAudioTracks(), this));
      return node;
    };
    const withTrackSource = proto;
    const nativeTrackSource = withTrackSource.createMediaStreamTrackSource;
    if (typeof nativeTrackSource === "function") {
      withTrackSource.createMediaStreamTrackSource = function(track) {
        const node = nativeTrackSource.call(this, track);
        safe3(() => onSource("createMediaStreamTrackSource", node, [track], this));
        return node;
      };
    }
    proxyConstructor("MediaStreamAudioSourceNode", (node, args) => {
      const stream = args[1]?.mediaStream;
      if (stream !== undefined)
        onSource("MediaStreamAudioSourceNode", node, stream.getAudioTracks(), args[0]);
    });
    proxyConstructor("AudioContext", (context) => watchContext(context));
    proxyConstructor("AudioWorkletNode", (node, args) => {
      event("audio.worklet_node", { processor: String(args[1]).slice(0, 80), inputs: node.numberOfInputs, outputs: node.numberOfOutputs, id: idOf(node) });
    });
    const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
    const nativeSet = descriptor?.set;
    if (descriptor !== undefined && nativeSet !== undefined) {
      Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
        ...descriptor,
        set(value) {
          nativeSet.call(this, value);
          safe3(() => {
            if (value instanceof MediaStream && value.getAudioTracks().length > 0) {
              event("element.srcObject", { tag: this.tagName, tracks: value.getAudioTracks().length, muted: this.muted });
              onSource("srcObject", null, value.getAudioTracks(), null);
            }
          });
        }
      });
    }
    const nativePlay = HTMLMediaElement.prototype.play;
    let plays = 0;
    HTMLMediaElement.prototype.play = function() {
      safe3(() => {
        if (plays++ < 50) {
          const stream = this.srcObject instanceof MediaStream ? this.srcObject : null;
          event("element.play", { tag: this.tagName, srcObjectAudio: stream?.getAudioTracks().length ?? 0, src: this.currentSrc.slice(0, 40), muted: this.muted });
        }
      });
      return nativePlay.call(this);
    };
  }
  var mixTaps = new WeakMap;
  var tappedOutputs = new WeakMap;
  function hookSpeakers() {
    const proto = AudioNode.prototype;
    proto.connect = function(...args) {
      const result = nativeConnect.apply(this, args);
      safe3(() => {
        const target = args[0];
        if (edgeEvents < 300 && typeof target === "object" && target !== null) {
          edgeEvents++;
          event("graph.connect", { from: idOf(this), to: idOf(target), output: args[1] ?? 0, context: idOf(this.context) });
        }
        const sourceTap = sourceTaps.get(this);
        if (sourceTap !== undefined && !tappedSources.has(this)) {
          nativeConnect.call(this, sourceTap);
          tappedSources.add(this);
        }
        if (!(target instanceof AudioDestinationNode) || !(this.context instanceof AudioContext))
          return;
        watchContext(this.context);
        let tap = mixTaps.get(this.context);
        if (tap === undefined) {
          tap = nativeCreateDestination.call(this.context);
          mixTaps.set(this.context, tap);
          const track = tap.stream.getAudioTracks()[0];
          if (track !== undefined)
            remember(this.context, readTrack(track, "mix", { rate: this.context.sampleRate, context: idOf(this.context) }));
        }
        const output = typeof args[1] === "number" ? args[1] : 0;
        const outputs = tappedOutputs.get(this) ?? new Set;
        if (!outputs.has(output)) {
          nativeConnect.call(this, tap, output);
          outputs.add(output);
          tappedOutputs.set(this, outputs);
          event("mix.connected", { node: idOf(this), output });
        }
      });
      return result;
    };
    proto.disconnect = function(...args) {
      const result = nativeDisconnect.apply(this, args);
      safe3(() => {
        if (args.length === 0 || typeof args[0] === "number")
          tappedSources.delete(this);
        const outputs = tappedOutputs.get(this);
        if (outputs === undefined)
          return;
        if (args.length === 0)
          tappedOutputs.delete(this);
        else if (typeof args[0] === "number")
          outputs.delete(args[0]);
        else if (args[0] instanceof AudioDestinationNode) {
          const tap = mixTaps.get(this.context);
          tappedOutputs.delete(this);
          if (tap !== undefined)
            nativeDisconnect.call(this, tap);
        }
      });
      return result;
    };
  }
  var hookDisplayAudio = () => displayAudio.install(window);
  for (const install of [hookDisplayAudio, hookSenders, hookSourceNodes, hookSpeakers, () => installMeetChannels(event)]) {
    try {
      install();
    } catch (error) {
      event("hook.install_failed", { hook: install.name, error: String(error) });
    }
  }
  event("page.loaded", { url: location.pathname, top: window === window.top, readyState: document.readyState, ua: navigator.userAgent });
})();
