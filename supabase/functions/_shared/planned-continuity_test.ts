import { assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { PlannedContinuityTracker, plannedContextFromReceipt, readPlannedFacts, readCoreContinuityIssues, applyCoreContinuityPatches, readSupportingReplacements, correctionDisposition, readCorrectionAttempt } from "./planned-continuity.ts";

const events = [
  {id:"E001",event:"Helen meets Ink.",change:"They negotiate."},
  {id:"E002",event:"The cabal burns Helen's hands.",change:"Helen cannot hold glass."},
  {id:"E003",event:"Helen wraps her hands.",change:"She needs help."},
];
const ref = "character:helen:injuries:hands";
const facts = readPlannedFacts([{eventID:"E002",reference:ref,fact:"burned",evidence:"burns Helen's hands"}],events);
Deno.test("future injury is unavailable before the locked event and available after", () => {
  const t = new PlannedContinuityTracker(events,facts);
  const m = {event:"Helen wraps her burns",change:"Pain increases",claims:[{reference:ref,fact:"burned"}],stateChanges:[]};
  assertEquals(t.inspect("E002",m),false);
  assertEquals(t.issues[0].reason,"premature future state");
  assertEquals(t.inspect("E003",m),true);
  assertEquals(t.inspect("E003",{...m,claims:[{reference:ref,fact:"uninjured"}]}),false);
});
Deno.test("supporting movements cannot mutate a locked future state; new grounded facts propagate", () => {
  const t = new PlannedContinuityTracker(events,facts);
  assertEquals(t.inspect("E001",{event:"Helen burns her hands.",change:"She hurts.",claims:[],stateChanges:[{reference:ref,fact:"burned",evidence:"burns her hands"}]}),false);
  assertEquals(t.inspect("E001",{event:"Ink gives Helen a key.",change:"She has access.",claims:[],stateChanges:[{reference:"object:key:custody",fact:"Helen",evidence:"gives Helen a key"}]}),true);
  assertEquals(t.before("E003").map(f=>f.fact),["Helen","burned"]);
  assertEquals(t.clone().before("E003"),t.before("E003"));
  assertEquals(t.inspect("E003",{repeatsEventID:"E001"}),false);
});
Deno.test("facts must have exact evidence and valid source ID", () => {
  assertEquals(readPlannedFacts([{eventID:"E001",reference:ref,fact:"burned",evidence:"burns Helen's hands"}],events),[]);
});
Deno.test("planned prose handoff requires exact current accepted content", () => {
  const section={id:"abc",core_summary:"core",expanded_summary:"expanded"};
  const receipt={sections:[{id:"ABC",coreSummary:"core",expandedSummary:"expanded",plannedContinuity:{version:1,entry:[],changes:facts}}]};
  assertStringIncludes(plannedContextFromReceipt(section,receipt),"not established prose canon");
  assertEquals(plannedContextFromReceipt({...section,expanded_summary:"edited"},receipt),"");
});

Deno.test("core correction is evidence-bound and preserves locked outcomes", () => {
  const source=[...events,{id:"E004",event:"Helen uses her uninjured hands to open the gate.",change:"The gate opens."}];
  const issues=readCoreContinuityIssues([{eventID:"E004",evidence:"her uninjured hands",earlierEventID:"E002",earlierEvidence:"burns Helen's hands",reason:"injury contradicted"}],source);
  assertEquals(issues.length,1);
  const patched=applyCoreContinuityPatches([{eventID:"E004",oldText:"her uninjured hands",newText:"her bandaged hands"}],source,facts,issues);
  assertEquals(patched[3].event,"Helen uses her bandaged hands to open the gate.");
  assertEquals(patched[3].change,source[3].change);
  assertEquals(source[3].event,"Helen uses her uninjured hands to open the gate.");
  assertEquals(applyCoreContinuityPatches([{eventID:"E001",oldText:"Helen",newText:"Ink"}],source,facts,issues),source);
});
Deno.test("correction only replaces reported movement at its original anchor", () => {
  const rejected=[{id:"s1:0",sectionID:"s1",eventID:"E001",event:"Helen wraps burns.",change:"She hurts.",reason:"premature future state"}];
  const valid={id:"s1:0",beforeEventID:"E001",event:"Helen checks the doorway.",change:"She identifies an escape route.",claims:[],stateChanges:[]};
  const replacements=readSupportingReplacements([ {...valid,id:"unrelated"}, {...valid,beforeEventID:"E002"}, {...valid,stateChanges:[{reference:ref,fact:"burned"}]}, valid ],rejected,new Set());
  assertEquals(replacements.size,1);
  assertEquals(replacements.get("s1:0")?.event,valid.event);
  assertEquals(readSupportingReplacements([valid],rejected,new Set([valid.event.toLowerCase()])).size,0);
});
Deno.test("invalid optional metadata does not discard a supporting movement", () => {
  const t=new PlannedContinuityTracker(events,facts);
  assertEquals(t.inspect("E001",{event:"Helen looks for Ink.",change:"She finds a clue.",claims:[{reference:"INVALID"}],stateChanges:[{reference:"object:key:custody",fact:"Helen",evidence:"fabricated"}]}),true);
  assertEquals(t.supporting.length,0);
  assertEquals(t.unchecked,2);
});

Deno.test("correction admission is not dispatch: physical ledger controls resume",()=>{
  assertEquals(correctionDisposition(null,false,false,false),"dispatch");
  assertEquals(correctionDisposition(null,false,false,true),"unavailable");
  assertEquals(correctionDisposition({status:"started"},false,false,false),"reconciliation_pending");
  assertEquals(correctionDisposition({status:"settlement_failed"},true,false,false),"reconciliation_pending");
  assertEquals(correctionDisposition({status:"settled",usage_event_id:"usage"},false,false,false),"charged_without_artifact");
  assertEquals(correctionDisposition({status:"feature_persistence_failed",settled_charge_credits:1},false,false,false),"charged_without_artifact");
  assertEquals(correctionDisposition({status:"settled",usage_event_id:"usage"},true,false,false),"reuse");
  assertEquals(correctionDisposition({status:"settled"},true,true,false),"reconciliation_pending");
});
Deno.test("correction attempt lookup is scoped to owner, run and logical stage; ambiguity fails closed",async()=>{
  const filters:Record<string,unknown>={};
  const q={select(){return q;},eq(key:string,value:unknown){filters[key]=value;return q;},async maybeSingle(){return {data:null,error:{message:"ambiguous rows"}};}};
  const result=await readCorrectionAttempt({from(table:string){assertEquals(table,"generation_provider_attempts");return q;}},"owner","run","correction");
  assertEquals(filters,{feature_run_id:"run",user_id:"owner",purpose:"outline-suggestion",action:"correction",logical_stage_key:"run:correction"});
  assertEquals(result.lookupFailed,true);
});
