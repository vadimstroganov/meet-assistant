// Meet's data-channel messages, read and written without a schema. Pure and dependency-free: the page realm bundles
// it and the tests run it under Bun.
//
// Field paths measured live on 2026-09-23 (a Workspace account served `captions_v2`):
//
//   captions_v2, server -> client   {1: body} or, for bursts, {2: gzip(body)}
//     body      {1: entry*, 2: response*, 6: {1: unix seconds}}
//     entry     {1: utterance, 2: version, 3: caption}        one revision of one utterance, text cumulative
//               {2: version, 4: {}}                           channel state, no text
//     caption   {2: 1 when final, 3: text, 4: lang, 5: lang, 6: "spaces/<space>/devices/<n>"}
//     response  {1: request id, 3: {}}                        the server accepted a captions on/off request
//               {1: request id, 4: {}, 10001: n}              ... a hello, echoing its counter
//   captions_v2, client -> server   {1: {1: ack*, 2: request}}
//     ack       the entry's own ids with its payload field set to 1: {1: u, 2: v, 3: 1} or {2: v, 4: 1}; the client
//               acks every frame at once, all its entries in one message
//     request   {1: id, 3: {1: 1, 2: 1, 4: 1}}                hello, the first message on a new channel; Meet repeats
//                                                             it with a counter in field 10001 (after 1, 2, 5, 9, 17,
//                                                             then every 16 s) only while no answer reaches it
//               {1: id, 2: {1: {2: lang, 3: lang}}}           captions on, in that language
//               {1: id, 2: {1: {}}}                           captions off
//   media-session, client -> server (measured 2026-09-28; the same envelope and acks)
//     request   {1: id, 3: {1: {9: {1: lang, 2: lang}}, 2: {1: "client_config.caption_config"}}}
//                                                             Meet's caption subscription, sent as CC is switched on;
//                                                             switching CC off sends nothing here
//   media-session, server -> client   {2: gzip(body)}, body {1: {1: request id, 4: state}} (an answer) or
//                                     {2: {2: version, 3: state}} (the session's state)
//   collections, server -> client   gzip, or a message with gzip inside a field ({2: gzip(...)}, measured for the
//                                   larger ones, e.g. the snapshot of who was already there); anywhere inside, a device:
//     device    {1: "spaces/<space>/devices/<n>", 2: full name, 4: state (1 present, 6 left), 21: parent device,
//               29: short display name}; guests and dial-ins may carry only 29. A companion device (a second tab,
//               a presentation) was seen as {1: device, 2: <its parent's device path>}.
//
// Chat messages (measured 2026-10-15, test meeting). Two sources, one message shape:
//   collections, server -> client   the whole frame is gzip; inflated {1: {2: {13: {4: {1: {1: seq}, 2: message}}}}}:
//                                   OTHER people's messages (path 1.2.13.4.2). Most collections frames carry the roster
//                                   instead and have no such path.
//   meet_messages, server -> client {1: body} or {2: gzip(body)}, body {1: {1: request id, 4: {1: message, 5: seq}}}:
//                                   the server's answer to the user's OWN message (1.1.4.1 from the frame). What the user sends
//                                   goes out on the same channel without an id yet; it is not read.
//   message   {1: "spaces/<space>/messages/<id>", 2: sender device, 3: sender's session id, 4: {1: seconds, 2: nanos}
//             (sent), 5: {1: text}, 8: {1: display name, 2: avatar URL}}; a multi-line text holds a literal newline.
// No direct (private) messages and no per-message reactions exist in the chat of the measured Meet.
//
// Captions only flow while the channel's client asks for them, and Meet asks only while its CC button is on. The
// server keeps one captions stream per label: a second channel under the same label takes the whole stream over
// (measured: Meet's own channel then received nothing, not even replies, and its CC button stopped working).

// `at`: when the revision was spoken, wall-clock ms, when the message says so (the captions channel does).
export interface Caption { utterance: number; version: number; text: string; device: string; final: boolean; at?: number }
export interface CaptionsFrame { captions: Caption[]; responses: number[] }
export interface Device { device: string; name: string | null; parent: string | null; state: number | null }
export interface CaptionsRequest { id: number; lang: string | null } // lang null = captions off

const DEVICE = /^spaces\/[^/]+\/devices\/[^/]+$/u;
const utf8 = new TextDecoder();
const encoder = new TextEncoder();

type Value = number | Uint8Array;
interface Field { n: number; wire: number; value: Value }

// Varints above 2^53 lose precision; none of the fields read here come close.
function varint(buf: Uint8Array, at: { i: number }): number {
  let x = 0, scale = 1;
  for (let k = 0; k < 10; k++) {
    if (at.i >= buf.length) throw new Error("truncated varint");
    const b = buf[at.i++]!;
    x += (b & 0x7f) * scale;
    if ((b & 0x80) === 0) return x;
    scale *= 128;
  }
  throw new Error("varint too long");
}

/** All fields of one message, or null when the bytes are not a well-formed message. */
export function parse(buf: Uint8Array): Field[] | null {
  const out: Field[] = [];
  const at = { i: 0 };
  try {
    while (at.i < buf.length) {
      const key = varint(buf, at);
      const n = Math.floor(key / 8), wire = key % 8;
      if (n === 0) return null;
      if (wire === 0) out.push({ n, wire, value: varint(buf, at) });
      else if (wire === 2) {
        const len = varint(buf, at);
        if (at.i + len > buf.length) return null;
        out.push({ n, wire, value: buf.subarray(at.i, at.i + len) });
        at.i += len;
      } else if (wire === 1 || wire === 5) {
        const len = wire === 1 ? 8 : 4;
        if (at.i + len > buf.length) return null;
        out.push({ n, wire, value: buf.subarray(at.i, at.i + len) });
        at.i += len;
      } else return null;
    }
  } catch {
    return null;
  }
  return out;
}

const all = (fields: Field[], n: number): Field[] => fields.filter((f) => f.n === n);
const bytes = (fields: Field[], n: number): Uint8Array | null => {
  const f = fields.find((x) => x.n === n && x.wire === 2);
  return f === undefined ? null : (f.value as Uint8Array);
};
const num = (fields: Field[], n: number): number | null => {
  const f = fields.find((x) => x.n === n && x.wire === 0);
  return f === undefined ? null : (f.value as number);
};
const text = (fields: Field[], n: number): string | null => {
  const b = bytes(fields, n);
  return b === null ? null : utf8.decode(b);
};
const sub = (fields: Field[] | null, n: number): Field[] | null => {
  const b = fields === null ? null : bytes(fields, n);
  return b === null ? null : parse(b);
};

/** The body of a frame the server sent gzip-compressed ({2: gzip(body)}, seen for bursts), still compressed. */
export function compressedBody(buf: Uint8Array): Uint8Array | null {
  const fields = parse(buf);
  const z = fields === null ? null : bytes(fields, 2);
  return z !== null && isGzip(z) ? z : null;
}

export const decodeCaptions = (buf: Uint8Array): CaptionsFrame => decodeBody(sub(parse(buf), 1));

/** A frame body already taken out of its envelope, e.g. a decompressed one. */
export const decodeCaptionsBody = (body: Uint8Array): CaptionsFrame => decodeBody(parse(body));

function decodeBody(body: Field[] | null): CaptionsFrame {
  const frame: CaptionsFrame = { captions: [], responses: [] };
  if (body === null) return frame;
  for (const e of all(body, 1)) {
    const entry = e.wire === 2 ? parse(e.value as Uint8Array) : null;
    if (entry === null) continue;
    const utterance = num(entry, 1), version = num(entry, 2);
    const caption = sub(entry, 3);
    if (caption === null || utterance === null || version === null) continue;
    const device = text(caption, 6), said = text(caption, 3);
    if (device === null || !DEVICE.test(device) || said === null) continue;
    frame.captions.push({ utterance, version, text: said, device, final: num(caption, 2) === 1 });
  }
  for (const r of all(body, 2)) {
    const response = r.wire === 2 ? parse(r.value as Uint8Array) : null;
    const id = response === null ? null : num(response, 1);
    if (id !== null) frame.responses.push(id);
  }
  return frame;
}

/**
 * The channel Meet opens as "captions" when CC is switched on: since 2026-09-25 it is the only captions channel this
 * account gets (captions_v2 is no longer created). Meet subscribes it through media-session (caption_config); the server
 * sends to the connection's newest "captions" channel, and stops once the user switches CC off (measured 2026-09-28;
 * on 2026-09-25 they kept flowing, while another extension held CC on). Each message is one revision of one utterance:
 * {1: {1: device, 2: utterance, 3: revision (rising per channel), 4: 1 when final, 6: text, 12: start, 13: updated}},
 * the times as {1: seconds, 2: nanos}.
 */
export function decodeCaptionsChannel(buf: Uint8Array): Caption[] {
  const out: Caption[] = [];
  for (const e of all(parse(buf) ?? [], 1)) {
    const entry = e.wire === 2 ? parse(e.value as Uint8Array) : null;
    if (entry === null) continue;
    const device = text(entry, 1), utterance = num(entry, 2), version = num(entry, 3), said = text(entry, 6);
    if (device === null || !DEVICE.test(device) || utterance === null || version === null || said === null) continue;
    const updated = sub(entry, 13);
    const seconds = updated === null ? null : num(updated, 1), nanos = updated === null ? null : num(updated, 2);
    const at = seconds === null ? undefined : seconds * 1000 + Math.floor((nanos ?? 0) / 1e6);
    out.push({ utterance, version, text: said, device, final: num(entry, 4) === 1, ...(at !== undefined ? { at } : {}) });
  }
  return out;
}

/** One chat message as Meet carries it (measured 2026-10-15); `private` is always false: Meet offered no direct messages. */
export interface ChatMessage { id: string; device: string | null; text: string; name: string | null; at: number | null; private: boolean }

function readChatMessage(fields: Field[] | null): ChatMessage | null {
  if (fields === null) return null;
  const id = text(fields, 1), said = text(sub(fields, 5) ?? [], 1);
  if (id === null || said === null) return null;
  const device = text(fields, 2);
  const sent = sub(fields, 4);
  const seconds = sent === null ? null : num(sent, 1);
  const at = seconds === null ? null : seconds * 1000 + Math.floor((num(sent!, 2) ?? 0) / 1e6);
  const name = text(sub(fields, 8) ?? [], 1)?.trim() || null;
  return { id, device: device !== null && DEVICE.test(device) ? device : null, text: said, name, at, private: false };
}

function chatAt(body: Uint8Array, path: number[]): ChatMessage[] {
  try {
    let at: Field[] | null = parse(body);
    for (const n of path) at = sub(at, n);
    const message = readChatMessage(at);
    return message === null ? [] : [message];
  } catch {
    return [];
  }
}

/** The chat message in an inflated collections frame (path 1.2.13.4.2); an empty list for any other frame. */
export const decodeCollectionsChat = (body: Uint8Array): ChatMessage[] => chatAt(body, [1, 2, 13, 4, 2]);

/** The user's own message in a meet_messages answer's plain or inflated body (path 1.4.1 of the body, 1.1.4.1 of a plain frame); an empty list otherwise. */
export const decodeMessagesChat = (body: Uint8Array): ChatMessage[] => chatAt(body, [1, 4, 1]);

/** A captions on/off request Meet itself sent, so its language can be followed. */
export function readRequest(buf: Uint8Array): CaptionsRequest | null {
  const request = sub(sub(parse(buf), 1), 2);
  const id = request === null ? null : num(request, 1);
  const toggle = sub(request, 2);
  if (id === null || toggle === null) return null;
  const config = bytes(toggle, 1);
  if (config === null) return null;
  const lang = config.length === 0 ? null : text(parse(config) ?? [], 2);
  return { id, lang };
}

/** Every participant device anywhere in a (decompressed) collections message: its name, or its parent device. */
export function findDevices(buf: Uint8Array, depth = 0, out: Device[] = []): Device[] {
  const fields = parse(buf);
  if (fields === null || depth > 12) return out;
  const device = text(fields, 1);
  if (device !== null && DEVICE.test(device)) {
    const full = text(fields, 2)?.trim() || null;
    const short = text(fields, 29)?.trim() || null;
    const parentField = text(fields, 21);
    const parent = parentField !== null && DEVICE.test(parentField) ? parentField : full !== null && DEVICE.test(full) ? full : null;
    const usable = (n: string | null) => (n !== null && !DEVICE.test(n) && !n.startsWith("http") ? n : null);
    const name = usable(full) ?? usable(short);
    if (name !== null || parent !== null) {
      out.push({ device, name, parent: parent !== device ? parent : null, state: num(fields, 4) });
      return out;
    }
  }
  for (const f of fields) if (f.wire === 2 && (f.value as Uint8Array).length >= 4) findDevices(f.value as Uint8Array, depth + 1, out);
  return out;
}

/** Gzip blobs held inside the fields of a message (not the message itself), at any depth: to be inflated and read. */
export function gzipFields(buf: Uint8Array, depth = 0, out: Uint8Array[] = []): Uint8Array[] {
  const fields = parse(buf);
  if (fields === null || depth > 6) return out;
  for (const f of fields) {
    if (f.wire !== 2) continue;
    const value = f.value as Uint8Array;
    if (isGzip(value)) out.push(value);
    else if (value.length >= 4) gzipFields(value, depth + 1, out);
  }
  return out;
}

export const isGzip = (b: Uint8Array): boolean => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

// ---- writing ------------------------------------------------------------------------------------------------------

function putVarint(n: number, out: number[]): void {
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
}
const putNum = (field: number, n: number, out: number[]) => { putVarint(field * 8, out); putVarint(n, out); };
const putBytes = (field: number, b: ArrayLike<number>, out: number[]) => {
  putVarint(field * 8 + 2, out);
  putVarint(b.length, out);
  for (let i = 0; i < b.length; i++) out.push(b[i]!);
};
const message = (fill: (out: number[]) => void): number[] => { const out: number[] = []; fill(out); return out; };

/** The captions-on request, byte for byte as Meet sends it. */
export function captionsOnRequest(id: number, lang: string): Uint8Array<ArrayBuffer> {
  const l = encoder.encode(lang);
  const config = message((c) => { putBytes(2, l, c); putBytes(3, l, c); });
  const request = message((r) => { putNum(1, id, r); putBytes(2, message((t) => putBytes(1, config, t)), r); });
  return new Uint8Array(message((o) => putBytes(1, message((b) => putBytes(2, request, b)), o)));
}

const CAPTION_CONFIG = "client_config.caption_config";

/**
 * Meet's caption subscription, sent on its "media-session" channel when CC is switched on, byte for byte as Meet sends
 * it (measured 2026-09-28): {1: {2: {1: id, 3: {1: {9: {1: lang, 2: lang}}, 2: {1: "client_config.caption_config"}}}}}.
 * The server then sends captions in that language to the newest "captions" channel of the connection.
 */
export function captionConfigRequest(id: number, lang: string): Uint8Array<ArrayBuffer> {
  const l = encoder.encode(lang);
  const config = message((c) => putBytes(9, message((k) => { putBytes(1, l, k); putBytes(2, l, k); }), c));
  const update = message((u) => { putBytes(1, config, u); putBytes(2, message((m) => putBytes(1, encoder.encode(CAPTION_CONFIG), m)), u); });
  const request = message((r) => { putNum(1, id, r); putBytes(3, update, r); });
  return new Uint8Array(message((o) => putBytes(1, message((b) => putBytes(2, request, b)), o)));
}

/** The language of a caption subscription Meet sent on media-session; null for any other message. */
export function readCaptionConfig(buf: Uint8Array): string | null {
  const update = sub(sub(sub(parse(buf), 1), 2), 3);
  if (update === null || text(sub(update, 2) ?? [], 1) !== CAPTION_CONFIG) return null;
  const config = sub(sub(update, 1), 9);
  return config === null ? null : text(config, 1);
}

/** The request ids a media-session frame answers: {1: body} or {2: gzip(body)}, body {1: {1: id, 4: state}*}. */
export function sessionAnswers(body: Uint8Array): number[] {
  return all(parse(body) ?? [], 1).flatMap((f) => {
    const answer = f.wire === 2 ? parse(f.value as Uint8Array) : null;
    const id = answer === null ? null : num(answer, 1);
    return id === null ? [] : [id];
  });
}

/** The body of a media-session frame sent uncompressed ({1: body}); a compressed one is `compressedBody`. */
export function plainBody(buf: Uint8Array): Uint8Array | null {
  const fields = parse(buf);
  return fields === null ? null : bytes(fields, 1);
}
