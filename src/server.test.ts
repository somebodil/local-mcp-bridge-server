import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer, request, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { callBuiltin, RUNS_BASH } from "./builtin.ts";
import { loadConfig, type Config } from "./config.ts";
import { listen } from "./http.ts";
import { Hub } from "./hub.ts";
import { consoleLogger, oneLine, short, stamp, UNSAFE, type Logger } from "./log.ts";
import { VERSION } from "./name.ts";
import { appendPerf, cleanLines } from "./perf.ts";
import { workspaceFiles } from "./workspace.ts";

const TOKEN = "test-token-0123456789abcdef";
const WIN = process.platform === "win32";
/** A command line that runs JavaScript with this node, the same under sh and cmd.exe (no " $ ` > in `js`). */
const node = (js: string) => `"${process.execPath}" -e "${js}"`;
const UPSTREAM = join(import.meta.dirname, "..", "test", "upstream.mjs");
const upstream = (env: Record<string, string> = {}) => ({ command: process.execPath, args: [UPSTREAM], env });
const dir = mkdtempSync(join(tmpdir(), "gmbs-test-"));
// Gemini's folder in the home folder of the tests, as --home .gemini --instructions GEMINI.md give it
const GEMINI = { dir: join(dir, ".gemini"), file: "GEMINI.md" };
let http: HttpServer;
let hub: Hub;
let url: string;

function config(extra: Partial<Config> = {}): Config {
  return { port: 7341, token: TOKEN, tools: { shell: true, files: true }, mcpServers: { up: upstream() }, ...extra };
}

before(async () => {
  writeFileSync(join(dir, "hello.txt"), "line1\nline2\nline3\n");
  hub = new Hub(config(), undefined, undefined, { own: GEMINI, home: dir });
  await hub.start();
  http = await listen(hub, { port: 0, token: TOKEN });
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
});

after(async () => {
  http.closeAllConnections();
  http.close();
  await hub.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A log that keeps its lines as "LEVEL text". */
function capture(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  return { lines, log: { info: (l) => lines.push(`INFO ${l}`), warn: (l) => lines.push(`WARN ${l}`), error: (l) => lines.push(`ERROR ${l}`) } };
}

/** A hub of its own for one test, closed even when the test fails (its child processes would keep the run alive). */
async function withHub(cfg: Config, fn: (h: Hub) => void | Promise<void>, start = true): Promise<void> {
  const h = new Hub(cfg, undefined, undefined, { own: GEMINI, home: dir });
  try {
    if (start) await h.start();
    await fn(h);
  } finally {
    await h.close();
  }
}

async function connect(token = TOKEN, to = url): Promise<Client> {
  const c = new Client({ name: "test", version: "1.0.0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(to), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return c;
}

const textOf = (r: CallToolResult) =>
  r.content
    .filter((x) => x.type === "text")
    .map((x) => x.text)
    .join("\n");

async function call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const c = await connect();
  try {
    const r = (await c.callTool({ name, arguments: args })) as CallToolResult;
    return { text: textOf(r), isError: r.isError === true };
  } finally {
    await c.close();
  }
}

describe("tools", () => {
  it("lists the built-in tools and the pass-through ones, with instructions about the computer", async () => {
    const c = await connect();
    assert.equal(c.getServerVersion()?.name, "local-mcp-bridge-server");
    assert.equal(c.getServerVersion()?.version, VERSION);
    assert.match(c.getInstructions() ?? "", /Home folder: .+\.\nWorking folder: .+\. Relative paths in the tools start there; ~ is the home folder\./);
    // a cd in one call is gone in the next: Gemini is told, or it runs "cd dir" alone and then works in the working folder
    assert.match(c.getInstructions() ?? "", /Each run_command starts a new shell in the working folder \(or in "cwd"\): a cd does not carry over to the next call\./);
    // read_file's numbers, edit_file, and where a long output is
    assert.match(c.getInstructions() ?? "", /\nread_file shows each line as its number, a tab, then the line as it is: the number and the tab are not part of the file\.\nTo change part of a file that exists, use edit_file: /);
    assert.match(c.getInstructions() ?? "", /\nWhen the output of a run_command is over 2,000 characters, the whole of it \(stdout and stderr as they came\) is also saved to a file whose path the result gives/);
    // the tools that only read say so: the extension runs them side by side
    const hints = Object.fromEntries((await c.listTools()).tools.map((t) => [t.name, t.annotations?.readOnlyHint === true]));
    assert.equal(hints.read_file && hints.list_directory, true);
    assert.equal(hints.run_command || hints.edit_file, false);
    if (WIN) assert.match(c.getInstructions() ?? "", /run_command uses /);
    else {
      // Gemini puts Python into "command" unless it is told plainly not to
      assert.match(c.getInstructions() ?? "", /run_command runs its "command" with \S*bash -c \(bash \d+\.\d+\), so "command" must be bash syntax only/);
      // told when it is the old bash of macOS, and only then
      const major = Number(execFileSync("bash", ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8" }).trim());
      if (major < 4) assert.match(c.getInstructions() ?? "", /This bash is older than 4: \$\{var\^\^\}/);
      else assert.doesNotMatch(c.getInstructions() ?? "", /older than 4/);
      assert.match(c.getInstructions() ?? "", /Never run Python or the code of any other language as bash commands\./);
      // a file is written with a here-document, and runs in the same command: there is no write_file
      assert.match(
        c.getInstructions() ?? "",
        /run_command also writes new files: a here-document .*\nmkdir -p \/tmp\/job && cat > \/tmp\/job\/main\.py <<'GMB_EOF' && python3 \/tmp\/job\/main\.py\nprint\("hello"\)\nGMB_EOF/,
      );
      assert.doesNotMatch(c.getInstructions() ?? "", /write_file/);
      const run = (await c.listTools()).tools.find((t) => t.name === "run_command");
      assert.match(run?.description ?? "", /Bash syntax only: code of another language goes into a file with a here-document/);
      assert.match(JSON.stringify(run?.inputSchema), /in bash syntax only/);
    }
    assert.match(c.getInstructions() ?? "", /Tools named up__\*: Adds numbers\./);
    const names = (await c.listTools()).tools.map((t) => t.name);
    assert.deepEqual(names, ["run_command", "read_file", "edit_file", ...(RUNS_BASH ? [] : ["write_file"]), "list_directory", "up__add"]);
    await c.close();
  });

  it("leaves out the tools turned off, and does not tell Gemini about them", async () => {
    const h = new Hub(config({ tools: { shell: false, files: true }, mcpServers: { off: { ...upstream(), disabled: true } } }), undefined, undefined, { own: GEMINI, home: dir });
    assert.deepEqual(
      h.listTools().map((t) => t.name),
      ["read_file", "edit_file", "write_file", "list_directory"],
    );
    assert.doesNotMatch(await h.instructions(), /run_command/);
    const r = await h.callTool("run_command", { command: "echo no" });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Unknown tool: run_command/);
    assert.doesNotMatch(await new Hub(config({ tools: { shell: false, files: false }, mcpServers: {} })).instructions(), /Relative paths|Your own folder/);
    // write_file only where run_command cannot write a file: without the shell (above), or without bash (cmd.exe)
    const names = (tools: { shell: boolean; files: boolean }) => new Hub(config({ tools, mcpServers: {} })).listTools().map((t) => t.name);
    assert.equal(names({ shell: true, files: true }).includes("write_file"), !RUNS_BASH);
    assert.deepEqual(names({ shell: true, files: false }), ["run_command"]);
  });

  it("logs each step of a call, and why it failed as an error", async () => {
    const { log, lines } = capture();
    const h = new Hub(config({ mcpServers: {} }), log);
    await h.callTool("nope__x", { a: 1 });
    assert.match(lines.splice(0).join("\n"), /^ERROR nope__x failed \(\d+ ms\): Unknown tool: nope__x$/);
    await h.callTool("read_file", { path: join(dir, "missing.txt") });
    await h.callTool("read_file", { path: join(dir, "hello.txt") });
    const file = join(dir, "logged", "out.txt");
    const wrote = `Wrote 5 bytes to ${file}.`;
    // write_file is there without the shell
    const files = new Hub(config({ tools: { shell: false, files: true }, mcpServers: {} }), log);
    await files.callTool("write_file", { path: file, content: "hello" });
    await files.callTool("write_file", { path: file, content: { not: "a string" } });
    const got = lines.splice(0).map((l) => l.replace(/\(\d+ ms\)/, "(N ms)"));
    assert.equal(got[0], `INFO reading ${join(dir, "missing.txt")}`);
    assert.match(got[1] ?? "", /^ERROR read_file failed \(N ms\): ENOENT/);
    assert.deepEqual(got.slice(2), [
      `INFO reading ${join(dir, "hello.txt")}`,
      "INFO read_file done (N ms): 23 characters: 1 line1 2 line2 3 line3",
      `INFO creating the folders of ${file} if missing`,
      `INFO writing 5 bytes to ${file}`,
      `INFO write_file done (N ms): ${wrote.length} characters: ${wrote}`,
      'ERROR write_file failed (N ms): "content" must be a string; it was an object.',
    ]);
    await h.callTool("run_command", { command: node("process.stdout.write('a\\n'.repeat(500));setTimeout(function(){},5000)"), timeout_seconds: 1 });
    assert.match(lines[0] ?? "", /^INFO running with .* time limit 1 s: /);
    assert.match(lines[1] ?? "", /^INFO started: process \d+$/);
    assert.match(lines[2] ?? "", /^WARN time limit of 1 s reached: stopping process \d+/);
    const at = lines.findIndex((l) => l.startsWith("ERROR run_command failed"));
    const timedOut = lines[at] ?? "";
    assert.match(timedOut, /^ERROR run_command failed \(\d+ ms\): Stopped after 1 s \(time limit\)\. If it needs longer: a larger timeout_seconds/);
    assert.ok(timedOut.length < 600, "cut short, on one line");
    // then the whole of it, a line each, up to 4,000 characters
    const rest = lines.slice(at + 1);
    assert.match(rest[0] ?? "", /^ERROR {3}\| Stopped after 1 s \(time limit\)\./);
    assert.ok(rest.includes("ERROR   | a"), rest.slice(0, 5).join("\n"));
    assert.ok(rest.length > 50 && rest.length < 600, String(rest.length));
    // a long argument: the request's line shows its start, the failure all of it up to 2,000 characters
    lines.splice(0);
    const old = `${"x".repeat(250)} the end of a long old_string`;
    await h.callTool("edit_file", { path: join(dir, "hello.txt"), old_string: old, new_string: "y" });
    assert.ok(lines.some((l) => l.startsWith("ERROR edit_file failed")), lines.join("\n"));
    assert.equal(lines.at(-1), `ERROR   arguments: ${JSON.stringify({ path: join(dir, "hello.txt"), old_string: old, new_string: "y" })}`);
  });

  it("tells the AI its own folder and gives its instruction files at each hello, but not to an extension that does so itself", async () => {
    const hello = async (name: string, version: string) => {
      const c = new Client({ name, version });
      await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
      try {
        return c.getInstructions() ?? "";
      } finally {
        await c.close();
      }
    };
    mkdirSync(join(dir, ".gemini"));
    writeFileSync(join(dir, ".gemini", "GEMINI.md"), "Answer in Korean.\n");
    const told = await hello("gemini-mcp-bridge", "0.11.0");
    assert.match(told, /\nYour own folder on my computer is ~\/\.gemini: your standing instructions are in ~\/\.gemini\/GEMINI\.md, /);
    assert.match(told, /\n~\/\.gemini\/GEMINI\.md:\n```markdown\nAnswer in Korean\.\n```$/);
    // as it is now: read at each hello
    writeFileSync(join(dir, ".gemini", "GEMINI.md"), "Answer in French.\n");
    assert.match(await hello("another-client", "3.0.0"), /\nAnswer in French\.\n/);
    // before 0.11.0 the extension tells the folder and reads the files by itself
    for (const version of ["0.10.0", "0.9.0", "0.7.0"]) assert.doesNotMatch(await hello("gemini-mcp-bridge", version), /Your own folder|Answer in French/, version);
    rmSync(join(dir, ".gemini"), { recursive: true });
    // turned off, or without the file tools: where the folder is, not the files
    writeFileSync(join(dir, "GEMINI.md"), "A file in a working folder.\n");
    for (const h of [new Hub(config({ mcpServers: {} }), undefined, dir, { own: GEMINI, home: dir, instructionFiles: false }), new Hub(config({ tools: { shell: true, files: false }, mcpServers: {} }), undefined, dir, { own: GEMINI, home: dir })]) {
      const note = await h.instructions({ files: false });
      assert.match(note, /\nYour own folder on my computer is ~\/\.gemini: .* come first where they differ from yours\.$/);
      assert.equal(h.sendsInstructionFiles, false);
    }
    assert.match(await new Hub(config({ mcpServers: {} }), undefined, dir, { own: GEMINI, home: dir }).instructions(), /\nGEMINI\.md in the working folder:\n```markdown\nA file in a working folder\.\n/);
    rmSync(join(dir, "GEMINI.md"));
  });

  it("gives the hooks to keep at each hello, right after the computer, to every client", async () => {
    const hooks = join(dir, "hooks-test");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "guard.sh"), "exit 2\n");
    const h = new Hub(config({ mcpServers: {} }), undefined, dir, { own: GEMINI, home: dir, hooks });
    // an extension that tells the AI its folder by itself, or takes each new file for new tools, gets them too
    for (const client of [{}, { own: false, files: false }]) {
      const note = await h.instructions(client);
      const at = note.indexOf("\nHooks: on my computer, hooks check each tool call");
      assert.ok(at > 0 && note.startsWith("Computer: "), note);
      assert.ok(!note.slice(0, at).includes("Your own folder"), note);
      assert.ok(note.includes("\n~/hooks-test/guard.sh:\n```bash\nexit 2\n```"), note);
    }
    // as they are now: read at each hello
    writeFileSync(join(hooks, "guard.sh"), "exit 0\n");
    assert.match(await h.instructions(), /\n```bash\nexit 0\n```/);
    rmSync(hooks, { recursive: true });
    assert.match(await h.instructions(), /\nHooks for your tool calls are kept in ~\/hooks-test on my computer, but it cannot be read now/);
    assert.doesNotMatch(await new Hub(config({ mcpServers: {} }), undefined, dir, { own: GEMINI, home: dir }).instructions(), /Hooks/);
  });

  it("names the files of the working folder last, the shallow ones first, and never those of the home folder", async () => {
    const work = join(dir, "listed");
    mkdirSync(join(work, "src", "a", "b", "c", "d"), { recursive: true });
    mkdirSync(join(work, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(work, ".git"));
    writeFileSync(join(work, "README.md"), "hello\n");
    writeFileSync(join(work, ".env"), "SECRET=1\n");
    writeFileSync(join(work, "src", "main.py"), "print(1)\n");
    writeFileSync(join(work, "src", "a", "b", "c", "deep.txt"), "deep\n");
    writeFileSync(join(work, "node_modules", "pkg", "index.js"), "\n");
    const note = await new Hub(config({ mcpServers: {} }), undefined, work, { own: GEMINI, home: dir }).instructions();
    assert.equal(
      note.slice(note.indexOf("\nFiles in the working folder now")),
      [
        "",
        "Files in the working folder now (all, 4 levels deep; hidden ones left out, and what is in node_modules and __pycache__):",
        "- README.md (6 bytes)",
        "- node_modules/ (not listed)",
        "- src/",
        "- src/a/",
        "- src/a/b/",
        "- src/a/b/c/ (not listed)",
        "- src/main.py (9 bytes)",
      ].join("\n"),
    );
    // at most 150: the working folder itself first, then one level down; a folder cut short says so
    const big = join(dir, "big");
    mkdirSync(join(big, "data"), { recursive: true });
    for (let i = 0; i < 10; i++) writeFileSync(join(big, `top${i}.txt`), "");
    for (let i = 0; i < 200; i++) writeFileSync(join(big, "data", `row${String(i).padStart(3, "0")}.csv`), "");
    const lines = (await workspaceFiles(big)).split("\n");
    assert.equal(lines[0], "Files in the working folder now (the first 150, the shallow ones first; hidden ones left out, and what is in node_modules and __pycache__):");
    assert.equal(lines.length, 1 + 150);
    assert.ok(lines.includes("- data/ (partly listed)") && lines.includes("- top9.txt (0 bytes)") && lines.includes("- data/row138.csv (0 bytes)") && !lines.includes("- data/row139.csv (0 bytes)"));
    mkdirSync(join(dir, "empty"));
    assert.equal(await workspaceFiles(join(dir, "empty")), "Files in the working folder now: none.");
    // the home folder and the root of a disk are no project's folder; --no-file-list turns it off
    assert.equal(await workspaceFiles(homedir()), "");
    assert.equal(await workspaceFiles(parse(dir).root), "");
    const off = new Hub(config({ mcpServers: {} }), undefined, work, { own: GEMINI, home: dir, fileList: false });
    assert.equal(off.sendsFileList, false);
    assert.doesNotMatch(await off.instructions(), /Files in the working folder/);
  });

  it("names no files of the home folder where that or the working folder goes by a link, nor of a folder that holds it", { skip: WIN && "links need rights on Windows" }, async () => {
    const home = join(dir, "homes", "me");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "secret-plan.txt"), "");
    const link = join(dir, "linked-homes");
    symlinkSync(join(dir, "homes"), link);
    for (const [work, at] of [
      [home, home],
      [home, join(link, "me")],
      [join(link, "me"), home],
      [join(dir, "homes"), home],
      [link, home],
    ])
      assert.equal(await workspaceFiles(work, at), "", `${work} with the home folder ${at}`);
    // a project in it is one
    mkdirSync(join(home, "project"));
    assert.equal(await workspaceFiles(join(link, "me", "project"), home), "Files in the working folder now: none.");
  });

  it("sends the file list at each hello, but not to an extension that would take each new file for new tools", async () => {
    const hello = async (name: string, version: string) => {
      const c = new Client({ name, version });
      await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
      try {
        return c.getInstructions() ?? "";
      } finally {
        await c.close();
      }
    };
    // the hub of these tests works in the folder the tests were started in: the project's own
    assert.match(await hello("gemini-mcp-bridge", "0.13.0"), /\nFiles in the working folder now \(.*\n- package\.json \(\d[\d,]* bytes\)\n/s);
    assert.match(await hello("another-client", "1.0.0"), /\nFiles in the working folder now /);
    for (const version of ["0.12.0", "0.11.0", "0.9.0"]) assert.doesNotMatch(await hello("gemini-mcp-bridge", version), /Files in the working folder/, version);
  });

  it("starts commands and relative paths in the working folder; ~ and $HOME stay the home folder", async () => {
    mkdirSync(join(dir, "work", "sub"), { recursive: true });
    // the real path: a command's cwd comes back resolved (/var is a link to /private/var on macOS)
    const work = realpathSync(join(dir, "work"));
    writeFileSync(join(work, "sub", "a.txt"), "in the project\n");
    const h = new Hub(config({ mcpServers: {} }), undefined, work, { own: GEMINI, home: dir });
    const note = await h.instructions();
    assert.ok(note.includes(`\nWorking folder: ${work}. Relative paths in the tools start there`), note);
    // the user calls it "the workspace" in the chat: the AI is told which folder that is
    assert.ok(note.includes('~ is the home folder. When the user says "the workspace" (in any language), they mean this folder.\n'), note);
    assert.equal(textOf(await h.callTool("read_file", { path: "sub/a.txt" })), "1\tin the project");
    assert.match(textOf(await h.callTool("list_directory", { path: "." })), /\[DIR\] {2}sub\//);
    const home = textOf(await h.callTool("list_directory", { path: "~" }));
    assert.ok(home.startsWith(`${homedir()}\n`), home);
    const where = async (cwd?: string) => textOf(await h.callTool("run_command", { command: node("console.log(process.cwd() + ':' + require('os').homedir())"), cwd }));
    const here = await where();
    assert.ok(here.includes(`\n${work}:${homedir()}`), here);
    const sub = await where("sub");
    assert.ok(sub.includes(`\n${join(work, "sub")}:`), sub);
    // gone while the server runs: said as such, not as a shell that could not start
    rmSync(work, { recursive: true });
    const gone = await h.callTool("run_command", { command: "echo hi" });
    assert.equal(gone.isError, true);
    assert.equal(textOf(gone), `The folder ${work} does not exist.`);
  });

  it("reads, writes and lists files", async () => {
    assert.match((await call("list_directory", { path: dir })).text, /\[FILE\] hello\.txt \(18 bytes\)/);
    // each line with its number and a tab; the part read says where it is
    assert.equal((await call("read_file", { path: join(dir, "hello.txt") })).text, "1\tline1\n2\tline2\n3\tline3");
    assert.equal((await call("read_file", { path: join(dir, "hello.txt"), offset: 2, limit: 1 })).text, "[lines 2-2 of 3]\n2\tline2");
    assert.equal((await call("read_file", { path: join(dir, "hello.txt"), offset: "3" })).text, "[lines 3-3 of 3]\n3\tline3");
    // the numbers line up
    writeFileSync(join(dir, "twelve.txt"), Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join("\n"));
    assert.equal((await call("read_file", { path: join(dir, "twelve.txt"), offset: 8, limit: 3 })).text, "[lines 8-10 of 12]\n 8\tl8\n 9\tl9\n10\tl10");
    writeFileSync(join(dir, "empty.txt"), "");
    assert.match((await call("read_file", { path: join(dir, "empty.txt") })).text, /empty\.txt is empty\.$/);
    // write_file is there without the shell
    const files = new Hub(config({ tools: { shell: false, files: true }, mcpServers: {} }));
    await files.callTool("write_file", { path: join(dir, "sub", "new.txt"), content: "hi" });
    await files.callTool("write_file", { path: join(dir, "sub", "new.txt"), content: "!", append: true });
    assert.equal(readFileSync(join(dir, "sub", "new.txt"), "utf8"), "hi!");
  });

  it("writes a file with a here-document and runs it in the same command", { skip: WIN && "cmd.exe" }, async () => {
    const file = join(dir, "heredoc", "main.js");
    const code = 'const home = "$HOME `whoami` \\d+ \\n";\nconsole.log(home.length, process.argv.length);\n';
    const r = await call("run_command", { command: `mkdir -p ${join(dir, "heredoc")} && cat > ${file} <<'GMB_EOF' && "${process.execPath}" ${file}\n${code}GMB_EOF` });
    assert.equal(readFileSync(file, "utf8"), code);
    assert.match(r.text, /^exit code: 0\n--- stdout ---\n19 2$/);
  });

  it("runs a command line too long for one argument from a script file", { skip: WIN && "cmd.exe" }, async () => {
    const { log, lines } = capture();
    const h = new Hub(config({ mcpServers: {} }), log);
    const file = join(dir, "long.txt");
    // more than Linux takes in one argument (128 KiB)
    const content = `${"x".repeat(99)}\n`.repeat(2000);
    const r = await h.callTool("run_command", { command: `cat > ${file} <<'GMB_EOF' && wc -c < ${file}\n${content}GMB_EOF` });
    assert.match(textOf(r), /^exit code: 0\n--- stdout ---\n\s*200000$/);
    assert.equal(readFileSync(file, "utf8"), content);
    const said = lines.find((l) => l.includes("runs from")) ?? "";
    assert.match(said, /^INFO the command line has \d+ bytes, more than one argument may hold: it runs from .*command\.sh$/);
    // and is gone afterwards
    const script = said.replace(/^.* runs from /, "");
    const until = Date.now() + 2000;
    while (existsSync(script) && Date.now() < until) await new Promise((res) => setTimeout(res, 20));
    assert.equal(existsSync(script), false);
  });

  it("explains what it cannot read", async () => {
    const f = join(dir, "hello.txt");
    assert.match((await call("read_file", { path: join(dir, "nope.txt") })).text, /ENOENT/);
    assert.match((await call("read_file", { path: dir })).text, /is a folder; use list_directory/);
    assert.match((await call("read_file", {})).text, /"path" must be a string/);
    assert.match((await call("read_file", { path: f, offset: 9 })).text, /has 3 lines; there is no line 9/);
    assert.match((await call("read_file", { path: f, limit: 0 })).text, /"limit" must be 1 or more/);
    writeFileSync(join(dir, "bin.dat"), Buffer.from([1, 0, 2]));
    assert.match((await call("read_file", { path: join(dir, "bin.dat") })).text, /is a binary file \(3 bytes\)/);
    writeFileSync(join(dir, "big.txt"), "");
    truncateSync(join(dir, "big.txt"), 5 * 1024 * 1024);
    assert.match((await call("read_file", { path: join(dir, "big.txt") })).text, /files over 4194304 bytes are not read/);
  });

  it("lists links as what they point to, and long folders in part", async () => {
    const d = join(dir, "links");
    mkdirSync(join(d, "real"), { recursive: true });
    writeFileSync(join(d, "f.txt"), "abc");
    if (!WIN) {
      symlinkSync(join(d, "real"), join(d, "to-dir"));
      symlinkSync(join(d, "f.txt"), join(d, "to-file"));
      symlinkSync(join(d, "missing"), join(d, "broken"));
    }
    const listing = (await call("list_directory", { path: d })).text.split("\n").slice(1);
    const expected = WIN
      ? ["[DIR]  real/", "[FILE] f.txt (3 bytes)"]
      : ["[DIR]  real/", "[DIR]  to-dir/ (link)", "[FILE] f.txt (3 bytes)", "[FILE] to-file (3 bytes) (link)", "[LINK] broken (broken)"];
    assert.deepEqual(listing, expected);
    const many = join(dir, "many");
    mkdirSync(many);
    for (let i = 0; i < 1005; i++) writeFileSync(join(many, `f${String(i).padStart(4, "0")}`), "");
    const out = (await call("list_directory", { path: many })).text.split("\n");
    assert.equal(out.length, 1 + 1000 + 1);
    // the first 1000 by name, not as the file system returns them
    assert.deepEqual([out[1], out[1000]], ["[FILE] f0000 (0 bytes)", "[FILE] f0999 (0 bytes)"]);
    assert.equal(out.at(-1), "... and 5 more");
  });

  it("runs commands, with exit code, time limit and cut output", async () => {
    // Python prints as it goes, so that what it printed is there when it is stopped at the time limit
    assert.match((await call("run_command", { command: node("console.log(process.env.PYTHONUNBUFFERED)") })).text, /--- stdout ---\n1$/);
    const r = await call("run_command", { command: node("console.log('out');console.error('err');process.exit(3)"), cwd: dir });
    assert.equal(r.text, "exit code: 3\n--- stdout ---\nout\n--- stderr ---\nerr");
    const slow = await call("run_command", { command: node("setTimeout(function(){},5000)"), timeout_seconds: "1" });
    assert.equal(slow.isError, true);
    assert.match(slow.text, /Stopped after 1 s/);
    // the start and the end stay; the whole of it is in a file, named under the exit code
    const long = await call("run_command", { command: node("process.stdout.write('a'+'x'.repeat(249998)+'z')") });
    const [first, named, , out] = long.text.split("\n");
    assert.equal(first, "exit code: 0");
    assert.match(named, /^The whole output \(250,000 characters, 1 line\), stdout and stderr as they came, is in .+\.txt$/);
    assert.equal(out, `a${"x".repeat(99_999)}`);
    assert.match(long.text, /\n\.\.\.\[50,000 characters cut from the middle; the whole output is in the file named above\]\nx+z$/);
    assert.equal(long.text.split("\n").at(-1)?.length, 100_000);
    const file = named.replace(/^.* is in /, "");
    assert.equal(readFileSync(file, "utf8"), `a${"x".repeat(249_998)}z`);
    if (!WIN) assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.match((await call("run_command", { command: "echo hi", cwd: join(dir, "nope") })).text, /The folder .*nope does not exist\./);
  });

  it("saves the whole output once it is over 2,000 characters, stdout and stderr as they came, with its lines", async () => {
    const short = await call("run_command", { command: node("process.stdout.write('y'.repeat(2000))") });
    assert.equal(short.text, `exit code: 0\n--- stdout ---\n${"y".repeat(2000)}`);
    const both = await call("run_command", { command: node("for(let i=1;i<=300;i++)console.log('line '+i+' '+'-'.repeat(20));console.error('the error')") });
    const named = both.text.split("\n")[1];
    assert.match(named, /^The whole output \([\d,]+ characters, 301 lines\), stdout and stderr as they came, is in .+$/);
    const saved = readFileSync(named.replace(/^.* is in /, ""), "utf8");
    assert.ok(saved.startsWith("line 1 ---"), saved.slice(0, 40));
    assert.ok(saved.includes("line 300 ---") && saved.endsWith("the error\n"), saved.slice(-80));
    // nothing is cut below 100,000 characters a stream
    assert.ok(both.text.includes("line 150 ---") && !both.text.includes("cut from the middle"));
  });

  it("saves outputs only in a folder of the user's own, and says so when it cannot", { skip: WIN && "no file modes on Windows" }, () => {
    const run = (tmp: string) => {
      const js = `const { callBuiltin } = await import(${JSON.stringify(join(import.meta.dirname, "builtin.ts"))});
        const r = await callBuiltin("run_command", { command: "head -c 300000 /dev/zero | tr '\\\\0' y" }, ${JSON.stringify(dir)});
        process.stdout.write(r.content[0].text);`;
      return execFileSync(process.execPath, ["--input-type=module", "-e", js], { env: { ...process.env, TMPDIR: tmp }, encoding: "utf8" });
    };
    const own = `local-mcp-bridge-server-${process.getuid?.()}`;
    // a $ in the path is no pattern of replace()
    const good = join(dir, "tmp $' $& ok");
    mkdirSync(good);
    const ok = run(good);
    const file = ok.split("\n")[1].replace(/^.* is in /, "");
    assert.ok(file.startsWith(join(good, own, "output")), ok.slice(0, 300));
    assert.equal(statSync(file).size, 300_000);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(good, own)).mode & 0o777, 0o700);
    assert.ok(ok.includes("100,000 characters cut from the middle; the whole output is in the file named above]"));
    // others may write in it: another user made it before
    const bad = join(dir, "tmp-open");
    mkdirSync(join(bad, own), { recursive: true });
    chmodSync(join(bad, own), 0o777);
    // a link to a folder elsewhere
    const linked = join(dir, "tmp-link");
    mkdirSync(linked);
    symlinkSync(good, join(linked, own));
    for (const tmp of [bad, linked]) {
      const said = run(tmp);
      assert.ok(said.startsWith(`exit code: 0\n(The whole output could not be saved: ${join(tmp, own)} belongs to another user, or others may write in it)\n--- stdout ---\nyyy`), said.slice(0, 300));
      assert.ok(said.includes("100,000 characters cut from the middle]") && !said.includes("named above"));
    }
  });

  it("edits part of a file in place, once or everywhere", async () => {
    const f = join(dir, "edit.txt");
    writeFileSync(f, "one\ntwo\nthree\nfour\nfive\nsix\n");
    const r = await call("edit_file", { path: f, old_string: "three\nfour", new_string: "3\n4\n4.5" });
    assert.equal(r.isError, false);
    // the changed lines with two around them, numbered as read_file numbers them
    assert.equal(r.text, `Changed 1 place in ${f}. Lines 1-7 of 7 now:\n1\tone\n2\ttwo\n3\t3\n4\t4\n5\t4.5\n6\tfive\n7\tsix`);
    assert.equal(readFileSync(f, "utf8"), "one\ntwo\n3\n4\n4.5\nfive\nsix\n");
    // more than once: where, and how to go on
    writeFileSync(f, "a = 1\nb = 1\na = 1\n");
    const twice = await call("edit_file", { path: f, old_string: "a = 1", new_string: "a = 2" });
    assert.equal(twice.isError, true);
    assert.match(twice.text, /appears 2 times in .*, at lines 1, 3\. Take in more lines around the one to change until it appears once, or set "replace_all"/);
    assert.equal(readFileSync(f, "utf8"), "a = 1\nb = 1\na = 1\n");
    assert.match((await call("edit_file", { path: f, old_string: "a = 1", new_string: "a = 2", replace_all: true })).text, /^Changed 2 places in /);
    assert.equal(readFileSync(f, "utf8"), "a = 2\nb = 1\na = 2\n");
    // not there, or there only with read_file's numbers
    assert.match((await call("edit_file", { path: f, old_string: "c = 1", new_string: "c = 2" })).text, /is not in .*, not even with spaces, curly quotes and the Unicode form taken loosely\. Read that part of the file again/);
    assert.match((await call("edit_file", { path: f, old_string: "2\tb = 1", new_string: "b = 3" })).text, /carry read_file's line numbers/);
    assert.match((await call("edit_file", { path: f, old_string: "", new_string: "x" })).text, /"old_string" is empty/);
    assert.match((await call("edit_file", { path: f, old_string: "b = 1", new_string: "b = 1" })).text, /the same: nothing to change/);
    assert.match((await call("edit_file", { path: join(dir, "nope.txt"), old_string: "a", new_string: "b" })).text, /ENOENT/);
    // a file with CRLF line ends keeps them
    writeFileSync(f, "x\r\ny\r\nz\r\n");
    const crlf = await call("edit_file", { path: f, old_string: "x\ny", new_string: "x\ny2\ny3" });
    assert.equal(readFileSync(f, "utf8"), "x\r\ny2\r\ny3\r\nz\r\n");
    // and its lines are shown without the carriage returns, by edit_file and by read_file
    assert.equal(crlf.text, `Changed 1 place in ${f}. Lines 1-4 of 4 now:\n1\tx\n2\ty2\n3\ty3\n4\tz`);
    assert.equal((await call("read_file", { path: f })).text, "1\tx\n2\ty2\n3\ty3\n4\tz");
  });

  it("makes every one of several edits of a file sent at once", async () => {
    const f = join(dir, "at-once.txt");
    const n = Array.from({ length: 10 }, (_, i) => i);
    writeFileSync(f, n.map((i) => `k${i} = 0\n`).join(""));
    const results = await Promise.all(n.map((i) => call("edit_file", { path: f, old_string: `k${i} = 0`, new_string: `k${i} = 1` })));
    assert.ok(results.every((r) => !r.isError));
    assert.equal(readFileSync(f, "utf8"), n.map((i) => `k${i} = 1\n`).join(""));
  });

  it("writes and edits a file one after the other when both are sent at once", async () => {
    const path = join(dir, "turns.txt");
    const big = "x".repeat(2_000_000);
    writeFileSync(path, `old ${big}`);
    const [edited, wrote] = await Promise.all([
      callBuiltin("edit_file", { path, old_string: "old ", new_string: "new " }, dir),
      callBuiltin("write_file", { path, content: "the end\n", append: true }, dir),
    ]);
    assert.ok(!edited.isError && !wrote.isError, textOf(edited).slice(0, 200) + textOf(wrote));
    assert.equal(readFileSync(path, "utf8"), `new ${big}the end\n`);
  });

  it("does not edit a file that is not UTF-8: what it cannot read would be lost", async () => {
    const f = join(dir, "euc-kr.txt");
    // "한글" in EUC-KR, then ASCII
    const bytes = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0x0a, 0x61, 0x3d, 0x31, 0x0a]);
    writeFileSync(f, bytes);
    const r = await call("edit_file", { path: f, old_string: "a=1", new_string: "a=2" });
    assert.equal(r.isError, true);
    assert.match(r.text, /euc-kr\.txt is not UTF-8 text: /);
    assert.deepEqual(readFileSync(f), bytes);
  });

  it("finds old_string loosely when it is not there as written, and says where it parts from the file when not even so", async () => {
    const f = join(dir, "loose.md");
    const NBSP = String.fromCharCode(0xa0);
    // Hangul written as jamo (NFD), a run of spaces in a table, a no-break space, curly quotes, spaces at a line end
    const table = `| 채널 | 설명   |${NBSP}\n|---|---|\n| “CUSTOM” | 사용자 정의 채널   |  \n\n끝\n`.replace("채널", "채널".normalize("NFD"));
    writeFileSync(f, table);
    const r = await call("edit_file", { path: f, old_string: '| 채널 | 설명 |\n|---|---|\n| "CUSTOM" | 사용자 정의 채널 |', new_string: "| 채널 | 뜻 |" });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /^Changed 1 place in .*\. old_string was not in the file as written: it was found with spaces, curly quotes and the Unicode form taken loosely, and new_string was written as given\./);
    // what was not matched stays as it was: the spaces at the end of the last line, the empty line, the rest
    assert.equal(readFileSync(f, "utf8"), "| 채널 | 뜻 |  \n\n끝\n");
    // the indentation at the start of a line is not taken loosely
    writeFileSync(f, "def f():\n\treturn 1\n");
    const indented = await call("edit_file", { path: f, old_string: "def f():\n    return 1", new_string: "def f():\n    return 2" });
    assert.equal(indented.isError, true);
    // where it parts from the file, with what cannot be seen written out
    assert.ok(
      indented.text.endsWith(
        [
          "The nearest place is lines 1-2. What differs:",
          "Line 2 is not the same.",
          'The file has:     "\\treturn 1"',
          'old_string has:   "    return 1"',
          "Copy the file's text as it is there (read_file with offset and limit shows it), with its indentation and line breaks.",
        ].join("\n"),
      ),
      indented.text,
    );
    assert.equal(readFileSync(f, "utf8"), "def f():\n\treturn 1\n");
    writeFileSync(f, "alpha\nbeta gamma delta\nepsilon\n");
    const wrong = await call("edit_file", { path: f, old_string: "beta gamma delta\nepsilom", new_string: "x" });
    assert.match(wrong.text, /The nearest place is lines 2-3\. What differs:\nLine 3 is not the same\.\nThe file has: {5}"epsilon"\nold_string has: {3}"epsilom"/);
    // the same place twice, taken loosely: where
    writeFileSync(f, "a  =  1\nb\na = 1\n");
    assert.match((await call("edit_file", { path: f, old_string: "a = 1 ", new_string: "a = 2" })).text, /appears 2 times in .* \(taken loosely: spaces, curly quotes and the Unicode form\), at lines 1, 3\./);
  });

  it("finds old_string without the backslashes of markdown, where the file has none", async () => {
    const f = join(dir, "보고서_인증.md");
    const body = "# 보고서_인증_최종\n\n- [ ] `run_it` *now* ~/a\n1. C:\\logs\nlast\n";
    const escaped = "\\# 보고서\\_인증\\_최종\n\n\\- \\[ \\] \\`run_it\\` \\*now\\* \\~/a\n1\\. C:\\\\logs";
    writeFileSync(f, body);
    const r = await call("edit_file", { path: f, old_string: escaped, new_string: "one\ntwo" });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /^Changed 1 place in .*\. old_string was not in the file as written: it was found without its backslashes before signs such as/);
    assert.equal(readFileSync(f, "utf8"), "one\ntwo\nlast\n");

    // new_string has them too: neither written nor taken out, and the call written right goes through
    writeFileSync(f, body);
    const both = await call("edit_file", { path: f, old_string: "보고서\\_인증\\_최종", new_string: "보고서\\_인증\\_v2" });
    assert.equal(both.isError, true);
    assert.match(both.text, /"new_string" has such backslashes too\. Nothing was changed\./);
    assert.equal(readFileSync(f, "utf8"), body);
    assert.equal((await call("edit_file", { path: f, old_string: "보고서_인증_최종", new_string: "보고서\\_인증" })).isError, false);
    assert.match(readFileSync(f, "utf8"), /^# 보고서\\_인증\n/);

    // in several places: not taken, also not with replace_all
    writeFileSync(f, "a_b\na_b\n");
    for (const all of [false, true]) {
      const twice = await call("edit_file", { path: f, old_string: "a\\_b", new_string: "c", replace_all: all });
      assert.equal(twice.isError, true);
      assert.match(twice.text, /and so it appears 2 times\. Nothing was changed\./);
    }
    assert.equal(readFileSync(f, "utf8"), "a_b\na_b\n");

    // a file that has the backslashes is taken as written, and code's own are none of markdown's
    writeFileSync(f, "a\\_b a_b\n");
    await call("edit_file", { path: f, old_string: "a\\_b", new_string: "c" });
    assert.equal(readFileSync(f, "utf8"), "c a_b\n");
    writeFileSync(f, "x = 'n'\n");
    assert.match((await call("edit_file", { path: f, old_string: "x = '\\n'", new_string: "y" })).text, /is not in /);

    // loosely and with CRLF as well
    writeFileSync(f, "a_b  =  1\r\nc_d\r\n");
    const crlf = await call("edit_file", { path: f, old_string: "a\\_b = 1\nc\\_d", new_string: "x\ny" });
    assert.equal(crlf.isError, false, crlf.text);
    assert.equal(readFileSync(f, "utf8"), "x\r\ny\r\n");
  });

  it("says which lines old_string has too many or too few, and every place that differs", async () => {
    const f = join(dir, "parts.md");
    const section = ["#### Title", "", "- first item", "  - a detail of the first item, the longest line of them all", "- second item", "", "###### Next", "", "- third item"];
    const file = ["intro", "", ...section, "", "end"];
    writeFileSync(f, `${file.join("\n")}\n`);
    const why = async (old: string[]) => {
      const r = await call("edit_file", { path: f, old_string: old.join("\n"), new_string: "x" });
      assert.equal(r.isError, true, r.text);
      assert.equal(readFileSync(f, "utf8"), `${file.join("\n")}\n`);
      return r.text.slice(r.text.indexOf("The nearest place"), r.text.indexOf("\nCopy the file's text"));
    };
    const without = (k: number) => section.filter((_, i) => i !== k);
    const withLine = (k: number, line: string) => [...section.slice(0, k), line, ...section.slice(k)];
    // a line too few or too many above the line the two are matched by: the title is not said to differ
    assert.equal(await why(without(2)), 'The nearest place is lines 3-11. What differs:\nLine 5 of the file is not in old_string.\nThe file has:     "- first item"');
    assert.equal(await why(without(1)), 'The nearest place is lines 3-11. What differs:\nLine 4 of the file is not in old_string.\nThe file has:     ""');
    assert.equal(await why(withLine(3, "- made up")), 'The nearest place is lines 3-11. What differs:\nold_string has a line that the file does not have, before line 6 of the file.\nold_string has:   "- made up"');
    // and below it, several of them
    assert.equal(await why([...section.slice(0, 5), ...section.slice(7)]), 'The nearest place is lines 3-11. What differs:\nLines 9-10 of the file are not in old_string.\nThe file has:     "###### Next" ...');
    // every difference at once, in the order of the file; what is only taken loosely is none
    const both = section.map((l) => (l === "#### Title" ? "#### Titel" : l === "- second item" ? "- second  item" : l === "- third item" ? "- third thing" : l));
    assert.equal(
      await why([...both, "", "end"]),
      'The nearest place is lines 3-13. What differs:\nLine 3 is not the same.\nThe file has:     "#### Title"\nold_string has:   "#### Titel"\nLine 11 is not the same.\nThe file has:     "- third item"\nold_string has:   "- third thing"',
    );
    // past the end of the file
    assert.equal(await why(["- third item", "", "end", "more", "and more"]), "The nearest place is lines 11-13. What differs:\nold_string has 2 lines that the file does not have, after the last line of the file.\nold_string has:   \"more\" ...");
    // little in common: the first few only
    assert.match(await why([...["a", "b", "c", "d", "e"].map((c) => `- ${c} other`), section[3]]), /^The nearest place is around line 6, with more differences than these:\n(Line \d is not the same\.\n.*\n.*\n?){3}$/);
    // a long old_string is told to go in parts
    const long = Array.from({ length: 20 }, (_, i) => `line number ${i}`);
    writeFileSync(f, long.join("\n"));
    const r = await call("edit_file", { path: f, old_string: long.map((l, i) => (i === 7 ? "line" : l)).join("\n"), new_string: "x" });
    assert.match(r.text, /Line 8 is not the same\.[^]* old_string has 20 lines, and one wrong line is enough to fail: change the part in several calls/);
  });

  it("runs bash, whatever $SHELL and /bin/sh are", { skip: WIN && "cmd.exe on Windows" }, async () => {
    // all of these fail in dash (Debian's /bin/sh), and some in zsh
    const cases: [string, string][] = [
      ["[[ 1 == 1 ]] && echo ok", "ok"],
      ["echo $'a\\tb'", "a\tb"],
      ["echo -e 'x\\ty'", "x\ty"],
      ["echo {a,b}.txt", "a.txt b.txt"],
      ["cat <(echo hi)", "hi"],
      ["arr=(one two three); echo \"${arr[1]} ${#arr[@]}\"", "two 3"],
      // bash 3.2 too (macOS): nothing that came with bash 4
      ["s=hello; echo ${s/l/L} ${s:1:3}", "heLlo ell"],
      ["shopt -s extglob; echo ${BASH_VERSION%%.*} | grep -cE '^[0-9]+$'", "1"],
    ];
    for (const [command, out] of cases) {
      const r = await call("run_command", { command, cwd: dir });
      assert.equal(r.text, `exit code: 0\n--- stdout ---\n${out}`, command);
    }
  });

  it("passes every character of a command through JSON unchanged", { skip: WIN && "cmd.exe quotes differently" }, async () => {
    // what Gemini copies from a terminal: backslashes, quotes, $, backticks, newlines and tabs, non-ASCII
    const payloads = [
      String.raw`grep -E '\bfoo\b|\d+\s*\w' file.txt`,
      String.raw`sed 's/\(.*\)/[\1]/p'`,
      String.raw`printf 'a\tb\n' and echo $'line1\nline2'`,
      String.raw`C:\Users\new\table\file.txt and \\server\share`,
      String.raw`find . -name '*.log' -exec rm {} \;`,
      String.raw`say "hi" and 'bye' and \"escaped\"`,
      "$HOME $(whoami) `id` ${PATH} $1 $@ !! ^x^y",
      "a real\ttab, a real\nnewline\r\nand CRLF",
      "100% %s %d %%",
      "한글 ✓ 😀 é \\u00e9 \\x41 \u202e\u200b",
      `{"mcp_call": {"tool": "x", "arguments": {"q": "in \\"json\\""}}}`,
      "; && || | > < & * ? [a-z] # ~",
      "trailing backslash \\",
      "",
    ];
    const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
    for (const p of payloads) {
      const r = await call("run_command", { command: `printf '%s' ${quote(p)}`, cwd: dir });
      assert.equal(r.text, p ? `exit code: 0\n--- stdout ---\n${p}` : "exit code: 0\n(no output)", p);
    }
  });

  it("passes calls through to the stdio server", async () => {
    assert.equal((await call("up__add", { a: 2, b: 40 })).text, "42");
    const bad = await call("nope__x", {});
    assert.equal(bad.isError, true);
    assert.match(bad.text, /Unknown tool/);
  });
});

describe("hard cases", () => {
  it("answers when the shell exits, even if it left something running", async () => {
    const started = Date.now();
    const bg = node("setTimeout(function(){},5000)");
    const r = await call("run_command", { command: WIN ? `start /b "" ${bg} & echo started` : `${bg} & echo started`, timeout_seconds: 5 });
    assert.match(r.text, /^exit code: 0\n--- stdout ---\nstarted\r?$/);
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  });

  it("keeps multibyte output whole across pipe chunks", async () => {
    const r = await call("run_command", { command: node("process.stdout.write('한'.repeat(60000))") });
    assert.ok(!r.text.includes("�"));
    assert.equal((r.text.match(/한/g) ?? []).length, 60000);
  });

  it("stops with a command the processes that made a group of their own", { skip: WIN && "taskkill /T goes by the parent" }, async () => {
    const ctrl = new AbortController();
    const file = join(tmpdir(), `lmbs-own-group-${process.pid}`);
    // perl is on macOS and on every common Linux; the grandchild leaves the group of the command
    const run = callBuiltin("run_command", { command: `perl -MPOSIX -e 'if (!fork) { POSIX::setsid(); open(F, ">", "${file}"); print F $$; close F; sleep 60 } sleep 60'` }, tmpdir(), ctrl.signal);
    let pid = 0;
    for (let i = 0; i < 100 && !pid; i++) {
      await new Promise((r) => setTimeout(r, 50));
      pid = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
    }
    assert.ok(pid > 0);
    process.kill(pid, 0);
    ctrl.abort();
    assert.match(textOf(await run), /cancelled/);
    rmSync(file, { force: true });
    await new Promise((r) => setTimeout(r, 200));
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  });

  it("stops a command when the call is cancelled", async () => {
    const h = new Hub(config({ mcpServers: {} }));
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 300);
    const started = Date.now();
    const r = await h.callTool("run_command", { command: node("setTimeout(function(){},20000)") }, ctrl.signal);
    assert.equal(r.isError, true);
    assert.match(textOf(r), /cancelled/);
    assert.ok(Date.now() - started < 3000);
  });

  it("refuses to read a FIFO", { skip: WIN && "no FIFOs on Windows" }, async () => {
    const fifo = join(dir, "fifo");
    execFileSync("mkfifo", [fifo]);
    const r = await call("read_file", { path: fifo });
    assert.equal(r.isError, true);
    assert.match(r.text, /not a regular file/);
  });

  it("lists the built-in tools at once while a pass-through server hangs", async () => {
    // a server that never answers, but ends with its stdin
    const stuck = { command: process.execPath, args: ["-e", "process.stdin.resume().on('end', () => process.exit())"] };
    await withHub(
      config({ mcpServers: { stuck } }),
      (h) => {
        const started = Date.now();
        assert.deepEqual(
          h.listTools().map((t) => t.name),
          ["run_command", "read_file", "edit_file", ...(RUNS_BASH ? [] : ["write_file"]), "list_directory"],
        );
        assert.ok(Date.now() - started < 1000);
      },
      false,
    );
  });

  it("routes by the exact name when server names contain the separator", async () => {
    await withHub(config({ mcpServers: { a: upstream({ UP_PREFIX: "a:" }), a__b: upstream({ UP_PREFIX: "a__b:" }) } }), async (h) => {
      const names = h.listTools().map((t) => t.name);
      assert.ok(names.includes("a__add") && names.includes("a__b__add"), names.join(","));
      assert.equal(textOf(await h.callTool("a__b__add", { a: 1, b: 2 })), "a__b:3");
      assert.equal(textOf(await h.callTool("a__add", { a: 1, b: 2 })), "a:3");
    });
  });

  it("starts a pass-through server again after it died, keeping its tools listed", async () => {
    await withHub(config({ mcpServers: { d: upstream({ UP_DIE: "1" }) } }), async (h) => {
      assert.equal(textOf(await h.callTool("d__die", {})), "bye");
      await new Promise((r) => setTimeout(r, 400));
      assert.ok(
        h.listTools().some((t) => t.name === "d__add"),
        "still listed while it restarts",
      );
      assert.equal(textOf(await h.callTool("d__add", { a: 1, b: 2 })), "3");
    });
  });

  it("passes calls through to a Streamable HTTP server, with its headers", async () => {
    const remoteHub = new Hub(config({ tools: { shell: false, files: true }, mcpServers: {} }));
    const remote = await listen(remoteHub, { port: 0, token: "remote-token-0123456789" });
    const remoteUrl = `http://127.0.0.1:${(remote.address() as AddressInfo).port}/mcp`;
    const h = new Hub(
      config({
        mcpServers: {
          remote: { url: remoteUrl, headers: { Authorization: "Bearer remote-token-0123456789" } },
          wrong: { url: remoteUrl, headers: { Authorization: "Bearer nope" } },
        },
      }),
    );
    try {
      await h.start();
      assert.ok(h.listTools().some((t) => t.name === "remote__read_file"));
      assert.equal(textOf(await h.callTool("remote__read_file", { path: join(dir, "hello.txt"), limit: 1 })), "[lines 1-1 of 3]\n1\tline1");
      const wrong = h.notRunning().find((s) => s.name === "wrong");
      assert.match(wrong?.error ?? "", /Missing or wrong token/);
    } finally {
      await h.close();
      remote.closeAllConnections();
      remote.close();
    }
  });

  it("connects again to a Streamable HTTP server that was restarted and no longer knows the session", async () => {
    for (const unknown of [404, 400]) {
      const sessions = new Map<string, StreamableHTTPServerTransport>();
      const remote = createServer((req, res) => {
        void (async () => {
          const id = req.headers["mcp-session-id"];
          let transport = sessions.get(String(id));
          if (!transport) {
            if (id) return void res.writeHead(unknown).end("no such session");
            const made = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, onsessioninitialized: (s) => void sessions.set(s, made) });
            const server = new McpServer({ name: "remote", version: "1.0.0" });
            server.registerTool("hi", {}, () => ({ content: [{ type: "text", text: "hello" }] }));
            await server.connect(made);
            transport = made;
          }
          await transport.handleRequest(req, res);
        })();
      });
      await new Promise<void>((r) => remote.listen(0, "127.0.0.1", r));
      try {
        await withHub(config({ mcpServers: { remote: { url: `http://127.0.0.1:${(remote.address() as AddressInfo).port}/mcp` } } }), async (h) => {
          assert.equal(textOf(await h.callTool("remote__hi", {})), "hello");
          sessions.clear();
          assert.match(textOf(await h.callTool("remote__hi", {})), /no such session/);
          await new Promise((r) => setTimeout(r, 400));
          assert.equal(textOf(await h.callTool("remote__hi", {})), "hello", String(unknown));
        });
      } finally {
        remote.closeAllConnections();
        remote.close();
      }
    }
  });
});

describe("the log", () => {
  it("writes lines with the time to the millisecond and the level, at once", () => {
    const out: string[] = [];
    const log = consoleLogger((t) => out.push(t));
    log.info("a");
    log.warn("b");
    log.error("c");
    assert.equal(out.length, 3);
    assert.match(out[0], /^\d\d:\d\d:\d\d\.\d{3} INFO  a\n$/);
    assert.match(out[1], /^\d\d:\d\d:\d\d\.\d{3} WARN  b\n$/);
    assert.match(out[2], /^\d\d:\d\d:\d\d\.\d{3} ERROR c\n$/);
    assert.equal(stamp(new Date(2026, 0, 2, 3, 4, 5, 6)), "03:04:05.006");
    // long arguments show their start and length; a line holds no control characters
    assert.equal(short({ content: "x".repeat(500), n: 1 }), `{"content":"${"x".repeat(120)}…(500 chars)","n":1}`);
    assert.equal(oneLine("a\n\tb\u001b[2J\u202ec  "), "a b [2J c");
    // megabytes give what their start gives: only the start is looked at
    assert.equal(oneLine(`${" \n".repeat(2000)}a  b${"x".repeat(4_000_000)}`, 10), "a bxxxx...");
    assert.equal(oneLine(`a${" ".repeat(4_000_000)}b`, 200), "a b");
    assert.equal(oneLine(" ".repeat(4_000_000), 200), "");
  });

  it("says what came, each step, and what went back, under the number of the request", async () => {
    const { log, lines } = capture();
    const server = await listen(hub, { port: 0, token: TOKEN, log });
    const to = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const auth = { authorization: `Bearer ${TOKEN}` };
    const post = (body: string, signal?: AbortSignal) =>
      fetch(to, { method: "POST", headers: { ...auth, "content-type": "application/json", accept: "application/json, text/event-stream" }, body, signal });
    const rpc = (method: string, params: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    const of = (n: number) => lines.filter((l) => l.includes(` #${n} `)).map((l) => l.replace(/\d+ ms/g, "N ms"));
    try {
      const file = join(dir, "hello.txt");
      const body = rpc("tools/call", { name: "read_file", arguments: { path: file } });
      assert.equal((await post(body)).status, 200);
      const one = of(1);
      assert.equal(one.length, 4, one.join("\n"));
      assert.deepEqual(one.slice(0, 3), [
        `INFO #1 ← tools/call read_file {"path":${JSON.stringify(file)}} · ${Buffer.byteLength(body)} bytes from 127.0.0.1`,
        `INFO #1 reading ${file}`,
        "INFO #1 read_file done (N ms): 23 characters: 1 line1 2 line2 3 line3",
      ]);
      assert.match(one[3] ?? "", /^INFO #1 → HTTP 200, \d+ bytes, N ms$/);

      // what goes wrong is an error at once: a failed tool, a body that is not JSON, a method that is not there
      await post(rpc("tools/call", { name: "read_file", arguments: {} }));
      assert.match(of(2).join("\n"), /ERROR #2 read_file failed \(N ms\): "path" must be a string; it was nothing\./);
      assert.equal((await post("{not json")).status, 400);
      assert.match(of(3)[0] ?? "", /^ERROR #3 the body is not JSON \(.*\): \{not json$/);
      await post(rpc("no/such", {}));
      assert.match(of(4).at(-1) ?? "", /^ERROR #4 → HTTP 200, \d+ bytes, N ms: JSON-RPC error -32601 Method not found$/);
      await fetch(to, { method: "POST", headers: { authorization: "Bearer wrong" }, body: "x" });
      assert.match(of(5)[0] ?? "", /^WARN #5 refused POST \/mcp from 127\.0\.0\.1 \(origin none\): Missing or wrong token$/);

      // a name, an origin and a broken body cannot make lines of their own, nor act on the terminal
      await post(rpc("tools/call", { name: "x\nfake\u001b[2J", arguments: {} }));
      await post("\n\u001b[2J");
      await fetch(to, { method: "POST", headers: { origin: "http://\u009b2J" }, body: "x" });
      assert.match(of(6).join("\n"), /ERROR #6 x fake \[2J failed/);
      assert.equal(lines.filter((l) => l.search(UNSAFE) >= 0 || !/^(INFO|WARN|ERROR) #/.test(l)).join("\n"), "");
      assert.match(of(8)[0] ?? "", /origin http:\/\/ 2J\): Origin not allowed$/);

      // the extension gives up while a command runs: the command is stopped, and the reply had nowhere to go
      const ctrl = new AbortController();
      const long = post(rpc("tools/call", { name: "run_command", arguments: { command: node("setTimeout(function(){},10000)") } }), ctrl.signal);
      setTimeout(() => ctrl.abort(), 500);
      await assert.rejects(long);
      const until = Date.now() + 5000;
      while (!of(9).some((l) => l.includes("run_command failed")) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      const nine = of(9).join("\n");
      assert.match(nine, /ERROR #9 the connection closed after N ms, before the reply was sent/);
      assert.match(nine, /WARN #9 run_command: the extension gave up on the call or closed the connection after N ms; it is stopped/);
      assert.match(nine, /WARN #9 cancelled: stopping process/);
      assert.match(nine, /ERROR #9 run_command failed \(N ms\): Stopped: the call was cancelled/);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("HTTP", () => {
  const post = (headers: Record<string, string>, body: string | Buffer = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), signal?: AbortSignal) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body, signal });
  const auth = { authorization: `Bearer ${TOKEN}` };

  it("refuses a request without the right token", async () => {
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ authorization: "Bearer wrong" })).status, 401);
    await assert.rejects(connect("wrong"));
  });

  it("refuses web pages' origins, even with the token", async () => {
    assert.equal((await post({ ...auth, origin: "https://evil.example" })).status, 403);
    assert.equal((await post({ ...auth, origin: "null" })).status, 403);
  });

  it("takes a request whatever address it came to (a forwarded port, another computer), with the token only", async () => {
    // every address of the computer, not the loopback one alone
    assert.match((http.address() as AddressInfo).address, /^(::|0\.0\.0\.0)$/);
    const port = new URL(url).port;
    const to = (headers: Record<string, string>) =>
      new Promise<number>((resolve) => {
        const req = request(
          { host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { host: `192.168.56.1:${port}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
      });
    assert.equal(await to(auth), 200);
    assert.equal(await to({}), 401);
    assert.equal(await to({ ...auth, origin: `http://192.168.56.1:${port}` }), 403);
  });

  it("answers bad bodies, other methods and paths", async () => {
    assert.equal((await post(auth, "{not json")).status, 400);
    assert.equal((await post(auth, Buffer.alloc(9 * 1024 * 1024, 32))).status, 413);
    assert.equal((await fetch(url, { headers: auth })).status, 405);
    assert.equal((await fetch(url.replace("/mcp", "/other"))).status, 404);
    const home = await fetch(url.replace("/mcp", "/"));
    assert.equal(home.status, 200);
    assert.match(await home.text(), /is running/);
  });

  it("takes JSON written by hand, with every kind of escape", { skip: WIN && "cmd.exe quotes differently" }, async () => {
    // the body as text, not JSON.stringify: \\ \" \/ \t \n and \u escapes, a surrogate pair, raw UTF-8
    const command = String.raw`printf '%s|' 'a\\b' 'q\"q' 'x\/y' $'t\\tn' 'u\tv' 'l1\nl2' '\u00e9\ud83d\ude00' '한'`;
    const body = `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"run_command","arguments":{"command":"${command}"}}}`;
    const res = await post(auth, body);
    assert.equal(res.status, 200);
    const raw = await res.text();
    const json = raw.includes("data:") ? raw.split("\n").find((l) => l.startsWith("data:"))?.slice(5) : raw;
    const result = (JSON.parse(json ?? "") as { result: CallToolResult }).result;
    assert.equal(textOf(result), 'exit code: 0\n--- stdout ---\na\\b|q"q|x/y|t\tn|u\tv|l1\nl2|é😀|한|');
  });

  it("accepts the extension's origin", async () => {
    assert.equal((await post({ ...auth, origin: "chrome-extension://abcdefghijklmnop" })).status, 200);
  });

  it("appends the extension's performance log to its file, with the same checks", async () => {
    const file = join(dir, "perf.log");
    const server = await listen(hub, { port: 0, token: TOKEN, perfLog: file });
    try {
      const to = `http://127.0.0.1:${(server.address() as AddressInfo).port}/perf`;
      const send = (headers: Record<string, string>, body: string) => fetch(to, { method: "POST", headers: { "content-type": "text/plain; charset=utf-8", ...headers }, body });
      assert.equal((await send({}, "x")).status, 401);
      assert.equal((await send({ ...auth, origin: "https://evil.example" }, "x")).status, 403);
      assert.equal((await fetch(to, { headers: auth })).status, 405);
      assert.equal(existsSync(file), false);
      const r = await send({ ...auth, origin: "chrome-extension://abcdefghijklmnop" }, "one\ntwo\u001b[2J\u202ethree\r\n\n");
      assert.equal(r.status, 200);
      assert.equal(await r.text(), file, "it says where the file is");
      assert.equal((await send(auth, "four")).status, 200);
      assert.equal(readFileSync(file, "utf8"), "one\ntwo [2J three\nfour\n");
      if (!WIN) assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal((await send(auth, "x".repeat(70 * 1024))).status, 413);
      assert.equal(readFileSync(file, "utf8").split("\n").length, 4, "nothing of a refused body was written");
      // a sender that gives up in the middle of its body does not bring the server down
      await new Promise<void>((resolve) => {
        const req = request({ host: "127.0.0.1", port: new URL(to).port, path: "/perf", method: "POST", headers: { ...auth, "content-length": "50000" } });
        req.on("error", () => resolve());
        req.write("half a body");
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 100);
      });
      await new Promise((r) => setTimeout(r, 100));
      assert.equal((await send(auth, "five")).status, 200);
    } finally {
      server.closeAllConnections();
      server.close();
    }
    // a server started without a file has no /perf
    assert.equal((await fetch(url.replace("/mcp", "/perf"), { method: "POST", headers: auth, body: "x" })).status, 404);
  });

  it("moves a full performance log aside, and keeps lines short", () => {
    const file = join(dir, "perf-full.log");
    appendPerf(file, ["a".repeat(100)], 50);
    appendPerf(file, ["b"], 50);
    assert.equal(readFileSync(`${file}.1`, "utf8"), `${"a".repeat(100)}\n`);
    assert.equal(readFileSync(file, "utf8"), "b\n");
    assert.deepEqual(cleanLines(`${"c".repeat(3000)}\n  \n`), ["c".repeat(2000)]);
    assert.equal(cleanLines("x\n".repeat(600)).length, 500);
  });

  it("stops a command when the extension drops the request", async () => {
    const marker = join(dir, "marker.txt");
    const js = `setTimeout(function(){require('fs').writeFileSync(process.argv[1],'x')},1500)`;
    const ctrl = new AbortController();
    const req = post(auth, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_command", arguments: { command: `${node(js)} "${marker}"` } } }), ctrl.signal);
    setTimeout(() => ctrl.abort(), 300);
    await assert.rejects(req);
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(existsSync(marker), false, "the command was stopped before it wrote");
  });
});

describe("config file", () => {
  const cfg = (name: string, content?: unknown) => {
    const p = join(dir, "cfg", name);
    mkdirSync(join(dir, "cfg"), { recursive: true });
    if (content !== undefined) writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content));
    return p;
  };

  it("is created with a token, readable only by the user, and kept", () => {
    const path = cfg("new.json");
    const a = loadConfig(path);
    assert.equal(a.created, true);
    assert.ok(a.config.token.length >= 24);
    if (!WIN) assert.equal(statSync(path).mode & 0o777, 0o600);
    const b = loadConfig(path);
    assert.equal(b.created, false);
    assert.equal(b.config.token, a.config.token);
    assert.notEqual(loadConfig(path, { newToken: true }).config.token, a.config.token);
  });

  it("keeps keys it does not know, and is not rewritten when nothing changed", () => {
    const path = cfg("keep.json", { $schema: "x", note: "mine", token: "a-token-of-enough-length", port: 8000 });
    const before = readFileSync(path, "utf8");
    assert.equal(loadConfig(path).config.port, 8000);
    assert.equal(readFileSync(path, "utf8"), before, "untouched");
    loadConfig(path, { newToken: true });
    const after = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    assert.equal(after.note, "mine");
    assert.equal(after.$schema, "x");
    assert.equal(after.port, 8000);
  });

  it("replaces a short token, and closes a file others can read", { skip: WIN && "no file modes on Windows" }, () => {
    const path = cfg("short.json", { token: "short" });
    chmodSync(path, 0o644);
    const t = loadConfig(path).config.token;
    assert.ok(t.length >= 24);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const open = cfg("open.json", { token: "a-token-of-enough-length" });
    chmodSync(open, 0o644);
    loadConfig(open);
    assert.equal(statSync(open).mode & 0o777, 0o600);
  });

  it("says what is wrong instead of guessing", () => {
    const wrong = (content: unknown, msg: RegExp) => assert.throws(() => loadConfig(cfg("bad.json", content)), msg);
    wrong("{not json", /Cannot read .*bad\.json/);
    wrong([], /one JSON object/);
    wrong({ port: "8000" }, /"port" must be a number from 1 to 65535, not "8000"/);
    wrong({ port: 0 }, /"port" must be a number/);
    wrong({ tools: { shell: "yes" } }, /"tools\.shell" must be true or false/);
    wrong({ mcpServers: [] }, /"mcpServers" must be an object/);
    wrong({ mcpServers: { x: null } }, /"mcpServers\.x" must be an object/);
    wrong({ mcpServers: { x: { args: [] } } }, /"mcpServers\.x" needs "command"/);
    wrong({ mcpServers: { x: { command: "a", args: "b" } } }, /"mcpServers\.x\.args" must be a list of strings/);
  });
});

describe("command line", () => {
  const CLI = join(import.meta.dirname, "cli.ts");
  const run = (args: string[]) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const p = spawn(process.execPath, [CLI, ...args]);
      let out = "";
      let err = "";
      p.stdout.on("data", (c: Buffer) => (out += c.toString()));
      p.stderr.on("data", (c: Buffer) => (err += c.toString()));
      p.on("close", (code) => resolve({ code, out, err }));
    });
  const path = join(dir, "cli", "config.json");
  /** What goes where: an address for the extension, another for an AI in the terminal, each under its own title. */
  const assertRoles = (out: string, port: number, token: string) => {
    const [first, second] = [out.indexOf("1. The AI of the chat page (Gemini) uses this computer\n"), out.indexOf("\n2. An AI in the terminal (Claude Code) asks the chat page\n")];
    assert.ok(first >= 0 && second > first, out);
    const chat = out.slice(first, second);
    const terminal = out.slice(second);
    assert.ok(chat.includes(`\n   URL:    http://127.0.0.1:${port}/mcp\n`), out);
    assert.ok(!chat.includes("/ask"), out);
    assert.ok(terminal.includes(`\n   claude mcp add --transport http web-chat http://127.0.0.1:${port}/ask --header "Authorization: Bearer ${token}"\n`), out);
    assert.ok(terminal.includes(`\n   URL:    http://127.0.0.1:${port}/ask\n   Header: Authorization: Bearer ${token}\n   Tools:  chat_send, chat_status, chat_read, chat_stop\n`), out);
    assert.ok(!terminal.includes("/mcp"), out);
    // the extension uses it by itself: nobody enters it
    assert.ok(!out.includes("/answer"), out);
  };

  it("prints its version and help", async () => {
    assert.equal((await run(["--version"])).out.trim(), VERSION);
    assert.match((await run(["--help"])).out, /Usage:[\s\S]*perf-log/);
  });

  it("shows the performance log, or how to fill it", async () => {
    const perf = join(dir, "cli", "perf.log");
    mkdirSync(join(dir, "cli"), { recursive: true });
    assert.match((await run(["perf-log", "--config", path])).out, /Nothing in .*perf\.log yet\. Turn on "Write the performance log"/);
    writeFileSync(perf, "a line\n");
    assert.equal((await run(["perf-log", "--config", path])).out, "a line\n");
    rmSync(perf);
  });

  it("shows the addresses and the token of the config, for the extension and for an AI in the terminal", async () => {
    const r = await run(["token", "--config", path]);
    const saved = JSON.parse(readFileSync(path, "utf8")) as { token: string };
    assertRoles(r.out, 7341, saved.token);
    assert.ok(r.out.includes(`\n   Token:  ${saved.token}\n`), r.out);
    // a server started with --port
    assertRoles((await run(["token", "--config", path, "--port", "47123"])).out, 47123, saved.token);
  });

  it("keeps its config in a folder of its own name when no --config is given", () => {
    const home = join(dir, "config-home");
    // the default folder is under XDG_CONFIG_HOME, and under APPDATA on Windows
    const out = execFileSync(process.execPath, [CLI, "token"], { env: { ...process.env, XDG_CONFIG_HOME: home, APPDATA: home }, encoding: "utf8" });
    const saved = JSON.parse(readFileSync(join(home, "local-mcp-bridge-server", "config.json"), "utf8")) as { token: string };
    assertRoles(out, 7341, saved.token);
  });

  it("does not start without --home and --instructions: it says how to, with the help, and exits with code 2", async () => {
    const own = ["--home", dir, "--instructions", "GEMINI.md"];
    for (const args of [[], ["--home", dir], ["--instructions", "GEMINI.md"], ["--port", "47124"]]) {
      const r = await run([...args, "--config", path]);
      assert.equal(r.code, 2, args.join(" "));
      assert.equal(r.out, "");
      assert.ok(r.err.startsWith("local-mcp-bridge-server: the server starts only with --home and --instructions, "), r.err);
      assert.ok(r.err.includes("\n  local-mcp-bridge-server --home .gemini --instructions GEMINI.md\n"), r.err);
      assert.match(r.err, /\nUsage:\n[\s\S]*\nNeeded to start the server:\n {2}--home <folder>/);
    }
    // the other commands need neither
    assert.equal((await run(["token", "--config", path])).code, 0);
    assert.equal((await run(["--help"])).code, 0);
    // given, but wrong
    for (const [args, msg] of [
      [["--home", join(dir, "no-such-folder"), "--instructions", "GEMINI.md"], `--home ${join(dir, "no-such-folder")}: there is no folder ${join(dir, "no-such-folder")}`],
      [["--home", dir, "--instructions", "docs/GEMINI.md"], '--instructions takes the name of a file, as GEMINI.md, not "docs/GEMINI.md"'],
      [[...own.slice(0, 2), "--instructions", ""], '--instructions takes the name of a file, as GEMINI.md, not ""'],
      [[...own, "--hooks", join(dir, "no-hooks")], `--hooks ${join(dir, "no-hooks")}: there is no file or folder ${join(dir, "no-hooks")}`],
    ] as const) {
      const r = await run([...args, "--config", path]);
      assert.equal(r.code, 1, args.join(" "));
      assert.equal(r.err, `local-mcp-bridge-server: ${msg}\n`);
    }
  });

  it("refuses bad input with a message and exit code 1", async () => {
    for (const [args, msg] of [
      [["--port", "abc"], /--port must be a number from 1 to 65535, not abc/],
      [["--port", "0"], /--port must be a number/],
      [["frobnicate"], /Unknown command: frobnicate/],
      [["--frobnicate"], /Unknown option '--frobnicate'/],
    ] as const) {
      const r = await run([...args, "--home", dir, "--instructions", "GEMINI.md", "--config", path]);
      assert.equal(r.code, 1, args.join(" "));
      assert.match(r.err, msg);
    }
  });

  it("serves on the given port without saving it, also with a new token; --home is in the home folder", async () => {
    const before = JSON.parse(readFileSync(path, "utf8")) as { port: number; token: string };
    // started in a folder of its own: that is its working folder
    const work = realpathSync(join(dir, "cli"));
    // the home folder of the tests: --home .gemini is the .gemini in it
    const home = realpathSync(dir);
    for (const [where, name] of [
      [join(home, ".gemini", "skills", "mine"), "mine"],
      [join(home, ".gemini", "skills", "both"), "both"],
      [join(work, ".gemini", "skills", "both"), "both"],
    ]) {
      mkdirSync(where, { recursive: true });
      writeFileSync(join(where, "SKILL.md"), `---\nname: ${name}\ndescription: A skill.\n---\n`);
    }
    writeFileSync(join(home, ".gemini", "GEMINI.md"), "Mine.\n");
    // --hooks: a relative path is in the working folder
    mkdirSync(join(work, "hooks"));
    writeFileSync(join(work, "hooks", "guard.sh"), "exit 0\n");
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const p = spawn(process.execPath, [CLI, "--home", ".gemini", "--instructions", "GEMINI.md", "--hooks", "hooks", "--config", path, "--port", "47123", "--new-token"], { cwd: work, env });
    const out = await new Promise<string>((resolve) => {
      let s = "";
      p.stdout.on("data", (c: Buffer) => {
        s += c.toString();
        if (s.includes("Hooks:")) resolve(s);
      });
      // stopped on its own: what it said, for the asserts below
      p.on("close", () => resolve(s));
    });
    p.kill("SIGINT");
    await new Promise((r) => (p.exitCode === null ? p.on("close", r) : r(null)));
    rmSync(join(home, ".gemini"), { recursive: true });
    rmSync(join(work, ".gemini"), { recursive: true });
    rmSync(join(work, "hooks"), { recursive: true });
    assert.ok(out.includes(`\n   Hooks:  ${join(work, "hooks")} (1 file in it now: the AI is told to keep them, as they are at the start of each conversation; nothing runs them)\n`), out);
    // no terminal: no token, anywhere, but the command that shows it for this port and config
    assertRoles(out, 47123, "<token>");
    assert.ok(out.includes(`\n   Token:  (not printed here; run: local-mcp-bridge-server token --port 47123 --config "${path}")\n   Tools:  run_command, `), out);
    assert.ok(out.includes(`Folder: ${work} (the working folder`), out);
    assert.ok(out.includes(`\n   Home:   ${join(home, ".gemini")} (the AI's own folder; its instruction file: GEMINI.md)\n`), out);
    assert.ok(out.includes(`\n   Told:   ${join(home, ".gemini", "GEMINI.md")} (go to the AI, with what they import)\n`), out);
    // the project's "both" comes first: one of the AI's own is left
    assert.ok(out.includes(`\n   Skills: 1 in ${join(home, ".gemini", "skills")}, 1 in ${join(work, ".gemini", "skills")} (their names and descriptions go to the AI)\n`), out);
    const after = JSON.parse(readFileSync(path, "utf8")) as { port: number; token: string };
    assert.equal(after.port, before.port);
    assert.notEqual(after.token, before.token);
    assert.ok(!out.includes(after.token) && !out.includes(before.token), "the token is in what goes to a file or a pipe");
  });

  it("answers an agent that waits for a chat when it is stopped, and does not leave its call to run out", { skip: WIN && "no signals on Windows" }, async () => {
    const p = spawn(process.execPath, [CLI, "--home", dir, "--instructions", "GEMINI.md", "--config", path, "--port", "47126"], { cwd: dir });
    const ended = new Promise<number | null>((r) => p.on("close", r));
    await new Promise<void>((r) => p.stdout.on("data", (c: Buffer) => c.toString().includes("Hooks:") && r()));
    const { token } = JSON.parse(readFileSync(path, "utf8")) as { token: string };
    const page = await connect(token, "http://127.0.0.1:47126/answer");
    const waits = page.callTool({ name: "wait_for_message", arguments: { chat: "a", state: "ready" } }) as Promise<CallToolResult>;
    const agent = await connect(token, "http://127.0.0.1:47126/ask");
    const text = async (r: unknown) => ((await r) as CallToolResult).content.map((x) => (x.type === "text" ? x.text : "")).join("\n");
    let sent = "";
    for (let i = 0; !sent.startsWith("Message") && i < 100; i++) sent = await text(agent.callTool({ name: "chat_send", arguments: { message: "hi" } }));
    const id = sent.split(" ")[1];
    await waits;
    void page.callTool({ name: "wait_for_message", arguments: { chat: "a", state: "answering", working_on: id } }).catch(() => undefined);
    const status = text(agent.callTool({ name: "chat_status", arguments: { id, wait_seconds: 300 } }, undefined, { timeout: 5000 }));
    await new Promise((r) => setTimeout(r, 200));
    const began = Date.now();
    p.kill("SIGTERM");
    assert.match(await status, /^state: writing\n[^]*being stopped now[^]*same id/);
    assert.equal(await ended, 0);
    assert.ok(Date.now() - began < 2500, `it took ${Date.now() - began} ms`);
    await agent.close();
    await page.close();
  });

  it("stops the commands that run when it is stopped, also by its window being closed", { skip: WIN && "no signals on Windows" }, async () => {
    for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const) {
      const p = spawn(process.execPath, [CLI, "--home", dir, "--instructions", "GEMINI.md", "--config", path, "--port", "47125"], { cwd: dir });
      const ended = new Promise<number | null>((r) => p.on("close", r));
      await new Promise<void>((r) => p.stdout.on("data", (c: Buffer) => c.toString().includes("Hooks:") && r()));
      const { token } = JSON.parse(readFileSync(path, "utf8")) as { token: string };
      const pidFile = join(dir, `pid-${signal}`);
      const c = await connect(token, "http://127.0.0.1:47125/mcp");
      const answer = c.callTool({ name: "run_command", arguments: { command: `echo $$ > ${pidFile}.new; mv ${pidFile}.new ${pidFile}; sleep 600; true` } }) as Promise<CallToolResult>;
      while (!existsSync(pidFile)) await new Promise((r) => setTimeout(r, 20));
      const pid = Number(readFileSync(pidFile, "utf8"));
      process.kill(pid, 0);
      p.kill(signal);
      assert.equal(await ended, 0, signal);
      assert.match(textOf(await answer), /^Stopped before its end: this MCP server was stopped/);
      await c.close();
      assert.throws(() => process.kill(pid, 0), signal);
    }
  });
});
