// Loaded before the tests (package.json, "test"): gives them a temporary folder of their own and removes it at the end.
// The server saves long outputs there for a day, and takes the folder's place from the system when its code is loaded.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "gmbs-temp-"));
process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir;
process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
