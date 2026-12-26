// The server's log, on stdout: each request as it comes, each step of the work it asks for, and the reply as it
// goes out. A line has the time to the millisecond, a level, and the
// number of its request (#12), which all lines of that request share. WARN and ERROR say that something went wrong,
// at the moment it does.

/** Plain functions, not methods: they are passed around on their own (`quick ? log.warn : log.info`). */
export interface Logger {
  info: (line: string) => void;
  warn: (line: string) => void;
  error: (line: string) => void;
}

export const silent: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** "14:03:07.215", in local time. */
export function stamp(d = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** Writes each line at once, after its time and level. */
export function consoleLogger(write: (text: string) => void = (t) => void process.stdout.write(t)): Logger {
  const at = (level: string) => (line: string) => write(`${stamp()} ${level} ${line}\n`);
  return { info: at("INFO "), warn: at("WARN "), error: at("ERROR") };
}

/** The lines of one request: each begins with its number. */
export function tagged(log: Logger, tag: string): Logger {
  return { info: (l) => log.info(`${tag} ${l}`), warn: (l) => log.warn(`${tag} ${l}`), error: (l) => log.error(`${tag} ${l}`) };
}

/** A value as JSON on one line: a string over 200 characters as its start and its length (a path stays whole), the
 * whole at most 400 characters. */
export function short(v: unknown): string {
  const s = JSON.stringify(v, (_k, x: unknown) => (typeof x === "string" && x.length > 200 ? `${x.slice(0, 120)}…(${x.length} chars)` : x)) ?? String(v);
  return s.length > 400 ? `${s.slice(0, 397)}...` : s;
}

/**
 * Control and direction characters: a terminal acts on them (a line passes for two, the cursor moves), or shows
 * what follows them in another order. Only for replace(), which starts over at each call; test() and exec() of a
 * /g expression go on from where the last one stopped.
 */
export const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;

/**
 * Text on one line with no control or direction characters (a terminal shows it as it is), at most `max` long.
 * Only as much of the start as it takes is looked at: a file of megabytes is not copied to show 200 characters.
 */
export function oneLine(s: string, max = 300): string {
  for (let take = max * 4; ; take *= 4) {
    const t = s.slice(0, take).replace(UNSAFE, " ").replace(/\s+/g, " ").trim();
    if (t.length > max) return `${t.slice(0, max - 3)}...`;
    if (take >= s.length) return t;
  }
}

/** A character a terminal would act on, written out (as JSON writes it). */
const written = (c: string) => (c === "\t" ? "\\t" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/**
 * A value as JSON on one line, for a call that failed: each string at most `max` characters (its start and its
 * end, with how much is cut between), control and direction characters written out.
 */
export function long(v: unknown, max = 2000): string {
  const s =
    JSON.stringify(v, (_k, x: unknown) => (typeof x === "string" && x.length > max ? `${x.slice(0, max / 2)}…(${x.length - max} chars cut)…${x.slice(-max / 2)}` : x)) ?? String(v);
  return s.replace(UNSAFE, written);
}

/** A text of several lines as log lines, at most `max` characters of it: control and direction characters written out. */
export function textLines(s: string, max = 4000): string[] {
  const t = s.length > max ? `${s.slice(0, max)}…(${s.length - max} more characters)` : s;
  return t.split(/\r?\n/).map((l) => l.replace(UNSAFE, written));
}

/** What came from outside (a path, a name) as a log line shows it: control and direction characters as spaces, nothing else changed. */
export const printable = (p: string): string => p.replace(UNSAFE, " ");

export const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** The same with where it happened, for a failure of the server's own. */
export const stackOf = (e: unknown): string => (e instanceof Error ? (e.stack ?? e.message) : String(e));
