// How the `portfolio.md` view writes a number (ADR-0015). Pure: no I/O. Part of the storage layer: the view generated from the
// store (`portfolio-json.ts`) is the only file written with it.
import type { Currency } from "../types.js";

/**
 * Number as the file's silo writes it (decimal comma in EUR, point in USD, no thousands separator,
 * which would be ambiguous), at least `minDecimals` and at most 8 decimals so a low price keeps its
 * precision and float noise does not show.
 */
export function numberFormat(currency: Currency): (n: number, minDecimals: number) => string {
  const separator = currency === "EUR" ? "," : ".";
  return (n, minDecimals) => {
    const [integer, fraction = ""] = n.toFixed(8).split(".");
    const trimmed = fraction.replace(/0+$/, "").padEnd(minDecimals, "0");
    return trimmed ? `${integer}${separator}${trimmed}` : integer;
  };
}
