// How an email writes a security: "Company name (TICKER)" (#213). The name comes from screening-universe.md, else from
// the watchlist entry. It is only presentation: nothing here ever stops a run.
import yaml from "js-yaml";
import { readConfiguration } from "../configuration.js";
import { readWatchlistSkippingBadTickers } from "../vault-io.js";
import { printable } from "./printable.js";
import { CURRENCIES } from "../types.js";

/** The text a ticker is written as; `bareTicker` where no names are at hand. */
export type CompanyLabel = (ticker: string) => string;
export const bareTicker: CompanyLabel = (ticker) => ticker;

export function companyLabeller(names: ReadonlyMap<string, string>): CompanyLabel {
  return (ticker) => {
    const name = names.get(ticker);
    return name && name !== ticker ? `${name} (${ticker})` : ticker;
  };
}

/** A name is the owner's text inside a subject or a table cell: one line, no `|`, no control characters. */
const clean = (name: unknown): string =>
  typeof name === "string" ? printable(name.replace(/[|\s]+/g, " ").trim()) : "";

async function universeEntries(): Promise<unknown[]> {
  const raw = await readConfiguration("screening-universe.md");
  if (raw === null) return [];
  const parsed = yaml.load(/```yaml\n([\s\S]*?)\n```/.exec(raw)?.[1] ?? "") as {
    universe?: Record<string, unknown>;
  } | null;
  return Object.values(parsed?.universe ?? {}).flatMap((pool) => (Array.isArray(pool) ? (pool as unknown[]) : []));
}

/** A bad watchlist row is already warned about by the run that reads it. */
const ignore = (): undefined => undefined;

async function watchlistEntries(): Promise<unknown[]> {
  const silos = await Promise.all(CURRENCIES.map((c) => readWatchlistSkippingBadTickers(c, ignore)));
  return silos.flat();
}

/** Ticker → name. A source that cannot be read adds nothing. */
export async function readCompanyNames(): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const read of [universeEntries, watchlistEntries]) {
    const entries = await read().catch(() => []);
    for (const entry of entries as ({ ticker?: unknown; name?: unknown } | null)[]) {
      const ticker = typeof entry?.ticker === "string" ? entry.ticker.trim().toUpperCase() : "";
      const name = clean(entry?.name);
      if (ticker && name && !names.has(ticker)) names.set(ticker, name);
    }
  }
  return names;
}

export async function readCompanyLabel(): Promise<CompanyLabel> {
  return companyLabeller(await readCompanyNames());
}
