// Pure parsing functions for the vault Markdown. No I/O, no config.
// Exported so they can be unit-tested.
import yaml from "js-yaml";
import { normalizeEol } from "./eol.js";
import { checkTicker } from "../ticker.js";
import { SCREENING_RESULTS, type ScreeningLogRow, type ScreeningResultValue } from "../types.js";
import { quoted } from "./printable.js";
import { skippedWarner } from "./warn-skipped.js";

export function extractYamlBlock(md: string): string {
  const match = /```ya?ml\n([\s\S]*?)```/.exec(normalizeEol(md));
  if (!match) throw new Error("No YAML block found in the Markdown");
  return match[1];
}

export function extractFrontmatter(md: string): Record<string, unknown> | null {
  const match = /^---\n([\s\S]*?)\n---/.exec(normalizeEol(md));
  if (!match) return null;
  return yaml.load(match[1]) as Record<string, unknown>;
}

// ─── Input format version (ADR-0001 §6) ─────────────────────────────

/** Format version of the vault files the engine reads, including those it writes. */
export const SCHEMA_VERSION = 1;

/**
 * Checks the `schema_version` in a vault file's frontmatter against the version this engine reads
 * for that file. A file without a version or with another one is rejected instead of being
 * half-read: the format is the contract with whoever uses the engine.
 */
export function assertSchemaVersion(md: string, file: string): void {
  const expected = SCHEMA_VERSION;
  const version = extractFrontmatter(md)?.schema_version;
  if (version === expected) return;
  if (version == null) {
    throw new Error(
      `${file}: schema_version missing from the frontmatter (this engine reads version ${expected} of this file; see docs/input-format.md)`,
    );
  }
  throw new Error(
    `${file}: unknown schema_version ${quoted(version)} (this engine reads version ${expected} of this file; see docs/input-format.md)`,
  );
}

// ─── Portfolio ────────────────────────────────────────────────────────────────

/** The portfolio has no such silo, or there is no portfolio yet: the first `deposit` of the inbox creates it. */
export class SiloAbsentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SiloAbsentError";
  }
}

// ─── Decision logs ────────────────────────────────────────────────────────────

/** The Markdown decision log has `blocked: true` in its frontmatter: blocked ticket, outside the cooldown. */
export function isBlockedLog(content: string): boolean {
  return extractFrontmatter(content)?.blocked === true;
}

// ─── Screening log ────────────────────────────────────────────────────────────

export { SCREENING_RESULTS, type ScreeningLogRow, type ScreeningResultValue } from "../types.js";

/** What a reader that skips a row it cannot read does with the reason: warns (ADR-0016). */
const warnSkipped = skippedWarner("vault-parser");

/** The trimmed cells of a table line, with or without the closing `|`. */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  return trimmed
    .slice(1, trimmed.endsWith("|") ? -1 : undefined)
    .split("|")
    .map((c) => c.trim());
}

/** The rows of a Markdown table in `body` (any text), header first, separator lines left out. */
export function parseTableRows(body: string): string[][] {
  return normalizeEol(body)
    .split("\n")
    .filter((line) => line.trim().startsWith("|"))
    .map(splitTableRow)
    .filter((cells) => !cells.every((c) => /^:?-+:?$/.test(c)));
}

/**
 * Parses the screening-log.md table from its raw content.
 * Skips the header row (first row with "Ticker" as its first cell). A row whose ticker does not parse
 * is skipped and reported to `onSkip` (ADR-0016): the log is append-only history, and one old bad row
 * must not stop the weekly run.
 */
export function parseScreeningLog(md: string, onSkip: (message: string) => void = warnSkipped): ScreeningLogRow[] {
  assertSchemaVersion(md, "screening-log.md");
  const rows = parseTableRows(md);
  return rows
    .filter((cells) => cells.length >= 7 && cells[0] !== "Ticker")
    .map((cells) => {
      // An unknown value (e.g. "No interesante" from the previous format) would
      // match no filter and the ticker would be analyzed again too early.
      if (!SCREENING_RESULTS.includes(cells[4] as ScreeningResultValue)) {
        throw new Error(
          `screening-log.md: unknown Result ${quoted(cells[4])} in row ${cells[0]} of ${cells[3]} (values: ${SCREENING_RESULTS.join(", ")})`,
        );
      }
      return cells;
    })
    .flatMap((cells) => {
      const checked = checkTicker(cells[0]);
      if ("problem" in checked) {
        onSkip(`screening-log.md: row ${quoted(cells[0])} of ${cells[3]} skipped: ${checked.problem}`);
        return [];
      }
      return [
        {
          ticker: checked.ticker,
          name: cells[1],
          index: cells[2],
          date: cells[3],
          result: cells[4] as ScreeningResultValue,
          summary: cells[5],
          nextReview: cells[6],
        },
      ];
    });
}
