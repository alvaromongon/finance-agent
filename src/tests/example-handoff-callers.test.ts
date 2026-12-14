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
    const expected = (await read("heartbeat-eu-handoff.yml"))
      .replace("heartbeat of the EUR silo", "heartbeat of the USD silo")
      .replace("instead of heartbeat-eu.yml", "instead of heartbeat-us.yml")
      .replace('"0 17 * * 1-5" # after the European close', '"30 22 * * 1-5" # after the US close')
      .replace("finance-agent-heartbeat-eu", "finance-agent-heartbeat-us")
      .replace("currency: EUR", "currency: USD")
      .replaceAll("heartbeat EUR", "heartbeat USD")
      .replace("Heartbeat EUR committed", "Heartbeat USD committed");

    assert.equal(await read("heartbeat-us-handoff.yml"), expected);
  });
});
