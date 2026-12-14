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
export type RejectedMovement = { id: string; sectionID: string; eventID: string; event: string; change: string; reason: string; sourceAnchor?: string };
export type CoreContinuityIssue = { eventID: string; evidence: string; earlierEventID: string; earlierEvidence: string; reason: string };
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
  readonly rejected: RejectedMovement[] = [];
  readonly accepted: Array<{id:string;sectionID:string;eventID:string;event:string;change:string}> = [];
  readonly normalizedOrder: Array<{id:string;sectionID:string;eventID:string}> = [];
  readonly shortfalls: Array<{ sectionID: string; expected: number; actual: number }> = [];
  checked = 0;
  unchecked = 0;
  constructor(readonly events: NarrativeEvent[], readonly planned: PlannedFact[]) {}
  clone() {
    const copy = new PlannedContinuityTracker(this.events, this.planned);
    copy.supporting.push(...this.supporting);
    copy.issues.push(...this.issues);
    copy.rejected.push(...this.rejected);
    copy.accepted.push(...this.accepted);
    copy.normalizedOrder.push(...this.normalizedOrder);
    copy.shortfalls.push(...this.shortfalls);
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
      if (!c) { this.unchecked++; continue; } // optional metadata must not discard prose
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
        { this.unchecked++; continue; } // ignore unsupported metadata, preserve narrative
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
  reject(id: string, sectionID: string, eventID: string, event: string, change: string, reason: string, sourceAnchor?: string) {
    this.rejected.push({ id, sectionID, eventID, event, change, reason, ...(sourceAnchor !== undefined ? {sourceAnchor} : {}) });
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

// Ground the report in two exact source excerpts. An unsupported model
// allegation is not a correction target; it cannot modify the creative work.
export function readCoreContinuityIssues(raw: unknown, events: NarrativeEvent[]): CoreContinuityIssue[] {
  if (!Array.isArray(raw)) return [];
  const order = new Map(events.map((e,i) => [e.id,i]));
  const seen = new Set<string>();
  return raw.slice(0, 12).flatMap(x => {
    if (!record(x) || typeof x.eventID !== "string" || typeof x.earlierEventID !== "string" ||
      !factOK(x.evidence) || !factOK(x.earlierEvidence) || !factOK(x.reason)) return [];
    const i = order.get(x.eventID), j = order.get(x.earlierEventID);
    if (i == null || j == null || j >= i || !events[i].event.includes(x.evidence) ||
      ![events[j].event,events[j].change].some(s => s.includes(x.earlierEvidence as string))) return [];
    if (seen.has(x.eventID)) return [];
    seen.add(x.eventID);
    return [{eventID:x.eventID,evidence:x.evidence,earlierEventID:x.earlierEventID,earlierEvidence:x.earlierEvidence,reason:x.reason}];
  });
}
export type SupportingReplacement = { beforeEventID: string; event: string; change: string; claims: PlannedClaim[]; stateChanges: [] };
export function readSupportingReplacements(raw: unknown, rejected: RejectedMovement[], used: Set<string>): Map<string, SupportingReplacement> {
  const result = new Map<string, SupportingReplacement>();
  if (!Array.isArray(raw)) return result;
  const targets = new Map(rejected.map(x => [x.id,x]));
  const keys = new Set(used);
  for (const x of raw.slice(0, 24)) {
    if (!record(x) || typeof x.id !== "string" || result.has(x.id)) continue;
    const target = targets.get(x.id);
    if (!target || x.beforeEventID !== target.eventID || !factOK(x.event) || !factOK(x.change) ||
      !Array.isArray(x.claims) || !Array.isArray(x.stateChanges) || x.stateChanges.length !== 0) continue;
    const claims = x.claims.map(readPlannedClaim);
    if (claims.some(c => !c)) continue;
    const key = norm(x.event);
    if (keys.has(key)) continue;
    keys.add(key);
    result.set(x.id,{beforeEventID:target.eventID,event:x.event,change:x.change,claims:claims as PlannedClaim[],stateChanges:[]});
  }
  return result;
}
// Core corrections are limited to a quoted short phrase in a reported event.
// Never modify the resulting change, event ID, ordering or extracted evidence.
// The original artifact remains immutable and checkpointed for provenance.
export function applyCoreContinuityPatches(raw: unknown, events: NarrativeEvent[], facts: PlannedFact[], issues: CoreContinuityIssue[]): NarrativeEvent[] {
  if (!Array.isArray(raw)) return events;
  const targets = new Map(issues.map(x => [x.eventID,x]));
  const patches = new Map<string,string>();
  for (const x of raw.slice(0,12)) {
    if (!record(x) || typeof x.eventID !== "string" || patches.has(x.eventID) ||
      typeof x.oldText !== "string" || typeof x.newText !== "string" || !x.newText.trim() ||
      x.oldText.length > 160 || x.newText.length > 160 || /[\n\r|]/.test(x.newText)) continue;
    const target = targets.get(x.eventID);
    const event = events.find(e => e.id === x.eventID);
    if (!target || !event || target.evidence !== x.oldText || x.oldText === x.newText ||
      event.event.split(x.oldText).length !== 2) continue;
    const updated = event.event.replace(x.oldText,x.newText);
    if (facts.some(f => f.eventID === event.id && ![updated,event.change].some(s => s.includes(f.evidence)))) continue;
    if (events.some(e => e.id !== event.id && norm(e.event) === norm(updated))) continue;
    patches.set(event.id,updated);
  }
  return events.map(e => patches.has(e.id) ? {...e,event:patches.get(e.id)!} : e);
}


// The admission marker is NOT evidence that a provider was called. The
// billing allocator writes a physical attempt before dispatch. Once that
// row exists, dispatch is ambiguous until a settled artifact is verified;
// never buy another correction to resolve that ambiguity.
export type CorrectionAttempt = { attempt_key?: string; status?: string; usage_event_id?: string|null; settled_charge_credits?: number|string|null; ledger_id?: string|null };
export type CorrectionDisposition = "dispatch" | "reuse" | "charged_without_artifact" | "reconciliation_pending" | "unavailable";
export function correctionDisposition(attempt: CorrectionAttempt|null, verifiedArtifact: boolean, lookupFailed: boolean, previousUnavailable: boolean): CorrectionDisposition {
  if (lookupFailed) return "reconciliation_pending";
  if (!attempt) return verifiedArtifact ? "reconciliation_pending" : previousUnavailable ? "unavailable" : "dispatch";
  const charged = !!attempt.usage_event_id || !!attempt.ledger_id || Number(attempt.settled_charge_credits ?? 0)>0;
  if (attempt.status === "settled" && verifiedArtifact) return "reuse";
  if (charged || attempt.status === "settled") return "charged_without_artifact";
  if (attempt.status === "provider_failed" && !verifiedArtifact) return "unavailable";
  return "reconciliation_pending";
}
export async function readCorrectionAttempt(db:any,userID:string,runID:string,action:string): Promise<{attempt:CorrectionAttempt|null;lookupFailed:boolean}> {
  try {
    // maybeSingle also fails closed if multiple physical attempts exist.
    const result=await db.from("generation_provider_attempts")
      .select("attempt_key,status,usage_event_id,ledger_id,settled_charge_credits")
      .eq("feature_run_id",runID).eq("user_id",userID).eq("purpose","outline-suggestion")
      .eq("action",action).eq("logical_stage_key",runID+":"+action).maybeSingle();
    return {attempt:result?.data??null,lookupFailed:!result||!!result.error};
  } catch (_) { return {attempt:null,lookupFailed:true}; }
}
