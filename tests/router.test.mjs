import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECISION_REASON_MAX_CODE_POINTS, DecisionRouter, formatDecisionResult } from "../lib/router.ts";

test("router uses injected child answers and writes audit JSONL", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-decision-router-"));
  const auditLogPath = join(directory, "audit.jsonl");
  const router = new DecisionRouter({
    config: {
      enabled: true,
      childEnabled: true,
      timeoutMs: 1000,
      auditLogPath,
      maxContextChars: 1000,
    },
    runChild: async (_config, request) => ({
      answers: [{
        id: request.questions[0].id,
        value: "mvp",
        label: "MVP",
        reason: "Keep the first slice small.",
        confidence: 0.9,
        source: "child-agent",
      }],
      plan: { command: "test-pi", argsPrefix: [], shell: false, source: "test" },
      model: "test-model",
    }),
  });

  const result = await router.decide({
    toolName: "decision_request",
    cwd: directory,
    context: "test context",
    questions: [{
      id: "scope",
      prompt: "Choose scope",
      options: [{ value: "mvp", label: "MVP" }, { value: "full", label: "Full" }],
      allowOther: false,
      multiSelect: false,
    }],
  });

  assert.equal(result.answers[0].value, "mvp");
  const audit = await readFile(auditLogPath, "utf8");
  assert.equal(JSON.parse(audit).toolName, "decision_request");
});

async function readLastAuditEvent(auditLogPath) {
  const audit = await readFile(auditLogPath, "utf8");
  const lines = audit.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

test("router with childEnabled false never invokes runChild and audits the disabled-child fallback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-decision-router-"));
  const auditLogPath = join(directory, "audit.jsonl");
  let runChildCalls = 0;
  const router = new DecisionRouter({
    config: {
      enabled: true,
      childEnabled: false,
      timeoutMs: 1000,
      auditLogPath,
      maxContextChars: 1000,
    },
    runChild: async () => {
      runChildCalls += 1;
      throw new Error("runChild must not be invoked when childEnabled is false");
    },
  });

  const result = await router.decide({
    toolName: "decision_request",
    cwd: directory,
    context: "test context",
    questions: [{
      id: "q",
      prompt: "Proceed?",
      options: [{ value: "yes", label: "Yes (Recommended)" }, { value: "no", label: "No" }],
      allowOther: false,
      multiSelect: false,
    }],
  });

  assert.equal(runChildCalls, 0);
  assert.equal(result.answers[0].source, "fallback");
  assert.equal(result.answers[0].value, "yes");
  assert.deepEqual(result.child, {
    attempted: false,
    status: "fallback",
    command: "disabled",
    error: "child agent disabled",
  });
  const event = await readLastAuditEvent(auditLogPath);
  assert.equal(event.toolName, "decision_request");
  assert.deepEqual(event.child, {
    attempted: false,
    status: "fallback",
    command: "disabled",
    error: "child agent disabled",
  });
});

test("router with enabled false audits a disabled record without an error key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-decision-router-"));
  const auditLogPath = join(directory, "audit.jsonl");
  let runChildCalls = 0;
  const router = new DecisionRouter({
    config: {
      enabled: false,
      childEnabled: true,
      timeoutMs: 1000,
      auditLogPath,
      maxContextChars: 1000,
    },
    runChild: async () => {
      runChildCalls += 1;
      throw new Error("runChild must not be invoked when the router is disabled");
    },
  });

  const result = await router.decide({
    toolName: "decision_request",
    cwd: directory,
    context: "test context",
    questions: [{
      id: "q",
      prompt: "Proceed?",
      options: [{ value: "yes", label: "Yes (Recommended)" }, { value: "no", label: "No" }],
      allowOther: false,
      multiSelect: false,
    }],
  });

  assert.equal(runChildCalls, 0);
  assert.equal(result.answers[0].source, "fallback");
  assert.equal(result.answers[0].value, "yes");
  assert.deepEqual(result.child, { attempted: false, status: "disabled" });
  const event = await readLastAuditEvent(auditLogPath);
  assert.equal(event.toolName, "decision_request");
  assert.deepEqual(event.child, { attempted: false, status: "disabled" });
  assert.equal("error" in event.child, false);
});

const FALLBACK_REASON =
  "Child agent was unavailable or returned an invalid answer; fallback policy selected the recommended/default option or first option.";

test("decision text names each answer's own source in a mixed batch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-decision-router-"));
  const auditLogPath = join(directory, "audit.jsonl");
  const router = new DecisionRouter({
    config: {
      enabled: true,
      childEnabled: true,
      timeoutMs: 1000,
      auditLogPath,
      maxContextChars: 1000,
    },
    runChild: async () => ({
      answers: [{
        id: "q1",
        value: "a",
        label: "A",
        reason: "child picked",
        confidence: 0.9,
        source: "child-agent",
      }],
      plan: { command: "test-pi", argsPrefix: [], shell: false, source: "test" },
    }),
  });

  const result = await router.decide({
    toolName: "decision_request",
    cwd: directory,
    context: "test context",
    questions: [
      {
        id: "q1",
        prompt: "First?",
        options: [{ value: "a", label: "A" }, { value: "b", label: "B" }],
        allowOther: false,
        multiSelect: false,
      },
      {
        id: "q2",
        prompt: "Second?",
        options: [{ value: "b", label: "B" }, { value: "c", label: "C" }],
        allowOther: false,
        multiSelect: false,
      },
    ],
  });

  assert.deepEqual(formatDecisionResult(result).split("\n"), [
    "Automated decision (mixed: 1 child-agent, 1 fallback):",
    "- q1: A (a) [child-agent] — child picked",
    `- q2: B (b) [fallback] — ${FALLBACK_REASON}`,
  ]);

  const event = await readLastAuditEvent(auditLogPath);
  assert.deepEqual(event.answers, result.answers);
  assert.deepEqual(event.answers.map((answer) => answer.source), ["child-agent", "fallback"]);
});

test("decision text keeps uniform batches distinguishable and leaves the payload shape alone", () => {
  const batch = (sources) => ({
    answers: sources.map((source, index) => ({
      id: `q${index + 1}`,
      value: index === 1 ? ["b", "c"] : "a",
      label: `L${index + 1}`,
      reason: `reason ${index + 1}`,
      confidence: 0.5,
      source,
    })),
    child: { attempted: true, status: "selected" },
    auditedAt: "2026-12-07T00:00:00.000Z",
  });

  assert.deepEqual(formatDecisionResult(batch(["child-agent", "child-agent"])).split("\n"), [
    "Automated decision (child-agent):",
    "- q1: L1 (a) [child-agent] — reason 1",
    "- q2: L2 (b, c) [child-agent] — reason 2",
  ]);
  assert.deepEqual(formatDecisionResult(batch(["fallback", "fallback"])).split("\n"), [
    "Automated decision (fallback):",
    "- q1: L1 (a) [fallback] — reason 1",
    "- q2: L2 (b, c) [fallback] — reason 2",
  ]);
  assert.deepEqual(formatDecisionResult(batch(["child-agent", "fallback"])).split("\n"), [
    "Automated decision (mixed: 1 child-agent, 1 fallback):",
    "- q1: L1 (a) [child-agent] — reason 1",
    "- q2: L2 (b, c) [fallback] — reason 2",
  ]);

  const result = batch(["child-agent", "fallback"]);
  const before = JSON.stringify(result);
  formatDecisionResult(result);
  assert.equal(JSON.stringify(result), before, "formatting must not mutate the details payload");
});

const noticeAnswer = (overrides = {}) => ({
  id: "q1",
  value: "a",
  label: "L",
  reason: "short reason",
  confidence: 0.5,
  source: "child-agent",
  ...overrides,
});

function noticeLines(answers) {
  return formatDecisionResult({
    answers,
    child: { attempted: true, status: "selected" },
    auditedAt: "2026-12-13T00:00:00.000Z",
  }).split("\n");
}

test("decision text keeps one line per answer when the child text holds newlines or control characters", () => {
  const answers = [
    noticeAnswer({
      label: "Line one\nLine two",
      value: "a\u0000b",
      reason: "First line\nSecond line\ttabbed \u001b escaped",
    }),
    noticeAnswer({
      id: "q2",
      label: "L2\u000b",
      value: ["b", "c\u0007"],
      reason: "plain",
      source: "fallback",
    }),
  ];

  const lines = noticeLines(answers);
  assert.equal(lines.length, answers.length + 1, "every answer stays on exactly one line");
  assert.deepEqual(lines, [
    "Automated decision (mixed: 1 child-agent, 1 fallback):",
    "- q1: Line one Line two (a b) [child-agent] — First line Second line tabbed escaped",
    "- q2: L2 (b, c) [fallback] — plain",
  ]);
});

test("decision text cuts an over-limit reason at a code point boundary", () => {
  const limit = DECISION_REASON_MAX_CODE_POINTS;
  const renderedReason = (reason) => {
    const prefix = "- q1: L (a) [child-agent] — ";
    const lines = noticeLines([noticeAnswer({ reason })]);
    assert.equal(lines.length, 2);
    assert.ok(lines[1].startsWith(prefix));
    return lines[1].slice(prefix.length);
  };

  assert.equal(renderedReason("y".repeat(limit)), "y".repeat(limit), "a reason at the limit keeps every code point");
  assert.equal(renderedReason("x".repeat(limit + 40)), `${"x".repeat(limit)}…`);

  // The cut lands inside the emoji run, where a UTF-16 slice would split a pair.
  const boundary = renderedReason(`${"a".repeat(limit - 1)}😀😀😀`);
  assert.equal(boundary, `${"a".repeat(limit - 1)}😀…`);
  assert.equal(Array.from(boundary).length, limit + 1);
  assert.doesNotMatch(boundary, /[\uD800-\uDFFF]/u, "the cut must never leave a lone surrogate");

  const emojiOnly = renderedReason("😀".repeat(limit + 5));
  assert.equal(emojiOnly, `${"😀".repeat(limit)}…`);
  assert.equal(Array.from(emojiOnly).length, limit + 1);
  assert.doesNotMatch(emojiOnly, /[\uD800-\uDFFF]/u, "the cut must never leave a lone surrogate");
});

test("router bounds the notice text and still audits the unstripped answers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-decision-router-"));
  const auditLogPath = join(directory, "audit.jsonl");
  const rawReason = `Chatty justification\n${"over the limit ".repeat(20)}`;
  const router = new DecisionRouter({
    config: {
      enabled: true,
      childEnabled: true,
      timeoutMs: 1000,
      auditLogPath,
      maxContextChars: 1000,
    },
    runChild: async () => ({
      answers: [{
        id: "q1",
        value: "a",
        label: "Label\nwith a newline",
        reason: rawReason,
        confidence: 0.9,
        source: "child-agent",
      }],
      plan: { command: "test-pi", argsPrefix: [], shell: false, source: "test" },
    }),
  });

  const result = await router.decide({
    toolName: "decision_request",
    cwd: directory,
    context: "test context",
    questions: [{
      id: "q1",
      prompt: "Choose",
      options: [{ value: "a", label: "A" }, { value: "b", label: "B" }],
      allowOther: false,
      multiSelect: false,
    }],
  });

  const prefix = "- q1: Label with a newline (a) [child-agent] — ";
  const lines = formatDecisionResult(result).split("\n");
  assert.deepEqual(lines[0], "Automated decision (child-agent):");
  assert.equal(lines.length, 2);
  assert.ok(lines[1].startsWith(prefix));
  const renderedReason = lines[1].slice(prefix.length);
  assert.ok(renderedReason.startsWith("Chatty justification over the limit"));
  assert.equal(Array.from(renderedReason).length, DECISION_REASON_MAX_CODE_POINTS + 1);
  assert.ok(renderedReason.endsWith("…"));

  // Only the formatter bounds the text: the payload and the JSONL record keep the child's own words.
  assert.equal(result.answers[0].reason, rawReason);
  assert.equal(result.answers[0].label, "Label\nwith a newline");
  const event = await readLastAuditEvent(auditLogPath);
  assert.deepEqual(event.answers, result.answers);
  assert.equal(event.answers[0].reason, rawReason);
});
