import { assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { PlannedContinuityTracker, plannedContextFromReceipt, readPlannedFacts } from "./planned-continuity.ts";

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
