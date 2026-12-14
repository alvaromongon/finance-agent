/**
 * The portfolio state port (#130, ADR-0015, ADR-0017): one read for every flow, from the engine's own store, the two
 * policies a flow applies to what could not be read, and the write of the prices, which take the model's values, never
 * text. Temporary vault, no network. VAULT_PROJECT_DIR is set before the first import of the engine.
 */
import { describe, it, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile, stat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseTicker as tk } from "../ticker.js";
import { lotsSection, mdTable, type HeldLot } from "./fixtures/lots.js";
import { storeOfMarkdown, writeState, type StateOptions } from "./TestDoubles/state.js";

const POSITIONS_HEADER = ["Ticker", "Volume", "Avg price", "Current price", "P/L", "Stop loss"];

/** A portfolio.md: the USD silo holds the given position rows and lots; the EUR silo is empty. */
function portfolioMd(positions: string[], held: HeldLot[], { usdCash = "1000.00" } = {}): string {
  return `---
schema_version: 2
last_manual_sync: 2099-01-01T00:00:00Z
---

## EUR — Cash

| Item | Value |
|---|---|
| Available cash | 500,00 |

## EUR — Positions

${mdTable(POSITIONS_HEADER, [])}

${lotsSection("EUR")}
## USD — Cash

| Item | Value |
|---|---|
| Available cash | ${usdCash} |

## USD — Positions

${mdTable(POSITIONS_HEADER, positions)}

${lotsSection("USD", held)}`;
}

const TCK_LOT: HeldLot = { ticker: "TCK", units: 2, price: 100, stop: 80 };
const TCK_ROW = "| TCK | 2 | 100 | 100 | 0 | 80 |";

describe("the portfolio state port", () => {
  let vaultDir: string;
  let store: typeof import("../portfolio-store.js");
  const file = () => join(vaultDir, "portfolio.md");
  const storeFile = () => join(vaultDir, "state", "portfolio.json");
  const stored = () => readFile(storeFile(), "utf8");
  /** The store a portfolio.md text describes (see `TestDoubles/state.ts`). */
  const put = (text: string, options?: StateOptions) => writeState(vaultDir, text, options);
  const warnings: string[] = [];

  before(async () => {
    vaultDir = await mkdtemp(join(tmpdir(), "finance-agent-portfolio-store-"));
    process.env.VAULT_PROJECT_DIR = vaultDir;
    store = await import("../portfolio-store.js");
  });

  after(async () => {
    await rm(vaultDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    warnings.length = 0;
    mock.method(console, "warn", (message: string) => warnings.push(String(message)));
    mock.method(console, "log", () => undefined);
    for (const name of ["state", "telemetry", "portfolio.md", "watchlist.md"]) {
      await rm(join(vaultDir, name), { recursive: true, force: true });
    }
  });

  describe("the one read", () => {
    it("gives the silo's model with every amount in the silo's currency, and nothing unread", async () => {
      await put(portfolioMd([TCK_ROW], [TCK_LOT]));

      const usd = await store.readPortfolio("USD");
      const eur = await store.readPortfolio("EUR");

      assert.deepEqual(
        [usd.portfolio.currency, usd.portfolio.cash, usd.portfolio.positions.map((p) => [p.ticker, p.volume, p.pl])],
        ["USD", 1000, [["TCK", 2, 0]]],
      );
      assert.deepEqual([eur.portfolio.currency, eur.portfolio.cash, eur.portfolio.positions], ["EUR", 500, []]);
      assert.deepEqual(
        usd.portfolio.lots.map((l) => [l.ticker, l.entryId, l.units]),
        [[tk("TCK"), "lot-tck", 2]],
      );
      assert.deepEqual([usd.lotsProblem, usd.skippedRows, usd.unreadableCells], [null, [], []]);
      assert.equal(usd.portfolio.skippedLotRows, undefined);
    });

    it("reads the silos independently, and one that is empty is not an error", async () => {
      await put(portfolioMd([], []));
      const read = await store.readPortfolio("EUR");
      assert.deepEqual([read.portfolio.positions, read.portfolio.lots, read.lotsProblem], [[], [], null]);
    });

    it("refuses a flow with no store: no silo has been started, and the first deposit is what starts it (#196)", async () => {
      await assert.rejects(() => store.readPortfolio("USD"), {
        name: "SiloAbsentError",
        message: /state\/portfolio\.json does not exist: there is no USD silo.*deposit/,
      });
      await assert.rejects(() => store.readPortfolio("USD", { lastReadable: true }), { name: "SiloAbsentError" });
      // Both silos are missing: the refusal of the whole store names neither currency.
      await assert.rejects(
        () => store.readBothPortfolios(),
        (err: Error) => err.name === "SiloAbsentError" && /does not exist: there is no silo.*deposit/.test(err.message),
      );
    });

    it("never reads portfolio.md: it is a view, and a file that is not a portfolio changes nothing", async () => {
      await put(portfolioMd([TCK_ROW], [TCK_LOT]));
      await writeFile(file(), "this is not a portfolio any more", "utf8");
      const usd = (await store.readPortfolio("USD")).portfolio;
      assert.deepEqual(
        [usd.cash, usd.positions.map((p) => p.ticker), usd.lots.map((l) => l.entryId)],
        [1000, ["TCK"], ["lot-tck"]],
      );
      const both = await store.readBothPortfolios();
      assert.deepEqual([both.EUR?.portfolio.cash, both.USD?.portfolio.cash], [500, 1000]);
      assert.deepEqual(both.USD?.skippedRows, []);
    });

    it("says a silo it does not hold is absent", async () => {
      await put(portfolioMd([TCK_ROW], [TCK_LOT]));
      const doc = JSON.parse(await stored());
      delete doc.silos.EUR;
      await writeFile(storeFile(), JSON.stringify(doc), "utf8");
      assert.deepEqual(Object.keys(await store.readBothPortfolios()), ["USD"]);
      await assert.rejects(() => store.readPortfolio("EUR"), { name: "SiloAbsentError", message: /no EUR silo/ });
    });

    it("refuses a store it cannot read whole, naming the file and the field", async () => {
      await put(portfolioMd([TCK_ROW], [TCK_LOT]));
      const doc = JSON.parse(await stored());
      doc.silos.USD.cash = "1000 USD";
      await writeFile(storeFile(), JSON.stringify(doc), "utf8");
      await assert.rejects(() => store.readPortfolio("USD"), /state\/portfolio\.json: silos\.USD\.cash/);
    });
  });

  describe("what each flow does with what could not be read", () => {
    /** A read that says what it could not read: the shape the flows' policies are written for. */
    const unread = async () => ({
      ...(await store.readPortfolio("USD")),
      skippedRows: [
        'portfolio.md (USD): ## USD — Positions: Ticker "M&M.NS" is not a ticker (row skipped: it is not watched until fixed)',
      ],
      unreadableCells: ["portfolio.md (USD): ## USD — Cash: Available cash is too large to count in cents"],
    });

    beforeEach(async () => {
      await put(portfolioMd([TCK_ROW], [TCK_LOT]));
    });

    it("the strict flows (the evaluation) refuse a Positions row that is not a ticker, naming it, without the skipped-row suffix", async () => {
      await assert.rejects(
        () => unread().then(store.requireReadable),
        (err: Error) =>
          err.message.includes('## USD — Positions: Ticker "M&M.NS"') && !err.message.includes("row skipped"),
      );
    });

    it("the strict flows refuse a Lots table that does not read, with the parser's own error", async () => {
      await assert.rejects(
        async () =>
          store.requireReadable({ ...(await store.readPortfolio("USD")), lotsProblem: "portfolio.md (USD): x" }),
        (err: Error) => err.name === "LotsTableError" && err.message.includes("portfolio.md (USD)"),
      );
    });

    it("the flows that do not use the lots carry on, and warn of the rest", async () => {
      const portfolio = store.ignoringLots(await unread());
      assert.deepEqual(
        portfolio.positions.map((p) => p.ticker),
        ["TCK"],
      );
      assert.equal(portfolio.cash, 1000);
      assert.ok(warnings.some((w) => w.includes("M&M.NS")));
      assert.ok(warnings.some((w) => w.includes("too large to count")));
    });
  });

  describe("the prices", () => {
    const telemetryFile = () => join(vaultDir, "telemetry", "prices-usd.json");
    const TCK_AT_110 = new Map([[tk("TCK"), 110]]);
    const viewRow = (price: string, pl: string) =>
      new RegExp(`\\| TCK \\| 2 \\| 100\\.00 \\| ${price} \\| ${pl} \\| 80\\.00 \\|`);
    const quiet = async <T>(fn: () => Promise<T>): Promise<[T, string[]]> => {
      const warn = mock.method(console, "warn", () => {});
      try {
        return [await fn(), warn.mock.calls.map((c) => String(c.arguments[0]))];
      } finally {
        warn.mock.restore();
      }
    };
    const seed = () => put(portfolioMd([TCK_ROW], [TCK_LOT]));

    it("writes nothing while there is no store, or no silo of the currency", async () => {
      await store.recordPrices("USD", TCK_AT_110);
      await assert.rejects(() => stat(telemetryFile()), { code: "ENOENT" });
      await assert.rejects(() => stat(file()), { code: "ENOENT" });

      await seed();
      const doc = JSON.parse(await stored());
      delete doc.silos.USD;
      await writeFile(storeFile(), JSON.stringify(doc), "utf8");
      await store.recordPrices("USD", TCK_AT_110);
      await assert.rejects(() => stat(telemetryFile()), { code: "ENOENT" });
    });

    it("a refresh writes no byte of the store: the last price goes to telemetry/prices-usd.json", async () => {
      await seed();
      const state = [await stored(), await readFile(join(vaultDir, "state", "portfolio.last-readable.json"), "utf8")];

      await store.recordPrices("USD", TCK_AT_110);

      assert.deepEqual(
        [await stored(), await readFile(join(vaultDir, "state", "portfolio.last-readable.json"), "utf8")],
        state,
      );
      assert.deepEqual(JSON.parse(await readFile(telemetryFile(), "utf8")).silos.USD.TCK, {
        price: "110",
        volume: "2",
        avg_price: "100",
      });
    });

    it("every read, and the view, still show the last price and its P/L", async () => {
      await seed();
      await store.recordPrices("USD", TCK_AT_110);

      const { portfolio } = await store.readPortfolio("USD");
      assert.deepEqual([portfolio.positions[0].currentPrice, portfolio.positions[0].pl], [110, 20]);
      const last = await store.readPortfolio("USD", { lastReadable: true });
      assert.deepEqual([last.portfolio.positions[0].currentPrice, last.portfolio.positions[0].pl], [110, 20]);
      assert.match(await readFile(file(), "utf8"), viewRow("110\\.00", "20\\.00"));
      assert.match(await store.readPortfolioView(), viewRow("110\\.00", "20\\.00"));
      assert.deepEqual(
        (await store.readStoreIfAny())?.silos.USD?.positions.map((p) => p.currentPrice),
        [100],
        "the store, the state ingest works on, is as the owner last told it",
      );
    });

    it("writes nothing when no price changes", async () => {
      await seed();
      await store.recordPrices("USD", TCK_AT_110);
      const before = [await readFile(telemetryFile(), "utf8"), await readFile(file(), "utf8")];
      const mtime = (await stat(telemetryFile())).mtimeMs;

      await store.recordPrices("USD", TCK_AT_110);
      await store.recordPrices("USD", new Map());

      assert.deepEqual([await readFile(telemetryFile(), "utf8"), await readFile(file(), "utf8")], before);
      assert.equal((await stat(telemetryFile())).mtimeMs, mtime);
    });

    it("does not show a price seen before the position changed: an ingest that buys shows the buy price until the next refresh", async () => {
      await seed();
      await store.recordPrices("USD", TCK_AT_110);
      const state = (await store.readStoreIfAny())!;
      const usd = state.silos.USD!;
      await store.saveStore({
        ...state,
        silos: {
          ...state.silos,
          USD: { ...usd, positions: usd.positions.map((p) => ({ ...p, volume: 3, avgPrice: 104 })) },
        },
      });

      assert.equal((await store.readPortfolio("USD")).portfolio.positions[0].currentPrice, 100);
      assert.match(await readFile(file(), "utf8"), /\| TCK \| 3 \| 104\.00 \| 100\.00 \|/);

      await store.recordPrices("USD", new Map([[tk("TCK"), 112]]));
      assert.equal((await store.readPortfolio("USD")).portfolio.positions[0].currentPrice, 112);
    });

    it("a silo's refresh leaves the other silo's last prices, and its file, as they were", async () => {
      await seed();
      await store.recordPrices("USD", TCK_AT_110);
      const usd = await readFile(telemetryFile(), "utf8");
      await store.recordPrices("EUR", new Map([[tk("TCK"), 1]]));
      assert.equal((await store.readPortfolio("USD")).portfolio.positions[0].currentPrice, 110);
      assert.equal(await readFile(telemetryFile(), "utf8"), usd, "each heartbeat writes its own file");
    });

    it("a telemetry file that does not read is said and ignored: it never stops a read, and the next refresh writes it again", async () => {
      await seed();
      await mkdir(join(vaultDir, "telemetry"), { recursive: true });
      await writeFile(telemetryFile(), "{ not json", "utf8");

      const [read, warned] = await quiet(() => store.readPortfolio("USD"));
      assert.equal(read.portfolio.positions[0].currentPrice, 100, "the state's price");
      assert.match(warned.join("\n"), /telemetry\/prices-usd\.json: file: is not valid JSON/);

      await quiet(() => store.recordPrices("USD", TCK_AT_110));
      assert.equal((await store.readPortfolio("USD")).portfolio.positions[0].currentPrice, 110);
    });

    it("a store that does not read is not the base of a price: nothing is written and the run goes on", async () => {
      await seed();
      await writeFile(storeFile(), "{ not json", "utf8");
      const [, warned] = await quiet(() => store.recordPrices("USD", TCK_AT_110));
      assert.match(warned.join("\n"), /\[portfolio-store\] WARNING: prices not updated/);
      await assert.rejects(() => stat(telemetryFile()), { code: "ENOENT" });
    });
  });

  describe("how stale a silo is (#138): the age of its latest snapshot, and a silo with none is stale", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the test edits a document of a shape it makes
    const edit = async (change: (doc: any) => void): Promise<void> => {
      const doc = JSON.parse(await stored());
      change(doc);
      await writeFile(storeFile(), JSON.stringify(doc), "utf8");
    };
    const staleWarnings = () => warnings.filter((w) => w.includes("snapshot"));

    it("names a silo with trades and no snapshot stale, and says so once per silo", async () => {
      await put(portfolioMd([TCK_ROW], [TCK_LOT]), { reconciled: null });
      const usd = await store.readPortfolio("USD");
      assert.deepEqual(usd.staleness, { asOf: null, ageDays: null, stale: true });
      assert.equal(usd.portfolio.lots.length, 1, "the silo has trades");
      assert.match(staleWarnings().join("\n"), /^\[portfolio-store\] WARNING: /);
      assert.match(staleWarnings().join("\n"), /the USD silo has no snapshot of the broker, so it is stale/);
      warnings.length = 0;
      const both = await store.readBothPortfolios();
      assert.deepEqual([both.EUR?.staleness.stale, both.USD?.staleness.stale], [true, true]);
      assert.equal(staleWarnings().length, 2);
    });

    it("does not name a silo with no trades stale while its snapshot is recent, whatever its last change", async () => {
      await put(portfolioMd([TCK_ROW], [TCK_LOT]), { reconciled: new Date().toISOString().slice(0, 10) });
      await edit((d) => {
        d.silos.EUR.synced_at = "2020-01-01T00:00:00.000Z";
      });
      const eur = await store.readPortfolio("EUR");
      assert.equal(eur.portfolio.lots.length, 0, "the silo has no trades");
      assert.equal(eur.staleness.stale, false);
      assert.deepEqual(staleWarnings(), []);
    });

    it("names a silo stale when its latest snapshot is older than the limit, with its date", async () => {
      await put(portfolioMd([TCK_ROW], [TCK_LOT]), { reconciled: "2020-01-01" });
      const read = await store.readPortfolio("USD");
      assert.equal(read.staleness.stale, true);
      assert.equal(read.staleness.asOf, "2020-01-01");
      assert.match(
        staleWarnings().join("\n"),
        /the USD silo's latest snapshot is from 2020-01-01, \d+ days ago: it is stale/,
      );
    });
  });

  it("the view is the state in tables: the cash, positions and lots it shows are the store's", async () => {
    await put(portfolioMd([TCK_ROW], [TCK_LOT]));
    await store.saveStore((await store.readStoreIfAny())!);
    const fromStore = (await store.readPortfolio("USD")).portfolio;
    const viewed = storeOfMarkdown(await readFile(file(), "utf8")).silos.USD!;
    assert.deepEqual(
      [viewed.cash, viewed.positions, viewed.lots],
      [fromStore.cash, fromStore.positions, fromStore.lots],
    );
  });

  it("gives the Monday briefing the view as text: generated from the store, nothing without one", async () => {
    assert.equal(await store.readPortfolioView(), "");
    await put(portfolioMd([TCK_ROW], [TCK_LOT]));
    await writeFile(file(), "stale text", "utf8");
    assert.match(await store.readPortfolioView(), /Generated by the engine from `state\/portfolio\.json`/);
  });

  describe("the account's environment (#143)", () => {
    const before = process.env.ACCOUNT_ENV;
    after(() => {
      if (before === undefined) delete process.env.ACCOUNT_ENV;
      else process.env.ACCOUNT_ENV = before;
    });

    it("is the environment variable ACCOUNT_ENV: real or paper, none when it is not set or empty", async () => {
      delete process.env.ACCOUNT_ENV;
      assert.equal(store.readAccountEnv(), undefined);
      process.env.ACCOUNT_ENV = "";
      assert.equal(store.readAccountEnv(), undefined);
      for (const value of ["real", "paper"]) {
        process.env.ACCOUNT_ENV = value;
        assert.equal(store.readAccountEnv(), value);
      }
    });

    it("refuses any other value, naming the variable", () => {
      process.env.ACCOUNT_ENV = "demo";
      assert.throws(() => store.readAccountEnv(), /ACCOUNT_ENV="demo" is invalid \(values: real \| paper\)/);
    });

    it("does not come from portfolio.md or from the store", async () => {
      delete process.env.ACCOUNT_ENV;
      await put(portfolioMd([TCK_ROW], [TCK_LOT]), { accountEnv: "real" });
      await writeFile(file(), "---\nschema_version: 2\naccount_env: real\n---\n", "utf8");
      assert.equal(store.readAccountEnv(), undefined);
    });
  });
});
