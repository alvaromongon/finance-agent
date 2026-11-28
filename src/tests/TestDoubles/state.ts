// The portfolio as the tests start it (#143): the engine's store, `state/portfolio.json`, written from a `portfolio.md`
// text. The text is only the way a fixture says what the silos hold (cash, positions, lots); no flow reads it, so what the
// flows see is what a store started with a deposit and a snapshot would hold. One place for the ~40 test files that
// need a portfolio. No engine config: it takes the directory.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Currency, PortfolioSnapshot } from "../../types.js";
import { encodeStore, type PortfolioStore } from "../../utils/portfolio-json.js";
import {
  assertPortfolioSections,
  parseCash,
  parseLotRows,
  parsePositions,
  parseTotalCash,
  SiloAbsentError,
} from "../../utils/vault-parser.js";

/** The date the silos are reconciled with the broker, so that no flow warns that the portfolio is stale: far ahead of any clock. */
export const FRESH = "2099-01-01";

/** When the silos were last changed: a fixed time, so two runs over the same fixture write the same bytes. */
export const SYNCED_AT = "2026-11-01T00:00:00.000Z";

export interface StateOptions {
  /** The day of the latest snapshot of the broker (YYYY-MM-DD); `null`: the silos have none, so they are stale. Default: `FRESH`. */
  reconciled?: string | null;
  /** The account's environment recorded in the store. */
  accountEnv?: string;
}

/** The silo of a `portfolio.md` text, or `undefined` when the text has none of it (every other problem throws). */
function siloOf<C extends Currency>(
  md: string,
  currency: C,
  reconciled: string | null,
): PortfolioSnapshot<C> | undefined {
  try {
    assertPortfolioSections(md, currency);
  } catch (err) {
    if (err instanceof SiloAbsentError) return undefined;
    throw err;
  }
  const totalCash = parseTotalCash(md, currency, () => undefined);
  const lots = parseLotRows(md, currency);
  return {
    currency,
    cash: parseCash(md, currency, () => undefined),
    ...(totalCash != null ? { totalCash } : {}),
    positions: parsePositions(
      md,
      currency,
      () => undefined,
      () => undefined,
    ),
    lots: lots.lots,
    ...(lots.skipped.length > 0 ? { skippedLotRows: lots.skipped } : {}),
    syncedAt: SYNCED_AT,
    ...(reconciled !== null ? { reconciled: { date: reconciled, differences: [] } } : {}),
  };
}

/** The store a `portfolio.md` text describes: each silo it has, as the store began (`starting`). */
export function storeOfMarkdown(md: string, { reconciled = FRESH, accountEnv }: StateOptions = {}): PortfolioStore {
  const EUR = siloOf(md, "EUR", reconciled);
  const USD = siloOf(md, "USD", reconciled);
  const silos = { ...(EUR ? { EUR } : {}), ...(USD ? { USD } : {}) };
  return {
    silos,
    starting: silos,
    ...(accountEnv !== undefined ? { accountEnv } : {}),
    unmoved: [],
    pendingDecisions: [],
    resolvedRejections: [],
    closedEscalations: [],
  };
}

/** Writes `state/portfolio.json` (and the copy of the last readable state) of the vault `dir` from a `portfolio.md` text. */
export async function writeState(dir: string, md: string, options: StateOptions = {}): Promise<PortfolioStore> {
  const store = storeOfMarkdown(md, options);
  await writeStore(dir, store);
  return store;
}

/** Writes a store as the engine does: the file and the copy of the last readable state. */
export async function writeStore(dir: string, store: PortfolioStore): Promise<void> {
  const text = encodeStore(store);
  for (const file of ["state/portfolio.json", "state/portfolio.last-readable.json"]) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), text, "utf8");
  }
}

/**
 * Moves the watchlist of `watchlist.md` into the store that is there and writes the views generated from it, as the first
 * `inbox:ingest` does (#140). For the tests of a flow that must leave the store and its views as they are. Needs
 * `VAULT_PROJECT_DIR` set, as the engine does.
 */
export async function holdWatchlistInStore(): Promise<void> {
  const { readStoreIfAny, saveStore, withWatchlist } = await import("../../portfolio-store.js");
  await saveStore(await withWatchlist((await readStoreIfAny())!, false));
}
