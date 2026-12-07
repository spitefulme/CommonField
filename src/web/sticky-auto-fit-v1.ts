export type StickyFit = { size: number; lineHeight: number; padding: number; overflow: boolean };
type Measure = (size: number, lineHeight: number, innerWidth: number) => { width: number; height: number } | undefined;

export function fitStickyText(width: number, height: number, measure: Measure, border = 0): StickyFit {
  const padding = Math.min(width, height) >= 160 ? 16 : 12;
  const innerWidth = Math.max(0, width - 2 * (padding + border));
  const innerHeight = Math.max(0, height - 2 * (padding + border));
  const quarter = (n: number) => Math.round(n * 4) / 4;
  const lineHeight = (size: number) => quarter(size * 1.3);
  for (let size = 48; size >= 12; size--) {
    const h = lineHeight(size);
    const bounds = measure(size, h, innerWidth);
    if (!bounds) break;
    if (quarter(bounds.width) <= innerWidth && quarter(bounds.height) <= innerHeight)
      return { size, lineHeight: h, padding, overflow: false };
  }
  return { size: 12, lineHeight: lineHeight(12), padding, overflow: true };
}
