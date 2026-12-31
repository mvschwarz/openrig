// A question, or one of its options, the asking agent marks "can't be undone" (irreversible: true): kept on the stored question and
// carried wherever the question goes. Unset means not marked, never "reversible", so a question without it reads as before.
import { describe, expect, it } from "vitest";
import { parseHumanQuestions } from "../src/human-questions.js";

const base = () => ({ id: "lease", question: "Sign the lease for the new office?", options: [{ id: "sign", label: "Sign it" }, { id: "wait", label: "Not yet" }] });

describe("irreversible on a question or an option", () => {
  it("is kept when true, on the question and on one option", () => {
    const q = { ...base(), irreversible: true, options: [{ id: "sign", label: "Sign it", irreversible: true }, { id: "wait", label: "Not yet" }] };
    const parsed = parseHumanQuestions([q]);
    expect(parsed).toEqual({ ok: true, questions: [{ id: "lease", question: q.question, irreversible: true,
      options: [{ id: "sign", label: "Sign it", irreversible: true }, { id: "wait", label: "Not yet" }] }] });
  });

  it("unset or false leaves the question exactly as before (not marked, never 'reversible')", () => {
    expect(parseHumanQuestions([base()])).toEqual({ ok: true, questions: [base()] });
    const off = { ...base(), irreversible: false, options: [{ id: "sign", label: "Sign it", irreversible: false }, { id: "wait", label: "Not yet" }] };
    expect(parseHumanQuestions([off])).toEqual({ ok: true, questions: [base()] });
  });

  it("anything but true or false is refused, in words", () => {
    expect(parseHumanQuestions([{ ...base(), irreversible: "yes" }])).toEqual({ ok: false, error: "question 1: irreversible must be true or false." });
    const opt = { ...base(), options: [{ id: "sign", label: "Sign it", irreversible: 1 }, { id: "wait", label: "Not yet" }] };
    expect(parseHumanQuestions([opt])).toEqual({ ok: false, error: "question 1 option 1: irreversible must be true or false." });
  });

  it("goes with recommended on the same option", () => {
    const q = { ...base(), options: [{ id: "sign", label: "Sign it", recommended: true, irreversible: true }, { id: "wait", label: "Not yet" }] };
    expect(parseHumanQuestions([q])).toMatchObject({ ok: true, questions: [{ options: [{ id: "sign", recommended: true, irreversible: true }, { id: "wait" }] }] });
  });
});
