import { describe, expect, it } from "vitest";
import { displayText, sliceWhole } from "../src/domain/text-cut.js";

describe("sliceWhole", () => {
  it("keeps up to `end` UTF-16 units", () => {
    expect(sliceWhole("abcdef", 3)).toBe("abc");
    expect(sliceWhole("abc", 10)).toBe("abc");
  });

  it("backs off one unit instead of ending on half a surrogate pair", () => {
    expect(sliceWhole("ab😀cd", 3)).toBe("ab");
    expect(sliceWhole("ab😀cd", 4)).toBe("ab😀");
  });
});

describe("displayText", () => {
  it("shows text from elsewhere as one clean line", () => {
    expect(displayText("\u001b[31mReconnect\u001b[0m\nusing\tReplace\u0000or\u202euse a new agent.\u2028"))
      .toBe("Reconnect using Replace or use a new agent.");
  });

  it("is never longer than 400 characters, and keeps or drops an emoji at the edge whole", () => {
    expect(displayText("a".repeat(1000))).toBe("a".repeat(400));
    expect(displayText("a".repeat(398) + "😀" + "b")).toBe("a".repeat(398) + "😀");
    expect(displayText("a".repeat(399) + "😀")).toBe("a".repeat(399));
  });
});
