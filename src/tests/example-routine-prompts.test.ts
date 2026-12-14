/**
 * The failure paths every routine prompt of the example states (#32): an engine that did not install and a push that
 * conflicts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "..", "..", "examples", "routines");
const prompts = (await readdir(DIR)).filter((name) => name.endsWith(".md"));
/** The text of one `## <title>` section, on one line. */
const section = (text: string, title: string) =>
  (text.split(`\n## ${title}\n`)[1] ?? "").split("\n## ")[0].replace(/\s+/g, " ");

describe("example routine prompts", () => {
  it("are the three of the guide", () => {
    assert.equal(prompts.length, 3);
  });

  for (const name of prompts) {
    it(`${name} stops in Setup when the engine has no dependencies installed`, async () => {
      const setup = section(await readFile(join(DIR, name), "utf8"), "Setup");

      assert.match(setup, /`\$ENGINE_DIR\/node_modules`/);
      assert.match(setup, /stop and report/);
    });

    it(`${name} aborts a conflicting rebase, stops and never force-pushes`, async () => {
      const failures = section(await readFile(join(DIR, name), "utf8"), "When a command fails");

      assert.match(failures, /conflict.*`git rebase --abort`, stop and report/);
      assert.match(failures, /Never force-push/);
    });
  }
});
