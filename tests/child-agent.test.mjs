import test from "node:test";
import assert from "node:assert/strict";
import { parseChildAnswers, resolvePiCommand } from "../lib/child-agent.ts";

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
