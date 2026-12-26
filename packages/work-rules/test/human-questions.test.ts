import { describe, expect, it } from "vitest";
import { MAX_OPTION_THEN, parseHumanQuestions } from "../src/human-questions.js";

const ask = (options: unknown[]) => [{ id: "policy", question: "Which refund window?", options }];

describe("an option's then: one line on what happens next if the person picks it", () => {
  it("is kept, trimmed, after the option's other fields", () => {
    const r = parseHumanQuestions(ask([
      { id: "keep", label: "Keep 30 days", recommended: true, then: "  Support keeps answering refunds the way it does now. " },
      { id: "short", label: "Move to 14 days", then: "Support updates the help page and answers new requests with 14 days, from today." },
    ]));
    expect(r).toEqual({ ok: true, questions: [{ id: "policy", question: "Which refund window?", options: [
      { id: "keep", label: "Keep 30 days", recommended: true, then: "Support keeps answering refunds the way it does now." },
      { id: "short", label: "Move to 14 days", then: "Support updates the help page and answers new requests with 14 days, from today." },
    ] }] });
    if (r.ok) expect(Object.keys(r.questions[0].options[0])).toEqual(["id", "label", "recommended", "then"]);
  });

  it("is one line: a line break or run of spaces inside it folds to one space, and the length is counted after", () => {
    const r = parseHumanQuestions(ask([{ id: "a", label: "A", then: "Support updates the help page.\r\n\n  Then\tanswers with 14 days." }, { id: "b", label: "B" }]));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.questions[0].options[0].then).toBe("Support updates the help page. Then answers with 14 days.");
    const folded = "x".repeat(MAX_OPTION_THEN - 1) + "\n\n\n" + "y";
    expect(parseHumanQuestions(ask([{ id: "a", label: "A", then: folded }, { id: "b", label: "B" }])).ok).toBe(false);
    expect(parseHumanQuestions(ask([{ id: "a", label: "A", then: "x".repeat(MAX_OPTION_THEN - 2) + "\n\n\ny" }, { id: "b", label: "B" }])).ok).toBe(true);
  });

  it("is optional: an option without one, or with a blank one, is stored exactly as before (no then key)", () => {
    const r = parseHumanQuestions(ask([{ id: "a", label: "A" }, { id: "b", label: "B", then: "   " }]));
    expect(r).toEqual({ ok: true, questions: [{ id: "policy", question: "Which refund window?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }] });
  });

  it("is refused when it isn't words, or is longer than one line", () => {
    const notWords = parseHumanQuestions(ask([{ id: "a", label: "A", then: 3 }, { id: "b", label: "B" }]));
    expect(notWords).toEqual({ ok: false, error: "question 1 option 1: then must be text." });
    const long = parseHumanQuestions(ask([{ id: "a", label: "A", then: "x".repeat(MAX_OPTION_THEN + 1) }, { id: "b", label: "B" }]));
    expect(long).toEqual({ ok: false, error: `question 1 option 1: then is over ${MAX_OPTION_THEN} characters; keep it to one line.` });
    expect(parseHumanQuestions(ask([{ id: "a", label: "A", then: "x".repeat(MAX_OPTION_THEN) }, { id: "b", label: "B" }])).ok).toBe(true);
  });

  it("other unknown option fields are still dropped", () => {
    const r = parseHumanQuestions(ask([{ id: "a", label: "A", color: "red" }, { id: "b", label: "B" }]));
    expect(r.ok && r.questions[0].options[0]).toEqual({ id: "a", label: "A" });
  });
});
