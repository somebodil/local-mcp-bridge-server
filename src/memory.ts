// The AI's own instruction files on this computer, for the server's MCP instructions: the one in its own folder
// (--home, as ~/.gemini) and the one of the same name in the working folder (--instructions, as GEMINI.md), as
// they are now, with what they import; and the names and descriptions of its skills (skills.ts).
//
// An import is a path after an @, as the Gemini CLI reads them (its memory import processor): the @ at the start
// of the file or after a space, a tab or a line break; the path up to the next of those, starting with a ".", a
// "/" or a letter, and relative to the folder of the file that holds it. An @ in code, as markdown (CommonMark) has
// it, is no import: code blocks (fenced, indented, or never closed) and code spans. Imports go five files deep; a
// file is taken once.
//
// The files go to the AI of a chat page, that is to its maker's servers, so an import reaches only into the folder
// the first file is in, and the project's file itself is taken only where it is in the working folder (links
// followed): GEMINI.md of a project someone else wrote must not pull in a key from the home folder, nor be a link
// to one.

import { statSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { message } from "./log.ts";
import { CONTROL, inside, optionPath } from "./paths.ts";
import { skillFolders, skillsIndex, skillsThere } from "./skills.ts";

/** The AI's own folder (absolute) and the name of its instruction file: --home and --instructions. */
export interface Own {
  dir: string;
  file: string;
}

/**
 * The folder --home names: ~ and a relative path are in the home folder (.gemini is ~/.gemini), an absolute one
 * stays as it is. It must be there.
 */
export function ownFolder(value: string, home = homedir()): string {
  const s = value.trim();
  if (!s) throw new Error("--home must not be empty");
  const dir = optionPath(s, home, home);
  let isDir: boolean;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    throw new Error(`--home ${value}: there is no folder ${dir}`);
  }
  if (!isDir) throw new Error(`--home ${value}: ${dir} is not a folder`);
  return dir;
}

/** The name --instructions gives: of a file, as GEMINI.md, not a path. */
export function instructionName(value: string): string {
  const s = value.trim();
  if (!s || s === "." || s === ".." || /[\\/]/.test(s) || CONTROL.test(s)) {
    throw new Error(`--instructions takes the name of a file, as GEMINI.md, not ${JSON.stringify(value)}`);
  }
  return s;
}

/** Imports inside imports are read this deep; deeper, the @path stays as written. */
const MAX_DEPTH = 5;
/** An instruction file, with what it imports, longer than this is only named: the AI reads it with the tools. */
export const FILE_CHARS = 20_000;
/** A file larger than this is not an instruction file (nor an import of one). */
const READ_LIMIT = 1024 * 1024;

const isSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r";
const isLetter = (c: string) => /^[A-Za-z]$/.test(c);

/** Where code is in a text, as a markdown parser finds it (its backslash escapes, fences and code spans included). */
function codeRegions(content: string): [number, number][] {
  const out: [number, number][] = [];
  const walk = (n: Nodes): void => {
    const at = n.position;
    if ((n.type === "code" || n.type === "inlineCode") && at?.start.offset !== undefined && at.end.offset !== undefined) out.push([at.start.offset, at.end.offset]);
    if ("children" in n) for (const c of n.children) walk(c);
  };
  walk(fromMarkdown(content));
  return out;
}

/** The imports of a text: where each @path starts and ends, and the path. */
export function findImports(content: string): { start: number; end: number; path: string }[] {
  const found: { start: number; end: number; path: string }[] = [];
  for (let i = content.indexOf("@"); i >= 0; i = content.indexOf("@", i)) {
    if (i > 0 && !isSpace(content[i - 1])) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < content.length && !isSpace(content[j])) j++;
    const path = content.slice(i + 1, j);
    const first = path[0] ?? "";
    if (first === "." || first === "/" || isLetter(first)) found.push({ start: i, end: j, path });
    i = j;
  }
  // the markdown parse costs about 0.6 ms a KB, at each hello: only for a text with an @path in it
  if (!found.length) return found;
  const code = codeRegions(content);
  return found.filter(({ start }) => !code.some(([a, b]) => start >= a && start < b));
}

/** A text file's content, or why it is not one. */
export async function readText(path: string): Promise<{ text: string } | { error: string }> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return { error: "not a file" };
    if (info.size > READ_LIMIT) return { error: `${info.size} bytes, too large` };
    const buf = await readFile(path);
    if (buf.subarray(0, 8192).includes(0)) return { error: "not a text file" };
    return { text: buf.toString("utf8") };
  } catch (e) {
    return { error: (e as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : message(e) };
  }
}

/**
 * `content` (of a file in `base`) with each import replaced by the file it names, between two comments that say
 * so. `root`: the folder imports may reach into; `seen`: the files taken already (real paths).
 */
async function withImports(content: string, base: string, root: string, seen: Set<string>, depth: number): Promise<string> {
  if (depth >= MAX_DEPTH) return content;
  let out = "";
  let at = 0;
  for (const imp of findImports(content)) {
    out += content.slice(at, imp.start);
    at = imp.end;
    const failed = (why: string) => `<!-- Import failed: ${imp.path} - ${why} -->`;
    if (/^(file|https?):\/\//.test(imp.path)) {
      out += failed("not a path");
      continue;
    }
    const full = resolve(base, imp.path);
    const real = await realpath(full).catch(() => null);
    if (real === null) {
      // a word after an @ that names no file is most often no import at all (@someone): it stays as written
      out += /[/\\]/.test(imp.path) || imp.path.startsWith(".") ? failed("no such file") : content.slice(imp.start, imp.end);
      continue;
    }
    if (!inside(root, real)) {
      out += failed(`outside ${root}`);
      continue;
    }
    if (seen.has(real)) {
      out += `<!-- File already processed: ${imp.path} -->`;
      continue;
    }
    const got = await readText(real);
    if ("error" in got) {
      out += failed(got.error);
      continue;
    }
    seen.add(real);
    const text = await withImports(got.text, dirname(real), root, seen, depth + 1);
    out += `<!-- Imported from: ${imp.path} -->\n${text.trimEnd()}\n<!-- End of import from: ${imp.path} -->`;
  }
  return out + content.slice(at);
}

/**
 * An instruction file with what it imports; undefined when it is not there, cannot be read or is empty, or is not in
 * the folder `within`, links followed.
 */
export async function instructionFile(path: string, within?: string): Promise<string | undefined> {
  const real = await realpath(path).catch(() => null);
  if (real === null || (within !== undefined && !inside(await realpath(within), real))) return undefined;
  const got = await readText(real);
  if ("error" in got || !got.text.trim()) return undefined;
  const root = dirname(real);
  return withImports(got.text, root, root, new Set([real]), 0);
}

/** A path as the AI is told it: with ~ for the home folder. */
export const short = (path: string, home: string) => (inside(home, path) ? `~${sep}${relative(home, path)}`.replace(/\\/g, "/") : path);

/**
 * A file's text as the AI is shown it: in a fence longer than any run of backticks in it, so that nothing in it can
 * end the fence early, nor make code of what comes after it.
 */
export function fenced(text: string, language = ""): string[] {
  const body = text.trimEnd();
  const fence = "`".repeat(Math.max(3, ...(body.match(/`+/g) ?? []).map((run) => run.length + 1)));
  return [`${fence}${language}`, body, fence];
}

/** The project's instruction file: only one that is in the working folder, as its skills (skills.ts). */
const projectFile = (work: string, own: Own) => instructionFile(join(work, own.file), work);

/**
 * What the AI is told about its instructions and skills: where its own folder `own` and the project's are, the two
 * instruction files themselves where there are, and the names and descriptions of its skills (`files` false:
 * where they are only). The AI has them from the first message this way, without a call of its own.
 */
export async function instructionNote(work: string, own: Own, files = true, home = homedir()): Promise<string> {
  const mineFile = join(own.dir, own.file);
  const project = join(work, own.file);
  const shortOf = (path: string) => short(path, home);
  const ownName = shortOf(mineFile);
  const lines = [
    `Your own folder on my computer is ${shortOf(own.dir)}: your standing instructions are in ${ownName}, your skills in ${shortOf(skillFolders(own.dir, work).mine)} ` +
      "(a folder for each skill, whose SKILL.md says when and how to use it). " +
      `In the working folder, ${own.file} and ${basename(own.dir)}/skills (where there are) are that project's own instructions and skills, and come first where they differ from yours.`,
  ];
  if (!files) return lines[0];
  const show = (name: string, text: string | undefined, intro: string) => {
    if (text === undefined) return;
    if (text.length > FILE_CHARS) {
      lines.push(`${name} has ${text.length.toLocaleString("en-US")} characters (with what it imports), too many to show here: read it to its end before you start (where a result is cut in the middle, the missing lines too, with offset and limit).`);
      return;
    }
    lines.push(`${intro} Follow them:`, `${name}:`, ...fenced(text, "markdown"));
  };
  const [ownText, projectText, skills] = await Promise.all([instructionFile(mineFile), projectFile(work, own), skillsThere(own.dir, work)]);
  show(ownName, ownText, `Your standing instructions, from ${ownName} as it is now.`);
  // started in the AI's own folder: the two are one file
  const same = (await realpath(mineFile).catch(() => mineFile)) === (await realpath(project).catch(() => project));
  if (!same) show(`${own.file} in the working folder`, projectText, `This project's instructions, from ${own.file} in the working folder as it is now; they come first where they differ from yours.`);
  const index = skillsIndex(skills, work, shortOf);
  if (index) lines.push(index);
  return lines.join("\n");
}

/** Which of the two instruction files are there now, for the lines the server prints when it starts. */
export async function instructionFilesThere(work: string, own: Own): Promise<string[]> {
  const mineFile = join(own.dir, own.file);
  const project = join(work, own.file);
  const found: string[] = [];
  if ((await instructionFile(mineFile)) !== undefined) found.push(mineFile);
  if (project !== mineFile && (await projectFile(work, own)) !== undefined) found.push(project);
  return found;
}
