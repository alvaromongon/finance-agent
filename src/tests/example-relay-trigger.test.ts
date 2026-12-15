/**
 * The example email relay runs only for pushes to the default branch (#31): without a branch filter, a push to any
 * branch or tag that touches the outbox would send its emails.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { load } from "js-yaml";

const FILE = join(import.meta.dirname, "..", "..", "examples", "workflows", "email-relay.yml");

describe("example email relay trigger", () => {
  it("runs on push only for the default branch", async () => {
    const workflow = load(await readFile(FILE, "utf8")) as { on: { push: { branches?: string[] } } };

    assert.deepEqual(workflow.on.push.branches, ["main"]);
  });
});
