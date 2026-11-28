// A buy, a sale or a deposit written the way `decision:record` wrote it until #152 and #197 took them out, for the tests of the
// evaluation (measurable-exits). They need trades whose origin is `sistema` and a Lots table of the store
// to match, and the inbox, which is the only way a trade is told to the engine now, writes the origin `propietario`.
// Test-only: it makes the log lines and the lot of a trade, nothing the engine does any more. Imported after
// VAULT_PROJECT_DIR is set, like the engine.
import { benchmarkFields, buildDecision, type Decision, type DecisionOrigin } from "../../decisions.js";
import { exactAmount, money } from "../../money.js";
import { readPortfolio, readStoreIfAny, requireReadable, saveStore } from "../../portfolio-store.js";
import { parseTicker } from "../../ticker.js";
import type { Currency, Lot, Position } from "../../types.js";
import { benchmarkOnDate, type PriceSource } from "../../utils/benchmark.js";
import { entryCostsTaken, planSale } from "../../utils/portfolio-lots.js";
import { UNITS_TOLERANCE } from "../../utils/units.js";
import { appendDecisions, readDecisionHistory, readRulesVersion } from "../../vault-io.js";

export interface TradeInput {
  type: "entry" | "exit";
  ticker: string;
  currency: Currency;
  price: number;
  units?: number;
  amount?: number;
  /** An entry's initial stop. */
  stop?: number;
  costs?: number;
  date?: string;
  origin?: DecisionOrigin;
}

/**
 * The line of a deposit written the way `decision:record` wrote it until #197 took the cash path out: the log line
 * alone, as the inbox's `deposit` command writes it (the state of the evaluation tests is the log).
 */
export async function recordDeposit(
  raw: { currency: Currency; amount: number; date?: string },
  provider: PriceSource,
  today: string,
): Promise<Decision[]> {
  const date = raw.date ?? today;
  const deposit = buildDecision({
    date,
    currency: raw.currency,
    source: "portfolio-sync",
    origin: "propietario",
    ...benchmarkFields(await benchmarkOnDate(provider, raw.currency, date, today)),
    rules_version: await readRulesVersion(),
    type: "deposit",
    ticker: null,
    amount: raw.amount,
  });
  await appendDecisions([deposit]);
  return [deposit];
}

/** The decisions a trade wrote: one entry, or one exit per lot a sale consumed (first in, first out). */
export async function recordTrade(raw: TradeInput, provider: PriceSource, today: string): Promise<Decision[]> {
  const ticker = parseTicker(raw.ticker);
  const date = raw.date ?? today;
  const history = await readDecisionHistory();
  const portfolio = requireReadable(await readPortfolio(raw.currency));
  const common = {
    date,
    currency: raw.currency,
    source: "portfolio-sync" as const,
    origin: raw.origin ?? ("propietario" as const),
    ...benchmarkFields(await benchmarkOnDate(provider, raw.currency, date, today)),
    rules_version: await readRulesVersion(),
  };
  const costs = raw.costs === undefined ? undefined : money(raw.costs, raw.currency);

  if (raw.type === "entry") {
    const units = raw.units ?? raw.amount! / raw.price;
    const entry = buildDecision({
      ...common,
      type: "entry",
      ticker,
      price: raw.price,
      amount: raw.amount ?? exactAmount(units * raw.price),
      units,
      costs,
      stop_initial: raw.stop,
      rule_violations: raw.stop === undefined ? ["no_stop"] : [],
    });
    const lot: Lot = {
      ticker,
      entryId: entry.id,
      date,
      units,
      entryUnits: units,
      entryPrice: raw.price,
      initialStop: raw.stop ?? null,
      entryCosts: costs ?? null,
      origin: entry.origin,
      rulesVersion: entry.rules_version,
      rulesViolations: entry.rule_violations ?? [],
    };
    await appendDecisions([entry]);
    await writeLots(raw.currency, [...portfolio.lots, lot], ticker, raw.stop ?? null, raw.price);
    return [entry];
  }

  const amount = raw.amount ?? exactAmount(raw.units! * raw.price);
  const shares = planSale(
    portfolio.lots,
    {
      ticker,
      currency: raw.currency,
      units: raw.units ?? amount / raw.price,
      unitsFromAmount: raw.units == null,
      price: raw.price,
      amount,
      costs,
    },
    entryCostsTaken(history),
  );
  const exits = shares.map((share) =>
    buildDecision({
      ...common,
      type: "exit",
      ticker,
      price: raw.price,
      amount: share.amount,
      units: share.unitsSold,
      costs: share.costs,
      pnl: share.pnl,
      related_id: share.lot.entryId,
      entry_price: share.lot.entryPrice,
      entry_units: share.lot.entryUnits,
      entry_costs: share.entryCosts,
      entry_date: share.lot.date,
      entry_origin: share.lot.origin,
      entry_rules_version: share.lot.rulesVersion,
      stop_initial: share.lot.initialStop ?? undefined,
      rule_violations: share.lot.rulesViolations,
      lot_units_left: share.unitsLeft,
    }),
  );
  const left = new Map(shares.map((share) => [share.lot.entryId, share.unitsLeft]));
  const remaining = portfolio.lots
    .map((lot) => ({ ...lot, units: left.get(lot.entryId) ?? lot.units }))
    .filter((lot) => lot.units > 0);
  await appendDecisions(exits);
  await writeLots(raw.currency, remaining, ticker, undefined, undefined);
  return exits;
}

/**
 * The store with `lots` as the silo's Lots and the position of `ticker` as they say: its row is created, changed or
 * deleted. The store is written as the engine writes it, with the view generated from it.
 */
async function writeLots(
  currency: Currency,
  lots: readonly Lot[],
  ticker: Lot["ticker"],
  newStopLoss: number | null | undefined,
  currentPrice: number | undefined,
): Promise<void> {
  const store = (await readStoreIfAny())!;
  const silo = store.silos[currency]!;
  const own = lots.filter((lot) => lot.ticker === ticker);
  const volume = own.reduce((sum, lot) => sum + lot.units, 0);
  const avgPrice = volume > 0 ? own.reduce((sum, lot) => sum + lot.units * lot.entryPrice, 0) / volume : undefined;
  const existing = silo.positions.find((p) => p.ticker === ticker);
  const row: Position | undefined =
    volume <= UNITS_TOLERANCE
      ? undefined
      : existing !== undefined
        ? { ...existing, volume, avgPrice: avgPrice ?? existing.avgPrice }
        : {
            ticker,
            currency,
            volume,
            avgPrice: avgPrice ?? 0,
            currentPrice: currentPrice ?? avgPrice ?? 0,
            pl: money(0, currency),
            stopLoss: newStopLoss ?? null,
          };
  const others = silo.positions.filter((p) => p.ticker !== ticker);
  const positions =
    existing !== undefined && row !== undefined
      ? silo.positions.map((p) => (p === existing ? row : p))
      : row
        ? [...others, row]
        : others;
  await saveStore({ ...store, silos: { ...store.silos, [currency]: { ...silo, lots: [...lots], positions } } });
}
