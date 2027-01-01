# local-mcp-bridge-server

The local MCP server for [Gemini MCP Bridge](https://github.com/somebodil/gemini-mcp-bridge), the Chrome extension that lets Gemini on the web ([gemini.google.com](https://gemini.google.com)) use the tools of your computer.

The extension runs in Chrome and cannot touch your computer by itself. This server is the part that can: it runs commands, reads and writes files, and passes calls through to the other MCP servers you list. The extension reaches it at `http://127.0.0.1:7341/mcp`, or at the address of the computer the server runs on.

```bash
cd myproject && npx local-mcp-bridge-server --home .gemini --instructions GEMINI.md
```

The folder you start it in is its working folder: commands start there, and relative paths (below). `--home` and `--instructions` name the AI's own folder and its instruction file (see [The AI's own folder](#the-ais-own-folder-instructions-and-skills)); the server does not start without them, and says so. Node.js 20 or later. The first start creates the config file with a random token, then prints what goes where:

```
local-mcp-bridge-server <version>

1. The AI of the chat page (Gemini) uses this computer
   In Chrome, right-click the Gemini MCP Bridge icon > Options, and enter:
   URL:    http://127.0.0.1:7341/mcp
   Token:  3q2-...
   Tools:  run_command, read_file, edit_file, list_directory

2. An AI in the terminal (Claude Code) asks the chat page
   For Claude Code, run this in your project's folder:

   claude mcp add --transport http web-chat http://127.0.0.1:7341/ask --header "Authorization: Bearer 3q2-..."

   For another MCP client, add a server of type HTTP:
   URL:    http://127.0.0.1:7341/ask
   Header: Authorization: Bearer 3q2-...
   Tools:  chat_send, chat_status, chat_read, chat_stop
   Needs:  the extension 0.15.0 or later (to open a new chat 0.16.0, to stop 0.18.0),
           and in the chat's tab, under its corner button, "Let programs on
           this computer write here" on

From another computer, or through a forwarded port: the same with that address and port.

3. This server's own settings (nothing to enter anywhere)
   Config: /home/you/.config/local-mcp-bridge-server/config.json (new)
   Perf:   /home/you/.config/local-mcp-bridge-server/perf.log (the extension's performance log, when it is on)
   Folder: /home/you/myproject (the working folder: commands start here, and relative paths)
   Files:  their names go to the AI at the start of each conversation (--no-file-list: not)
   Home:   /home/you/.gemini (the AI's own folder; its instruction file: GEMINI.md)
   Told:   /home/you/.gemini/GEMINI.md (go to the AI, with what they import)
   Skills: 3 in /home/you/.gemini/skills, 0 in /home/you/myproject/.gemini/skills (their names and descriptions go to the AI)
   Hooks:  none (--hooks <file or folder>: hooks the AI is told to keep)
```

The server has an address for each of the two sides that connect to it, with the same token: `/mcp` for the extension, `/ask` for an AI agent on the command line ([below](#asking-the-chat-from-the-command-line); leave part 2 out if you use none). Do not add `/mcp` to Claude Code: there is nothing in it that asks the chat. The token is printed only to a terminal: in a file or a pipe, the command that shows it stands in its place.

Leave the window open while you use the extension. Every request shows up there as it comes (see *Log* below).

## Tools

| Tool | What it does |
|---|---|
| `run_command` | Runs a command line with `bash -c` (`cmd.exe` on Windows, whose output is read as UTF-8 or in the code page of its console; `$SHELL` only when there is no bash), with a time limit (60 s by default, at most 600 s). Stopped, by that limit or because the call was given up, it ends with the processes under it, also those in a process group of their own. Returns the exit code, stdout and stderr. Output over 2,000 characters is also saved whole to a file (stdout and stderr as they came, readable only by you, deleted a day later), and the result names it under the exit code with its number of lines; past 100,000 characters, the result keeps that many of the start and of the end of each of stdout and stderr, and says how much of the middle it cut. Gemini is told to write bash syntax only. It writes new files with it too: a here-document (`cat > FILE <<'GMB_EOF'` ... `GMB_EOF`) writes each line as it is, and code in another language goes into a file this way and runs in the same command, one round instead of two. A command line over 100 KB runs from a temporary script file (Linux takes at most 128 KiB in one argument). Python prints as it goes (`PYTHONUNBUFFERED=1`, unless you set it otherwise): a command stopped at its time limit still shows what it printed. That result also says what to do when a command needs longer: a larger `timeout_seconds`, or running it in the background with its output in a file. |
| `read_file` | Reads a text file, whole or some of its lines, each line as its number, a tab and the line. |
| `edit_file` | Changes part of a text file: replaces `old_string`, which has to appear once in it (or everywhere, with `replace_all`), with `new_string`, and returns the changed lines with two around them. When `old_string` is not in the file as written, it is looked for again loosely: Unicode in one form (Hangul as syllables, whether written so or as jamo), curly quotes as straight ones, a run of spaces and tabs inside a line as one space, and no spaces at the end of a line. The indentation at the start of a line has to be the same. Found once so, that place is changed, and the result says it was found loosely. When it is not there loosely either, it is looked for without the backslashes that markdown puts before its signs (`a\_b` for `a_b`): some chat pages send the AI a text so, and the AI copies it. Found so in one place, that place is changed, and the result says so; in several, or when `new_string` has such backslashes too, nothing is changed, and the AI is told to write the call again as the file should have it. When `old_string` is not there in any of these ways, or appears more than once, it says so and changes nothing. Not there: the lines of the nearest place and what differs in it, up to three differences on each side of the line it was found by: lines that are not the same (as the file has them and as `old_string` has them, with tabs and other spaces one cannot see written out), and lines that only one of the two has. When `old_string` has more than 10 lines, it also says to change the part in several calls. More than once: the lines where it appears. A file with CRLF line ends keeps them. A file that is not UTF-8 is refused: the characters of its own encoding would be lost. Edits of one file made at the same time go one after the other. |
| `list_directory` | Lists a folder (at most 1000 entries); links show as what they point to. |
| `write_file` | Only where `run_command` cannot write a file: without bash (`cmd.exe` on Windows) and with `--no-shell`. Writes a text file, or adds to its end. Missing folders are created. |

Paths may be absolute, start with `~` (your home folder), or be relative to the working folder, the folder the server was started in. Only the starting folder changes: `$HOME` and `~` stay your home folder. The server also tells Gemini, in its MCP instructions, your operating system, your home folder, the working folder and your shell, so that Gemini writes paths and commands that work, and that each `run_command` starts anew in the working folder (a `cd` does not carry over to the next call). It also tells Gemini that "the workspace", when you say it in the chat, is the working folder, that read_file's line numbers are not part of the file, to change part of a file with `edit_file` instead of writing it again (more than 10 lines in several calls, since one wrong character fails the whole call), and where the whole output of a long command is. `read_file` and `list_directory` say that they only read (MCP's `readOnlyHint`): the extension runs such calls of one reply side by side. To work in another folder, start the server there: the extension tells the AI with a message soon after (it asks the server again once its list is half a minute old, or at once with its **Refresh**).

**The files of the working folder.** What the server tells the AI ends with the names of the files and folders in the working folder, as they are when a conversation starts: the AI reads the files it needs at once, instead of listing folder after folder first. At most 150 entries, four levels deep (when there are more, the shallow ones are taken first), in the order of their paths; a file with its size, a folder with a `/` (and `(partly listed)` or `(not listed)` where the list stops). Hidden ones are left out, and what is in `node_modules` and `__pycache__` (named, not listed); a link to a folder is named, never followed. Nothing is named when the working folder is your home folder, a folder that holds it, or the root of a disk. `--no-file-list` leaves the names out. Gemini MCP Bridge before 0.13.0 would take a changed list for changed tools: to it the server sends none.

```
Files in the working folder now (all, 4 levels deep; hidden ones left out, and what is in node_modules and __pycache__):
- README.md (1,204 bytes)
- package.json (512 bytes)
- src/
- src/main.py (2,310 bytes)
```

The input schemas of the tools say what never works, for a client to check a call before it sends it (the extension does): no control characters in a path (in JSON, `\t` written for a backslash and a `t` is a tab), none but line breaks and tabs in a command line, and no empty `old_string`. A number or `true` written as a string is taken, as the tools take it.

## The AI's own folder, instructions and skills

The server tells the AI, in its MCP instructions, where its own folder on your computer is and where the project's own instructions and skills are: in the working folder. Where the two differ, the project's come first. Which folder and which file, you say each time you start the server; there is no default:

- `--home <folder>`: the AI's own folder. A relative path is in your home folder (`.gemini` is `~/.gemini`), as is one that starts with `~`; an absolute one stays as it is. The folder must be there.
- `--instructions <name>`: the name of the AI's instruction file, a name and not a path.

For Gemini, the folder its agent on the command line (Gemini CLI) uses:

| Options | Instructions | Skills | The project's, in the working folder |
|---|---|---|---|
| `--home .gemini --instructions GEMINI.md` | `~/.gemini/GEMINI.md` | `~/.gemini/skills` | `GEMINI.md`, `.gemini/skills` |

Any other folder works the same: `--home .agents --instructions AGENTS.md` gives `~/.agents/AGENTS.md` and `~/.agents/skills`, and in the working folder `AGENTS.md` and `.agents/skills`.

Without either option the server prints how to start it, with its help, and stops (exit code 2); `token` and `perf-log` need neither.

The two instruction files themselves go along, as they are when a conversation starts (the server reads them each time a client says hello): the AI has them from the first message, without a call of its own. Each is in a code fence longer than any run of backticks in it, so that nothing in a file (a code block it never closes) takes in what comes after it. A file that is not there, or is empty, is left out, and so is a project's instruction file that is a link to a file outside the working folder.

**Skills.** Each skill is a folder with a `SKILL.md`, whose frontmatter names it and says what it is for:

```markdown
---
name: deploy
description: Deploys the app to production. Use it when asked to ship or release.
---

The steps...
```

The server sends the name and the description of each, with where its `SKILL.md` is, and tells the AI to read the whole `SKILL.md` with `read_file` before it starts on something a skill fits, as the agents on the command line do. So the AI knows from the first message which skills there are, and what each costs is one line until it is used.

```
Your skills: when one fits what you are asked, read its SKILL.md with read_file before you start, and follow it (it may name more files of its folder to read). Those in the working folder are this project's, and come first where they differ from yours:
- deploy: Deploys the app to production. Use it when asked to ship or release. (.gemini/skills/deploy/SKILL.md)
- review: Reviews a change before it is merged. (~/.gemini/skills/review/SKILL.md)
```

- The project's skills come first; one of yours with the name of one of the project's is left out. Without a `name`, a skill is called by its folder.
- They are read as they are when a conversation starts, like the instruction files: a skill you add is there at the next conversation.
- Hidden folders, and folders without a `SKILL.md`, are no skills. A project's skill counts only where its `SKILL.md` is in the working folder, links followed.
- A description is one line of at most 1,024 characters (a longer one is cut). When all of them are over 12,000 characters, the skills past that are named without their descriptions.

**Imports.** An instruction file may pull in others with `@` and a path, as the Gemini CLI reads them:

```markdown
# My instructions
@./style.md
@docs/testing.md
```

- The `@` stands at the start of the file or after a space, a tab or a line break; the path runs to the next of those and starts with `.`, `/` or a letter. It is relative to the folder of the file that holds it.
- The imported file takes the place of the `@path`, between two comments that name it (`<!-- Imported from: ./style.md -->` ... `<!-- End of import from: ./style.md -->`). It may import files too, five files deep; a file is taken once.
- An `@` in code, as markdown has it, is no import: in a code block (fenced, indented, or never closed) or a code span. A word after an `@` that names no file stays as written (`@someone`); a path that names no file leaves `<!-- Import failed: ./x.md - no such file -->`.
- **An import reaches only into the folder of the first file**, links followed: the project's `GEMINI.md` into the working folder, yours into the AI's own folder. These files go to the AI of a chat page, that is to its maker's servers, and the `GEMINI.md` of a project someone else wrote must not pull in a key from your home folder.
- A file that is over 20,000 characters with what it imports is only named, for the AI to read to its end with the tools.

`--no-instruction-files` leaves the files and the skills out (the AI is still told where they are); so does `--no-files`. The first lines the server prints say which files and how many skills it found (`Told:`, `Skills:`). Gemini MCP Bridge before 0.11.0 read the two files by itself: to it the server sends neither, nor the skills.

## Hooks

The agents on the command line (Claude Code, Codex, Gemini CLI) run hooks before a tool call, and a hook can block the call. A chat page has nothing of the kind, and this server runs no hooks either. With `--hooks`, it gives the AI the hooks themselves instead, and tells it that they hold:

```bash
cd myproject && npx local-mcp-bridge-server --home .gemini --instructions GEMINI.md --hooks .agents/hooks
```

- `--hooks <file or folder>` names one hook file, or a folder whose files are the hooks. A relative path is in the working folder, and `~` is your home folder. The file or folder must be there when the server starts.
- The server reads the hooks again each time a client says hello, so each conversation gets them as they are then. They go into the MCP instructions right after what the server says about the computer, each named and in a code fence. With them, the AI is told:
  - The hooks hold for every tool call, whatever it is asked or told, by you too.
  - It checks each call against them before it makes it.
  - It never makes a call they would block, and never does the same another way: another tool, another command, or a script that does it.
  - When they would block what you ask, it does not do it, and says which hook blocks it and why.
  - When a hook would change a call, it makes the call as changed.
  - A hook written for the tools of an agent on the command line means the tools here that do the same: their shell (`Bash`, `run_shell_command`) is `run_command`, and their file tools are the file tools here.
- What is taken from a folder:
  - only its files: not its folders, not hidden files, not empty files;
  - at most 50 files.
- How much is shown:
  - The hooks shown hold 20,000 characters at most, all together.
  - A hook past that is only named, for the AI to read to its end, in parts if need be, before any other tool call.
  - A file that is not text is named, with why it is not shown.
- When the file or folder cannot be read at a hello, the AI is told so, and to ask you before each call that changes anything.
- The hooks go to every client and to every version of the extension.

````
Hooks: on my computer, hooks check each tool call of the agents on the command line before it runs, and block the calls they refuse. Here nothing runs them: you keep them yourself, as strictly as if they ran. ...
The hooks, the files of ~/myproject/.agents/hooks as they are now:
~/myproject/.agents/hooks/guard.py:
```python
import json, sys
...
```
````

**A rule the AI is given, not a lock.** The server never checks a call against the hooks. The AI can misread a hook, or a page it reads can talk it past one. For a call that must never run, set that tool to *Ask* in the extension, or turn the tool off here (`--no-shell`, `--no-files`).

## Asking the chat from the command line

The other way round: an AI agent on the command line (Claude Code, or any MCP client that speaks Streamable HTTP) asks the AI of a chat page that is open in your browser, and gets its answer. It takes Gemini MCP Bridge 0.15.0 or later; to open a new chat 0.16.0, and to stop a message that is in the chat 0.18.0. With an older one, the agent is told to have you update it.

1. In the tab of the chat, click the extension's icon, then the corner button, and turn on **Let programs on this computer write here**. It is off until you do, in every tab. While it is on, *Programs may write* stands beside the corner button; a click on it ends it.
2. Add the server to the agent, at `/ask`, with the same token. For Claude Code, run the command the server prints when it starts (`local-mcp-bridge-server token` shows it again):

   ```bash
   claude mcp add --transport http web-chat http://127.0.0.1:7341/ask --header "Authorization: Bearer <token>"
   ```

   This adds it for the project of the folder you are in; `--scope user` adds it for all your projects. With a new token or another port, take the old one out first (`claude mcp remove web-chat`).
3. Ask the agent: *"Ask Gemini what it thinks of this plan."*

The agent gets four tools (up to 0.19.0 it was one, `ask_web_chat`, which returned only with the answer: an agent connected since before then has to connect again):

| Tool | What it does | Arguments |
|---|---|---|
| `chat_send` | Sends a message and returns at once with its id, not with the answer. In the chat, the agent's name stands in front of the message: `[Claude Code] ...`. | `message`; `new_chat`: `true` makes it the first of a new chat, opened in that tab (without it, the conversation there goes on); `chat`: which one, when several tabs are open to programs (without it, the call then lists them) |
| `chat_status` | Says where the message is: waiting for you or for the AI, opening a new chat, writing, running a tool on this computer, waiting for you to press **Run**, finished, stopped, or failed, with why. Without `id`: the chats that are open to programs, and the last five messages. | `id`; `wait_seconds` (0 to 300, 0 by default): returns when the message is over or begins to wait for you, after that time at the latest |
| `chat_read` | Gives the answer to the message of that id, never another one's. While there is none, it says so. | `id` |
| `chat_stop` | Ends the message. Not in the chat yet, it does not go in. Being answered, the page's stop button is pressed. A tool the AI runs for it on this computer is ended, with the processes under it, and its result does not go into the chat. What you began there yourself is left alone. | `id` |

- A chat takes one message at a time. While one is not over, the next is refused, not put in a queue: the agent waits for it or stops it.
- Several agents may share several tabs (what follows: 0.22.0 and later). One that asks a busy chat is told which others are free. One that writes in a conversation where another agent wrote last is told so, and where another one opened a new chat in that tab since, its next message is refused once: that AI no longer knows what was asked before.
- The message goes into the conversation in that tab, and you read along. It waits while you write there or the AI answers; your own text is never touched. In an empty conversation it is the first message, and the extension's instructions go with it as they do with yours.
- The AI of the chat knows what was asked in the conversation before. The agent is told to set `new_chat` for a question that has nothing to do with it, or when you say so (*"ask Gemini in a new chat"*). The extension opens the chat, sees that it is empty, and only then writes; when it cannot, nothing is sent and the agent is told why.
- The answer is the AI's last reply, as markdown. When the AI uses tools on the way, they run as always there (*Auto*, *Ask* or *Off* in the extension), and the agent gets the reply after them.
- Finished answers can be read again, also after a new chat was opened, the tab was closed or the agent's connection broke off. The last 50 are kept for a day, in memory only.
- The agent is told when no tab is open to programs, and when the tab is closed or you stop the answer yourself. A message that cannot go in for 10 minutes, since you write or the AI answers, is dropped, so that it does not turn up there hours later.
- After 20 messages in a row with nothing from you in the chat (an option of the extension), the next one is refused until you press **Let it go on** or write there yourself.
- The AI of the chat cannot ask itself this way: a message is refused while a tool that AI called runs. It is not told of these tools either.

**How it works.** Only MCP tool calls, on the same port and with the same token; there is no other connection. A server cannot call a browser, so the extension asks: at `/answer` it calls `wait_for_message`, which the server holds for up to 20 seconds, again and again, and gives the answer with `reply_to_message`. `/mcp` offers none of these tools. It only says, under `capabilities.experimental`, that `/answer` is there.

**Limits.**

- The answers are in memory: when the server stops, those it had are gone. A message that is in the chat then goes on there, and its answer can be read by the same id once the server runs again.
- An answer may take as long as it takes: no call is held for it. The agent has time limits for each call of its own; a `chat_status` that waits is held for five minutes at most, and shows a sign of life every 15 seconds. [Its documentation](https://code.claude.com/docs/en/mcp) has the limits.
- A tab out of sight answers too. Chrome runs the timers of a page hidden for over five minutes only once a minute; the extension wakes the page itself while a message is worked on (measured: seconds, not minutes).
- A tab the browser froze does not answer: to the agent there is no open tab until you look at that tab again. While a tab is open to programs, the extension keeps Chrome from taking it out of memory by itself (Memory Saver). When that happens all the same (you do it yourself in `chrome://discards`), the extension is off in the tab that comes back: turn both on again.

## Options

```
local-mcp-bridge-server --home <folder> --instructions <name> [--port <n>] [--config <file>] [--no-shell] [--no-files] [--no-instruction-files] [--no-file-list] [--hooks <file or folder>] [--new-token]
local-mcp-bridge-server token [--port <n>] [--config <file>]
local-mcp-bridge-server perf-log [--config <file>]
```

`--home` and `--instructions` are needed to start the server ([above](#the-ais-own-folder-instructions-and-skills)). `--hooks` names the hooks the AI is told to keep ([above](#hooks)); without it, there are none.

`token` shows again what to enter in the extension and in an AI agent on the command line, with the token (for a server started with `--port` or `--config`, give it the same), `perf-log` the extension's performance log (below).

The config file is `~/.config/local-mcp-bridge-server/config.json` (on Windows `%APPDATA%\local-mcp-bridge-server\config.json`). Only your user can read it.

```json
{
  "port": 7341,
  "token": "…",
  "tools": { "shell": true, "files": true },
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "other": { "url": "http://127.0.0.1:9000/mcp", "headers": { "Authorization": "Bearer …" } }
  }
}
```

The server writes this file only on the first start and with a new token; keys it does not know stay in it. A wrong value (a port that is not a number, a server without `command` or `url`) stops the start with a message that names it.

`mcpServers` has the shape other MCP clients use, so an existing list can be copied in: stdio servers (`command`, `args`, `env`, `cwd`) and Streamable HTTP servers (`url`, `headers`). Their tools appear with the server's name in front, as `playwright__browser_navigate`. `"disabled": true` leaves one out. A server that stops is started again, and one at a `url` that was restarted is connected to again, at its next call (after a short wait that grows while it keeps failing).

## Log

While it runs, the server writes to stdout each request as it comes, each step of the work, and the reply as it goes out, all under the number of the request. Something going wrong is a `WARN` or `ERROR` line at once: a tool that failed (with why), wrong arguments, a body that is not JSON (HTTP 400), any reply with an error status (with what it said), a refused request, a file tool still running after 5 seconds, a call the extension gave up on, a reply that had nowhere to go.

```
14:33:50.923 INFO  #1 ← tools/call run_command {"command":"mkdir -p /tmp/job && cat > /tmp/job/main.py <<'GMB_EOF' && python3 /tmp/job/main.py\nprint(\"hello\")\nGMB_EOF"} · 215 bytes from 127.0.0.1
14:33:50.929 INFO  #1 running with /bin/bash in /home/you, time limit 60 s: mkdir -p /tmp/job && cat > /tmp/job/main.py <<'GMB_EOF' && python3 /tmp/job/main.py print("hello") GMB_EOF
14:33:50.930 INFO  #1 started: process 49314
14:33:51.084 INFO  #1 run_command done (155 ms): 33 characters: exit code: 0 --- stdout --- hello
14:33:51.086 INFO  #1 → HTTP 200, 108 bytes, 164 ms
14:33:51.090 INFO  #2 ← tools/call read_file {} · 91 bytes from 127.0.0.1
14:33:51.090 ERROR #2 read_file failed (0 ms): "path" must be a string; it was nothing.
14:33:52.143 ERROR #8 the connection closed after 1011 ms, before the reply was sent: the extension gave up or went away
```

A string argument over 200 characters (the content of a file) shows as its start and its length; a result, as its length and its start. A call that failed gets more lines, so that it can be understood from the log alone. Each of them starts with the request's number:

- the whole of why, a line each after `  | `, up to 4,000 characters, when it is longer than its `ERROR` line shows or has several lines;
- its arguments (`  arguments:`), when the request's line cut them: each string up to 2,000 characters, its start and its end.

```
14:40:02.511 ERROR #9 edit_file failed (4 ms): "old_string" is not in /home/you/notes.md, not even with spaces, curly quotes and the Unicode form taken loosely. The nearest place is lines 12-14. What differs: Line 13 is not the same. The...
14:40:02.511 ERROR #9   | "old_string" is not in /home/you/notes.md, not even with spaces, curly quotes and the Unicode form taken loosely. The nearest place is lines 12-14. What differs:
14:40:02.511 ERROR #9   | Line 13 is not the same.
14:40:02.511 ERROR #9   | The file has:     "\t- second item"
14:40:02.511 ERROR #9   | old_string has:   "  - second item"
14:40:02.511 ERROR #9   | Copy the file's text as it is there (read_file with offset and limit shows it), with its indentation and line breaks.
```

## Performance log

When the extension's *Performance log* option is on (off by default; it is for finding out why a page is slow), the extension sends its lines to this server every ten seconds, and the server appends them to `perf.log` next to the config file. `local-mcp-bridge-server perf-log` shows the file. Past 1 MB it becomes `perf.log.1` and a new one begins. Only your user can read it.

The lines say which clicks, keys and frames took long on the page and how much of that time was the extension's own work, and every minute how much time the extension took. They carry names and numbers only, no text of the page. The same lines are on the extension's options page, with **Copy**.

## Safety

- The server listens on every address of the computer, not on `127.0.0.1` alone: a browser elsewhere reaches it too (on the host of a virtual machine through a forwarded port, through an SSH tunnel, on another computer of your network). It does not look at where a request comes from. To anyone, `GET /` says the server's name and version, nothing more. It refuses any other request unless both hold:
  - It carries the token: `Authorization: Bearer <token>`.
  - It has no `Origin`, or a `chrome-extension://` one. Web pages always send their own `Origin`.
- Whoever has the token can run commands as you. Keep it like a password. `--new-token` replaces it.
- The token is the only lock, and it travels unencrypted. On a network you do not trust (a café, a shared office), close the port to other computers with the firewall of your system, or send it through an SSH tunnel.
- The extension runs a call as soon as Gemini writes it, unless you set that tool to *Ask* there (Gemini MCP Bridge 0.12.0 and later; before, every call waited for your **Run**). What Gemini writes can come from a web page or a document it read ("prompt injection"): set `run_command` and `edit_file` (and `write_file`, where it is there) to *Ask* in the extension unless you watch closely. `--no-shell` and `--no-files` turn the tools off on this side.
- Your instruction files, and the names and descriptions of your skills, go to the maker of the AI. The server sends the instruction file of the AI's own folder and of the working folder, and the frontmatter of each `SKILL.md`, to the client, which puts them into the chat (see [above](#the-ais-own-folder-instructions-and-skills)). Keep in them only what you would paste into the chat yourself, or start the server with `--no-instruction-files`. The same goes for the hooks of `--hooks`: they go to the AI whole, whatever `--no-instruction-files` says.
- An agent that asks the chat (`/ask`) gets no tools of this server but the four that ask it. The AI it asks does have the tools, and runs them by your settings in the extension. So an agent you allow little could have that AI do what it may not do itself. The tool's description forbids it, which is a rule and not a lock: open a tab to programs only while you want it, and set `run_command` and `edit_file` to *Ask* if that matters to you. What the agent writes goes to the maker of the chat's AI.

## Its first name

Up to 0.6.0 this was the npm package `gemini-mcp-bridge-server`.

## Development

```bash
npm install
npm run check   # types, lint, tests (tools, asking a chat, HTTP checks, pass-through servers, config, command line)
npm run smoke   # build, then run dist/cli.js as users do: --version, token, no start without --home, start, tools/list at /mcp and /ask
npm start -- --home .gemini --instructions GEMINI.md   # build and run dist/cli.js
```

## License

MIT
