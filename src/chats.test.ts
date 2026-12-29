// The way from a program to the AI of a chat page: a program made with the official SDK at /ask, and a page at
// /answer played by the test, against the server as it runs.

import assert from "node:assert/strict";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult, Progress } from "@modelcontextprotocol/sdk/types.js";
import { programName, programOf, sessionFor } from "./chats.ts";
import { listen } from "./http.ts";
import { Hub } from "./hub.ts";
import type { Logger } from "./log.ts";

const TOKEN = "test-token-0123456789abcdef";
const headers = { authorization: `Bearer ${TOKEN}` };
let hub: Hub;
let http: HttpServer;
let base: string;
const lines: string[] = [];
const log: Logger = { info: (l) => lines.push(`INFO ${l}`), warn: (l) => lines.push(`WARN ${l}`), error: (l) => lines.push(`ERROR ${l}`) };

before(async () => {
  hub = new Hub({ port: 1, token: TOKEN, tools: { shell: true, files: true }, mcpServers: {} });
  http = await listen(hub, { port: 0, token: TOKEN, log });
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
after(async () => {
  http.closeAllConnections();
  http.close();
  await hub.close();
});

const open: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of open.splice(0)) await f();
});

async function client(path: string, name = { name: "claude-code", title: "Claude Code" } as { name: string; title?: string }): Promise<Client> {
  const c = new Client({ ...name, version: "1.0.0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(path, base), { requestInit: { headers } }));
  open.push(() => c.close());
  return c;
}

const texts = (r: CallToolResult) => r.content.map((x) => (x.type === "text" ? x.text : "")).join("\n");
interface Asked {
  text: string;
  isError: boolean;
}
async function ask(c: Client, args: Record<string, unknown>, opts: { signal?: AbortSignal; onprogress?: (p: Progress) => void } = {}): Promise<Asked> {
  const r = (await c.callTool({ name: "ask_web_chat", arguments: args }, undefined, { timeout: 60_000, ...opts })) as CallToolResult;
  return { text: texts(r), isError: r.isError === true };
}

type Waited = { message?: { id: string; from: string; text: string }; cancelled?: string };
/** A chat page as the extension plays it: each call of its own. */
class PlayedPage {
  readonly chat: string;
  private readonly ctrl = new AbortController();
  constructor(chat: string) {
    this.chat = chat;
    open.push(async () => {
      this.close();
      await this.call("wait_for_message", { leaving: true }, new AbortController().signal);
    });
  }
  private async call(name: string, args: Record<string, unknown>, signal: AbortSignal | undefined = this.ctrl.signal): Promise<string> {
    const res = await fetch(new URL("/answer", base), {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { chat: this.chat, ...args } } }),
      signal,
    });
    const r = ((await res.json()) as { result: CallToolResult }).result;
    assert.notEqual(r.isError, true, texts(r));
    return texts(r);
  }
  async wait(args: Record<string, unknown> = {}): Promise<Waited> {
    return JSON.parse(await this.call("wait_for_message", { title: "A chat", site: "chat.example", state: "ready", ...args })) as Waited;
  }
  reply(id: string, text: string, is_error = false): Promise<string> {
    return this.call("reply_to_message", { id, text, is_error });
  }
  close(): void {
    this.ctrl.abort();
  }
}
/** Waits until the server knows the chat: a page that waits for nothing yet. */
const settle = () => new Promise((r) => setTimeout(r, 60));

describe("asking a chat page", () => {
  it("lists each side its own tools, and neither to the AI of the page", async () => {
    const names = async (path: string) => (await (await client(path)).listTools()).tools.map((t) => t.name);
    assert.deepEqual(await names("/ask"), ["ask_web_chat"]);
    assert.deepEqual(await names("/answer"), ["wait_for_message", "reply_to_message"]);
    const mcp = await client("/mcp");
    const listed = (await mcp.listTools()).tools.map((t) => t.name);
    for (const n of ["ask_web_chat", "wait_for_message", "reply_to_message"]) assert.equal(listed.includes(n), false);
    assert.equal(((await mcp.callTool({ name: "ask_web_chat", arguments: { message: "hi" } })) as CallToolResult).isError, true);
    // the extension learns of the endpoint from what /mcp says of itself
    assert.deepEqual(mcp.getServerCapabilities()?.experimental, { "web-chat-answers": { path: "/answer" } });
  });

  it("refuses both endpoints without the token, and to web pages", async () => {
    for (const path of ["/ask", "/answer"]) {
      assert.equal((await fetch(new URL(path, base), { method: "POST", body: "{}" })).status, 401);
      assert.equal((await fetch(new URL(path, base), { method: "POST", body: "{}", headers: { ...headers, origin: "https://gemini.google.com" } })).status, 403);
    }
  });

  it("says at once that no chat is open", async () => {
    const started = Date.now();
    const r = await ask(await client("/ask"), { message: "hi" });
    assert.equal(r.isError, true);
    assert.match(r.text, /No chat page is open to programs now/);
    assert.ok(Date.now() - started < 1000);
  });

  it("hands the message to the waiting page with the program's name, and returns the answer", async () => {
    const page = new PlayedPage("a1");
    const waited = page.wait();
    await settle();
    const seen: string[] = [];
    const asked = ask(await client("/ask"), { message: "What is 1+1?" }, { onprogress: (p) => seen.push(p.message ?? "") });
    const { message } = await waited;
    assert.equal(message?.from, "Claude Code");
    assert.equal(message?.text, "What is 1+1?");
    const next = page.wait({ working_on: message?.id, state: "answering" });
    await settle();
    await page.reply(message?.id ?? "", "2");
    const r = await asked;
    assert.equal(r.isError, false);
    assert.match(r.text, /^The answer of the AI in the chat "A chat" \(chat\.example\) \(chat "a1"\):\n2$/);
    assert.ok(seen.includes("The chat's AI is answering"), seen.join(" | "));
    assert.equal(lines.some((l) => l.includes("tools/call wait_for_message")), false, "the waiting is not logged");
    next.catch(() => undefined);
  });

  it("gives one message at a time, in order, when two programs ask", async () => {
    const page = new PlayedPage("b1");
    const first = page.wait();
    await settle();
    const one = ask(await client("/ask"), { message: "one" });
    await settle();
    const two = ask(await client("/ask", { name: "other" }), { message: "two" });
    const m1 = (await first).message;
    assert.equal(m1?.text, "one");
    // while it works on the first it gets nothing more
    assert.deepEqual(await page.wait({ working_on: m1?.id, state: "answering", wait_seconds: 0.3 }), {});
    await page.reply(m1?.id ?? "", "first");
    const m2 = (await page.wait()).message;
    assert.deepEqual([m2?.text, m2?.from], ["two", "other"]);
    await page.reply(m2?.id ?? "", "second");
    assert.match((await one).text, /first$/);
    assert.match((await two).text, /second$/);
  });

  it("asks which chat when more than one is open, and takes the one named", async () => {
    const [a, b] = [new PlayedPage("c1"), new PlayedPage("c2")];
    const wa = a.wait({ title: "Alpha" });
    const wb = b.wait({ title: "Beta" });
    wa.catch(() => undefined);
    await settle();
    const c = await client("/ask");
    const which = await ask(c, { message: "hi" });
    assert.equal(which.isError, true);
    assert.match(which.text, /- chat "c1": "Alpha" \(chat\.example\)\n- chat "c2": "Beta"/);
    assert.match((await ask(c, { message: "hi", chat: "zz" })).text, /No chat "zz" is open/);
    const asked = ask(c, { message: "hi", chat: "c2" });
    const m = (await wb).message;
    await b.reply(m?.id ?? "", "yes");
    assert.match((await asked).text, /yes$/);
  });

  it("does not ask a chat that runs a tool here: the program may be that tool's own", async () => {
    const page = new PlayedPage("d1");
    page.wait({ state: "running" }).catch(() => undefined);
    await settle();
    const r = await ask(await client("/ask"), { message: "hi" });
    assert.equal(r.isError, true);
    assert.match(r.text, /^Not sent: .*If that tool started you/);
  });

  it("tells the page when the program gives up, and when the time is over", async () => {
    const page = new PlayedPage("e1");
    const first = page.wait();
    await settle();
    const c = await client("/ask");
    const ctrl = new AbortController();
    const gone = ask(c, { message: "one" }, { signal: ctrl.signal });
    const id = (await first).message?.id;
    const held = page.wait({ working_on: id, state: "held" });
    await settle();
    ctrl.abort();
    await assert.rejects(gone);
    assert.deepEqual(await held, { cancelled: id });
    assert.match(await page.reply(id ?? "", "late"), /Nobody waits/);

    const next = page.wait();
    const late = ask(c, { message: "two", timeout_seconds: 5 });
    const id2 = (await next).message?.id;
    const held2 = page.wait({ working_on: id2, state: "held" });
    const r = await late;
    assert.equal(r.isError, true);
    assert.match(r.text, /within 5 s\. The message was not sent: the user was writing/);
    assert.deepEqual(await held2, { cancelled: id2 });
  });

  it("fails what a page had when it is closed or loaded anew, and gives a lost message again", async () => {
    const page = new PlayedPage("f1");
    const first = page.wait();
    await settle();
    const c = await client("/ask");
    const one = ask(c, { message: "one" });
    const id = (await first).message?.id;
    // the answer to that wait never reached the page
    assert.equal((await page.wait()).message?.id, id);
    await page.wait({ working_on: id, state: "answering", wait_seconds: 0 });
    // the page was loaded anew: it knows of no message
    const fresh = page.wait();
    assert.match((await one).text, /was loaded anew before its answer came/);
    const two = ask(c, { message: "two" });
    const id2 = (await fresh).message?.id;
    const held = page.wait({ working_on: id2, state: "answering" });
    await settle();
    // the connection broke off (the extension said nothing): two seconds, in which it may come back
    page.close();
    await assert.rejects(held);
    const r = await two;
    assert.equal(r.isError, true);
    assert.match(r.text, /was closed, turned off, or put to sleep/);
    assert.match((await ask(c, { message: "three" })).text, /No chat page is open/);
    const other = new PlayedPage("f2");
    const third = other.wait();
    await settle();
    const four = ask(c, { message: "four" });
    await third;
    // turned off: known at once
    assert.deepEqual(await other.wait({ leaving: true }), {});
    assert.match((await four).text, /was closed, turned off/);
  });

  it("passes on why there is no answer, and refuses arguments that do not fit", async () => {
    const page = new PlayedPage("g1");
    const first = page.wait();
    await settle();
    const c = await client("/ask");
    const one = ask(c, { message: "one" });
    await page.reply((await first).message?.id ?? "", "The user stopped the answer.", true);
    assert.deepEqual(await one, { text: "The user stopped the answer.", isError: true });
    page.wait().catch(() => undefined);
    await settle();
    assert.match((await ask(c, { message: " " })).text, /"message" must be a string with something in it/);
    assert.match((await ask(c, { message: "x", timeout_seconds: "9" })).text, /"timeout_seconds" must be a number/);
  });

  it("knows a program by its session id alone", () => {
    assert.equal(programOf(sessionFor(programName({ name: "claude-code", title: "Claude Code" }))), "Claude Code");
    assert.equal(programOf(sessionFor(programName({ name: "[x]\ny" }))), "x y");
    for (const s of [undefined, "", "...", ["a"]]) assert.equal(programOf(s), "A program on this computer");
    assert.equal(programName({ name: "n".repeat(100) }).length, 40);
  });
});
