import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { consoleEncoding, LineDecoder } from "./code-page.ts";

/** "한글 디스크 볼륨" and "없습니다." in code page 949. */
const KOREAN = Buffer.from("c7d1b1db20b5f0bdbac5a920babcb7fd", "hex");
const NONE = Buffer.from("bef8bdc0b4cfb4d92e", "hex");
const NEWLINE = Buffer.from("\r\n");
/** What a decoder makes of `bytes` that come in chunks of `size`. */
function decoded(bytes: Buffer, size: number, encoding = "euc-kr"): string {
  const d = new LineDecoder(() => encoding);
  let text = "";
  for (let i = 0; i < bytes.length; i += size) text += d.add(bytes.subarray(i, i + size));
  return text + d.end();
}

describe("the output of a command on Windows", () => {
  const mixed = Buffer.concat([KOREAN, NEWLINE, Buffer.from("깃은 UTF-8 é 🙂\nplain\n"), NONE, NEWLINE, Buffer.from("끝")]);

  it("is read line by line, as UTF-8 or in the console's code page", () => {
    assert.equal(decoded(mixed, mixed.length), "한글 디스크 볼륨\r\n깃은 UTF-8 é 🙂\nplain\n없습니다.\r\n끝");
  });

  it("does not depend on where the chunks end", () => {
    // each word of a line cut in the middle is still read whole
    for (let size = 1; size < 20; size++) assert.equal(decoded(mixed, size), "한글 디스크 볼륨\r\n깃은 UTF-8 é 🙂\nplain\n없습니다.\r\n끝", `chunks of ${size}`);
  });

  it("comes at once where nothing can be cut: a prompt, dots without a line break", () => {
    const d = new LineDecoder(() => "euc-kr");
    assert.equal(d.add(Buffer.from("Continue")), "Continue");
    assert.equal(d.add(KOREAN.subarray(0, 5)), "한글 ");
    assert.equal(d.add(KOREAN.subarray(5, 8)), "");
    assert.equal(d.end(), "디�");
  });

  it("asks for the code page only when a line is no UTF-8", () => {
    const d = new LineDecoder(() => assert.fail("asked"));
    assert.equal(d.add(Buffer.from("한글 é\n")) + d.end(), "한글 é\n");
  });

  it("is UTF-8 where the code page is not known", () => {
    assert.equal(consoleEncoding("no-such-shell"), "utf-8");
    assert.equal(decoded(Buffer.from([0x61, 0xff, 0x0a]), 3, "utf-8"), "a�\n");
  });
});
