/**
 * With MARKET_DATA_PROVIDER=fixtures the prepare and finalize commands of the
 * briefing and the screening build the configured provider, like the heartbeat:
 * they are called here as the command line calls them, without injecting one.
 * `fetch` is stubbed, so a Yahoo provider shows up as a request.
 */
import { describe, it, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";

const EXAMPLES = join(import.meta.dirname, "..", "..", "examples");
// The section headings are the ones the report contract requires.
const REPORT = `## 0. Resumen ejecutivo

- Keep the cash.

## 1. Plan de la semana

Keep the cash.

## 2. Salud de posiciones

| Ticker | P/L | Stop | Verdict | Note |
|---|---|---|---|---|
| SAP.DE | 0 | 168,00 | KEEP | Example |

## 3. Watchlist

| Ticker | Price | Setup | Verdict | Note |
|---|---|---|---|---|
| AIR.PA | 150 | armed breakout | KEEP | Example |

## 4. Contexto macro y sectorial

- Source: [example](https://example.com/markets)

## 5. Próximos eventos a vigilar

| Date | Asset | Event | Impact |
|---|---|---|---|
| 2026-11-05 | SAP.DE | Results | High |

## AUTOMATED_ACTIONS
RETIRE:
PLAN_SUMMARY: Keep the cash this week
PROPOSALS: []
`;

describe("the prepare commands honour MARKET_DATA_PROVIDER=fixtures", () => {
  let dir: string;
  const requested: string[] = [];
  const yahooRequests = () => requested.filter((url) => /query\d\.finance\.yahoo\.com/.test(url));

  before(async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-12T12:00:00Z") });
    mock.method(console, "log", () => {});
    mock.method(console, "warn", () => {});
    mock.method(console, "error", () => {});
    mock.method(globalThis, "fetch", (input: string | URL | Request) => {
      requested.push(input instanceof Request ? input.url : String(input));
      return Promise.reject(new Error("no network"));
    });
    // The demo sets the offline environment and leaves a brain with both silos.
    const { runDemo } = await import("../demo.js");
    dir = (await runDemo("EUR")).dir;
    assert.equal(process.env.MARKET_FIXTURES_DIR, join(EXAMPLES, "market"));
    requested.length = 0;
  });

  after(async () => {
    mock.timers.reset();
    mock.restoreAll();
    await rm(dir, { recursive: true, force: true });
  });

  it("monday-briefing:prepare", async () => {
    const { prepareBriefing } = await import("../monday-briefing.js");
    const { userPrompt } = await prepareBriefing();
    assert.deepEqual(yahooRequests(), []);
    assert.match(userPrompt, /SAP\.DE/);
  });

  it("monday-briefing:finalize", async () => {
    const { finalizeBriefing } = await import("../monday-briefing.js");
    await finalizeBriefing(REPORT);
    assert.deepEqual(yahooRequests(), []);
  });

  it("screening:prepare", async () => {
    const { runPrepare } = await import("../weekly-screening.js");
    const files = await runPrepare(undefined, () => Promise.resolve([]));
    assert.deepEqual(yahooRequests(), []);
    assert.ok(files.length > 0, "the fixtures yield at least one candidate");
  });
});
