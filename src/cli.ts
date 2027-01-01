// local-mcp-bridge-server: the local MCP server that the Gemini MCP Bridge extension talks to.

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { stopAllCommands } from "./builtin.ts";
import { ASK_PATH, Chats, NEW_CHAT_VERSION, READ_TOOL, SEND_TOOL, STATUS_TOOL, STOP_TOOL, STOP_VERSION } from "./chats.ts";
import { defaultConfigPath, loadConfig, validPort } from "./config.ts";
import { listen } from "./http.ts";
import { hooksLine, hooksPath } from "./hooks.ts";
import { Hub } from "./hub.ts";
import { consoleLogger, message, stackOf } from "./log.ts";
import { instructionFilesThere, instructionName, ownFolder, type Own } from "./memory.ts";
import { NAME, VERSION } from "./name.ts";
import { perfLogPath, showPerf } from "./perf.ts";
import { skillFolders, skillsThere } from "./skills.ts";
import { workspaceFiles } from "./workspace.ts";

/** What is answered while the server stops has this long to go out. */
const LAST_ANSWERS_MS = 300;
const FOR_GEMINI = `${NAME} --home .gemini --instructions GEMINI.md`;

const HELP = `${NAME} ${VERSION}: your computer's tools for chats on the web, through the Gemini MCP Bridge extension

Usage:
  ${NAME} --home <folder> --instructions <name> [options]   Start the server
  ${NAME} token [--port <n>] [--config <file>]
                                        Show again what to enter where: in the extension, and in an AI agent
                                        on the command line that asks the chat
  ${NAME} perf-log [--config <file>]    Show the extension's performance log (an option of the extension)

For Gemini:
  ${FOR_GEMINI}

Needed to start the server:
  --home <folder>  The AI's own folder, as .gemini: its instruction file, and its skills in skills/<name>/SKILL.md.
                   A relative path is in your home folder (.gemini is ${join(homedir(), ".gemini")}). The project's
                   are the folder of the same name in the working folder (.gemini/skills)
  --instructions <name>
                   The name of the AI's instruction file, as GEMINI.md: the one in the AI's own folder and the one
                   in the working folder go to the AI, with what they import

Options:
  --port <n>       Port (default: from the config, 7341)
  --config <file>  Config file (default: ${defaultConfigPath()})
  --no-shell       Without the run_command tool
  --no-files       Without read_file, edit_file, list_directory (and write_file, there without bash or the shell)
  --no-instruction-files
                   Without the AI's instruction files and the names and descriptions of its skills in what it is
                   told, only where they are (they are not sent with --no-files either)
  --no-file-list   Without the names of the files in the working folder in what the AI is told at the start
                   of a conversation (never sent for the home folder or one that holds it; nor with --no-shell and
                   --no-files)
  --hooks <file or folder>
                   Hooks the AI must keep: the file, or the files of the folder, go to it as they are at the start
                   of each conversation, with the rule that they hold for each of its tool calls, as if they ran,
                   and that it makes no call they would block. Nothing runs them. A relative path is in the
                   working folder
  --new-token      Make a new token (the extension then needs the new one)
  -h, --help       This text
  -v, --version    The version

Two addresses, one token: the extension takes http://127.0.0.1:<port>/mcp. An AI agent on the command line that
asks the chat (Claude Code) takes http://127.0.0.1:<port>${ASK_PATH}, as an MCP server of type HTTP. The first lines the
server prints, and "token", have both ready to copy.

While it runs, it writes each request to stdout as it comes: the call and its arguments, each step of the
work, and the reply; WARN and ERROR lines when something goes wrong.

The config file also lists MCP servers to pass through, in the usual "mcpServers" shape:
  "mcpServers": { "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] } }
`;

/** Said when --home or --instructions is not given: the server does not start without them. */
const NEEDED = `${NAME}: the server starts only with --home and --instructions, the AI's own folder and the name of
its instruction file. For Gemini:

  ${FOR_GEMINI}

`;

function port(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const p = Number(value);
  if (!validPort(p)) throw new Error(`--port must be a number from 1 to 65535, not ${value}`);
  return p;
}

/** The command that shows the token of this server: with its config file and its port, where they are not the usual ones. */
function tokenCommand(config: string | undefined, port: number | undefined): string {
  return [NAME, "token", ...(port ? [`--port ${port}`] : []), ...(config ? [`--config "${config}"`] : [])].join(" ");
}

/**
 * Who enters what where, one part for each of the two sides that connect: each has an address of its own, and the
 * titles alone say which is whose. Without `token`, how to see it (`again`) stands in its place.
 */
function roles(port: number, token: string | undefined, { again, tools }: { again?: string; tools?: string[] } = {}): string[] {
  const at = `http://127.0.0.1:${port}`;
  const bearer = `Authorization: Bearer ${token ?? "<token>"}`;
  return [
    "1. The AI of the chat page (Gemini) uses this computer",
    "   In Chrome, right-click the Gemini MCP Bridge icon > Options, and enter:",
    `   URL:    ${at}/mcp`,
    `   Token:  ${token ?? `(not printed here; run: ${again})`}`,
    ...(tools ?? []),
    "",
    "2. An AI in the terminal (Claude Code) asks the chat page",
    "   For Claude Code, run this in your project's folder:",
    "",
    `   claude mcp add --transport http web-chat ${at}${ASK_PATH} --header "${bearer}"`,
    "",
    "   For another MCP client, add a server of type HTTP:",
    `   URL:    ${at}${ASK_PATH}`,
    `   Header: ${bearer}`,
    `   Tools:  ${[SEND_TOOL, STATUS_TOOL, READ_TOOL, STOP_TOOL].join(", ")}`,
    `   Needs:  the extension 0.15.0 or later (to open a new chat ${NEW_CHAT_VERSION}, to stop ${STOP_VERSION}),`,
    '           and in the chat\'s tab, under its corner button, "Let programs on',
    '           this computer write here" on',
    "",
    "From another computer, or through a forwarded port: the same with that address and port.",
  ];
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      home: { type: "string" },
      instructions: { type: "string" },
      port: { type: "string" },
      config: { type: "string" },
      "no-shell": { type: "boolean" },
      "no-files": { type: "boolean" },
      "no-instruction-files": { type: "boolean" },
      "no-file-list": { type: "boolean" },
      hooks: { type: "string" },
      "new-token": { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
    strict: true,
  });
  const command = positionals[0] ?? "serve";
  if (values.help) return void process.stdout.write(HELP);
  if (values.version) return void process.stdout.write(`${VERSION}\n`);
  const path = values.config ? resolve(values.config) : defaultConfigPath();
  if (command === "perf-log") return void process.stdout.write(showPerf(perfLogPath(path)));

  if (command === "token") {
    const { config } = loadConfig(path);
    return void process.stdout.write(`${roles(port(values.port, config.port), config.token).join("\n")}\n`);
  }
  if (command !== "serve") throw new Error(`Unknown command: ${command}. See ${NAME} --help`);
  // no default: what the AI is told of its own folder is always the one asked for
  if (values.home === undefined || values.instructions === undefined) {
    process.stderr.write(NEEDED + HELP);
    process.exit(2);
  }
  const own: Own = { dir: ownFolder(values.home), file: instructionName(values.instructions) };
  // the folder npx was started in: commands start there, and relative paths ($HOME stays the home folder)
  const work = process.cwd();
  const hooks = values.hooks === undefined ? undefined : hooksPath(values.hooks, work);

  const { config, created } = loadConfig(path, { newToken: values["new-token"] });
  const listenPort = port(values.port, config.port);
  const tools = { shell: config.tools.shell && !values["no-shell"], files: config.tools.files && !values["no-files"] };
  const log = consoleLogger();
  // a console closed under the server: the server goes on without its log
  process.stdout.on("error", () => undefined);
  // a mistake of the server's own is said at once; one request's failure never ends the server (http.ts)
  process.on("unhandledRejection", (e) => log.error(`unexpected failure: ${stackOf(e)}`));
  process.on("uncaughtExceptionMonitor", (e) => {
    log.error(`the server stops on an error of its own: ${e.stack ?? e.message}`);
    stopAllCommands();
  });
  const hub = new Hub({ ...config, tools }, log, work, { own, instructionFiles: !values["no-instruction-files"], fileList: !values["no-file-list"], hooks });
  const chats = new Chats(log);
  // the port first: a second instance learns at once that it is taken
  const perfLog = perfLogPath(path);
  const http = await listen(hub, { port: listenPort, token: config.token, log, perfLog, chats }).catch(async (e: NodeJS.ErrnoException) => {
    await hub.close();
    if (e.code === "EADDRINUSE") throw new Error(`Port ${listenPort} is in use: is ${NAME} already running in another window? Another port: --port <n>`, { cause: e });
    throw e;
  });
  let stopping = false;
  const stop = async () => {
    // a second Ctrl+C does not wait for the first
    if (stopping) process.exit(1);
    stopping = true;
    log.info("stopping");
    stopAllCommands();
    chats.close();
    http.close();
    await new Promise((r) => setTimeout(r, LAST_ANSWERS_MS));
    stopAllCommands();
    await hub.close();
    process.exit(0);
  };
  // SIGHUP: the server's window was closed
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void stop());

  await hub.start();
  const names = hub.listTools().map((t) => t.name);
  // which instruction files and skills the AI gets now (they are read anew for each conversation)
  const told = hub.sendsInstructionFiles ? await instructionFilesThere(work, own) : [];
  const skills = hub.sendsInstructionFiles ? await skillsThere(own.dir, work) : [];
  const theirs = skills.filter((s) => s.project).length;
  const folders = skillFolders(own.dir, work);
  const listed = hub.sendsFileList && !!(await workspaceFiles(work));
  const out = [
    `${NAME} ${VERSION}`,
    "",
    // the token goes only to a terminal, not into a file or a pipe the output is sent to
    ...roles(listenPort, process.stdout.isTTY ? config.token : undefined, {
      again: tokenCommand(values.config && path, listenPort === config.port ? undefined : listenPort),
      tools: [
        `   Tools:  ${names.length ? names.join(", ") : "none"}`,
        ...hub.notRunning().map((s) => `   Not running yet: ${s.name}${s.error ? ` (${s.error})` : " (starting)"}`),
      ],
    }),
    "",
    "3. This server's own settings (nothing to enter anywhere)",
    `   Config: ${path}${created ? " (new)" : ""}`,
    `   Perf:   ${perfLog} (the extension's performance log, when it is on)`,
    `   Folder: ${work} (the working folder: commands start here, and relative paths)`,
    `   Files:  ${hub.sendsFileList ? (listed ? "their names go to the AI at the start of each conversation (--no-file-list: not)" : "not named to the AI (the home folder, a folder that holds it, or the root of a disk)") : "not named to the AI (turned off)"}`,
    `   Home:   ${own.dir} (the AI's own folder; its instruction file: ${own.file})`,
    `   Told:   ${hub.sendsInstructionFiles ? (told.length ? `${told.join(", ")} (go to the AI, with what they import)` : `no ${own.file} in ${own.dir} or in the working folder now`) : "no instruction files (turned off)"}`,
    `   Skills: ${
      hub.sendsInstructionFiles
        ? skills.length
          ? `${skills.length - theirs} in ${folders.mine}, ${theirs} in ${folders.project} (their names and descriptions go to the AI)`
          : `none in ${folders.mine} or ${folders.project} now`
        : "not sent (turned off)"
    }`,
    `   Hooks:  ${hooks === undefined ? "none (--hooks <file or folder>: hooks the AI is told to keep)" : await hooksLine(hooks)}`,
    "",
    "Leave this window open; Ctrl+C stops the server. Each request is written below as it comes.",
    "",
  ];
  process.stdout.write(out.join("\n"));
}

main().catch((e: unknown) => {
  process.stderr.write(`${NAME}: ${message(e)}\n`);
  process.exit(1);
});
