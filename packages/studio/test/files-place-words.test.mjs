// The shell viewer's kicker is the readable place, not the path in capitals.
import test from "node:test";
import assert from "node:assert/strict";
import { placeWords } from "../web/places/files/index.mjs";

test("a file's place for people: '<mission> › <slice>', a mission's own file, else the last two folders; never the file name", () => {
  assert.equal(placeWords("project/missions/local-photo-sheet/slices/02-print-readiness/RESULT.md"), "local-photo-sheet › 02 print readiness");
  assert.equal(placeWords("missions/zines/SPEC.md"), "zines");
  assert.equal(placeWords("notes/2026/november/today.md"), "2026 › november");
  assert.equal(placeWords("README.md"), "", "a file at the root has no place line");
  assert.equal(placeWords(""), "");
});
