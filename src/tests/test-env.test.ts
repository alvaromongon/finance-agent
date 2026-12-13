// From a linked worktree, git exports GIT_DIR to the pre-push hook (#215). The tests that create throwaway
// repositories must not inherit it, or their git commands act on the real one.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "..");

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });

describe("test environment — git variables of a hook", () => {
  let dir: string;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "finance-agent-test-env-"));
    git(dir, "init", "--quiet", "--initial-branch=main", "real");
    git(join(dir, "real"), "commit", "--quiet", "--allow-empty", "-m", "real");
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("a test's git commands stay in its own repository", () => {
    const real = join(dir, "real");
    const before = git(real, "for-each-ref");
    // What a test does: create a repository of its own and commit in it.
    const script = `
      const { execFileSync } = require("node:child_process");
      const run = (...a) => execFileSync("git", ["-C", ${JSON.stringify(dir)}, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
      run("init", "--quiet", "--initial-branch=other", "own");
      run("-C", "own", "commit", "--quiet", "--allow-empty", "-m", "own");
    `;
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx/esm", "--import", "./src/tests/test-env.ts", "-e", script],
      {
        cwd: root,
        env: { ...process.env, GIT_DIR: join(real, ".git"), GIT_WORK_TREE: real },
        encoding: "utf8",
      },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.equal(git(real, "for-each-ref"), before);
    assert.match(git(join(dir, "own"), "log", "--format=%s"), /^own$/m);
  });
});
