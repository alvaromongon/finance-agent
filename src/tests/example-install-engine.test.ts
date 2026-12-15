/**
 * The SessionStart hook of the routine-runner example (#32), run against throwaway local repositories.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { fakeNpm, type FakeNpm } from "./TestDoubles/fake-npm.js";

const SCRIPT = join(import.meta.dirname, "..", "..", "examples", "routines", "install-engine.sh");
const exec = promisify(execFile);

const created: string[] = [];
afterEach(async () => {
  for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function folder(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

async function git(dir: string, ...args: string[]): Promise<string> {
  const settings = ["user.name=Test", "user.email=test@example.com", "commit.gpgsign=false", "tag.gpgsign=false"];
  const { stdout } = await exec("git", ["-C", dir, ...settings.flatMap((s) => ["-c", s]), ...args]);
  return stdout.trim();
}

/** An engine repository with the tag `v1`, whose `version.txt` says `content`, and the branch `release`. */
async function engine(content: string, node = ">=22"): Promise<string> {
  const dir = await folder("engine-");
  await git(dir, "init", "--quiet");
  await writeFile(join(dir, "package.json"), JSON.stringify({ engines: { node } }));
  await writeFile(join(dir, "version.txt"), content);
  await git(dir, "add", "-A");
  await git(dir, "commit", "--quiet", "-m", content);
  await git(dir, "tag", "v1");
  await git(dir, "branch", "release");
  return pathToFileURL(dir).href;
}

async function npm(options?: { fails: boolean }): Promise<FakeNpm> {
  const fake = await fakeNpm(options);
  created.push(fake.dir);
  return fake;
}

function install(fake: FakeNpm, repository: string, target: string, ref = "v1") {
  const env = { PATH: fake.path, ENGINE_REPOSITORY: repository, ENGINE_DIR: target, ENGINE_REF: ref };
  return exec("bash", [SCRIPT], { env });
}

const installedVersion = (target: string) => readFile(join(target, "version.txt"), "utf8");
const hasModules = (target: string) =>
  stat(join(target, "node_modules")).then(
    () => true,
    () => false,
  );

describe("example install-engine hook", () => {
  it("installs the engine at the tag", async () => {
    const fake = await npm();
    const target = join(await folder("target-"), "engine");

    await install(fake, await engine("one"), target);

    assert.equal(await installedVersion(target), "one");
    assert.deepEqual(await fake.calls(), [`${await realpath(target)} ci --no-audit --no-fund`]);
  });

  it("follows ENGINE_REPOSITORY when it changes on a re-run", async () => {
    const fake = await npm();
    const target = join(await folder("target-"), "engine");
    await install(fake, await engine("one"), target);
    const fork = await engine("two");

    await install(fake, fork, target);

    assert.equal(await git(target, "remote", "get-url", "origin"), fork);
    assert.equal(await installedVersion(target), "two");
  });

  for (const ref of ["release", "v9"]) {
    it(`refuses ENGINE_REF=${ref}, which is not a tag, and leaves no dependencies behind`, async () => {
      const fake = await npm();
      const target = join(await folder("target-"), "engine");
      const repository = await engine("one");
      await install(fake, repository, target);

      await assert.rejects(install(fake, repository, target, ref), {
        code: 1,
        stderr: new RegExp(`ENGINE_REF '${ref}' is not a tag`),
      });

      assert.equal(await hasModules(target), false);
      assert.equal((await fake.calls()).length, 1);
    });
  }

  it("refuses a Node older than the engines of the engine", async () => {
    const fake = await npm();
    const target = join(await folder("target-"), "engine");

    await assert.rejects(install(fake, await engine("one", ">=999"), target), {
      code: 1,
      stderr: /needs Node >=999/,
    });

    assert.deepEqual(await fake.calls(), []);
  });

  it("leaves no dependencies behind when npm ci fails", async () => {
    const fake = await npm({ fails: true });
    const target = join(await folder("target-"), "engine");

    await assert.rejects(install(fake, await engine("one"), target));

    assert.equal(await hasModules(target), false);
  });
});
