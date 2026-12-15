// The portfolio as the tests start it (#143): the engine's store, `state/portfolio.json`, written from a `portfolio.md`
// text. The text is only the way a fixture says what the silos hold (cash, positions, lots); no flow reads it, so what the
// flows see is what a store started with a deposit and a snapshot would hold. One place for the ~40 test files that
// need a portfolio. No engine config: it takes the directory.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import yaml from "js-yaml";
import { parseTicker } from "../../ticker.js";
import type { Currency, PortfolioSnapshot, WatchlistEntry } from "../../types.js";
import { decodeStore, encodeStore, renderWatchlistView, type PortfolioStore } from "../../utils/portfolio-json.js";
import { siloOfMarkdown } from "./portfolio-markdown.js";

/** The date the silos are reconciled with the broker, so that no flow warns that the portfolio is stale: far ahead of any clock. */
export const FRESH = "2099-01-01";

/** When the silos were last changed: a fixed time, so two runs over the same fixture write the same bytes. */
export const SYNCED_AT = "2026-11-01T00:00:00.000Z";

export interface StateOptions {
  /** The day of the latest snapshot of the broker (YYYY-MM-DD); `null`: the silos have none, so they are stale. Default: `FRESH`. */
  reconciled?: string | null;
}

/** The silo of a `portfolio.md` text, or `undefined` when the text has none of it. */
function siloOf<C extends Currency>(
  md: string,
  currency: C,
  reconciled: string | null,
): PortfolioSnapshot<C> | undefined {
  const silo = siloOfMarkdown(md, currency);
  if (silo === undefined) return undefined;
  return {
    ...silo,
    syncedAt: SYNCED_AT,
    ...(reconciled !== null ? { reconciled: { date: reconciled, differences: [] } } : {}),
  };
}

/** The store a `portfolio.md` text describes: each silo it has, as the store began (`starting`). */
export function storeOfMarkdown(md: string, { reconciled = FRESH }: StateOptions = {}): PortfolioStore {
  const EUR = siloOf(md, "EUR", reconciled);
  const USD = siloOf(md, "USD", reconciled);
  const silos = { ...(EUR ? { EUR } : {}), ...(USD ? { USD } : {}) };
  return {
    silos,
    starting: silos,
    unmoved: [],
    pendingDecisions: [],
    resolvedRejections: [],
    closedEscalations: [],
  };
}

/** The store the vault `dir` holds, or `undefined` while it has none that reads. */
async function storedIn(dir: string): Promise<PortfolioStore | undefined> {
  try {
    return decodeStore(await readFile(join(dir, "state", "portfolio.json"), "utf8"), "state/portfolio.json");
  } catch {
    return undefined;
  }
}

/**
 * Writes `state/portfolio.json` (and the copy of the last readable state) of the vault `dir` from a `portfolio.md` text.
 * The watchlist the vault already holds stays.
 */
export async function writeState(dir: string, md: string, options: StateOptions = {}): Promise<PortfolioStore> {
  const { watchlist, startingWatchlist } = (await storedIn(dir)) ?? {};
  const store = { ...storeOfMarkdown(md, options), watchlist, startingWatchlist };
  await writeStore(dir, store);
  return store;
}

/**
 * Gives the vault `dir` the watchlist of a `watchlist.md` text (its ```yaml block): the store holds its entries, as the
 * list it began with too, and `watchlist.md` is the view generated from them. A vault with no store gets one with no silo.
 */
export async function writeWatchlist(dir: string, md: string): Promise<void> {
  const block = /```yaml\n([\s\S]*?)```/.exec(md)![1];
  const entries = ((yaml.load(block) as { watchlist: WatchlistEntry[] | null }).watchlist ?? []).map((entry) => ({
    ...entry,
    ticker: parseTicker(entry.ticker),
    horizon: entry.horizon ?? "medium",
    thesis: entry.thesis ?? "",
  }));
  const empty = { silos: {}, unmoved: [], pendingDecisions: [], resolvedRejections: [], closedEscalations: [] };
  const store = { ...((await storedIn(dir)) ?? empty), watchlist: entries, startingWatchlist: entries };
  await writeStore(dir, store);
  await writeFile(join(dir, "watchlist.md"), renderWatchlistView(store), "utf8");
}

/** Writes a store as the engine does: the file and the copy of the last readable state. */
export async function writeStore(dir: string, store: PortfolioStore): Promise<void> {
  const text = encodeStore(store);
  for (const file of ["state/portfolio.json", "state/portfolio.last-readable.json"]) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), text, "utf8");
  }
}
