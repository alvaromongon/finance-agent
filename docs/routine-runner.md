# Runner: handoff with Claude Code routines

One way to run the reasoning without the Anthropic API: scheduled Claude Code routines reason over
what the engine prepares ([ADR-0004](decisions/0004-handoff-mode-for-the-reasoner.md)). It is one
runner among possible others; the [README](../README.md#handoff) describes the commands any
runner uses. Everything here is an example to copy and adapt.

## How the pieces fit

| Flow                  | Woken by                                                          | Routine prompt                                                          |
| --------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Heartbeat escalations | The heartbeat caller after its commit, plus a daily fallback cron | [`pending-escalations.md`](../examples/routines/pending-escalations.md) |
| Monday briefing       | Weekly schedule of the routine                                    | [`monday-briefing.md`](../examples/routines/monday-briefing.md)         |
| Weekly screening      | Weekly schedule of the routine                                    | [`weekly-screening.md`](../examples/routines/weekly-screening.md)       |
| Emails                | `email-relay.yml` in GitHub Actions (required)                    | none: routines only queue them in `logs/outbox/`                        |

The heartbeat still runs in GitHub Actions, with `analyst-provider: handoff`
([`heartbeat-eu-handoff.yml`](../examples/workflows/heartbeat-eu-handoff.yml),
[`heartbeat-us-handoff.yml`](../examples/workflows/heartbeat-us-handoff.yml)). The routines
answer the [pending escalations](glossary.md#pending-escalation) it leaves in `logs/pending/` and write to the same repository: they record each answer with `pending:record` and close the escalation by dropping a `resolve` batch in `inbox/` (never by editing `logs/pending/`). The system prompts the
reasoning follows live in your brain, under `routines/`
([examples](../examples/brain/routines)); the orchestration prompts in this guide only say which
commands to run and when to commit.

## Routine environment

Create one environment for the routines (in claude.ai) with the variables below; the prompts stop
and report if one is missing.

| Variable                                       | Value                                                                                                                                         |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `VAULT_PROJECT_DIR`                            | Absolute path of the brain in the routine's checkout of your data repository.                                                                 |
| `ANALYST_PROVIDER`                             | `handoff`.                                                                                                                                    |
| `MAIL_TRANSPORT`                               | `outbox`: the sandbox cannot open SMTP, so emails are queued and the relay sends them ([ADR-0005](decisions/0005-email-outbox-and-relay.md)). |
| `OUTPUT_LANGUAGE`                              | `en` or `es`: the language of emails, reports and notes.                                                                                      |
| `REFERENCE_TICKER_EUR`, `REFERENCE_TICKER_USD` | The silo benchmark ETFs, as in the [configuration](../README.md#configuration-step-by-step).                                                  |
| `ENGINE_REF`                                   | The engine tag to install, for example `v0.3.0` (used by the hook below).                                                                     |
| `ENGINE_DIR`                                   | Where the hook installs the engine; the prompts run their commands from there.                                                                |
| `ACCOUNT_ENV`                                  | `real` or `paper` (optional): drives only the advisory [two-month rule](glossary.md#two-month-rule) warning on a BUY.                         |

Leave the SMTP variables and `ANTHROPIC_API_KEY` out: neither is used in this runner. The other
variables in [`.env.example`](../.env.example) keep their defaults. `ACCOUNT_ENV` only matters where a BUY is
recorded and warned about: by `pending:record` and by a heartbeat in API mode. The reusable workflows do not pass
`ACCOUNT_ENV` yet, so the heartbeat they run does not warn. The Monday briefing records no BUY.

The email relay is required: with `MAIL_TRANSPORT=outbox` nothing leaves the routine, so install
[`email-relay.yml`](../examples/workflows/email-relay.yml) with its SMTP variables and secret.
Its push trigger starts it when a routine pushes `logs/outbox/**`, and its hourly cron covers
pushes that do not trigger workflows.

## Network access

The sandbox only allows outbound HTTPS to the hosts you allow. Allow at least:

- `query1.finance.yahoo.com`: prices and history.
- `feeds.finance.yahoo.com`: the news feed. The engine calls this host directly because
  `finance.yahoo.com` redirects to it; in the author's observation the allowlist did not follow
  such a redirect (not verified against the official documentation).
- `github.com` (clone of the engine and push to your data repository) and `registry.npmjs.org`
  (`npm ci`).
- Whatever the web search tool needs for the macro and business context.

Without the news host the headlines come back empty and the run continues with a warning; without
the Yahoo price host `monday-briefing:prepare` and `screening:prepare` fail, and the prompts say
to stop.

## Installing the engine at a pinned tag

Add [`install-engine.sh`](../examples/routines/install-engine.sh) to your data repository as
`.claude/hooks/install-engine.sh` and register it as a `SessionStart` hook in
`.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [{ "type": "command", "command": "bash \"$CLAUDE_PROJECT_DIR/.claude/hooks/install-engine.sh\"" }]
      }
    ]
  }
}
```

It clones the engine at `ENGINE_REF` into `ENGINE_DIR` and runs `npm ci`, so every session starts
with the version you chose. `ENGINE_REF` must be a tag, and the environment's Node must satisfy the engine's `engines`.
A failing SessionStart hook does not stop the session, so a failed install leaves no `node_modules` in `ENGINE_DIR` and
the prompts stop and report when it is missing. Upgrading the engine means changing `ENGINE_REF`, as with the `engine-ref` of
the workflow callers; keep both on the same tag.

## Committing to the default branch

Routine sessions work on a session branch by default. The prompts tell the session to check out
the default branch, commit only the paths each flow writes, and `git pull --rebase` before
`git push`. The rebase does not settle every race: a heartbeat or another routine appends to the same files under
`logs/`, so a concurrent commit can conflict. The prompts then run `git rebase --abort`, stop and report, and never
force-push. What the session did not push is not recorded, and a later run does it again. Branch protection or rulesets on the default branch must allow the GitHub identity
connected to the routine to push there (the routine settings have no option for it). Nothing
reads a session branch: the next heartbeat, the email relay and the Monday briefing all look at
the default branch.

The briefing and the screening commit the same paths as their Actions callers, except state (the store and the views
generated from it), which a routine never commits. Escalations have no Actions caller of their own and commit `logs/`
and `inbox/` (the `resolve` batch is applied by the inbox workflow). The briefing adds `telemetry/` (the prices it
refreshes) and `tesis/`, the screening `tesis/` and `screening-log.md`, and both `state/config/` (the engine's copies of
the [last valid configuration](glossary.md#last-valid-configuration)). The briefing and the screening drop their
watchlist proposals in `inbox/`, which `inbox:ingest` applies ([why](../README.md#state-writes-never-overlap)).

## Waking the routine

1. In claude.ai, create the pending-escalations routine with two triggers: an **API** trigger
   (it gives a URL and a token, shown once) and a **daily schedule** as a fallback. The fallback
   covers a failed webhook and escalations the heartbeat committed while the routine was running.
2. Store the URL and the token as the repository secrets `ROUTINE_FIRE_URL` and `ROUTINE_TOKEN`.
3. Use [`heartbeat-eu-handoff.yml`](../examples/workflows/heartbeat-eu-handoff.yml) and/or
   [`heartbeat-us-handoff.yml`](../examples/workflows/heartbeat-us-handoff.yml): one per silo you run in handoff mode,
   each in place of that silo's API caller. Both wake the same routine, with the same `ROUTINE_FIRE_URL` and
   `ROUTINE_TOKEN` secrets. The `wake-routine` job of each
   fires the routine only after the commit job pushed, and only for new escalations. The fire request follows
   [Trigger a routine](https://code.claude.com/docs/en/routines) (checked 2026-10-17). It is a
   research-preview feature, so the `anthropic-beta` header may change; recheck it from time to
   time. The `text` of the request reaches the session as untrusted informational data, and the
   prompts do not depend on it.
4. Create the Monday briefing and weekly screening routines with a weekly schedule and the
   prompts in [`examples/routines/`](../examples/routines).

The `wake-routine` job of each example caller reads the run's patch and fires the routine only if the run added a file to
`logs/pending/`. Files from earlier runs stay there as the record and do not wake it again. Anything left open is picked
up by the next wake or the daily fallback. The pending item
keeps the detection snapshot (strength, benchmark, setup, conviction and price), but entry,
position, cash and silo value are rebuilt from the current watchlist and portfolio (`state/portfolio.json`) when
it is resolved, so a late resolution mixes the day's signal with today's portfolio.

## Signals the routine cannot resolve

The routine leaves open a signal that is stale (its ticker is in neither the watchlist nor the portfolio) or whose answer
was rejected twice, and reports it. It stays named in every digest, and each daily fallback run tries it again. To give it
up, add a batch to `inbox/`, for example `inbox/2026-11-23-discard-xom.yaml`, and push it:

```yaml
schema_version: 1
commands:
  - command: resolve
    id: 2026-11-20-xom # the file name in logs/pending/ without .md
    outcome: discarded
    note: stale
```

Do not delete or edit the file in `logs/pending/`: it is the record. If you want the routine to discard such signals
itself, say so in your `routines/execution-analysis.md`.

## Switching modes

A deployment runs in one of the two [reasoner](glossary.md#reasoner-api-and-handoff) modes:

- **API**: its callers are the [API runner](../README.md#api-runner-github-actions) of the README.
- **Handoff**: its callers and routines are the ones of this guide.

Only one is active at a time: with both, the same signal is analysed twice. The callers of both can stay in
`.github/workflows/`; switching enables one set and disables the other, and pauses or resumes the routines.

| Workflows (the ones you installed)                                             | API      | Handoff  |
| ------------------------------------------------------------------------------ | -------- | -------- |
| `heartbeat-eu.yml`, `heartbeat-us.yml`, `monday-briefing.yml`, `screening.yml` | enabled  | disabled |
| `heartbeat-eu-handoff.yml`, `heartbeat-us-handoff.yml`, `email-relay.yml`      | disabled | enabled  |
| `inbox.yml`                                                                    | enabled  | enabled  |
| Routines in claude.ai (pending escalations, Monday briefing, weekly screening) | paused   | resumed  |

[`switch-mode.sh`](../examples/scripts/switch-mode.sh) does the workflow part with `gh workflow enable` and
`gh workflow disable`: run `switch-mode.sh api` or `switch-mode.sh handoff` from your data repository, or set
`REPO=owner/name`. The routines you pause or resume by hand in claude.ai.

Before switching to API, check that `logs/outbox/` is empty: with the relay disabled, queued emails are not sent.
[Pending escalations](glossary.md#pending-escalation) still open stay open until a `resolve` command closes them.

## Security of the routine

The routines process untrusted text (news headlines, web search results) while holding push
rights. Scope the GitHub identity connected to them to this single repository, without the
`workflow` permission, and protect `.github/**` with rulesets so a manipulated session cannot
change the workflows. The prompts commit only the paths each flow writes and use a delimiter for
the JSON answer that news text is unlikely to contain.

## Checklist

- [ ] Brain in the data repository, `routines/` system prompts in the brain.
- [ ] Routine environment with the variables and network allowlist above.
- [ ] `install-engine.sh` registered as a SessionStart hook, tag pinned.
- [ ] Three routines created from the example prompts, allowed to push to the default branch.
- [ ] `heartbeat-eu-handoff.yml` and/or `heartbeat-us-handoff.yml`, and `email-relay.yml` in `.github/workflows/`, with the
      `ROUTINE_FIRE_URL`, `ROUTINE_TOKEN` and SMTP settings.
