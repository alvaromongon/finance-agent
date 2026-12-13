// Emails write a security as "Company name (TICKER)" (#213). The name comes from screening-universe.md, else from
// the watchlist entry; one with no name is written as its ticker.
process.env.OUTPUT_LANGUAGE = "es";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseTicker as tk } from "../ticker.js";
import { companyLabeller, readCompanyLabel } from "../utils/company-names.js";
import { renderHeartbeatDigest, type HeartbeatDigest } from "../utils/heartbeat-digest.js";
import { buildScreeningEmailLines } from "../utils/screening-helpers.js";
import { formatEngineTicketsSection } from "../utils/briefing-decisions.js";
import { buildUserPrompt } from "../claude-analyst.js";
import { responseLanguageInstruction } from "../i18n/index.js";
import type { Signal } from "../types.js";

const UNIVERSE = `---
schema_version: 1
---

\`\`\`yaml
universe:
  eur:
    - { ticker: SAP.DE, name: SAP, market: Xetra, currency: EUR }
  usd:
    - { ticker: DELL, name: Dell Technologies, market: NYSE, currency: USD }
    - { ticker: ODD, name: "Pipe | Line", market: NYSE, currency: USD }
\`\`\`
`;

const WATCHLIST = `---
schema_version: 1
---

\`\`\`yaml
watchlist:
  - { ticker: KO, name: Coca-Cola, currency: USD, horizon: medium, thesis: t }
  - { ticker: DELL, name: Other name, currency: USD, horizon: medium, thesis: t }
\`\`\`
`;

const label = companyLabeller(new Map([["DELL", "Dell Technologies"]]));

const signal: Signal = {
  ticker: tk("DELL"),
  currency: "USD",
  triggers: ["big_move"],
  price: 300.8,
  cash: 100,
  siloValue: 1000,
};

function digest(overrides: Partial<HeartbeatDigest>): HeartbeatDigest {
  return {
    currency: "USD",
    minAtr: 2,
    breaches: [],
    lotsWarnings: [],
    tickerWarnings: [],
    unreadableCells: [],
    noStop: [],
    rejectedBatches: [],
    pendingEscalations: [],
    storeProblem: null,
    configurationProblems: [],
    staleness: null,
    snapshot: null,
    tightStops: [],
    armed: [],
    escalated: [],
    ...overrides,
  };
}

describe("company names — the source", () => {
  let vaultDir: string;

  before(async () => {
    vaultDir = await mkdtemp(join(tmpdir(), "finance-agent-names-"));
    process.env.VAULT_PROJECT_DIR = vaultDir;
    await writeFile(join(vaultDir, "screening-universe.md"), UNIVERSE, "utf8");
    await writeFile(join(vaultDir, "watchlist.md"), WATCHLIST, "utf8");
  });
  after(async () => {
    await rm(vaultDir, { recursive: true, force: true });
  });

  it("reads the universe first, then the watchlist, and falls back to the ticker", async () => {
    const read = await readCompanyLabel();
    assert.equal(read("DELL"), "Dell Technologies (DELL)");
    assert.equal(read("KO"), "Coca-Cola (KO)");
    assert.equal(read("NOPE"), "NOPE");
    assert.equal(read("SAP.DE"), "SAP (SAP.DE)");
  });

  it("writes no character that would break a Markdown table", async () => {
    assert.equal((await readCompanyLabel())("ODD"), "Pipe Line (ODD)");
  });

  it("never fails when neither file can be read", async () => {
    process.env.VAULT_PROJECT_DIR = join(vaultDir, "missing");
    try {
      assert.equal((await readCompanyLabel())("DELL"), "DELL");
    } finally {
      process.env.VAULT_PROJECT_DIR = vaultDir;
    }
  });

  it("names the company in the alert subject and body", async () => {
    const { sendAlert } = await import("../mailer.js");
    await mkdir(join(vaultDir, "logs"), { recursive: true });
    const previous = process.env.MAIL_TRANSPORT;
    process.env.MAIL_TRANSPORT = "outbox";
    try {
      await sendAlert(
        {
          ticker: tk("DELL"),
          action: "ADJUST_STOP",
          ticket: { direction: "ADJUST_STOP", currency: "USD" },
          thesis_summary: "t",
          triggers: ["big_move"],
        },
        { kind: "ADJUST_STOP", currency: "USD", price: 300.8, stop: 201.99, previousStop: 0, stopAtr: 3 },
      );
    } finally {
      process.env.MAIL_TRANSPORT = previous;
    }
    const outbox = join(vaultDir, "logs", "outbox");
    const [file] = await readdir(outbox);
    const raw = await readFile(join(outbox, file), "utf8");
    assert.match(raw, /ALERTA DE OPERACIÓN: ADJUST_STOP Dell Technologies \(DELL\)/);
    assert.match(raw, /Empresa:\s+Dell Technologies \(DELL\)/);
  });
});

describe("company names — the emails", () => {
  it("heartbeat digest: subject and lines", () => {
    const email = renderHeartbeatDigest(
      digest({ noStop: [{ ticker: tk("DELL"), currency: "USD" }], escalated: [signal] }),
      undefined,
      label,
    )!;
    assert.match(email.subject, /posición sin stop: Dell Technologies \(DELL\)/);
    assert.match(email.body, /- Dell Technologies \(DELL\) \(silo USD\)/);
    assert.match(email.body, /- Dell Technologies \(DELL\): big_move/);
  });

  it("heartbeat digest: the table column is the company", () => {
    const email = renderHeartbeatDigest(
      digest({
        breaches: [
          {
            ticker: tk("DELL"),
            currency: "USD",
            volume: 1,
            price: 190,
            stopLoss: 201,
            belowStopPct: 5,
            unrealizedPl: -10,
          },
        ],
      }),
      undefined,
      label,
    )!;
    assert.match(email.body, /\| Empresa \| Precio \|/);
    assert.match(email.body, /\| Dell Technologies \(DELL\) \| 190,00 USD \|/);
  });

  it("screening: every list of tickers", () => {
    const lines = buildScreeningEmailLines(
      [
        {
          ticker: tk("DELL"),
          name: "Dell Technologies",
          index: "S&P 500",
          currency: "USD",
          currentPrice: 300,
          interesting: true,
          conviction: "low",
          convictionPoints: [],
          reason: "r",
          thesis: "t",
          nextCatalyst: null,
          horizon: "medium",
          invalidation: [],
          setups: [],

          exploration: false,
        },
      ],
      { today: "2026-12-12", overdueReview: null, pendingExitCriteria: ["DELL"] },
      undefined,
      label,
    ).join("\n");
    assert.match(lines, /^Dell Technologies \(DELL\) {2}\[/m);
    assert.match(lines, /^ {2}Dell Technologies \(DELL\) r$/m);
    assert.match(lines, /"Cuándo dejaría de ser válida": Dell Technologies \(DELL\)\./);
  });

  it("Monday briefing: the engine tickets", () => {
    const section = formatEngineTicketsSection(
      [{ ticker: tk("DELL"), action: "SELL", codes: ["no_atr"], ticket: null }],
      undefined,
      label,
    );
    assert.match(section, /### SELL Dell Technologies \(DELL\) —/);
  });
});

describe("company names — the reasoner", () => {
  it("is told the name of the company it analyzes", () => {
    assert.match(
      buildUserPrompt(signal, [], "Dell Technologies"),
      /\nAsset: DELL \(USD\)\nCompany: Dell Technologies\n/,
    );
    assert.doesNotMatch(buildUserPrompt(signal, []), /Company:/);
  });

  it("is asked to write companies as Name (TICKER) in free text only", () => {
    assert.match(responseLanguageInstruction(), /write a company as "Name \(TICKER\)".*keep the bare ticker/);
  });
});
