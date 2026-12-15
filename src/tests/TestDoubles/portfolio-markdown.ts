// Reads the Markdown tables of a portfolio, as `portfolio.md` shows them: the way a fixture says what the silos hold,
// and the way a test reads the generated view back. It reads well-formed text only and throws on anything else.
import { money, zero, type Money } from "../../money.js";
import { checkTicker } from "../../ticker.js";
import type { Currency, Lot, Position, PortfolioSnapshot } from "../../types.js";

/** The text under `## <currency> — <section>`, up to the next `##` heading; `null` if there is no such section. */
export function sectionBody(md: string, currency: Currency, section: "Cash" | "Positions" | "Lots"): string | null {
  const text = md.replace(/\r\n?/g, "\n");
  const heading = new RegExp(`^## ${currency} — ${section}[ \t]*$`, "m").exec(text);
  if (heading === null) return null;
  const rest = text.slice(heading.index + heading[0].length);
  const next = rest.search(/^## /m);
  return next < 0 ? rest : rest.slice(0, next);
}

/** The table of a section as one record per row, keyed by the header. */
export function sectionRows(
  md: string,
  currency: Currency,
  section: "Cash" | "Positions" | "Lots",
): Record<string, string>[] {
  const [header, ...rows] = (sectionBody(md, currency, section) ?? "")
    .split("\n")
    .filter((line) => line.startsWith("|") && !/^[|:\- ]+$/.test(line))
    .map((line) =>
      line
        .slice(1, line.endsWith("|") ? -1 : undefined)
        .split("|")
        .map((cell) => cell.trim()),
    );
  return rows.map((cells) => Object.fromEntries((header ?? []).map((name, i) => [name, cells[i] ?? ""])));
}

/** A cell as a number: decimal point or comma, either thousands separator, a currency sign. `null` for `—`. */
export function cellNumber(cell: string): number | null {
  if (cell === "" || cell === "—" || cell === "-") return null;
  const text = cell.replace(/[\s€$]/g, "");
  const decimalComma = text.lastIndexOf(",") > text.lastIndexOf(".");
  const n = Number(decimalComma ? text.replace(/\./g, "").replace(",", ".") : text.replace(/,/g, ""));
  if (!Number.isFinite(n)) throw new Error(`not a number in a fixture: ${cell}`);
  return n;
}

const required = (cell: string): number => {
  const n = cellNumber(cell);
  if (n === null) throw new Error("a fixture cell that needs a number is empty");
  return n;
};

const ticker = (cell: string) => {
  const checked = checkTicker(cell);
  if ("problem" in checked) throw new Error(`a fixture ticker does not parse: ${checked.problem}`);
  return checked.ticker;
};

/** The silo of a portfolio text, or `undefined` when the text has no cash section for it. */
export function siloOfMarkdown<C extends Currency>(
  md: string,
  currency: C,
): Omit<PortfolioSnapshot<C>, "syncedAt"> | undefined {
  if (sectionBody(md, currency, "Cash") === null) return undefined;
  const cash = new Map(sectionRows(md, currency, "Cash").map((row) => [row.Item, row.Value]));
  const amount = (item: string): Money<C> | undefined => {
    const n = cellNumber(cash.get(item) ?? "");
    return n === null ? undefined : money(n, currency);
  };
  const totalCash = amount("Total cash");
  const positions = sectionRows(md, currency, "Positions")
    .filter((row) => cellNumber(row.Volume) !== null)
    .map((row): Position<C> => ({
      ticker: ticker(row.Ticker),
      currency,
      volume: required(row.Volume),
      avgPrice: required(row["Avg price"]),
      currentPrice: cellNumber(row["Current price"]) ?? 0,
      pl: money(cellNumber(row["P/L"]) ?? 0, currency),
      stopLoss: cellNumber(row["Stop loss"]),
    }));
  const lots = sectionRows(md, currency, "Lots")
    .filter((row) => row["Entry id"] !== "—" && row["Entry id"] !== "")
    .map((row): Lot<C> => {
      const costs = cellNumber(row["Entry costs"]);
      return {
        ticker: ticker(row.Ticker),
        entryId: row["Entry id"],
        date: row.Date,
        units: required(row.Units),
        entryUnits: required(row["Entry units"]),
        entryPrice: required(row["Entry price"]),
        initialStop: cellNumber(row["Initial stop"]),
        entryCosts: costs === null ? null : money(costs, currency),
        origin: row.Origin as Lot["origin"],
        rulesVersion: row["Rules version"],
        rulesViolations: ["", "—"].includes(row["Rules violations"])
          ? []
          : row["Rules violations"].split(",").map((v) => v.trim()),
      };
    });
  return {
    currency,
    cash: amount("Available cash") ?? zero(currency),
    ...(totalCash !== undefined ? { totalCash } : {}),
    positions,
    lots,
  };
}
