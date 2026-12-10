// The AI's skills, for the server's MCP instructions: the name and the description of each, from the frontmatter
// of its SKILL.md as it is now, in the skills folder of the AI's own folder and in the project's (the folder of the
// same name in the working folder). The AI reads a whole SKILL.md with the tools when that skill fits what it is
// asked, as the agents on the command line do: the instructions carry only what tells it which one fits.
//
// A project's skills come from someone else as often as not: a skill there is taken only where its SKILL.md is in
// the working folder (links followed), so that a link in it cannot make the server read a file from elsewhere.

import { open, readdir, realpath } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";

export const SKILL_FILE = "SKILL.md";
/** Only the start of a SKILL.md is read: the frontmatter is at the top. */
const HEAD_BYTES = 16 * 1024;
/** A name or a description longer than this is cut (the Agent Skills format allows 64 and 1,024). */
const NAME_CHARS = 64;
const DESCRIPTION_CHARS = 1024;
/** The skills of one folder read at most. */
const MAX_SKILLS = 200;
/** The index as a whole: past this, the skills that are left are named without their descriptions. */
export const SKILLS_CHARS = 12_000;

export interface Skill {
  name: string;
  description: string;
  /** Its SKILL.md. */
  file: string;
  /** The project's (in the working folder), not the AI's own. */
  project: boolean;
}

/** `path` is `dir` or in it. */
const inside = (dir: string, path: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

const CONTROL = /[\u0000-\u001f\u007f]/;

/** One line of text: white space as one space, no control characters, at most `max` characters. */
function oneLine(text: string, max: number): string {
  const s = text.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** A double-quoted YAML scalar, its escapes read, up to the quote that ends it. */
function doubleQuoted(text: string): string {
  let out = "";
  for (let i = 1; i < text.length; i++) {
    const c = text[i];
    if (c === '"') break;
    if (c !== "\\" || i + 1 >= text.length) {
      out += c;
      continue;
    }
    const e = text[++i];
    const digits = e === "x" ? 2 : e === "u" ? 4 : 0;
    const hex = text.slice(i + 1, i + 1 + digits);
    if (digits && hex.length === digits && /^[0-9a-fA-F]+$/.test(hex)) {
      out += String.fromCharCode(parseInt(hex, 16));
      i += digits;
      continue;
    }
    out += ({ n: "\n", t: "\t", r: "\r", "0": "" } as Record<string, string>)[e] ?? e;
  }
  return out;
}

/** A YAML scalar as one line: quoted, plain (a comment after it left out) or a block (| or >). */
function scalar(first: string, more: string[]): string {
  const v = first.trim();
  if (/^[|>][-+0-9]*(\s+#.*)?$/.test(v)) return more.join(" ");
  const all = [v, ...more].join(" ").trim();
  if (all.startsWith('"')) return doubleQuoted(all);
  if (all.startsWith("'")) {
    const close = all.lastIndexOf("'");
    return (close > 0 ? all.slice(1, close) : all.slice(1)).replace(/''/g, "'");
  }
  return all.replace(/\s+#.*$/, "");
}

/** The name and the description in the YAML frontmatter at the top of a SKILL.md (between two --- lines). */
export function frontmatter(text: string): { name?: string; description?: string } {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return {};
  const end = lines.findIndex((l, i) => i > 0 && (l.trim() === "---" || l.trim() === "..."));
  if (end < 0) return {};
  const out: { name?: string; description?: string } = {};
  for (let i = 1; i < end; i++) {
    const m = /^(name|description)\s*:(.*)$/.exec(lines[i]);
    if (!m) continue;
    // the lines after it that are indented (or empty) belong to the value
    const more: string[] = [];
    while (i + 1 < end && (/^\s/.test(lines[i + 1]) || !lines[i + 1].trim())) more.push(lines[++i].trim());
    out[m[1] as "name" | "description"] = scalar(m[2], more.filter(Boolean));
  }
  return out;
}

/** The start of a file, or undefined when it cannot be read. */
async function head(path: string): Promise<string | undefined> {
  const file = await open(path, "r").catch(() => null);
  if (!file) return undefined;
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await file.read(buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

/** The skills of one folder (a folder each, with a SKILL.md), by name; `within`: their SKILL.md must be in it. */
async function skillsOf(folder: string, project: boolean, within?: string): Promise<Skill[]> {
  const names = await readdir(folder).catch(() => [] as string[]);
  const out: Skill[] = [];
  for (const name of names.filter((n) => !n.startsWith(".") && !CONTROL.test(n)).sort()) {
    if (out.length >= MAX_SKILLS) break;
    const file = join(folder, name, SKILL_FILE);
    const real = await realpath(file).catch(() => null);
    if (real === null || (within !== undefined && !inside(within, real))) continue;
    const text = await head(real);
    if (text === undefined) continue;
    const fm = frontmatter(text);
    out.push({ name: oneLine(fm.name ?? "", NAME_CHARS) || name, description: oneLine(fm.description ?? "", DESCRIPTION_CHARS), file, project });
  }
  return out;
}

/** The skills folder of the AI's own folder `own`, and the project's: in the folder of the same name in `work`. */
export function skillFolders(own: string, work: string): { mine: string; project: string } {
  return { mine: join(own, "skills"), project: join(work, basename(own), "skills") };
}

/**
 * The skills there are now: the project's first, then the AI's own, each by name. One of the AI's own that has the
 * name of one of the project's is left out (the project's come first). Started where the project's skills folder
 * is the AI's own (the home folder): those once, as the AI's own.
 */
export async function skillsThere(own: string, work: string): Promise<Skill[]> {
  const { mine, project } = skillFolders(own, work);
  const same = (await realpath(mine).catch(() => mine)) === (await realpath(project).catch(() => project));
  const realWork = await realpath(work).catch(() => work);
  const [ours, theirs] = await Promise.all([skillsOf(mine, false), same ? [] : skillsOf(project, true, realWork)]);
  const taken = new Set(theirs.map((s) => s.name));
  return [...theirs, ...ours.filter((s) => !taken.has(s.name))];
}

/**
 * The skills as the AI is told them: a line each, with its name, its description and where its SKILL.md is.
 * `short` writes a path in the AI's own folder (with ~ for the home folder); the project's are relative to `work`.
 */
export function skillsIndex(skills: Skill[], work: string, short: (path: string) => string, max = SKILLS_CHARS): string {
  if (!skills.length) return "";
  const where = (s: Skill) => (s.project ? relative(work, s.file).replace(/\\/g, "/") : short(s.file));
  const lines = [
    "Your skills: when one fits what you are asked, read its SKILL.md with read_file before you start, and follow it " +
      "(it may name more files of its folder to read). Those in the working folder are this project's, and come first " +
      "where they differ from yours:",
  ];
  let size = lines[0].length;
  let bare = 0;
  for (const s of skills) {
    const full = `- ${s.name}${s.description ? `: ${s.description}` : ""} (${where(s)})`;
    const line = bare || size + full.length + 1 > max ? `- ${s.name} (${where(s)})` : full;
    if (line !== full) bare++;
    lines.push(line);
    size += line.length + 1;
  }
  if (bare) lines.push(`(The last ${bare} without their descriptions: too many to show here. Their SKILL.md says what each is for.)`);
  return lines.join("\n");
}
