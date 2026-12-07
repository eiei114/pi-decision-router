import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecisionRouter, formatDecisionResult } from "../lib/router.ts";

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
