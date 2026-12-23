// What an observed command printed, kept for the person (2026-11-19): a real `/steps` run saw `npm test` exit 1 and the record
// held only the exit code, so the cause was invisible. The LAST lines of stdout+stderr, bounded and redacted, go on the command's
// world event. The text is the read-back-proved output (the host only passes it when its digest is exactly the proof of the exit
// code), never the AI's account of it. Redaction is the GD-2 detector (secrets and personal identifiers), the one the rest of the
// harness uses; a failure of the detector withholds the output, it never passes it through.
import { detect, maskText } from '../guard/detect.js';

export const TAIL_LINES = 40;
export const TAIL_LINE_CHARS = 300;
export const TAIL_CHARS = 4000;
const SCAN_CHARS = 64_000;
// ANSI escapes (colour, cursor) and other control characters except the newline.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function commandTail(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';
  try {
    const clean = raw.slice(-SCAN_CHARS).replace(/\r\n?/g, '\n').replace(ANSI, '').replace(CONTROL, ' ');
    const lines = clean.split('\n');
    while (lines.length && lines[lines.length - 1]!.trim() === '') lines.pop();
    // Mask first, cut after: a secret cut by the line or size cap must not survive as a fragment.
    const masked = maskText(lines.slice(-TAIL_LINES).join('\n'), detect(lines.slice(-TAIL_LINES).join('\n')), '[withheld]');
    const capped = masked.split('\n').map((l) => (l.length > TAIL_LINE_CHARS ? l.slice(0, TAIL_LINE_CHARS) + '…' : l)).join('\n');
    return capped.length > TAIL_CHARS ? '…' + capped.slice(-TAIL_CHARS) : capped;
  } catch {
    return '[output withheld]';
  }
}
