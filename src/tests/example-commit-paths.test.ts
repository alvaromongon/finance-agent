/**
 * Nothing the examples commit bypasses the compare-and-swap of the state commit (#134): the routine prompts commit
 * no state, and a workflow that commits state or a view of it guards each such path with `state-paths` (#193).
 * A routine commits what its Actions caller commits, state aside, so the last valid configuration the engine writes to
 * `state/config/` is never left behind (#219).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import yaml from "js-yaml";

const EXAMPLES = join(import.meta.dirname, "..", "..", "examples");
/**
 * Paths that are the engine's state or a view of it: only the engine's own state commit writes them. The `state`
 * folder counts with or without what follows it, but for `state/config/`.
 */
const STATE = /(?:^|[\s/])(?:portfolio\.md|watchlist\.md|state(?!\/config\/)(?=\/|\s|$))/;

/** A path that names a whole folder of the root (`.`, `finance-agent/`, `finance-agent/*`): state is inside it. */
const BROAD = /^(?:\.\/)?(?![^/]*\.md$)[^/]+(?:\/[.*]?)?$/;
const holdsState = (path: string) => STATE.test(path) || BROAD.test(path);

/**
 * What a routine prompt adds and commits, one list of paths per commit, and what it does that the lists cannot vouch
 * for: a `git add` without `-- <paths>` or split over lines, a `git commit` that stages by itself.
 */
export function routineCommits(text: string): { commits: string[][]; offences: string[] } {
  const offences: string[] = [];
  for (const [line] of text.matchAll(/^.*\bgit (?:add|commit)\b.*$/gm)) {
    for (const [, args] of line.matchAll(/\bgit add\b([^`&|;]*)/g)) {
      if (!/^ -A -- [^\\]+$/.test(args.trimEnd())) offences.push(line.trim());
    }
    if (/\bgit commit\b[^`&|;]*?\s(?:-[a-zA-Z]*a[a-zA-Z]*|--all)(?=[\s`]|$)/.test(line)) offences.push(line.trim());
  }
  // One entry per commit: the paths of the `git add` lines that precede each `git commit`.
  const commits = text
    .split("git commit")
    .map((part) => [...part.matchAll(/git add -A -- ([^`&\n]+)/g)].flatMap(([, paths]) => paths.trim().split(" ")))
    .filter((paths) => paths.length > 0);
  return { commits, offences };
}

/** The `paths` and `state-paths` of every step or job of a workflow that hands files to commit. */
export function committedPaths(workflow: string): { paths: string[]; statePaths: string[] }[] {
  interface With {
    with?: { paths?: string; "state-paths"?: string };
  }
  const { jobs } = yaml.load(workflow) as { jobs: Record<string, With & { steps?: With[] }> };
  const list = (value: string | undefined) => (value ?? "").split(/\s+/).filter((path) => path !== "");
  return Object.values(jobs)
    .flatMap((job) => [job, ...(job.steps ?? [])])
    .filter((step) => step.with?.paths !== undefined)
    .map((step) => ({ paths: list(step.with!.paths), statePaths: list(step.with!["state-paths"]) }));
}

/** The state paths of `paths` that no entry of `statePaths` covers (itself, or a folder above it). */
export function unguarded({ paths, statePaths }: { paths: string[]; statePaths: string[] }): string[] {
  return paths.filter(
    (path) => holdsState(path) && !statePaths.some((s) => path === s || (s.endsWith("/") && path.startsWith(s))),
  );
}

const workflow = (name: string) => readFile(join(EXAMPLES, "workflows", `${name}.yml`), "utf8");

describe("example commit paths", () => {
  it("no routine prompt commits state, or adds what it does not name", async () => {
    const dir = join(EXAMPLES, "routines");
    const files = (await readdir(dir)).filter((name) => name.endsWith(".md"));
    assert.ok(files.length > 0);
    for (const file of files) {
      const { commits, offences } = routineCommits(await readFile(join(dir, file), "utf8"));
      assert.deepEqual(offences, [], file);
      assert.deepEqual(commits.flat().filter(holdsState), [], `${file} commits state`);
    }
  });

  // The pending-escalations routine has no Actions caller of its own.
  for (const name of ["weekly-screening", "monday-briefing"]) {
    it(`the ${name} routine commits the paths of its Actions caller`, async () => {
      const caller = name === "weekly-screening" ? "screening" : name;
      const [{ paths: callerPaths }] = committedPaths(await workflow(caller));
      const expected = callerPaths.filter((path) => !STATE.test(path));
      const { commits } = routineCommits(await readFile(join(EXAMPLES, "routines", `${name}.md`), "utf8"));
      assert.deepEqual([...new Set(commits.flat())].sort(), expected.sort());
      // The check is per `git add`: every commit of the routine adds the saved configuration.
      for (const paths of commits) assert.ok(paths.includes("finance-agent/state/config/"), paths.join(" "));
    });
  }

  it("every workflow that can run with email off commits logs/, where the unsent messages are written", async () => {
    for (const name of ["heartbeat-eu", "heartbeat-us", "heartbeat-eu-handoff", "heartbeat-us-handoff"].concat(
      "monday-briefing",
      "screening",
    )) {
      const paths = committedPaths(await workflow(name)).flatMap((commit) => commit.paths);
      assert.ok(paths.includes("finance-agent/logs/"), name);
    }
  });

  it("the Monday briefing drops the regenerated view before it pulls", async () => {
    const text = await readFile(join(EXAMPLES, "routines", "monday-briefing.md"), "utf8");
    assert.match(text, /git checkout -- \S*portfolio\.md[\s\S]*git pull --rebase/);
  });

  it("a workflow guards every path of state or of its views that it commits with state-paths", async () => {
    const files = (await readdir(join(EXAMPLES, "workflows"))).filter((name) => name.endsWith(".yml"));
    assert.ok(files.length > 0);
    let checked = 0;
    for (const file of files) {
      for (const commit of committedPaths(await workflow(file.replace(/\.yml$/, "")))) {
        checked++;
        assert.deepEqual(unguarded(commit), [], `${file} commits state without state-paths`);
      }
    }
    assert.ok(checked > 0);
  });

  describe("the checks", () => {
    it("catch a git add that names nothing or is split, and a commit that stages by itself", () => {
      for (const bad of [
        "git add -A",
        "git add .",
        "git add -A -- logs/ \\",
        'git commit -a -m "x"',
        'git commit -am "x"',
        "git commit --all",
      ]) {
        assert.equal(routineCommits(bad).offences.length, 1, bad);
      }
      assert.deepEqual(routineCommits('git add -A -- logs/\ngit commit -m "add all"').offences, []);
      assert.deepEqual(
        routineCommits("`git add -A -- logs/`\n(`git diff --cached --quiet || git commit ...`)").offences,
        [],
      );
    });

    it("know the state folder, its views and the configuration copies apart", () => {
      for (const path of ["x/state", "x/state/", "x/state/portfolio.json", "x/portfolio.md", "x/watchlist.md"]) {
        assert.match(path, STATE);
      }
      for (const path of ["x/state/config/", "x/statement.md", "x/logs/"]) assert.doesNotMatch(path, STATE);
    });

    it("see every paths of a workflow, each against the state-paths of its own step", () => {
      const steps = committedPaths(`
jobs:
  commit:
    steps:
      - with:
          paths: a/logs/
          state-paths: a/state/
      - with:
          paths: a/state/x.json a/portfolio.md
          state-paths: a/portfolio.md
      - with:
          paths: a/watchlist.md
`);
      assert.deepEqual(steps.map(unguarded), [[], ["a/state/x.json"], ["a/watchlist.md"]]);
    });

    it("count a path broad enough to hold state as state", () => {
      for (const path of [".", "./", "*", "finance-agent", "finance-agent/", "finance-agent/.", "finance-agent/*"]) {
        assert.ok(holdsState(path), path);
        assert.deepEqual(unguarded({ paths: [path], statePaths: [] }), [path]);
        const { commits } = routineCommits(`git add -A -- ${path}\ngit commit -m "x"`);
        assert.ok(commits.flat().some(holdsState), path);
      }
      for (const path of ["finance-agent/logs/", "finance-agent/state/config/", "finance-agent/screening-log.md"]) {
        assert.ok(!holdsState(path), path);
      }
      assert.deepEqual(unguarded({ paths: ["a/"], statePaths: ["a/state/"] }), ["a/"]);
    });

    it("name each state path that state-paths does not cover", () => {
      const commit = { paths: ["a/state/x.json", "a/portfolio.md", "a/logs/"], statePaths: ["a/state/"] };
      assert.deepEqual(unguarded(commit), ["a/portfolio.md"]);
    });
  });
});
