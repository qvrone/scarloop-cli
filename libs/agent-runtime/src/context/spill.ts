export const DEFAULT_SPILL_CHARS = 4_000;
export const SPILL_PREVIEW_CHARS = 500;

/**
 * A cut never falls inside a citation marker. A marker is `[R:<10 hex>:L<n>[-L<m>]]` (retrieved-citations.ts) or
 * `[K:<12 hex>:L<n>[-L<m>]]` (knowledge-citations.ts); half a marker that the model copies into an answer names
 * nothing, so the cut retreats to the marker's opening bracket. Deterministic: the same text and limit always cut at
 * the same place.
 */
const OPEN_MARKER = /\[(?:[RK](?::[0-9a-f]{0,12}(?::(?:L\d{0,7}(?:-(?:L\d{0,7})?)?)?)?)?)?$/;

/** The largest end <= `end` that does not split a citation marker. */
export function markerSafeEnd(text: string, end: number): number {
  if (end >= text.length) return text.length;
  if (end <= 0) return 0;
  const from = Math.max(0, end - 40);
  const open = OPEN_MARKER.exec(text.slice(from, end));
  return open ? from + open.index : end;
}

export interface SpillStore {
  put(id: string, body: string): void;
}

export function spillIfLarge(
  payload: unknown,
  options: { maxChars?: number; id: string; store?: SpillStore },
): string {
  const maxChars = options.maxChars ?? DEFAULT_SPILL_CHARS;
  const raw = JSON.stringify(payload);
  if (raw.length <= maxChars) return raw;

  options.store?.put(options.id, raw);
  // Show as much of the result as the budget allows, not a fixed 500 chars: a
  // 6k web search cut to 500 chars carried no results, so the model searched
  // again and again (2026-10-12 live run, 14 identical Tavily calls). The
  // envelope escapes the preview, so shrink until the whole message fits.
  const envelope = (preview: string) =>
    JSON.stringify({
      ok: true,
      truncated: true,
      note: 'Only the first part of this result is shown. Use it; do not repeat the same call to see more. The rest is kept under spillId: read it with read_spill.',
      spillId: options.id,
      chars: raw.length,
      preview,
    });
  let length = markerSafeEnd(raw, Math.max(SPILL_PREVIEW_CHARS, maxChars - 300));
  let text = envelope(raw.slice(0, length));
  while (text.length > maxChars && length > SPILL_PREVIEW_CHARS) {
    length = markerSafeEnd(raw, Math.max(SPILL_PREVIEW_CHARS, length - (text.length - maxChars) - 16));
    text = envelope(raw.slice(0, length));
  }
  return text;
}
