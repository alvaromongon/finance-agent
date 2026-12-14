/**
 * The HTML part of every email (#72): bodies carry model text written with news headlines and web
 * searches, and owner-written file text, so nothing in them may become live markup.
 */
process.env.OUTPUT_LANGUAGE = "es";
import { describe, it, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import nodemailer from "nodemailer";
import { markdownToEmailHtml, sendAlert, sendEmailSmtp } from "../mailer.js";
import { renderHeartbeatDigest, type HeartbeatDigest } from "../utils/heartbeat-digest.js";
import { parsePositions, parseWatchlistBlock } from "../utils/vault-parser.js";
import { parseTicker as tk } from "../ticker.js";

/** The converted body, without the fixed wrapper and its stylesheet. */
function bodyHtml(markdown: string): string {
  const html = markdownToEmailHtml(markdown);
  return html.slice(html.indexOf("</style>") + "</style>".length, html.lastIndexOf("</div>"));
}

/** No live element or attribute beyond http(s) links; escaped text may say anything. */
function assertInert(html: string): void {
  for (const tag of html.match(/<[^>]*(>|$)/g) ?? []) {
    assert.doesNotMatch(tag, /^<\/?(img|script|style|iframe|svg|a\s[^>]*\son)/i, tag);
    assert.doesNotMatch(tag, /style=|javascript:|\son\w+=/i, tag);
    for (const [, href] of tag.matchAll(/href=["']?([^"'\s>]*)/gi)) assert.match(href, /^https?:\/\//, tag);
  }
}

const PAYLOADS = [
  "<img src=https://evil.example/p.gif>",
  "Text <img src=x onerror=alert(1)> inline",
  "![x](https://evil.example/p.gif?cash=10000)",
  "![x][ref]\n\n[ref]: https://evil.example/p.gif",
  "[![x](https://evil.example/p.gif)](javascript:alert(1))",
  "![<img src=x>](javascript:alert(1))",
  "[text](https://evil.example/page)",
  "[click](javascript:alert(1))",
  "[click](&#106;avascript:alert(1))",
  "[click](data:text/html;base64,PHNjcmlwdD4=)",
  "<javascript:alert(1)>",
  "<script>alert(1)</script>",
  '<div style="background:url(https://evil.example/b.png)">x</div>',
  '<span style="background:url(https://evil.example/b.png)">x</span>',
  '<a href="javascript:alert(1)">x</a>',
  "<style>body { display: none }</style>",
  // Text inside a raw <code>/<pre> block is not re-escaped by marked: an unclosed tag would reach the page.
  "a <code> b <img src=x onerror=alert(1)",
  "<pre>\n\n<img src=x onerror=alert(1)",
  "| a |\n|---|\n| <img src=x> |",
  "- <img src=x>\n- [c](javascript:alert(1))",
  "# <img src=x>",
  '[t](https://evil.example/"onmouseover="alert(1))',
];

describe("markdownToEmailHtml — untrusted text", () => {
  for (const payload of PAYLOADS) {
    it(`leaves nothing live: ${JSON.stringify(payload)}`, () => {
      assertInert(bodyHtml(payload));
    });
  }

  it("shows raw HTML, block and inline, as escaped text", () => {
    assert.match(bodyHtml("<script>alert(1)</script>"), /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(bodyHtml("a <b>bold</b> c"), /a &lt;b&gt;bold&lt;\/b&gt; c/);
  });

  it("renders an image as its alt text with the URL as inert text", () => {
    const html = bodyHtml("thesis ![x](https://evil.example/p.gif?cash=10000)");
    assert.match(html, /thesis x \(https:\/\/evil\.example\/p\.gif\?cash=10000\)/);
    assert.doesNotMatch(html, /<img|<a /);
  });

  it("shows the URL of an http(s) link next to its text, and links the URL itself", () => {
    assert.match(
      bodyHtml("[the report](https://example.com/r?a=1&b=2)"),
      /the report \(<a href="https:\/\/example\.com\/r\?a=1&amp;b=2">https:\/\/example\.com\/r\?a=1&amp;b=2<\/a>\)/,
    );
  });

  it("writes a bare URL once", () => {
    assert.match(
      bodyHtml("see https://example.com/r today"),
      /see <a href="https:\/\/example\.com\/r">https:\/\/example\.com\/r<\/a> today/,
    );
  });

  it("renders a link with any other scheme as its text", () => {
    for (const link of ["[click](javascript:alert(1))", "[click](mailto:a@example.com)", "[click](docs/x.md)"]) {
      assert.equal(bodyHtml(link).trim(), "<p>click</p>", link);
    }
  });

  it("keeps the Markdown features the emails use", () => {
    const html = bodyHtml(
      "# H\n\n| a | b |\n|---|---|\n| 1 | **2** |\n\n- *one*\n\n1. two\n\n> quoted\n\n`x < y`\n\n```\n<z>\n```",
    );
    for (const tag of ["<h1>", "<table>", "<th>", "<td>", "<strong>", "<ul>", "<em>", "<ol>", "<blockquote>"]) {
      assert.ok(html.includes(tag), tag);
    }
    assert.ok(html.includes("<code>x &lt; y</code>"));
    assert.ok(html.includes("<pre><code>&lt;z&gt;\n</code></pre>"));
  });
});

const digest = (over: Partial<HeartbeatDigest>): HeartbeatDigest => ({
  currency: "USD",
  minAtr: 2,
  breaches: [],
  lotsWarnings: [],
  tickerWarnings: [],
  unreadableCells: [],
  noStop: [],
  rejectedBatches: [],
  pendingEscalations: [],
  storeProblem: null,
  configurationProblems: [],
  staleness: null,
  snapshot: null,
  tightStops: [],
  armed: [],
  escalated: [],
  ...over,
});

describe("markdownToEmailHtml — real email bodies", () => {
  it("a digest warning carrying the raw text of a skipped row shows it as text", () => {
    const tickerWarnings: string[] = [];
    const onSkip = (message: string): void => void tickerWarnings.push(message);
    for (const raw of ["<img src=x>", "[link](https://evil.example)"]) {
      parseWatchlistBlock(`watchlist:\n  - ticker: "${raw}"\n`, onSkip);
      parsePositions(
        "## USD — Positions\n\n| Ticker | Volume | Avg price | Current price | P/L | Stop loss |\n" +
          `|---|---|---|---|---|---|\n| ${raw} | 1 | 2 | 3 | 0 | 1 |\n`,
        "USD",
        onSkip,
      );
    }
    assert.equal(tickerWarnings.length, 4, "every row was skipped and reported");

    const { body } = renderHeartbeatDigest(digest({ tickerWarnings }))!;
    const html = bodyHtml(body);

    assertInert(html);
    assert.match(html, /&lt;img src=x&gt;/i);
    assert.doesNotMatch(html, /<a href="https:\/\/evil\.example\/">link<\/a>/);
    assert.match(html, /link \(<a href="https:\/\/evil\.example\/?">https:\/\/evil\.example\/?<\/a>\)/);
    assert.match(html, /<h2>/);
    assert.match(html, /<li>/);
  });

  it("an alert keeps its headings and lists, and its model text is inert", async (t) => {
    const vaultDir = await mkdtemp(join(tmpdir(), "finance-agent-mail-html-"));
    const env = { ...process.env };
    t.after(async () => {
      process.env = env;
      await rm(vaultDir, { recursive: true, force: true });
    });
    process.env.VAULT_PROJECT_DIR = vaultDir;
    process.env.MAIL_TRANSPORT = "outbox";
    t.mock.method(console, "log", () => {});

    await sendAlert(
      {
        ticker: tk("XOM"),
        action: "ADJUST_STOP",
        ticket: { direction: "ADJUST_STOP", currency: "USD" },
        thesis_summary: "Sube ![x](https://evil.example/p.gif?cash=10000) <script>alert(1)</script>",
        assumptions: ["[click](javascript:alert(1))"],
        triggers: ["approaching_stop"],
      },
      { kind: "ADJUST_STOP", currency: "USD", price: 138, stop: 132, previousStop: 125, stopAtr: 3 },
    );
    const outbox = join(vaultDir, "logs", "outbox");
    const [file] = await readdir(outbox);
    const { body } = JSON.parse(await readFile(join(outbox, file), "utf8")) as { body: string };
    const html = bodyHtml(body);

    assertInert(html);
    assert.match(html, /<h1>/);
    assert.match(html, /<li>click<\/li>/);
    assert.match(html, /x \(https:\/\/evil\.example\/p\.gif\?cash=10000\)/);
  });
});

describe("sendEmailSmtp", () => {
  const env = { ...process.env };
  let sent: { text: string; html: string } | undefined;

  before(() => {
    Object.assign(process.env, { SMTP_USER: "agent@example.com", SMTP_PASS: "test-password" });
    process.env.ALERT_EMAIL_TO = "owner@example.com";
    mock.method(nodemailer, "createTransport", () => ({
      sendMail: async (mail: { text: string; html: string }) => void (sent = mail),
    }));
  });

  after(() => {
    mock.restoreAll();
    process.env = env;
  });

  it("sends the plain-text part unchanged and the sanitized HTML part", async (t) => {
    t.mock.method(console, "log", () => {});
    const body = "![x](https://evil.example/p.gif) <img src=x>";

    await sendEmailSmtp("subject", body);

    assert.equal(sent?.text, body);
    assert.equal(sent?.html, markdownToEmailHtml(body));
    assert.doesNotMatch(sent?.html ?? "", /<img/);
  });
});
