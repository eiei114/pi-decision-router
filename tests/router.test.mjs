import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecisionRouter } from "../lib/router.ts";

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
