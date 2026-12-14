import XCTest
import SwiftData
@testable import CathedralOSApp

// MARK: - OutlineSuggestionRecoveryTests
//
// PR 6 — recover suggestions by exact planning identity.
//
// These tests prove that the deterministic idempotency key produced by
// OutlineSuggestionService distinguishes between suggestion requests that
// differ in any of the inputs that contribute to the recovery fingerprint:
// recipe content, arc beats, existing section contracts, and hint. A stale
// completed run whose request fingerprint differs from the current request
// must NOT be surfaced by Resume Suggestions.
//
// `loadRecoverableSuggestions()` (in OutlineSectionsRegionView) builds the
// current request, derives its idempotency key, and calls
// `findRun(projectID:localUUID, idempotencyKey:currentKey)`. If the key
// changes whenever the user edits the recipe, changes the arc, or modifies
// existing sections, the server-side findRun will not return the stale
// completed run — which is exactly the behavior PR 6 requires.

final class OutlineSuggestionRecoveryTests: XCTestCase {

    func testStoryShapePreflightErrorsDoNotReconnectToANonexistentJob() {
        for (status, code, message) in [
            (409, "story_shape_not_synced", "Story Shape is not synced."),
            (503, "story_shape_lookup_unavailable", "Could not verify Story Shape.")
        ] {
            let data = Data("{\"errorCode\":\"\(code)\"}".utf8)
            let error = OutlineSuggestionService.errorFromResponse(statusCode: status, data: data)
            XCTAssertFalse(OutlineSuggestionService.isReconnectable(error), code)
            XCTAssertTrue(error.localizedDescription.hasPrefix(message), code)
            XCTAssertTrue(error.localizedDescription.contains("No credits were charged."), code)
        }
        XCTAssertTrue(OutlineSuggestionService.isReconnectable(.serverError(statusCode: 503)),
                      "A generic 503 can hide an existing job and must remain reconnectable.")
    }

    @MainActor
    func testCreditPauseWithNoPriorDebitIsResumable() throws {
        let json = #"{"run_id":"paused-run","status":"paused_insufficient_credits","errorCode":"insufficient_credits","creditCostCharged":0,"suggestions":[],"planningState":{"nextAction":"outline-suggestions"}}"#
        let job = try JSONDecoder().decode(OutlineSuggestionJob.self, from: Data(json.utf8))
        XCTAssertTrue(DataDurabilityCoordinator.hasRecoverableSuggestionCheckpoint(job))
        XCTAssertFalse(DataDurabilityCoordinator.hasPaidSavedSuggestionWork(job))
    }

    // MARK: - Fixtures

    private func makeRequest(
        recipeSummary: String = "Monsters kill humans",
        characterName: String = "Douche",
        beatID: String = "beat-1",
        beatDescription: String = "Establish the world.",
        existingSectionTitle: String? = nil,
        existingSectionSummary: String = "Prior context.",
        hint: String? = nil,
        outlineID: UUID? = UUID(uuidString: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
        projectLineageID: UUID? = UUID(uuidString: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"),
        requestedFormat: String? = "novel"
    ) -> OutlineSuggestionRequest {
        let projectPayload = PromptPackExportPayload.ProjectPayload(
            id: UUID(uuidString: "00000000-0000-0000-0000-000000000001")!,
            name: "Douche",
            summary: recipeSummary
        )
        let characterPayload = PromptPackExportPayload.CharacterPayload(
            id: fixtureUUID(21),
            name: characterName,
            roles: [],
            goals: [],
            fears: []
        )
        let recipePayload = PromptPackExportPayload(
            schema: "cathedralos.story_packet",
            version: 1,
            project: projectPayload,
            setting: PromptPackExportPayload.SettingPayload(included: false),
            selectedCharacters: [characterPayload],
            selectedStorySpark: nil,
            selectedAftertaste: nil,
            selectedRelationships: [],
            selectedThemeQuestions: [],
            selectedMotifs: [],
            promptPack: PromptPackExportPayload.PromptPackPayload(
                id: fixtureUUID(11),
                name: "Sparse recipe",
                notes: "",
                instructionBias: ""
            )
        )
        let beatPayload = BeatBlob(
            id: beatID,
            role: "opening",
            label: "Opening Image",
            description: beatDescription
        )
        let arcPayload = ArcTemplateBlob(
            id: "save-the-cat",
            name: "Save the Cat!",
            description: nil,
            beats: [beatPayload]
        )
        let existingSection: ExistingSectionBlob? = existingSectionTitle.map { title in
            ExistingSectionBlob(
                title: title,
                summary: existingSectionSummary,
                container: "Scene",
                pov: "Third Person",
                terminalBeat: "Resolution",
                entryState: nil,
                dramaticEvent: nil,
                resultingChange: nil,
                terminalState: nil,
                storyArcBeatID: beatID,
                recipeRequirementIDs: ["R1"]
            )
        }
        return OutlineSuggestionRequest(
            recipe: recipePayload,
            arcTemplate: arcPayload,
            hint: hint,
            existingSections: existingSection.map { [$0] },
            idempotencyKey: "",
            outline_id: outlineID,
            project_lineage_id: projectLineageID,
            requestedFormat: requestedFormat
        )
    }

    /// Keep wire-string fixtures separate from typed model identifiers.
    private func modelUUID(_ value: Int) throws -> UUID {
        try XCTUnwrap(UUID(uuidString: fixtureUUID(value)))
    }

    private func key(for request: OutlineSuggestionRequest) -> String {
        OutlineSuggestionService.idempotencyKey(for: request)
    }

    // MARK: - Explicit fresh generation identity

    func testExplicitFreshGenerationChangesIdempotencyKey() {
        let request = makeRequest()
        let generationA = UUID(uuidString: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")!
        let generationB = UUID(uuidString: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")!

        XCTAssertNotEqual(
            OutlineSuggestionService.idempotencyKey(for: request, generationID: generationA),
            OutlineSuggestionService.idempotencyKey(for: request, generationID: generationB),
            "A deliberate Delete All generation must not reuse a prior completed run"
        )
    }

    func testLegacyRequestKeyDiffersFromExplicitFreshGenerationKey() {
        let request = makeRequest()
        let generationID = UUID(uuidString: "dddddddd-dddd-4ddd-8ddd-dddddddddddd")!

        XCTAssertNotEqual(
            OutlineSuggestionService.idempotencyKey(for: request),
            OutlineSuggestionService.idempotencyKey(for: request, generationID: generationID),
            "An explicit Suggest tap must escape a legacy completed run when no generation marker existed"
        )
    }

    func testSameFreshGenerationRemainsIdempotent() {
        let request = makeRequest()
        let generationID = UUID(uuidString: "cccccccc-cccc-4ccc-8ccc-cccccccccccc")!

        XCTAssertEqual(
            OutlineSuggestionService.idempotencyKey(for: request, generationID: generationID),
            OutlineSuggestionService.idempotencyKey(for: request, generationID: generationID),
            "Reconnects and retries within one deliberate generation must reuse the same run"
        )
    }

    func testFreshWireRequestChecksRealArcWithoutChangingReconnectIdentity() throws {
        let identity = makeRequest().withModelID("grok-4.3").withReasoningEffort("high")
        let generation = try modelUUID(51)
        let arc = try modelUUID(52)
        let fresh = identity.forNewGeneration(generation, syncedStoryArcID: arc)
        let data = try JSONEncoder().encode(fresh)
        let decoded = try JSONDecoder().decode(OutlineSuggestionRequest.self, from: data)
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let before = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(identity)) as? [String: Any])

        XCTAssertNil(before["story_arc_id"], "Legacy receipts and estimates must still omit the fresh-only field")
        XCTAssertEqual(payload["story_arc_id"] as? String, arc.uuidString)
        XCTAssertEqual(decoded.story_arc_id, arc)
        XCTAssertEqual(decoded.modelID, "grok-4.3")
        XCTAssertEqual(decoded.reasoningEffort, "high")
        XCTAssertEqual(decoded.idempotencyKey, OutlineSuggestionService.idempotencyKey(for: identity, generationID: generation))
        XCTAssertNotEqual(decoded.story_arc_id?.uuidString, identity.arcTemplate.id)
    }

    func testLineageFallbackCannotSurfaceDifferentProjectOutlineRecipeOrGeneration() throws {
        let identity = makeRequest().withModelID("grok-4.3")
        let currentGeneration = try modelUUID(51)
        let oldRequest = identity.forNewGeneration(currentGeneration, syncedStoryArcID: try modelUUID(52))
        let oldJob = OutlineSuggestionJob(
            runID: fixtureUUID(53), status: "failed", suggestions: [], warnings: nil,
            error: nil, errorCode: "provider_outage", sourceRecipe: oldRequest.recipe, creditCostCharged: 4,
            remainingCredits: nil, diagnostics: nil, planningState: nil, attemptCount: nil,
            updatedAt: nil, leaseExpiresAt: nil, request: oldRequest, idempotencyKey: oldRequest.idempotencyKey
        )
        let project = identity.recipe.project.id
        let lineage = try XCTUnwrap(identity.project_lineage_id)
        let outline = try XCTUnwrap(identity.outline_id)
        let recipe = identity.recipe.promptPack.id
        let same = OutlineSuggestionService.idempotencyKey(for: identity, generationID: currentGeneration)
        let afterDelete = OutlineSuggestionService.idempotencyKey(for: identity, generationID: try modelUUID(54))
        XCTAssertTrue(oldJob.matchesRecoverableIdentity(projectID: project, lineageID: lineage, outlineID: outline, recipeID: recipe, currentRequestKey: same))
        XCTAssertFalse(oldJob.matchesRecoverableIdentity(projectID: project, lineageID: lineage, outlineID: outline, recipeID: recipe, currentRequestKey: afterDelete))
        XCTAssertFalse(oldJob.matchesRecoverableIdentity(projectID: try modelUUID(55), lineageID: lineage, outlineID: outline, recipeID: recipe, currentRequestKey: same))
        XCTAssertFalse(oldJob.matchesRecoverableIdentity(projectID: project, lineageID: try modelUUID(56), outlineID: outline, recipeID: recipe, currentRequestKey: same))
        XCTAssertFalse(oldJob.matchesRecoverableIdentity(projectID: project, lineageID: lineage, outlineID: try modelUUID(57), recipeID: recipe, currentRequestKey: same))
        XCTAssertFalse(oldJob.matchesRecoverableIdentity(projectID: project, lineageID: lineage, outlineID: outline, recipeID: try modelUUID(58), currentRequestKey: same))
    }

    func testColdAcceptanceReceiptDecodesScopeAndDeletionGap() throws {
        let outlineID = try modelUUID(58)
        let sectionID = try modelUUID(59)
        let revision = try modelUUID(60)
        let json = try JSONSerialization.data(withJSONObject: [
            "accepted": true, "status": "completed", "outline_id": outlineID.uuidString,
            "accepted_section_ids": [sectionID.uuidString], "accepted_section_content": [],
            "acceptance_revision": revision.uuidString
        ])
        let receipt = try JSONDecoder().decode(SuggestionAcceptanceLookup.self, from: json)
        XCTAssertTrue(receipt.accepted)
        XCTAssertEqual(receipt.outlineID, outlineID)
        XCTAssertEqual(receipt.acceptanceRevision, revision)
        XCTAssertEqual(receipt.acceptedSectionIDs, [sectionID])
        XCTAssertEqual(receipt.acceptedSectionContent?.count, 0)
        let legacy = try JSONDecoder().decode(SuggestionAcceptanceLookup.self, from: Data(#"{"accepted":true}"#.utf8))
        XCTAssertTrue(legacy.accepted)
        XCTAssertNil(legacy.acceptedSectionIDs)
    }

    // MARK: - Same request → same key

    func testSameRequestProducesSameIdempotencyKey() {
        let a = makeRequest()
        let b = makeRequest()
        XCTAssertEqual(key(for: a), key(for: b),
            "Two structurally identical requests must hash to the same idempotency key")
    }

    // MARK: - Recipe content changes → different key (same PromptPack UUID)

    func testRecipeSummaryChangeProducesDifferentKey() {
        let a = makeRequest(recipeSummary: "Monsters kill humans")
        let b = makeRequest(recipeSummary: "Robots learn to love")
        XCTAssertNotEqual(key(for: a), key(for: b),
            "Editing the recipe summary under the same PromptPack UUID must change the key, blocking stale resume")
    }

    func testCharacterNameChangeProducesDifferentKey() {
        let a = makeRequest(characterName: "Douche")
        let b = makeRequest(characterName: "Sandra")
        XCTAssertNotEqual(key(for: a), key(for: b),
            "Editing a selected character's name must change the key")
    }

    // MARK: - Arc beat changes → different key

    func testArcBeatDescriptionChangeProducesDifferentKey() {
        let a = makeRequest(beatDescription: "Establish the world.")
        let b = makeRequest(beatDescription: "Establish a quiet seaside town.")
        XCTAssertNotEqual(key(for: a), key(for: b),
            "Editing an arc beat's description must change the key, blocking stale resume after arc edits")
    }

    func testArcBeatIDChangeProducesDifferentKey() {
        let a = makeRequest(beatID: "beat-1")
        let b = makeRequest(beatID: "beat-2")
        XCTAssertNotEqual(key(for: a), key(for: b),
            "Replacing an arc beat (different beat ID) must change the key")
    }

    // MARK: - Existing section contract changes → different key

    func testAddingExistingSectionProducesDifferentKey() {
        let a = makeRequest(existingSectionTitle: nil)
        let b = makeRequest(existingSectionTitle: "Prior scene")
        XCTAssertNotEqual(key(for: a), key(for: b),
            "Adding a new existing section must change the key, blocking stale resume after outline edits")
    }

    func testExistingSectionSummaryChangeProducesDifferentKey() {
        let a = makeRequest(existingSectionTitle: "Prior scene", existingSectionSummary: "Prior context.")
        let b = makeRequest(existingSectionTitle: "Prior scene", existingSectionSummary: "Completely different context.")
        XCTAssertNotEqual(key(for: a), key(for: b),
            "Editing an existing section's summary must change the key")
    }

    // MARK: - Hint changes → different key

    func testHintChangeProducesDifferentKey() {
        let a = makeRequest(hint: nil)
        let b = makeRequest(hint: "Lean into noir atmosphere")
        XCTAssertNotEqual(key(for: a), key(for: b),
            "Changing the user-provided hint must change the key")
    }

    // MARK: - Key format guard

    func testIdempotencyKeyHasSuggestionPrefix() {
        let k = key(for: makeRequest())
        XCTAssertTrue(k.hasPrefix("suggestion-"),
            "Idempotency key must be prefixed with 'suggestion-' so server-side scopes are unambiguous")
        // SHA-256 hex = 64 chars after the prefix.
        XCTAssertEqual(k.count, "suggestion-".count + 64,
            "Idempotency key body must be a 64-char SHA-256 hex digest")
    }

    // MARK: - PR 4 identity (post-rebase): outline/lineage/format feed the hash

    func testOutlineIDChangeProducesDifferentKey() {
        let a = makeRequest(outlineID: UUID(uuidString: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))
        let b = makeRequest(outlineID: UUID(uuidString: "99999999-9999-4999-8999-999999999999"))
        XCTAssertNotEqual(key(for: a), key(for: b),
            "Different outline_id must produce a different idempotency key so a stale Outline reference is blocked from exact-match resume")
    }

    func testProjectLineageIDChangeProducesDifferentKey() {
        let a = makeRequest(projectLineageID: UUID(uuidString: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"))
        let b = makeRequest(projectLineageID: UUID(uuidString: "88888888-8888-4888-8888-888888888888"))
        XCTAssertNotEqual(key(for: a), key(for: b),
            "Different project_lineage_id must produce a different idempotency key so lineage drift (delete + restore from backup) blocks resume")
    }

    func testRequestedFormatChangeProducesDifferentKey() {
        let a = makeRequest(requestedFormat: "novel")
        let b = makeRequest(requestedFormat: "shortStory")
        XCTAssertNotEqual(key(for: a), key(for: b),
            "Different requestedFormat must produce a different idempotency key so the server cannot bill a 'novel' run against a request scoped to a shorter format")
    }

    func testNilOutlineIDDiffersFromNonNil() {
        let a = makeRequest(outlineID: nil)
        let b = makeRequest(outlineID: UUID(uuidString: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))
        XCTAssertNotEqual(key(for: a), key(for: b),
            "nil outline_id (legacy caller path) must hash differently from a populated outline_id so legacy callers cannot collide with the new contract")
    }
}


/// Regression for opening a blank outline in a recovered project library.
final class OutlineScreenLocalRecordsTests: XCTestCase {
    @MainActor
    func testEmptyRecoveredOutlineDoesNotFetchAnyOutputs() throws {
        try withRecoveredStore { context in
            let project = StoryProject(name: "Recovered fixture")
            let active = Outline(name: "Empty but valid outline")
            let recipe = PromptPack(name: "Saved recipe")
            context.insert(project)
            context.insert(active)
            context.insert(recipe)
            active.project = project
            recipe.project = project

            // Other stories' output and section rows must not be fetched to
            // open this empty outline.
            for index in 0..<7 {
                let otherProject = StoryProject(name: "Other project \(index)")
                let otherOutline = Outline(name: "Other outline")
                let otherSection = OutlineSection(position: 0)
                context.insert(otherProject)
                context.insert(otherOutline)
                context.insert(otherSection)
                otherOutline.project = otherProject
                otherSection.outline = otherOutline
                for outputIndex in 0..<10 {
                    let output = GenerationOutput(title: "Other revision \(outputIndex)")
                    context.insert(output)
                    output.project = otherProject
                    output.outlineSectionID = otherSection.id
                }
            }
            try context.save()

            XCTAssertEqual(RecipeSelectionService().resolve(for: project).selectedRecipe?.id, recipe.id)
            let reopened = ModelContext(context.container)
            let rows = try OutlineScreenLocalRecords.sections(in: reopened, outlineID: active.id)
            XCTAssertTrue(rows.isEmpty)
            XCTAssertTrue(try OutlineScreenLocalRecords.outputs(in: reopened, visibleSectionIDs: rows.map(\.id)).isEmpty)
            let outputs = OutlineScreenLocalRecords.groupOutputs(visibleSectionIDs: rows.map(\.id)) { _ in
                XCTFail("Opening a project without sections queried unrelated generated prose")
                return []
            }
            XCTAssertTrue(outputs.isEmpty)
        }
    }

    @MainActor
    func testVisibleChaptersKeepOnlyTheirOwnOutputRevisions() throws {
        try withRecoveredStore { context in
            let outline = Outline()
            let otherOutline = Outline()
            context.insert(outline)
            context.insert(otherOutline)

            let top = OutlineSection(position: 3)
            let earlierTop = OutlineSection(position: 1)
            let child = OutlineSection(position: 0)
            let deleted = OutlineSection(position: 4)
            let unrelated = OutlineSection(position: 0)
            for section in [top, earlierTop, child, deleted, unrelated] { context.insert(section) }
            for section in [top, earlierTop, child, deleted] { section.outline = outline }
            child.parent = top
            deleted.status = "deleted"
            unrelated.outline = otherOutline

            let older = GenerationOutput(title: "Earlier revision")
            let newest = GenerationOutput(title: "Latest revision")
            let other = GenerationOutput(title: "Unrelated")
            let orphan = GenerationOutput(title: "Legacy unlinked output")
            for output in [older, newest, other, orphan] { context.insert(output) }
            older.outlineSectionID = top.id
            older.createdAt = Date(timeIntervalSince1970: 1)
            newest.outlineSectionID = top.id
            newest.createdAt = Date(timeIntervalSince1970: 2)
            other.outlineSectionID = unrelated.id
            try context.save()

            let reopened = ModelContext(context.container)
            let rows = try OutlineScreenLocalRecords.sections(in: reopened, outlineID: outline.id)
            XCTAssertEqual(rows.map(\.id), [earlierTop.id, top.id])
            let outputs = try OutlineScreenLocalRecords.outputs(in: reopened, visibleSectionIDs: rows.map(\.id))
            XCTAssertEqual(Set(outputs.keys), Set([top.id]))
            XCTAssertEqual(outputs[top.id]?.map(\.id), [newest.id, older.id])
        }
    }

    @MainActor
    private func withRecoveredStore(_ run: (ModelContext) throws -> Void) throws {
        let fileManager = FileManager.default
        let dir = fileManager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fileManager.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? fileManager.removeItem(at: dir) }
        let url = dir.appendingPathComponent("RecoveredFixture.sqlite")
        let schema = Schema([StoryProject.self, PromptPack.self, Outline.self, OutlineSection.self, GenerationOutput.self])
        let container = try ModelContainer(for: schema, configurations: ModelConfiguration(url: url))
        try run(ModelContext(container))
    }
}
