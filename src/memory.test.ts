import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { FILE_CHARS, findImports, instructionFile, instructionFilesThere, instructionName, instructionNote, ownFolder, type Own } from "./memory.ts";
import { frontmatter, skillsIndex, skillsThere } from "./skills.ts";

const WIN = process.platform === "win32";
// the real path, as the system gives it: imports are held to the real folder of the first file (/var is a link to
// /private/var on macOS, and the temp folder of Windows comes with a short name, RUNNER~1)
const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "gmbs-memory-")));
after(() => rmSync(dir, { recursive: true, force: true }));

function write(path: string, text: string): string {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
}

/** Gemini's folder in `home`, as --home .gemini --instructions GEMINI.md give it. */
const gem = (home: string): Own => ({ dir: join(home, ".gemini"), file: "GEMINI.md" });

/** A skill: its folder with a SKILL.md, the frontmatter given. */
const skill = (path: string, front: string, body = "Steps.\n") => write(`${path}/SKILL.md`, `---\n${front}\n---\n\n${body}`);
describe("imports of an instruction file", () => {
  it("are paths after an @ at the start or after white space, starting with a dot, a slash or a letter", () => {
    const paths = (text: string) => findImports(text).map((i) => i.path);
    assert.deepEqual(paths("@./a.md and @../b.md\n@/abs/c.md\t@docs/d.md"), ["./a.md", "../b.md", "/abs/c.md", "docs/d.md"]);
    // an address, a decorator of another word, a number, an @ alone
    assert.deepEqual(paths("me@example.com x@./a.md @1st @ @-x"), []);
    // in code, between as many backticks as open it
    assert.deepEqual(paths("`@./inline.md` and ``a ` @./two.md``\n```\n@./fenced.md\n```\n@./real.md"), ["./real.md"]);
    // as markdown has it: backticks with no match of their length open no code, nor does an escaped one; a code
    // block that is indented or never closed is code
    assert.deepEqual(paths("``\n\n@./a.md\n\n```\n```"), ["./a.md"]);
    assert.deepEqual(paths("Type \\` for a backtick.\n\n@./b.md\n\nRun `x`."), ["./b.md"]);
    assert.deepEqual(paths("    @./indented.md\n\n```\n@./open.md"), []);
    const [imp] = findImports("see @./a.md now");
    assert.deepEqual([imp.start, imp.end], [4, 11]);
  });

  it("are replaced by the files they name, relative to the file that holds them, also inside those", async () => {
    write("p1/sub/deep.md", "deep text");
    write("p1/sub/part.md", "part with @./deep.md inside");
    const root = write("p1/GEMINI.md", "Top.\n@./sub/part.md\nEnd.\n");
    assert.equal(
      await instructionFile(root),
      "Top.\n<!-- Imported from: ./sub/part.md -->\npart with <!-- Imported from: ./deep.md -->\ndeep text\n<!-- End of import from: ./deep.md --> inside\n<!-- End of import from: ./sub/part.md -->\nEnd.\n",
    );
  });

  it("take a file once, and stop five files deep", async () => {
    write("p2/a.md", "A @./b.md");
    write("p2/b.md", "B @./a.md @./GEMINI.md");
    assert.equal(
      await instructionFile(write("p2/GEMINI.md", "@./a.md\n@./a.md")),
      "<!-- Imported from: ./a.md -->\nA <!-- Imported from: ./b.md -->\nB <!-- File already processed: ./a.md --> <!-- File already processed: ./GEMINI.md -->\n<!-- End of import from: ./b.md -->\n<!-- End of import from: ./a.md -->\n<!-- File already processed: ./a.md -->",
    );
    for (let i = 1; i <= 6; i++) write(`p3/n${i}.md`, i < 6 ? `${i} @./n${i + 1}.md` : "6");
    const deep = (await instructionFile(write("p3/GEMINI.md", "@./n1.md"))) ?? "";
    assert.ok(deep.includes("5 @./n6.md"), deep);
    assert.ok(!deep.includes("Imported from: ./n6.md"), deep);
  });

  it("say so when a path names no file, and leave a word that is no path as written", async () => {
    assert.equal(
      await instructionFile(write("p4/GEMINI.md", "@./missing.md, ask @alice or @docs/none.md; see https://x.test and @https://x.test/a.md")),
      "<!-- Import failed: ./missing.md, - no such file --> ask @alice or <!-- Import failed: docs/none.md; - no such file --> see https://x.test and <!-- Import failed: https://x.test/a.md - not a path -->",
    );
    // a folder, and a file that is not text
    mkdirSync(join(dir, "p4", "folder"));
    writeFileSync(join(dir, "p4", "bin.dat"), Buffer.from([1, 0, 2]));
    assert.equal(await instructionFile(write("p4/GEMINI.md", "@./folder @./bin.dat")), "<!-- Import failed: ./folder - not a file --> <!-- Import failed: ./bin.dat - not a text file -->");
  });

  it("reach only into the folder of the first file, links followed", async () => {
    write("secret.txt", "the key");
    write("p5/inner/ok.md", "inner @../../secret.txt");
    const root = write("p5/GEMINI.md", "@../secret.txt @./inner/ok.md");
    const out = (await instructionFile(root)) ?? "";
    assert.ok(!out.includes("the key"), out);
    assert.equal(out.split(`outside ${join(dir, "p5")} -->`).length - 1, 2, out);
    if (!WIN) {
      symlinkSync(join(dir, "secret.txt"), join(dir, "p5", "link.md"));
      const linked = (await instructionFile(write("p5/GEMINI.md", "@./link.md"))) ?? "";
      assert.match(linked, /^<!-- Import failed: \.\/link\.md - outside /);
    }
  });

  it("take a file with a very long run of spaces in it at once", async () => {
    const text = `x${" ".repeat(200_000)}y`;
    write("p7/wide.md", `${text}  \n`);
    const start = performance.now();
    assert.equal(await instructionFile(write("p7/GEMINI.md", "@./wide.md")), `<!-- Imported from: ./wide.md -->\n${text}\n<!-- End of import from: ./wide.md -->`);
    assert.ok(performance.now() - start < 2000, `${Math.round(performance.now() - start)} ms`);
  });

  it("is not there when the file is missing, empty or a folder", async () => {
    assert.equal(await instructionFile(join(dir, "none", "GEMINI.md")), undefined);
    assert.equal(await instructionFile(write("p6/GEMINI.md", " \n")), undefined);
    assert.equal(await instructionFile(join(dir, "p6")), undefined);
  });
});

describe("what the AI is told about its own folder", () => {
  const FOLDER =
    "Your own folder on my computer is ~/.gemini: your standing instructions are in ~/.gemini/GEMINI.md, your skills in ~/.gemini/skills " +
    "(a folder for each skill, whose SKILL.md says when and how to use it). " +
    "In the working folder, GEMINI.md and .gemini/skills (where there are) are that project's own instructions and skills, and come first where they differ from yours.";

  it("names the folders, and nothing more when there are no files or they are turned off", async () => {
    const home = join(dir, "home0");
    const work = join(dir, "work0");
    mkdirSync(home);
    mkdirSync(work);
    assert.equal(await instructionNote(work, gem(home), true, home), FOLDER);
    write("home0/.gemini/GEMINI.md", "Answer in Korean.\n");
    assert.equal(await instructionNote(work, gem(home), false, home), FOLDER);
    assert.deepEqual(await instructionFilesThere(work, gem(home)), [join(home, ".gemini", "GEMINI.md")]);
  });

  it("gives the two instruction files as they are now, each named and in a fence", async () => {
    const home = join(dir, "home1");
    const work = join(dir, "work1");
    write("home1/.gemini/GEMINI.md", "Answer in Korean.\n\n");
    write("work1/GEMINI.md", "Run npm test before you say it works.\n@./docs/style.md\n");
    write("work1/docs/style.md", "Two spaces.");
    assert.equal(
      await instructionNote(work, gem(home), true, home),
      [
        FOLDER,
        "Your standing instructions, from ~/.gemini/GEMINI.md as it is now. Follow them:",
        "~/.gemini/GEMINI.md:",
        "```markdown",
        "Answer in Korean.",
        "```",
        "This project's instructions, from GEMINI.md in the working folder as it is now; they come first where they differ from yours. Follow them:",
        "GEMINI.md in the working folder:",
        "```markdown",
        "Run npm test before you say it works.\n<!-- Imported from: ./docs/style.md -->\nTwo spaces.\n<!-- End of import from: ./docs/style.md -->",
        "```",
      ].join("\n"),
    );
    assert.deepEqual(await instructionFilesThere(work, gem(home)), [join(home, ".gemini", "GEMINI.md"), join(work, "GEMINI.md")]);
    // as they are now: read again each time
    write("home1/.gemini/GEMINI.md", "Answer in French.");
    assert.match(await instructionNote(work, gem(home), true, home), /\nAnswer in French\.\n/);
    // the fence is longer than any run of backticks in the file: one never closed there does not make code of what follows
    write("home1/.gemini/GEMINI.md", "Example:\n```bash\nls");
    assert.match(await instructionNote(work, gem(home), true, home), /GEMINI\.md:\n````markdown\nExample:\n```bash\nls\n````\n/);
  });

  it("takes the project's file only where it is in the working folder, links followed", { skip: WIN && "links need rights on Windows" }, async () => {
    const home = join(dir, "home8");
    const work = join(dir, "work8");
    const mine = write("home8/.gemini/GEMINI.md", "Mine.\n");
    write("home8/key", "the key");
    write("work8/docs/rules.md", "Rules.\n");
    symlinkSync(join(home, "key"), join(work, "GEMINI.md"));
    assert.ok(!(await instructionNote(work, gem(home), true, home)).includes("the key"));
    assert.deepEqual(await instructionFilesThere(work, gem(home)), [mine]);
    rmSync(join(work, "GEMINI.md"));
    symlinkSync(join(work, "docs", "rules.md"), join(work, "GEMINI.md"));
    assert.match(await instructionNote(work, gem(home), true, home), /\nGEMINI\.md in the working folder:\n```markdown\nRules\.\n```$/);
    // the AI's own may be a link to anywhere: the user made it
    rmSync(mine);
    symlinkSync(join(work, "docs", "rules.md"), mine);
    assert.match(await instructionNote(join(dir, "nowhere8"), gem(home), true, home), /\nRules\.\n/);
  });

  it("only names a file that is too long with what it imports, and gives one file once", async () => {
    const home = join(dir, "home2");
    write("home2/.gemini/GEMINI.md", `@./big.md\n`);
    write("home2/.gemini/big.md", "x".repeat(FILE_CHARS));
    const note = await instructionNote(join(dir, "nowhere"), gem(home), true, home);
    assert.match(note, /\n~\/\.gemini\/GEMINI\.md has 20,0\d\d characters \(with what it imports\), too many to show here: read it to its end before you start \(where a result is cut in the middle, the missing lines too, with offset and limit\)\.$/);
    assert.ok(!note.includes("xxxx"), note.slice(0, 600));
    // started in Gemini's own folder: its file is not the project's too
    write("home2/.gemini/GEMINI.md", "Mine.");
    const once = await instructionNote(join(home, ".gemini"), gem(home), true, home);
    assert.equal(once.split("Mine.").length - 1, 1, once);
    assert.ok(!once.includes("GEMINI.md in the working folder:"), once);
  });

  it("takes the folder and the file name it is given, and the project's of the same names", async () => {
    const home = join(dir, "home3");
    const work = join(dir, "work3");
    write("home3/.claude/CLAUDE.md", "Mine.\n");
    write("home3/.gemini/GEMINI.md", "Not mine now.\n");
    write("work3/CLAUDE.md", "The project's.\n");
    write("work3/GEMINI.md", "Not the project's now.\n");
    const note = await instructionNote(work, { dir: join(home, ".claude"), file: "CLAUDE.md" }, true, home);
    assert.ok(note.startsWith("Your own folder on my computer is ~/.claude: your standing instructions are in ~/.claude/CLAUDE.md, your skills in ~/.claude/skills "), note);
    assert.ok(note.includes("In the working folder, CLAUDE.md and .claude/skills (where there are) are that project's own"), note);
    assert.match(note, /\n~\/\.claude\/CLAUDE\.md:\n```markdown\nMine\.\n```\n/);
    assert.match(note, /\nCLAUDE\.md in the working folder:\n```markdown\nThe project's\.\n```$/);
    assert.ok(!note.includes("Not mine now.") && !note.includes("Not the project's now."), note);
    // a folder outside the home folder is named as it is
    const elsewhere = await instructionNote(work, { dir: join(dir, "agent"), file: "AGENTS.md" }, false, home);
    assert.ok(elsewhere.startsWith(`Your own folder on my computer is ${join(dir, "agent")}: your standing instructions are in ${join(dir, "agent", "AGENTS.md")}, `), elsewhere);
    assert.ok(elsewhere.includes("In the working folder, AGENTS.md and agent/skills (where there are)"), elsewhere);
  });
});

describe("--home and --instructions", () => {
  it("--home: a relative path and ~ are in the home folder, an absolute one stays; the folder must be there", () => {
    const home = join(dir, "home4");
    mkdirSync(join(home, ".gemini"), { recursive: true });
    assert.equal(ownFolder(".gemini", home), join(home, ".gemini"));
    assert.equal(ownFolder(" .gemini/ ", home), join(home, ".gemini"));
    assert.equal(ownFolder("~/.gemini", home), join(home, ".gemini"));
    assert.equal(ownFolder("~", home), home);
    assert.equal(ownFolder(join(home, ".gemini"), join(dir, "elsewhere")), join(home, ".gemini"));
    assert.throws(() => ownFolder(".claude", home), { message: `--home .claude: there is no folder ${join(home, ".claude")}` });
    write("home4/a-file", "");
    assert.throws(() => ownFolder("a-file", home), { message: `--home a-file: ${join(home, "a-file")} is not a folder` });
    assert.throws(() => ownFolder(" ", home), { message: "--home must not be empty" });
  });

  it("--instructions: the name of a file, not a path", () => {
    assert.equal(instructionName("GEMINI.md"), "GEMINI.md");
    assert.equal(instructionName(" AGENTS.md "), "AGENTS.md");
    for (const bad of ["", " ", ".", "..", "docs/GEMINI.md", "docs\\GEMINI.md", "a\nb.md"]) assert.throws(() => instructionName(bad), /^Error: --instructions takes the name of a file, as GEMINI\.md, not /, JSON.stringify(bad));
  });
});

describe("skills", () => {
  it("are read from the frontmatter of SKILL.md as YAML writes it", () => {
    assert.deepEqual(frontmatter("---\nname: deploy\ndescription: Deploys the app. Use it to ship.\n---\nBody"), { name: "deploy", description: "Deploys the app. Use it to ship." });
    // quoted
    assert.deepEqual(frontmatter("---\nname: \"a \\\"b\\\" \\u00e9\"\ndescription: 'It''s here'\n---\n"), { name: 'a "b" é', description: "It's here" });
    // a comment after a plain one; a value over more lines, plain or as a block; Windows line ends
    assert.equal(frontmatter("---\ndescription: plain # a comment\n---\n").description, "plain");
    assert.equal(frontmatter("---\ndescription: first line\n  second line\nname: x\n---\n").description, "first line second line");
    assert.equal(frontmatter("---\ndescription: >-\n  Folded\n  text.\n\n  More.\nallowed-tools: Read\n---\n").description, "Folded text. More.");
    assert.equal(frontmatter("---\r\ndescription: |\r\n  Kept\r\n---\r\n").description, "Kept");
    // none, or one never closed
    assert.deepEqual(frontmatter("# Deploy\n\nname: x\n"), {});
    assert.deepEqual(frontmatter("---\nname: x\n"), {});
  });

  it("go to the AI by name and description, the project's first, the AI's own where the project has none of that name", async () => {
    const home = join(dir, "home5");
    const work = join(dir, "work5");
    skill("home5/.gemini/skills/deploy", "name: deploy\ndescription: Mine.");
    skill("home5/.gemini/skills/review", "name: review\ndescription: Reviews a change.");
    // no name: the folder's; no description: the name alone
    skill("home5/.gemini/skills/bare", "other: 1");
    // not skills: a file, a folder without SKILL.md, a hidden folder
    write("home5/.gemini/skills/notes.md", "not a skill");
    mkdirSync(join(home, ".gemini", "skills", "empty"));
    skill("home5/.gemini/skills/.hidden", "name: hidden\ndescription: Hidden.");
    skill("work5/.gemini/skills/deploy", "name: deploy\ndescription: The project's.");
    const skills = await skillsThere(join(home, ".gemini"), work);
    assert.deepEqual(
      skills.map((s) => [s.name, s.description, s.project]),
      [
        ["deploy", "The project's.", true],
        ["bare", "", false],
        ["review", "Reviews a change.", false],
      ],
    );
    const note = (await instructionNote(work, gem(home), true, home)).split("\n");
    assert.match(note.at(-4) ?? "", /^Your skills: when one fits what you are asked, read its SKILL\.md with read_file before you start, and follow it /);
    assert.deepEqual(note.slice(-3), [
      "- deploy: The project's. (.gemini/skills/deploy/SKILL.md)",
      "- bare (~/.gemini/skills/bare/SKILL.md)",
      "- review: Reviews a change. (~/.gemini/skills/review/SKILL.md)",
    ]);
    // as they are now; only where they are when turned off
    skill("home5/.gemini/skills/review", "name: review\ndescription: Reviews a pull request.");
    assert.ok((await instructionNote(work, gem(home), true, home)).endsWith("- review: Reviews a pull request. (~/.gemini/skills/review/SKILL.md)"));
    assert.ok(!(await instructionNote(work, gem(home), false, home)).includes("Your skills"));
    // started in the home folder: the project's skills folder is the AI's own, and its skills are given once
    const fromHome = await skillsThere(join(home, ".gemini"), home);
    assert.deepEqual(
      fromHome.map((s) => [s.name, s.project]),
      [
        ["bare", false],
        ["deploy", false],
        ["review", false],
      ],
    );
  });

  it("of a project are read only where their SKILL.md is in the working folder", { skip: WIN && "links need rights on Windows" }, async () => {
    const work = join(dir, "work6");
    skill("outside6/secret", "name: secret\ndescription: From outside.");
    skill("work6/.gemini/skills/inside", "name: inside\ndescription: Inside.");
    mkdirSync(join(work, ".gemini", "skills", "linked"));
    symlinkSync(join(dir, "outside6", "secret", "SKILL.md"), join(work, ".gemini", "skills", "linked", "SKILL.md"));
    symlinkSync(join(dir, "outside6", "secret"), join(work, ".gemini", "skills", "folder"));
    skill("work6/elsewhere", "name: moved\ndescription: Linked from inside.");
    symlinkSync(join(work, "elsewhere"), join(work, ".gemini", "skills", "moved"));
    const skills = await skillsThere(join(dir, "nobody", ".gemini"), work);
    assert.deepEqual(
      skills.map((s) => s.name),
      ["inside", "moved"],
    );
  });

  it("are cut to one line and a length, and past the size of the list named without their descriptions", async () => {
    const home = join(dir, "home7");
    skill("home7/.gemini/skills/long", `name: long\ndescription: ${"x".repeat(2000)}`);
    skill("home7/.gemini/skills/lines", 'description: "one\\ttwo\\nthree"');
    const [lines, long] = await skillsThere(join(home, ".gemini"), join(dir, "nowhere7"));
    assert.equal(lines.description, "one two three");
    assert.equal(long.description.length, 1024);
    assert.ok(long.description.endsWith("xx…"), long.description.slice(-20));
    const many = Array.from({ length: 5 }, (_, i) => ({ name: `s${i}`, description: "d".repeat(50), file: join(dir, `s${i}`, "SKILL.md"), project: false }));
    const header = skillsIndex(many.slice(0, 1), dir, () => "P").split("\n")[0];
    // a full line is 60 characters: room for one and a bit
    const index = skillsIndex(many, dir, () => "P", header.length + 120).split("\n");
    assert.deepEqual(index.slice(1), [
      `- s0: ${"d".repeat(50)} (P)`,
      "- s1 (P)",
      "- s2 (P)",
      "- s3 (P)",
      "- s4 (P)",
      "(The last 4 without their descriptions: too many to show here. Their SKILL.md says what each is for.)",
    ]);
    assert.equal(skillsIndex([], dir, () => "P"), "");
  });
});
