/**
 * Email on/off (MAIL_TRANSPORT=none), the three cases a caller of the reusable
 * workflows can be in, all with MAIL_REQUIRE_DELIVERY=true as the workflows set it:
 *   - disabled: nothing is sent, each message is written to logs/emails/ and the run passes;
 *   - enabled without SMTP: the run fails;
 *   - enabled with SMTP: the email is sent.
 */
import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodemailer from "nodemailer";
import { parseTicker } from "../ticker.js";
import type { EngineTicket, Recommendation } from "../types.js";

const ENV_KEYS = [
  "MAIL_REQUIRE_DELIVERY",
  "MAIL_TRANSPORT",
  "SMTP_USER",
  "SMTP_PASS",
  "ALERT_EMAIL_TO",
  "VAULT_PROJECT_DIR",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

process.env.MAIL_REQUIRE_DELIVERY = "true";

describe("mailer — email switched on or off", () => {
  let mailer: typeof import("../mailer.js");
  let vault: string;

  /** The report files of the emails not sent, in name order. */
  const reports = async (): Promise<string[]> =>
    (await readdir(join(vault, "logs", "emails")).catch(() => [] as string[])).sort();
  const readReport = (name: string): Promise<string> => readFile(join(vault, "logs", "emails", name), "utf8");

  before(async () => {
    vault = await mkdtemp(join(tmpdir(), "mailer-disabled-"));
    process.env.VAULT_PROJECT_DIR = vault;
    mailer = await import("../mailer.js");
  });

  after(async () => {
    await rm(vault, { recursive: true, force: true });
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  beforeEach(async () => {
    await rm(join(vault, "logs"), { recursive: true, force: true });
    process.env.MAIL_TRANSPORT = "smtp";
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.ALERT_EMAIL_TO;
  });

  it("disabled: passes the startup check, sends nothing and reports the email as handled", async (t) => {
    process.env.MAIL_TRANSPORT = "none";
    const createTransport = t.mock.method(nodemailer, "createTransport", () => {
      throw new Error("must not open a transport");
    });
    t.mock.method(console, "log", () => {});

    assert.doesNotThrow(() => {
      mailer.assertMailConfigured();
    });
    assert.equal(await mailer.sendSummaryEmail("subject", "body"), true);
    assert.equal(createTransport.mock.callCount(), 0);
  });

  it("disabled: writes each message as a Markdown file with subject, source and body", async (t) => {
    process.env.MAIL_TRANSPORT = "none";
    t.mock.method(console, "log", () => {});
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-07-18T12:34:56.789Z") });

    assert.equal(await mailer.sendSummaryEmail("Heartbeat EUR: 2 alerts", "Body **Markdown**\n\n- one"), true);

    assert.deepEqual(await reports(), ["20260718T123456-789Z-heartbeat-eur-2-alerts.md"]);
    assert.equal(
      await readReport("20260718T123456-789Z-heartbeat-eur-2-alerts.md"),
      "# Heartbeat EUR: 2 alerts\n\n- Source: summary\n- Created: 2026-07-18T12:34:56.789Z\n\nBody **Markdown**\n\n- one\n",
    );
  });

  it("disabled: a trade alert is written too, with its own source", async (t) => {
    process.env.MAIL_TRANSPORT = "none";
    t.mock.method(console, "log", () => {});
    const rec: Recommendation = {
      ticker: parseTicker("NVDA"),
      action: "BUY",
      ticket: { direction: "BUY", currency: "USD", target: 140 },
      thesis_summary: "Test thesis.",
      triggers: ["big_move"],
    };
    const ticket: EngineTicket = {
      kind: "BUY",
      currency: "USD",
      entry: 124.5,
      stop: 118,
      stopAtr: 3,
      units: 0.3614,
      amount: 45,
      costs: 0,
      taxPct: 0,
      risk: 2.35,
      riskBudget: 2.4,
      cappedBy: "risk",
      target: 140,
      rrGross: 2.38,
      rrNet: 2.38,
    };

    assert.equal(await mailer.sendAlert(rec, ticket), true);

    const [name, ...rest] = await reports();
    assert.deepEqual(rest, []);
    const report = await readReport(name);
    assert.match(report, /^# .*BUY.*NVDA/);
    assert.match(report, /\n- Source: alert\n/);
    assert.match(report, /Test thesis\./);
  });

  it("disabled: the file names sort by date", async (t) => {
    process.env.MAIL_TRANSPORT = "none";
    t.mock.method(console, "log", () => {});
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-07-18T12:00:00.000Z") });
    await mailer.sendSummaryEmail("zulu", "first");
    t.mock.timers.setTime(Date.parse("2026-07-19T12:00:00.000Z"));
    await mailer.sendSummaryEmail("alpha", "second");

    assert.deepEqual(
      (await reports()).map((name) => name.replace(/^.*Z-/, "")),
      ["zulu.md", "alpha.md"],
    );
  });

  it("enabled without SMTP: fails up front and at delivery", async () => {
    assert.throws(() => {
      mailer.assertMailConfigured();
    }, mailer.MailDeliveryError);
    await assert.rejects(mailer.sendSummaryEmail("subject", "body"), mailer.MailDeliveryError);
    assert.deepEqual(await reports(), []);
  });

  it("enabled without SMTP and delivery not required: logs the body and writes no file", async (t) => {
    delete process.env.MAIL_REQUIRE_DELIVERY;
    t.after(() => {
      process.env.MAIL_REQUIRE_DELIVERY = "true";
    });
    t.mock.method(console, "log", () => {});
    t.mock.method(console, "warn", () => {});

    assert.equal(await mailer.sendSummaryEmail("subject", "body"), false);
    assert.deepEqual(await reports(), []);
  });

  it("enabled with SMTP: sends the email", async (t) => {
    process.env.SMTP_USER = "agent@example.com";
    process.env.SMTP_PASS = "test-password";
    process.env.ALERT_EMAIL_TO = "owner@example.com";
    const sendMail = t.mock.fn(() => Promise.resolve({}));
    t.mock.method(nodemailer, "createTransport", () => ({ sendMail }));
    t.mock.method(console, "log", () => {});

    assert.doesNotThrow(() => {
      mailer.assertMailConfigured();
    });
    assert.equal(await mailer.sendSummaryEmail("subject", "body"), true);
    assert.equal(sendMail.mock.callCount(), 1);
    assert.deepEqual(await reports(), []);
  });
});
