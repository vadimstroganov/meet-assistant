// Adds a cream sticker border around a transparent PNG (dilated silhouette under the art), so the navy outline and
// thin details stay readable on dark backgrounds too.
import sharp from "sharp";
const [src, dst, radiusArg] = process.argv.slice(2);
const R = Number(radiusArg ?? 8), pad = R + 4;
const base = sharp(src).extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0, alpha: 0 } });
const { data, info } = await base.clone().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const W = info.width, H = info.height;
const a = new Uint8Array(W * H);
for (let k = 0; k < W * H; k++) a[k] = data[k * 4 + 3]!;
// separable max filter with a circular kernel approximated by per-row spans
const out = new Uint8Array(W * H);
const spans: number[] = [];
for (let dy = -R; dy <= R; dy++) spans.push(Math.floor(Math.sqrt(R * R - dy * dy)));
// row-wise max over [x-s, x+s] precomputed per span width
const rowMax = new Map<number, Uint8Array>();
for (const s of new Set(spans)) {
  const m = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = 0;
    for (let dx = -s; dx <= s; dx++) { const xx = x + dx; if (xx >= 0 && xx < W) { const t = a[y * W + xx]!; if (t > v) v = t; } }
    m[y * W + x] = v;
  }
  rowMax.set(s, m);
}
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  let v = 0;
  for (let i = 0; i < spans.length; i++) { const yy = y + i - R; if (yy < 0 || yy >= H) continue; const t = rowMax.get(spans[i]!)![yy * W + x]!; if (t > v) v = t; }
  out[y * W + x] = v;
}
const border = Buffer.alloc(W * H * 4);
for (let k = 0; k < W * H; k++) { border[k * 4] = 255; border[k * 4 + 1] = 251; border[k * 4 + 2] = 241; border[k * 4 + 3] = out[k]!; }
const blurred = await sharp(border, { raw: { width: W, height: H, channels: 4 } }).blur(0.8).png().toBuffer();
const art = await base.png().toBuffer();
await sharp(blurred).composite([{ input: art }]).png({ compressionLevel: 9 }).toFile(dst!);
console.log(dst, W, H);
