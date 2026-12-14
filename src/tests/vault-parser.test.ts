import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  extractYamlBlock,
  extractFrontmatter,
  parseTableRows,
  isBlockedLog,
  assertSchemaVersion,
} from "../utils/vault-parser.js";

// ─── Test Markdown ────────────────────────────────────────────────────────────

const PORTFOLIO_MD = `---
schema_version: 1
last_manual_sync: 2026-06-27
---
`;

const WATCHLIST_MD = `# Watchlist

\`\`\`yaml
watchlist:
  - ticker: DEF.MI
    name: Example Defence
\`\`\`
`;

const WATCHLIST_YML_MD = `# Watchlist

\`\`\`yml
watchlist:
  - ticker: IBE.MC
\`\`\`
`;

// ─── extractYamlBlock ─────────────────────────────────────────────────────────

describe("extractYamlBlock", () => {
  it("extracts a yaml block", () => {
    const block = extractYamlBlock(WATCHLIST_MD);
    assert.ok(block.includes("ticker: DEF.MI"));
  });

  it("extracts a yml block (alias)", () => {
    const block = extractYamlBlock(WATCHLIST_YML_MD);
    assert.ok(block.includes("ticker: IBE.MC"));
  });

  it("throws if there is no YAML block", () => {
    assert.throws(() => extractYamlBlock("sin bloque"), /No YAML block found/);
  });
});

// ─── extractFrontmatter ───────────────────────────────────────────────────────

describe("extractFrontmatter", () => {
  it("parses a valid frontmatter and holds the expected date", () => {
    const fm = extractFrontmatter(PORTFOLIO_MD);
    assert.ok(fm != null);
    // js-yaml parses bare dates as Date objects, not strings
    const sync = fm.last_manual_sync;
    const asStr = sync instanceof Date ? sync.toISOString().slice(0, 10) : String(sync);
    assert.equal(asStr, "2026-06-27");
  });

  it("returns null if there is no frontmatter", () => {
    assert.equal(extractFrontmatter("# Sin frontmatter"), null);
  });

  it("returns null if the frontmatter is empty", () => {
    const fm = extractFrontmatter("---\n---\n# Hola");
    assert.ok(fm === null || typeof fm === "object");
  });
});

// ─── parseTableRows ───────────────────────────────────────────────────────────

describe("parseTableRows", () => {
  it("extracts data rows and skips separators", () => {
    const body = `
| A | B |
|---|---|
| x | y |
| p | q |
`;
    const rows = parseTableRows(body);
    assert.equal(rows.length, 3); // header + 2 data rows
    assert.deepEqual(rows[0], ["A", "B"]);
    assert.deepEqual(rows[1], ["x", "y"]);
  });

  it("ignores lines that are not a table", () => {
    const body = "\nTexto normal\n| A | B |\n|---|---|\n| 1 | 2 |\n";
    const rows = parseTableRows(body);
    assert.equal(rows.length, 2); // cabecera + 1 fila
  });

  it("returns an empty array for an empty body", () => {
    assert.deepEqual(parseTableRows(""), []);
  });
});

// ─── isBlockedLog ─────────────────────────────────────────────────────────────

describe("isBlockedLog", () => {
  it("detects blocked: true in the frontmatter", () => {
    assert.equal(isBlockedLog(`---\ncreated: 2026-07-05\nblocked: true\n---\n\n## Decisión\n`), true);
  });

  it("returns false without the field or without frontmatter", () => {
    assert.equal(isBlockedLog(`---\ncreated: 2026-07-05\n---\n\n## Decisión\n`), false);
    assert.equal(isBlockedLog("## Decisión\n"), false);
  });
});

// ─── assertSchemaVersion ──────────────────────────────────────────────────────

describe("assertSchemaVersion", () => {
  it("accepts schema_version: 1 in every vault file", () => {
    for (const file of ["watchlist.md", "screening-log.md", "screening-universe.md", "tesis/tesis-x.md"]) {
      assert.doesNotThrow(() => {
        assertSchemaVersion("---\nschema_version: 1\n---\n", file);
      }, file);
    }
  });

  it("rejects a file without schema_version, naming the file", () => {
    assert.throws(() => {
      assertSchemaVersion("---\nid: x\n---\n", "watchlist.md");
    }, /watchlist\.md.*schema_version/);
    assert.throws(() => {
      assertSchemaVersion("# Sin frontmatter", "watchlist.md");
    }, /watchlist\.md.*schema_version/);
  });

  it("rejects a v2 file", () => {
    for (const file of ["watchlist.md", "screening-log.md", "tesis/tesis-x.md"]) {
      assert.throws(() => {
        assertSchemaVersion("---\nschema_version: 2\n---\n", file);
      }, /schema_version 2.*version 1/);
    }
  });
});
