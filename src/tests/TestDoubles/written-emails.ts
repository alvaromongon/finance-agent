// With MAIL_TRANSPORT=none the engine writes each email in logs/emails/ instead of sending it: what a flow's test
// reads to know what would have gone out.
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

const emailsDir = (vault: string): string => join(vault, "logs", "emails");

/** The emails written in the vault, in order, as one text; "" if there is none. */
export async function writtenEmails(vault: string): Promise<string> {
  const names = await readdir(emailsDir(vault)).catch(() => [] as string[]);
  const texts = await Promise.all(names.sort().map((name) => readFile(join(emailsDir(vault), name), "utf8")));
  return texts.join("\n");
}

/** Forgets the emails written so far. */
export async function clearWrittenEmails(vault: string): Promise<void> {
  await rm(emailsDir(vault), { recursive: true, force: true });
}
