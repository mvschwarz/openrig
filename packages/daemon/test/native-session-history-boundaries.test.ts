import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrate } from '../src/db/migrate.js';
import { ALL_MIGRATIONS } from '../src/db/all-migrations.js';
import { createFullTestDb } from './helpers/test-app.js';
import { nativeSessionsForNode } from '../src/domain/native-session-history.js';
const dbs: Database.Database[] = [];
const homes: string[] = [];
afterEach(() => { for(const d of dbs.splice(0)) d.close(); for(const h of homes.splice(0)) fs.rmSync(h,{recursive:true,force:true}); });
function seed(db: Database.Database) {
 dbs.push(db); db.prepare("INSERT INTO rigs(id,name) VALUES('r','history')").run();
 db.prepare("INSERT INTO nodes(id,rig_id,logical_id,role,runtime) VALUES('n','r','dev','worker','claude-code')").run();
 return db;
}
function add(db:Database.Database,id:string,status:string,token:string|null,type='claude_id') {
 db.prepare("INSERT INTO sessions(id,node_id,session_name,status,resume_type,resume_token,created_at) VALUES(?,'n','dev@history',?,?,?,'2026-12-05 11:00:00')").run(id,status,type,token);
}
function page(db:Database.Database) {
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'history-boundary-'));homes.push(home);
 return nativeSessionsForNode(db,'n',{env:{},homedir:home})!.sessions;
}
describe('history upgrade and restart identity boundaries',()=>{
 it('keeps pre-upgrade ends unknown when an already-ended status is written again',()=>{
  const db=new Database(':memory:');
  migrate(db,ALL_MIGRATIONS.filter(m=>m.name!=='210_session_continuity.sql' && m.name!=='211_session_end_transition.sql'));
  seed(db); add(db,'old-exited','exited','a');add(db,'old-replaced','superseded','b');add(db,'live','running','c');
  migrate(db,ALL_MIGRATIONS);
  expect(db.prepare('SELECT continuity,recap,ended_at FROM sessions WHERE id=?').get('old-exited')).toEqual({continuity:null,recap:null,ended_at:null});
  db.prepare("UPDATE sessions SET status=status WHERE id IN ('old-exited','old-replaced')").run();
  expect(db.prepare("SELECT ended_at FROM sessions WHERE id IN ('old-exited','old-replaced')").all()).toEqual([{ended_at:null},{ended_at:null}]);
  db.prepare("UPDATE sessions SET status='exited' WHERE id='live'").run();
  expect((db.prepare("SELECT ended_at FROM sessions WHERE id='live'").get() as {ended_at:string}).ended_at).toMatch(/^202[0-9]-/);
 });
 it.each(['','  '])('keeps missing native identities as separate entries (%j)',token=>{
  const db=seed(createFullTestDb());add(db,'before','superseded',token);add(db,'after','running',token);
  expect(page(db).map(e=>e.id)).toEqual(['after','before']);
 });
 it('keeps a recorded Claude restart with its proven conversation when a later launch shares its second',()=>{
  const db=seed(createFullTestDb());add(db,'before','superseded','conv-before');
  // SQLite's timestamps have one-second resolution: the restart was recorded before the next row.
  db.prepare("INSERT INTO events(rig_id,node_id,type,payload,created_at) VALUES('r','n','seat.restart_in_place_finished',?,'2026-12-05 11:00:00')")
   .run(JSON.stringify({type:'seat.restart_in_place_finished',runtime:'claude-code',conversationId:'conv-before',outcome:'restarted'}));
  add(db,'after','running','thread-after','codex_id');
  const [after,before]=page(db);
  expect(before!.launches.some(l=>l.kind==='restart_in_place')).toBe(true);
  expect(after!.launches.some(l=>l.kind==='restart_in_place')).toBe(false);
 });

 it('uses a recorded Core session id for a Codex restart even when a later launch shares its second',()=>{
  const db=seed(createFullTestDb());add(db,'before','superseded','thread-before','codex_id');
  db.prepare("INSERT INTO events(rig_id,node_id,type,payload,created_at) VALUES('r','n','seat.restart_in_place_finished',?,'2026-12-05 11:00:00')")
   .run(JSON.stringify({type:'seat.restart_in_place_finished',sessionId:'before',outcome:'restarted_account_unverified'}));
  add(db,'after','running','thread-after','codex_id');
  const [after,before]=page(db);
  expect(before!.launches.some(l=>l.kind==='restart_in_place')).toBe(true);
  expect(after!.launches.some(l=>l.kind==='restart_in_place')).toBe(false);
 });
 it('does not guess between conversations for an old restart with neither a session nor a native identity',()=>{
  const db=seed(createFullTestDb());add(db,'before','superseded','thread-before','codex_id');
  db.prepare("INSERT INTO events(rig_id,node_id,type,payload,created_at) VALUES('r','n','seat.restart_in_place_finished',?,'2026-12-05 11:00:00')")
   .run(JSON.stringify({type:'seat.restart_in_place_finished',outcome:'restarted_account_unverified'}));
  add(db,'after','running','thread-after','codex_id');
  expect(page(db).every(e=>e.launches.every(l=>l.kind!=='restart_in_place'))).toBe(true);
 });

 it('joins two recorded groups when a later rotation proves they are one conversation',()=>{
  const db=seed(createFullTestDb());add(db,'a','superseded','native-a');add(db,'b','superseded','native-b');add(db,'bridge','running','native-b');
  db.prepare("UPDATE sessions SET resume_rotated_from='native-a' WHERE id='bridge'").run();
  const entries=page(db);expect(entries).toHaveLength(1);expect(entries[0]!.id).toBe('a');
  expect(entries[0]!.launches.map(l=>l.kind==='launch'&&l.sessionId)).toEqual(['a','b','bridge']);
 });
 it('keeps a proven rotation link when its source conversation is recorded later',()=>{
  const db=seed(createFullTestDb());add(db,'b','superseded','native-b');
  db.prepare("UPDATE sessions SET resume_rotated_from='native-a' WHERE id='b'").run();
  add(db,'a','running','native-a');
  const entries=page(db);expect(entries).toHaveLength(1);expect(entries[0]!.id).toBe('b');
  expect(entries[0]!.launches.map(l=>l.kind==='launch'&&l.sessionId)).toEqual(['b','a']);
 });

 it('upgrades an already-applied continuity schema without changing its recorded migration hash',()=>{
  const db=new Database(':memory:');
  migrate(db,ALL_MIGRATIONS.filter(m=>m.name!=='211_session_end_transition.sql'));seed(db);
  add(db,'old','exited','native-old');add(db,'live','running','native-live');
  const hash=db.prepare("SELECT content_hash FROM schema_migrations WHERE name='210_session_continuity.sql'").get();
  migrate(db,ALL_MIGRATIONS,()=>{throw new Error('existing migration changed');});
  expect(db.prepare("SELECT content_hash FROM schema_migrations WHERE name='210_session_continuity.sql'").get()).toEqual(hash);
  db.prepare("UPDATE sessions SET status=status WHERE id='old'").run();
  expect(db.prepare("SELECT ended_at FROM sessions WHERE id='old'").get()).toEqual({ended_at:null});
  db.prepare("UPDATE sessions SET status='exited' WHERE id='live'").run();
  expect((db.prepare("SELECT ended_at FROM sessions WHERE id='live'").get() as {ended_at:string}).ended_at).toMatch(/^202[0-9]-/);
  // Older code's migration list and named-column writes remain usable; extra columns are retained on downgrade.
  migrate(db,ALL_MIGRATIONS.filter(m=>m.name!=='211_session_end_transition.sql'),()=>{throw new Error('downgrade drift');});
  add(db,'old-code-write','running','native-next');
 });

});
