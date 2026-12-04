// Cuts sticker poses out of a white-background sheet: flood-fills the white from the borders, then un-blends the
// anti-aliased edge pixels against white so the outline stays smooth on any background.
// Usage: bun cutout.ts <sheet.png> <outDir> <cols> <rows> <name1,name2,...>
import sharp from "sharp";

const [sheet, outDir, colsArg, rowsArg, namesArg] = process.argv.slice(2);
const cols = Number(colsArg), rows = Number(rowsArg), names = namesArg!.split(",");
const { data, info } = await sharp(sheet).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const W = info.width, H = info.height;
const px = (x: number, y: number) => (y * W + x) * 4;
const minc = (i: number) => Math.min(data[i]!, data[i + 1]!, data[i + 2]!);

// 1. background = white-ish pixels connected to the border
const bg = new Uint8Array(W * H);
const stack: number[] = [];
const WHITE = 236;
for (let x = 0; x < W; x++) { stack.push(x, 0, x, H - 1); }
for (let y = 0; y < H; y++) { stack.push(0, y, W - 1, y); }
while (stack.length) {
  const y = stack.pop()!, x = stack.pop()!;
  if (x < 0 || y < 0 || x >= W || y >= H) continue;
  const k = y * W + x;
  if (bg[k] || minc(k * 4) < WHITE) continue;
  bg[k] = 1;
  stack.push(x + 1, y, x - 1, y, x, y + 1, x, y - 1);
}

// 2. alpha: background 0; pixels next to the background are a blend of a solid neighbour colour and white
const out = Buffer.alloc(W * H * 4);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const k = y * W + x, i = k * 4;
  if (bg[k]) { out[i + 3] = 0; continue; }
  let nearBg = false;
  for (let dy = -2; dy <= 2 && !nearBg; dy++) for (let dx = -2; dx <= 2; dx++) {
    const xx = x + dx, yy = y + dy;
    if (xx >= 0 && yy >= 0 && xx < W && yy < H && bg[yy * W + xx]) { nearBg = true; break; }
  }
  if (!nearBg || minc(i) < 90) { out[i] = data[i]!; out[i + 1] = data[i + 1]!; out[i + 2] = data[i + 2]!; out[i + 3] = 255; continue; }
  // darkest non-background pixel within 3 px is the colour this edge pixel was blended from
  let best = -1, bestMin = 256;
  for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
    const xx = x + dx, yy = y + dy;
    if (xx < 0 || yy < 0 || xx >= W || yy >= H || bg[yy * W + xx]) continue;
    const m = minc((yy * W + xx) * 4);
    if (m < bestMin) { bestMin = m; best = (yy * W + xx) * 4; }
  }
  const C = best < 0 ? [data[i]!, data[i + 1]!, data[i + 2]!] : [data[best]!, data[best + 1]!, data[best + 2]!];
  let sum = 0, n = 0;
  for (let c = 0; c < 3; c++) {
    const span = 255 - C[c]!;
    if (span < 25) continue;
    sum += Math.min(1, Math.max(0, (255 - data[i + c]!) / span)); n++;
  }
  const a = n === 0 ? 1 : sum / n;
  out[i] = C[0]!; out[i + 1] = C[1]!; out[i + 2] = C[2]!; out[i + 3] = Math.round(a * 255);
}

// 3. one file per grid cell, trimmed to its content
const cw = Math.floor(W / cols), ch = Math.floor(H / rows);
let n = 0;
for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
  const name = names[n++];
  if (!name) continue;
  const cell = await sharp(out, { raw: { width: W, height: H, channels: 4 } })
    .extract({ left: c * cw, top: r * ch, width: cw, height: ch }).png().toBuffer();
  const trimmed = await sharp(cell).trim({ threshold: 1 }).toBuffer({ resolveWithObject: true });
  const pad = 8;
  await sharp(trimmed.data).extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 }).toFile(`${outDir}/${name}.png`);
  console.log(name, trimmed.info.width, trimmed.info.height);
}
