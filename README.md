# Finance Agent

A swing-trading assistant for a small personal portfolio. It runs cheap technical filters in code
several times a day, escalates to Claude only when a signal fires, and emails a proposal with its
ticket already computed. **It never places orders**: you decide and execute at your broker.

> [!WARNING]
> **Not financial advice.** This is a personal project shared as-is under the MIT license. It
> makes mistakes, its rules are calibrated on small samples, and any trade you make with it is
> your decision and your risk. Market data comes from Yahoo Finance's unofficial API by default:
> you are responsible for respecting [Yahoo's terms of use](https://legal.yahoo.com/us/en/yahoo/terms/otos/index.html).

## At a glance

- **What it does**:
  - Watches your positions and watchlist in two currency silos (EUR, USD).
  - Detects entry setups (pullbacks and breakouts).
  - Blocks the ones that fail deterministic rules.
  - Sizes every ticket by risk, and asks Claude only about what is actually buyable or at risk.
  - Ranks a weekly screening, briefs you on Mondays, and records every decision, including the ones not to act, so it can measure itself against simply holding a benchmark ETF.
- **Where state lives**: Markdown files in a data directory you own (the _brain_), read in any notes app and versioned in git ([ADR-0003](docs/decisions/0003-state-as-versioned-markdown.md)).
- **Run it in one command**, with no keys and no network:

  ```bash
  npm ci && npm run demo -- --currency EUR
  ```

- **SLO**: the quality of its proposals against what actually happened, executed or not, with confidence bounds ([SLO](#slo)). Operational cost: at most one Claude call per escalated signal.
- **Terms** such as R, plan R, silo or setup are defined in the [glossary](docs/glossary.md).
- **Quality**: [How to test](#how-to-test) and [Quality gates](#quality-gates).

## Requirements

- Node.js ≥ 22 (`.nvmrc`) and npm.
- To run it for real:
  - an [Anthropic API key](https://console.anthropic.com/), or Claude Code for [handoff mode](#handoff);
  - an SMTP account (for example Gmail with an app password);
  - a GitHub repository for your data, if you want it scheduled.

## Quick start

```bash
npm ci
npm test
npm run demo -- --currency EUR   # or USD
```

The demo runs one heartbeat against the example brain in [`examples/brain/`](examples/brain): a
fictitious portfolio (made from a [deposit batch](examples/brain/inbox/2026-09-01-start.yaml)), watchlist, two theses, policy and universe. Prices are synthetic, from
[`examples/market/`](examples/market). It works on a temporary copy, does not call Claude (the
escalations stay in `logs/pending/`) and sends no email (`MAIL_TRANSPORT=none`): it writes it in the
copy's `logs/emails/` and prints it.

- In EUR it shows a position close to its stop being escalated and an armed breakout with its Buy Stop.
- In USD it shows an armed breakout.

`npx tsx examples/market/generate.ts` regenerates the prices.

## Configuration, step by step

Every variable is documented in [`.env.example`](.env.example). Copy it to `.env` for local runs.
In GitHub Actions they come from repository variables and secrets.

1. **Data directory.** Copy [`examples/brain/`](examples/brain) to your own repository and set `VAULT_PROJECT_DIR` to it. Fill in:
   - `inbox/`, where your starting portfolio is a batch of commands, as [`examples/brain/inbox/2026-09-01-start.yaml`](examples/brain/inbox/2026-09-01-start.yaml) is (the demo starts from it): the first `deposit` of a currency creates that silo, so you need no `portfolio.md`, and `npm run inbox:ingest` makes the engine's own store from it (`state/portfolio.json`), kept in sync with your broker ([Portfolio sync](examples/brain/routines/portfolio-sync.md); the [deposit command](docs/input-format.md#inboxyaml)). Every buy and sale is told with a batch of commands in `inbox/` (the only way a trade is recorded), a currency conversion with a `convert` command, a split with a `split` command, a stop change with a `set_stop` command (the engine drops its own stop proposals there too, [below](#the-engines-stop-proposals)), a deposit or a withdrawal with a `deposit` or `withdrawal` command, and `portfolio.md` is a view the engine generates, overwritten at each change ([format](docs/input-format.md#portfoliomd)). A batch the engine rejects is never forgotten: it stays in `inbox/rejected/` and is named in every heartbeat digest until a later batch replaces it (`replaces:`) or discards it (`discard`);
   - your [watchlist](docs/glossary.md#watchlist), which starts with `watch` commands in a batch, as in the example above: the watchlist is engine state, changed with `watch` and `stop_watching` commands in `inbox/` (the weekly screening and the Monday briefing drop theirs there too), and `watchlist.md` is a view the engine generates ([format](docs/input-format.md#watchlistmd));
   - `screening-universe.md` and the theses, which you keep editing by hand.
   - The configuration files (`strategies/base.md`, `portfolio-policy.md`, `screening-universe.md` and the `routines/` prompts) are validated each time a run reads them: the engine keeps the last valid version in `state/config/`, runs on it while a file you edited does not validate, and says so in every heartbeat digest and in the Monday briefing email ([the files](docs/input-format.md#configuration-files), [last valid configuration](docs/glossary.md#last-valid-configuration)).

   The format is a versioned contract: [`docs/input-format.md`](docs/input-format.md).

2. **Benchmarks.** Set `REFERENCE_TICKER_EUR` and `REFERENCE_TICKER_USD` to one **accumulating** ETF per silo, for example a STOXX Europe 600 and an S&P 500 UCITS ETF. They drive the shadow portfolio, the market regime and relative strength ([ADR-0009](docs/decisions/0009-swing-framework-risk-sizing-and-measurement.md)).
3. **Reasoner.**
   - `ANALYST_PROVIDER=api` with `ANTHROPIC_API_KEY`;
   - or `handoff`, to leave the reasoning to a Claude Code session ([below](#reasoner-api-or-handoff)).
4. **Email.**
   - `MAIL_TRANSPORT` says how email goes out. It is required and has no default: every command that can send stops at startup if it is unset, invalid or missing what it needs, so a lost alert never goes unnoticed ([flow](docs/flows.md#email-delivery)).
   - To send, set `MAIL_TRANSPORT=smtp` with `SMTP_USER`, `SMTP_PASS` and `ALERT_EMAIL_TO` (and `SMTP_HOST` and `SMTP_PORT` if you do not use Gmail).
   - To run without email, for example locally, set `MAIL_TRANSPORT=none` (the value in `.env.example`): nothing is sent, each message is written as a Markdown file in `logs/emails/` ([Log retention](docs/log-retention.md#report-files-written-when-email-is-off)) and the run passes. In the reusable workflows, pass `email: false` (default `true`) and omit `smtp-user`, `alert-email-to` and `SMTP_PASS`. In `email-relay.yml`, `email: false` also skips the screening summary: queued alerts and a pending screening run stay untouched, and no report file is written for them.
   - From an environment that can't open SMTP, use `MAIL_TRANSPORT=outbox` and run the relay ([ADR-0005](docs/decisions/0005-email-outbox-and-relay.md)).
5. **Output language.** `OUTPUT_LANGUAGE=en` (default) or `es` for emails, reports and notes. The input format stays in English.
6. **Broker parameters.** The engine integrates with no broker. Tell it what yours allows and charges:
   - `BROKER_FRACTIONAL_SHARES`;
   - `BROKER_MIN_ORDER_VALUE`.
7. **Account environment.** `ACCOUNT_ENV=real` for a real-money account (the [two-month rule](docs/glossary.md#two-month-rule) warning of a buy-back applies only then) or `paper`; unset, the engine treats it as neither. Any other value is refused, naming the variable. The reusable workflows don't pass `ACCOUNT_ENV`, so the runs they schedule show no warning.
8. **Check connectivity.** `npm run smoke-test` checks Yahoo Finance and, if a key is set, Anthropic, without touching your data or sending email.

### Scheduling from your data repository

Your data repository calls this repository's reusable workflows, pinned to a tag
([ADR-0001](docs/decisions/0001-public-engine-private-data.md)). They run the engine with
read-only permission and return the changes as a patch. Your workflow applies the patch and
commits it:

```yaml
name: Finance Agent — heartbeat
on:
  schedule:
    - cron: "0 17 * * 1-5" # after the European close
permissions: {}
jobs:
  heartbeat:
    permissions:
      contents: read
    uses: alvaromongon/finance-agent/.github/workflows/heartbeat.yml@v0.3.0
    with:
      currency: EUR
      data-path: finance-agent # where your brain lives in this repo
      engine-repository: alvaromongon/finance-agent
      engine-ref: v0.3.0
      output-language: en
      reference-ticker-eur: ${{ vars.REFERENCE_TICKER_EUR }}
      reference-ticker-usd: ${{ vars.REFERENCE_TICKER_USD }}
      smtp-user: ${{ vars.SMTP_USER }}
      alert-email-to: ${{ vars.ALERT_EMAIL_TO }}
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      SMTP_PASS: ${{ secrets.SMTP_PASS }}
  commit:
    needs: heartbeat
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v7
      - uses: alvaromongon/finance-agent/.github/actions/commit-changes@v0.3.0
        with:
          artifact: ${{ needs.heartbeat.outputs.changes-artifact }}
          paths: finance-agent/logs/ finance-agent/portfolio.md finance-agent/telemetry/ finance-agent/state/config/
          state-paths: finance-agent/state/ finance-agent/portfolio.md
          message: "chore(logs): heartbeat EUR"
```

The other flows follow the same pattern; their complete callers are in
[`examples/workflows/`](examples/workflows) ([below](#api-runner-github-actions)).
Upgrading the engine means changing the tag.

### Reasoner: API or handoff

#### API runner: GitHub Actions

The API runner is one way to run the flows, the one the reusable workflows implement: the engine
calls the Anthropic API itself, on a schedule. Copy the callers you need from
[`examples/workflows/`](examples/workflows) to `.github/workflows/` in your data repository, set
`data-path` to where your brain lives, and add the repository variables and secrets of
[Configuration](#configuration-step-by-step). Each one is pinned to a release tag and has a
`commit` job that applies the run's patch and commits only the paths that flow writes. Other
runners are possible, for example Claude Code routines with `handoff` (below).
To move between the two, see [Switching modes](docs/routine-runner.md#switching-modes).

| Example                                                                   | Triggers                                                                                                                         | Commits                                                                                                     |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [`heartbeat-eu.yml`](examples/workflows/heartbeat-eu.yml)                 | Weekdays 17:00 UTC                                                                                                               | `logs/`, `inbox/`, `portfolio.md`, `telemetry/`, `state/config/`                                            |
| [`heartbeat-us.yml`](examples/workflows/heartbeat-us.yml)                 | Weekdays 22:30 UTC                                                                                                               | `logs/`, `inbox/`, `portfolio.md`, `telemetry/`, `state/config/`                                            |
| [`heartbeat-eu-handoff.yml`](examples/workflows/heartbeat-eu-handoff.yml) | Weekdays 17:00 UTC, then wakes a routine (handoff runner)                                                                        | `logs/`, `inbox/`, `portfolio.md`, `telemetry/`, `state/config/`                                            |
| [`heartbeat-us-handoff.yml`](examples/workflows/heartbeat-us-handoff.yml) | Weekdays 22:30 UTC, then wakes a routine (handoff runner)                                                                        | `logs/`, `inbox/`, `portfolio.md`, `telemetry/`, `state/config/`                                            |
| [`monday-briefing.yml`](examples/workflows/monday-briefing.yml)           | Mondays 06:00 UTC                                                                                                                | `logs/`, `inbox/`, `portfolio.md`, `telemetry/`, `state/config/`, `tesis/`                                  |
| [`screening.yml`](examples/workflows/screening.yml)                       | Saturdays 08:00 UTC                                                                                                              | `logs/`, `tesis/`, `inbox/`, `screening-log.md`, `state/config/`                                            |
| [`inbox.yml`](examples/workflows/inbox.yml)                               | Push to `inbox/*.yaml`, every day 05:40 UTC, manual                                                                              | `state/portfolio.json`, `portfolio.md`, `watchlist.md`, `inbox/` (with `applied/` and `rejected/`), `logs/` |
| [`email-relay.yml`](examples/workflows/email-relay.yml)                   | Push to the default branch (`main` in the example) of `logs/outbox/**` or the screening `results.jsonl`, hourly fallback, manual | `logs/`                                                                                                     |

##### The engine's stop proposals

A stop the engine proposes (`ADJUST_STOP`, from the heartbeat, `pending:record` or the Monday briefing) is never
written into the state by the flow that proposes it: it drops a new batch file in `inbox/` with a `set_stop` command per
proposal (`<date>-heartbeat-eur-stops.yaml`), and `inbox:ingest` applies it like yours, under the stop contract of
[the input format](docs/input-format.md#inboxyaml). The alert and the digests say so; placing the stop at your broker is
still your job. That is why the heartbeat
and briefing examples commit `inbox/`. Whether the engine's batch waits for you or is applied by the daily run of
`inbox.yml` is your workflow's choice: delete its `schedule` trigger (a push made with the default `GITHUB_TOKEN` starts
no workflow) to apply only what you run yourself. A proposal already waiting in `inbox/` is not dropped twice.

##### State writes never overlap

The engine's state (`state/portfolio.json`, the [store](docs/glossary.md#store), which holds the
[watchlist](docs/glossary.md#watchlist) too, and the `portfolio.md` and `watchlist.md` views generated
from it) is written by runs that can start at any time: the three triggers of `inbox.yml`. The
heartbeat and the briefing write no state: **prices are [telemetry](docs/glossary.md#telemetry)**, kept in
`telemetry/prices-<ccy>.json` and shown in the generated `portfolio.md`, never in the store. Any trigger is valid as long as the writes do not overlap
([ADR-0018](docs/decisions/0018-commands-are-the-only-way-to-change-state.md)):

- **The three triggers of `inbox.yml` share one `concurrency` group**, so one run applies the inbox at a time. A run that
  waits is replaced by a newer one, which loses nothing: it reads the whole inbox when it starts. (A push made with the
  default `GITHUB_TOKEN`, the engine's own included, starts no workflow, so a run never starts another.)
- **`inbox:ingest` commits the state as a [compare-and-swap](docs/glossary.md#compare-and-swap)** (`STATE_COMMIT=git`,
  which `inbox.yml` sets), retrying at most `STATE_COMMIT_ATTEMPTS` times (3); a run that keeps losing leaves its
  batches in `inbox/` for the next run and its output says so. A retry reads the store again, and the watchlist with it. `inbox.yml` is therefore the one workflow of the engine
  that commits itself and needs `contents: write`; its credential (`STATE_COMMIT_TOKEN`) is read once and
  removed from the engine's environment, so of the processes the engine spawns, only `git fetch` and `git push` get it.
- **`decision:record` does the same only with `STATE_COMMIT=git`, and no workflow of the engine or of the examples runs
  it**: you run it by hand or from the portfolio-sync routine, where it leaves its files in the working copy for you to
  commit (`git push` refuses a commit made over a stale head, so a write is never overwritten).
- **The heartbeat and the briefing take no lock, and write no state.** Stop detection reads the checkout it started from
  (the last commit) and never waits for a write. Their last prices go to `telemetry/prices-<ccy>.json` (one file per silo,
  so the two heartbeats never write the same file) and into the generated `portfolio.md`, which reaches the data repository
  through `commit-changes` with `state-paths`: if another run committed the store or its view since they started, the view is
  dropped with a warning and the rest (logs, telemetry, briefing files) is committed; the next run generates it again. A push
  that loses a race is retried from the new head, putting back only the files the run's patch touched.
- **Add `logs/decisions.jsonl merge=union` to the `.gitattributes` of your data repository** (with the path of your
  data folder in front). The heartbeat and an ingest both append to that file; with the attribute their lines are
  merged, and without it the heartbeat's patch conflicts, `commit-changes` fails with an error and that heartbeat's
  logs are not committed (the file is append-only and each line is independent, so the union loses none).

The relay is only needed for runners that use `MAIL_TRANSPORT=outbox` (they can't open SMTP); do
not install it in API mode, where the other flows send their own emails. Its hourly cron costs
runner minutes even when the outbox is empty, and if `outbox:send` fails after sending some files,
they are sent again the next hour. It runs one at a time (`concurrency`) and also polls hourly,
because a push made with the default `GITHUB_TOKEN` does not trigger workflows. To run without
email, see _Email_ above; `heartbeat-eu`, `heartbeat-us`, `monday-briefing` and `screening` carry `email: false` commented out.

#### Handoff

With `ANALYST_PROVIDER=handoff`, the engine writes each escalation and its prompts to
`logs/pending/` instead of calling the API. A Claude Code session, for example a scheduled
routine, then reasons over them through deterministic commands that validate its answer before
recording anything ([ADR-0004](docs/decisions/0004-handoff-mode-for-the-reasoner.md)):

| Flow                  | Commands                                                        |
| --------------------- | --------------------------------------------------------------- |
| Heartbeat escalations | `pending:list`, `pending:show`, `pending:record`                |
| Monday briefing       | `monday-briefing:prepare`, `monday-briefing:finalize`           |
| Weekly screening      | `screening:prepare`, `screening:resolve`, `screening:summarize` |

`pending:record` records the answer (decision log and email) and closes nothing: a [pending escalation](docs/glossary.md#pending-escalation) stays in every
digest until a `resolve` command in `inbox/` closes it ([input format](docs/input-format.md#inboxyaml),
[flow](docs/flows.md#resolve-a-pending-escalation)).

The system prompts live in your brain, under `routines/`.

One runner for this mode is scheduled Claude Code routines: the orchestration prompts, the routine
environment (variables, network allowlist, engine pinned by a SessionStart hook), how the heartbeat
wakes the routine and the email relay it requires are in
[Runner: handoff with Claude Code routines](docs/routine-runner.md). It is an example; other runners
are possible.

## Commands

| Command                                 | What it does                                                                                                                              |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run demo -- --currency EUR\|USD`   | One heartbeat against the example brain, offline                                                                                          |
| `npm run heartbeat:eu` / `heartbeat:us` | One heartbeat for a silo                                                                                                                  |
| `npm run weekly-screening`              | Weekly screening (API mode)                                                                                                               |
| `npm run monday-briefing`               | Monday briefing (API mode)                                                                                                                |
| `npm run decisions:evaluate`            | Writes `logs/decisions-evaluation.md`: the SLO report                                                                                     |
| `npm run decisions:chart`               | Writes `logs/decisions-evaluation.svg`: SLI 1 chart                                                                                       |
| `npm run decision:record`               | Records a stop adjustment (JSON stdin)                                                                                                    |
| `npm run inbox:check`                   | Checks the batches in `inbox/` against your portfolio                                                                                     |
| `npm run inbox:ingest`                  | Applies the batches in `inbox/`: all or nothing each                                                                                      |
| `npm run state:repair`                  | Rebuilds a corrupt `state/portfolio.json` from the decision log and `inbox/applied/`, or refuses ([flow](docs/flows.md#repair-the-state)) |
| `npm run analyze -- --ticker <TICKER>`  | Technicals and current setups of one security                                                                                             |
| `npm run outbox:send`                   | Sends the queued emails (relay)                                                                                                           |
| `npm run smoke-test`                    | Connectivity check                                                                                                                        |

`decision:record` takes one JSON event on stdin: `adjust_stop`; a buy, a sale, a deposit, a withdrawal and a currency [conversion](docs/glossary.md#conversion) are no longer recorded there but with the `buy`, `sale`, `deposit`, `withdrawal` and `convert` commands of a batch in `inbox/` (so is a split, with `split`). The [portfolio sync guide](examples/brain/routines/portfolio-sync.md)
gives the example of each and the order that keeps the P&L right. What to delete, move and archive
in `logs/`, and how `DECISIONS_ARCHIVE_DIR` reads old quarters back: [Log retention](docs/log-retention.md).

## Docker

```bash
docker build -t finance-agent .
docker run --rm finance-agent                       # offline demo against the example brain
docker run --rm -v "$PWD/brain:/data" --env-file .env finance-agent dist/index.js --currency EUR
```

Multi-stage build on `node:22-slim`. The runtime is distroless (`nodejs22-debian13:nonroot`): no
shell, a non-root user, production dependencies only. Your brain is mounted at `/data`
(`VAULT_PROJECT_DIR`).

## How to test

```bash
npm test               # all tests, offline: every external dependency is stubbed
npm run test:coverage  # with coverage; fails below 80% of lines
npm run check          # the full local gate: typecheck, lint, format, tests with coverage
```

Besides the [requirements](#requirements), `npm test` needs `bash` and `jq` on the `PATH`: some tests run
the shell scripts and the documented commands.

Tests never call Yahoo Finance, Anthropic or SMTP. Shared test data and bar builders live in
`src/tests/fixtures/`.

## Structure and conventions

```
src/
  index.ts, heartbeat*.ts     # the heartbeat: signals, setups, risk triggers
  weekly-screening.ts         # screening: prepare / resolve / summarize
  screening-ranking.ts        # filter 0 and ranking
  monday-briefing.ts          # briefing: prepare / finalize
  decisions*.ts, decision.ts  # decision log, evaluation, manual records
  analyst/, claude-analyst.ts # reasoner backends (api, handoff) and prompts
  providers/                  # market data (yahoo-finance, fixtures)
  utils/                      # pure rules: sizing, stops, eligibility, setups, regime…
  i18n/                       # output catalogs (en, es)
  portfolio-store.ts          # the portfolio [state port](docs/glossary.md#state-port): the one way flows read and write it
  vault-io.ts                 # reads and writes the rest of the brain
  tests/                      # node:test suites
examples/brain/               # fictitious brain in the v1 format
examples/market/              # synthetic daily bars for the demo
docs/                         # input format, ADRs, agent workflow
build/lowered-bar.py          # the lowered-bar guard (from the quality-baseline skill)
```

TypeScript in strict mode with ESM, `node:test`, ESLint (`typescript-eslint` type-checked) and Prettier.
Code, comments and docs are in English.

## Design

```mermaid
flowchart LR
  subgraph data["Your data repository (brain)"]
    P[(state/portfolio.json)]
    U[screening-universe.md]
    L[(logs/decisions.jsonl)]
  end
  Y[Yahoo Finance] --> H
  P -- "portfolio and watchlist" --> H["Heartbeat: signals, setups, eligibility, sizing (no LLM)"]
  H -- "buyable setups and risk triggers only" --> C{{"Claude (api or handoff)"}}
  C --> V[Validate the ticket]
  H -- "blocked and armed setups" --> L
  V --> L
  V --> E[Email]
  H -- "stop breached or too tight" --> E
  U --> S["Weekly screening: filter 0, ranking, exploration"] --> C
  L --> D["decisions:evaluate (SLO report)"]
```

How each flow works, step by step, with the rules and parameters in force: [docs/flows.md](docs/flows.md).

The main decisions, each in its ADR ([index](docs/decisions/README.md)):

- **Escalate to Claude only after deterministic filters** ([0002](docs/decisions/0002-escalate-to-claude-only-after-deterministic-filters.md)). A quiet day costs no tokens. The model reads news and theses; the code does the arithmetic.
- **Deterministic where money is involved** ([0009](docs/decisions/0009-swing-framework-risk-sizing-and-measurement.md); [eligibility](docs/flows.md#entry-eligibility) and [stops](docs/flows.md#stops-in-atr) in the flows). Stop, size and R:R come from the engine: 1% risk per trade, stops in ATR, 2:1 minimum.
- **State in Markdown, decisions in JSON Lines** ([0003](docs/decisions/0003-state-as-versioned-markdown.md), [0006](docs/decisions/0006-single-append-only-decision-log.md)). Readable and editable by a person, mergeable by git, and every decision measurable.
- **Outbox pattern** ([0005](docs/decisions/0005-email-outbox-and-relay.md)). Email from environments that can't open SMTP, never lost.
- **Setups as the single way in** ([entry setups](docs/flows.md#entry-setups)), fed by a ranked screening with a random exploration control ([screening funnel](docs/flows.md#the-screening-funnel)).

## SLO

The engine proposes; you decide. Its objective is therefore **the quality of its proposals
against what actually happened**, not speed ([ADR-0014](docs/decisions/0014-decision-quality-slo.md)).
A proposal does not need to be executed to be judged: the evaluator replays its plan (entry, stop,
target) on the following sessions. The SLIs are computed by `npm run decisions:evaluate` from the
decision log, with no LLM. Results are in [R](docs/glossary.md#r), multiples of the risk taken on
each trade:

| SLI                                                                                                                                               | Target                                                                                                  | Measured (example brain, 2026-10-17)                                                       | Status              |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------- |
| **Proposal quality** (headline): [plan R](docs/glossary.md#plan-r) of every buy proposal over 60 sessions, executed or not, against the benchmark | 90% lower bound > 0R                                                                                    | 0 of 30 proposals                                                                          | Insufficient data   |
| Screening lift: ranked candidates minus exploration, excess return at 60 sessions                                                                 | lower bound > 0                                                                                         | 0 decisions                                                                                | Insufficient data   |
| Your portfolio against a shadow portfolio holding the benchmark (private)                                                                         | real ≥ shadow                                                                                           | not published                                                                              | n/a                 |
| Expectancy of the trades you executed from proposals, net R (private)                                                                             | lower bound > 0R                                                                                        | not published                                                                              | n/a                 |
| **Operational**: Claude calls and provider requests per heartbeat, over a 40-ticker watchlist with every provider stubbed                         | 0 Claude calls on a quiet run; exactly 1 per escalated signal; history requests ≤ tickers + 1 + signals | holds: 3 of 3 checks pass ([`slo-operational.test.ts`](src/tests/slo-operational.test.ts)) | Met, enforced in CI |

Status is _Met_, _Aspirational_ (target not reached yet), _Baseline_ (target is the measured value)
or _Insufficient data_. Below 30 proposals the headline stays "insufficient data", and
"inconclusive" while its interval contains 0. The measured value comes from the fictitious
[example brain](examples/brain), which has no decisions: it shows the method, not a result.
Rerun `npm run decisions:evaluate` on your own brain for yours.

There is no wall-clock target: with stubs on shared CI runners a duration measures neither Yahoo
nor Claude, and it would be flaky (ADR-0014). The two private SLIs depend on your account and your execution. They stay in your own report.
This repository publishes the method, the targets and the evaluator, and runs them on the example
brain. Publishing the evaluation of real proposals is deferred until there is a sample. It would
be in R, with no money, and pre-registered rather than selected ([ADR-0014](docs/decisions/0014-decision-quality-slo.md)).
Confidence bounds and per-regime reporting are being added to the evaluator
([#1](https://github.com/alvaromongon/finance-agent/issues/1)).

## Assumptions and limits

- Two currency silos, EUR and USD, each with its benchmark.
- Daily bars: a gap through a stop is booked at the stop.
- The portfolio is synced by hand. The engine can't know whether your broker executed a stop, so it warns you to check.
- Yahoo Finance's endpoints are unofficial and can change without notice. The provider falls back from batch to per-ticker requests, but has no paid alternative yet.
- Some stored values inherited from the original deployment are in Spanish: the decision `origin` (`sistema`, `propietario`) and the market regime (`favorable`, `neutral`, `adverso`). They are part of the stored format.

## Quality gates

| Check                                                                 | Local (`.githooks/pre-push`) | CI                                            |
| --------------------------------------------------------------------- | ---------------------------- | --------------------------------------------- |
| Lowered bar: no skipped, deleted or looser tests, no new suppressions | ✓                            | ✓, on pull requests                           |
| Locked install (`npm ci`)                                             | —                            | ✓                                             |
| Dependency audit (high+, production)                                  | ✓                            | ✓                                             |
| Typecheck (`tsc --noEmit`)                                            | ✓                            | ✓                                             |
| Lint, warnings fail                                                   | ✓                            | ✓                                             |
| Format check (Prettier)                                               | ✓                            | ✓                                             |
| Tests with line coverage ≥ 80%                                        | ✓                            | ✓, with the coverage table in the run summary |
| CodeQL (JavaScript/TypeScript, Actions)                               | —                            | ✓, also weekly                                |
| Docker build, demo in the container, Trivy (CRITICAL/HIGH, fixed)     | —                            | ✓                                             |
| Workflow lint (actionlint, incl. `examples/workflows/`)               | ✓ if installed               | ✓                                             |
| Dependabot (npm, Actions, 7-day cooldown; patch/minor auto-merge)     | —                            | ✓                                             |

The hook is enabled by `npm ci` (`prepare` sets `core.hooksPath`).

The lowered-bar guard diffs the branch against its merge base. When the owner agrees the bar must
move (a feature removed with its tests, a test left `todo`), a commit trailer
`Lowered-bar: <reason>` accepts the findings: the check passes and lists them. Agents never add the
trailer, so a PR carrying it waits for the owner.

## Future enhancements

- Confidence bounds, per-regime reporting and execution-gap measures in `decisions:evaluate` ([#1](https://github.com/alvaromongon/finance-agent/issues/1)).
- A pluggable paid market data provider.

## How this was built

Developed with AI assistance (Claude Code), with test-driven development and an issue-to-PR
workflow described in [`docs/agents/workflow.md`](docs/agents/workflow.md). Design decisions are
recorded as ADRs and proposed through pull requests.

## License

[MIT](LICENSE)
