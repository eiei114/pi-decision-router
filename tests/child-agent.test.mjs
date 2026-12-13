import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseChildAnswers, resolvePiCommand, resetPiCommandCache } from "../lib/child-agent.ts";

// Neither file exists, so the injected lookups below never depend on the
// ambient PATH. The `.exe` suffix keeps the Windows plan on the executable
// branch, which is the only branch that does not stat the discovered file.
const lookupDirectory = join(tmpdir(), "pi-decision-router-pi-command-cache");
const discoveredPi = join(lookupDirectory, "pi.exe");
const overridePi = join(lookupDirectory, "explicit-pi.exe");

function withUnsetPiBin(run) {
  const previousRouterBin = process.env.PI_DECISION_ROUTER_PI_BIN;
  const previousPiBin = process.env.PI_BIN;
  delete process.env.PI_DECISION_ROUTER_PI_BIN;
  delete process.env.PI_BIN;
  resetPiCommandCache();
  try {
    run();
  } finally {
    if (previousRouterBin === undefined) delete process.env.PI_DECISION_ROUTER_PI_BIN;
    else process.env.PI_DECISION_ROUTER_PI_BIN = previousRouterBin;
    if (previousPiBin === undefined) delete process.env.PI_BIN;
    else process.env.PI_BIN = previousPiBin;
    resetPiCommandCache();
  }
}

function countingLookup(result) {
  const state = { calls: 0, result };
  return {
    state,
    lookup: () => {
      state.calls += 1;
      return state.result;
    },
  };
}

const question = {
  id: "scope",
  prompt: "Choose scope",
  options: [{ value: "mvp", label: "MVP" }, { value: "full", label: "Full" }],
  allowOther: false,
  multiSelect: false,
};

test("parses strict child JSON and validates option values", () => {
  const answers = parseChildAnswers(JSON.stringify({
    answers: [{ id: "scope", value: "mvp", label: "MVP", reason: "Smallest useful slice", confidence: 0.9 }],
  }), [question]);

  assert.equal(answers.length, 1);
  assert.equal(answers[0].value, "mvp");
  assert.equal(answers[0].source, "child-agent");
});

test("rejects invalid child option values", () => {
  const answers = parseChildAnswers('{"answers":[{"id":"scope","value":"unknown"}]}', [question]);
  assert.deepEqual(answers, []);
});

test("resolves a safe non-shell fallback command shape", () => {
  const plan = resolvePiCommand("pi");
  assert.equal(plan.command, "pi");
  assert.equal(plan.shell, false);
});

test("runs the binary lookup once for repeated decisions without an override", () => {
  withUnsetPiBin(() => {
    const discovery = countingLookup(discoveredPi);

    const first = resolvePiCommand(undefined, discovery.lookup);
    const second = resolvePiCommand(undefined, discovery.lookup);

    assert.equal(discovery.state.calls, 1);
    assert.deepEqual(second, first);
    assert.equal(first.command, discoveredPi);
    assert.deepEqual(first.argsPrefix, []);
    assert.equal(first.shell, false);
    assert.notEqual(first.source, "fallback-command");
  });
});

test("keeps an explicit pi bin on its own cache key", () => {
  withUnsetPiBin(() => {
    const discovery = countingLookup(discoveredPi);

    assert.equal(resolvePiCommand(undefined, discovery.lookup).command, discoveredPi);
    assert.equal(discovery.state.calls, 1);

    const explicit = resolvePiCommand(overridePi, discovery.lookup);
    assert.equal(discovery.state.calls, 1, "an explicit override must not consult the lookup");
    assert.equal(explicit.command, overridePi);
    assert.deepEqual(explicit.argsPrefix, []);
    assert.equal(explicit.shell, false);

    assert.equal(resolvePiCommand(overridePi, discovery.lookup).command, overridePi);
    assert.equal(resolvePiCommand(undefined, discovery.lookup).command, discoveredPi);
    assert.equal(discovery.state.calls, 1, "each override key keeps its own cached plan");
  });
});

test("does not cache a failed lookup, so a later success still discovers pi", () => {
  withUnsetPiBin(() => {
    const discovery = countingLookup(undefined);

    const missing = resolvePiCommand(undefined, discovery.lookup);
    assert.equal(discovery.state.calls, 1);
    assert.deepEqual(missing.argsPrefix, []);
    assert.equal(missing.shell, false);
    assert.notEqual(missing.command, discoveredPi);

    discovery.state.result = discoveredPi;
    const found = resolvePiCommand(undefined, discovery.lookup);
    assert.equal(discovery.state.calls, 2, "a failed discovery must not be memoized");
    assert.equal(found.command, discoveredPi);
    assert.equal(found.shell, false);
  });
});

const secondQuestion = {
  id: "depth",
  prompt: "Choose depth",
  options: [{ value: "shallow", label: "Shallow" }, { value: "deep", label: "Deep" }],
  allowOther: false,
  multiSelect: false,
};

test("matches reordered answers by question id", () => {
  const answers = parseChildAnswers(JSON.stringify({
    answers: [
      { id: "depth", value: "deep", reason: "Needs detail" },
      { id: "scope", value: "mvp", reason: "Smallest useful slice" },
    ],
  }), [question, secondQuestion]);

  assert.equal(answers.length, 2);
  assert.equal(answers[0].id, "scope");
  assert.equal(answers[0].value, "mvp");
  assert.equal(answers[1].id, "depth");
  assert.equal(answers[1].value, "deep");
  assert.equal(answers[0].confidence, 0.6);
});

test("still matches id-less answers positionally", () => {
  const answers = parseChildAnswers(JSON.stringify({
    answers: [{ value: "mvp" }, { value: "shallow" }],
  }), [question, secondQuestion]);

  assert.equal(answers.length, 2);
  assert.equal(answers[0].id, "scope");
  assert.equal(answers[0].value, "mvp");
  assert.equal(answers[1].id, "depth");
  assert.equal(answers[1].value, "shallow");
});

test("does not apply an answer with an unknown id to another question", () => {
  const answers = parseChildAnswers('{"answers":[{"id":"zzz","value":"mvp"}]}', [question]);
  assert.deepEqual(answers, []);
});

test("reports missing answers when only some ids match", () => {
  const answers = parseChildAnswers(JSON.stringify({
    answers: [{ id: "depth", value: "deep" }],
  }), [question, secondQuestion]);

  assert.equal(answers.length, 1);
  assert.equal(answers[0].id, "depth");
  assert.equal(answers[0].value, "deep");
});
