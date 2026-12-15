/**
 * The `wake-routine` step of the handoff callers (#32): it fires the routine for the escalations the run added, never
 * for the files left from earlier runs. The step's script runs against a real patch and a fake `curl`.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { load } from "js-yaml";
import { fakeCurl } from "./TestDoubles/fake-curl.js";

const DIR = join(import.meta.dirname, "..", "..", "examples", "workflows");
const exec = promisify(execFile);

const created: string[] = [];
afterEach(async () => {
  for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface Caller {
  jobs: { "wake-routine": { steps: { name?: string; run?: string; with?: { path?: string } }[] } };
}

async function wakeSteps(file: string) {
  return (load(await readFile(join(DIR, file), "utf8")) as Caller).jobs["wake-routine"].steps;
}

/** The patch a heartbeat run exports: `before` is committed already, `changes` is what the run wrote. */
async function patchOf(before: Record<string, string>, changes: Record<string, string>): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "data-"));
  created.push(repo);
  const write = async (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), text);
    }
    await exec("git", ["-C", repo, "add", "-A"]);
  };
  await exec("git", ["-C", repo, "init", "--quiet"]);
  await write(before);
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
  await exec("git", ["-C", repo, ...identity, "commit", "--quiet", "--allow-empty", "-m", "before"]);
  await write(changes);
  return (await exec("git", ["-C", repo, "diff", "--cached", "--binary"])).stdout;
}

/** Runs the step as the runner does, next to the downloaded patch, and returns the calls to `curl`. */
async function wake(file: string, patch: string): Promise<string[]> {
  const steps = await wakeSteps(file);
  const script = steps.find((s) => s.name === "Fire the routine")!.run!;
  const download = steps.find((s) => s.with?.path !== undefined)!.with!.path!;
  const workspace = await mkdtemp(join(tmpdir(), "workspace-"));
  const curl = await fakeCurl();
  created.push(workspace, curl.dir);
  await mkdir(join(workspace, download), { recursive: true });
  await writeFile(join(workspace, download, "changes.patch"), patch);
  await exec("bash", ["-e", "-c", script], {
    cwd: workspace,
    env: { PATH: curl.path, ROUTINE_FIRE_URL: "https://example.invalid/fire", ROUTINE_TOKEN: "test-token" },
  });
  return curl.calls();
}

const OLD = { "finance-agent/logs/pending/2026-11-20-xom.md": "an escalation left from an earlier run\n" };
const LOG = { "finance-agent/logs/decisions.jsonl": "{}\n" };

for (const file of ["heartbeat-eu-handoff.yml", "heartbeat-us-handoff.yml"]) {
  describe(`wake-routine of ${file}`, () => {
    it("fires the routine when the run added an escalation", async () => {
      const patch = await patchOf(OLD, { "finance-agent/logs/pending/2026-11-23-ko.md": "signal\n", ...LOG });

      const calls = await wake(file, patch);

      assert.equal(calls.length, 1);
      assert.match(calls[0], /https:\/\/example\.invalid\/fire/);
    });

    it("does not fire it for files left from earlier runs", async () => {
      assert.deepEqual(await wake(file, await patchOf(OLD, LOG)), []);
    });

    it("does not fire it when the run changed nothing", async () => {
      assert.deepEqual(await wake(file, await patchOf(OLD, {})), []);
    });
  });
}
