// The tools the server has by itself: a shell and the file system of this computer.

import { isUtf8 } from "node:buffer";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, createWriteStream, lstatSync, mkdirSync, type WriteStream } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { arch, homedir, platform, release, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { consoleEncoding, LineDecoder } from "./code-page.ts";
import { message, oneLine, printable, silent, type Logger } from "./log.ts";
import { linesOf, loosePlaces, nearest, places, unescaped } from "./match.ts";
import { NAME } from "./name.ts";

/** Characters of each of stdout and stderr in the result: this many of its start and as many of its end. */
const OUTPUT_PART = 100_000;
/** Output longer than this (stdout and stderr together) is also saved whole to a file the result names. */
const SAVE_FROM = 2_000;
/** A saved output stops growing here (a command that prints without end). */
const SAVE_LIMIT = 50 * 1024 * 1024;
/** The user's number, where there is one (not on Windows, whose temporary folder is the user's own). */
const UID = process.getuid?.();
/** The server's temporary folder. On Linux all users share /tmp: one folder for each of them. */
const TEMP_DIR = join(tmpdir(), UID === undefined ? NAME : `${NAME}-${UID}`);
/** Where the outputs are saved; each is deleted a day later (at a save, at most once an hour). */
const OUTPUT_DIR = join(TEMP_DIR, "output");
const SAVED_FOR_MS = 24 * 60 * 60 * 1000;
const READ_LIMIT = 4 * 1024 * 1024;
const LIST_LIMIT = 1000;
/** A command's time limit at most (timeout_seconds). */
const MAX_TIMEOUT_SEC = 600;
/** Linux takes at most 128 KiB in one argument: a longer command line goes to bash as a script file. */
const ARG_BYTES = 100_000;
const WIN = process.platform === "win32";
/** The end word of the here-documents Gemini is shown: not a line of any file. */
const END_WORD = "GMB_EOF";

/**
 * bash on the PATH, or in its usual places. Gemini is told to write bash, and a command a user copies from a
 * terminal is bash too: the user's $SHELL may be zsh (macOS), and /bin/sh may be dash (Debian), where $'...',
 * [[ ]], {a,b} and <(...) do not work.
 */
function findBash(): string | undefined {
  const dirs = [...(process.env.PATH ?? "").split(delimiter), "/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];
  for (const dir of dirs) {
    if (!dir) continue;
    const path = join(dir, "bash");
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // not here
    }
  }
  return undefined;
}

const SHELL = WIN ? process.env.ComSpec || "cmd.exe" : (findBash() ?? (process.env.SHELL || "/bin/sh"));
/** True when run_command runs bash: then Gemini is told to write bash syntax only. */
export const RUNS_BASH = !WIN && /(^|\/)bash$/.test(SHELL);

/** The version of that bash, as [major, minor] ([0, 0] when it does not say): macOS has bash 3.2. */
function bashVersion(): [number, number] {
  try {
    const [major, minor] = execFileSync(SHELL, ["-c", 'echo "${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}"'], { encoding: "utf8", timeout: 5000 }).trim().split(" ").map(Number);
    return [major || 0, minor || 0];
  } catch {
    return [0, 0];
  }
}

type Switches = { shell: boolean; files: boolean };

/**
 * write_file only where run_command cannot write a file: without the shell, or without bash (cmd.exe on Windows).
 * With bash, a here-document writes it, and the file runs in the same call: one round instead of two.
 */
const writes = (tools: Switches) => tools.files && !(tools.shell && RUNS_BASH);

/** Every call is a process of its own: a cd made in one is gone in the next. */
const NEW_SHELL =
  'Each run_command starts a new shell in the working folder (or in "cwd"): a cd does not carry over to the next call. Pass "cwd", or put the cd in the same command (cd src && npm test).';

/** The user's own word for the working folder: said in a chat, it is this folder and not one to look for. */
const WORKSPACE = 'When the user says "the workspace" (in any language), they mean this folder.';

/** read_file's lines come with their numbers, which edit_file's old_string must not carry. */
const LINE_NUMBERS = "read_file shows each line as its number, a tab, then the line as it is: the number and the tab are not part of the file.";
/** Lines of old_string at most, as the AI is told: one line wrong in it is enough to fail. A longer one is taken, and only told so when it fails. */
const OLD_LINES = 10;
const EDIT =
  "To change part of a file that exists, use edit_file: old_string is the text to replace, as the file has it (line breaks and indentation too, without read_file's numbers), " +
  "and must appear once in the file; take in more lines around it until it does. " +
  `Never put more than ${OLD_LINES} lines in old_string: one wrong character in it fails the whole call. Change a longer part (a whole section) with several edit_file calls in one reply, each for one paragraph, list or function. ` +
  "Do not write the whole file again to change part of it.";
const SAVED =
  `When the output of a run_command is over ${SAVE_FROM.toLocaleString("en-US")} characters, the whole of it (stdout and stderr as they came) is also saved to a file whose path the result gives, ` +
  `with its number of lines. Past ${OUTPUT_PART.toLocaleString("en-US")} characters, the result keeps that many of the start and of the end of stdout and of stderr, and says how much of the middle is cut: read what you need of the file with read_file (offset, limit) or grep, instead of running the command again.`;

/**
 * What Gemini needs to know to write paths and commands: the kind of computer, the home folder, the working
 * folder (where the server was started), the shell.
 */
export function systemNote(tools: Switches, work: string): string {
  const os = { darwin: "macOS", win32: "Windows", linux: "Linux" }[platform() as string] ?? platform();
  const lines = [`Computer: ${os} ${release()} (${arch()}).`, `Home folder: ${homedir()}.`];
  if (tools.files || tools.shell)
    lines.push(`Working folder: ${work}. Relative paths in the tools start there; ~ is the home folder. ${WORKSPACE}`);
  if (tools.files) lines.push(LINE_NUMBERS, EDIT);
  if (tools.shell && RUNS_BASH) {
    const [major, minor] = bashVersion();
    lines.push(
      `run_command runs its "command" with ${SHELL} -c${major ? ` (bash ${major}.${minor})` : ""}, so "command" must be bash syntax only: a command line as typed in a bash terminal. ` +
        "Never run Python or the code of any other language as bash commands.",
      NEW_SHELL,
      `run_command also writes new files: a here-document whose end word is in single quotes writes each line as it is ($, backticks, backslashes and quotes too) until a line that is only the end word; cat >> adds to the end of a file. ` +
        "Code in another language goes into a file this way, and runs in the same command, for example:",
      `mkdir -p /tmp/job && cat > /tmp/job/main.py <<'${END_WORD}' && python3 /tmp/job/main.py`,
      'print("hello")',
      END_WORD,
    );
    // macOS keeps bash 3.2: what came with bash 4 fails there
    if (major && major < 4) lines.push("This bash is older than 4: ${var^^} and ${var,,}, associative arrays (declare -A), mapfile, |& and ** do not work in it.");
  } else if (tools.shell) lines.push(`run_command uses ${SHELL}.`, NEW_SHELL);
  if (tools.shell) lines.push(SAVED);
  return lines.join("\n");
}

// What the tools take, said in their schemas so that a client can check a call before it sends it (Gemini MCP Bridge
// does): only what is never right. A number, and replace_all's true, written as a string is taken (int() and yes()
// below), so the schemas take it too. Control characters come from \b, \f or \t written in JSON for a backslash and a
// letter: no path has them, and a command line has none but line breaks and tabs.
const PATH = { type: "string", pattern: "^[^\\u0000-\\u001f\\u007f]*$", description: "No control characters: in JSON, write each backslash as \\\\." } as const;
const COMMAND_TEXT = "^[^\\u0000-\\u0008\\u000b-\\u001f\\u007f]*$";

export function builtinTools(tools: Switches): Tool[] {
  const list: Tool[] = [];
  if (tools.shell)
    list.push({
      name: "run_command",
      description: RUNS_BASH
        ? `Run a bash command line on the user's computer (${SHELL} -c) and return its exit code and output. Bash syntax only: code of another language goes into a file with a here-document (cat > FILE <<'${END_WORD}'), which can run in the same command.`
        : `Run a command in the shell of the user's computer (${SHELL}) and return its exit code and output.`,
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", pattern: COMMAND_TEXT, description: RUNS_BASH ? "The command line, in bash syntax only." : "The command line." },
          cwd: { ...PATH, description: "Folder to run in. Default: the working folder." },
          timeout_seconds: { type: ["number", "string"], description: "Stop the command after this long. Default 60, at most 600." },
        },
        required: ["command"],
      },
    });
  if (tools.files)
    list.push({
      name: "read_file",
      description: "Read a text file. Each line comes as its number, a tab, then the line.",
      inputSchema: {
        type: "object",
        properties: {
          path: PATH,
          offset: { type: ["integer", "string"], description: "First line to read, from 1." },
          limit: { type: ["integer", "string"], description: "Number of lines to read." },
        },
        required: ["path"],
      },
      annotations: { readOnlyHint: true },
    });
  if (tools.files)
    list.push({
      name: "edit_file",
      description:
        "Change part of a text file: replace old_string with new_string. old_string is the file's text as it is (line breaks and indentation too, without read_file's line numbers) and must appear once in the file, unless replace_all is true.",
      inputSchema: {
        type: "object",
        properties: {
          path: PATH,
          old_string: { type: "string", minLength: 1, description: "The text to replace, exactly as the file has it." },
          new_string: { type: "string", description: "The text to put in its place." },
          replace_all: { type: ["boolean", "string"], description: "Replace every place old_string appears, not only one. Default false." },
        },
        required: ["path", "old_string", "new_string"],
      },
    });
  if (writes(tools))
    list.push({
      name: "write_file",
      description: "Write a text file, replacing it, or add to its end. Missing folders are created.",
      inputSchema: {
        type: "object",
        properties: {
          path: PATH,
          content: { type: "string" },
          append: { type: "boolean", description: "Add to the end instead of replacing." },
        },
        required: ["path", "content"],
      },
    });
  if (tools.files)
    list.push({
      name: "list_directory",
      description: "List the files and folders in a folder.",
      inputSchema: { type: "object", properties: { path: PATH }, required: ["path"] },
      annotations: { readOnlyHint: true },
    });
  return list;
}

/** ~ is the home folder; a relative path starts in the working folder. */
function resolvePath(p: string, work: string): string {
  const s = p.trim();
  if (s === "~") return homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) return join(homedir(), s.slice(2));
  return isAbsolute(s) ? s : resolve(work, s);
}

const text = (t: string, isError = false): CallToolResult => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

/** What a value is, for an error message. */
function kind(v: unknown): string {
  if (v === undefined) return "nothing";
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  return typeof v === "object" ? "an object" : `a ${typeof v}`;
}

function required(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string") throw new Error(`"${key}" must be a string; it was ${kind(v)}.`);
  return v;
}

function optional(args: Record<string, unknown>, key: string): string | undefined {
  return args[key] === undefined ? undefined : required(args, key);
}

/** A whole number, also when Gemini writes it as a string ("5"). */
function int(v: unknown): number | undefined {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? Math.floor(n) : undefined;
}

/** True, also when Gemini writes it as a string ("true"). */
const yes = (v: unknown) => v === true || v === "true";

/**
 * Runs a built-in tool; `name` is one of builtinTools(), `work` the working folder. Wrong arguments come back as
 * an error result. Each step is said in `log` before it is taken, so that a step that hangs is the last one there.
 */
export async function callBuiltin(name: string, args: Record<string, unknown>, work: string, signal?: AbortSignal, log: Logger = silent): Promise<CallToolResult> {
  try {
    switch (name) {
      case "run_command":
        return await runCommand(required(args, "command"), resolvePath(optional(args, "cwd") ?? ".", work), int(args.timeout_seconds) ?? 60, signal, log);
      case "read_file": {
        const path = resolvePath(required(args, "path"), work);
        const offset = int(args.offset);
        const limit = int(args.limit);
        log.info(`reading ${printable(path)}${offset !== undefined || limit !== undefined ? ` (offset ${offset ?? 1}, limit ${limit ?? "none"})` : ""}`);
        return await readText(path, offset, limit);
      }
      case "edit_file": {
        const path = resolvePath(required(args, "path"), work);
        log.info(`editing ${printable(path)}`);
        const [old, replacement] = [required(args, "old_string"), required(args, "new_string")];
        return await inTurn(path, () => editText(path, old, replacement, yes(args.replace_all)));
      }
      case "write_file": {
        const path = resolvePath(required(args, "path"), work);
        const content = required(args, "content");
        const append = args.append === true;
        const bytes = Buffer.byteLength(content);
        log.info(`creating the folders of ${printable(path)} if missing`);
        await mkdir(dirname(path), { recursive: true });
        log.info(`${append ? "appending" : "writing"} ${bytes} bytes to ${printable(path)}`);
        await inTurn(path, () => (append ? appendFile : writeFile)(path, content));
        return text(`${append ? "Added" : "Wrote"} ${bytes} bytes to ${path}.`);
      }
      case "list_directory": {
        const path = resolvePath(required(args, "path"), work);
        log.info(`listing ${printable(path)}`);
        return await listDirectory(path);
      }
      default:
        return text(`Unknown tool: ${name}`, true);
    }
  } catch (e) {
    return text(message(e), true);
  }
}

/**
 * The text of a regular file of at most READ_LIMIT bytes with no NUL in its first 8 KiB, or the error result that
 * says why it is none: `folder` is what is said of a folder, `notDone` what is not done to a larger file. `toWrite`:
 * it is written back, so bytes that are no UTF-8 (a file in EUC-KR or Latin-1) are refused: they would be lost.
 */
async function loadText(path: string, folder: string, notDone: string, toWrite = false): Promise<string | CallToolResult> {
  const info = await stat(path);
  if (info.isDirectory()) return text(folder, true);
  // a FIFO or a device has no size and may never end
  if (!info.isFile()) return text(`${path} is not a regular file.`, true);
  if (info.size > READ_LIMIT) return text(`${path} has ${info.size} bytes; files over ${READ_LIMIT} bytes are not ${notDone}`, true);
  const buf = await readFile(path);
  if (buf.subarray(0, 8192).includes(0)) return text(`${path} is a binary file (${info.size} bytes).`, true);
  if (toWrite && !isUtf8(buf)) return text(`${path} is not UTF-8 text: edited here, its other characters would be lost. Change it with a program that knows its encoding.`, true);
  return buf.toString("utf8");
}

async function readText(path: string, offset?: number, limit?: number): Promise<CallToolResult> {
  const content = await loadText(path, `${path} is a folder; use list_directory.`, "read. Use run_command (head, tail, grep).");
  if (typeof content !== "string") return content;
  if (!content) return text(`${path} is empty.`);
  const lines = linesOf(content);
  if (limit !== undefined && limit < 1) return text('"limit" must be 1 or more.', true);
  const from = Math.max(1, offset ?? 1);
  if (from > lines.length) return text(`${path} has ${lines.length} lines; there is no line ${from}.`, true);
  const to = limit === undefined ? lines.length : Math.min(lines.length, from + limit - 1);
  const numbered = numberLines(lines, from, to);
  return text(from === 1 && to === lines.length ? numbered : `[lines ${from}-${to} of ${lines.length}]\n${numbered}`);
}

/** Lines `from` to `to` (from 1), each as its number, a tab and the line, as cat -n shows them. */
function numberLines(lines: string[], from: number, to: number): string {
  const width = String(to).length;
  const out: string[] = [];
  for (let n = from; n <= to; n++) out.push(`${String(n).padStart(width)}\t${lines[n - 1]}`);
  return out.join("\n");
}

/** A line as read_file shows it: Gemini copies the number into old_string now and then. */
const NUMBERED = /^\s*\d+\t/;

/** Why old_string is not in the file, with what to do. */
function notThere(path: string, content: string, old: string): string {
  const lines = linesOf(old);
  if (lines.some((l) => NUMBERED.test(l)))
    return `"old_string" is not in ${path}. It seems to carry read_file's line numbers: leave out the number and the tab in front of each line.`;
  const near = nearest(content, old);
  return (
    `"old_string" is not in ${path}, not even with spaces, curly quotes and the Unicode form taken loosely. ` +
    (near ? `${near}\nCopy the file's text as it is there (read_file with offset and limit shows it), with its indentation and line breaks.` : "Read that part of the file again (read_file with offset and limit) and copy it exactly, with its indentation and line breaks.") +
    (lines.length > OLD_LINES ? ` old_string has ${lines.length} lines, and one wrong line is enough to fail: change the part in several calls, each with at most ${OLD_LINES} lines.` : "")
  );
}

/** The last change of each file that is being changed. */
const changes = new Map<string, Promise<unknown>>();

/** Runs a change once those of the same file before it are done: two at once would each write the file without the other's. */
async function inTurn<T>(path: string, change: () => Promise<T>): Promise<T> {
  const mine = (changes.get(path) ?? Promise.resolve()).then(change, change);
  changes.set(path, mine);
  try {
    return await mine;
  } finally {
    if (changes.get(path) === mine) changes.delete(path);
  }
}

/**
 * Replaces old_string with new_string in a text file: once, where it appears once, or everywhere with `all`. A
 * file with CRLF line ends takes old_string and new_string with LF ends too (Gemini writes LF). When old_string is
 * not in the file as written, it is looked for loosely (loose): the AI often writes a run of spaces as one, a curly
 * quote straight, or Hangul in another Unicode form, and a call that fails on that costs a round. The result says so.
 * Last, it is looked for without markdown's backslashes (unescaped), and taken when that is in one place only.
 */
async function editText(path: string, old: string, replacement: string, all: boolean): Promise<CallToolResult> {
  if (!old) return text('"old_string" is empty. To write a new file, use run_command with a here-document (or write_file, where there is one).', true);
  if (old === replacement) return text('"old_string" and "new_string" are the same: nothing to change.', true);
  const content = await loadText(path, `${path} is a folder.`, "edited.", true);
  if (typeof content !== "string") return content;
  let at = places(content, old);
  let put = replacement;
  let loosely = false;
  if (!at.length && content.includes("\r\n") && !old.includes("\r")) at = places(content, old.replace(/\n/g, "\r\n"));
  if (!at.length) {
    at = loosePlaces(content, old);
    loosely = at.length > 0;
  }
  let escaped = false;
  if (!at.length) {
    const bare = unescaped(old);
    if (bare !== old) at = places(content, bare);
    if (bare !== old && !at.length) at = loosePlaces(content, bare);
    escaped = at.length > 0;
    const why = `"old_string" is not in ${path} as written, only without the backslashes before signs such as _ * ~ \` [ ] (markdown's, which are not in the file)`;
    if (at.length > 1)
      return text(`${why}, and so it appears ${at.length} times. Nothing was changed. Send the call again with old_string as the file has it, without those backslashes.`, true);
    // written as they are they would spoil the file, and taken out they might be meant: whoever wrote them knows
    if (escaped && unescaped(replacement) !== replacement)
      return text(
        `${why}, and "new_string" has such backslashes too. Nothing was changed. Send the call again with old_string without them, and with new_string exactly as it should be in the file: keep there only the backslashes that belong in the file.`,
        true,
      );
  }
  if (!at.length) return text(notThere(path, content, old), true);
  // the line ends of the file, where old_string had to take them or it has only those
  if (content.includes("\r\n") && !replacement.includes("\r") && (!content.includes(old) || !/(^|[^\r])\n/.test(content))) put = replacement.replace(/\n/g, "\r\n");
  if (at.length > 1 && !all)
    return text(
      `"old_string" appears ${at.length} times in ${path}${loosely ? " (taken loosely: spaces, curly quotes and the Unicode form)" : ""}, at lines ${linesAt(
        content,
        at.slice(0, 10).map(([a]) => a),
      ).join(", ")}${at.length > 10 ? ", ..." : ""}. ` + 'Take in more lines around the one to change until it appears once, or set "replace_all" to change every one.',
      true,
    );
  const use = all ? at : at.slice(0, 1);
  let updated = "";
  let from0 = 0;
  for (const [a, b] of use) {
    updated += content.slice(from0, a) + put;
    from0 = b;
  }
  updated += content.slice(from0);
  await writeFile(path, updated);
  // the changed lines with two around them, as they are now, to check without reading the file again
  const lines = linesOf(updated);
  const [first] = linesAt(content, [use[0][0]]);
  const from = Math.max(1, first - 2);
  const to = Math.min(lines.length, first + put.split("\n").length + 1);
  const count = all ? `${use.length} place${use.length > 1 ? "s" : ""}` : "1 place";
  const how = loosely
    ? " old_string was not in the file as written: it was found with spaces, curly quotes and the Unicode form taken loosely, and new_string was written as given."
    : escaped
      ? " old_string was not in the file as written: it was found without its backslashes before signs such as _ * ~ ` [ ], which the file does not have. Leave them out from now on."
      : "";
  return text(`Changed ${count} in ${path}.${how} Lines ${from}-${to} of ${lines.length} now${all && use.length > 1 ? " (around the first place)" : ""}:\n${numberLines(lines, from, to)}`);
}

/** The line (from 1) of each position in `text`, the positions in order, as indexOf finds them: one pass over the text. */
function linesAt(text: string, positions: number[]): number[] {
  let line = 1;
  let i = text.indexOf("\n");
  return positions.map((p) => {
    for (; i >= 0 && i < p; i = text.indexOf("\n", i + 1)) line++;
    return line;
  });
}

async function listDirectory(path: string): Promise<CallToolResult> {
  const entries = await readdir(path, { withFileTypes: true });
  // in order of their names before the cut: a folder of more than LIST_LIMIT shows the same ones each time
  const shown = entries.sort((a, b) => a.name.localeCompare(b.name)).slice(0, LIST_LIMIT);
  // a link is listed as what it points to
  const infos = await Promise.all(shown.map((e) => (e.isDirectory() ? Promise.resolve(undefined) : stat(join(path, e.name)).catch(() => null))));
  const rows = shown.map((e, i) => {
    const info = infos[i];
    const link = e.isSymbolicLink() ? " (link)" : "";
    if (e.isDirectory() || info?.isDirectory()) return { dir: true, line: `[DIR]  ${e.name}/${link}` };
    if (info === null) return { dir: false, line: `[LINK] ${e.name} (broken)` };
    return { dir: false, line: `[FILE] ${e.name} (${info?.size ?? 0} bytes)${link}` };
  });
  rows.sort((a, b) => Number(b.dir) - Number(a.dir) || a.line.localeCompare(b.line));
  const lines = rows.map((r) => r.line);
  if (entries.length > LIST_LIMIT) lines.push(`... and ${entries.length - LIST_LIMIT} more`);
  return text(lines.length ? `${path}\n${lines.join("\n")}` : `${path} is empty.`);
}

/** One output stream as the result shows it: its start and its end, OUTPUT_PART characters of each. */
class Kept {
  total = 0;
  private head = "";
  private tail = "";

  add(chunk: string): void {
    this.total += chunk.length;
    if (this.head.length < OUTPUT_PART) {
      const room = OUTPUT_PART - this.head.length;
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    if (!chunk) return;
    this.tail += chunk;
    // trimmed now and then, not at each chunk
    if (this.tail.length > 2 * OUTPUT_PART) this.tail = this.tail.slice(-OUTPUT_PART);
  }

  /** `saved`: the result names a file with the whole output. */
  text(saved: boolean): string {
    const tail = this.tail.slice(-OUTPUT_PART);
    const cut = this.total - this.head.length - tail.length;
    if (cut <= 0) return this.head + tail;
    return `${this.head}\n...[${cut.toLocaleString("en-US")} characters cut from the middle${saved ? "; the whole output is in the file named above" : ""}]\n${tail}`;
  }
}

/** Where the whole output of a command is: the line that names the file, or says why there is none ("": not worth one). */
interface SavedAs {
  saved: boolean;
  note: string;
}

/**
 * The whole output of a command, stdout and stderr as they came, in a file once it is over SAVE_FROM characters
 * (until then in memory). Only the user can read the file.
 */
class Saved {
  private chunks: string[] = [];
  private size = 0;
  private lines = 0;
  private endsWithNewline = true;
  private stream: WriteStream | null = null;
  private path = "";
  private full = false;
  private failed = "";
  private readonly log: Logger;

  constructor(log: Logger) {
    this.log = log;
  }

  add(chunk: string): void {
    this.size += chunk.length;
    for (let i = chunk.indexOf("\n"); i >= 0; i = chunk.indexOf("\n", i + 1)) this.lines++;
    this.endsWithNewline = chunk.endsWith("\n");
    if (this.failed) return;
    if (!this.stream) {
      this.chunks.push(chunk);
      if (this.size <= SAVE_FROM) return;
      this.open();
      if (!this.stream) return;
      for (const c of this.chunks) this.write(c);
      this.chunks = [];
      return;
    }
    this.write(chunk);
  }

  private open(): void {
    try {
      mkdirSync(OUTPUT_DIR, { recursive: true, mode: 0o700 });
      const dir = lstatSync(TEMP_DIR);
      // made by another user before this one, under this user's name: they could read and change what is saved there
      if (UID !== undefined && (!dir.isDirectory() || dir.uid !== UID || dir.mode & 0o022)) throw new Error(`${TEMP_DIR} belongs to another user, or others may write in it`);
      this.path = join(OUTPUT_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.txt`);
      this.stream = createWriteStream(this.path, { mode: 0o600 });
      this.stream.on("error", (e) => {
        this.failed = message(e);
      });
      this.log.info(`the output is over ${SAVE_FROM} characters: saving the whole of it to ${this.path}`);
      if (Date.now() - prunedAt >= PRUNE_EVERY_MS) {
        prunedAt = Date.now();
        void pruneOutputs(this.log);
      }
    } catch (e) {
      this.failed = message(e);
      this.chunks = [];
    }
  }

  private write(chunk: string): void {
    if (this.full || !this.stream) return;
    if (this.stream.bytesWritten + this.stream.writableLength + chunk.length > SAVE_LIMIT) {
      this.full = true;
      this.stream.write(`\n...[the output went on; it is saved up to ${SAVE_LIMIT / 1024 / 1024} MB]\n`);
      return;
    }
    this.stream.write(chunk);
  }

  /** Once the file is written: what the result says of it. */
  async close(): Promise<SavedAs> {
    const stream = this.stream;
    if (stream) await new Promise<void>((r) => stream.end(r));
    if (this.failed) return { saved: false, note: `(The whole output could not be saved: ${this.failed})` };
    if (!stream) return { saved: false, note: "" };
    const lines = this.lines + (this.endsWithNewline ? 0 : 1);
    const note = `The whole output (${this.size.toLocaleString("en-US")} characters, ${lines.toLocaleString("en-US")} line${lines === 1 ? "" : "s"}${this.full ? `, saved up to ${SAVE_LIMIT / 1024 / 1024} MB` : ""}), stdout and stderr as they came, is in ${this.path}`;
    return { saved: true, note };
  }
}

/** When the saved outputs were last looked through: each save would look at all of the day's again. */
let prunedAt = 0;
const PRUNE_EVERY_MS = 60 * 60 * 1000;

/** Deletes the saved outputs older than a day. */
async function pruneOutputs(log: Logger): Promise<void> {
  try {
    const now = Date.now();
    for (const name of await readdir(OUTPUT_DIR)) {
      const path = join(OUTPUT_DIR, name);
      const info = await stat(path).catch(() => null);
      if (info?.isFile() && now - info.mtimeMs > SAVED_FOR_MS) await rm(path, { force: true });
    }
  } catch (e) {
    log.warn(`could not delete the old outputs in ${OUTPUT_DIR}: ${message(e)}`);
  }
}

/** Commands that run now: the server stops them when it stops (they run in their own process group). */
const running = new Set<ChildProcess>();

/**
 * The processes that came from `pid`, as ps lists them now. A program may start another one in a group of its own (a
 * browser, a server), which a signal to the command's group does not reach; once its parent is gone, nothing tells
 * where it came from. Empty where there is no such ps.
 */
function descendants(pid: number): number[] {
  const children = new Map<number, number[]>();
  try {
    const list = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024 });
    for (const line of list.split("\n")) {
      const [id, parent] = line.trim().split(/\s+/).map(Number);
      if (id && parent) children.set(parent, [...(children.get(parent) ?? []), id]);
    }
  } catch {
    return [];
  }
  const out: number[] = [];
  const next = [pid];
  for (let p = next.pop(); p !== undefined; p = next.pop())
    for (const c of children.get(p) ?? []) {
      out.push(c);
      next.push(c);
    }
  return out;
}

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (WIN) {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }).on("error", () => undefined);
    return;
  }
  // looked up before the first of them ends
  const others = descendants(child.pid);
  kill(-child.pid);
  for (const pid of others) kill(pid);
}

let serverStops = false;

/** Stops every command that runs, as the server ends. */
export function stopAllCommands(): void {
  serverStops = true;
  if (WIN) {
    // waited for: with this process, Windows ends what it started itself, a taskkill still at work too
    const pids = [...running].flatMap((c) => (c.pid ? ["/pid", String(c.pid)] : []));
    if (pids.length) spawnSync("taskkill", [...pids, "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 4000 });
  } else for (const child of running) killTree(child);
  running.clear();
}

/** A command's result: how it ended, where its whole output is, then the start and the end of its stdout and of its stderr. */
function commandText(head: string, out: Kept, err: Kept, { saved, note }: SavedAs): string {
  const parts = note ? [head, note] : [head];
  if (out.total) parts.push(`--- stdout ---\n${out.text(saved).replace(/\n$/, "")}`);
  if (err.total) parts.push(`--- stderr ---\n${err.text(saved).replace(/\n$/, "")}`);
  if (!out.total && !err.total) parts.push("(no output)");
  return parts.join("\n");
}

/** What to do about a command that needs more time than it was given. */
function longer(limitMs: number): string {
  const more = limitMs < MAX_TIMEOUT_SEC * 1000 ? `a larger timeout_seconds (at most ${MAX_TIMEOUT_SEC})` : "";
  const background = RUNS_BASH ? "start it in the background with its output in a file (nohup COMMAND > FILE 2>&1 &), and read the file in later calls" : "";
  return ` If it needs longer: ${[more, background].filter(Boolean).join(", or ")}.`;
}

/** What the console of a command writes in on Windows: looked up at the first output that is no UTF-8. */
let windowsEncoding: string | undefined;

/**
 * Runs one command line. The result is ready when the shell exits, not when every process holding its output
 * does: a command may leave something running in the background (`server &`), which must not hold the answer.
 */
async function runCommand(command: string, dir: string, timeoutSec: number, signal: AbortSignal | undefined, log: Logger): Promise<CallToolResult> {
  // the working folder too may be gone (deleted while the server runs)
  if (!(await stat(dir).catch(() => null))?.isDirectory()) return text(`The folder ${dir} does not exist.`, true);
  if (signal?.aborted) return text("Cancelled before it started.", true);
  if (serverStops) return text("Not run: this MCP server is being stopped now.", true);
  const limitMs = Math.min(MAX_TIMEOUT_SEC, Math.max(1, timeoutSec)) * 1000;
  log.info(`running with ${SHELL} in ${printable(dir)}, time limit ${limitMs / 1000} s: ${oneLine(command, 200)}`);
  const bytes = Buffer.byteLength(command);
  const script = !WIN && bytes > ARG_BYTES ? join(await mkdtemp(join(tmpdir(), "gmb-command-")), "command.sh") : undefined;
  if (script) {
    log.info(`the command line has ${bytes} bytes, more than one argument may hold: it runs from ${script}`);
    await writeFile(script, command, { mode: 0o600 });
    // a cancel while the file was written is not heard by the listener added below: it would run to its time limit
    if (signal?.aborted) {
      await rm(dirname(script), { recursive: true, force: true });
      return text("Cancelled before it started.", true);
    }
  }
  return new Promise((done) => {
    // cmd.exe /s /c strips the outer quotes: quoting the whole line keeps a quoted program path intact
    const child = spawn(SHELL, WIN ? ["/d", "/s", "/c", `"${command}"`] : script ? [script] : ["-c", command], {
      cwd: dir,
      detached: !WIN,
      windowsHide: true,
      windowsVerbatimArguments: WIN,
      stdio: ["ignore", "pipe", "pipe"],
      // Python holds what it prints while its output is no terminal: stopped at the time limit, it would show none
      env: { PYTHONUNBUFFERED: "1", ...process.env },
    });
    running.add(child);
    if (child.pid) log.info(`started: process ${child.pid}`);
    const out = new Kept();
    const err = new Kept();
    const saved = new Saved(log);
    let stopped: "" | "time" | "cancel" = "";
    let finished = false;
    /** Adds what comes in a stream to the result and the file; returns what adds the rest of it at the end. */
    const read = (stream: Readable, kept: Kept): (() => void) => {
      const add = (chunk: string) => {
        if (!chunk) return;
        kept.add(chunk);
        saved.add(chunk);
      };
      if (!WIN) {
        stream.setEncoding("utf8").on("data", add);
        return () => undefined;
      }
      const decoder = new LineDecoder(() => (windowsEncoding ??= consoleEncoding(SHELL)));
      stream.on("data", (c: Buffer) => add(decoder.add(c)));
      return () => add(decoder.end());
    };
    const rests = [read(child.stdout, out), read(child.stderr, err)];
    const finish = (result: (file: SavedAs) => CallToolResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      running.delete(child);
      for (const addRest of rests) addRest();
      child.stdout.destroy();
      child.stderr.destroy();
      if (script) void rm(dirname(script), { recursive: true, force: true }).catch((e: unknown) => log.warn(`could not delete ${script}: ${message(e)}`));
      // the file is complete before the answer names it
      void saved.close().then((file) => done(result(file)));
    };
    // called by the close, by the exit 200 ms later and by a stop 1 s later: the first one answers
    const report = (code: number | null, sig: NodeJS.Signals | null) => {
      if (finished) return;
      const byServer = serverStops && code !== 0;
      const head =
        stopped === "time" ? `Stopped after ${limitMs / 1000} s (time limit).${longer(limitMs)}` : stopped === "cancel" ? "Stopped: the call was cancelled." : byServer ? "Stopped before its end: this MCP server was stopped while the command ran." : `exit code: ${code ?? sig}`;
      finish((file) => text(commandText(head, out, err, file), stopped !== "" || byServer));
    };
    const stop = (why: "time" | "cancel") => {
      stopped = why;
      log.warn(`${why === "time" ? `time limit of ${limitMs / 1000} s reached` : "cancelled"}: stopping process ${child.pid ?? "?"} and the processes it started`);
      killTree(child);
      // a process that left the group may keep the pipes open: answer anyway
      setTimeout(() => {
        if (!finished) log.warn("its output was still open 1 s after the stop (a process that left its group): answering without the rest");
        report(null, "SIGKILL");
      }, 1000);
    };
    const timer = setTimeout(() => stop("time"), limitMs);
    const onAbort = () => stop("cancel");
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => finish(() => text(`Could not start ${SHELL}: ${e.message}`, true)));
    // output still in the pipes arrives right after the exit; background processes may hold them for good
    child.on("exit", (code, sig) =>
      setTimeout(() => {
        if (!finished) log.info(`the shell exited (${code ?? sig}) but a process it started still holds its output: answering now`);
        report(code, sig);
      }, 200),
    );
    child.on("close", report);
  });
}
