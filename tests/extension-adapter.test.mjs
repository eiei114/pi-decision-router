import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import extension, { contextExcerpt } from "../extensions/index.ts";
import { appendAuditEvent } from "../lib/audit.ts";
import { modeStatePath } from "../lib/mode-state.ts";

test("registers only the conflict-free canonical tool", () => {
  const tools = [];
  const pi = {
    registerTool(tool) {
      tools.push(tool.name);
    },
    registerCommand() {},
    on() {},
    appendEntry() {},
    events: { on() { return () => {}; } },
  };

  extension(pi);
  assert.deepEqual(tools, ["decision_request"]);
});

test("contextExcerpt trims on a code-point boundary within the UTF-16 cap", () => {
  const ctxWith = (texts) => ({
    sessionManager: {
      getBranch: () => texts.map((text) => ({ type: "message", message: { role: "user", content: text } })),
    },
  });
  const startsWithLowSurrogate = (text) => {
    const code = text.charCodeAt(0);
    return code >= 0xdc00 && code <= 0xdfff;
  };

  // The joined line is "user: \u{1F600}abc" (11 UTF-16 units): the emoji occupies
  // units 6-7. Keeping the last 4 units would start at unit 7, the low surrogate.
  const split = contextExcerpt(ctxWith(["\u{1F600}abc"]), 4);
  assert.equal(split, "abc");
  assert.ok(split.length <= 4, "excerpt stays within maxChars UTF-16 units");
  assert.ok(!startsWithLowSurrogate(split), "excerpt never starts with a lone low surrogate");

  // Keeping the last 5 units starts at the high surrogate, so the pair is intact.
  const intact = contextExcerpt(ctxWith(["\u{1F600}abc"]), 5);
  assert.equal(intact, "\u{1F600}abc");
  assert.equal(intact.length, 5);
  assert.equal(intact.charCodeAt(0), 0xd83d);

  // No cap size may start with a lone surrogate, even across several pairs.
  for (let maxChars = 1; maxChars <= 16; maxChars += 1) {
    const cut = contextExcerpt(ctxWith(["\u{1F600}abc\u{1F600}def\u{65E5}\u{672C}"]), maxChars);
    assert.ok(cut.length <= maxChars, `cap ${maxChars}: length ${cut.length} exceeds the cap`);
    assert.ok(!startsWithLowSurrogate(cut), `cap ${maxChars}: starts with a lone low surrogate`);
  }

  // Below the limit the joined lines are returned unchanged.
  assert.equal(contextExcerpt(ctxWith(["\u{3053}\u{3093}\u{306B}\u{3061}\u{306F}"]), 12_000), "user: \u{3053}\u{3093}\u{306B}\u{3061}\u{306F}");

  // The session slice (last 12 entries) and the catch fallback are unchanged.
  const many = contextExcerpt(ctxWith(Array.from({ length: 15 }, (_, index) => `entry-${index}`)), 12_000);
  assert.ok(many.startsWith("user: entry-3\n"), "only the last 12 session entries are excerpted");
  assert.equal(
    contextExcerpt({ sessionManager: { getBranch() { throw new Error("boom"); } } }, 100),
    "",
  );
});

test("decision_request arguments pass the Pi SDK tool-argument validator", () => {
  const tools = [];
  extension({
    registerTool(tool) { tools.push(tool); },
    registerCommand() {},
    on() {},
    appendEntry() {},
    events: { on() { return () => {}; } },
  });
  const tool = tools.find((candidate) => candidate.name === "decision_request");
  assert.ok(tool);

  const validate = (args) => validateToolArguments(tool, {
    type: "toolCall",
    id: "call-1",
    name: "decision_request",
    arguments: args,
  });

  const full = {
    id: "deploy",
    question: "Proceed?",
    context: "release prep",
    options: [{ label: "Yes", value: "yes", description: "continue" }, { label: "No" }],
    questions: [{ id: "q1", question: "Which?", options: [{ label: "a" }], allowOther: true, multiSelect: false }],
    allowOther: false,
    multiSelect: false,
    extra: { kept: true },
  };
  assert.deepEqual(validate(full), full);
  assert.deepEqual(validate({}), {});
  assert.deepEqual(validate({ question: 42 }), { question: "42" });
  assert.throws(() => validate({ allowOther: "maybe" }), /allowOther: expected boolean/);
  assert.throws(() => validate({ options: [{ label: { nested: true } }] }), /options.0.label: expected string/);
});

test("adds router guidance to both user and custom before-agent-start events", async () => {
  const previousEnabled = process.env.PI_DECISION_ROUTER_ENABLED;
  process.env.PI_DECISION_ROUTER_ENABLED = "1";

  try {
    const lifecycle = new Map();
    extension({
      registerTool() {},
      registerCommand() {},
      on(name, handler) { lifecycle.set(name, handler); },
      events: { on() { return () => {}; } },
    });

    const handler = lifecycle.get("before_agent_start");
    const guidance = "[pi-decision-router] Routine questions and confirmations are handled automatically.";
    for (const event of [
      { messageType: "user", prompt: "question", images: [], systemPrompt: "Base prompt" },
      { messageType: "custom", message: "resume", systemPrompt: "Base prompt" },
    ]) {
      const result = await handler(event);
      assert.ok(result.systemPrompt.startsWith("Base prompt\n\n"));
      assert.ok(result.systemPrompt.includes(guidance));
    }
  } finally {
    if (previousEnabled === undefined) delete process.env.PI_DECISION_ROUTER_ENABLED;
    else process.env.PI_DECISION_ROUTER_ENABLED = previousEnabled;
  }
});

test("routes Pi UI dialogs and rpiv questionnaire events", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-decision-router-extension-"));
  const previousChild = process.env.PI_DECISION_ROUTER_CHILD;
  const previousEnabled = process.env.PI_DECISION_ROUTER_ENABLED;
  const previousAudit = process.env.PI_DECISION_ROUTER_AUDIT_LOG;
  process.env.PI_DECISION_ROUTER_CHILD = "0";
  process.env.PI_DECISION_ROUTER_ENABLED = "1";
  process.env.PI_DECISION_ROUTER_AUDIT_LOG = join(directory, "audit.jsonl");

  try {
    const tools = [];
    const commands = new Map();
    const lifecycle = new Map();
    const channels = new Map();
    const status = [];
    const notifications = [];
    const nativeCalls = { select: 0 };
    let activeTools = ["decision_request"];
    const ui = {
      async select() { nativeCalls.select += 1; return "native"; },
      async confirm() { return false; },
      async input() { return "native"; },
      async editor() { return "native"; },
      async custom() { throw new Error("the rpiv custom UI should be bypassed"); },
      notify(message, type) { notifications.push([message, type]); },
      setStatus(key, value) { status.push([key, value]); },
    };
    const pi = {
      registerTool(tool) { tools.push(tool); },
      registerCommand(name, command) { commands.set(name, command); },
      getActiveTools() { return activeTools; },
      setActiveTools(names) { activeTools = names; },
      on(name, handler) { lifecycle.set(name, handler); },
      appendEntry() {},
      events: {
        on(name, handler) {
          channels.set(name, handler);
          return () => {};
        },
      },
    };
    extension(pi);

    const ctx = {
      cwd: directory,
      mode: "tui",
      hasUI: true,
      signal: undefined,
      model: undefined,
      sessionManager: { getBranch: () => [] },
      ui,
    };
    await lifecycle.get("session_start")({}, ctx);

    assert.match(status.at(-1)[1], /Decision Router: \[ON\]/);
    assert.equal(await ui.select("Choose", ["First", "Second (Recommended)"]), "Second (Recommended)");
    assert.equal(await ui.confirm("Continue", "Proceed?"), true);
    assert.equal(await ui.input("Name", "placeholder"), "auto");
    assert.equal(await ui.editor("Notes", "prefill"), "auto");
    assert.equal(status.length, 1);

    channels.get("rpiv:ask-user:prompt")({
      questions: [{
        question: "Which scope?",
        header: "Scope",
        multiSelect: false,
        options: [
          { label: "Full", description: "Everything" },
          { label: "MVP (Recommended)", description: "Smallest useful slice" },
        ],
      }],
    });
    const rpivResult = await ui.custom(() => { throw new Error("not rendered"); });
    assert.equal(rpivResult.cancelled, false);
    assert.equal(rpivResult.answers[0].answer, "MVP (Recommended)");
    assert.ok(tools.find((tool) => tool.name === "decision_request"));

    const toggle = commands.get("decision-router-toggle");
    assert.ok(toggle, "toggle command should be registered");
    await toggle.handler("", ctx);
    assert.match(status.at(-1)[1], /Decision Router: \[OFF\]/);
    assert.deepEqual(activeTools, [], "disabled router should hide its canonical tool");
    await ui.select("Native", ["native"]);
    assert.equal(nativeCalls.select, 1, "disabled router should delegate to native UI");
    assert.match(notifications.at(-1)[0], /Pi Decision Router: OFF/);

    await toggle.handler("", ctx);
    assert.match(status.at(-1)[1], /Decision Router: \[ON\]/);
    assert.deepEqual(activeTools, ["decision_request"], "enabled router should restore its canonical tool");
    await ui.select("Choose again", ["First", "Second (Recommended)"]);
    assert.equal(nativeCalls.select, 1, "enabled router should intercept UI again");
  } finally {
    if (previousChild === undefined) delete process.env.PI_DECISION_ROUTER_CHILD;
    else process.env.PI_DECISION_ROUTER_CHILD = previousChild;
    if (previousEnabled === undefined) delete process.env.PI_DECISION_ROUTER_ENABLED;
    else process.env.PI_DECISION_ROUTER_ENABLED = previousEnabled;
    if (previousAudit === undefined) delete process.env.PI_DECISION_ROUTER_AUDIT_LOG;
    else process.env.PI_DECISION_ROUTER_AUDIT_LOG = previousAudit;
    await rm(directory, { recursive: true, force: true });
  }
});

test("compacts after a high-context turn and resumes interrupted work", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-decision-router-compaction-"));
  const previousChild = process.env.PI_DECISION_ROUTER_CHILD;
  const previousEnabled = process.env.PI_DECISION_ROUTER_ENABLED;
  const previousAudit = process.env.PI_DECISION_ROUTER_AUDIT_LOG;
  process.env.PI_DECISION_ROUTER_CHILD = "0";
  process.env.PI_DECISION_ROUTER_ENABLED = "1";
  process.env.PI_DECISION_ROUTER_AUDIT_LOG = join(directory, "audit.jsonl");

  try {
    const lifecycle = new Map();
    const compactCalls = [];
    const messages = [];
    const notifications = [];
    const statuses = [];
    let usagePercent = 95.2;
    const ui = {
      async select() { return "native"; },
      async confirm() { return false; },
      async input() { return "native"; },
      async editor() { return "native"; },
      async custom() { return undefined; },
      notify(message, type) { notifications.push([message, type]); },
      setStatus(key, value) { statuses.push([key, value]); },
    };
    const pi = {
      registerTool() {},
      registerCommand() {},
      on(name, handler) { lifecycle.set(name, handler); },
      appendEntry() {},
      sendMessage(message, options) { messages.push([message, options]); },
      getActiveTools() { return ["decision_request"]; },
      setActiveTools() {},
      events: { on() { return () => {}; } },
    };
    extension(pi);

    const ctx = {
      cwd: directory,
      mode: "tui",
      hasUI: true,
      signal: undefined,
      model: undefined,
      getContextUsage() {
        return { tokens: usagePercent, contextWindow: 100, percent: usagePercent };
      },
      compact(options) { compactCalls.push(options); },
      sessionManager: { getBranch: () => [] },
      ui,
    };
    await lifecycle.get("session_start")({}, ctx);

    const turnEnd = lifecycle.get("turn_end");
    const beforeCompact = lifecycle.get("session_before_compact");
    const highContextTurn = {
      message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] },
      toolResults: [{ role: "toolResult" }],
    };

    await turnEnd(highContextTurn, ctx);
    await turnEnd(highContextTurn, ctx);
    assert.equal(compactCalls.length, 1, "one compaction should be scheduled per high-context cycle");

    const beforeResult = await beforeCompact({ reason: "manual" }, ctx);
    assert.equal(beforeResult, undefined);
    assert.match(notifications.at(-1)[0], /95\.2%/);
    assert.match(statuses.at(-1)[1], /compacting at 95\.2%/);

    compactCalls[0].onComplete();
    assert.match(notifications.at(-1)[0], /continuing with the final response/i);
    assert.equal(messages.length, 1, "interrupted tool work should resume after compaction");
    assert.equal(messages[0][1].deliverAs, "followUp");
    assert.equal(messages[0][1].triggerTurn, true);
    assert.equal(statuses.at(-1)[1], undefined);

    usagePercent = 40;
    await turnEnd({ message: { role: "assistant", content: [{ type: "text", text: "done" }] }, toolResults: [] }, ctx);
    usagePercent = 100;
    await turnEnd({ message: { role: "assistant", content: [{ type: "text", text: "final" }] }, toolResults: [] }, ctx);
    assert.equal(compactCalls.length, 2, "100% usage should force the next compaction");

    compactCalls[1].onComplete();
    assert.equal(messages.length, 1, "a final assistant turn should not receive a duplicate reply");
  } finally {
    if (previousChild === undefined) delete process.env.PI_DECISION_ROUTER_CHILD;
    else process.env.PI_DECISION_ROUTER_CHILD = previousChild;
    if (previousEnabled === undefined) delete process.env.PI_DECISION_ROUTER_ENABLED;
    else process.env.PI_DECISION_ROUTER_ENABLED = previousEnabled;
    if (previousAudit === undefined) delete process.env.PI_DECISION_ROUTER_AUDIT_LOG;
    else process.env.PI_DECISION_ROUTER_AUDIT_LOG = previousAudit;
    await rm(directory, { recursive: true, force: true });
  }
});

test("status and log commands report the live configuration and audit tail", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-decision-router-commands-"));
  const auditLogPath = join(directory, "audit.jsonl");
  const previousChild = process.env.PI_DECISION_ROUTER_CHILD;
  const previousEnabled = process.env.PI_DECISION_ROUTER_ENABLED;
  const previousAudit = process.env.PI_DECISION_ROUTER_AUDIT_LOG;
  const previousTimeout = process.env.PI_DECISION_ROUTER_TIMEOUT_MS;
  const previousThreshold = process.env.PI_DECISION_ROUTER_COMPACTION_THRESHOLD_PERCENT;
  const previousEmergency = process.env.PI_DECISION_ROUTER_COMPACTION_EMERGENCY_PERCENT;
  process.env.PI_DECISION_ROUTER_CHILD = "0";
  process.env.PI_DECISION_ROUTER_ENABLED = "1";
  process.env.PI_DECISION_ROUTER_AUDIT_LOG = auditLogPath;
  process.env.PI_DECISION_ROUTER_TIMEOUT_MS = "12345";
  process.env.PI_DECISION_ROUTER_COMPACTION_THRESHOLD_PERCENT = "90";
  process.env.PI_DECISION_ROUTER_COMPACTION_EMERGENCY_PERCENT = "99";

  try {
    const commands = new Map();
    const notifications = [];
    const pi = {
      registerTool() {},
      registerCommand(name, command) { commands.set(name, command); },
      on() {},
      appendEntry() {},
      events: { on() { return () => {}; } },
    };
    extension(pi);

    const ctx = {
      cwd: directory,
      mode: "tui",
      hasUI: true,
      signal: undefined,
      model: undefined,
      sessionManager: { getBranch: () => [] },
      ui: { notify(message, type) { notifications.push([message, type]); } },
    };

    const status = commands.get("decision-router-status");
    assert.ok(status, "status command should be registered");
    await status.handler("", ctx);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0][1], "info");
    const statusLines = notifications[0][0].split("\n");
    for (const line of [
      "enabled: true",
      "toggle: /decision-router-toggle (press Enter to switch)",
      "child: false",
      "auto compaction: true",
      `mode state: ${modeStatePath()}`,
      "compaction threshold: 90%",
      "compaction emergency: 99%",
      "timeout: 12345ms",
      `audit: ${auditLogPath}`,
      "registered tool: decision_request",
      "external adapters: question, questionnaire, ask_question, ask_user_question, AskUserQuestion",
    ]) {
      assert.ok(statusLines.includes(line), `status panel should include line: ${line}`);
    }

    const log = commands.get("decision-router-log");
    assert.ok(log, "log command should be registered");
    await log.handler("", ctx);
    assert.deepEqual(notifications.at(-1), ["No decision audit entries.", "info"]);

    const events = [
      {
        timestamp: "2026-01-01T00:00:00.000Z",
        cwd: directory,
        toolName: "decision_request",
        questions: [{ id: "q1", prompt: "First?", options: ["yes", "no"] }],
        answers: [{ id: "q1", value: "yes", label: "yes", source: "fallback", reason: "first" }],
        child: { attempted: false, status: "disabled" },
      },
      {
        timestamp: "2026-01-01T00:00:01.000Z",
        cwd: directory,
        toolName: "decision_request",
        questions: [{ id: "q2", prompt: "Second?", options: ["yes", "no"] }],
        answers: [{ id: "q2", value: "no", label: "no", source: "fallback", reason: "second" }],
        child: { attempted: false, status: "disabled" },
      },
    ];
    for (const event of events) await appendAuditEvent(auditLogPath, event);
    await log.handler("", ctx);
    assert.equal(notifications.at(-1)[1], "info");
    assert.deepEqual(notifications.at(-1)[0].split("\n"), events.map((event) => JSON.stringify(event)));

    const silentNotifications = [];
    const silentCtx = {
      ...ctx,
      hasUI: false,
      ui: { notify(message, type) { silentNotifications.push([message, type]); } },
    };
    await status.handler("", silentCtx);
    await log.handler("", silentCtx);
    assert.deepEqual(silentNotifications, [], "no notification should be sent without a UI");
  } finally {
    if (previousChild === undefined) delete process.env.PI_DECISION_ROUTER_CHILD;
    else process.env.PI_DECISION_ROUTER_CHILD = previousChild;
    if (previousEnabled === undefined) delete process.env.PI_DECISION_ROUTER_ENABLED;
    else process.env.PI_DECISION_ROUTER_ENABLED = previousEnabled;
    if (previousAudit === undefined) delete process.env.PI_DECISION_ROUTER_AUDIT_LOG;
    else process.env.PI_DECISION_ROUTER_AUDIT_LOG = previousAudit;
    if (previousTimeout === undefined) delete process.env.PI_DECISION_ROUTER_TIMEOUT_MS;
    else process.env.PI_DECISION_ROUTER_TIMEOUT_MS = previousTimeout;
    if (previousThreshold === undefined) delete process.env.PI_DECISION_ROUTER_COMPACTION_THRESHOLD_PERCENT;
    else process.env.PI_DECISION_ROUTER_COMPACTION_THRESHOLD_PERCENT = previousThreshold;
    if (previousEmergency === undefined) delete process.env.PI_DECISION_ROUTER_COMPACTION_EMERGENCY_PERCENT;
    else process.env.PI_DECISION_ROUTER_COMPACTION_EMERGENCY_PERCENT = previousEmergency;
    await rm(directory, { recursive: true, force: true });
  }
});
