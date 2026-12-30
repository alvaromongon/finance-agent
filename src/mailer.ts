// Email alerts. Abstraction over the provider (v1: nodemailer/Gmail SMTP;
// future: Resend). See routines/execution-analysis.md for the format.
//
// Three modes (MAIL_TRANSPORT, required; checked at startup by assertMailConfigured):
//   - "none": email switched off; nothing is sent and each message is written as a
//     Markdown file in logs/emails/ (a failure to write it is thrown).
//   - "smtp": direct send; needs credentials and a recipient.
//   - "outbox": persists the email in logs/outbox/ for the
//     finance-agent-email-relay workflow to send — required in the Routines
//     cloud environments, whose egress proxy only tunnels port 443.
import { readCompanyLabel, type CompanyLabel } from "./utils/company-names.js";
import nodemailer from "nodemailer";
import { Marked } from "marked";
import { config, MAIL_TRANSPORTS } from "./config.js";
import { messages, type Messages } from "./i18n/index.js";
import { assertMailFolderWritable, writeEmailReport, writeOutboxMessage } from "./vault-io.js";
import { describeTicket } from "./utils/sizing.js";
import { describeConviction } from "./utils/conviction.js";
import type { EngineConviction, EngineTicket, Recommendation } from "./types.js";

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

/** The URL, normalized and escaped, if its scheme is http or https; null otherwise (relative ones included). */
function webUrl(href: string): string | null {
  if (!URL.canParse(href)) return null;
  const url = new URL(href);
  return url.protocol === "http:" || url.protocol === "https:" ? escapeHtml(url.href) : null;
}

// Bodies carry model text (written with news headlines and web searches) and the raw text of owner-written
// files, so none of it becomes live markup: raw HTML is shown as text, no image is loaded and the only links
// are http(s) ones, where what is clicked is the URL the reader sees (#72).
const emailMarkdown = new Marked({
  renderer: {
    html({ text, block }) {
      return block ? `<p>${escapeHtml(text.trim())}</p>\n` : escapeHtml(text);
    },
    // Text inside a raw <code> or <pre> arrives marked as already escaped and would be written as it is.
    text(token) {
      return "escaped" in token && token.escaped ? escapeHtml(token.text) : false;
    },
    image({ href, text }) {
      const url = webUrl(href);
      return [escapeHtml(text), url && `(${url})`].filter(Boolean).join(" ");
    },
    link({ href, tokens, autolink }) {
      const text = this.parser.parseInline(tokens);
      const url = webUrl(href);
      if (url === null) return text;
      const anchor = `<a href="${url}">${url}</a>`;
      return autolink ? anchor : `${text} (${anchor})`;
    },
  },
});

// Bodies are written in Markdown (LLM and fixed templates). Gmail does not
// render Markdown in plain-text emails, so besides `text` an `html` part with
// the converted Markdown is sent — same content, readable in the mail client.
export function markdownToEmailHtml(markdown: string): string {
  const content = emailMarkdown.parse(markdown, { async: false });
  return [
    '<div style="font-family: -apple-system, Helvetica, Arial, sans-serif; font-size: 14px; line-height: 1.5; color: #1a1a1a; max-width: 720px;">',
    "<style>",
    "table { border-collapse: collapse; width: 100%; margin: 12px 0; }",
    "th, td { border: 1px solid #d0d0d0; padding: 6px 10px; text-align: left; }",
    "th { background: #f2f2f2; }",
    "code { background: #f2f2f2; padding: 1px 4px; border-radius: 3px; font-size: 13px; }",
    "pre { background: #f2f2f2; padding: 10px; border-radius: 4px; overflow-x: auto; }",
    "blockquote { border-left: 3px solid #d0d0d0; margin: 8px 0; padding: 2px 12px; color: #555; }",
    "h1, h2, h3 { border-bottom: 1px solid #eee; padding-bottom: 4px; }",
    "</style>",
    content,
    "</div>",
  ].join("\n");
}

/**
 * Strict SMTP send: throws if credentials are missing or sending fails.
 * Used by `deliver` (smtp mode) and by outbox:send from the relay.
 */
export async function sendEmailSmtp(subject: string, markdownBody: string): Promise<void> {
  const to = config.mail.to();
  if (!to) throw new Error("ALERT_EMAIL_TO is not configured: the email has no recipient");
  const transporter = nodemailer.createTransport({
    host: config.mail.smtpHost,
    port: config.mail.smtpPort,
    secure: config.mail.smtpPort === 465,
    auth: { user: config.mail.smtpUser(), pass: config.mail.smtpPass() },
  });
  await transporter.sendMail({
    from: config.mail.from(),
    to,
    subject,
    text: markdownBody,
    html: markdownToEmailHtml(markdownBody),
  });
  console.log(`[mailer] Email sent to ${to}: ${subject}`);
}

/** The settings `smtp` needs and does not have, by name: their values never go in a message. */
function missingSmtpSettings(): string[] {
  return ["SMTP_USER", "SMTP_PASS", "ALERT_EMAIL_TO"].filter((name) => !process.env[name]?.trim());
}

/**
 * Checks up front that email can go out, to fail before spending the run
 * (same pattern as `createAnalystProvider` in index.ts): MAIL_TRANSPORT is set
 * and valid, and what it needs is there. Every command that can send calls it
 * before doing any work. It cannot tell whether a relay will send what `outbox`
 * queues.
 */
export async function assertMailConfigured(): Promise<void> {
  const transport = config.mail.transport();
  if (transport !== "smtp") {
    await assertMailFolderWritable(transport);
    return;
  }
  const missing = missingSmtpSettings();
  if (missing.length > 0) {
    throw new Error(
      `MAIL_TRANSPORT=smtp needs ${missing.join(", ")}: not set. ` +
        `Set what is missing or choose another transport (values: ${MAIL_TRANSPORTS.join(" | ")})`,
    );
  }
}

/**
 * Delivers according to MAIL_TRANSPORT: sent (smtp), persisted in logs/outbox/
 * (outbox) or, with email off (none), in logs/emails/. Returning means the
 * email was handled; anything else throws, so a lost email turns the run red
 * and whoever cleans up after it (screening results, heartbeat digest markers)
 * keeps its state.
 */
async function deliver(subject: string, body: string, source: string): Promise<void> {
  switch (config.mail.transport()) {
    case "none": {
      const path = await writeEmailReport({ subject, body, source });
      console.log(`[mailer] Email disabled (MAIL_TRANSPORT=none) — not sent, written to ${path}`);
      return;
    }
    case "outbox": {
      const path = await writeOutboxMessage({ subject, body, source });
      console.log(`[mailer] Email queued in ${path} (the Actions relay will send it)`);
      return;
    }
    case "smtp":
      await sendEmailSmtp(subject, body);
  }
}

/**
 * Trade alert with the engine ticket. HOLD, or a recommendation
 * without a ticket, sends no email and returns false.
 */
export async function sendAlert(
  rec: Recommendation,
  ticket: EngineTicket | null,
  notes: readonly string[] = [],
  conviction?: EngineConviction,
): Promise<boolean> {
  if (rec.action === "HOLD" || !ticket) return false;

  const m = messages();
  const label = await readCompanyLabel();
  const body = renderBody(rec, ticket, notes, conviction, m, label);
  await deliver(m.mail.alertSubject(rec.action, label(rec.ticker)), body, "alert");
  return true;
}

/** Sends a free-text summary email (weekly review, screening, etc.) */
export async function sendSummaryEmail(subject: string, body: string): Promise<void> {
  await deliver(subject, body, "summary");
}

function renderBody(
  rec: Recommendation,
  ticket: EngineTicket,
  notes: readonly string[],
  conviction: EngineConviction | undefined,
  m: Messages,
  label: CompanyLabel,
): string {
  const t = m.mail;
  const isAdjustStop = ticket.kind === "ADJUST_STOP";
  const rows: [string, string][] = [
    [t.tickerField, label(rec.ticker)],
    // ADJUST_STOP is not a buy/sell: no direction or amount.
    ...(isAdjustStop ? [] : [[t.directionField, ticket.kind] as [string, string]]),
    ...describeTicket(ticket, m),
  ];
  const width = Math.max(...rows.map(([field]) => field.length)) + 2;
  const footerWidth = Math.max(t.convictionLabel.length, t.triggersLabel.length) + 1;
  return [
    ...heading(isAdjustStop ? t.adjustStopTitle : t.orderTicketTitle),
    ...rows.map(([field, value]) => `${`${field}:`.padEnd(width)}${value}`),
    "",
    t.engineNote,
    ...(isAdjustStop ? [t.adjustStopNote] : []),
    "",
    ...(notes.length > 0 ? [...heading(t.noticesTitle), ...notes.map((n) => `- ${n}`), ""] : []),
    ...(rec.assumptions && rec.assumptions.length > 0
      ? [...heading(t.assumptionsTitle), ...rec.assumptions.map((a) => `- ${a}`), ""]
      : []),
    ...heading(t.thesisTitle),
    rec.thesis_summary,
    "",
    // The engine's: only a buy coming from a setup carries it.
    ...(conviction ? [`${t.convictionLabel.padEnd(footerWidth)}${describeConviction(conviction, m)}`] : []),
    `${t.triggersLabel.padEnd(footerWidth)}${rec.triggers.join(", ")}`,
    "",
    "---",
    t.disclaimer,
  ].join("\n");
}

/** Plain-text heading underlined with "=" to its length. */
function heading(title: string): string[] {
  return [title, "=".repeat(title.length)];
}
