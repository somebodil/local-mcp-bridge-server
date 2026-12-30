// The output of a command on Windows, as text. cmd.exe and many programs write in the console's code page (949 on a
// Korean Windows), others (git, Node.js) in UTF-8, often in the same output.

import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";

/** The code pages that Node.js can read. In the others (437, 850), only what is no English letter comes out wrong. */
const ENCODINGS: Record<number, string> = { 866: "ibm866", 932: "shift_jis", 936: "gbk", 949: "euc-kr", 950: "big5" };

/** The encoding of the code page that a new console of `shell` (cmd.exe) starts with. */
export function consoleEncoding(shell: string): string {
  try {
    // "Active code page: 949", in the language of the system
    const said = execFileSync(shell, ["/d", "/c", "chcp"], { encoding: "latin1", timeout: 5000, windowsHide: true });
    return ENCODINGS[Number(/(\d+)\D*$/.exec(said)?.[1])] ?? "utf-8";
  } catch {
    return "utf-8";
  }
}

/** Reads one stream: each line as UTF-8 where it is that, else in the encoding of the console. */
export class LineDecoder {
  /** The end of what came, when a character may go on in the next chunk. */
  private rest: Buffer = Buffer.alloc(0);
  private readonly encoding: () => string;

  /** `encoding`: asked for only when a line is no UTF-8. */
  constructor(encoding: () => string) {
    this.encoding = encoding;
  }

  add(chunk: Buffer): string {
    const all = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    // a byte below 0x40 (a line break, a space, a digit) is a character of its own in all of these encodings; one
    // from there on may be the second half of one, but not when no byte from 0x80 on stands before it
    let cut = all.length;
    while (cut > 0 && all[cut - 1] >= 0x40) cut--;
    const end = all.subarray(cut).some((b) => b >= 0x80) ? cut : all.length;
    // a copy: the chunk's memory is not held for a few bytes
    this.rest = Buffer.from(all.subarray(end));
    return this.read(all.subarray(0, end));
  }

  /** What was still held back. */
  end(): string {
    const rest = this.rest;
    this.rest = Buffer.alloc(0);
    return this.read(rest);
  }

  private read(bytes: Buffer): string {
    if (isUtf8(bytes)) return bytes.toString("utf8");
    let text = "";
    for (let at = 0; at < bytes.length; ) {
      const line = bytes.subarray(at, bytes.indexOf(0x0a, at) + 1 || bytes.length);
      text += isUtf8(line) ? line.toString("utf8") : new TextDecoder(this.encoding()).decode(line);
      at += line.length;
    }
    return text;
  }
}
