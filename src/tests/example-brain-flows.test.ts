/**
 * Every flow of the engine against a temporary copy of examples/brain, with the
 * fixtures provider, canned reasoner answers and a stubbed mail transport: no
 * network, no Claude, no SMTP. It proves the example prompts and files match
 * what prepare / finalize / resolve expect (spec #14, metric 2).
 */
import { describe, it, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Signal } from "../types.js";

const EXAMPLES = join(import.meta.dirname, "..", "..", "examples");
const MONDAY_REPORT = `## 0. Resumen ejecutivo

- Keep the cash for the next setup.

## 1. Plan de la semana

Keep the available cash in both currencies.

## 2. Salud de posiciones

| Ticker | P/L | Stop | Verdict | Note |
|---|---|---|---|---|
| SAP.DE | 0 | 168,00 | KEEP | Example |

## 3. Watchlist — Revisión

| Ticker | Price | Setup | Verdict | Note |
|---|---|---|---|---|
| AIR.PA | 150 | armed breakout | KEEP | Example |

## 4. Contexto macro y sectorial

- Fuente: [example](https://example.com/markets)

## 5. Próximos eventos a vigilar

| Date | Asset | Event | Impact |
|---|---|---|---|
| 2026-11-05 | SAP.DE | Results | High |

## AUTOMATED_ACTIONS
RETIRE:
PLAN_SUMMARY: Keep the cash this week
PROPOSALS: [{"ticker":"SAP.DE","action":"ADJUST_STOP","conviction":"medium"}]
`;

/** Snapshot of process.env, so a suite restores what it (or runDemo) changed. */
const snapshotEnv = () => ({ ...process.env });
const restoreEnv = (saved: NodeJS.ProcessEnv) => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
};

describe("every flow runs on the example brain", () => {
  let dir: string;
  let savedEnv: NodeJS.ProcessEnv;
  let logMock: ReturnType<typeof mock.method>;
  const emailsQueued = async () => {
    const files = await readdir(join(dir, "logs", "outbox")).catch(() => [] as string[]);
    return files.length;
  };

  before(async () => {
    savedEnv = snapshotEnv();
    // The bars end on 2026-10-09: pin the clock to the following Monday so no
    // freshness check depends on the day the suite runs.
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-12T12:00:00Z") });
    logMock = mock.method(console, "log", () => {});
    mock.method(console, "warn", () => {});
    mock.method(console, "error", () => {});
    // The USD heartbeat first: the EUR one leaves the brain the rest uses.
    const { runDemo } = await import("../demo.js");
    const usd = await runDemo("USD");
    assert.equal(usd.pending.length, 0);
    assert.equal(usd.emails.length, 1);
    await rm(usd.dir, { recursive: true, force: true });
    const eur = await runDemo("EUR");
    dir = eur.dir;
    assert.equal(eur.emails.length, 1);
    // The demo runs with email off; the flows below queue theirs, as in a routine.
    process.env.MAIL_TRANSPORT = "outbox";
  });

  after(async () => {
    mock.timers.reset();
    mock.restoreAll();
    restoreEnv(savedEnv);
    await rm(dir, { recursive: true, force: true });
  });

  it("pending:record records the escalation with a canned answer and leaves it open", async () => {
    const { listPending, recordPending } = await import("../pending.js");
    logMock.mock.resetCalls();
    await listPending();
    const [file] = await readdir(join(dir, "logs", "pending"));
    assert.deepEqual(
      logMock.mock.calls.map((c) => c.arguments[0]),
      [file.replace(/\.md$/, "")],
    );
    assert.match(file, /sap\.de\.md$/);
    await recordPending(file, {
      ticker: "SAP.DE",
      action: "HOLD",
      ticket: { direction: "HOLD", currency: "EUR" },
      thesis_summary: "Example: the stop holds.",
      triggers: ["approaching_stop"],
    });
    // Only a resolve command closes it: the file stays.
    assert.deepEqual(await readdir(join(dir, "logs", "pending")), [file]);
  });

  it("decisions:evaluate writes the evaluation the briefing reads", async () => {
    // The real command: it runs main() on import and writes the file.
    await import("../decisions-evaluate.js");
    const file = join(dir, "logs", "decisions-evaluation.md");
    // The command exposes nothing to await: wait for the file, up to a deadline no slow runner reaches.
    // performance.now(), not Date.now(): the suite mocks Date, so it does not move.
    const deadline = performance.now() + 30_000;
    let written = "";
    while (written === "" && performance.now() < deadline) {
      written = await readFile(file, "utf8").catch(() => "");
      if (written === "") await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(written.trim().length > 0, "the evaluation file is not empty");
    assert.notEqual(process.exitCode, 1, "the command did not fail");
  });

  it("monday-briefing:prepare + finalize", async () => {
    const { FixturesProvider } = await import("../providers/fixtures.js");
    const { prepareBriefing, finalizeBriefing } = await import("../monday-briefing.js");
    const provider = new FixturesProvider(join(EXAMPLES, "market"));
    const { systemPrompt, userPrompt } = await prepareBriefing(provider);
    assert.equal(systemPrompt, await readFile(join(EXAMPLES, "brain", "routines", "monday-briefing.md"), "utf8"));
    assert.match(userPrompt, /SAP\.DE/);

    const queuedBefore = await emailsQueued();
    await finalizeBriefing(MONDAY_REPORT, provider);
    const logs = await readdir(join(dir, "logs"));
    assert.ok(logs.some((f) => f.endsWith("-monday-briefing.md")));
    assert.equal(await emailsQueued(), queuedBefore + 1);
  });

  it("screening:prepare + resolve + summarize", async () => {
    const { FixturesProvider } = await import("../providers/fixtures.js");
    const { runPrepare, resolveScreeningCandidate, summarizeScreening } = await import("../weekly-screening.js");
    const files = await runPrepare(new FixturesProvider(join(EXAMPLES, "market")), () => Promise.resolve([]));
    assert.ok(files.length > 0, "the example universe yields at least one candidate");

    for (const [i, file] of files.entries()) {
      await resolveScreeningCandidate(
        file,
        i === 0
          ? {
              interesting: true,
              reason: "Example: strong relative strength.",
              thesis: "Example thesis.",
              horizon: "medium",
              next_catalyst: "Results, 2026-11-05",
              invalidation: ["Example: margins fall."],
            }
          : { interesting: false, reason: "Example: nothing to add." },
      );
    }
    const queuedBefore = await emailsQueued();
    await summarizeScreening();
    assert.equal(await emailsQueued(), queuedBefore + 1);
  });

  it("inbox:ingest applies a trade the owner narrates and logs it", async () => {
    const { ingestInbox } = await import("../inbox.js");
    await mkdir(join(dir, "inbox"), { recursive: true });
    await writeFile(
      join(dir, "inbox", "trade.yaml"),
      "schema_version: 1\ncommands:\n  - command: buy\n    ticker: AIR.PA\n    date: 2026-09-15\n    units: 1\n    price: 150 EUR\n  - command: set_stop\n    ticker: AIR.PA\n    price: 140 EUR\n",
      "utf8",
    );
    const result = await ingestInbox();
    assert.equal(result.exitCode, 0, result.lines.join("\n"));
    assert.match(await readFile(join(dir, "logs", "decisions.jsonl"), "utf8"), /AIR\.PA/);
  });

  it("outbox:send delivers every queued email through the stubbed transport", async () => {
    process.env.MAIL_TRANSPORT = "smtp";
    const { processOutbox } = await import("../outbox.js");
    const queued = await emailsQueued();
    assert.ok(queued >= 2, "briefing and screening emails were queued");
    const { sent, failed } = await processOutbox(() => Promise.resolve());
    assert.equal(sent.length, queued);
    assert.deepEqual(failed, []);
    assert.equal(await emailsQueued(), 0);
  });
});

describe("a missing prompt names the example to copy", () => {
  let dir: string;
  let savedEnv: NodeJS.ProcessEnv;

  before(async () => {
    savedEnv = snapshotEnv();
    dir = await mkdtemp(join(tmpdir(), "finance-agent-no-prompts-"));
    await cp(join(EXAMPLES, "brain"), dir, { recursive: true });
    await rm(join(dir, "routines"), { recursive: true, force: true });
    Object.assign(process.env, {
      VAULT_PROJECT_DIR: dir,
      MARKET_DATA_PROVIDER: "fixtures",
      MARKET_FIXTURES_DIR: join(EXAMPLES, "market"),
    });
    // The silos the example batch starts: the flows read the portfolio before they read their prompt.
    const { ingestInbox } = await import("../inbox.js");
    assert.equal((await ingestInbox()).exitCode, 0);
  });

  after(async () => {
    restoreEnv(savedEnv);
    await rm(dir, { recursive: true, force: true });
  });

  it("monday-briefing:prepare", async () => {
    const { FixturesProvider } = await import("../providers/fixtures.js");
    const { prepareBriefing } = await import("../monday-briefing.js");
    await assert.rejects(
      prepareBriefing(new FixturesProvider(join(EXAMPLES, "market"))),
      /routines\/monday-briefing\.md.*examples\/brain\/routines\/monday-briefing\.md/s,
    );
  });

  it("screening:prepare", async () => {
    const { FixturesProvider } = await import("../providers/fixtures.js");
    const { prepareScreening } = await import("../weekly-screening.js");
    await assert.rejects(
      prepareScreening(new FixturesProvider(join(EXAMPLES, "market")), () => Promise.resolve([])),
      /routines\/weekly-screening\.md.*examples\/brain\/routines\/weekly-screening\.md/s,
    );
  });

  it("heartbeat escalation (both analysts read execution-analysis.md)", async () => {
    const { HandoffAnalystProvider } = await import("../analyst/handoff-provider.js");
    const signal = {
      ticker: "SAP.DE",
      currency: "EUR",
      triggers: ["approaching_stop"],
      price: 170,
      entry: { ticker: "SAP.DE", name: "SAP", market: "XETRA", currency: "EUR", horizon: "medium", thesis: "Example." },
      position: undefined,
      cash: 1000,
      siloValue: 1000,
    } as unknown as Signal;
    await assert.rejects(
      new HandoffAnalystProvider().escalate(signal, []),
      /routines\/execution-analysis\.md.*examples\/brain\/routines\/execution-analysis\.md/s,
    );
  });
});
