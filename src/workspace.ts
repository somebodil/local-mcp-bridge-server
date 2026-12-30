// What the working folder holds, for what the server says at each hello: with the files named from the first
// message on, the AI reads the ones it needs at once, instead of listing folder after folder first.

import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CONTROL, inside } from "./paths.ts";

/** The entries named at most: the shallow ones first. */
const MAX_ENTRIES = 150;
/** Folders this deep are named, but not listed. */
const MAX_DEPTH = 4;
/** Folders of what a tool made, never of what the project is: named, never listed. */
const NOT_LISTED = new Set(["node_modules", "__pycache__"]);

/**
 * How the list begins. Gemini MCP Bridge leaves this line and the entries after it out of what tells it that the
 * tools changed: a file made or deleted is no reason to send the tools again.
 */
const FILES_HEADING = "Files in the working folder now";

interface Entry {
  path: string;
  dir: boolean;
  /** Of a folder: "all" of it is in the list, "part" of it, or nothing (left undefined). */
  listed?: "all" | "part";
  size?: number;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The files and folders of `work`, one per line (a folder with a / at the end, a file with its size), the
 * shallow ones first: those of the working folder itself, then those one level down, and so on. Hidden ones are
 * left out. Empty for the home folder, a folder that holds it and the root of a disk, which are no project's folder:
 * their names would go to the AI for nothing. Links are followed first: one of the two may be named by a link.
 */
export async function workspaceFiles(work: string, home = homedir()): Promise<string> {
  const real = (path: string) => realpath(path).catch(() => path);
  const root = await real(work);
  if (inside(root, await real(home)) || dirname(root) === root) return "";
  const entries: Entry[] = [];
  const folders = new Map<string, Entry>();
  let level = [""];
  let full = false;
  for (let depth = 1; depth <= MAX_DEPTH && !full; depth++) {
    const next: string[] = [];
    for (const rel of level) {
      const names = await readdir(join(root, rel), { withFileTypes: true }).catch(() => null);
      // a folder that cannot be read stays "not listed"
      if (!names) continue;
      const folder = folders.get(rel);
      if (folder) folder.listed = "all";
      for (const d of names.sort((a, b) => byText(a.name, b.name))) {
        // a name with a line break in it would break the list, and no command can be typed with it
        if (d.name.startsWith(".") || CONTROL.test(d.name)) continue;
        if (entries.length >= MAX_ENTRIES) {
          if (folder) folder.listed = "part";
          full = true;
          break;
        }
        const path = rel ? `${rel}/${d.name}` : d.name;
        // a link to a folder is named as one, never followed: it may lead back up
        const dir = d.isDirectory() || (d.isSymbolicLink() && (await stat(join(root, path)).catch(() => null))?.isDirectory() === true);
        const entry: Entry = { path, dir };
        entries.push(entry);
        if (d.isDirectory() && !NOT_LISTED.has(d.name)) {
          folders.set(path, entry);
          next.push(path);
        }
      }
      if (full) break;
    }
    level = next;
  }
  if (!entries.length) return `${FILES_HEADING}: none.`;
  await Promise.all(
    entries
      .filter((e) => !e.dir)
      .map(async (e) => {
        e.size = (await stat(join(root, e.path)).catch(() => null))?.size;
      }),
  );
  const line = (e: Entry) =>
    e.dir
      ? `- ${e.path}/${e.listed === "all" ? "" : e.listed === "part" ? " (partly listed)" : " (not listed)"}`
      : `- ${e.path}${e.size === undefined ? "" : ` (${e.size.toLocaleString("en-US")} bytes)`}`;
  const which = full ? `the first ${MAX_ENTRIES}, the shallow ones first` : `all, ${MAX_DEPTH} levels deep`;
  return [
    `${FILES_HEADING} (${which}; hidden ones left out, and what is in node_modules and __pycache__):`,
    ...entries.sort((a, b) => byText(a.path, b.path)).map(line),
  ].join("\n");
}
