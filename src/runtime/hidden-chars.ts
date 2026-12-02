/**
 * Characters that change how text is drawn without being drawn themselves: the bidirectional
 * overrides, embeddings and isolates (U+202A-U+202E, U+2066-U+2069, U+061C), the zero-width and
 * direction marks (U+200B-U+200F), the word joiner (U+2060) and the byte order mark (U+FEFF).
 * In a name or a command shown to a person who is deciding, they let `invoice‮fdp.exe` read as
 * `invoiceexe.pdf`, or two different names look the same.
 */
const HIDDEN = /[\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/gu;

/** `text` with each such character shown as `⟨U+202E⟩` (not dropped, so a name with one never looks like one without). */
export function showHidden(text: string): string {
  return text.replace(HIDDEN, (c) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);
}
