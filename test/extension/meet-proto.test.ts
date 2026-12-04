import { expect, test } from "bun:test";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  captionConfigRequest, captionsOnRequest, compressedBody, decodeCaptions, decodeCaptionsBody, decodeCaptionsChannel, decodeCollectionsChat, decodeMessagesChat, findDevices, gzipFields, isGzip,
  plainBody, readCaptionConfig, readRequest, sessionAnswers,
} from "../../extension/src/meet-proto";

// Wire bytes captured on 2026-09-23 in a test meeting (synthetic speech, test guests), channel captions_v2.
const hex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const DEVICE = "spaces/t42abFGHcdJK/devices/79";

test("the captions-on request is byte-identical to the one Meet sends", () => {
  expect(toHex(captionsOnRequest(2, "ru-RU"))).toBe("0a161214080212100a0e120572752d52551a0572752d5255");
  expect(readRequest(captionsOnRequest(1_000_001, "en-US"))).toEqual({ id: 1_000_001, lang: "en-US" });
});

test("a partial caption decodes with its speaker device", () => {
  const frame = decodeCaptions(hex("0a460a3c080110011a361a04d0bfd0be220572752d52552a0572752d5255321e7370616365732f743432616246474863644a4b2f646576696365732f37394801320608e5fdcfd506"));
  expect(frame.captions).toEqual([{ utterance: 1, version: 1, text: "по", device: DEVICE, final: false }]);
});

test("the final revision is marked final", () => {
  const frame = decodeCaptions(hex("0a650a5b080710071a5510011a21d181d180d0b0d0b2d0bdd0b5d0bdd0b8d18e20d18120d0b8d18ed0bbd0b5d0bc2e220572752d52552a0572752d5255321e7370616365732f743432616246474863644a4b2f646576696365732f373948013206088bfecfd506"));
  expect(frame.captions).toEqual([{ utterance: 7, version: 7, text: "сравнению с июлем.", device: DEVICE, final: true }]);
});

test("the channel's first state message and request responses carry no captions", () => {
  const first = decodeCaptions(hex("0a140a0410012200120408012200320608a5fdcfd506"));
  expect(first.captions).toEqual([]);
  expect(first.responses).toEqual([1]);
  expect(decodeCaptions(hex("0a06120408021a00")).responses).toEqual([2]);
});

test("Meet's own on/off requests are recognised, with their language", () => {
  expect(readRequest(hex("0a161214080212100a0e120572752d52551a0572752d5255"))).toEqual({ id: 2, lang: "ru-RU" });
  expect(readRequest(hex("0a081206080312020a00"))).toEqual({ id: 3, lang: null });
  expect(readRequest(hex("0a0c120a08011a06080110012001"))).toBeNull(); // the open request toggles nothing
  expect(readRequest(hex("0a060a0410012001"))).toBeNull();
});

// Meet's caption subscription on its media-session channel, as sent on 2026-09-28: Meet's own as CC was switched on
// (id 2, en-US), and one with our id that the server answered with captions.
const MEET_SUBSCRIPTION = "0a38123608021a320a104a0e0a05656e2d55531205656e2d5553121e0a1c636c69656e745f636f6e6669672e63617074696f6e5f636f6e666967";
const OUR_SUBSCRIPTION = "0a3a123808c1843d1a320a104a0e0a0572752d5255120572752d5255121e0a1c636c69656e745f636f6e6669672e63617074696f6e5f636f6e666967";

test("the caption subscription is byte-identical to Meet's", () => {
  expect(toHex(captionConfigRequest(2, "en-US"))).toBe(MEET_SUBSCRIPTION);
  expect(toHex(captionConfigRequest(1_000_001, "ru-RU"))).toBe(OUR_SUBSCRIPTION);
});

test("Meet's caption subscription is recognised with its language, and nothing else on media-session is", () => {
  expect(readCaptionConfig(hex(MEET_SUBSCRIPTION))).toBe("en-US");
  expect(readCaptionConfig(hex(OUR_SUBSCRIPTION))).toBe("ru-RU");
  // Meet's audio processor setting, the same kind of request for another field.
  expect(readCaptionConfig(hex("0a34123208011a2e0a043a02080412260a24636c69656e745f636f6e6669672e617564696f5f70726f636573736f725f636f6e666967"))).toBeNull();
  expect(readCaptionConfig(hex("0a060a0410011801"))).toBeNull(); // an ack
  expect(readCaptionConfig(hex(""))).toBeNull();
});

test("a media-session answer names its request, compressed or not; the session's state names none", () => {
  const answer = msg(field(1, msg(field(1, 100), field(4, msg(field(1, 4))))));
  expect(sessionAnswers(answer)).toEqual([100]); // (this file's field() writes one-byte numbers)
  const compressed = msg(field(2, new Uint8Array(gzipSync(answer))));
  expect(compressedBody(compressed)).not.toBeNull();
  expect(plainBody(msg(field(1, answer)))).toEqual(answer);
  expect(sessionAnswers(msg(field(2, msg(field(2, 3), field(3, msg(field(1, 1)))))))).toEqual([]); // {2: {2: version, 3: state}}
});

test("two responses in one captions_v2 body are both read", () => {
  const both = decodeCaptions(msg(field(1, msg(field(2, msg(field(1, 1), field(4, new Uint8Array()))), field(2, msg(field(1, 2), field(3, new Uint8Array())))))));
  expect(both.responses).toEqual([1, 2]);
});

test("garbage never throws", () => {
  for (const s of ["", "ff", "0a", "0aff01", "0a0512030a01ff", "1f8b0800"]) {
    expect(decodeCaptions(hex(s)).captions).toEqual([]);
    expect(findDevices(hex(s))).toEqual([]);
  }
});

// collections: a participant entry nested the way Meet sends it ({1: {2: {13: {1: {1: {1: seq}, 2: device}}}}}),
// gzip-compressed as a whole.
function field(n: number, payload: Uint8Array | string | number): number[] {
  if (typeof payload === "number") return [n * 8, payload];
  const b = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
  return [n * 8 + 2, b.length, ...b];
}
const msg = (...parts: number[][]) => new Uint8Array(parts.flat());

test("participant names are found inside collections messages", () => {
  const entry = msg(field(1, "spaces/abc/devices/80"), field(2, "Boris Test"), field(3, "https://lh3.googleusercontent.com/x"), field(4, 3));
  const participant = msg(field(1, msg(field(1, 45))), field(2, entry));
  const wrapped = msg(field(1, msg(field(2, msg(field(13, msg(field(1, participant))))))));
  const gz = new Uint8Array(gzipSync(wrapped));
  expect(isGzip(gz)).toBe(true);
  expect(findDevices(wrapped)).toEqual([{ device: "spaces/abc/devices/80", name: "Boris Test", parent: null, state: 3 }]);
});

test("a guest known only by the short display name (field 29) is still named", () => {
  const leaf = msg(field(1, "spaces/abc/devices/81"), field(4, 1), [29 * 8 + 2 & 0x7f | 0x80, 1, 5, ...new TextEncoder().encode("Guest")]);
  expect(findDevices(msg(field(2, msg(field(2, leaf)))))).toEqual([{ device: "spaces/abc/devices/81", name: "Guest", parent: null, state: 1 }]);
});

test("a companion device pointing at its parent is a relation, not a name", () => {
  // Measured 2026-09-24: {1: ".../devices/579", 2: ".../devices/577"} arrived for a participant's second device.
  const leaf = msg(field(1, "spaces/abc/devices/579"), field(2, "spaces/abc/devices/577"));
  expect(findDevices(msg(field(1, leaf)))).toEqual([{ device: "spaces/abc/devices/579", name: null, parent: "spaces/abc/devices/577", state: null }]);
});

test("gzip held inside a field is found for inflating (the larger collections messages)", () => {
  const entry = msg(field(1, "spaces/abc/devices/72"), field(2, "Alena Test"), field(4, 1));
  const inner = msg(field(2, msg(field(2, entry))));
  const z = new Uint8Array(gzipSync(inner));
  const outer = new Uint8Array([0x12, (z.length & 0x7f) | 0x80, z.length >> 7, ...z]); // {2: gzip}, 2-byte length
  expect(findDevices(outer)).toEqual([]); // nothing readable before inflating
  expect(gzipFields(outer)).toEqual([z]);
  expect(findDevices(inner)).toEqual([{ device: "spaces/abc/devices/72", name: "Alena Test", parent: null, state: 1 }]);
});

test("a stream entry that only references a device is not a participant", () => {
  const stream = msg(field(1, 1), field(2, 2), field(4, "3768822311"), field(6, "spaces/abc/devices/79"));
  const update = msg(field(1, msg(field(2, msg(field(3, msg(field(2, stream))))))));
  expect(findDevices(update)).toEqual([]);
});

test("a burst the server sent gzip-compressed decodes like a plain frame", () => {
  const plain = hex("0a650a5b080710071a5510011a21d181d180d0b0d0b2d0bdd0b5d0bdd0b8d18e20d18120d0b8d18ed0bbd0b5d0bc2e220572752d52552a0572752d5255321e7370616365732f743432616246474863644a4b2f646576696365732f373948013206088bfecfd506");
  const body = plain.subarray(2); // {1: body} -> body (length 0x65 fits one byte)
  const z = new Uint8Array(gzipSync(body));
  const frame = msg(field(2, z));
  expect(compressedBody(plain)).toBeNull();
  expect(compressedBody(frame)).toEqual(z);
  expect(decodeCaptionsBody(body).captions.map((c) => c.text)).toEqual(["сравнению с июлем."]);
});

// Meet's "captions" channel, the only one it opened for this account from 2026-09-25 (captions_v2 no longer came).
// Captured in a test meeting (test guests, synthetic speech); it kept flowing after CC was switched off.
const b64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const CHANNEL_DEVICE = "spaces/AB123C-d4_EF/devices/135";

test("the captions channel: a partial revision with its device, utterance, revision and own time", () => {
  expect(decodeCaptionsChannel(b64("ClcKH3NwYWNlcy9BQjEyM0MtZDRfRUYvZGV2aWNlcy8xMzUQARgBMg7QodC/0LDRgdC40LHQvkAKUApiDAijjdnVBhDzvoXsAWoLCKSN2dUGEOTSw2aAAQE="))).toEqual([
    { utterance: 1, version: 1, text: "Спасибо", device: CHANNEL_DEVICE, final: false, at: 1790330532215 },
  ]);
});

test("the captions channel: field 4 marks the final revision", () => {
  const [c] = decodeCaptionsChannel(b64("CoIBCh9zcGFjZXMvQUIxMjNDLWQ0X0VGL2RldmljZXMvMTM1EAEYJyABMjbQodC/0LDRgdC40LHQviwg0JDQvdC90LAg0KMg0LzQtdC90Y8g0LLQvtC/0YDQvtGBINC/0L5AClAKYgwIo43Z1QYQ876F7AFqDAimjdnVBhC1sLfPAYABAQ=="));
  expect(c).toMatchObject({ utterance: 1, version: 39, text: "Спасибо, Анна У меня вопрос по", device: CHANNEL_DEVICE, final: true });
});

test("the captions channel ignores what is not a caption", () => {
  expect(decodeCaptionsChannel(hex("0a00"))).toEqual([]);
  expect(decodeCaptionsChannel(new Uint8Array([0xff, 0x01]))).toEqual([]);
  expect(decodeCaptionsChannel(captionsOnRequest(2, "ru-RU"))).toEqual([]);
});

// Chat frames captured on 2026-10-15 in a test meeting (neutral text; senders renamed and avatar URLs replaced, so no
// real account is in them): collections (whole-frame gzip, other people's messages) and meet_messages (the server's
// answer to the user's own).
const CHAT_HOST = gunzipSync(hex("1f8b08000000000002ffe3bacd28748331eb2aa3d225462e260e6da1d38c5cbac50589c9a9c5fa85e5a98e4ecee645c525a52efab9a9c5c589e9405143734b230313232343134320616e2a248f4d794a6a592648d0c4d84c62deed991f269b2871733c3b79f01a9bc08c3f0bacb4b4b9343d527372f215d28af273154a32521532f28b4b74144a528b4b32f3d2159233124b1492130b4a4a8b520d189d8cb8b81df3f212154280d2a94542ca19252505c556fafa3919c67ae9f9f9e939a9a5c5a945c9f97925a979257ac9f9b9fa151e8c012c0040298753de000000"));
const CHAT_HOST_2 = gunzipSync(hex("1f8b08000000000002ffe3bac828748e31eb34a3d209462e260e43a1838c5cbac50589c9a9c5fa85e5a98e4ecee645c525a52efab9a9c5c589e9405143734b2303132353230303630353534b21796cca5352cb32418226c666120b6ecffc30d944899b63c69983d7d804664c3bc9a7a5c8251f9c9a57a2509e919993aa50995f5aa4509098979aa39059ac909c935f9c9a62c0e864c4c5ed989797a810925a5c925a24a49c515252506ca5af9f9361ac979e9f9f9e935a5a9c5a949c9f5702344a2f393f57bfc2833180050067fe9c4dd4000000"));
const CHAT_OWN_PLAIN = plainBody(hex("0ab8010ab501080222b0010aa9010a2d7370616365732f7177654142433772737475442f6d657373616765732f31373932303432333032363035383339121f7370616365732f7177654142433772737475442f646576696365732f34343118d5f1a1f09334220c08becac1d6061098bdf1a0022a090a07f09f918d206f6b300142310a0a54657374204775657374122368747470733a2f2f6c68332e676f6f676c6575736572636f6e74656e742e636f6d2f78480150042a023436"))!;
const CHAT_OWN_GZ = gunzipSync(compressedBody(hex("12ce011f8b08000000000002ffe3bac3c8c1a8749d91eb0223976e714162726ab17e6179aaa393b379517149a98b7e6e6a7171623a50d4d0dcd2c8c0c4c8d8c0c0d4d8ccd4dc54481e9bf294d4b24c90a08989a1c4958f0b3f4c3651e2e1d873eae0353681193fdefe67d432e0d2732f4d2d2e51c8482d4ad551c8cd4fce2e2db052c828292928b6d2d74fad48cc2dc849d54bcecfd587c819303a1972718580b480350a29c3d4e66418eba5e7e7a7e7a49616a71625e7e795a4e695807556783006b0683199980200a0b976d4df000000"))!);
const CHAT_OWN_MULTI = gunzipSync(compressedBody(hex("12d0011f8b08000000000002ffe3bac3c8c1a2749d91eb0223976e714162726ab17e6179aaa393b379517149a98b7e6e6a7171623a50d4d0dcd2c8c0c4c8c4d8ccd8d0d0dcd050481e9bf294d4b24c90a08989a1c4f58f0b3f4c3651e2e13872fae035368119ab2e4e61d432e0d24bcb04aa55c8c9cc4b55c84f534854c82dcd29c9d405f3a1b67115a726e7e7a580d518303a19727185a402b5b897024921e58c929282622b7dfd9c0c63bdf4fcfcf49cd4d2e2d422a08692d4bc12bde4fc5cfd0a0fc600162d26130b00d2dc4240df000000"))!);
const CHAT_DCRPC = hex("0a6b08181a670a430a020835122a0a11626f715f64656d6f6131323334353637412215626f715f64656d6f615f4131423243634464454667220272753a0d080110aa03180120012808380110021a1c6162433132654667696a4b6c6d4e6f50515273545575765758595a422a00");
const CAPTIONS_FRAME = hex("0a460a3c080110011a361a04d0bfd0be220572752d52552a0572752d5255321e7370616365732f743432616246474863644a4b2f646576696365732f37394801320608e5fdcfd506");

test("a collections frame's chat message decodes with id, device, text, name and time", () => {
  expect(decodeCollectionsChat(CHAT_HOST)).toEqual([{
    id: "spaces/qweABC7rstuD/messages/1792042214122175", device: "spaces/qweABC7rstuD/devices/436",
    text: "Hello from the host, testing chat capture", name: "Anna Tester", at: 1792042214122, private: false,
  }]);
  expect(decodeCollectionsChat(CHAT_HOST_2)[0]).toMatchObject({ text: "Sent while your panel is closed" });
});

test("the user's own messages decode from meet_messages answers, plain, gzip and multi-line", () => {
  expect(decodeMessagesChat(CHAT_OWN_PLAIN)).toEqual([{
    id: "spaces/qweABC7rstuD/messages/1792042302605839", device: "spaces/qweABC7rstuD/devices/441",
    text: "\u{1F44D} ok", name: "Test Guest", at: 1792042302605, private: false,
  }]);
  expect(decodeMessagesChat(CHAT_OWN_GZ)[0]).toMatchObject({ id: "spaces/qweABC7rstuD/messages/1792042300536575", text: "Guest here, mockup: https://example.com/mockup", name: "Test Guest", at: 1792042300536 });
  expect(decodeMessagesChat(CHAT_OWN_MULTI)[0]?.text).toBe("first line of a multi-line message\nsecond line");
});

test("frames that carry no chat message, on either decoder, and garbage decode to nothing without throwing", () => {
  for (const decode of [decodeCollectionsChat, decodeMessagesChat]) {
    expect(decode(hex("0a00"))).toEqual([]);
    expect(decode(new Uint8Array([0xff, 0xff, 0xff]))).toEqual([]);
    expect(decode(new Uint8Array(0))).toEqual([]);
    expect(decode(CHAT_DCRPC)).toEqual([]);
    expect(decode(CAPTIONS_FRAME)).toEqual([]);
  }
  // A message on the other channel's path is not one.
  expect(decodeCollectionsChat(CHAT_OWN_PLAIN)).toEqual([]);
  expect(decodeMessagesChat(CHAT_HOST)).toEqual([]);
});
