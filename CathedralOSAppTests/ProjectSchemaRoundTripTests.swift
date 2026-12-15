import XCTest
import SwiftData
@testable import CathedralOSApp

private func makeProjectSchemaTestContext() throws -> ModelContext {
    let schema = Schema([
        StoryProject.self,
        PromptPack.self,
        StoryArc.self,
        Outline.self,
        OutlineSection.self
    ])
    let configuration = ModelConfiguration(isStoredInMemoryOnly: true)
    let container = try ModelContainer(for: schema, configurations: [configuration])
    return ModelContext(container)
}

final class ProjectSchemaRoundTripTests: XCTestCase {

    func testExportAndImportRetainStableProjectLineage() throws {
        let original = StoryProject(name: "Lineage")
        let lineageID = try XCTUnwrap(original.lineageID)

        let context = try makeProjectSchemaTestContext()
        let payload = ProjectSchemaTemplateBuilder.build(project: original, modelContext: context)
        let restored = ProjectImportMapper.map(payload)

        XCTAssertEqual(payload.project.lineageID, lineageID.uuidString)
        XCTAssertEqual(restored.lineageID, lineageID)
    }

    @MainActor
    func testCreativeDirectionAndReaderAftertasteSurviveProjectSnapshotRestore() throws {
        let context = try makeProjectSchemaTestContext()
        let project = StoryProject(name: "Creative recipe")
        let pack = PromptPack(name: "Selected direction")
        let aftertaste = Aftertaste(label: "Sick")
        pack.creativeDirection = ["genre": "dark comedy", "vulgarity": "extreme", "violence": "low", "proseIntensity": "moderate", "canonicalFictionalFacts": "The moon is a machine"]
        aftertaste.readerReaction = "Astonishment"
        aftertaste.emotionalProfile = ["dark amusement", "disbelief"]
        aftertaste.endingCharacteristics = ["irreversible"]
        aftertaste.avoid = ["generic lesson"]
        pack.selectedAftertasteID = aftertaste.id
        project.promptPacks = [pack]
        project.aftertastes = [aftertaste]
        pack.project = project
        aftertaste.project = project
        context.insert(project)
        try context.save()
        let snapshot = ProjectSchemaTemplateBuilder.build(project: project, modelContext: context)
        let decoded = try JSONDecoder().decode(ProjectImportExportPayload.self, from: JSONEncoder().encode(snapshot))
        let restored = ProjectImportMapper.map(decoded)
        let restoredPack = try XCTUnwrap(restored.promptPacks.first)
        let restoredAftertaste = try XCTUnwrap(restored.aftertastes.first)
        XCTAssertEqual(restoredPack.creativeDirection, pack.creativeDirection)
        XCTAssertEqual(restoredPack.selectedAftertasteID, restoredAftertaste.id)
        XCTAssertEqual(restoredAftertaste.readerReaction, aftertaste.readerReaction)
        XCTAssertEqual(restoredAftertaste.emotionalProfile, aftertaste.emotionalProfile)
        XCTAssertEqual(restoredAftertaste.endingCharacteristics, aftertaste.endingCharacteristics)
        XCTAssertEqual(restoredAftertaste.avoid, aftertaste.avoid)
    }

    func testLegacyImportBackfillsLineageFromProjectID() throws {
        let projectID = UUID()
        let payload = ProjectImportExportPayload.makeForTesting(
            schema: "cathedralos.project_schema",
            version: 1,
            project: .init(
                id: projectID.uuidString,
                name: "Legacy",
                summary: "",
                notes: "",
                tags: []
            ),
            setting: nil,
            characters: [],
            storySparks: [],
            aftertastes: [],
            relationships: [],
            themeQuestions: [],
            motifs: [],
            storyArcs: [],
            outlines: [],
            promptPacks: []
        )

        XCTAssertEqual(ProjectImportMapper.map(payload).lineageID, projectID)
    }

    @MainActor
    func testSelectedLocalBackupCreatesIndependentCopyWithGroupedDraftSections() throws {
        let context = try makeProjectSchemaTestContext()
        let original = StoryProject(name: "Recovery Test Story")
        original.summary = "Newer edit that must remain untouched."
        let character = StoryCharacter(name: "Remap Me")
        let recipe = PromptPack(name: "Local recipe")
        recipe.selectedCharacterIDs = [character.id]
        original.characters = [character]
        original.promptPacks = [recipe]
        character.project = original
        recipe.project = original

        let arc = StoryArc()
        let beat = StoryArcBeat(position: 0, role: "opening", label: "Opening")
        arc.beats = [beat]
        beat.storyArc = arc
        original.storyArcs = [arc]
        arc.project = original

        let sourceOutline = Outline(name: "Local outline")
        sourceOutline.storyArcID = arc.id
        sourceOutline.acceptanceRevision = UUID()
        let chapter = OutlineSection(position: 0, title: "Chapter", summary: "Original chapter")
        let scene = OutlineSection(position: 0, title: "Scene", summary: "Original scene")
        scene.parent = chapter
        scene.storyArcBeatID = beat.id
        scene.coreSummary = "Original core"
        sourceOutline.sections = [chapter, scene]
        chapter.outline = sourceOutline
        scene.outline = sourceOutline
        original.outlines = [sourceOutline]
        sourceOutline.project = original

        context.insert(original)
        try context.save()

        let preRecoveryData = try JSONEncoder().encode(
            ProjectSchemaTemplateBuilder.build(project: original, modelContext: context)
        )
        original.summary = "Edit made after the backup"
        try context.save()

        let restored = try LocalBackupCatalog.restoreStoryCopy(
            from: preRecoveryData,
            into: context,
            pendingDeletions: []
        )

        XCTAssertEqual(try context.fetchCount(FetchDescriptor<StoryProject>()), 2)
        XCTAssertEqual(original.summary, "Edit made after the backup")
        XCTAssertEqual(restored.summary, "Newer edit that must remain untouched.")
        XCTAssertNotEqual(restored.id, original.id)
        XCTAssertNotEqual(restored.stableLineageID, original.stableLineageID)

        let restoredOutline = try XCTUnwrap(restored.outlines.first)
        let restoredScene = try XCTUnwrap(restoredOutline.sections.first { $0.title == "Scene" })
        let restoredChapter = try XCTUnwrap(restoredOutline.sections.first { $0.title == "Chapter" })
        let restoredArc = try XCTUnwrap(restored.storyArcs.first)
        let restoredCharacter = try XCTUnwrap(restored.characters.first)
        XCTAssertNotEqual(restoredOutline.id, sourceOutline.id)
        XCTAssertNil(restoredOutline.acceptanceRevision)
        XCTAssertNotEqual(restoredScene.id, scene.id)
        XCTAssertNotEqual(restoredChapter.id, chapter.id)
        XCTAssertEqual(restoredScene.parent?.id, restoredChapter.id)
        XCTAssertEqual(restoredScene.coreSummary, "Original core")
        XCTAssertEqual(restoredOutline.storyArcID, restoredArc.id)
        XCTAssertEqual(restoredScene.storyArcBeatID, restoredArc.beats.first?.id)
        XCTAssertNotEqual(restoredCharacter.id, character.id)
        XCTAssertEqual(restored.promptPacks.first?.selectedCharacterIDs, [restoredCharacter.id])
    }

    @MainActor
    func testBackupCopyRefusesMatchingLocalDeleteIntentWithoutInserting() throws {
        let context = try makeProjectSchemaTestContext()
        let original = StoryProject(name: "Deleted Story")
        let payload = ProjectSchemaTemplateBuilder.build(project: original, modelContext: context)
        let pending = SyncTombstone(
            userID: UUID().uuidString,
            entityType: .project,
            localEntityID: original.id.uuidString.lowercased(),
            cloudEntityID: nil,
            deletionScope: .everywhere,
            reason: nil,
            projectName: original.name
        )
        XCTAssertThrowsError(try LocalBackupCatalog.restoreStoryCopy(
            from: JSONEncoder().encode(payload), into: context, pendingDeletions: [pending]
        )) { error in
            guard let cause = error as? LocalBackupCatalog.ReadError, case .markedDeleted = cause else {
                return XCTFail("Expected a matching pending deletion to block restore, got \(error)")
            }
        }
        XCTAssertEqual(try context.fetchCount(FetchDescriptor<StoryProject>()), 0)
    }

    func testLocalBackupCatalogPaginatesAndSkipsInvalidFiles() throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let folder = base.appendingPathComponent("ProjectBackups")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: base) }
        for (filename, text) in [
            ("project-a.json", #"{"project":{"name":"First story"}}"#),
            ("project-b.json", #"{"project":{"name":"Second story"}}"#),
            ("project-c.json", "{invalid")
        ] {
            try Data(text.utf8).write(to: folder.appendingPathComponent(filename))
        }
        let first = LocalBackupCatalog.load(kind: .projects, offset: 0, limit: 2, baseDirectory: base)
        let second = LocalBackupCatalog.load(kind: .projects, offset: first.inspected, limit: 2, baseDirectory: base)
        XCTAssertTrue(first.hasMore)
        XCTAssertFalse(second.hasMore)
        XCTAssertEqual(first.inspected + second.inspected, 3)
        XCTAssertEqual(first.unreadable + second.unreadable, 1)
        XCTAssertEqual(Set((first.entries + second.entries).map(\.title)), ["First story", "Second story"])
    }

    func testSelectedDraftBackupExportsExactVersionWithoutOpeningOthers() throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let folder = base.appendingPathComponent("GenerationOutputBackups")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: base) }
        let output = GenerationOutput()
        output.title = "Offline chapter"
        output.outputText = "The selected older text."
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let selected = folder.appendingPathComponent("generation-output-a.json")
        try encoder.encode(LocalGenerationOutputBackupPayload(output: output)).write(to: selected)
        output.outputText = "The other version’s text must not be substituted."
        try encoder.encode(LocalGenerationOutputBackupPayload(output: output))
            .write(to: folder.appendingPathComponent("generation-output-b.json"))
        XCTAssertEqual(try LocalBackupCatalog.draftText(from: selected), "The selected older text.")
    }

    @MainActor
    func testDraftRestoreOmitsCloudAndSourceIdentitiesWithoutOverwritingNewerOutput() throws {
        let context = try makeProjectSchemaTestContext()
        let original = StoryProject(name: "Previous story")
        let newer = GenerationOutput(title: "Draft", outputText: "Old text from backup.")
        newer.outlineSectionID = UUID()
        newer.cloudGenerationOutputID = UUID().uuidString
        newer.cloudOwnerUserID = UUID().uuidString
        newer.sharedOutputID = UUID().uuidString
        newer.sourcePayloadJSON = "Frozen prompt including old identifiers"
        newer.visibility = OutputVisibility.shared.rawValue
        original.generations = [newer]
        newer.project = original
        context.insert(original)
        try context.save()
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let data = try encoder.encode(LocalGenerationOutputBackupPayload(output: newer))
        newer.outputText = "Newer text in the active project."
        try context.save()

        let copy = try LocalBackupCatalog.restoreDraftCopy(from: data, into: context, pendingDeletions: [])
        let restored = try XCTUnwrap(copy.generations.first)
        XCTAssertEqual(try context.fetchCount(FetchDescriptor<StoryProject>()), 2)
        XCTAssertEqual(try context.fetchCount(FetchDescriptor<GenerationOutput>()), 2)
        XCTAssertEqual(newer.outputText, "Newer text in the active project.")
        XCTAssertEqual(restored.outputText, "Old text from backup.")
        XCTAssertNotEqual(copy.id, original.id)
        XCTAssertNotEqual(copy.stableLineageID, original.stableLineageID)
        XCTAssertNotEqual(restored.id, newer.id)
        XCTAssertNil(restored.outlineSectionID)
        XCTAssertTrue(restored.cloudGenerationOutputID.isEmpty)
        XCTAssertTrue(restored.cloudOwnerUserID.isEmpty)
        XCTAssertTrue(restored.sourcePayloadJSON.isEmpty)
        XCTAssertTrue(restored.sharedOutputID.isEmpty)
        XCTAssertEqual(restored.visibility, OutputVisibility.private.rawValue)
        XCTAssertEqual(restored.syncStatus, SyncStatus.localOnly.rawValue)

        let pending = SyncTombstone(
            userID: UUID().uuidString,
            entityType: .generationOutput,
            localEntityID: nil,
            cloudEntityID: newer.cloudGenerationOutputID,
            deletionScope: .everywhere,
            reason: nil,
            projectName: nil
        )
        XCTAssertThrowsError(try LocalBackupCatalog.restoreDraftCopy(from: data, into: context, pendingDeletions: [pending]))
        XCTAssertEqual(try context.fetchCount(FetchDescriptor<StoryProject>()), 2)
    }

    // MARK: 1. Blank Template Generation

    func testBlankTemplateGeneration() {
        let payload = ProjectSchemaTemplateBuilder.buildBlank()

        XCTAssertEqual(payload.schema, "cathedralos.project_schema")
        XCTAssertEqual(payload.version, 1)
        XCTAssertEqual(payload.project.name, "")
        XCTAssertEqual(payload.project.summary, "")
        XCTAssertTrue(payload.project.tags.isEmpty)
        XCTAssertNil(payload.setting)
        XCTAssertTrue(payload.characters.isEmpty)
        XCTAssertTrue(payload.storySparks.isEmpty)
        XCTAssertTrue(payload.aftertastes.isEmpty)
        XCTAssertTrue(payload.relationships.isEmpty)
        XCTAssertTrue(payload.themeQuestions.isEmpty)
        XCTAssertTrue(payload.motifs.isEmpty)
    }

    // MARK: 2. Annotated Template Is Valid JSON

    func testAnnotatedTemplateIsValidJSON() {
        let json = ProjectSchemaTemplateBuilder.buildAnnotatedJSON()
        XCTAssertFalse(json.isEmpty)

        guard let data = json.data(using: .utf8) else {
            XCTFail("Annotated JSON could not be encoded to Data")
            return
        }

        XCTAssertNoThrow(try JSONDecoder().decode(ProjectImportExportPayload.self, from: data),
                         "Annotated JSON must round-trip through Codable")
    }

    // MARK: 2b. Annotated Template Uses Symbolic IDs

    func testAnnotatedTemplateUsesSymbolicIDs() {
        let json = ProjectSchemaTemplateBuilder.buildAnnotatedJSON()
        XCTAssertTrue(json.contains("\"char_1\""), "Annotated template should contain symbolic id char_1")
        XCTAssertTrue(json.contains("\"char_2\""), "Annotated template should contain symbolic id char_2")
        XCTAssertTrue(json.contains("\"rel_1\""),   "Annotated template should contain symbolic id rel_1")
        XCTAssertTrue(json.contains("\"spark_1\""), "Annotated template should contain symbolic id spark_1")
        XCTAssertTrue(json.contains("\"theme_1\""), "Annotated template should contain symbolic id theme_1")
        XCTAssertTrue(json.contains("\"motif_1\""), "Annotated template should contain symbolic id motif_1")
    }

    // MARK: 2c. Annotated Template Relationship References Are Consistent

    func testAnnotatedTemplateRelationshipConsistency() throws {
        let json = ProjectSchemaTemplateBuilder.buildAnnotatedJSON()
        guard let data = json.data(using: .utf8) else {
            XCTFail("Could not encode annotated JSON as data")
            return
        }
        let payload = try JSONDecoder().decode(ProjectImportExportPayload.self, from: data)

        let charIDs = Set(payload.characters.map { $0.id })
        for rel in payload.relationships {
            XCTAssertTrue(charIDs.contains(rel.sourceCharacterID),
                          "sourceCharacterID '\(rel.sourceCharacterID)' must exist in characters array")
            XCTAssertTrue(charIDs.contains(rel.targetCharacterID),
                          "targetCharacterID '\(rel.targetCharacterID)' must exist in characters array")
        }
    }

    // MARK: 2d. Example Schema Is Valid JSON

    func testExampleSchemaIsValidJSON() {
        let json = ProjectSchemaTemplateBuilder.buildExampleJSON()
        XCTAssertFalse(json.isEmpty)

        guard let data = json.data(using: .utf8) else {
            XCTFail("Example JSON could not be encoded to Data")
            return
        }

        XCTAssertNoThrow(try JSONDecoder().decode(ProjectImportExportPayload.self, from: data),
                         "Example JSON must round-trip through Codable")
    }

    // MARK: 2e. Example Schema Uses Symbolic IDs

    func testExampleSchemaUsesSymbolicIDs() {
        let json = ProjectSchemaTemplateBuilder.buildExampleJSON()
        XCTAssertTrue(json.contains("\"char_1\""), "Example schema should contain symbolic id char_1")
        XCTAssertTrue(json.contains("\"char_2\""), "Example schema should contain symbolic id char_2")
        XCTAssertTrue(json.contains("\"rel_1\""),   "Example schema should contain symbolic id rel_1")
    }

    // MARK: 2f. Example Schema Relationship References Are Consistent

    func testExampleSchemaRelationshipConsistency() throws {
        let json = ProjectSchemaTemplateBuilder.buildExampleJSON()
        guard let data = json.data(using: .utf8) else {
            XCTFail("Could not encode example JSON as data")
            return
        }
        let payload = try JSONDecoder().decode(ProjectImportExportPayload.self, from: data)

        let charIDs = Set(payload.characters.map { $0.id })
        for rel in payload.relationships {
            XCTAssertTrue(charIDs.contains(rel.sourceCharacterID),
                          "sourceCharacterID '\(rel.sourceCharacterID)' must exist in characters array")
            XCTAssertTrue(charIDs.contains(rel.targetCharacterID),
                          "targetCharacterID '\(rel.targetCharacterID)' must exist in characters array")
        }
    }

    // MARK: 2g. Import Remaps Symbolic IDs To Real UUIDs

    func testImportRemapsSymbolicIDsToRealUUIDs() throws {
        let json = ProjectSchemaTemplateBuilder.buildExampleJSON()
        guard let data = json.data(using: .utf8) else {
            XCTFail("Could not encode example JSON as data")
            return
        }
        let payload = try JSONDecoder().decode(ProjectImportExportPayload.self, from: data)

        // The payload should contain symbolic (non-UUID) ids
        for char in payload.characters {
            XCTAssertNil(UUID(uuidString: char.id),
                         "Payload character id '\(char.id)' should be a symbolic id, not a UUID string")
        }

        // After import, characters must carry real UUIDs, not the original symbolic strings
        let project = ProjectImportMapper.map(payload)
        let symbolicIDs = Set(payload.characters.map { $0.id })

        for char in project.characters {
            let importedIDString = char.id.uuidString
            XCTAssertNotNil(UUID(uuidString: importedIDString),
                            "Imported character should have a valid UUID id")
            XCTAssertFalse(symbolicIDs.contains(importedIDString),
                           "Imported character UUID '\(importedIDString)' must not equal the original symbolic id")
        }
    }

    // MARK: 2h. Import Relationship Refs Point To Correct Characters After Remap

    func testImportRelationshipRefsPointToCorrectCharactersAfterRemap() throws {
        let json = ProjectSchemaTemplateBuilder.buildExampleJSON()
        guard let data = json.data(using: .utf8) else {
            XCTFail("Could not encode example JSON as data")
            return
        }
        let payload = try JSONDecoder().decode(ProjectImportExportPayload.self, from: data)
        let project = ProjectImportMapper.map(payload)

        guard !project.relationships.isEmpty else {
            XCTFail("Example schema should import at least one relationship")
            return
        }

        let importedCharIDs = Set(project.characters.map { $0.id })
        for rel in project.relationships {
            XCTAssertTrue(importedCharIDs.contains(rel.sourceCharacterID),
                          "sourceCharacterID should reference a real imported character UUID")
            XCTAssertTrue(importedCharIDs.contains(rel.targetCharacterID),
                          "targetCharacterID should reference a real imported character UUID")
        }
    }

    // MARK: 2i. Blank Schema Export Shape

    func testBlankSchemaExportShape() {
        let json = ProjectSchemaTemplateBuilder.buildBlankJSON()
        XCTAssertFalse(json.isEmpty)

        guard let data = json.data(using: .utf8),
              let payload = try? JSONDecoder().decode(ProjectImportExportPayload.self, from: data) else {
            XCTFail("Blank schema JSON should decode correctly")
            return
        }

        XCTAssertEqual(payload.schema, "cathedralos.project_schema")
        XCTAssertEqual(payload.version, 1)
        XCTAssertEqual(payload.project.name, "")
        XCTAssertEqual(payload.project.summary, "")
        XCTAssertTrue(payload.project.tags.isEmpty)
        XCTAssertNil(payload.setting)
        XCTAssertTrue(payload.characters.isEmpty)
        XCTAssertTrue(payload.storySparks.isEmpty)
        XCTAssertTrue(payload.aftertastes.isEmpty)
        XCTAssertTrue(payload.relationships.isEmpty)
        XCTAssertTrue(payload.themeQuestions.isEmpty)
        XCTAssertTrue(payload.motifs.isEmpty)
    }

    // MARK: 2j. LLM Instruction Block Is Non-Empty And Covers Validator Rules

    func testLLMInstructionBlockCoversValidatorRules() {
        let block = ProjectSchemaTemplateBuilder.llmInstructionBlock
        XCTAssertFalse(block.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        // Must reference the exact schema identifier so the LLM preserves it
        XCTAssertTrue(block.contains("cathedralos.project_schema"),
                      "Instruction block must name the exact schema identifier")
        // Must reference the exact version so the LLM preserves it
        XCTAssertTrue(block.contains("version") && block.contains(": 1"),
                      "Instruction block must name the exact schema version")
        // Must call out the required project name field
        XCTAssertTrue(block.contains("name"),
                      "Instruction block must mention the required project name field")
        // Must require raw JSON output with no markdown fences
        XCTAssertTrue(block.contains("no ```json") || block.contains("do not wrap") || block.contains("code fence"),
                      "Instruction block must warn against markdown code fences")
        // Must explain relationship ID referential integrity
        XCTAssertTrue(block.contains("sourceCharacterID") || block.contains("relationships"),
                      "Instruction block must cover relationship ID consistency")
    }

    // MARK: 2j-a. LLM Instruction Block Requires Straight ASCII Double Quotes

    func testLLMInstructionBlockRequiresStraightQuotes() {
        let block = ProjectSchemaTemplateBuilder.llmInstructionBlock
        // Must call out straight quotes explicitly
        XCTAssertTrue(block.contains("straight") || block.contains("ASCII"),
                      "Instruction block must require straight ASCII double quotes")
        // Must warn against curly / smart quotes by naming them
        XCTAssertTrue(
            block.contains("curly") || block.contains("smart quote") || block.contains("\u{201C}") || block.contains("\u{201D}"),
            "Instruction block must warn against curly or smart quotes"
        )
    }

    // MARK: 2j-b. LLM Instruction Block Requires Strict JSON Parser / Single Object

    func testLLMInstructionBlockRequiresStrictJSONParser() {
        let block = ProjectSchemaTemplateBuilder.llmInstructionBlock
        XCTAssertTrue(
            block.contains("strict JSON parser") || block.contains("single top-level JSON object"),
            "Instruction block must require a single top-level JSON object parseable by a strict parser"
        )
    }

    // MARK: 2j-c. LLM Instruction Block Clarifies Setting Must Appear And May Be Null

    func testLLMInstructionBlockClarifiesSettingMayBeNull() {
        let block = ProjectSchemaTemplateBuilder.llmInstructionBlock
        // Must say "setting" must appear (not be omitted)
        XCTAssertTrue(
            block.contains("\"setting\" must appear") || block.contains("setting\" must appear"),
            "Instruction block must state that 'setting' must appear in the output"
        )
        // Must offer null as the explicit alternative to omission
        XCTAssertTrue(
            block.contains("null") && block.contains("setting"),
            "Instruction block must explain that 'setting' can be set to null"
        )
        // Must NOT describe setting as simply omittable
        XCTAssertFalse(
            block.contains("may be omitted"),
            "Instruction block must not say 'setting' may be omitted — use null instead"
        )
    }

    // MARK: 2k. Build JSON Mode Dispatcher

    func testBuildJSONModeDispatcher() {
        let blank = ProjectSchemaTemplateBuilder.buildJSON(mode: .blank)
        let annotated = ProjectSchemaTemplateBuilder.buildJSON(mode: .annotated)
        let example = ProjectSchemaTemplateBuilder.buildJSON(mode: .example)

        XCTAssertFalse(blank.isEmpty)
        XCTAssertFalse(annotated.isEmpty)
        XCTAssertFalse(example.isEmpty)
        // Each mode should produce different output
        XCTAssertNotEqual(blank, annotated)
        XCTAssertNotEqual(blank, example)
        XCTAssertNotEqual(annotated, example)
    }

    // MARK: 2l. buildLLMPrompt Combines Instructions And Template

    func testBuildLLMPromptCombinesInstructionsAndTemplate() {
        for mode in [SchemaTemplateMode.blank, .annotated, .example] {
            let prompt = ProjectSchemaTemplateBuilder.buildLLMPrompt(mode: mode)
            let json = ProjectSchemaTemplateBuilder.buildJSON(mode: mode)
            let block = ProjectSchemaTemplateBuilder.llmInstructionBlock

            XCTAssertTrue(prompt.contains(block),
                          "LLM prompt for mode \(mode) must contain the instruction block")
            XCTAssertTrue(prompt.contains(json),
                          "LLM prompt for mode \(mode) must contain the JSON template")
            guard let blockRange = prompt.range(of: block),
                  let jsonRange = prompt.range(of: json) else {
                XCTFail("Could not locate block or json range in prompt for mode \(mode)")
                continue
            }
            XCTAssertLessThan(blockRange.lowerBound, jsonRange.lowerBound,
                              "Instructions must appear before the JSON template in the prompt")
        }
    }

    // MARK: 2m. buildLLMPrompt Annotated JSON Is Importable After Stripping Instructions

    func testBuildLLMPromptAnnotatedJSONIsImportable() throws {
        let prompt = ProjectSchemaTemplateBuilder.buildLLMPrompt(mode: .annotated)
        // The JSON portion starts at the first '{' after the instruction block
        guard let jsonStart = prompt.range(of: "{") else {
            XCTFail("buildLLMPrompt annotated must contain a JSON object")
            return
        }
        let json = String(prompt[jsonStart.lowerBound...])
        guard let data = json.data(using: .utf8) else {
            XCTFail("JSON portion of LLM prompt could not be encoded to Data")
            return
        }
        XCTAssertNoThrow(try JSONDecoder().decode(ProjectImportExportPayload.self, from: data),
                         "JSON portion of buildLLMPrompt annotated must decode as ProjectImportExportPayload")
    }

    // MARK: 3. Validator Rejects Wrong Schema

    func testSchemaValidation_wrongSchema() {
        let payload = ProjectImportExportPayload.makeForTesting(
            schema: "some.other_schema",
            version: 1,
            project: .init(name: "Test", summary: "", notes: "", tags: []),
            setting: nil,
            characters: [],
            storySparks: [],
            aftertastes: [],
            relationships: [],
            themeQuestions: [],
            motifs: [],
            storyArcs: [],
            outlines: [],
            promptPacks: []
        )
        let json = encodeToJSON(payload)
        let result = ProjectImportValidator.validate(jsonString: json)

        guard case .failure(let errors) = result else {
            XCTFail("Expected failure for wrong schema")
            return
        }
        XCTAssertTrue(errors.issues.contains { $0.message.contains("some.other_schema") })
    }

    // MARK: 4. Validator Rejects Wrong Version

    func testSchemaValidation_wrongVersion() {
        let payload = ProjectImportExportPayload.makeForTesting(
            schema: "cathedralos.project_schema",
            version: 99,
            project: .init(name: "Test", summary: "", notes: "", tags: []),
            setting: nil,
            characters: [],
            storySparks: [],
            aftertastes: [],
            relationships: [],
            themeQuestions: [],
            motifs: [],
            storyArcs: [],
            outlines: [],
            promptPacks: []
        )
        let json = encodeToJSON(payload)
        let result = ProjectImportValidator.validate(jsonString: json)

        guard case .failure(let errors) = result else {
            XCTFail("Expected failure for wrong version")
            return
        }
        XCTAssertTrue(errors.issues.contains { $0.message.contains("99") })
    }

    // MARK: 5. Validator Returns Error For Empty Project Name

    func testSchemaValidation_emptyProjectName() {
        let payload = ProjectImportExportPayload.makeForTesting(
            schema: "cathedralos.project_schema",
            version: 1,
            project: .init(name: "   ", summary: "summary", notes: "", tags: []),
            setting: nil,
            characters: [],
            storySparks: [],
            aftertastes: [],
            relationships: [],
            themeQuestions: [],
            motifs: [],
            storyArcs: [],
            outlines: [],
            promptPacks: []
        )
        let json = encodeToJSON(payload)
        let result = ProjectImportValidator.validate(jsonString: json)

        guard case .failure(let errors) = result else {
            XCTFail("Expected failure for empty project name")
            return
        }
        XCTAssertTrue(errors.issues.contains { $0.message.contains("Project name is required") })
    }

    // MARK: 5a. Validator Hints At Smart Quotes On Parse Failure

    func testValidatorHintsAtSmartQuotesOnParseFailure() {
        // Construct malformed JSON that uses smart/curly quotes instead of straight quotes
        let corruptedJSON = "{\u{201C}schema\u{201D}: \u{201C}cathedralos.project_schema\u{201D}}"
        let result = ProjectImportValidator.validate(jsonString: corruptedJSON)

        guard case .failure(let errors) = result else {
            XCTFail("Expected failure for JSON with smart quotes")
            return
        }
        let message = errors.issues.map(\.message).joined()
        XCTAssertTrue(
            message.contains("smart quote") || message.contains("curly quote") || message.contains("\u{201C}"),
            "Error message should hint about smart/curly quotes when they are present in the input"
        )
    }

    // MARK: 5b. Validator Does Not Add Smart-Quote Hint For Clean JSON Errors

    func testValidatorDoesNotAddSmartQuoteHintForCleanJSONErrors() {
        // Plain invalid JSON with no curly quotes
        let invalidJSON = "not json at all"
        let result = ProjectImportValidator.validate(jsonString: invalidJSON)

        guard case .failure(let errors) = result else {
            XCTFail("Expected failure for invalid JSON")
            return
        }
        let message = errors.issues.map(\.message).joined()
        XCTAssertFalse(
            message.contains("smart quote") || message.contains("curly quote"),
            "Error message should not mention smart quotes when none are present in the input"
        )
    }

    // MARK: 5c. containsSmartQuotes Detection

    func testContainsSmartQuotesDetection() {
        XCTAssertTrue(ProjectImportValidator.containsSmartQuotes("\u{201C}hello\u{201D}"))
        XCTAssertTrue(ProjectImportValidator.containsSmartQuotes("\u{2018}hello\u{2019}"))
        XCTAssertFalse(ProjectImportValidator.containsSmartQuotes("\"straight quotes\""))
        XCTAssertFalse(ProjectImportValidator.containsSmartQuotes("no quotes at all"))
    }

    func testNormalizationOfMissingOptionalFields() {
        let charID = UUID()
        let payload = ProjectImportExportPayload.makeForTesting(
            schema: "cathedralos.project_schema",
            version: 1,
            project: .init(name: "Minimal", summary: "", notes: "", tags: []),
            setting: .init(
                id: nil,
                summary: "", domains: [], constraints: [], themes: [], season: "",
                worldRules: [], historicalPressure: "", politicalForces: "",
                socialOrder: "", environmentalPressure: "", technologyLevel: "",
                mythicFrame: "", instructionBias: "", religiousPressure: "",
                economicPressure: "", taboos: [], institutions: [], dominantValues: [],
                hiddenTruths: [], fieldLevel: "basic", enabledFieldGroups: []
            ),
            characters: [
                .init(
                    id: charID.uuidString, name: "Alice",
                    roles: [], goals: [], preferences: [], resources: [], failurePatterns: [],
                    fears: [], flaws: [], secrets: [], wounds: [], contradictions: [],
                    needs: [], obsessions: [], attachments: [], notes: "", instructionBias: "",
                    selfDeceptions: [], identityConflicts: [], moralLines: [], breakingPoints: [],
                    virtues: [], publicMask: "", privateLogic: "", speechStyle: "",
                    arcStart: "", arcEnd: "", coreLie: "", coreTruth: "", reputation: "", status: "",
                    fieldLevel: "basic", enabledFieldGroups: []
                )
            ],
            storySparks: [],
            aftertastes: [],
            relationships: [],
            themeQuestions: [],
            motifs: [],
            storyArcs: [],
            outlines: [],
            promptPacks: []
        )

        let project = ProjectImportMapper.map(payload)
        XCTAssertEqual(project.name, "Minimal")
        XCTAssertEqual(project.characters.count, 1)
        // All empty strings normalize to nil on optional String properties
        XCTAssertNil(project.characters.first?.notes)
        XCTAssertNil(project.characters.first?.instructionBias)
        XCTAssertNil(project.characters.first?.arcStart)
        XCTAssertNil(project.characters.first?.arcEnd)
        XCTAssertNil(project.characters.first?.publicMask)
        XCTAssertNil(project.characters.first?.privateLogic)
        XCTAssertNil(project.characters.first?.speechStyle)
        XCTAssertNil(project.characters.first?.coreLie)
        XCTAssertNil(project.characters.first?.coreTruth)
        XCTAssertNil(project.characters.first?.reputation)
        XCTAssertNil(project.characters.first?.status)
        XCTAssertNotNil(project.projectSetting)
        XCTAssertNil(project.projectSetting?.historicalPressure)
        XCTAssertNil(project.projectSetting?.politicalForces)
        XCTAssertNil(project.projectSetting?.instructionBias)
    }

    // MARK: 7. Mapping Creates Expected Entity Counts

    func testMappingCreatesExpectedEntityCounts() {
        let charID1 = UUID()
        let charID2 = UUID()
        let payload = ProjectImportExportPayload.makeForTesting(
            schema: "cathedralos.project_schema",
            version: 1,
            project: .init(name: "Counted", summary: "s", notes: "", tags: []),
            setting: nil,
            characters: [
                makeCharPayload(id: charID1, name: "Char One"),
                makeCharPayload(id: charID2, name: "Char Two")
            ],
            storySparks: [makeSparkPayload()],
            aftertastes: [makeAftertastePayload()],
            relationships: [makeRelationshipPayload(source: charID1, target: charID2)],
            themeQuestions: [makeThemePayload()],
            motifs: [makeMotifPayload()],
            storyArcs: [],
            outlines: [],
            promptPacks: []
        )

        let project = ProjectImportMapper.map(payload)

        XCTAssertEqual(project.characters.count, 2)
        XCTAssertEqual(project.storySparks.count, 1)
        XCTAssertEqual(project.aftertastes.count, 1)
        XCTAssertEqual(project.relationships.count, 1)
        XCTAssertEqual(project.themeQuestions.count, 1)
        XCTAssertEqual(project.motifs.count, 1)
    }

    // MARK: 8. Relationship Character ID Resolution

    func testRelationshipCharacterIDResolution() {
        let knownID = UUID()
        let unknownID = UUID()

        let payload = ProjectImportExportPayload.makeForTesting(
            schema: "cathedralos.project_schema",
            version: 1,
            project: .init(name: "Rel Test", summary: "s", notes: "", tags: []),
            setting: nil,
            characters: [makeCharPayload(id: knownID, name: "Known")],
            storySparks: [],
            aftertastes: [],
            relationships: [
                makeRelationshipPayload(source: knownID, target: unknownID, name: "Rel A"),
                makeRelationshipPayload(source: unknownID, target: knownID, name: "Rel B")
            ],
            themeQuestions: [],
            motifs: [],
            storyArcs: [],
            outlines: [],
            promptPacks: []
        )

        let project = ProjectImportMapper.map(payload)
        XCTAssertEqual(project.relationships.count, 2)

        // For Rel A: source (knownID) should resolve to the imported char's new ID
        let knownCharNewID = project.characters.first?.id
        let relA = project.relationships.first { $0.name == "Rel A" }
        XCTAssertNotNil(relA)
        XCTAssertEqual(relA?.sourceCharacterID, knownCharNewID)
        // target (unknownID) gets a fresh UUID — just verify it's not the unknownID
        XCTAssertNotEqual(relA?.targetCharacterID, unknownID)
    }

    // MARK: 9. Round Trip

    func testRoundTrip() {
        let originalProject = StoryProject(name: "Round Trip Project")
        originalProject.summary = "A story about echoes."

        let char = StoryCharacter(name: "Evelyn Ward")
        char.goals = ["Survive the winter"]
        char.arcStart = "Isolated"
        char.arcEnd = "Connected"
        originalProject.characters = [char]

        let spark = StorySpark(title: "The First Snow", situation: "Snowfall traps them.", stakes: "Survival")
        originalProject.storySparks = [spark]

        let setting = ProjectSetting()
        setting.summary = "Victorian highlands, late autumn."
        originalProject.projectSetting = setting

        let aftertaste = Aftertaste(label: "Quiet Grief")
        aftertaste.note = "The last scene lingers."
        originalProject.aftertastes = [aftertaste]

        let themeQ = ThemeQuestion(question: "Can isolation become a choice?")
        originalProject.themeQuestions = [themeQ]

        let motif = Motif(label: "Broken Glass", category: "Image")
        motif.meaning = "Fragility of trust"
        originalProject.motifs = [motif]

        let context = try! makeProjectSchemaTestContext()
        let exported = ProjectSchemaTemplateBuilder.build(project: originalProject, modelContext: context)
        let reimported = ProjectImportMapper.map(exported)

        XCTAssertEqual(reimported.name, "Round Trip Project")
        XCTAssertEqual(reimported.summary, "A story about echoes.")
        XCTAssertEqual(reimported.characters.count, 1)
        XCTAssertEqual(reimported.characters.first?.name, "Evelyn Ward")
        XCTAssertEqual(reimported.characters.first?.goals, ["Survive the winter"])
        XCTAssertEqual(reimported.characters.first?.arcStart, "Isolated")
        XCTAssertEqual(reimported.storySparks.count, 1)
        XCTAssertEqual(reimported.storySparks.first?.title, "The First Snow")
        XCTAssertEqual(reimported.projectSetting?.summary, "Victorian highlands, late autumn.")
        XCTAssertEqual(reimported.aftertastes.count, 1)
        XCTAssertEqual(reimported.aftertastes.first?.label, "Quiet Grief")
        XCTAssertEqual(reimported.themeQuestions.count, 1)
        XCTAssertEqual(reimported.themeQuestions.first?.question, "Can isolation become a choice?")
        XCTAssertEqual(reimported.motifs.count, 1)
        XCTAssertEqual(reimported.motifs.first?.label, "Broken Glass")
        XCTAssertEqual(reimported.motifs.first?.meaning, "Fragility of trust")
    }

    // MARK: - Helpers

    private func encodeToJSON(_ payload: ProjectImportExportPayload) -> String {
        let encoder = JSONEncoder()
        guard let data = try? encoder.encode(payload),
              let json = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return json
    }

    private func makeCharPayload(id: UUID = UUID(), name: String = "Test Char") -> ProjectImportExportPayload.CharacterPayload {
        .init(
            id: id.uuidString, name: name,
            roles: [], goals: [], preferences: [], resources: [], failurePatterns: [],
            fears: [], flaws: [], secrets: [], wounds: [], contradictions: [],
            needs: [], obsessions: [], attachments: [], notes: "", instructionBias: "",
            selfDeceptions: [], identityConflicts: [], moralLines: [], breakingPoints: [],
            virtues: [], publicMask: "", privateLogic: "", speechStyle: "",
            arcStart: "", arcEnd: "", coreLie: "", coreTruth: "", reputation: "", status: "",
            fieldLevel: "basic", enabledFieldGroups: []
        )
    }

    private func makeSparkPayload() -> ProjectImportExportPayload.StorySparkPayload {
        .init(
            id: UUID().uuidString, title: "Test Spark", situation: "Sit.", stakes: "High.",
            twist: "", urgency: "", threat: "", opportunity: "", complication: "", clock: "",
            triggerEvent: "", initialImbalance: "", falseResolution: "", reversalPotential: "",
            fieldLevel: "basic", enabledFieldGroups: []
        )
    }

    private func makeAftertastePayload() -> ProjectImportExportPayload.AftertastePayload {
        .init(
            id: UUID().uuidString, label: "Test Aftertaste",
            note: "", emotionalResidue: "", endingTexture: "", desiredAmbiguityLevel: "",
            readerQuestionLeftOpen: "", lastImageFeeling: "",
            fieldLevel: "basic", enabledFieldGroups: []
        )
    }

    private func makeRelationshipPayload(
        source: UUID = UUID(),
        target: UUID = UUID(),
        name: String = "Test Rel"
    ) -> ProjectImportExportPayload.RelationshipPayload {
        .init(
            id: UUID().uuidString, name: name,
            sourceCharacterID: source.uuidString, targetCharacterID: target.uuidString,
            relationshipType: "ally",
            tension: "", loyalty: "", fear: "", desire: "", dependency: "", history: "",
            powerBalance: "", resentment: "", misunderstanding: "", unspokenTruth: "",
            whatEachWantsFromTheOther: "", whatWouldBreakIt: "", whatWouldTransformIt: "",
            notes: "", fieldLevel: "basic", enabledFieldGroups: []
        )
    }

    private func makeThemePayload() -> ProjectImportExportPayload.ThemeQuestionPayload {
        .init(
            id: UUID().uuidString, question: "Test Question",
            coreTension: "", valueConflict: "", moralFaultLine: "", endingTruth: "", notes: "",
            fieldLevel: "basic", enabledFieldGroups: []
        )
    }

    private func makeMotifPayload() -> ProjectImportExportPayload.MotifPayload {
        .init(
            id: UUID().uuidString, label: "Test Motif", category: "Symbol",
            meaning: "", examples: [], notes: "",
            fieldLevel: "basic", enabledFieldGroups: []
        )
    }
}
