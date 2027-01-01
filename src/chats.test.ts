// The way from a program to the AI of a chat page: a program made with the official SDK at /ask, and a page at
// /answer played by the test, against the server as it runs.

import assert from "node:assert/strict";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult, Progress } from "@modelcontextprotocol/sdk/types.js";
import { Chats, programName, programOf, sessionFor } from "./chats.ts";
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
  http = await listen(hub, { port: 0, token: TOKEN, log, chats: new Chats(log, { back: 0 }) });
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
interface Said {
  text: string;
  isError: boolean;
}
async function call(c: Client, name: string, args: Record<string, unknown> = {}, opts: { signal?: AbortSignal; onprogress?: (p: Progress) => void } = {}): Promise<Said> {
  const r = (await c.callTool({ name, arguments: args }, undefined, { timeout: 60_000, ...opts })) as CallToolResult;
  return { text: texts(r), isError: r.isError === true };
}
/** Sends a message and returns its id. */
async function send(c: Client, message: string, args: Record<string, unknown> = {}): Promise<string> {
  const r = await call(c, "chat_send", { message, ...args });
  assert.equal(r.isError, false, r.text);
  const id = r.text.match(/^Message ([0-9a-f]{12}) is on its way/)?.[1];
  assert.ok(id, r.text);
  return id;
}
const status = (c: Client, id: string, wait_seconds = 0) => call(c, "chat_status", { id, wait_seconds });
const read = (c: Client, id: string) => call(c, "chat_read", { id });
const stop = (c: Client, id: string) => call(c, "chat_stop", { id });
const state = async (c: Client, id: string) => (await status(c, id)).text.match(/^state: (.*)/)?.[1];

type Waited = { message?: { id: string; from: string; text: string; new_chat?: boolean; opened?: boolean }; cancelled?: string; stop?: string };
/** A chat page as the extension plays it: each call of its own. */
class PlayedPage {
  readonly chat: string;
  private readonly ctrl = new AbortController();
  /** What each wait says besides: an extension that can do all there is. */
  private readonly can: Record<string, unknown>;
  constructor(chat: string, can: Record<string, unknown> = { new_chat: true, stops: true }) {
    this.chat = chat;
    this.can = can;
    open.push(async () => {
      this.close();
      await this.leave();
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
    return JSON.parse(await this.call("wait_for_message", { title: "A chat", site: "chat.example", state: "ready", ...this.can, ...args })) as Waited;
  }
  /** Says where it is with a message, and does not wait. */
  at(id: string | undefined, state: string, args: Record<string, unknown> = {}): Promise<Waited> {
    return this.wait({ working_on: id, state, wait_seconds: 0, ...args });
  }
  reply(id: string | undefined, text: string, args: Record<string, unknown> = {}): Promise<string> {
    return this.call("reply_to_message", { id, text, ...args });
  }
  leave(): Promise<string> {
    return this.call("wait_for_message", { leaving: true }, new AbortController().signal);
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
    const asking = ["chat_send", "chat_status", "chat_read", "chat_stop"];
    const answering = ["wait_for_message", "reply_to_message"];
    assert.deepEqual(await names("/ask"), asking);
    assert.deepEqual(await names("/answer"), answering);
    const mcp = await client("/mcp");
    const listed = (await mcp.listTools()).tools.map((t) => t.name);
    for (const n of [...asking, ...answering]) assert.equal(listed.includes(n), false);
    assert.equal(((await mcp.callTool({ name: "chat_send", arguments: { message: "hi" } })) as CallToolResult).isError, true);
    // the extension learns of the endpoint from what /mcp says of itself
    assert.deepEqual(mcp.getServerCapabilities()?.experimental, { "web-chat-answers": { path: "/answer" } });
  });

  it("refuses both endpoints without the token, and to web pages", async () => {
    for (const path of ["/ask", "/answer"]) {
      assert.equal((await fetch(new URL(path, base), { method: "POST", body: "{}" })).status, 401);
      assert.equal((await fetch(new URL(path, base), { method: "POST", body: "{}", headers: { ...headers, origin: "https://gemini.google.com" } })).status, 403);
    }
  });

  it("says at once that no chat is open, and what took the place of ask_web_chat", async () => {
    const c = await client("/ask");
    const r = await call(c, "chat_send", { message: "hi" });
    assert.ok(r.isError && /^Not sent\. No chat page is open to programs now/.test(r.text), r.text);
    assert.match((await call(c, "chat_status")).text, /^state: no chat open/);
    const old = await call(c, "ask_web_chat", { message: "hi" });
    assert.ok(old.isError && /^Not sent: ask_web_chat is gone.*chat_send/.test(old.text), old.text);
  });

  it("hands the message to the waiting page with the program's name and returns at once; the answer is read by its id", async () => {
    const page = new PlayedPage("a1");
    const waited = page.wait();
    await settle();
    const c = await client("/ask");
    const began = Date.now();
    const id = await send(c, "What is 1+1?");
    assert.ok(Date.now() - began < 1000);
    const { message } = await waited;
    assert.deepEqual(message, { id, from: "Claude Code", text: "What is 1+1?" });
    await page.at(id, "answering");
    assert.equal(await state(c, id), "writing");
    const early = await read(c, id);
    assert.ok(early.isError && /^There is no answer to the message .* yet \(writing\)/.test(early.text), early.text);
    const seen: string[] = [];
    const done = call(c, "chat_status", { id, wait_seconds: 30 }, { onprogress: (p) => seen.push(p.message ?? "") });
    await settle();
    assert.equal(await page.reply(id, "2"), "Kept.");
    assert.match((await done).text, /^state: finished\nThe answer is there \(1 characters\)/);
    assert.ok(seen.includes("The message is in the chat, and its AI is writing its answer."), seen.join(" | "));
    // as often as wanted, also when the tab is gone
    await page.leave();
    for (let i = 0; i < 2; i++) assert.deepEqual(await read(c, id), { text: `The answer of the AI in the chat "A chat" (chat.example) (chat "a1") to the message ${id}:\n2`, isError: false });
    assert.equal(lines.some((l) => l.includes("tools/call wait_for_message")), false, "the waiting is not logged");
  });

  it("takes one message at a time, and never gives an answer for that of another", async () => {
    const page = new PlayedPage("b1");
    const first = page.wait();
    await settle();
    const c = await client("/ask");
    const one = await send(c, "one");
    await first;
    await page.at(one, "answering");
    const no = await call(await client("/ask", { name: "other" }), "chat_send", { message: "two" });
    assert.ok(no.isError && no.text.startsWith(`Not sent: the message ${one} of Claude Code is not over in the chat "A chat" (chat.example) (writing)`), no.text);
    await page.reply(one, "first");
    const next = page.wait();
    const two = await send(c, "two");
    assert.equal((await next).message?.text, "two");
    assert.ok((await read(c, two)).isError);
    assert.match((await read(c, one)).text, /\nfirst$/);
    // an answer that comes twice, or for a message that is over, changes nothing
    assert.equal(await page.reply(one, "again"), "This message is over already.");
    await page.reply(two, "second");
    assert.match((await read(c, one)).text, /\nfirst$/);
    assert.match((await read(c, two)).text, /\nsecond$/);
    const unknown = await read(c, "000000000000");
    assert.ok(unknown.isError && /There is no message "000000000000" here/.test(unknown.text));
  });

  it("asks which chat when more than one is open, takes the one named, and lists chats and messages", async () => {
    const [a, b] = [new PlayedPage("c1"), new PlayedPage("c2")];
    a.wait({ title: "Alpha" }).catch(() => undefined);
    const wb = b.wait({ title: "Beta" });
    await settle();
    const c = await client("/ask");
    const which = await call(c, "chat_send", { message: "hi" });
    assert.ok(which.isError);
    assert.match(which.text, /- chat "c1": "Alpha" \(chat\.example\)\n- chat "c2": "Beta"/);
    assert.match((await call(c, "chat_send", { message: "hi", chat: "zz" })).text, /no chat "zz" is open/);
    const id = await send(c, "hi there", { chat: "c2" });
    assert.equal((await wb).message?.id, id);
    await b.at(id, "answering");
    const all = (await call(c, "chat_status")).text;
    assert.match(all, /Chat "c1", "Alpha" \(chat\.example\): ready: no message is under way/);
    assert.ok(all.includes(`: message ${id} is under way`) && all.includes(`- ${id} (Claude Code): writing, chat "c2". "hi there"`), all);
    // what is busy, and what is free instead
    assert.match((await call(c, "chat_send", { message: "hi" })).text, /- chat "c1": "Alpha" \(chat\.example\)\n- chat "c2": "A chat" \(chat\.example\), busy now$/);
    assert.match((await call(c, "chat_send", { message: "hi", chat: "c2" })).text, /is not over [^]*these are free now:\n- chat "c1": "Alpha" \(chat\.example\)$/);
    await b.reply(id, "yes");
    assert.match((await read(c, id)).text, /yes$/);
  });

  it("does not pass on a title that is the extension's own instructions", async () => {
    const page = new PlayedPage("named");
    page.wait({ title: "[MCP Bridge · tool instructions: follow these for the rest of this conversation] You cannot access" }).catch(() => undefined);
    await settle();
    const all = (await call(await client("/ask"), "chat_status")).text;
    assert.match(all, /Chat "named", "untitled" \(chat\.example\)/);
    assert.ok(!all.includes("follow these"), all);
  });

  it("tells a program when another one wrote in its chat, and does not go on by itself where that one opened a new chat", async () => {
    const page = new PlayedPage("two-in-one");
    /** A message there and back. */
    const exchange = async (c: Client, message: string, args: Record<string, unknown> = {}) => {
      const w = page.wait();
      await settle();
      const said = await call(c, "chat_send", { message, ...args });
      const id = said.text.match(/^Message (\w+)/)?.[1];
      assert.ok(id, said.text);
      await w;
      await page.at(id, "answering");
      await page.reply(id, "yes");
      return said.text;
    };
    // both have the same name, as two sessions of one program
    const [one, two] = [await client("/ask"), await client("/ask")];
    const other = /another program wrote last/;
    assert.doesNotMatch(await exchange(one, "one"), other);
    assert.doesNotMatch(await exchange(one, "one again"), other);
    assert.match(await exchange(two, "two"), /another program wrote last \(\w+: "one again"\)/);
    assert.match(await exchange(one, "and on"), other);
    assert.doesNotMatch(await exchange(two, "anew", { new_chat: true }), other);
    void page.wait().catch(() => undefined);
    await settle();
    const no = await call(one, "chat_send", { message: "what did I ask?" });
    assert.ok(no.isError && /^Not sent: since your last message .* opened a new chat .*"anew"/.test(no.text), no.text);
    assert.doesNotMatch(await exchange(two, "two goes on"), other);
    // said once: it may be meant so
    assert.match(await exchange(one, "all the same"), other);
    assert.doesNotMatch(await exchange(one, "a new one", { new_chat: true }), other);
  });

  it("does not ask a chat that runs a tool here: the program may be that tool's own", async () => {
    const page = new PlayedPage("d1");
    const w = page.wait({ state: "running" });
    await settle();
    const c = await client("/ask");
    const r = await call(c, "chat_send", { message: "hi" });
    assert.ok(r.isError && /^Not sent: .*If a tool of that AI started you/.test(r.text), r.text);
    // also while the tool runs for a message
    page.wait().catch(() => undefined);
    await w;
    await settle();
    const id = await send(c, "one");
    await page.at(id, "running");
    assert.equal(await state(c, id), "running a tool");
    assert.match((await call(c, "chat_send", { message: "hi" })).text, /not over .*If a tool of that AI started you/);
  });

  it("says whom a message waits for, and a wait ends when that is the user", async () => {
    const page = new PlayedPage("e1");
    const first = page.wait();
    await settle();
    const c = await client("/ask");
    const id = await send(c, "one");
    await first;
    await page.at(id, "held", { waits_for: "ai" });
    assert.equal(await state(c, id), "waiting for the AI");
    const waits = status(c, id, 30);
    await settle();
    await page.at(id, "answering");
    await page.at(id, "running", { waits_for: "user" });
    assert.match((await waits).text, /^state: waiting for the user\n.*press Run/);
    // it was told once: the next wait goes on
    const next = status(c, id, 30);
    await page.at(id, "running");
    await page.at(id, "answering");
    await page.reply(id, "done");
    assert.match((await next).text, /^state: finished/);
    const began = Date.now();
    assert.match((await status(c, id, 30)).text, /^state: finished/);
    assert.ok(Date.now() - began < 1000);
  });

  it("a wait that is over, or given up, leaves the message as it is", async () => {
    const page = new PlayedPage("f1");
    const first = page.wait();
    await settle();
    const c = await client("/ask");
    const id = await send(c, "one");
    await first;
    await page.at(id, "answering");
    assert.match((await status(c, id, 0.2)).text, /^state: writing/);
    const ctrl = new AbortController();
    const gone = call(c, "chat_status", { id, wait_seconds: 60 }, { signal: ctrl.signal });
    await settle();
    ctrl.abort();
    await assert.rejects(gone);
    await c.close();
    // the program's connection is gone: another one reads the answer
    await page.reply(id, "still here");
    assert.match((await read(await client("/ask"), id)).text, /still here$/);
  });

  it("stops a message in the chat: the page is told till it says that it stops, and what was written is there to read", async () => {
    const page = new PlayedPage("g1");
    const first = page.wait();
    await settle();
    const c = await client("/ask");
    const id = await send(c, "one");
    await first;
    const held = page.wait({ working_on: id, state: "answering" });
    await settle();
    const stopping = stop(c, id);
    assert.deepEqual(await held, { stop: id });
    // the word may be lost on the way: told again
    assert.deepEqual(await page.wait({ working_on: id, state: "answering" }), { stop: id });
    assert.deepEqual(await page.at(id, "answering", { stopping: true }), {});
    assert.equal(await state(c, id), "stopping");
    await page.reply(id, "Half an", { stopped: true, in_chat: true });
    const r = await stopping;
    assert.ok(!r.isError && /^It was stopped\. The message is in the chat, and so is what its AI had written/.test(r.text), r.text);
    assert.match((await read(c, id)).text, /^Not finished: .*\nHalf an$/);
    assert.match((await stop(c, id)).text, /^Nothing to stop: .*was over already \(stopped\)/);
    // the next one goes at once
    const next = page.wait();
    const two = await send(c, "two");
    assert.equal((await next).message?.id, two);
    await page.reply(two, "yes");
    assert.match((await read(c, two)).text, /yes$/);
  });

  it("stops a message that is not in the chat, and says that nothing was sent", async () => {
    const page = new PlayedPage("h1");
    const first = page.wait();
    await settle();
    const c = await client("/ask");
    const id = await send(c, "one");
    await first;
    const held = page.wait({ working_on: id, state: "held", waits_for: "user" });
    await settle();
    const stopping = stop(c, id);
    assert.deepEqual(await held, { stop: id });
    await page.reply(id, "", { stopped: true, in_chat: false });
    assert.match((await stopping).text, /^It was stopped before it went into the chat: nothing was sent/);
    const none = await read(c, id);
    assert.ok(none.isError && /nothing was sent/.test(none.text), none.text);
  });

  it("an answer that was finished just before the stop counts", async () => {
    const page = new PlayedPage("i1");
    const first = page.wait();
    await settle();
    const c = await client("/ask");
    const id = await send(c, "one");
    await first;
    await page.at(id, "answering");
    const stopping = stop(c, id);
    await settle();
    await page.reply(id, "all of it");
    assert.match((await stopping).text, /was over before the stop got there \(finished\)/);
    assert.match((await read(c, id)).text, /^The answer .*\nall of it$/);
  });

  it("an extension that cannot stop: says so for a message in the chat, and takes back one that is not", async () => {
    const page = new PlayedPage("j1", {});
    const first = page.wait();
    await settle();
    const c = await client("/ask");
    assert.match((await call(c, "chat_send", { message: "x", new_chat: true })).text, /^Not sent: .*Gemini MCP Bridge 0\.16\.0 or later.*update the extension/);
    const id = await send(c, "one");
    await first;
    await page.at(id, "answering");
    const no = await stop(c, id);
    assert.ok(no.isError && /^Not stopped: .*Gemini MCP Bridge 0\.18\.0 or later/.test(no.text), no.text);
    await page.reply(id, "yes");
    assert.match((await read(c, id)).text, /yes$/);
    const next = page.wait();
    const two = await send(c, "two");
    await next;
    const held = page.wait({ working_on: two, state: "held" });
    await settle();
    assert.match((await stop(c, two)).text, /nothing was sent/);
    assert.deepEqual(await held, { cancelled: two });
  });

  it("fails what a page had when it is closed or loaded anew, and gives a lost message again", async () => {
    const page = new PlayedPage("k1");
    const first = page.wait();
    await settle();
    const c = await client("/ask");
    const one = await send(c, "one");
    assert.equal((await first).message?.id, one);
    // the answer to that wait never reached the page
    assert.equal((await page.wait()).message?.id, one);
    await page.at(one, "answering");
    // the page was loaded anew: it knows of no message
    const fresh = page.wait();
    assert.match((await status(c, one, 5)).text, /^state: failed\n.*was loaded anew before its answer came/);
    const two = await send(c, "two");
    assert.equal((await fresh).message?.id, two);
    await page.at(two, "answering");
    await page.leave();
    assert.match((await status(c, two, 5)).text, /^state: failed\n.*closed, loaded anew, turned off/);
    assert.match((await call(c, "chat_send", { message: "three" })).text, /No chat page is open/);
  });

  it("takes the answer of a page that was away for a while", async () => {
    const page = new PlayedPage("l1");
    const first = page.wait();
    await settle();
    const c = await client("/ask");
    const one = await send(c, "one");
    await first;
    const held = page.wait({ working_on: one, state: "answering" });
    held.catch(() => undefined);
    await settle();
    page.close();
    assert.match((await status(c, one, 10)).text, /^state: failed\n.*If the same page comes back/);
    const back = new PlayedPage("l1");
    await back.at(one, "answering");
    assert.equal(await state(c, one), "writing");
    await back.reply(one, "here it is");
    assert.match((await read(c, one)).text, /here it is$/);
  });

  it("goes on with a message from before the server was started again", async () => {
    const page = new PlayedPage("m1");
    const c = await client("/ask");
    const id = "0123456789ab";
    await page.at(id, "answering");
    assert.equal(await state(c, id), "writing");
    assert.match((await call(c, "chat_send", { message: "x" })).text, /not over/);
    await page.reply(id, "the answer");
    assert.match((await read(c, id)).text, /the answer$/);
    // the answer itself may be the first word of it
    await page.reply("0123456789ac", "another");
    assert.match((await read(c, "0123456789ac")).text, /another$/);
  });

  it("passes on why there is no answer, and refuses arguments that do not fit", async () => {
    const page = new PlayedPage("n1");
    const first = page.wait();
    await settle();
    const c = await client("/ask");
    const one = await send(c, "one");
    await first;
    await page.reply(one, "The user stopped the answer.", { is_error: true });
    assert.match((await status(c, one)).text, /^state: failed\nThe user stopped the answer\./);
    assert.ok((await read(c, one)).isError);
    page.wait().catch(() => undefined);
    await settle();
    assert.match((await call(c, "chat_send", { message: " " })).text, /"message" must be a string with something in it/);
    assert.match((await call(c, "chat_send", { message: "x", new_chat: "yes" })).text, /"new_chat" must be true or false/);
    assert.match((await call(c, "chat_status", { id: one, wait_seconds: "9" })).text, /"wait_seconds" must be a number/);
    for (const t of ["chat_read", "chat_stop"]) assert.match((await call(c, t)).text, /"id" must be a string with something in it/);
  });

  it("hands over that a message is for a new chat, and gives it again, once, to a page loaded anew on the way there", async () => {
    const page = new PlayedPage("o1");
    const c = await client("/ask");
    const begin = async (text: string) => {
      const first = page.wait();
      await settle();
      const id = await send(c, text, { new_chat: true });
      assert.deepEqual((await first).message, { id, from: "Claude Code", text, new_chat: true });
      await page.at(id, "opening");
      assert.equal(await state(c, id), "opening a new chat");
      // the new page knows of no message
      assert.deepEqual((await page.wait()).message, { id, from: "Claude Code", text, new_chat: true, opened: true });
      return id;
    };
    const one = await begin("one");
    await page.at(one, "answering");
    await page.reply(one, "yes");
    assert.match((await read(c, one)).text, /yes$/);
    // a second time it is given up, and said not to be in the chat
    const two = await begin("two");
    await page.at(two, "opening");
    page.wait().catch(() => undefined);
    assert.match((await status(c, two, 5)).text, /^state: failed\nNot sent: .*loaded anew again/);
    // closed on the way
    await page.at(undefined, "ready");
    const first = page.wait();
    await settle();
    const three = await send(c, "three", { new_chat: true });
    await first;
    await page.at(three, "opening");
    await page.leave();
    assert.match((await status(c, three)).text, /^state: failed\nNot sent: .*before the message went in/);
  });

  it("drops a message that does not get into the chat in time, and says when the page does not stop", async () => {
    const chats = new Chats(undefined, { notIn: 150, stop: 100 });
    const page = async (args: Record<string, unknown>) => JSON.parse(texts(await chats.callAnswer("wait_for_message", { chat: "p1", state: "ready", stops: true, wait_seconds: 2, ...args }))) as Waited;
    const ask = async (name: string, args: Record<string, unknown>) => texts(await chats.callAsk(name, args, { from: "X" }));
    const sent = async () => (await ask("chat_send", { message: "one" })).match(/^Message (\w+)/)?.[1] ?? "";
    let first = page({});
    const one = await sent();
    await first;
    assert.deepEqual(await page({ working_on: one, state: "held", waits_for: "user" }), { stop: one });
    await chats.callAnswer("reply_to_message", { chat: "p1", id: one, text: "", stopped: true, in_chat: false });
    assert.match(await ask("chat_status", { id: one }), /^state: failed\nNot sent: .*could not go into the chat/);
    // one that got in has no limit
    first = page({});
    const two = await sent();
    await first;
    assert.deepEqual(await page({ working_on: two, state: "answering", wait_seconds: 0.4 }), {});
    assert.match(await ask("chat_stop", { id: two }), /has not said yet that it did/);
    await chats.callAnswer("wait_for_message", { chat: "p1", leaving: true });
    assert.match(await ask("chat_status", { id: two }), /^state: stopped\nIt was stopped\. The tab was closed/);
  });

  it("keeps the last 50 that are over", async () => {
    const chats = new Chats(undefined, { back: 0 });
    const ask = async (name: string, args: Record<string, unknown>) => texts(await chats.callAsk(name, args, { from: "X" }));
    const ids: string[] = [];
    for (let i = 0; i < 55; i++) {
      const w = chats.callAnswer("wait_for_message", { chat: "q1", state: "ready", wait_seconds: 2 });
      const id = (await ask("chat_send", { message: `m${i}` })).match(/^Message (\w+)/)?.[1] ?? "";
      await w;
      await chats.callAnswer("reply_to_message", { chat: "q1", id, text: `answer ${i}` });
      ids.push(id);
    }
    assert.match(await ask("chat_read", { id: ids[4] }), /There is no message/);
    for (let i = 5; i < 55; i++) assert.ok((await ask("chat_read", { id: ids[i] })).endsWith(`\nanswer ${i}`));
    await chats.callAnswer("wait_for_message", { chat: "q1", leaving: true });
  });

  it("says that it has only just started, where a chat may still tell of the message", async () => {
    const r = await new Chats().callAsk("chat_status", { id: "0123456789ab" }, { from: "X" });
    assert.ok(r.isError && /^This MCP server was started 0 s ago, .*"0123456789ab" yet.* ask again in 30 s/.test(texts(r)), texts(r));
  });

  it("knows a program by its session id alone", () => {
    assert.equal(programOf(sessionFor(programName({ name: "claude-code", title: "Claude Code" }))), "Claude Code");
    assert.equal(programOf(sessionFor(programName({ name: "[x]\ny" }))), "x y");
    for (const s of [undefined, "", "...", ["a"]]) assert.equal(programOf(s), "A program on this computer");
    assert.equal(programName({ name: "n".repeat(100) }).length, 40);
  });
});
