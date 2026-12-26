// What several parts of the server do with paths and file names.

import { resolve, sep } from "node:path";

/** Control characters: no file name shown to the AI has them (a line break in one would pass for two lines). */
export const CONTROL = /[\u0000-\u001f\u007f]/;

/** `path` is `dir` or in it. */
export const inside = (dir: string, path: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** The path an option names: ~ is the home folder, a relative path is in `base`, an absolute one stays as it is. */
export const optionPath = (s: string, base: string, home: string) => (s === "~" ? home : s.startsWith("~/") || s.startsWith("~\\") ? resolve(home, s.slice(2)) : resolve(base, s));
