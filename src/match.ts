// Where a text is in a file, for edit_file: as written, taken loosely, and where it comes nearest when it is not there.

/** The lines of a text, without their ends (LF or CRLF): the newline that ends the last line does not start another one. */
export function linesOf(content: string): string[] {
  const lines = content.split(/\r?\n/);
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

/** Where `find` is in `content`: the start and the end of each place, the places not overlapping. */
export function places(content: string, find: string): [number, number][] {
  const out: [number, number][] = [];
  for (let i = content.indexOf(find); i >= 0; i = content.indexOf(find, i + find.length)) out.push([i, i + find.length]);
  return out;
}

/** Spaces that look the same as one, or nothing: the AI writes a space for each, as it does for a run of them. */
const SPACE = /[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/;
/** Curly quotes: the AI writes them straight now and then, and the other way. */
const QUOTES: Record<string, string> = { "\u2018": "'", "\u2019": "'", "\u201a": "'", "\u201b": "'", "\u201c": '"', "\u201d": '"', "\u201e": '"', "\u201f": '"' };
/** What follows a character and belongs to it: combining marks, and the vowels and finals of Hangul written as jamo. */
const BELONGS = /[\p{M}\u1160-\u11ff]/u;

/**
 * A text as edit_file compares it when old_string is not in the file as written: each character with what belongs
 * to it in one Unicode form (NFC: Hangul as syllables), curly quotes straight, a run of spaces and tabs inside a line
 * as one space, none at the end of a line, no CR before a line break. The indentation at the start of a line stays as
 * it is (in code it means something). The character `i` comes from `s` from `map[i]` to `ends[i]`.
 */
function loose(s: string): { text: string; map: number[]; ends: number[] } {
  let text = "";
  const map: number[] = [];
  const ends: number[] = [];
  const lineEnd = (j: number) => j >= s.length || s[j] === "\n" || (s[j] === "\r" && s[j + 1] === "\n");
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\r" && s[i + 1] === "\n") {
      i++;
      continue;
    }
    if (SPACE.test(s[i])) {
      let j = i;
      while (j < s.length && SPACE.test(s[j])) j++;
      if (lineEnd(j)) {
        // spaces at the end of a line are nothing
      } else if (i === 0 || s[i - 1] === "\n") {
        for (let k = i; k < j; k++) {
          text += s[k];
          map.push(k);
          ends.push(k + 1);
        }
      } else {
        text += " ";
        map.push(i);
        ends.push(j);
      }
      i = j;
      continue;
    }
    let j = i + ((s.codePointAt(i) ?? 0) > 0xffff ? 2 : 1);
    while (j < s.length && BELONGS.test(s[j])) j++;
    const part = (QUOTES[s[i]] ?? s[i]) + s.slice(i + 1, j);
    for (const c of part.normalize("NFC").split("")) {
      text += c;
      map.push(i);
      ends.push(j);
    }
    i = j;
  }
  return { text, map, ends };
}

/** A line that loose() leaves as it is: ASCII, single spaces past the indentation, none at the end. */
const PLAIN = /^(?: *[!-~]+(?: [!-~]+)*)?$/;
/** The text of a line as loose() has it, for where its places are not needed. */
const looseLine = (s: string) => (PLAIN.test(s) ? s : loose(s).text);

/** The places of `old` in `content` with both taken loosely (loose), as places in `content` as it is. */
export function loosePlaces(content: string, old: string): [number, number][] {
  const want = loose(old).text;
  if (!want.trim()) return [];
  const c = loose(content);
  // what was not matched stays: the spaces after the last character matched, the line break
  return places(c.text, want).map(([a, b]) => [c.map[a], c.ends[b - 1]]);
}

/**
 * A text without the backslashes that markdown puts before its signs: a chat page whose input box keeps a document
 * sends it so to the AI (`a\_b` for `a_b`), and the AI copies what it got. The same text when it has none.
 */
export function unescaped(s: string): string {
  return s
    .replace(/^([ \t]*)\\([-+>#])/gm, "$1$2")
    .replace(/^([ \t]*\d+)\\([.)])/gm, "$1$2")
    .replace(/\\([\\`*_~[\]])/g, "$1");
}

/** Characters a reader cannot see, written out: what makes two lines that look the same differ. */
const UNSEEN = /[\t\r\u0000-\u0008\u000b-\u001f\u007f-\u00a0\u1680\u2000-\u200f\u2028-\u202f\u205f-\u2064\u3000\ufeff]/g;
const shown = (s: string) => `"${s.replace(UNSEEN, (c) => (c === "\t" ? "\\t" : c === "\r" ? "\\r" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`))}"`;

/** Around position `at` of a line: at most 120 characters on each side. */
const around = (s: string, at: number) => `${at > 120 ? "\u2026" : ""}${s.slice(Math.max(0, at - 120), at + 120)}${at + 120 < s.length ? "\u2026" : ""}`;

/** Differences told on each side of the line that the two were matched by. */
const TOLD = 3;
/** How many lines one of the two may have more in one place, to be told as that. */
const MORE_LINES = 20;

/** Lines `a` to `a + old` of old_string stand where the file has lines `b` to `b + file`; 0 of them: only the other has lines there. */
interface Difference {
  a: number;
  b: number;
  old: number;
  file: number;
}

/**
 * The line of old_string and the line of the file to compare them from: the longest one of old_string that is in
 * one line of the file only.
 */
function anchor(old: string[], file: string[]): [number, number] | undefined {
  const keys = old
    .map((l, a) => ({ a, key: l.trim() }))
    .filter(({ key }) => key.length >= 3)
    .sort((x, y) => y.key.length - x.key.length)
    .slice(0, 20);
  for (const { a, key } of keys) {
    const b = file.findIndex((l) => l.includes(key));
    if (b >= 0 && !file.some((l, i) => i > b && l.includes(key))) return [a, b];
  }
  return undefined;
}

/**
 * How old_string differs from the file, from line `a` of the one and `b` of the other on, down (1) or up (-1): the
 * first few differences in the order met, and the last line of the file reached, unless there are more. `open`: the
 * last line of old_string may end inside a line of the file.
 */
function compare(old: string[], file: string[], open: boolean, a: number, b: number, dir: 1 | -1): { found: Difference[]; end?: number } {
  const same = (i: number, j: number): boolean => {
    const [o, f] = [old[i], file[j]];
    if (o === undefined || f === undefined) return false;
    const last = open && i === old.length - 1;
    // the first line of old_string may start inside a line of the file
    if (i === 0) return last ? f.includes(o) : f.endsWith(o);
    return last ? f.startsWith(o) : f === o;
  };
  /** The two go on together from there: an empty line alone does not say so. */
  const together = (i: number, j: number) => same(i, j) && (old[i].trim() !== "" || old[i + dir] === undefined || same(i + dir, j + dir));
  /** How many lines of each differ here: lines that only one of them has, or else one line that is not the same. */
  const differ = (): Pick<Difference, "old" | "file"> => {
    if (file[b] === undefined) return { old: dir > 0 ? old.length - a : a + 1, file: 0 };
    if (!together(a + dir, b + dir))
      for (let n = 1; n <= MORE_LINES; n++) {
        if (together(a, b + dir * n)) return { old: 0, file: n };
        if (together(a + dir * n, b)) return { old: n, file: 0 };
      }
    return { old: 1, file: 1 };
  };

  const found: Difference[] = [];
  while (old[a] !== undefined) {
    if (same(a, b)) {
      a += dir;
      b += dir;
      continue;
    }
    if (found.length === TOLD) return { found };
    const d = differ();
    found.push(dir > 0 ? { a, b, ...d } : { a: a - d.old + 1, b: b - d.file + 1, ...d });
    a += dir * d.old;
    b += dir * d.file;
  }
  return { found, end: b - dir };
}

/** A difference in words, with the first line of it as the file has it and as old_string has it, around where the two part. */
function told({ a, b, old: olds, file: files }: Difference, old: string[], file: string[]): string {
  const fileHas = (at: number) => `The file has:     ${shown(around(file[b], at))}${files > 1 ? " ..." : ""}`;
  const oldHas = (at: number) => `old_string has:   ${shown(around(old[a], at))}${olds > 1 ? " ..." : ""}`;
  if (!olds) return `${files > 1 ? `Lines ${b + 1}-${b + files} of the file are` : `Line ${b + 1} of the file is`} not in old_string.\n${fileHas(0)}`;
  if (!files)
    return `old_string has ${olds > 1 ? `${olds} lines` : "a line"} that the file does not have, ${b < file.length ? `before line ${b + 1} of the file` : "after the last line of the file"}.\n${oldHas(0)}`;
  const [o, f] = [loose(old[a]), loose(file[b])];
  // the first line of old_string may start inside the file's line
  const from = a ? 0 : Math.max(0, f.text.indexOf(o.text.slice(0, 8)));
  let d = 0;
  while (d < o.text.length && f.text[from + d] === o.text[d]) d++;
  return `Line ${b + 1} is not the same.\n${fileHas(f.map[from + d] ?? file[b].length)}\n${oldHas(o.map[d] ?? old[a].length)}`;
}

/**
 * Where old_string comes nearest to the file, when it is not there even loosely, and what differs there. The two are
 * compared (loosely, as they are searched) from one line that both have, up and down: a line too many or too few is
 * told as that, and does not make every line past it look different. "" when they have no such line.
 */
export function nearest(content: string, old: string): string {
  const [oldLines, fileLines] = [linesOf(old), linesOf(content)];
  const [o, f] = [oldLines.map(looseLine), fileLines.map(looseLine)];
  const from = anchor(o, f);
  if (!from) return "";
  const [a, b] = from;
  const open = !old.endsWith("\n");
  const up = compare(o, f, open, a - 1, b - 1, -1);
  const down = compare(o, f, open, a, b, 1);
  const found = [...up.found.reverse(), ...down.found];
  if (!found.length) return "";
  const place =
    up.end === undefined || down.end === undefined
      ? `The nearest place is around line ${b + 1}, with more differences than these:`
      : `The nearest place is ${up.end === down.end ? `line ${up.end + 1}` : `lines ${up.end + 1}-${down.end + 1}`}. What differs:`;
  return [place, ...found.map((d) => told(d, oldLines, fileLines))].join("\n");
}
