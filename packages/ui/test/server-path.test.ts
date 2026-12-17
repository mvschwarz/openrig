import { expect, it } from "vitest";
import { relativeServerPath, resolveServerFileReference, serverPathIsWithin, serverPathBasename } from "../src/lib/server-path.js";

it.each([
  ["/\\work/docs/note.md", "/\\work", "docs/note.md"],
  ["\\\\?\\c:\\work\\docs\\note.md", "\\\\?\\C:\\work", "docs/note.md"],
  ["\\\\?\\c:\\work", "C:\\work", ""],
  ["C:\\work\\note.md", "\\\\?\\C:\\work", "note.md"],
  ["\\\\?\\UNC\\host\\share\\note.md", "\\\\host\\share", "note.md"],
])("relativizes %s against %s", (path, root, expected) => {
  expect(relativeServerPath(path, root)).toBe(expected);
});

it.each([
  ["C:\\books\\workspace\\", "workspace"],
  ["\\\\host\\share\\workspace", "workspace"],
  ["/books/literal\\workspace", "literal\\workspace"],
  ["/books/workspace/", "workspace"],
])("displays the server basename of %s", (value, name) => expect(serverPathBasename(value)).toBe(name));

it.each([
  ["/specs/agent/agent.yaml", "../guide.md", "/specs/guide.md"],
  ["/specs/agent/agent.yaml", "literal\\name.md", "/specs/agent/literal\\name.md"],
  ["C:\\specs\\agent\\agent.yaml", "../guide.md", "C:\\specs\\guide.md"],
  ["C:/specs/agent/agent.yaml", "..\\guide.md", "C:\\specs\\guide.md"],
  ["C:/specs/agent.yaml", "D:/other/guide.md", "D:\\other\\guide.md"],
  ["C:/specs/agent.yaml", "/guide.md", "C:\\guide.md"],
  ["\\\\host\\share\\agent\\agent.yaml", "../../guide.md", "\\\\host\\share\\guide.md"],
  ["\\\\?\\C:\\specs\\agent.yaml", "guide.md", "\\\\?\\C:\\specs\\guide.md"],
  ["\\\\?\\UNC\\host\\share\\agent.yaml", "guide.md", "\\\\?\\UNC\\host\\share\\guide.md"],
  ["C:/specs/agent.yaml", "C:guide.md", null],
  ["relative/agent.yaml", "guide.md", null],
  ["relative/agent.yaml", "/work/guide.md", "/work/guide.md"],
  ["/specs/agent.yaml", "bad\0.md", null],
])("resolves host path %s + %s", (source, ref, expected) => {
  expect(resolveServerFileReference(source, ref)).toBe(expected);
});

it("matches whole normalized path segments without merging case-distinct entries", () => {
  expect(serverPathIsWithin("C:/specs/agent/agent.yaml", "C:\\specs\\agent")).toBe(true);
  expect(serverPathIsWithin("c:/specs/agent/agent.yaml", "C:\\specs\\agent")).toBe(true);
  expect(serverPathIsWithin("c:/specs/Agent/agent.yaml", "C:\\specs\\agent")).toBe(false);
  expect(serverPathIsWithin("C:/specs/agent-other/agent.yaml", "C:/specs/agent")).toBe(false);
  expect(serverPathIsWithin("/specs/Agent/agent.yaml", "/specs/agent")).toBe(false);
  expect(serverPathIsWithin("D:/specs/agent/agent.yaml", "C:/specs/agent")).toBe(false);
});
