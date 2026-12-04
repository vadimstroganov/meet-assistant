import sharp from "sharp";
const [src, outDir] = process.argv.slice(2);
// square canvas, art centred, used for the toolbar (16/32/48/128) and inside the UI (64 for the header logo at 2x)
const meta = await sharp(src).metadata();
const side = Math.max(meta.width!, meta.height!);
const square = await sharp(src).extend({ top: Math.floor((side - meta.height!) / 2), bottom: Math.ceil((side - meta.height!) / 2), left: Math.floor((side - meta.width!) / 2), right: Math.ceil((side - meta.width!) / 2), background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
for (const s of [16, 32, 48, 128, 256]) await sharp(square).resize(s, s, { kernel: s <= 32 ? "lanczos3" : "lanczos3" }).png({ compressionLevel: 9 }).toFile(`${outDir}/icon-${s}.png`);
