/**
 * The example script that switches a deployment between API and handoff mode (#218).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { fakeGh, type FakeGh } from "./TestDoubles/fake-gh.js";

const EXAMPLES = join(import.meta.dirname, "..", "..", "examples");
const SCRIPT = join(EXAMPLES, "scripts", "switch-mode.sh");

const created: string[] = [];
afterEach(async () => {
  for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A repository with every example caller installed, the ones of `active` enabled and the rest disabled. */
async function deployment(active: string[]): Promise<FakeGh> {
  const files = await readdir(join(EXAMPLES, "workflows"));
  const states = files.map((f) => [f, active.includes(f) ? "active" : "disabled_manually"]);
  return repositoryWith(Object.fromEntries(states) as Record<string, string>);
}

async function repositoryWith(workflows: Record<string, string>): Promise<FakeGh> {
  const gh = await fakeGh("someone/current", workflows);
  created.push(gh.dir);
  return gh;
}

function run(gh: FakeGh, args: string[], env: Record<string, string> = {}) {
  return promisify(execFile)("bash", [SCRIPT, ...args], { env: { PATH: gh.path, ...env } });
}

/** The `enable` and `disable` calls, as `disable heartbeat-eu.yml`, in order. */
async function changes(gh: FakeGh, repository: string): Promise<string[]> {
  return (await gh.calls())
    .filter((call) => /^workflow (enable|disable) /.test(call))
    .map((call) => {
      assert.ok(call.endsWith(` --repo ${repository}`), call);
      return call.slice("workflow ".length, -` --repo ${repository}`.length);
    });
}

const API = ["heartbeat-eu.yml", "heartbeat-us.yml", "monday-briefing.yml", "screening.yml"];
const HANDOFF = ["heartbeat-eu-handoff.yml", "heartbeat-us-handoff.yml", "email-relay.yml"];

describe("example switch-mode script", () => {
  it("names every example workflow and none that does not exist", async () => {
    const named = (await readFile(SCRIPT, "utf8")).match(/[\w-]+\.yml/g) ?? [];
    const examples = await readdir(join(EXAMPLES, "workflows"));

    assert.deepEqual([...new Set(named)].sort(), examples.sort());
  });

  it("to handoff: disables the API callers first, then enables the handoff ones", async () => {
    const gh = await deployment([...API, "inbox.yml"]);

    await run(gh, ["handoff"], { REPO: "someone/data" });

    assert.deepEqual(await changes(gh, "someone/data"), [
      ...API.map((f) => `disable ${f}`),
      ...HANDOFF.map((f) => `enable ${f}`),
    ]);
  });

  it("to api: disables the handoff callers first, then enables the API ones and the inbox", async () => {
    const gh = await deployment(HANDOFF);

    await run(gh, ["api"], { REPO: "someone/data" });

    assert.deepEqual(await changes(gh, "someone/data"), [
      ...HANDOFF.map((f) => `disable ${f}`),
      ...[...API, "inbox.yml"].map((f) => `enable ${f}`),
    ]);
  });

  it("leaves out the workflows that are not installed, such as the silo the owner does not run", async () => {
    const gh = await repositoryWith({
      "heartbeat-eu.yml": "active",
      "heartbeat-eu-handoff.yml": "disabled_manually",
    });

    const { stdout } = await run(gh, ["handoff"]);

    assert.deepEqual(await changes(gh, "someone/current"), [
      "disable heartbeat-eu.yml",
      "enable heartbeat-eu-handoff.yml",
    ]);
    assert.match(stdout, /heartbeat-us-handoff\.yml: not installed/);
  });

  it("refuses an unknown mode with exit 2 and changes nothing", async () => {
    const gh = await deployment(API);

    for (const args of [["both"], []]) {
      await assert.rejects(run(gh, args), { code: 2, stderr: /api\|handoff/ });
    }

    assert.deepEqual(await gh.calls(), []);
  });
});
