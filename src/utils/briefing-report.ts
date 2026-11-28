// What the Monday briefing's report says in its `AUTOMATED_ACTIONS` section. Pure text parsing of the reasoner's answer,
// which is not state: the report is read once, in the run that receives it.
import { normalizeEol } from "./eol.js";
import { quoted } from "./printable.js";
import { checkTicker, type Ticker } from "../ticker.js";

/**
 * Extracts the list of tickers to remove from the AUTOMATED_ACTIONS section
 * Claude adds at the end of the Monday Briefing.
 * Returns an empty array if there are no removals or the section is missing.
 */
export function extractRetireList(reviewText: string): Ticker[] {
  // [ \t]* and not \s*: with an empty `RETIRE:`, \s* jumped to the next line
  // and returned "PLAN_SUMMARY: …" as if it were a ticker to remove.
  const match = /^##\s+AUTOMATED_ACTIONS\s*\nRETIRE:[ \t]*(.*)$/m.exec(normalizeEol(reviewText));
  const line = match?.[1]?.trim() ?? "";
  // What does not parse as a ticker cannot be retired: it is reported, not dropped silently.
  return line
    ? line.split(",").flatMap((t) => {
        const checked = checkTicker(t);
        if ("ticker" in checked) return [checked.ticker];
        // A trailing comma leaves an empty token: nothing was asked.
        if (t.trim() !== "")
          console.warn(
            `[vault-parser] WARNING: RETIRE: ${quoted(t.trim())} is not a ticker and was not retired: ${checked.problem}`,
          );
        return [];
      })
    : [];
}

/**
 * Extracts the one-sentence weekly plan summary (`PLAN_SUMMARY:`) from the
 * Monday Briefing AUTOMATED_ACTIONS section. Returns an empty string if it is
 * not there (the email falls back to a generic subject then).
 */
export function extractPlanSummary(reviewText: string): string {
  // Same reason as in extractRetireList: an empty PLAN_SUMMARY must not take
  // the PROPOSALS line below as the summary.
  const match = /^PLAN_SUMMARY:[ \t]*(.*)$/m.exec(normalizeEol(reviewText));
  return match?.[1]?.trim() ?? "";
}
