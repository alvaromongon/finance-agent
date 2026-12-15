// The portfolio state port (ADR-0015, ADR-0017): the one way every flow reads and writes the portfolio
// (cash, positions, lots). It gives one model, `PortfolioSnapshot<C>`, in which every amount is
// `Money<C>` of the silo's currency, and takes changes as that model's values (lots, a position change,
// prices), never as text. No flow knows what is behind it: the text parsers, the codec and the writer are
// used here and nowhere else (`state-boundary.test.ts` fails when another module reads or writes a state
// file or parses a stored number).
//
// The engine's own store, `state/portfolio.json`, is the state: every read and write goes through it, and
// `portfolio.md` and `watchlist.md` are views generated from it after each write that nothing reads. There is no other
// way to start one: the first `deposit` of the inbox creates the silo (#196). A flow that finds no store reports the
// absent silo.
//
// Prices are not state (#133). The heartbeat and the Monday briefing write the last prices to `telemetry/prices-<ccy>.json`,
// never to the store: `inbox:ingest` is the store's only writer. A read puts the last prices over the positions they were seen
// against, and the generated view shows them, so no flow notices where they live.
//
// One read, `readPortfolio`, for every flow. The store reads whole or not at all, so there is nothing to skip in it.
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { config, type AccountEnv } from "./config.js";
import type { Ticker } from "./ticker.js";
import { type Currency, type PortfolioSnapshot, type WatchlistEntry } from "./types.js";
import {
  decodeStore,
  encodeStore,
  renderView,
  renderWatchlistView,
  type PortfolioStore,
} from "./utils/portfolio-json.js";
import {
  decodeTelemetry,
  encodeTelemetry,
  observePrices,
  withObservedPrices,
  type PriceTelemetry,
} from "./utils/price-telemetry.js";
import { skippedWarner } from "./utils/warn-skipped.js";
import { stalenessOf, type Staleness } from "./utils/staleness.js";
import { SiloAbsentError } from "./utils/vault-parser.js";

export type { PortfolioStore };

/**
 * The store file exists and cannot be read as the store (#139): it is not valid JSON, has a field the engine does not
 * accept, another version. The message names the file and what is wrong. The state is not guessed from it: the flows refuse it
 * and only the heartbeat goes on, over the last state that read (`readLastReadable`), and says so in its digest.
 */
export class StoreUnreadableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StoreUnreadableError";
  }
}

/** What `readPortfolio` returns. */
export interface PortfolioRead<C extends Currency = Currency> {
  portfolio: PortfolioSnapshot<C>;
  /**
   * Set only by a read that asked to go on over a store that does not read (`lastReadable`, the heartbeat): why the store
   * cannot be read. The portfolio is then the last state that did read, so what it holds may be older than the
   * store's last write. Absent when the store reads.
   */
  storeProblem?: string;
  /**
   * How stale the silo is (#138): the age of its latest `snapshot` of the broker, and a silo with none is stale.
   */
  staleness: Staleness;
}

const projectDir = () => config.paths.vaultProjectDir;
/** The view of the portfolio generated from the store. */
const portfolioPath = () => join(projectDir(), "portfolio.md");
/** The engine's own store of the portfolio: JSON written only by the engine. */
const storePath = () => join(projectDir(), "state", "portfolio.json");
const STORE_WHERE = "state/portfolio.json";
/** The view of the watchlist generated from the store. */
const watchlistPath = () => join(projectDir(), "watchlist.md");
/**
 * A copy of the store that the engine writes with every write of the store and that it read back: the last state that
 * was readable. The heartbeat falls back to it when the store cannot be read, so risk watch never stops for a corrupt
 * file (ADR-0015, #139). Nothing else reads it.
 */
const lastReadablePath = () => join(projectDir(), "state", "portfolio.last-readable.json");
const LAST_READABLE_WHERE = "state/portfolio.last-readable.json";

/**
 * The last prices the heartbeat and the briefing saw, one file per silo (`telemetry/prices-eur.json`, `prices-usd.json`):
 * telemetry, not state (#133). A silo's file is written only by the runs of that silo, so the two heartbeats never write the
 * same file.
 */
const telemetryWhere = (currency: Currency) => `telemetry/prices-${currency.toLowerCase()}.json`;
const telemetryPath = (currency: Currency) => join(projectDir(), telemetryWhere(currency));

/**
 * The last prices, or none when there are none or the file does not read: they are telemetry, so a file that is missing or
 * corrupt is said and never stops a flow (a bad file of prices must not switch off risk watch). The next refresh writes it again.
 */
async function readTelemetry(): Promise<PriceTelemetry> {
  const read = async (currency: Currency): Promise<PriceTelemetry> => {
    const where = telemetryWhere(currency);
    let text: string;
    try {
      text = await readFile(telemetryPath(currency), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      warn(`${where} cannot be read: ${(err as Error).message}; the last prices are ignored`);
      return {};
    }
    try {
      const { [currency]: seen } = decodeTelemetry(text, where);
      return seen === undefined ? {} : { [currency]: seen };
    } catch (err) {
      warn(`${(err as Error).message}; the last prices are ignored`);
      return {};
    }
  };
  return { ...(await read("EUR")), ...(await read("USD")) };
}

/** The read of a silo of the store with the last prices over its positions. */
async function withLastPrices<C extends Currency>(read: PortfolioRead<C>): Promise<PortfolioRead<C>> {
  const seen = (await readTelemetry())[read.portfolio.currency];
  return seen === undefined ? read : { ...read, portfolio: withObservedPrices(read.portfolio, seen) };
}

/** The store as the flows and the view show it: the state, and the last prices over its positions. Never written back. */
async function showingLastPrices(store: PortfolioStore): Promise<PortfolioStore> {
  const telemetry = await readTelemetry();
  const silo = <C extends Currency>(currency: C) => {
    const state: PortfolioSnapshot<C> | undefined = store.silos[currency];
    return state === undefined ? {} : { [currency]: withObservedPrices(state, telemetry[currency]) };
  };
  return { ...store, silos: { ...silo("EUR"), ...silo("USD") } };
}

/** The store, or `null` while there is none (the state is still `portfolio.md`). A store that does not read is refused. */
async function readStore(): Promise<PortfolioStore | null> {
  let text: string;
  try {
    text = await readFile(storePath(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new StoreUnreadableError(`${STORE_WHERE} cannot be read: ${(err as Error).message}`, { cause: err });
  }
  try {
    return decodeStore(text, STORE_WHERE);
  } catch (err) {
    throw new StoreUnreadableError((err as Error).message, { cause: err });
  }
}

/**
 * The store, or when it cannot be read the copy of the last state that was: `store` with the reason in `problem`. `null`
 * store: there is none, or neither reads. A store that reads gives no `problem`.
 */
async function readLastReadable(): Promise<{ store: PortfolioStore | null; problem?: string }> {
  try {
    return { store: await readStore() };
  } catch (err) {
    if (!(err instanceof StoreUnreadableError)) throw err;
    try {
      return {
        store: decodeStore(await readFile(lastReadablePath(), "utf8"), LAST_READABLE_WHERE),
        problem: err.message,
      };
    } catch {
      return { store: null, problem: err.message };
    }
  }
}

/**
 * The store for the repair (#139): what reads, or why it does not. The repair rebuilds a store that does not read from
 * the audit trail, so a store that is unreadable is an input to it, not an error.
 */
export async function readStoreForRepair(): Promise<{
  store: PortfolioStore | null;
  problem: string | null;
  /** What the store began with, from its last readable copy when the store itself does not read. */
  starting?: PortfolioStore["starting"];
  /** The watchlist the store began with (#140), taken the same way; absent when the state never held the watchlist. */
  startingWatchlist?: PortfolioStore["startingWatchlist"];
}> {
  const began = (store: PortfolioStore | null) => ({
    ...(store?.starting !== undefined ? { starting: store.starting } : {}),
    ...(store?.startingWatchlist !== undefined ? { startingWatchlist: store.startingWatchlist } : {}),
  });
  try {
    const store = await readStore();
    return { store, problem: null, ...began(store) };
  } catch (err) {
    if (!(err instanceof StoreUnreadableError)) throw err;
    const { store } = await readLastReadable();
    return { store: null, problem: err.message, ...began(store) };
  }
}

/** The store, or `null` while there is none: for the run that finishes what an earlier `inbox:ingest` left in it. */
export const readStoreIfAny = readStore;

/** What `readPortfolio` returns for a silo of the store. */
function readFromStore<C extends Currency>(store: PortfolioStore, currency: C, warn: boolean): PortfolioRead<C> {
  const portfolio: PortfolioSnapshot<C> | undefined = store.silos[currency];
  if (portfolio === undefined) {
    throw new SiloAbsentError(
      `${STORE_WHERE}: there is no ${currency} silo in the portfolio (see docs/input-format.md)`,
    );
  }
  const staleness = stalenessOf(portfolio.reconciled?.date, new Date(), config.marketData.portfolioStaleDays);
  if (warn) warnIfSnapshotStale(currency, staleness);
  return { portfolio, staleness };
}

/** A warning of the store that stops nothing. */
const warn = skippedWarner("portfolio-store");

/**
 * Reads the portfolio of one silo from the store. Refuses a store that cannot be read (`StoreUnreadableError`) and a silo it
 * does not hold, or a store that does not exist yet (`SiloAbsentError`: the first `deposit` creates the silo). Warns if the silo's
 * latest snapshot of the broker is older than `PORTFOLIO_STALE_DAYS`; it does not block the run.
 */
export async function readPortfolio<C extends Currency>(
  currency: C,
  { lastReadable = false }: { lastReadable?: boolean } = {},
): Promise<PortfolioRead<C>> {
  // The heartbeat asks to go on over the last state that read when the store does not (#139): it must keep watching the stops.
  if (lastReadable) {
    const { store, problem } = await readLastReadable();
    if (store !== null) {
      const read = await withLastPrices(readFromStore(store, currency, true));
      return problem === undefined ? read : { ...read, storeProblem: problem };
    }
    // Neither the store nor its copy reads: the error is the verdict.
    if (problem !== undefined) throw new StoreUnreadableError(problem);
    throw absentStore(currency);
  }
  const store = await readStore();
  if (store === null) throw absentStore(currency);
  return withLastPrices(readFromStore(store, currency, true));
}

/** The refusal of a flow that finds no store: no silo has been started. */
function absentStore(currency?: Currency): SiloAbsentError {
  const silo = currency === undefined ? "silo" : `${currency} silo`;
  return new SiloAbsentError(
    `${STORE_WHERE} does not exist: there is no ${silo} in the portfolio. Start it with a deposit in the inbox (see docs/input-format.md)`,
  );
}

/**
 * Both silos of the store; a silo it does not hold is absent (`undefined`), not an error: the inbox tells each command
 * of that currency so. A store with neither silo, or no store, is refused.
 */
export async function readBothPortfolios(): Promise<{ EUR?: PortfolioRead<"EUR">; USD?: PortfolioRead<"USD"> }> {
  const store = await readStore();
  if (store === null) throw absentStore();
  const silo = <C extends Currency>(currency: C): PortfolioRead<C> | undefined =>
    store.silos[currency] === undefined ? undefined : readFromStore(store, currency, true);
  const eur = silo("EUR");
  const usd = silo("USD");
  if (eur === undefined && usd === undefined) {
    throw new SiloAbsentError(`${STORE_WHERE}: the portfolio has no silo (see docs/input-format.md)`);
  }
  return { ...(eur ? { EUR: eur } : {}), ...(usd ? { USD: usd } : {}) };
}

/** Warns that a silo of the store is stale (#138): it has no snapshot of the broker, or its latest one is too old. */
function warnIfSnapshotStale(currency: Currency, staleness: Staleness): void {
  if (!staleness.stale) return;
  const how =
    staleness.asOf === null
      ? `the ${currency} silo has no snapshot of the broker, so it is stale`
      : `the ${currency} silo's latest snapshot is from ${staleness.asOf.slice(0, 10)}, ${Math.floor(staleness.ageDays!)} days ago: it is stale`;
  console.warn(`[vault-io] WARNING: ${how}. Send a snapshot command (see routines/portfolio-sync.md).`);
}

// ─── Writing ──────────────────────────────────────────────────────────────────

/**
 * Records the prices the heartbeat and the Monday briefing saw (#133). They are telemetry: written to
 * `telemetry/prices-<ccy>.json` and into the generated view, never into the store, which `inbox:ingest` alone writes. Nothing
 * is written if no price changes, while a position has none, or while there is no store or no silo of that currency.
 */
export async function recordPrices(currency: Currency, prices: ReadonlyMap<Ticker, number>): Promise<void> {
  let store: PortfolioStore | null;
  try {
    store = await readStore();
  } catch (err) {
    // A store that does not read is not the base of a price: the repair is the way back (#139). The heartbeat goes on.
    if (!(err instanceof StoreUnreadableError)) throw err;
    console.warn(`[vault-io] WARNING: prices not updated: ${err.message}`);
    return;
  }
  const silo = store?.silos[currency];
  if (store === null || silo === undefined) return;
  const telemetry = await readTelemetry();
  const observed = observePrices(silo, prices, telemetry[currency]);
  if (observed === null) return; // nothing changed
  await writeAtomically(encodeTelemetry({ [currency]: observed }), telemetryPath(currency));
  // The view shows the last prices: generated again, as after any write of the store (the store itself is not touched).
  await rewriteView(store);
  console.log(`[vault-io] ${telemetryWhere(currency)}: prices updated (${currency})`);
}

async function writeAtomically(text: string, target = portfolioPath()): Promise<void> {
  // A temp file in the same directory, renamed over the file, so a crash never leaves it truncated.
  const temp = `${target}.${process.pid}.tmp`;
  try {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(temp, text, "utf8");
    await rename(temp, target);
  } catch (err) {
    await unlink(temp).catch(() => undefined);
    throw err;
  }
}

// ─── The engine's store ───────────────────────────────────────────────────────

/**
 * Writes the store, then the view generated from it. The store is the commit: if the view cannot be written the
 * error is thrown after the state is safe, and the next write (or `rewriteView`) generates it again.
 */
async function writeStore(store: PortfolioStore): Promise<void> {
  const text = encodeStore(store);
  // What is written reads back, or nothing is: the copy of the last readable state must never be a bad one.
  decodeStore(text, STORE_WHERE);
  await writeAtomically(text, storePath());
  await writeAtomically(text, lastReadablePath());
  await rewriteView(store);
}

/**
 * Generates the views again from the store (`portfolio.md`, with the last prices over its positions, and `watchlist.md`),
 * for a run that finds the state already written and for a refresh of the prices.
 */
export async function rewriteView(store: PortfolioStore): Promise<void> {
  await writeAtomically(renderView(await showingLastPrices(store)));
  await writeAtomically(renderWatchlistView(store), watchlistPath());
}

/**
 * The portfolio as the view text, for the one flow that puts it in a prompt (the Monday briefing): generated from the
 * store now; "" while there is none.
 */
export async function readPortfolioView(): Promise<string> {
  const store = await readStore();
  return store === null ? "" : renderView(await showingLastPrices(store));
}

/**
 * The account's environment (`real` | `paper`): the environment variable `ACCOUNT_ENV` (#143), none when it is not set. Any
 * other value is refused, naming the variable.
 */
export function readAccountEnv(): AccountEnv | undefined {
  return config.accountEnv();
}

// ─── The watchlist (#140) ─────────────────────────────────────────────────────

/**
 * The watchlist the store holds, empty while there is none. Goes on over the last readable copy of a store that does not
 * read, as the heartbeat does for the portfolio (ADR-0015): risk watch scans the watchlist for setups and must not stop
 * for it.
 */
export async function readWatchlistInStore(): Promise<WatchlistEntry[]> {
  const { store } = await readLastReadable();
  return store?.watchlist ?? [];
}

/** The watchlist as the text of `watchlist.md`, for the one flow that puts it in a prompt; "" while there is no store. */
export async function readWatchlistView(): Promise<string> {
  const { store } = await readLastReadable();
  return store === null ? "" : renderWatchlistView(store);
}

/** The store of a portfolio nobody has started: no silo, nothing waiting. The first `deposit` of the inbox creates a silo in it (#196). */
export function emptyStore(): PortfolioStore {
  return {
    silos: {},
    watchlist: [],
    startingWatchlist: [],
    unmoved: [],
    pendingDecisions: [],
    resolvedRejections: [],
    closedEscalations: [],
  };
}

/** Writes the store `inbox:ingest` ended with, and the view generated from it. */
export async function saveStore(store: PortfolioStore): Promise<void> {
  await writeStore(store);
}
