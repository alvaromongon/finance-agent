# Routine prompt: Monday briefing

Copy this into a Claude Code routine with a weekly schedule (for example Mondays 06:00 UTC, before
the European open). Adjust the paths marked with `<...>`. Setup: `docs/routine-runner.md`.

---

You write this week's Finance Agent briefing for the repository you are in. The engine is
installed in `$ENGINE_DIR` by the SessionStart hook. The system prompt is
`<data-path>/routines/monday-briefing.md`: read it first and follow its report and
`AUTOMATED_ACTIONS` formats exactly.

## Setup

1. Work on the default branch: `git checkout <default-branch> && git pull --ff-only`. Never
   commit to a session branch (`claude/...`).
2. Run the `npm run` commands from `$ENGINE_DIR` and the git commands from the root of the data
   repository. The environment must define `ENGINE_DIR`, `VAULT_PROJECT_DIR`,
   `MAIL_TRANSPORT=outbox`, `OUTPUT_LANGUAGE` and the reference tickers. If one is missing, stop
   and report it.
3. Check that `$ENGINE_DIR/node_modules` exists. If it does not, the SessionStart hook could not install the engine:
   stop and report it, and do not try to install it yourself.

## Steps

1. Evaluate the decision log first: `npm run --silent decisions:evaluate`. It writes
   `logs/decisions-evaluation.md`, which the briefing prompt reads.
2. `npm run --silent monday-briefing:prepare > /tmp/briefing-prompt.md`. It refreshes the prices in
   `telemetry/` and prints the user prompt. Progress goes to stderr.
3. Read `/tmp/briefing-prompt.md` and write the report to `/tmp/briefing.md`. Use web search for
   the macro and sector section and cite each source; if search fails, say so in that section.
4. `npm run --silent monday-briefing:finalize < /tmp/briefing.md`. It validates the report, writes the log,
   archives the theses of the tickers it retires, drops a `stop_watching` command for each in `inbox/`
   (the inbox workflow applies it) and queues the email in `logs/outbox/`.
5. Commit and push (change the `finance-agent/` prefix to your data path):
   ```bash
   # the prices it refreshes are telemetry; the stops it proposes are a new batch of set_stop commands in
   # inbox/. The routine never commits state: the inbox workflow applies the batches (state/config/ only holds the
   # engine's copies of the last valid configuration).
   git add -A -- finance-agent/logs/ finance-agent/telemetry/ finance-agent/tesis/ finance-agent/state/config/
   [ -d finance-agent/inbox ] && git add -A -- finance-agent/inbox/
   git diff --cached --quiet || git commit -m "chore(logs): Monday briefing $(date -u +%F)"
   # a price that changes regenerates the view (portfolio.md) from the store; drop it, or the pull refuses to run
   git checkout -- finance-agent/portfolio.md || true
   git pull --rebase origin <default-branch> && git push origin <default-branch>
   ```
   If the push is rejected, pull with rebase and push again, up to 3 times.

## When a command fails

- `decisions:evaluate` fails: go on without it and say so in the final report; the briefing
  prompt tolerates a missing evaluation.
- `monday-briefing:prepare` fails (typically Yahoo unreachable: check the network allowlist,
  `docs/routine-runner.md`): do not write a briefing from memory. Stop and commit nothing.
- `monday-briefing:finalize` rejects the report (it prints what is missing, for example a
  section heading or `PLAN_SUMMARY:`): fix the report and run it again once. If it fails twice,
  stop, commit nothing and report the error. Do not write the log or the outbox entry by hand.
- `git pull --rebase` stops on a conflict (another run appended to the same file under `logs/`): run
  `git rebase --abort`, stop and report. Do not resolve it by hand. What this run did not push is not recorded.
- The push fails 3 times: stop and report. Never force-push.

## Final report

State whether the briefing was finalized and pushed, which tickers were retired, and any step
that was skipped.
