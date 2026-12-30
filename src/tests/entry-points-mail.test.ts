/**
 * Fail fast (spec #266): every command that can send email checks MAIL_TRANSPORT before doing any work, so a
 * wrong email configuration turns the run red at once, and never after the analyst/API spend.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "..");
const tsx = join(root, "node_modules", ".bin", "tsx");

interface Run {
  status: number;
  stdout: string;
  stderr: string;
}

function run(script: string, args: string[], env: Record<string, string>, vault: string, cwd: string): Promise<Run> {
  const clean = { ...process.env };
  for (const k of [
    "SMTP_USER",
    "SMTP_PASS",
    "ALERT_EMAIL_TO",
    "MAIL_TRANSPORT",
    "SMTP_HOST",
    "SMTP_PORT",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
  ]) {
    delete clean[k];
  }
  return new Promise((resolve) => {
    const child = execFile(
      tsx,
      [join(root, "src", script), ...args],
      {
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
      },
      (_err, stdout, stderr) => {
        resolve({ status: child.exitCode ?? -1, stdout, stderr });
      },
    );
    child.stdin?.end();
  });
}

const entryPoints: [string, string, string[]][] = [
  ["heartbeat", "index.ts", ["--currency", "EUR"]],
  ["monday-briefing", "monday-briefing.ts", []],
  ["monday-briefing:finalize", "monday-briefing.ts", ["finalize"]],
  ["weekly-screening", "weekly-screening.ts", []],
  ["screening:summarize", "weekly-screening.ts", ["summarize"]],
  ["outbox:send", "outbox.ts", ["send"]],
  ["pending:record", "pending.ts", ["record", "2026-07-15-xom"]],
];

// Everything points at the loopback, so a leak cannot reach a real service.
const SMTP = {
  MAIL_TRANSPORT: "smtp",
  SMTP_USER: "local@example.com",
  SMTP_PASS: "sentinel-password",
  ALERT_EMAIL_TO: "owner@example.com",
  SMTP_HOST: "127.0.0.1",
  SMTP_PORT: "1",
};
const without = (key: keyof typeof SMTP): Record<string, string> => ({ ...SMTP, [key]: "" });

const VALUES = /smtp \| outbox \| none/;
const wrongSettings: [string, Record<string, string>, RegExp][] = [
  ["MAIL_TRANSPORT unset", {}, /MAIL_TRANSPORT is not set/],
  ["MAIL_TRANSPORT invalid", { MAIL_TRANSPORT: "smpt" }, /invalid MAIL_TRANSPORT="smpt"/],
  ["smtp without user", without("SMTP_USER"), /MAIL_TRANSPORT=smtp needs SMTP_USER[ ,:]/],
  ["smtp without password", without("SMTP_PASS"), /MAIL_TRANSPORT=smtp needs SMTP_PASS[ ,:]/],
  ["smtp without recipient", without("ALERT_EMAIL_TO"), /MAIL_TRANSPORT=smtp needs ALERT_EMAIL_TO[ ,:]/],
];

// What a developer's local `.env` could hold.
const LOCAL_ENV = `MAIL_TRANSPORT=none
ANTHROPIC_API_KEY=local-key
ANTHROPIC_BASE_URL=http://127.0.0.1:1
`;

describe("entry points — the mail configuration is checked before any work", { concurrency: 4 }, () => {
  let cwd: string;
  const vaults: string[] = [];
  const newVault = async (): Promise<string> => {
    const vault = await mkdtemp(join(tmpdir(), "entry-points-mail-"));
    vaults.push(vault);
    return vault;
  };

  before(async () => {
    cwd = await mkdtemp(join(tmpdir(), "entry-points-cwd-"));
    await writeFile(join(cwd, ".env"), LOCAL_ENV);
  });
  after(async () => {
    for (const dir of [cwd, ...vaults]) await rm(dir, { recursive: true, force: true });
  });

  for (const [name, script, args] of entryPoints) {
    for (const [wrong, env, message] of wrongSettings) {
      it(`${name}: ${wrong} stops before any work`, async () => {
        const vault = await newVault();
        const r = await run(script, args, env, vault, cwd);
        assert.equal(r.status, 1, r.stderr);
        assert.match(r.stderr, message);
        assert.match(r.stderr, VALUES);
        assert.doesNotMatch(r.stdout + r.stderr, /sentinel-password/);
        assert.deepEqual(await readdir(vault), [], "nothing was written");
      });
    }

    for (const [transport, folder] of [
      ["outbox", "logs/outbox"],
      ["none", "logs/emails"],
    ]) {
      it(`${name}: ${transport} with a folder that cannot be written stops before any work`, async () => {
        const vault = await newVault();
        // A file where the folder's parent goes: it fails for every user, root included.
        await writeFile(join(vault, "logs"), "");
        const r = await run(script, args, { MAIL_TRANSPORT: transport }, vault, cwd);
        assert.equal(r.status, 1, r.stderr);
        assert.match(r.stderr, new RegExp(`MAIL_TRANSPORT=${transport} needs to write in ${folder}/`));
        assert.deepEqual(await readdir(vault), ["logs"]);
      });
    }
  }

  it("the setting is read from a .env in the working directory", async () => {
    const vault = await newVault();
    const r = await run("outbox.ts", ["send"], { DOTENV_CONFIG_PATH: join(cwd, ".env") }, vault, cwd);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Email disabled/);
  });

  it("outbox:send with email off (none) passes and sends nothing", async () => {
    const r = await run("outbox.ts", ["send"], { MAIL_TRANSPORT: "none" }, await newVault(), cwd);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Email disabled/);
  });

  it("screening:summarize with email off (none) passes the check", async () => {
    const r = await run("weekly-screening.ts", ["summarize"], { MAIL_TRANSPORT: "none" }, await newVault(), cwd);
    assert.equal(r.status, 0, r.stderr);
  });

  it("pending:list sends nothing, so it does not need MAIL_TRANSPORT", async () => {
    const r = await run("pending.ts", ["list"], {}, await newVault(), cwd);
    assert.doesNotMatch(r.stderr, /MAIL_TRANSPORT/);
  });
});
