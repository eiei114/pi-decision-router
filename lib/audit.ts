import { appendFile, mkdir, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

export interface AuditEvent {
  timestamp: string;
  cwd: string;
  toolName: string;
  questions: unknown;
  answers: unknown;
  child: unknown;
}

/** Bytes read from the end of the audit log before the window grows. */
export const AUDIT_TAIL_WINDOW_BYTES = 128 * 1024;
/** Hard ceiling for the grown window, so a huge log stays a bounded read. */
export const AUDIT_TAIL_WINDOW_MAX_BYTES = 4 * 1024 * 1024;

/** Byte source the tail reader grows its window over. */
export interface AuditTailSource {
  /** Total size of the log in bytes. */
  size: number;
  /** Fills `target` from `position` and returns how many bytes it wrote. */
  read(target: Uint8Array, offset: number, length: number, position: number): Promise<number>;
}

let writeQueue: Promise<void> = Promise.resolve();

export function appendAuditEvent(path: string, event: AuditEvent): Promise<void> {
  const line = `${JSON.stringify(event)}\n`;
  const operation = writeQueue.then(async () => {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, line, "utf8");
  });
  writeQueue = operation.catch(() => undefined);
  return operation;
}

function tailLines(text: string, reachedStart: boolean): string[] {
  const pieces = reachedStart ? text.trim().split(/\r?\n/) : text.split(/\r?\n/);
  // Without the file start in the window the first piece is the end of an
  // older record, never a whole line, so it is dropped.
  if (!reachedStart) pieces.shift();
  return pieces.filter(Boolean);
}

/**
 * Returns the last `count` non-empty lines of `source`, reading a bounded
 * window from the end (AUDIT_TAIL_WINDOW_BYTES) and doubling it only while the
 * window still holds fewer lines than asked for, up to
 * AUDIT_TAIL_WINDOW_MAX_BYTES. A single record larger than the ceiling is a
 * valid JSONL entry with a huge payload, so the bytes the window holds are
 * returned as that one line instead of reporting an empty tail.
 */
export async function readAuditTailFrom(source: AuditTailSource, count = 10): Promise<string[]> {
  // `slice(-0)` is `slice(0)`, so a computed zero would return the whole log.
  if (!Number.isFinite(count) || count <= 0) return [];
  const { size } = source;
  if (!Number.isFinite(size) || size <= 0) return [];

  let length = Math.min(AUDIT_TAIL_WINDOW_BYTES, size);
  for (;;) {
    const position = size - length;
    const buffer = new Uint8Array(length);
    const bytesRead = await source.read(buffer, 0, length, position);
    const text = new TextDecoder("utf8").decode(buffer.subarray(0, Math.max(bytesRead, 0)));
    const lines = tailLines(text, position === 0);
    if (lines.length >= count || position === 0) return lines.slice(-count);
    if (length < AUDIT_TAIL_WINDOW_MAX_BYTES) {
      length = Math.min(length * 2, AUDIT_TAIL_WINDOW_MAX_BYTES, size);
      continue;
    }
    if (lines.length > 0) return lines.slice(-count);
    const fragment = text.replace(/\r?\n$/, "");
    return fragment.length > 0 ? [fragment] : [];
  }
}

/**
 * Returns the last `count` non-empty lines of the JSONL log at `path`, newest
 * last, or `[]` for a missing, unreadable or empty log and for a non-positive
 * or non-finite `count`. Only a bounded window at the end of the file is read
 * (see `readAuditTailFrom`), so a log that is never rotated cannot make
 * `/decision-router-log` allocate and split the whole file. A record larger
 * than the window ceiling is returned alone, truncated to the bytes the final
 * window holds, rather than dropped.
 */
export async function readAuditTail(path: string, count = 10): Promise<string[]> {
  // Guard before opening: a non-positive count must not touch the file at all.
  if (!Number.isFinite(count) || count <= 0) return [];
  let handle: FileHandle | undefined;
  try {
    const opened = await open(path, "r");
    handle = opened;
    const { size } = await opened.stat();
    return await readAuditTailFrom(
      {
        size,
        read: async (target, offset, length, position) =>
          (await opened.read(target, offset, length, position)).bytesRead,
      },
      count,
    );
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
