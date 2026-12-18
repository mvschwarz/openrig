import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { claudeConversationNeverSaved } from "../src/domain/native-session-history.js";

// A keep-conversation restart of a Claude seat whose first prompt was never taken resumed an id Claude never saved
// ("No conversation found") and ended the seat. The restart now asks this first, before stopping anything.
describe("whether Claude never saved a seat's conversation", () => {
  let dir: string, db: Database.Database;
  const id = "d471c812-ed9f-4637-8c60-6ce58f3462b6";
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-never-saved-")); db = createFullTestDb(); });
  afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const ask = () => claudeConversationNeverSaved(db, "node-1", id, { env: {}, homedir: dir });

  it("is never claimed when Claude's projects folder isn't there (records kept somewhere OpenRig doesn't know)", () => {
    expect(ask()).toBe(false);
  });

  it("is true when the projects folder is there and holds no file for the id", () => {
    fs.mkdirSync(path.join(dir, ".claude", "projects", "-home-u-workspace"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".claude", "projects", "-home-u-workspace", "another-id.jsonl"), "{}\n");
    expect(ask()).toBe(true);
  });

  it("is false once Claude has saved the conversation, under any project", () => {
    fs.mkdirSync(path.join(dir, ".claude", "projects", "-home-u-workspace"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".claude", "projects", "-home-u-workspace", `${id}.jsonl`), "{}\n");
    expect(ask()).toBe(false);
  });

  it("reads the seat's own Claude home when one is set", () => {
    const own = path.join(dir, "seat-claude");
    fs.mkdirSync(path.join(own, "projects", "p"), { recursive: true });
    expect(claudeConversationNeverSaved(db, "node-1", id, { env: { CLAUDE_CONFIG_DIR: own }, homedir: dir })).toBe(true);
    fs.writeFileSync(path.join(own, "projects", "p", `${id}.jsonl`), "{}\n");
    expect(claudeConversationNeverSaved(db, "node-1", id, { env: { CLAUDE_CONFIG_DIR: own }, homedir: dir })).toBe(false);
  });
});
