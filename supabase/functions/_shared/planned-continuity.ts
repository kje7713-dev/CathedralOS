// Planned facts are not prose canon. Reuse the semantic reference/fact
// convention in scene-memory.ts, but keep the timelines strictly separate.
import type { SceneMemory } from "./scene-memory.ts";

type SemanticFact = NonNullable<SceneMemory["continuity_facts"][number]>;
export type PlannedFact = Required<Pick<SemanticFact, "reference" | "fact">> & {
  eventID: string; evidence: string;
};
export type PlannedClaim = Pick<PlannedFact, "reference" | "fact">;
export type NarrativeEvent = { id: string; event: string; change: string };
export type PlannedContinuity = { version: 1; entry: PlannedFact[]; changes: PlannedFact[] };
export type ContinuityIssue = { eventID: string; reference: string; reason: string };
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const norm = (x: string) => x.trim().replace(/\s+/g, " ").toLowerCase();
const referenceOK = (x: unknown): x is string =>
  typeof x === "string" && /^[a-z0-9][a-z0-9:_-]{2,159}$/.test(x);
const factOK = (x: unknown): x is string =>
  typeof x === "string" && x.trim().length > 0 && x.length <= 500;
export function readPlannedClaim(x: unknown): PlannedClaim | null {
  if (!record(x) || !referenceOK(x.reference) || !factOK(x.fact)) return null;
  return { reference: x.reference, fact: x.fact.trim() };
}
export function readPlannedFacts(raw: unknown, events: NarrativeEvent[]): PlannedFact[] {
  if (!Array.isArray(raw)) return [];
  const byID = new Map(events.map(e => [e.id, e]));
  const seen = new Set<string>();
  const output: PlannedFact[] = [];
  for (const x of raw.slice(0, 1000)) {
    const claim = readPlannedClaim(x);
    if (!claim || !record(x) || typeof x.eventID !== "string" ||
        typeof x.evidence !== "string" || x.evidence.trim().length < 3 || x.evidence.length > 800) continue;
    const source = byID.get(x.eventID);
    if (!source || ![source.event, source.change].some(s => s.includes(x.evidence as string))) continue;
    const key = x.eventID + ":" + claim.reference;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({ ...claim, eventID: x.eventID, evidence: x.evidence });
  }
  const order = new Map(events.map((e, i) => [e.id, i]));
  return output.sort((a, b) => order.get(a.eventID)! - order.get(b.eventID)!);
}
export class PlannedContinuityTracker {
  readonly supporting: PlannedFact[] = [];
  readonly issues: ContinuityIssue[] = [];
  checked = 0;
  unchecked = 0;
  constructor(readonly events: NarrativeEvent[], readonly planned: PlannedFact[]) {}
  clone() {
    const copy = new PlannedContinuityTracker(this.events, this.planned);
    copy.supporting.push(...this.supporting);
    copy.issues.push(...this.issues);
    copy.checked = this.checked;
    copy.unchecked = this.unchecked;
    return copy;
  }
  private index(id: string) { return this.events.findIndex(e => e.id === id); }
  before(eventID: string): PlannedFact[] {
    const i = this.index(eventID);
    if (i < 0) return [];
    const active = new Map<string, PlannedFact>();
    // Supporting movements are inserted before their anchor, then the
    // authoritative creative changes happen after that event.
    for (const e of this.events.slice(0, i + 1)) {
      for (const f of this.supporting.filter(f => f.eventID === e.id)) active.set(f.reference, f);
      if (e.id === eventID) break;
      for (const f of this.planned.filter(f => f.eventID === e.id)) active.set(f.reference, f);
    }
    return [...active.values()];
  }
  inspect(eventID: string, movement: Record<string, unknown>): boolean {
    const active = new Map(this.before(eventID).map(f => [f.reference, f]));
    const issue = (reference: string, reason: string) => {
      this.issues.push({ eventID, reference, reason }); return false;
    };
    if (typeof movement.repeatsEventID === "string" &&
        this.events.some(e => e.id === movement.repeatsEventID)) {
      return issue(movement.repeatsEventID, "declared repetition of locked event");
    }
    if (!Array.isArray(movement.claims) || !Array.isArray(movement.stateChanges)) {
      this.unchecked++; return true; // legacy artifacts remain recoverable
    }
    this.checked++;
    for (const raw of movement.claims) {
      const c = readPlannedClaim(raw);
      if (!c) return issue("invalid-claim", "malformed continuity claim");
      const current = active.get(c.reference);
      if (current && norm(current.fact) !== norm(c.fact))
        return issue(c.reference, "contradicts active state");
      if (!current && this.planned.some(f => f.reference === c.reference &&
          norm(f.fact) === norm(c.fact) && this.index(f.eventID) >= this.index(eventID)))
        return issue(c.reference, "premature future state");
    }
    const changes: PlannedFact[] = [];
    for (const raw of movement.stateChanges) {
      const c = readPlannedClaim(raw);
      if (!c || !record(raw) || typeof raw.evidence !== "string" || raw.evidence.trim().length < 3 ||
          raw.evidence.length > 800 || ![movement.event, movement.change].some(s =>
            typeof s === "string" && s.includes(raw.evidence as string)))
        return issue(c?.reference ?? "invalid-change", "ungrounded supporting state change");
      // Expansion cannot take ownership of a state transition assigned to
      // the locked novelist. It may develop genuinely new supporting facts.
      if (this.planned.some(f => f.reference === c.reference) &&
          (!active.has(c.reference) || norm(active.get(c.reference)!.fact) !== norm(c.fact)))
        return issue(c.reference, "supporting movement changes locked state");
      changes.push({ ...c, eventID, evidence: raw.evidence });
    }
    this.supporting.push(...changes);
    return true;
  }
  section(eventIDs: string[], entry?: PlannedFact[]): PlannedContinuity {
    const first = eventIDs[0];
    return { version: 1, entry: entry ?? this.before(first),
      changes: eventIDs.flatMap(id => [
        ...this.supporting.filter(f => f.eventID === id),
        ...this.planned.filter(f => f.eventID === id),
      ]) };
  }
}
// Only an owned, completed acceptance receipt with exactly the current
// section content may contribute planned state. Edited sections are not
// silently rebound to obsolete facts.
export function plannedContextFromReceipt(section: {
  id: string; core_summary?: string | null; expanded_summary?: string | null;
}, request: unknown): string {
  if (!record(request) || !Array.isArray(request.sections) || !section.core_summary || !section.expanded_summary) return "";
  const matches = request.sections.filter(s => record(s) && typeof s.id === "string" &&
    s.id.toLowerCase() === section.id.toLowerCase());
  if (matches.length !== 1) return "";
  const saved = matches[0];
  if (saved.coreSummary !== section.core_summary || saved.expandedSummary !== section.expanded_summary) return "";
  const plan = saved.plannedContinuity;
  if (!record(plan) || plan.version !== 1 || !Array.isArray(plan.entry) || !Array.isArray(plan.changes)) return "";
  const safe = (items: unknown[]) => items.slice(0, 1000).flatMap(item => {
    const claim = readPlannedClaim(item);
    return claim && record(item) && typeof item.eventID === "string" && /^E\d+$/.test(item.eventID) &&
      typeof item.evidence === "string" && item.evidence.length <= 800
      ? [{ ...claim, eventID: item.eventID, evidence: item.evidence }] : [];
  });
  const entry = safe(plan.entry), changes = safe(plan.changes);
  if (!entry.length && !changes.length) return "";
  return "## Planned continuity (not established prose canon)\n" +
    "Actual prior prose and canonical Project State take precedence over this plan. Do not assume prior planned facts happened unless established; use current-section changes only at their scheduled narrative event, never prematurely. Do not reveal writer-only knowledge to characters before they acquire it.\n" +
    JSON.stringify({ plannedEntry: entry, scheduledChanges: changes });
}
