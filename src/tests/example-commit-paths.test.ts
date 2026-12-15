/**
 * Nothing the examples commit bypasses the compare-and-swap of the state commit (#134): the routine prompts commit
 * no state, and a workflow that names the view of the state (`portfolio.md`) guards it with `state-paths` (#193).
 * A routine commits what its Actions caller commits, state aside, so the last valid configuration the engine writes to
 * `state/config/` is never left behind (#219).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const EXAMPLES = join(import.meta.dirname, "..", "..", "examples");
/** Files and folders that are the engine's state or a view of it: only the engine's own state commit writes them. */
const STATE = /\b(?:portfolio\.md|watchlist\.md|state\/(?!config\/))/;

describe("example commit paths", () => {
  it("no routine prompt commits state", async () => {
    const dir = join(EXAMPLES, "routines");
    const files = (await readdir(dir)).filter((name) => name.endsWith(".md"));
    assert.ok(files.length > 0);
    for (const file of files) {
      const text = await readFile(join(dir, file), "utf8");
      for (const [line] of text.matchAll(/^.*git add .*$/gm))
        assert.doesNotMatch(line, STATE, `${file} commits state: ${line.trim()}`);
    }
  });

  // The pending-escalations routine has no Actions caller of its own.
  for (const name of ["weekly-screening", "monday-briefing"]) {
    it(`the ${name} routine commits the paths of its Actions caller`, async () => {
      const caller = name === "weekly-screening" ? "screening" : name;
      const workflow = await readFile(join(EXAMPLES, "workflows", `${caller}.yml`), "utf8");
      const expected = /^ {10}paths: (.*)$/m
        .exec(workflow)![1]
        .split(" ")
        .filter((path) => !STATE.test(path));
      const routine = await readFile(join(EXAMPLES, "routines", `${name}.md`), "utf8");
      // One entry per commit: the paths of the `git add` lines that precede each `git commit`.
      const commits = routine
        .split("git commit")
        .map((part) => [...part.matchAll(/git add -A -- ([^`&\n]+)/g)].flatMap(([, paths]) => paths.trim().split(" ")))
        .filter((paths) => paths.length > 0);
      assert.deepEqual([...new Set(commits.flat())].sort(), expected.sort());
      // Every commit, also the early one of the screening, follows a step that saved the configuration.
      for (const paths of commits) assert.ok(paths.includes("finance-agent/state/config/"), paths.join(" "));
    });
  }

  it("every workflow that can run with email off commits logs/, where the unsent messages are written", async () => {
    for (const name of ["heartbeat-eu", "heartbeat-us", "heartbeat-eu-handoff", "heartbeat-us-handoff"].concat(
      "monday-briefing",
      "screening",
    )) {
      const text = await readFile(join(EXAMPLES, "workflows", `${name}.yml`), "utf8");
      assert.match(text, /^ {10}paths: (?:.* )?finance-agent\/logs\/(?: |$)/m, name);
    }
  });

  it("the Monday briefing drops the regenerated view before it pulls", async () => {
    const text = await readFile(join(EXAMPLES, "routines", "monday-briefing.md"), "utf8");
    assert.match(text, /git checkout -- \S*portfolio\.md[\s\S]*git pull --rebase/);
  });

  it("a workflow that commits the view of the state guards it with state-paths", async () => {
    const dir = join(EXAMPLES, "workflows");
    const files = (await readdir(dir)).filter((name) => name.endsWith(".yml"));
    assert.ok(files.length > 0);
    for (const file of files) {
      const text = await readFile(join(dir, file), "utf8");
      const paths = /^ {10}paths: (.*)$/m.exec(text)?.[1];
      if (paths === undefined) continue;
      if (!STATE.test(paths)) continue;
      assert.match(text, /^ {10}state-paths: .*portfolio\.md/m, `${file} commits state without state-paths`);
    }
  });
});
