import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAuditTail, readAuditTailFrom, AUDIT_TAIL_WINDOW_BYTES, AUDIT_TAIL_WINDOW_MAX_BYTES } from "../lib/audit.ts";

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

function auditLine(index, padding = "") {
  return JSON.stringify({
    timestamp: new Date(index * 1000).toISOString(),
    cwd: "/temporary/test",
    toolName: "decision_request",
    questions: [{
      id: `q${index}`,
      prompt: `Question ${index}?${padding}`,
      options: ["yes", "no"],
      allowOther: false,
      multiSelect: false,
    }],
    answers: [{ id: `q${index}`, value: "yes", label: "yes", reason: `r${index}`, confidence: 0.9, source: "fallback" }],
    child: { attempted: false, status: "disabled" },
  });
}

/** The whole-file read this change replaced, kept as the parity oracle. */
function legacyTail(text, count) {
  return text.trim().split(/\r?\n/).filter(Boolean).slice(-count);
}

function makeAuditLines(count, padding) {
  return Array.from({ length: count }, (_, index) => auditLine(index, padding));
}

function makeCountingSource(buffer) {
  const source = {
    bytesRead: 0,
    reads: 0,
    size: buffer.length,
    read: async (target, offset, length, position) => {
      source.reads += 1;
      const end = Math.min(position + length, buffer.length);
      const copied = Math.max(end - position, 0);
      buffer.copy(target, offset, position, end);
      source.bytesRead += copied;
      return copied;
    },
  };
  return source;
}

test("readAuditTail matches the whole-file read for a log that fits one window", async (t) => {
  const text = `${makeAuditLines(25).join("\n")}\n`;
  assert.ok(Buffer.byteLength(text) < AUDIT_TAIL_WINDOW_BYTES, "the log must fit the first window");
  const logPath = await makeAuditLog(t, text);

  for (const count of [1, 2, 10, 25]) {
    assert.deepEqual(await readAuditTail(logPath, count), legacyTail(text, count), `count ${count}`);
  }
});

test("readAuditTail returns every line when count exceeds a multi-window log", async (t) => {
  const lines = makeAuditLines(200, "x".repeat(512));
  const text = `${lines.join("\n")}\n`;
  assert.ok(Buffer.byteLength(text) > AUDIT_TAIL_WINDOW_BYTES, "the log must outgrow the first window");
  const logPath = await makeAuditLog(t, text);

  assert.deepEqual(await readAuditTail(logPath, 1), [lines.at(-1)]);
  assert.deepEqual(await readAuditTail(logPath, 10), lines.slice(-10));
  assert.deepEqual(await readAuditTail(logPath, 50), lines.slice(-50));
  assert.deepEqual(await readAuditTail(logPath, 200), lines);
  assert.deepEqual(await readAuditTail(logPath, 500), lines);
  assert.deepEqual(await readAuditTail(logPath, 500), legacyTail(text, 500));
});

test("readAuditTail still returns a record larger than the window", async (t) => {
  const huge = auditLine(1, "y".repeat(AUDIT_TAIL_WINDOW_BYTES + 1024));
  assert.ok(Buffer.byteLength(huge) > AUDIT_TAIL_WINDOW_BYTES, "the record must outgrow the window");
  const older = auditLine(0);
  const logPath = await makeAuditLog(t, `${older}\n${huge}\n`);

  assert.deepEqual(await readAuditTail(logPath, 1), [huge]);
  assert.deepEqual(await readAuditTail(logPath, 10), [older, huge]);
});

test("readAuditTail reads only a bounded window of a 5 MiB log", async (t) => {
  const chunks = [];
  let total = 0;
  for (let index = 0; total < 5 * 1024 * 1024; index += 1) {
    const chunk = `${auditLine(index, "z".repeat(256))}\n`;
    chunks.push(Buffer.from(chunk, "utf8"));
    total += Buffer.byteLength(chunk);
  }
  const buffer = Buffer.concat(chunks);
  assert.ok(buffer.length >= 5 * 1024 * 1024, "the synthetic log must reach 5 MiB");
  const expected = legacyTail(buffer.toString("utf8"), 10);
  assert.equal(expected.length, 10);

  const logPath = join(await makeTempDirectory(t), "audit.jsonl");
  await writeFile(logPath, buffer);
  assert.deepEqual(await readAuditTail(logPath, 10), expected);

  // The injected reader counts the bytes the tail actually pulls, which stays
  // inside one window no matter how large the log grows.
  const source = makeCountingSource(buffer);
  assert.deepEqual(await readAuditTailFrom(source, 10), expected);
  assert.equal(source.reads, 1, "one window must hold ten records");
  assert.ok(
    source.bytesRead <= AUDIT_TAIL_WINDOW_BYTES,
    `read ${source.bytesRead} of ${buffer.length} bytes`,
  );
});

test("readAuditTailFrom returns an over-ceiling record alone instead of an empty tail", async () => {
  const size = AUDIT_TAIL_WINDOW_MAX_BYTES * 4;
  const source = {
    bytesRead: 0,
    size,
    read: async (target, offset, length) => {
      target.fill(0x78, offset, offset + length);
      source.bytesRead += length;
      return length;
    },
  };

  const lines = await readAuditTailFrom(source, 10);

  assert.equal(lines.length, 1);
  assert.equal(lines[0].length, AUDIT_TAIL_WINDOW_MAX_BYTES);
  assert.ok(source.bytesRead < size, "the window must stop growing at the ceiling");
});

test("readAuditTailFrom keeps the count guard and an empty source returns no lines", async () => {
  let reads = 0;
  const source = {
    size: 4096,
    read: async () => {
      reads += 1;
      return 0;
    },
  };

  for (const count of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(await readAuditTailFrom(source, count), [], `count ${count} must return no lines`);
  }
  assert.equal(reads, 0, "a non-positive count must not read the source");
  assert.deepEqual(await readAuditTailFrom({ size: 0, read: source.read }, 10), []);
});

test("readAuditTail returns no lines for a missing log with a positive count", async (t) => {
  const missingPath = join(await makeTempDirectory(t), "missing.jsonl");

  assert.deepEqual(await readAuditTail(missingPath), []);
  assert.deepEqual(await readAuditTail(missingPath, 50), []);
});

