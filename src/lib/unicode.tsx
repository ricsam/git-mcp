/**
 * Trojan-source defence for repository-controlled text (file names, commit messages, branch names, titles…).
 * Exports: CONTROL_RE, BIDI_RE, hasBidi(s), hasControls(s), splitControls(s), SafeText({ text }), ControlMarker,
 * BidiWarning. SafeText renders bidi and invisible control characters as visible "U+202E" markers instead of letting
 * them reorder or hide text. Use it only for display: copy, raw and download keep the real bytes.
 */
import type { ReactNode } from "react";

/** Bidi embedding/override/isolate controls and marks. */
export const BIDI_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
/**
 * Bidi controls plus invisible characters that have no business in names and messages. The zero-width (non-)joiners
 * U+200C and U+200D are left alone: emoji sequences and scripts such as Persian need them, and marking them would
 * garble ordinary text.
 */
export const CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u200B\u2060\uFEFF]/g;

const NAMES: Record<string, string> = {
  "\u202A": "LEFT-TO-RIGHT EMBEDDING", "\u202B": "RIGHT-TO-LEFT EMBEDDING", "\u202C": "POP DIRECTIONAL FORMATTING",
  "\u202D": "LEFT-TO-RIGHT OVERRIDE", "\u202E": "RIGHT-TO-LEFT OVERRIDE", "\u2066": "LEFT-TO-RIGHT ISOLATE",
  "\u2067": "RIGHT-TO-LEFT ISOLATE", "\u2068": "FIRST STRONG ISOLATE", "\u2069": "POP DIRECTIONAL ISOLATE",
  "\u200E": "LEFT-TO-RIGHT MARK", "\u200F": "RIGHT-TO-LEFT MARK", "\u061C": "ARABIC LETTER MARK",
  "\u200B": "ZERO WIDTH SPACE",
  "\u2060": "WORD JOINER", "\uFEFF": "ZERO WIDTH NO-BREAK SPACE",
};

export const hasBidi = (s: string | null | undefined) => !!s && BIDI_RE.test(s);
export const hasControls = (s: string | null | undefined) => !!s && new RegExp(CONTROL_RE.source).test(s);

export const codePoint = (ch: string) => `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

/** Split into plain text runs and single control characters. */
export function splitControls(s: string): { text: string; control: boolean }[] {
  const out: { text: string; control: boolean }[] = [];
  let last = 0;
  for (const m of s.matchAll(CONTROL_RE)) {
    if (m.index! > last) out.push({ text: s.slice(last, m.index), control: false });
    out.push({ text: m[0], control: true });
    last = m.index! + m[0].length;
  }
  if (last < s.length) out.push({ text: s.slice(last), control: false });
  return out;
}

export function ControlMarker({ ch }: { ch: string }) {
  const cp = codePoint(ch);
  return (
    <span
      className="mx-px inline-block rounded border border-warn/60 bg-warn-surface px-0.5 align-baseline font-mono text-[0.7em] leading-tight text-warn not-italic"
      title={`Hidden control character ${cp} ${NAMES[ch] ?? ""}: it can make text display differently from what it is`}
      data-control={cp}
    >
      {cp}
    </span>
  );
}

/** Text with control characters shown as markers; plain string when there are none. */
export function SafeText({ text }: { text: string | null | undefined }): ReactNode {
  if (!text) return text ?? null;
  if (!hasControls(text)) return text;
  return (
    <bdi dir="ltr">
      {splitControls(text).map((p, i) => (p.control ? <ControlMarker key={i} ch={p.text} /> : <span key={i}>{p.text}</span>))}
    </bdi>
  );
}

/** Banner for file/diff content that contains bidirectional control characters. */
export function BidiWarning({ className }: { className?: string }) {
  return (
    <p role="alert" className={`border-b border-line bg-warn-surface px-4 py-2 text-xs text-warn ${className ?? ""}`}>
      This content contains bidirectional Unicode control characters that may be interpreted or compiled differently than
      what appears. They are marked below.
    </p>
  );
}
