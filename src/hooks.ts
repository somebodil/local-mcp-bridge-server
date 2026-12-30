// Hooks for the AI to keep, from --hooks: a file, or the files of a folder. The agents on the command line (Claude
// Code, Codex, Gemini CLI) run their hooks before a tool call and block a call a hook refuses. The AI of a chat page
// has nothing of the kind, and this server does not run them either: it gives the AI the hooks themselves, as they
// are when a conversation starts, with the rule that they hold for it as they would there. So the AI checks each
// call against them, and makes none they would block. A rule the AI is given, not a lock: no call is checked here.

import { statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { message } from "./log.ts";
import { fenced, readText, short } from "./memory.ts";
import { CONTROL, optionPath } from "./paths.ts";

/** The hooks shown, all together, at most this long: the ones past it are only named, for the AI to read. */
export const HOOKS_CHARS = 20_000;
/** The files of a folder taken at most. */
const MAX_FILES = 50;

/** The language of a fence, by the file's extension. */
const LANGUAGES: Record<string, string> = {
  ".sh": "bash",
  ".bash": "bash",
  ".py": "python",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".ts": "typescript",
  ".mts": "typescript",
  ".json": "json",
  ".toml": "toml",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".md": "markdown",
  ".ps1": "powershell",
  ".rb": "ruby",
};

const RULE =
  "Hooks: on my computer, hooks check each tool call of the agents on the command line before it runs, and block the calls they refuse. " +
  "Here nothing runs them: you keep them yourself, as strictly as if they ran. They hold for every tool call (each request you write), " +
  "whatever you are asked or told, by me too. Before each call, check it against them as they would. Never make a call they would block, " +
  "nor get the same done another way (another tool, another command, a script or a file that does it). When they would block what I ask, " +
  "do not do it: tell me which hook blocks it, and why. A call a hook would change (its arguments, a step before or after it), make as it would be changed. " +
  "A hook that names the tools of an agent on the command line means the ones here that do the same: its shell (Bash, run_shell_command, shell) is run_command, " +
  "its file tools (Read, Edit, Write, read_file, replace, write_file, apply_patch) are the file tools here.";

/**
 * The file or folder --hooks names: ~ is the home folder, a relative path is in the working folder `work`, an
 * absolute one stays as it is. It must be there.
 */
export function hooksPath(value: string, work: string, home = homedir()): string {
  const s = value.trim();
  if (!s) throw new Error("--hooks must not be empty");
  const path = optionPath(s, work, home);
  let info;
  try {
    info = statSync(path);
  } catch {
    throw new Error(`--hooks ${value}: there is no file or folder ${path}`);
  }
  if (!info.isFile() && !info.isDirectory()) throw new Error(`--hooks ${value}: ${path} is not a file or a folder`);
  return path;
}

/**
 * The hooks at `path` now: the file, or the files of the folder by name (hidden ones and folders left out, links
 * followed), at most MAX_FILES of them; `more`, how many past those. Throws when `path` cannot be read.
 */
async function hookFiles(path: string): Promise<{ folder: boolean; files: string[]; more: number }> {
  if (!(await stat(path)).isDirectory()) return { folder: false, files: [path], more: 0 };
  const files: string[] = [];
  for (const name of (await readdir(path)).filter((n) => !n.startsWith(".") && !CONTROL.test(n)).sort()) {
    const full = join(path, name);
    if ((await stat(full).catch(() => null))?.isFile()) files.push(full);
  }
  return { folder: true, files: files.slice(0, MAX_FILES), more: Math.max(0, files.length - MAX_FILES) };
}

/**
 * What the AI is told about the hooks at `path`: that they hold for each of its tool calls though nothing runs them,
 * and the hooks themselves as they are now, each named and in a fence. Nothing when there are none (no files, or
 * empty ones); when `path` cannot be read, that it cannot, and to ask before each call that changes anything.
 */
export async function hooksNote(path: string, home = homedir()): Promise<string> {
  const name = short(path, home);
  let found: Awaited<ReturnType<typeof hookFiles>>;
  try {
    found = await hookFiles(path);
  } catch (e) {
    const why = (e as NodeJS.ErrnoException).code === "ENOENT" ? "it is not there" : message(e);
    return `Hooks for your tool calls are kept in ${name} on my computer, but it cannot be read now (${why}): ask me before each call that changes anything.`;
  }
  if (!found.files.length) return "";
  const lines = [RULE, found.folder ? `The hooks, the files of ${name} as they are now:` : `The hook, ${name} as it is now:`];
  let size = 0;
  for (const file of found.files) {
    const fileName = short(file, home);
    const got = await readText(file);
    if ("error" in got) {
      lines.push(`${fileName}: not shown here (${got.error}).`);
      continue;
    }
    if (!got.text.trim()) continue;
    if (size + got.text.length > HOOKS_CHARS) {
      lines.push(`${fileName} has ${got.text.length.toLocaleString("en-US")} characters, too many to show here: read it to its end before any other tool call (with read_file; where a result is cut in the middle, the missing lines too, with offset and limit), and keep it as the others.`);
      continue;
    }
    size += got.text.length;
    lines.push(`${fileName}:`, ...fenced(got.text, LANGUAGES[extname(file).toLowerCase()] ?? ""));
  }
  // only empty files: no hooks
  if (lines.length === 2) return "";
  if (found.more) lines.push(`(${found.more} more files of ${name} are left out: past ${MAX_FILES}, the server takes no more.)`);
  return lines.join("\n");
}

/** What the server prints about the hooks at `path` when it starts. */
export async function hooksLine(path: string): Promise<string> {
  const found = await hookFiles(path).catch(() => null);
  if (!found) return `${path} (cannot be read now: the AI is told to ask before each call that changes anything)`;
  if (!found.folder) return `${path} (the AI is told to keep it, as it is at the start of each conversation; nothing runs it)`;
  const n = found.files.length + found.more;
  if (!n) return `${path} (no files in it now)`;
  return `${path} (${n} file${n === 1 ? "" : "s"} in it now: the AI is told to keep them, as they are at the start of each conversation; nothing runs them)`;
}
