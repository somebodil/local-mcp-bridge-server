// All tools of the server in one list: the built-in ones, then those of each MCP server in the config, whose
// names get the server's name in front ("playwright__browser_navigate").

import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { builtinTools, callBuiltin, systemNote } from "./builtin.ts";
import type { Config, UpstreamConfig } from "./config.ts";
import { hooksNote } from "./hooks.ts";
import { long, message, oneLine, printable, short, silent, textLines, type Logger } from "./log.ts";
import { instructionNote, type Own } from "./memory.ts";
import { NAME, VERSION } from "./name.ts";
import { workspaceFiles } from "./workspace.ts";

const SEPARATOR = "__";
const CALL_TIMEOUT_MS = 30 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 20_000;
/** A server that keeps failing is started again after 0.25 s, 0.5 s, 1 s ... up to this. */
const MAX_BACKOFF_MS = 30_000;
/** A connection that lasted this long counts as healthy: the next failure starts the backoff over. */
const HEALTHY_MS = 30_000;
/** How long the start waits for the pass-through servers before it reports; slower ones join later. */
const START_WAIT_MS = 5_000;
/** The built-in file tools take milliseconds: one still running after this is stuck (a network drive, a locked file). */
const QUICK_TOOL_WARN_MS = 5_000;
/** A command or a pass-through tool still running is said every so often, with the last thing it did. */
const LONG_CALL_NOTE_MS = 30_000;

/** The connection to an HTTP server is of no more use: fetch cannot reach it, or (404, some say 400) it was restarted and no longer knows the session. */
const lost = (e: unknown) => e instanceof TypeError || (e instanceof StreamableHTTPError && (e.code === 404 || e.code === 400));

class Upstream {
  readonly name: string;
  private readonly cfg: UpstreamConfig;
  private readonly log: Logger;
  private client: Client | undefined;
  /** The client being connected, so that close() can stop a server that is still starting. */
  private pending: Client | undefined;
  private closed = false;
  private starting: Promise<void> | undefined;
  private failures = 0;
  private failedAt = 0;
  private connectedAt = 0;
  /** The last tools the server listed; kept while it restarts, so that a call reaches it again. */
  tools: Tool[] = [];
  instructions = "";
  error = "";

  constructor(name: string, cfg: UpstreamConfig, log: Logger) {
    this.name = name;
    this.cfg = cfg;
    this.log = log;
  }

  get ok(): boolean {
    return this.client !== undefined;
  }

  /** Connects when not connected; after failures, waits longer each time before trying again. */
  ensure(): Promise<void> {
    if (this.client || this.closed) return Promise.resolve();
    const backoff = this.failures ? Math.min(MAX_BACKOFF_MS, 250 * 2 ** (this.failures - 1)) : 0;
    if (Date.now() - this.failedAt < backoff) return Promise.resolve();
    return (this.starting ??= this.start().finally(() => (this.starting = undefined)));
  }

  /** `lostConnection`: it ran and stopped (a long healthy run starts the backoff over); else it could not start. */
  private failed(lostConnection: boolean): void {
    this.failures = lostConnection && Date.now() - this.connectedAt > HEALTHY_MS ? 1 : this.failures + 1;
    this.failedAt = Date.now();
  }

  private async start(): Promise<void> {
    const client = new Client({ name: NAME, version: VERSION });
    this.pending = client;
    try {
      let transport: StdioClientTransport | StreamableHTTPClientTransport;
      if ("url" in this.cfg) {
        transport = new StreamableHTTPClientTransport(new URL(this.cfg.url), { requestInit: { headers: this.cfg.headers ?? {} } });
      } else {
        // the SDK adds a minimal environment (PATH, HOME ...) to `env`
        const stdio = new StdioClientTransport({ command: this.cfg.command, args: this.cfg.args, env: this.cfg.env, cwd: this.cfg.cwd, stderr: "pipe" });
        // whole lines: a chunk of the pipe may end in the middle of one
        if (stdio.stderr) createInterface({ input: stdio.stderr as Readable }).on("line", (line) => line.trim() && this.log.info(`[${this.name}] ${line}`));
        transport = stdio;
      }
      client.onclose = () => {
        if (this.client !== client) return;
        this.client = undefined;
        this.error = "disconnected";
        this.failed(true);
        if (!this.closed) this.log.warn(`[${this.name}] disconnected: it is started again when a tool of it is needed`);
      };
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        this.tools = await this.listAll(client).catch(() => this.tools);
      });
      this.tools = await this.listAll(client);
      if (this.closed) throw new Error("closed");
      this.instructions = client.getInstructions() ?? "";
      this.client = client;
      this.connectedAt = Date.now();
      this.error = "";
      this.log.info(`[${this.name}] connected: ${this.tools.length} tools`);
    } catch (e) {
      this.failed(false);
      this.error = message(e);
      if (!this.closed) this.log.error(`[${this.name}] cannot start: ${this.error}`);
      await client.close().catch(() => undefined);
    } finally {
      if (this.pending === client) this.pending = undefined;
    }
  }

  private async listAll(client: Client): Promise<Tool[]> {
    const all: Tool[] = [];
    let cursor: string | undefined;
    do {
      const r = await client.listTools(cursor ? { cursor } : {});
      all.push(...r.tools);
      cursor = r.nextCursor;
    } while (cursor);
    return all;
  }

  async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
    await this.ensure();
    if (!this.client) throw new Error(`The MCP server "${this.name}" is not running: ${this.error || "starting"}`);
    const client = this.client;
    try {
      return (await client.callTool({ name: tool, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true, signal })) as CallToolResult;
    } catch (e) {
      // the end of a stdio server closes its connection; that of an HTTP one shows only here
      if (!signal?.aborted && lost(e)) await client.close();
      throw e;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const clients = [this.client, this.pending].filter((c) => c !== undefined);
    this.client = undefined;
    this.pending = undefined;
    // closing the client closes its transport, which ends the server's process
    await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
  }
}

export class Hub {
  private readonly builtin: Tool[];
  private readonly builtinNames: Set<string>;
  private readonly note: string;
  private readonly upstreams: Upstream[];
  private readonly log: Logger;
  /** The working folder: where commands start, and relative paths. */
  private readonly work: string;
  /** The AI is told where its instructions and skills are (it has a tool to read them with). */
  private readonly tellsFolder: boolean;
  /** And gets its instruction files themselves. */
  private readonly sendsFiles: boolean;
  /** And the names of the files in the working folder (workspace.ts). */
  private readonly listsFiles: boolean;
  /** The AI's own folder and the name of its instruction file (--home, --instructions). */
  private readonly own: Own | undefined;
  /** The home folder, for the paths the AI is told with ~ (another one in the tests). */
  private readonly home: string | undefined;
  /** The file or folder of the hooks the AI is told to keep (--hooks; hooks.ts). */
  private readonly hooks: string | undefined;

  /**
   * `own`: the AI's own folder and the name of its instruction file; without it the AI is told of neither.
   * `instructionFiles` false: the instruction files and the skills do not go into the instructions, only where they
   * are (--no-instruction-files). `fileList` false: nor the names of the files in the working folder
   * (--no-file-list). `hooks`: the file or folder of the hooks the AI is told to keep (--hooks). `home`: the home
   * folder of the paths the AI is told with ~, instead of the real one.
   */
  constructor(
    config: Config,
    log: Logger = silent,
    work = process.cwd(),
    opts: { own?: Own; instructionFiles?: boolean; fileList?: boolean; hooks?: string; home?: string } = {},
  ) {
    this.log = log;
    this.work = work;
    this.own = opts.own;
    this.home = opts.home;
    this.hooks = opts.hooks;
    const anyTool = config.tools.files || config.tools.shell;
    this.tellsFolder = !!opts.own && anyTool;
    this.sendsFiles = !!opts.own && opts.instructionFiles !== false && config.tools.files;
    this.listsFiles = opts.fileList !== false && anyTool;
    this.builtin = builtinTools(config.tools);
    this.builtinNames = new Set(this.builtin.map((t) => t.name));
    this.note = systemNote(config.tools, work);
    this.upstreams = Object.entries(config.mcpServers)
      .filter(([, c]) => !c.disabled)
      .map(([name, c]) => new Upstream(name, c, log));
  }

  /** Starts the pass-through servers; waits a few seconds for them, so that the first report is complete. */
  async start(): Promise<void> {
    const all = Promise.all(this.upstreams.map((u) => u.ensure()));
    await Promise.race([all, new Promise((r) => setTimeout(r, START_WAIT_MS).unref())]);
  }

  /** The tools there are now. A pass-through server that is (re)starting is not waited for: it joins the list once it runs. */
  listTools(): Tool[] {
    for (const u of this.upstreams) void u.ensure();
    return [...this.builtin, ...this.passThrough().map((p) => ({ ...p.tool, name: p.name }))];
  }

  private passThrough(): { name: string; upstream: Upstream; tool: Tool }[] {
    return this.upstreams.flatMap((u) => u.tools.map((t) => ({ name: `${u.name}${SEPARATOR}${t.name}`, upstream: u, tool: t })));
  }

  /**
   * What the server says about itself at each hello: the computer, the tools, the hooks the AI is to keep as they
   * are now (hooks.ts; to every client), the pass-through servers, the AI's own folder with its instruction files and
   * skills as they are now (memory.ts), and last the files of the working folder (workspace.ts). For a client that
   * tells the AI its folder by itself, `own` false leaves out the folder and its files; for one that would take each
   * new file for a change of the tools, `files` false leaves out the list.
   */
  async instructions(client: { own?: boolean; files?: boolean } = {}): Promise<string> {
    const parts = [this.note];
    if (this.hooks !== undefined) parts.push(await hooksNote(this.hooks, this.home));
    for (const u of this.upstreams) if (u.ok && u.instructions.trim()) parts.push(`Tools named ${u.name}${SEPARATOR}*: ${u.instructions.trim()}`);
    if (client.own !== false && this.own && this.tellsFolder) parts.push(await instructionNote(this.work, this.own, this.sendsFiles, this.home));
    if (client.files !== false && this.listsFiles) parts.push(await workspaceFiles(this.work));
    return parts.filter(Boolean).join("\n");
  }

  /** Whether the instruction files and the skills go along (for the lines the server prints when it starts). */
  get sendsInstructionFiles(): boolean {
    return this.sendsFiles;
  }

  /** Whether the names of the files in the working folder go along (the same). */
  get sendsFileList(): boolean {
    return this.listsFiles;
  }

  /** The pass-through servers that are not running, for the start report. */
  notRunning(): { name: string; error: string }[] {
    return this.upstreams.filter((u) => !u.ok).map((u) => ({ name: u.name, error: u.error }));
  }

  /**
   * Runs a tool and says in `log` what it does: each step, that it still runs (a warning for a file tool, which
   * should take milliseconds), that the extension gave up on it, and how it ended: a failure as an error, with why.
   */
  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal, log: Logger = this.log): Promise<CallToolResult> {
    const started = Date.now();
    let last = "none yet";
    const steps: Logger = {
      info: (line) => {
        last = line;
        log.info(line);
      },
      warn: (line) => {
        last = line;
        log.warn(line);
      },
      error: log.error,
    };
    const quick = name !== "run_command" && this.builtinNames.has(name);
    const shown = printable(name);
    const tick = setInterval(
      () => (quick ? log.warn : log.info)(`${shown} still running after ${Math.round((Date.now() - started) / 1000)} s (last step: ${last})`),
      quick ? QUICK_TOOL_WARN_MS : LONG_CALL_NOTE_MS,
    );
    tick.unref();
    const cancelled = () => log.warn(`${shown}: the extension gave up on the call or closed the connection after ${Date.now() - started} ms; it is stopped`);
    signal?.addEventListener("abort", cancelled, { once: true });
    let result: CallToolResult;
    try {
      result = await this.route(name, args, signal, steps);
    } catch (e) {
      result = { content: [{ type: "text", text: message(e) }], isError: true };
    } finally {
      clearInterval(tick);
      signal?.removeEventListener("abort", cancelled);
    }
    const ms = Date.now() - started;
    if (result.isError) {
      log.error(`${shown} failed (${ms} ms): ${errorText(result)}`);
      // what the line above leaves out: the whole of why, and the arguments with their long strings (the request's
      // line shows 120 characters of each), so that a failure can be understood from the log alone
      const why = contentText(result);
      if (why.length > ERROR_CHARS || why.includes("\n")) for (const line of textLines(why)) log.error(`  | ${line}`);
      const given = long(args);
      if (given !== short(args)) log.error(`  arguments: ${given}`);
    } else log.info(`${shown} done (${ms} ms): ${resultText(result)}`);
    return result;
  }

  private async route(name: string, args: Record<string, unknown>, signal: AbortSignal | undefined, log: Logger): Promise<CallToolResult> {
    if (this.builtinNames.has(name)) return await callBuiltin(name, args, this.work, signal, log);
    // by the exact exposed name: server names may contain the separator too
    const p = this.passThrough().find((x) => x.name === name);
    if (!p) throw new Error(`Unknown tool: ${name}`);
    log.info(`passing it to the MCP server "${p.upstream.name}" as ${p.tool.name}`);
    return await p.upstream.call(p.tool.name, args, signal);
  }

  async close(): Promise<void> {
    await Promise.all(this.upstreams.map((u) => u.close()));
  }
}

function contentText(result: CallToolResult): string {
  const parts = Array.isArray(result.content) ? result.content : [];
  return parts.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join(" ");
}

/** An error result on one line shows this much of it; the rest follows on lines of its own. */
const ERROR_CHARS = 300;

/** The text of an error result on one line, cut to ERROR_CHARS characters. */
function errorText(result: CallToolResult): string {
  return oneLine(contentText(result), ERROR_CHARS) || "(no message)";
}

/** What a result says, for the log: its length and its start (a file read is not copied into the log). */
function resultText(result: CallToolResult): string {
  const s = contentText(result);
  return `${s.length} characters: ${oneLine(s, 200) || "(empty)"}`;
}
