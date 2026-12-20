import { isAlias, isMap, isNode, isScalar, isSeq, parseDocument, visit, type Document, type Node as YamlNode } from "yaml";

/** A park timer's spec with its delivery target set to `session`, as an edit of its YAML document: a target mapping gets
 *  the session inside it, and any other target node is replaced by the session name. An alias elsewhere that pointed
 *  into the old target becomes a copy of the value it read, without anchors, so it keeps that value; every other node,
 *  its tags, anchors and comments stay as written. */
export function retargetReminderSpec(specYaml: string, session: string): string {
  const doc = parseDocument(specYaml);
  const target = copyAliasesOfTarget(doc);
  if (isMap(target)) target.set("session", doc.createNode(session));
  else doc.set("target", doc.createNode(session));
  return String(doc);
}

/** The document's target node, after each alias elsewhere that points into it became a copy of the value it read,
 *  without anchors, so a change to the target leaves what those aliases read as it was. Throws for a target that
 *  contains itself, which has no such copy. */
function copyAliasesOfTarget(doc: Document): unknown {
  const target = doc.get("target", true);
  if (isMap(target) || isSeq(target) || isScalar(target)) {
    const inside = new Set<unknown>();
    visit(target, (_key, node) => { inside.add(node); });
    // Only an alias of a node it sits in is a cycle; another alias inside the target is copied like any other.
    visit(target, {
      Alias(_key, alias, path) {
        const source = alias.resolve(doc);
        if (source && (source === target || path.includes(source))) throw new Error("the target contains itself");
      },
    });
    visit(doc, {
      Alias(_key, alias) {
        const source = alias.resolve(doc);
        return source && inside.has(source) ? aliasCopy(alias, source) : undefined;
      },
    });
  }
  return target;
}

/** A copy of the value an alias reads, without anchors, that keeps the alias's own comments and spacing. */
function aliasCopy(alias: YamlNode, source: YamlNode): YamlNode {
  const copy = withoutAnchors(source.clone() as YamlNode);
  copy.comment = alias.comment;
  copy.commentBefore = alias.commentBefore;
  copy.spaceBefore = alias.spaceBefore;
  return copy;
}

/** A spec with `session` as its recipient, by replacing the source text of its scalar session name (the target's, or
 *  the target itself) and nothing else: every other byte stays as written. Null when there is no such plain or quoted
 *  scalar (a block scalar's text runs on to its indentation's end, with any comment there). */
function withRecipientText(specYaml: string, session: string): string | null {
  const doc = parseDocument(specYaml);
  const target = doc.get("target", true);
  const name = isMap(target) ? target.get("session", true) : target;
  if (!isScalar(name) || typeof name.value !== "string" || !name.range
    || !(name.type === "PLAIN" || name.type === "QUOTE_SINGLE" || name.type === "QUOTE_DOUBLE")) return null;
  const [start, end] = name.range;
  const text = name.type === "QUOTE_SINGLE" ? `'${session.replace(/'/g, "''")}'`
    : name.type === "PLAIN" && /^[A-Za-z0-9][A-Za-z0-9@._/-]*$/.test(session) ? session : JSON.stringify(session);
  return specYaml.slice(0, start) + text + specYaml.slice(end);
}

/** A spec with `session` as its recipient, edited in its YAML document: a target that is an alias becomes a copy of
 *  what it read, and a scalar session name (the target's, or the target itself) keeps its node, with its comments, and
 *  takes the new name as a plain string; any other target gets the session as retargetReminderSpec gives it. */
function withRecipient(specYaml: string, session: string): string {
  const doc = parseDocument(specYaml);
  const alias = doc.get("target", true);
  if (isAlias(alias)) {
    const source = alias.resolve(doc);
    if (source) doc.set("target", aliasCopy(alias, source));
  }
  const target = copyAliasesOfTarget(doc);
  const name = isMap(target) ? target.get("session", true) : target;
  if (isScalar(name) && typeof name.value === "string") {
    name.value = session;
    name.tag = undefined;
  } else if (isMap(target)) target.set("session", doc.createNode(session));
  else doc.set("target", doc.createNode(session));
  return String(doc);
}

export function withoutAnchors(node: YamlNode): YamlNode {
  visit(node, (_key, inner) => { if (isNode(inner)) inner.anchor = undefined; });
  return node;
}

/** A moved job's spec with `session` as its recipient (#4420), edited where it is written so its comments, formatting,
 *  tags and anchors stay: the session name's own text when only it needs to change, else the YAML document. Null when
 *  neither edit changes the recipient alone (the target's session, or a target written as a session name): every
 *  other value, the rest of a target mapping included, stays the same, of the same type. */
export function retargetedJobSpec(specYaml: string, session: string): string | null {
  try {
    const prior = parseDocument(specYaml);
    if (prior.errors.length || !isMap(prior.contents)) return null;
    // A key written as an alias can name `target` or `session` again; an edit by node can't tell which key the watchdog
    // reads, so such a spec is left to the caller.
    const aliasKey = (node: unknown) => isMap(node) && node.items.some((pair) => !isScalar(pair.key));
    const target = prior.get("target", true);
    if (aliasKey(prior.contents) || aliasKey(isAlias(target) ? target.resolve(prior) : target)) return null;
    const { target: oldTarget, ...before } = prior.toJSON() as Record<string, unknown>;
    const mapping = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
    if (!(typeof oldTarget === "string" || oldTarget === undefined || oldTarget === null || mapping(oldTarget))) return null;
    const { session: _old, ...oldRest } = mapping(oldTarget) ? oldTarget as Record<string, unknown> : {};
    const onlyRecipient = (next: string | null): next is string => {
      if (next === null) return false;
      const moved = parseDocument(next);
      if (moved.errors.length || !isMap(moved.contents)) return false;
      const { target: newTarget, ...after } = moved.toJSON() as Record<string, unknown>;
      const { session: newSession, ...newRest } = mapping(newTarget) ? newTarget as Record<string, unknown> : { session: newTarget };
      return newSession === session && sameValue(oldRest, newRest) && sameValue(before, after);
    };
    const text = withRecipientText(specYaml, session);
    if (onlyRecipient(text)) return text;
    const edited = withRecipient(specYaml, session);
    return onlyRecipient(edited) ? edited : null;
  } catch {
    return null;
  }
}

/** The pairs a comparison takes as equal, each once: those it compares now, and those it has found equal. `log` holds
 *  them in the order taken, so a failed try at a Set member can take back its own. `failed` holds the pairs found
 *  unequal: a pair taken as equal can only make a comparison succeed, so a pair that failed is unequal in any case. */
interface Pairs { taken: Map<object, Set<object>>; failed: Map<object, Set<object>>; log: [object, object][] }

/** Deep equality that also compares each value's type, and a Set's members in any order. It follows a cycle (a
 *  recursive alias) of any shape: a pair met again counts as equal, and a pair found unequal stays unequal, so a pair
 *  of nodes is compared again only after a failed Set member try took it back. */
export function sameValue(a: unknown, b: unknown, pairs: Pairs = { taken: new Map(), failed: new Map(), log: [] }): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (pairs.failed.get(a)?.has(b)) return false;
  const others = pairs.taken.get(a) ?? new Set<object>();
  if (others.has(b)) return true;
  pairs.taken.set(a, others.add(b));
  pairs.log.push([a, b]);
  if (sameContents(a, b, pairs)) return true;
  pairs.failed.set(a, (pairs.failed.get(a) ?? new Set<object>()).add(b));
  return false;
}

function sameContents(a: object, b: object, pairs: Pairs): boolean {
  if (a instanceof Date) return a.getTime() === (b as Date).getTime();
  if (a instanceof Set) {
    const members = [...a];
    const others = [...(b as Set<unknown>)];
    return members.every((member) => others.some((other) => sameMember(member, other, pairs)))
      && others.every((other) => members.some((member) => sameMember(member, other, pairs)));
  }
  if (a instanceof Map) return sameValue([...a], [...(b as Map<unknown, unknown>)], pairs);
  if (ArrayBuffer.isView(a)) return sameValue([...(a as Uint8Array)], [...(b as Uint8Array)], pairs);
  const keys = Reflect.ownKeys(a);
  return keys.length === Reflect.ownKeys(b).length && keys.every((key) => Object.prototype.hasOwnProperty.call(b, key))
    && keys.every((key) => sameValue((a as Record<PropertyKey, unknown>)[key], (b as Record<PropertyKey, unknown>)[key], pairs));
}

/** A try at one Set member against another. Any other failure fails the whole comparison, but a Set tries the next
 *  member, so a failed try takes back every pair it took: none of them was shown equal. */
function sameMember(member: unknown, other: unknown, pairs: Pairs): boolean {
  const mark = pairs.log.length;
  if (sameValue(member, other, pairs)) return true;
  for (const [left, right] of pairs.log.splice(mark)) pairs.taken.get(left)?.delete(right);
  return false;
}
