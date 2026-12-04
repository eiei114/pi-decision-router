import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAuditTail } from "../lib/audit.ts";

const FIFO_SKIP = process.platform === "win32" ? "reading a FIFO needs a POSIX host" : false;

async function makeTempDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "pi-decision-router-audit-tail-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function makeAuditLog(t, text) {
  const logPath = join(await makeTempDirectory(t), "audit.jsonl");
  await writeFile(logPath, text, "utf8");
  return logPath;
}

test("readAuditTail keeps only the newest lines for a positive count", async (t) => {
  const logPath = await makeAuditLog(t, "oldest\nmiddle\nnewest\n\n\n");

  assert.deepEqual(await readAuditTail(logPath, 10), ["oldest", "middle", "newest"]);
  assert.deepEqual(await readAuditTail(logPath, 2), ["middle", "newest"]);
});

test("readAuditTail returns no lines for a non-positive or non-finite count", async (t) => {
  const logPath = await makeAuditLog(t, "oldest\nmiddle\nnewest\n");

  for (const count of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(await readAuditTail(logPath, count), [], `count ${count} must return no lines`);
  }
});

test("readAuditTail does not read the file for a non-positive count", { skip: FIFO_SKIP }, async (t) => {
  const logPath = join(await makeTempDirectory(t), "audit.jsonl");
  execFileSync("mkfifo", [logPath]);
  // The open writer keeps a read of the FIFO blocked until the timer releases
  // it, so a settled call proves readAuditTail never opened the file.
  const writer = await open(logPath, "w+");
  await writer.writeFile("oldest\nnewest\n", "utf8");
  t.after(async () => { if (!writer.closed) await writer.close(); });

  let released = false;
  const release = setTimeout(() => {
    released = true;
    void writer.close();
  }, 1000);
  const lines = await readAuditTail(logPath, 0);
  clearTimeout(release);

  assert.equal(released, false, "readAuditTail must not read the file for a non-positive count");
  assert.deepEqual(lines, []);
});
