import * as hb from "harfbuzzjs";
import { Rules } from "@cto.af/linebreak";
import { graphemeSegments } from "unicode-segmenter/grapheme";
import { validateStickyText } from "./sticky-text.js";
import { stickyRatio, type StickyGeometry } from "./sticky-geometry.js";

// Bump this binding for any change to shaping rules, pinned fonts or Unicode tables.
export const textLayoutVersion = "TextLayoutV1" as const;

export const interRegularSubsets = [
  "cyrillic-ext", "cyrillic", "greek-ext", "greek", "vietnamese", "latin-ext", "latin",
] as const;
const fontSize = 16;
const lineHeight = 24;
const subpixels = 64;
const fallback = fontSize * subpixels;
const rules = new Rules();
type Line = { text: string; start: number; end: number; widthQ: number; fallbackCount: number;
  fallbackRanges: { start: number; end: number }[] };
export type TextLayoutV1 = {
  version: typeof textLayoutVersion; width: number; height: number; fontSize: 16; lineHeight: 24; lines: Line[];
};

function fontFor(fonts: readonly hb.Font[], grapheme: string) {
  return fonts.find((font) =>
    [...grapheme].every((character) => font.nominalGlyph(character.codePointAt(0)!) !== undefined),
  );
}

function shapeAdvance(font: hb.Font, text: string) {
  const buffer = new hb.Buffer();
  buffer.addText(text);
  buffer.guessSegmentProperties();
  hb.shape(font, buffer);
  return Math.abs(buffer.getGlyphPositions().reduce((sum, glyph) => sum + glyph.xAdvance, 0));
}

type Cluster = { start: number; end: number; font: hb.Font | undefined };

function measureClusters(paragraph: string, offset: number, clusters: readonly Cluster[], first: number, after: number): Line {
    let advance = 0;
    const fallbackRanges: Line["fallbackRanges"] = [];
    for (let i = first; i < after;) {
      const start = clusters[i]!;
      if (!start.font) {
        advance += fallback;
        fallbackRanges.push({ start: offset + start.start, end: offset + start.end });
        i++;
        continue;
      }
      let end = i + 1;
      while (end < after && clusters[end]!.font === start.font) end++;
      advance += shapeAdvance(start.font, paragraph.slice(start.start, clusters[end - 1]!.end));
      i = end;
    }
    const start = clusters[first]!.start, end = clusters[after - 1]!.end;
    return { text: paragraph.slice(start, end), start: offset + start, end: offset + end,
      widthQ: Math.round(advance / (subpixels / 4)), fallbackCount: fallbackRanges.length, fallbackRanges };
  }

type MeasuredBreak = { after: number; line: Line };
function fittingBreak(breaks: readonly number[], first: number, widthQ: number, measure: (first: number, after: number) => Line): MeasuredBreak | undefined {
  for (const after of breaks) {
    const line = measure(first, after);
    if (line.widthQ <= widthQ) return { after, line };
  }
  return undefined;
}

function fittingGrapheme(firstBreak: number, first: number, widthQ: number, measure: (first: number, after: number) => Line): MeasuredBreak | undefined {
  for (let after = firstBreak - 1; after > first; after--) {
    const line = measure(first, after);
    if (line.widthQ <= widthQ) return { after, line };
  }
  return undefined;
}

function wrapParagraph(paragraph: string, offset: number, widthQ: number, fonts: readonly hb.Font[]): Line[] {
  if (!paragraph) return [{ text: "", start: offset, end: offset, widthQ: 0, fallbackCount: 0, fallbackRanges: [] }];
  const clusters: Cluster[] = [...graphemeSegments(paragraph)].map(({ segment, index }) => ({
    start: index, end: index + segment.length, font: fontFor(fonts, segment),
  }));
  const opportunities = new Map([...rules.breaks(paragraph)].map(({ position, required }) => [position, required]));
  const lines: Line[] = [];
  const measure = (first: number, after: number) => measureClusters(paragraph, offset, clusters, first, after);

  for (let first = 0; first < clusters.length;) {
    const breaks: number[] = [];
    for (let end = first; end < clusters.length; end++) {
      const required = opportunities.get(clusters[end]!.end);
      if (required !== undefined || end === clusters.length - 1) breaks.push(end + 1);
      if (required) break;
    }
    breaks.reverse();
    let selected = fittingBreak(breaks, first, widthQ, measure);
    if (!selected) {
      // Prefer the furthest fitting whole grapheme, retaining minimum progress.
      selected = fittingGrapheme(breaks.at(-1)!, first, widthQ, measure);
    }
    selected ??= { after: first + 1, line: measure(first, first + 1) };
    lines.push(selected.line);
    first = selected.after;
  }
  return lines;
}

// Accept the identically decoded, pinned SFNT bytes in CSS subset order.
// Later matching subsets have priority, with no platform font fallback.
export function createTextLayoutV1(buffers: readonly ArrayBuffer[]) {
  if (buffers.length !== interRegularSubsets.length)
    throw new Error("text_layout_font_bundle_invalid");
  const fonts = buffers.map((bytes) => {
    const face = new hb.Face(new hb.Blob(bytes), 0);
    if (face.upem <= 0) throw new Error("text_layout_font_invalid");
    const font = new hb.Font(face);
    font.setScale(fontSize * subpixels, fontSize * subpixels);
    return font;
  }).reverse();
  return (text: string, width: number): TextLayoutV1 | null => {
    const valid = validateStickyText(text);
    if (!valid.ok || valid.value !== text || !Number.isInteger(width * 4) || width < 40 || width > 1600)
      return null;
    let offset = 0;
    const lines = text.split("\n").flatMap((paragraph) => {
      const wrapped = wrapParagraph(paragraph, offset, width * 4, fonts);
      offset += paragraph.length + 1;
      return wrapped;
    });
    return { version: textLayoutVersion, width, height: lines.length * lineHeight, fontSize, lineHeight, lines };
  };
}

export function fitsTextLayoutV1(origin: { x: number; y: number }, layout: TextLayoutV1) {
  return Number.isInteger(origin.x * 4) && Number.isInteger(origin.y * 4) &&
    origin.x >= -1_000_000 && origin.y >= -1_000_000 &&
    origin.x + layout.width <= 1_000_000 && origin.y + layout.height <= 1_000_000;
}

type MixedObject = StickyGeometry & { id: string; admission?: "current" | "legacy-projected" } &
  ({ kind: "sticky" } | { kind: "text"; text: string });

// Project one proposed scale, never clamp a member independently. An invalid
// round or changed text height returns no partial geometry to either runtime.
export function projectMixedResizeV1(
  objects: readonly MixedObject[], anchor: { x: number; y: number }, scale: number,
  layout: ReturnType<typeof createTextLayoutV1>,
) {
  const quarter = (value: number) => Number.isSafeInteger(value * 4);
  const rounded = (value: number) => Math.round(value * 4) / 4;
  if (!Number.isFinite(scale) || scale <= 0 || !quarter(anchor.x) || !quarter(anchor.y)
      || !objects.length) return null;
  const seen = new Set<string>();
  const projected: Array<MixedObject & { layout?: TextLayoutV1 }> = [];
  for (const object of objects) {
    if (seen.has(object.id) || object.admission === "legacy-projected" ||
        ![object.x, object.y, object.width, object.height].every(quarter) ||
        object.width <= 0 || object.height <= 0) return null;
    seen.add(object.id);
    const x = rounded(anchor.x + (object.x - anchor.x) * scale);
    const y = rounded(anchor.y + (object.y - anchor.y) * scale);
    if (object.kind === "text") {
      const bounds = layout(object.text, rounded(object.width * scale));
      if (!bounds || !fitsTextLayoutV1({ x, y }, bounds)) return null;
      projected.push({ ...object, x, y, width: bounds.width, height: bounds.height, layout: bounds });
    } else {
      const { stepWidth, stepHeight, units } = stickyRatio(object);
      const scaledUnits = Math.round(units * scale);
      const width = scaledUnits * stepWidth, height = scaledUnits * stepHeight;
      if (width < 80 || width > 1600 || height < 80 || height > 1600 ||
          x < -1_000_000 || y < -1_000_000 ||
          x + width > 1_000_000 || y + height > 1_000_000) return null;
      projected.push({ ...object, x, y, width, height });
    }
  }
  return projected;
}

// Decoded Inter 5.3.0 SHA-256 pins in interRegularSubsets order.
const interDecodedPins = [
  "fb13a67e56ca9824f41a3b0bbd4d25f679af405b40a098fbfdd2bdfd972ff2e3",
  "05daede76071f389c43dc22475d90442175d8bebce79c46f4f7e00f9310323e1",
  "9bec4c4452ae533345111137d4f27751fc652415795781b55ab85bec4eb7cc0d",
  "2e9177f6224ef881374ebc2fbf86101f475373b807bd190291a76c650c07e44f",
  "b564fd96eb801c5c9c3bbffcb584c48c6f84de33deadb2fc7f7c9ec1a6a41a5b",
  "8b29e950f60ba1b68c8360a8e5e39db6e4ae9189c3459f3a158e9c8f91afe6d0",
  "7c7c718a62e315a83fb5b5b0b086028bae10fc153701cf0f0b168e5f5a0c28f9",
] as const;

export async function createVerifiedTextLayoutV1(buffers: readonly ArrayBuffer[]) {
  if (buffers.length !== interDecodedPins.length) throw new Error("text_layout_bundle_mismatch");
  const hashes = await Promise.all(buffers.map(async (buffer) => {
    const digest = await crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }));
  if (hashes.some((hash, index) => hash !== interDecodedPins[index]))
    throw new Error("text_layout_bundle_mismatch");
  return createTextLayoutV1(buffers);
}
