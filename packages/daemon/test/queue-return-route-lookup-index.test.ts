import {afterEach, beforeEach, expect, it} from "vitest";
import Database from "better-sqlite3";
import {migrate} from "../src/db/migrate.js";
import {ALL_MIGRATIONS} from "../src/db/all-migrations.js";
import {isSelfRoutedAddress, isIssuedConversationAddress} from "../src/domain/issued-conversation-address.js";
import {queueReturnRouteLookupSchema} from "../src/db/migrations/204_queue_return_route_lookup.js";
let db: Database.Database;
beforeEach(() => {db=new Database(":memory:"); migrate(db,ALL_MIGRATIONS)});
afterEach(() => db.close());
it.each(["return_route_basis = 'caller'", "return_route_basis IN ('issued', 'issued-actor')"])("route lookup seeks rather than walking routed history: %s", basis => {
 const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM queue_items WHERE return_route = ? AND ${basis} LIMIT 1`).all("absent") as {detail:string}[];
 expect(plan.some(row => row.detail.startsWith("SEARCH queue_items ") && row.detail.includes("return_route=?"))).toBe(true);
});

it("the index migration preserves existing route distinctions and later writes", () => {
 db.exec("DROP INDEX idx_queue_items_return_route");
 const ins=db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,body,state,return_route,return_route_basis) VALUES (?, '2026-11-29T00:00:00Z','2026-11-29T00:00:00Z','from@team','to@team','goal','done',?,?)");
 for(const [id,route,basis] of [["a","self@team","caller"],["b","issued@team","issued"],["c","actor@team","issued-actor"],["d","named@team","named"],["e","remote@team@other","caller"],["f",null,null]]) ins.run(id,route,basis);
 const before=db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all();
 db.exec(queueReturnRouteLookupSchema.sql);
 db.exec(queueReturnRouteLookupSchema.sql);
 expect(db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all()).toEqual(before);
 expect(isSelfRoutedAddress(db,"self@team")).toBe(true);
 for(const address of ["issued@team","actor@team","named@team","remote@team","missing"]) expect(isSelfRoutedAddress(db,address)).toBe(false);
 for(const address of ["issued@team","actor@team"]) expect(isIssuedConversationAddress(db,address)).toBe(true);
 expect(isIssuedConversationAddress(db,"self@team")).toBe(false);
 db.prepare("UPDATE queue_items SET return_route='new@team' WHERE qitem_id='a'").run();
 expect(isSelfRoutedAddress(db,"self@team")).toBe(false);
 expect(isSelfRoutedAddress(db,"new@team")).toBe(true);
});
