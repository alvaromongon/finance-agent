/**
 * Tests of the email outbox: mailer with MAIL_TRANSPORT=outbox,
 * hardening of smtp mode without credentials, and processOutbox (relay).
 * Temporary vault, no network or real SMTP — same pattern as
 * screening-flow.test.ts: VAULT_PROJECT_DIR is set BEFORE the first import of
 * config.js, so the app modules are imported dynamically in before().
 * MAIL_TRANSPORT is lazy in config, so it can vary per test.
 */
// These tests assert the owner's Spanish output; English is covered in i18n.test.ts.
process.env.OUTPUT_LANGUAGE = "es";
import { describe, it, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile, readdir, writeFile, access, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { BuyTicket, EngineTicket, Recommendation } from "../types.js";
import { parseTicker as tk } from "../ticker.js";

const BUY_TICKET: BuyTicket = {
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

const BUY_REC: Recommendation = {
  ticker: tk("NVDA"),
  action: "BUY",
  ticket: {
    direction: "BUY",
    currency: "USD",
    target: 140,
  },
  assumptions: ["Supuesto de prueba"],
  thesis_summary: "Tesis de prueba para el outbox.",
  triggers: ["big_move"],
};

const HOLD_REC: Recommendation = { ...BUY_REC, action: "HOLD" };

describe("outbox", () => {
  let vaultDir: string;
  let outboxDir: string;
  let sendAlert: (rec: Recommendation, ticket: EngineTicket | null) => Promise<boolean>;
  let sendSummaryEmail: (subject: string, body: string) => Promise<void>;
  let assertMailConfigured: () => Promise<void>;
  let processOutbox: (
    sender?: (subject: string, body: string) => Promise<void>,
  ) => Promise<{ sent: string[]; failed: string[] }>;
  let writeOutboxMessage: (msg: { subject: string; body: string; source: string }) => Promise<string>;
  let readOutboxMessage: (filename: string) => Promise<unknown>;

  before(async () => {
    vaultDir = await mkdtemp(join(tmpdir(), "finance-agent-outbox-"));
    outboxDir = join(vaultDir, "logs", "outbox");
    process.env.VAULT_PROJECT_DIR = vaultDir;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.ALERT_EMAIL_TO;

    ({ sendAlert, sendSummaryEmail, assertMailConfigured } = await import("../mailer.js"));
    ({ processOutbox } = await import("../outbox.js"));
    ({ writeOutboxMessage, readOutboxMessage } = await import("../vault-io.js"));
  });

  after(async () => {
    await rm(vaultDir, { recursive: true, force: true });
    delete process.env.MAIL_TRANSPORT;
  });

  beforeEach(async () => {
    await rm(join(vaultDir, "logs"), { recursive: true, force: true });
    await mkdir(join(vaultDir, "logs"), { recursive: true });
    process.env.MAIL_TRANSPORT = "outbox";
  });

  async function listOutbox(): Promise<string[]> {
    return readdir(outboxDir).catch(() => [] as string[]);
  }

  /** Silences console.log/warn during fn and returns its result. */
  async function quiet<T>(fn: () => Promise<T>): Promise<T> {
    const log = mock.method(console, "log", () => {});
    const warn = mock.method(console, "warn", () => {});
    try {
      return await fn();
    } finally {
      log.mock.restore();
      warn.mock.restore();
    }
  }

  describe("mailer with MAIL_TRANSPORT=outbox", () => {
    it("sendSummaryEmail persists the message as JSON", async () => {
      await quiet(() => sendSummaryEmail("Asunto de Prueba (2026)", "Cuerpo **Markdown**"));

      const files = await listOutbox();
      assert.equal(files.length, 1);
      assert.match(files[0], /^\d{8}T\d{6}-\d{3}Z-asunto-de-prueba-2026\.json$/);

      const msg = JSON.parse(await readFile(join(outboxDir, files[0]), "utf8"));
      assert.equal(msg.subject, "Asunto de Prueba (2026)");
      assert.equal(msg.body, "Cuerpo **Markdown**");
      assert.equal(msg.source, "summary");
      assert.match(msg.created, /^\d{4}-\d{2}-\d{2}T/);
      // The report files are only for email off.
      assert.deepEqual(await readdir(join(vaultDir, "logs")), ["outbox"]);
    });

    it("sendAlert with BUY queues; with HOLD returns false and writes nothing", async () => {
      assert.equal(await quiet(() => sendAlert(BUY_REC, BUY_TICKET)), true);
      const files = await listOutbox();
      assert.equal(files.length, 1);
      const msg = JSON.parse(await readFile(join(outboxDir, files[0]), "utf8"));
      assert.match(msg.subject, /ALERTA DE OPERACIÓN: BUY/);
      assert.equal(msg.source, "alert");

      assert.equal(await quiet(() => sendAlert(HOLD_REC, null)), false);
      assert.equal((await listOutbox()).length, 1, "HOLD must not queue");
    });
  });

  describe("mailer with MAIL_TRANSPORT=smtp", () => {
    it("without credentials throws and writes nothing to the outbox", async () => {
      process.env.MAIL_TRANSPORT = "smtp";
      process.env.ALERT_EMAIL_TO = "owner@example.com";
      try {
        await assert.rejects(() => sendSummaryEmail("Asunto", "Cuerpo"), /SMTP_USER/);
      } finally {
        delete process.env.ALERT_EMAIL_TO;
      }
      assert.deepEqual(await listOutbox(), []);
    });

    it("with an invalid MAIL_TRANSPORT throws instead of falling back to smtp", async () => {
      process.env.MAIL_TRANSPORT = "smpt"; // typo deliberado
      await assert.rejects(() => sendSummaryEmail("Asunto", "Cuerpo"), /invalid MAIL_TRANSPORT="smpt"/);
    });
  });

  // An email that does not go out is invisible: no path may end without the email or an error.
  describe("delivery is always required", () => {
    it("a send that fails never dumps the body to the log", async (t) => {
      process.env.MAIL_TRANSPORT = "smtp";
      const spies = (["log", "warn", "error"] as const).map((m) => t.mock.method(console, m, () => {}));
      await assert.rejects(() => sendSummaryEmail("Asunto", "Cuerpo secreto"));
      const printed = spies.flatMap((s) => s.mock.calls.map((c) => String(c.arguments[0]))).join("\n");
      assert.doesNotMatch(printed, /Cuerpo secreto/);
    });

    it("an alert that cannot be sent throws", async () => {
      process.env.MAIL_TRANSPORT = "smtp";
      await assert.rejects(() => quiet(() => sendAlert(BUY_REC, BUY_TICKET)), /ALERT_EMAIL_TO/);
    });

    it("with MAIL_TRANSPORT unset nothing is sent or queued: it throws", async () => {
      delete process.env.MAIL_TRANSPORT;
      await assert.rejects(() => sendSummaryEmail("Asunto", "Cuerpo"), /MAIL_TRANSPORT is not set/);
      assert.deepEqual(await listOutbox(), []);
    });

    it("assertMailConfigured passes with outbox and creates its folder: the relay sends later", async () => {
      await assertMailConfigured();
      assert.deepEqual(await listOutbox(), []);
      await access(outboxDir);
    });

    it("assertMailConfigured names the folder when it has no write permission", async (t) => {
      if (process.getuid?.() === 0) {
        t.diagnostic("root ignores the permission bits");
        return;
      }
      await mkdir(outboxDir, { recursive: true });
      await chmod(outboxDir, 0o500);
      try {
        await assert.rejects(() => assertMailConfigured(), /MAIL_TRANSPORT=outbox needs to write in logs\/outbox\//);
      } finally {
        await chmod(outboxDir, 0o700);
      }
    });

    it("HOLD still returns false: there is no email to lose", async () => {
      process.env.MAIL_TRANSPORT = "smtp";
      assert.equal(await quiet(() => sendAlert(HOLD_REC, null)), false);
      assert.deepEqual(await listOutbox(), []);
    });
  });

  describe("processOutbox (relay)", () => {
    it("with MAIL_TRANSPORT=outbox throws (anti-loop guard)", async () => {
      await assert.rejects(() => processOutbox(async () => {}), /requires MAIL_TRANSPORT=smtp/);
    });

    it("sends in order and deletes only the successful ones", async () => {
      await quiet(() => sendSummaryEmail("Primero", "a"));
      await quiet(() => sendSummaryEmail("Segundo", "b"));
      process.env.MAIL_TRANSPORT = "smtp";

      const delivered: string[] = [];
      const sender = async (subject: string) => {
        if (subject === "Primero") throw new Error("SMTP caído");
        delivered.push(subject);
      };

      const result = await quiet(() => processOutbox(sender));
      assert.deepEqual(delivered, ["Segundo"], "the first one failing does not stop the rest");
      assert.equal(result.sent.length, 1);
      assert.equal(result.failed.length, 1);

      const remaining = await listOutbox();
      assert.equal(remaining.length, 1, "the failed one is kept");
      assert.match(remaining[0], /primero/);
    });

    it("keeps a malformed JSON without blocking the rest", async () => {
      await quiet(() => sendSummaryEmail("Válido", "cuerpo"));
      const badName = "20260718T000000-000Z-malformado.json";
      await writeFile(join(outboxDir, badName), JSON.stringify({ subject: "sin body" }), "utf8");
      process.env.MAIL_TRANSPORT = "smtp";

      const result = await quiet(() => processOutbox(async () => {}));
      assert.deepEqual(result.failed, [badName]);
      assert.equal(result.sent.length, 1);
      await access(join(outboxDir, badName));
    });

    it("with MAIL_TRANSPORT=none sends nothing and keeps the queue", async () => {
      await quiet(() => sendSummaryEmail("Queued", "a"));
      process.env.MAIL_TRANSPORT = "none";

      const result = await quiet(() =>
        processOutbox(async () => {
          throw new Error("must not send when email is off");
        }),
      );
      assert.deepEqual(result, { sent: [], failed: [] });
      assert.equal((await listOutbox()).length, 1);
    });

    it("with an empty outbox does nothing", async () => {
      process.env.MAIL_TRANSPORT = "smtp";
      const result = await quiet(() =>
        processOutbox(async () => {
          throw new Error("no debería llamarse");
        }),
      );
      assert.deepEqual(result, { sent: [], failed: [] });
    });
  });

  describe("file name validation", () => {
    it("readOutboxMessage rejects names that escape the directory", async () => {
      await assert.rejects(() => readOutboxMessage("../../evil.json"), /Invalid/);
      await assert.rejects(() => readOutboxMessage("20260718T000000-000Z-..%2f.json"), /Invalid/);
    });

    it("writeOutboxMessage builds a safe slug even with odd subjects", async () => {
      const path = await writeOutboxMessage({ subject: "¡¡¡···!!!", body: "x", source: "test" });
      assert.match(path, /logs\/outbox\/\d{8}T\d{6}-\d{3}Z-email\.json$/);
    });
  });
});
