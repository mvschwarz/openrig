import test from "node:test";
import assert from "node:assert/strict";
import { messageDelta, statusLine } from "../web/places/agents/wall.mjs";
test("held newest-20 window counts every appended message rather than only its length growth", () => {
 const msgs = Array.from({length:25},(_,i)=>({from:"agent",text:"message "+i,at:"2026-11-18T01:00:00Z"}));
 assert.equal(messageDelta(msgs.slice(0,20),msgs.slice(3,23)),3);
 assert.equal(messageDelta(msgs.slice(0,20),msgs.slice(0,20)),0);
 assert.equal(messageDelta(null,msgs.slice(0,20)),20);
 assert.equal(messageDelta(msgs.slice(0,20),[{from:"agent",text:"new generation"}]),1);
});
test("recorded current work enriches the status without inferring activity", () => {
 const now=Date.parse("2026-11-18T01:00:00Z"),a={name:"qa",state:"running",working:{id:"qitem-real-work",summary:"Check the printable guide"},about:{activity:"working",lastActivity:"2026-11-18T00:46:00Z"}};
 assert.equal(statusLine(a,false,now),"Working · Check the printable guide · active 14 min ago");
 assert.equal(statusLine({...a,about:{activity:"idle"}},false,now),"Idle · Check the printable guide");
 assert.equal(statusLine({...a,working:null,about:{}},false,now),"Running");
});
