# The mascot: sources

Not shipped. What the images in `../../img/` were made from, so a new pose can be added in the same style.

- `mascot-sheet.png` - the six poses (hello, listening, writing, sleeping, unplugged, ready), generated with an
  image tool from the prompt in the session notes; `mascot-icon.png` - the face-only toolbar icon, generated with the
  sheet attached as reference. `bible.txt` - the palette and style rules used for every image.
- For a new pose: generate it with `mascot-sheet.png` attached as the reference, on a plain white background.
- `cutout.ts <sheet.png> <outDir> <cols> <rows> <names>` - removes the white background (flood fill from the edges,
  edge pixels un-blended against white) and splits a grid sheet into one trimmed PNG per cell.
- `sticker.ts <in.png> <out.png> [radius]` - adds the cream sticker border that keeps the navy outline readable on
  dark backgrounds.
- `icons.ts <in.png> <outDir>` - square icon sizes for the manifest.

The scripts need `sharp` (`bun add sharp` in a scratch directory; it is not a dependency of this repo). The shipped
poses are 320 px wide WebP (`cwebp`-equivalent via sharp, quality 90), the icons PNG.
