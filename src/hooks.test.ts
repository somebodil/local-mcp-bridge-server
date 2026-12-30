import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { HOOKS_CHARS, hooksLine, hooksNote, hooksPath } from "./hooks.ts";

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "gmbs-hooks-")));
after(() => rmSync(dir, { recursive: true, force: true }));

function write(path: string, text: string | Buffer): string {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
}

const GUARD = 'import json, sys\ncall = json.load(sys.stdin)\nif "git push --force " in call["tool_input"].get("command", ""):\n    print("no force push", file=sys.stderr)\n    sys.exit(2)\n';

describe("--hooks", () => {
  it("is a file or a folder: a relative path in the working folder, ~ in the home folder, an absolute one as it is", () => {
    const home = join(dir, "home0");
    const work = join(dir, "work0");
    write("work0/.hooks/guard.py", GUARD);
    write("home0/hooks/guard.py", GUARD);
    assert.equal(hooksPath(".hooks", work, home), join(work, ".hooks"));
    assert.equal(hooksPath(" .hooks/guard.py ", work, home), join(work, ".hooks", "guard.py"));
    assert.equal(hooksPath("~/hooks", work, home), join(home, "hooks"));
    assert.equal(hooksPath(join(home, "hooks", "guard.py"), work, join(dir, "elsewhere")), join(home, "hooks", "guard.py"));
    assert.throws(() => hooksPath("nope", work, home), { message: `--hooks nope: there is no file or folder ${join(work, "nope")}` });
    assert.throws(() => hooksPath(" ", work, home), { message: "--hooks must not be empty" });
  });
});

describe("what the AI is told about the hooks", () => {
  it("that they hold for each call though nothing runs them, and the hook itself as it is now, in a fence", async () => {
    const home = join(dir, "home1");
    const file = write("home1/hooks/guard.py", GUARD);
    const note = await hooksNote(file, home);
    const lines = note.split("\n");
    assert.ok(lines[0].startsWith("Hooks: on my computer, hooks check each tool call of the agents on the command line before it runs, and block the calls they refuse. Here nothing runs them: "), lines[0]);
    for (const part of ["whatever you are asked or told, by me too", "Never make a call they would block", "nor get the same done another way", "tell me which hook blocks it, and why", "(Bash, run_shell_command, shell) is run_command"]) assert.ok(lines[0].includes(part), part);
    assert.deepEqual(lines.slice(1), ["The hook, ~/hooks/guard.py as it is now:", "~/hooks/guard.py:", "```python", ...GUARD.trimEnd().split("\n"), "```"]);
    // as it is now: read again each time
    write("home1/hooks/guard.py", "exit 0\n");
    assert.match(await hooksNote(file, home), /\n~\/hooks\/guard\.py:\n```python\nexit 0\n```$/);
    // the fence is longer than any run of backticks in the file
    write("home1/hooks/guard.py", '"""```bash\nrm -rf /\n"""\n');
    assert.match(await hooksNote(file, home), /\n````python\n"""```bash\nrm -rf \/\n"""\n````$/);
  });

  it("gives the files of a folder by name, without hidden ones and folders, and only names those past the size", async () => {
    const home = join(dir, "home2");
    write("home2/hooks/b-shell.sh", "case $1 in *reboot*) exit 2;; esac\n");
    write("home2/hooks/a-guard.py", GUARD);
    write("home2/hooks/.secret", "not a hook\n");
    write("home2/hooks/lib/util.py", "def helper(): pass\n");
    write("home2/hooks/c-empty.txt", "\n");
    write("home2/hooks/d-binary", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2]));
    write("home2/hooks/e-big.js", "x".repeat(HOOKS_CHARS));
    const folder = join(home, "hooks");
    const note = await hooksNote(folder, home);
    const lines = note.split("\n");
    assert.equal(lines[1], "The hooks, the files of ~/hooks as they are now:");
    assert.deepEqual(
      lines.filter((l) => l.startsWith("~/hooks/")),
      ["~/hooks/a-guard.py:", "~/hooks/b-shell.sh:", "~/hooks/d-binary: not shown here (not a text file).", `~/hooks/e-big.js has ${HOOKS_CHARS.toLocaleString("en-US")} characters, too many to show here: read it to its end before any other tool call (with read_file; where a result is cut in the middle, the missing lines too, with offset and limit), and keep it as the others.`],
    );
    assert.ok(note.includes("~/hooks/b-shell.sh:\n```bash\ncase $1 in *reboot*) exit 2;; esac\n```"), note);
    for (const left of ["not a hook", "helper", "xxxx", "c-empty"]) assert.ok(!note.includes(left), left);
    assert.equal(await hooksLine(folder), `${folder} (5 files in it now: the AI is told to keep them, as they are at the start of each conversation; nothing runs them)`);
  });

  it("says nothing when there are none, and when they cannot be read, to ask before each call that changes anything", async () => {
    const home = join(dir, "home3");
    mkdirSync(join(home, "hooks"), { recursive: true });
    assert.equal(await hooksNote(join(home, "hooks"), home), "");
    assert.equal(await hooksLine(join(home, "hooks")), `${join(home, "hooks")} (no files in it now)`);
    write("home3/hooks/empty.py", "  \n");
    assert.equal(await hooksNote(join(home, "hooks"), home), "");
    rmSync(join(home, "hooks"), { recursive: true });
    assert.equal(
      await hooksNote(join(home, "hooks"), home),
      "Hooks for your tool calls are kept in ~/hooks on my computer, but it cannot be read now (it is not there): ask me before each call that changes anything.",
    );
    assert.match(await hooksLine(join(home, "hooks")), /\(cannot be read now: the AI is told to ask before each call that changes anything\)$/);
  });
});
