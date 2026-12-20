// Historical handed-on rows read like open steps. They read as history: the plain
// (Done-like) 'Handed on' chip, and Who '→ <next owner>' from Core's own record (handedOffTo, or a native hand-off's seat closureTarget).
// Invented records.
import test from 'node:test';import assert from 'node:assert/strict';
import {toItem} from '../server/places/lib/items.mjs';import {table as tableTpl,stateChip as chipTpl} from '../web/places/work/view.mjs';
import { toHtml } from "./browser/tpl-string.mjs";   // The one template-to-string helper
// These Work helpers return lit-html templates; the tests read the HTML they draw as text.
const table=(...a)=>toHtml(tableTpl(...a)),stateChip=(...a)=>toHtml(chipTpl(...a));
const who={person:{entityId:'cus-owner'},people:[],agents:new Set(['qa@nwx','impl@nwx','lead@nwx'])};const ctx={href:(t)=>JSON.stringify(t)};
const row=(over={})=>({qitemId:'qitem-20261116000000-0123456789abcdef',summary:'Check Print',state:'handed-off',tags:['project:nwx','mission:NW.0.1','slice:NW.0.1.2'],
  destinationSession:'qa@nwx',sourceSession:'lead@nwx',closureReason:'handed_off_to',...over});
const whoCell=(h)=>[...h.matchAll(/<td class="hide-p">(.*?)<\/td>/g)][0][1];

test('a handed-on row names where it went, muted, with the Done-like Handed on chip',()=>{
  const it=toItem(row({handedOffTo:'impl@nwx'}),{who});
  assert.equal(it.open,false);assert.equal(it.stateWords,'Delegated');
  assert.equal(stateChip(it),stateChip({...it,stateWords:'Delegated',state:'done'}),'the same plain chip as Done');
  assert.ok(it.handedTo,'the next owner is recorded');
  const h=table([it],ctx);assert.match(whoCell(h),/^<span class="muted">→ /);assert.ok(!whoCell(h).includes('qa'),'not the old owner');
  assert.ok(toItem(row({closureTarget:'impl@nwx'}),{who}).handedTo,'a native hand-off names a seat as its closure target');
});

test('nothing is invented: an item id target or no target keeps the old owner, muted; open rows are unchanged',()=>{
  const a=toItem(row({closureTarget:'qitem-20261116000000-fedcba9876543210'}),{who});assert.equal(a.handedTo,null,'an item id names no owner without a read');
  assert.match(whoCell(table([a],ctx)),/^<span class="muted">.*qa/);
  assert.equal(toItem(row({state:'done',handedOffTo:'impl@nwx'}),{who}).handedTo,null,'only handed-off rows');
  const open=toItem(row({state:'in-progress'}),{who});assert.ok(!whoCell(table([open],ctx)).includes('→'));
});
