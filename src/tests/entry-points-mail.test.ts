/**
 * Fail fast: every CLI entry point that can deliver email checks the mail
 * configuration before doing any work, so a missing SMTP setup turns the run
 * red at once (and never after the analyst/API spend). With email off
 * (MAIL_TRANSPORT=none) the same entry points pass the check.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "..");
const tsx = join(root, "node_modules", ".bin", "tsx");

function run(script: string, args: string[], env: Record<string, string>, vault: string, cwd: string) {
  const clean = { ...process.env };
  for (const k of [
    "SMTP_USER",
    "SMTP_PASS",
    "ALERT_EMAIL_TO",
    "MAIL_TRANSPORT",
    "MAIL_REQUIRE_DELIVERY",
    "SMTP_HOST",
    "SMTP_PORT",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
  ]) {
    delete clean[k];
  }
  return spawnSync(tsx, [join(root, "src", script), ...args], {
    cwd,
    // A missing file for dotenv: the developer's `.env` would put back what was just removed.
    env: {
      ...clean,
      DOTENV_CONFIG_PATH: join(vault, ".env-none"),
      VAULT_PROJECT_DIR: vault,
      ANALYST_PROVIDER: "api",
      ...env,
    },
    encoding: "utf8",
    timeout: 60_000,
  });
}

const entryPoints: [string, string, string[]][] = [
  ["outbox:send", "outbox.ts", ["send"]],
  ["weekly-screening", "weekly-screening.ts", []],
  ["screening:summarize", "weekly-screening.ts", ["summarize"]],
  ["monday-briefing", "monday-briefing.ts", []],
];

// What a developer's local `.env` could hold. Everything points at the loopback, so a leak cannot reach a real service.
const LOCAL_ENV = `SMTP_USER=local@example.com
SMTP_PASS=local-password
SMTP_HOST=127.0.0.1
SMTP_PORT=1
ALERT_EMAIL_TO=local@example.com
ANTHROPIC_API_KEY=local-key
ANTHROPIC_BASE_URL=http://127.0.0.1:1
`;

const workingDirectories = [
  ["without a .env", undefined],
  ["with a .env in the working directory", LOCAL_ENV],
] as const;

for (const [where, dotenv] of workingDirectories) {
  describe(`entry points — mail configuration is checked before any work, ${where}`, () => {
    let vault: string;
    let cwd: string;

    before(() => {
      vault = mkdtempSync(join(tmpdir(), "entry-points-mail-"));
      cwd = mkdtempSync(join(tmpdir(), "entry-points-cwd-"));
      if (dotenv) writeFileSync(join(cwd, ".env"), dotenv);
    });
    after(() => {
      rmSync(vault, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    });

    for (const [name, script, args] of entryPoints) {
      it(`${name}: email on without SMTP fails fast`, () => {
        const r = run(script, args, { MAIL_TRANSPORT: "smtp", MAIL_REQUIRE_DELIVERY: "true" }, vault, cwd);
        assert.equal(r.status, 1);
        assert.match(r.stderr, /SMTP_USER\/SMTP_PASS\/ALERT_EMAIL_TO not configured/);
      });
    }

    it("outbox:send with email off (none) passes and sends nothing", () => {
      const r = run("outbox.ts", ["send"], { MAIL_TRANSPORT: "none", MAIL_REQUIRE_DELIVERY: "true" }, vault, cwd);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /Email disabled/);
    });

    it("screening:summarize with email off (none) passes the check", () => {
      const env = { MAIL_TRANSPORT: "none", MAIL_REQUIRE_DELIVERY: "true" };
      const r = run("weekly-screening.ts", ["summarize"], env, vault, cwd);
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stderr, /not configured/);
    });
  });
}
