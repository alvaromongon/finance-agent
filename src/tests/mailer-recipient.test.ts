/**
 * Without ALERT_EMAIL_TO there is no default recipient: `smtp` fails at startup
 * and at delivery, as without SMTP credentials.
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

process.env.MAIL_TRANSPORT = "smtp";
process.env.SMTP_USER = "agent@example.com";
process.env.SMTP_PASS = "test-password";
process.env.ALERT_EMAIL_TO = "";

describe("mailer — no recipient configured", () => {
  let mailer: typeof import("../mailer.js");

  before(async () => {
    mailer = await import("../mailer.js");
  });

  it("does not send: the delivery fails", async () => {
    await assert.rejects(mailer.sendSummaryEmail("subject", "body"), /ALERT_EMAIL_TO/);
  });

  it("fails up front, naming only what is missing", async () => {
    await assert.rejects(mailer.assertMailConfigured(), /MAIL_TRANSPORT=smtp needs ALERT_EMAIL_TO: not set/);
  });

  it("refuses a strict SMTP send without a recipient", async () => {
    await assert.rejects(mailer.sendEmailSmtp("subject", "body"), /ALERT_EMAIL_TO/);
  });
});
