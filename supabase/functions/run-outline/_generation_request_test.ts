import {
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  buildFutureOutlineContext,
  buildGenerateStoryRequest,
} from "./_generation_request.ts";

Deno.test("future outline context: is ordered, bounded to eight, and excludes the current section", () => {
  const sections = Array.from({ length: 11 }, (_, index) => ({
    id: `s${index}`,
    position: index,
    title: `Section ${index}`,
    dramatic_event: `Event ${index}`,
    resulting_change: `Change ${index}`,
    terminal_state: `State ${index}`,
  }));
  const context = buildFutureOutlineContext(sections[1], sections);
  assertEquals((context.match(/^- Section /gm) ?? []).length, 8);
  assertEquals(context.includes("- Section 1"), false);
  assertStringIncludes(context, "- Section 2");
  assertStringIncludes(context, "- Section 9");
  assertEquals(context.includes("- Section 10"), false);
});

Deno.test("generation request: Run All future context is forwarded to generate-story", () => {
  const request = buildGenerateStoryRequest({
    snapshot: {
      project: { name: "Test" },
      promptPacks: [{ id: "pack-1", name: "Pack", prompts: [] }],
    },
    futureOutlineContext: "## Future Outline Obligations\n- Later",
    section: {
      id: "section-1",
      title: "Current",
      summary: "Current summary",
      container: "scene",
      pov: "thirdPersonLimited",
      terminal_beat: null,
    },
    projectId: "project-1",
    projectLineageID: "lineage-123",
    lengthMode: "short",
  });
  assertEquals(request.projectLineageID, "lineage-123");
  assertEquals(
    request.futureOutlineContext,
    "## Future Outline Obligations\n- Later",
  );
});

Deno.test("generation request forwards both binding core and expanded prose material", () => {
  const request = buildGenerateStoryRequest({
    snapshot: { project: { name: "Test" }, promptPacks: [{ id: "pack-1", name: "Pack" }] },
    section: {
      id: "section-1", title: "Current", summary: "Expanded fallback",
      core_summary: "Binding event and resulting change.",
      expanded_summary: "All supporting events to dramatize in order.",
      container: "scene", pov: "thirdPersonLimited", terminal_beat: null,
    },
    projectId: "project-1", lengthMode: "short",
  });
  assertEquals(request.sectionCoreSummary, "Binding event and resulting change.");
  assertEquals(request.sectionExpandedSummary, "All supporting events to dramatize in order.");
});

Deno.test("Run All generation request forwards frozen audience controls", () => {
  const request = buildGenerateStoryRequest({
    snapshot: { project: { name: "Mutable", contentRating: "all_ages" }, promptPacks: [{ id: "pack-1", name: "Pack" }] },
    frozenRecipe: { project: { id: "p", name: "Frozen", contentRating: "18_plus", intimacyRating: "explicit", readingLevel: "adult", audienceNotes: "FROZEN" }, promptPack: { id: "pack-1", name: "Pack" } },
    section: { id: "s", title: "S", summary: "S", container: "scene", pov: "thirdPersonLimited", terminal_beat: null },
    projectId: "p",
    lengthMode: "short",
  });
  assertEquals(request.contentRating, "18_plus");
  assertEquals(request.intimacyRating, "explicit");
  assertEquals(request.audienceNotes, "FROZEN");
});
