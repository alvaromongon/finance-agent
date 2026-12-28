/**
 * Each silo has a handoff heartbeat caller to copy (#217): the USD one is the EUR one with the USD values.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "..", "..", "examples", "workflows");
const read = (file: string) => readFile(join(DIR, file), "utf8");

describe("example handoff callers", () => {
  it("the USD caller mirrors the EUR one with the USD values", async () => {
    const substitutions: [string, string][] = [
      ["heartbeat of the EUR silo", "heartbeat of the USD silo"],
      ["instead of heartbeat-eu.yml", "instead of heartbeat-us.yml"],
      ['"0 17 * * 1-5" # after the European close', '"30 22 * * 1-5" # after the US close'],
      ["finance-agent-heartbeat-eu", "finance-agent-heartbeat-us"],
      ["currency: EUR", "currency: USD"],
      ["heartbeat EUR", "heartbeat USD"],
      ["Heartbeat EUR committed", "Heartbeat USD committed"],
    ];
    let expected = await read("heartbeat-eu-handoff.yml");
    for (const [eur, usd] of substitutions) {
      assert.ok(expected.includes(eur), `the EUR caller no longer says ${eur}`);
      expected = expected.replaceAll(eur, usd);
    }

    assert.equal(await read("heartbeat-us-handoff.yml"), expected);
  });
});
