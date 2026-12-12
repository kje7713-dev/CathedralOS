import Foundation

// MARK: - OutlineSuggestion
// Single section suggestion returned by the `outline-from-recipe` edge function.
// Phase 2 of novel-building per docs/novel-building.md.

struct OutlineSuggestion: Codable, Identifiable, Equatable {
    struct PlannedWordRange: Codable, Equatable {
        let minWords: Int
        let maxWords: Int
        let targetWords: Int?
    }
    let title: String
    let summary: String
    let sectionID: String?
    let coreSummary: String?
    let expandedSummary: String?
    let container: String
    let pov: String
    let terminalBeat: String
    let entryState: String?
    let dramaticEvent: String?
    let resultingChange: String?
    let terminalState: String?
    let blueprintSectionID: String?
    let plannedWordRange: PlannedWordRange?
    let storyArcBeatID: String
    /// Server-derived recipe obligations materially advanced by this section.
    /// Optional for compatibility with older suggestion responses.
    let recipeRequirementIDs: [String]?

    /// Historical suggestions lack a server key; use their title only for display identity.
    var id: String { sectionID ?? blueprintSectionID ?? title }

    init(
        title: String,
        summary: String,
        container: String,
        pov: String,
        terminalBeat: String,
        entryState: String?,
        dramaticEvent: String?,
        resultingChange: String?,
        terminalState: String?,
        blueprintSectionID: String? = nil,
        storyArcBeatID: String,
        recipeRequirementIDs: [String]?,
        plannedWordRange: PlannedWordRange? = nil,
        sectionID: String? = nil,
        coreSummary: String? = nil,
        expandedSummary: String? = nil
    ) {
        self.title = title
        self.summary = summary
        self.sectionID = sectionID
        self.coreSummary = coreSummary
        self.expandedSummary = expandedSummary
        self.container = container
        self.pov = pov
        self.terminalBeat = terminalBeat
        self.entryState = entryState
        self.dramaticEvent = dramaticEvent
        self.resultingChange = resultingChange
        self.terminalState = terminalState
        self.blueprintSectionID = blueprintSectionID
        self.storyArcBeatID = storyArcBeatID
        self.recipeRequirementIDs = recipeRequirementIDs
        self.plannedWordRange = plannedWordRange
    }
}

// MARK: - Request types (mirror of the edge function contract)

struct OutlineSuggestionRequest: Codable {
    let recipe: PromptPackExportPayload
    let arcTemplate: ArcTemplateBlob
    let hint: String?
    /// Existing outline sections (manual + AI-accepted). Passed as context so
    /// the AI doesn't duplicate or contradict them. Optional — nil/empty for
    /// fresh outlines.
    let existingSections: [ExistingSectionBlob]?
    /// Deterministic logical request identity. The server enforces uniqueness
    /// per authenticated user before any billable work begins.
    let idempotencyKey: String
    // PR 4: canonical planning identity. Server-validated pre-billable.
    //   - outline_id: the Outline this planning run targets. Server checks
    //     ownership (user_id + project_id + canonical lineage) before any
    //     paid LLM call. When present, enrichment provenance is persisted
    //     to this outline (`persistEnrichmentProvenance` previously
    //     early-returned when outline_id was nil).
    //   - project_lineage_id: canonical stableLineageID of the project
    //     owning the outline. Server uses it to validate lineage drift
    //     between local project UUID and canonical lineage before billing.
    //   - requestedFormat: explicit wire format ("novel" | "shortStory" |
    //     "other"). Defaults to "novel" for the novel workflow.
    // Optional for backward compat with callers that have not yet migrated
    // (PR 6 view's legacy path, mock services). The server treats a missing
    // outline_id as "skip enrichment provenance" and a missing lineage_id as
    // "fall back to recipe.project.id", but logs the gap.
    let outline_id: UUID?
    let project_lineage_id: UUID?
    let requestedFormat: String?
    /// Explicit model selected for this planning run. Persisted in the
    /// durable request JSON so reconnects and worker continuations reuse the
    /// original selection rather than falling back to a server default.
    /// Missing on legacy requests; decoding preserves that distinction.
    let modelID: String?
    /// Optional model-specific reasoning level. Currently honored only by GPT-6 Luna, GPT-6.1 Sol, and GPT-6 Astra.
    let reasoningEffort: String?
    let planningPath: String?
    /// Actual synced StoryArc UUID, not the shared template ID. Fresh-start
    /// precondition only; older stored requests intentionally omit this field.
    let story_arc_id: UUID?

    init(
        recipe: PromptPackExportPayload,
        arcTemplate: ArcTemplateBlob,
        hint: String?,
        existingSections: [ExistingSectionBlob]?,
        idempotencyKey: String,
        outline_id: UUID?,
        project_lineage_id: UUID?,
        requestedFormat: String?,
        modelID: String? = nil,
        reasoningEffort: String? = nil,
        planningPath: String? = nil,
        story_arc_id: UUID? = nil
    ) {
        self.recipe = recipe
        self.arcTemplate = arcTemplate
        self.hint = hint
        self.existingSections = existingSections
        self.idempotencyKey = idempotencyKey
        self.outline_id = outline_id
        self.project_lineage_id = project_lineage_id
        self.requestedFormat = requestedFormat
        self.modelID = modelID
        self.reasoningEffort = reasoningEffort
        self.planningPath = planningPath
        self.story_arc_id = story_arc_id
    }

    /// Preserve the historical identity contract (an empty encoded key and
    /// no preflight field), then opt in to cloud verification on transport.
    func forNewGeneration(_ generationID: UUID, syncedStoryArcID arcID: UUID) -> OutlineSuggestionRequest {
        let identity = OutlineSuggestionRequest(
            recipe: recipe, arcTemplate: arcTemplate, hint: hint,
            existingSections: existingSections, idempotencyKey: "",
            outline_id: outline_id, project_lineage_id: project_lineage_id,
            requestedFormat: requestedFormat, modelID: modelID,
            reasoningEffort: reasoningEffort, planningPath: planningPath
        )
        return OutlineSuggestionRequest(
            recipe: recipe, arcTemplate: arcTemplate, hint: hint,
            existingSections: existingSections, idempotencyKey: OutlineSuggestionService.idempotencyKey(for: identity, generationID: generationID),
            outline_id: outline_id, project_lineage_id: project_lineage_id,
            requestedFormat: requestedFormat, modelID: modelID,
            reasoningEffort: reasoningEffort, planningPath: planningPath, story_arc_id: arcID
        )
    }

    func withModelID(_ modelID: String) -> OutlineSuggestionRequest {
        OutlineSuggestionRequest(
            recipe: recipe, arcTemplate: arcTemplate, hint: hint,
            existingSections: existingSections, idempotencyKey: idempotencyKey,
            outline_id: outline_id, project_lineage_id: project_lineage_id,
            requestedFormat: requestedFormat, modelID: modelID, reasoningEffort: reasoningEffort, planningPath: planningPath, story_arc_id: story_arc_id
        )
    }

    func withReasoningEffort(_ reasoningEffort: String?) -> OutlineSuggestionRequest {
        OutlineSuggestionRequest(
            recipe: recipe, arcTemplate: arcTemplate, hint: hint,
            existingSections: existingSections, idempotencyKey: idempotencyKey,
            outline_id: outline_id, project_lineage_id: project_lineage_id,
            requestedFormat: requestedFormat, modelID: modelID, reasoningEffort: reasoningEffort, planningPath: planningPath, story_arc_id: story_arc_id
        )
    }
}

struct ArcTemplateBlob: Codable {
    let id: String
    let name: String
    let description: String?
    let beats: [BeatBlob]
    let relationshipFocus: StoryArcRelationshipFocus
    let intimacyMilestoneRoles: [String]

    init(
        id: String,
        name: String,
        description: String?,
        beats: [BeatBlob],
        relationshipFocus: StoryArcRelationshipFocus = .none,
        intimacyMilestoneRoles: [String] = []
    ) {
        self.id = id
        self.name = name
        self.description = description
        self.beats = beats
        self.relationshipFocus = relationshipFocus
        self.intimacyMilestoneRoles = intimacyMilestoneRoles
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, description, beats, relationshipFocus, intimacyMilestoneRoles
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        name = try container.decode(String.self, forKey: .name)
        description = try container.decodeIfPresent(String.self, forKey: .description)
        beats = try container.decode([BeatBlob].self, forKey: .beats)
        relationshipFocus = try container.decodeIfPresent(StoryArcRelationshipFocus.self, forKey: .relationshipFocus) ?? .none
        intimacyMilestoneRoles = try container.decodeIfPresent([String].self, forKey: .intimacyMilestoneRoles) ?? []
    }
}

struct BeatBlob: Codable {
    let id: String
    let role: String
    let label: String
    let description: String?
}

struct ExistingSectionBlob: Codable {
    let title: String
    let summary: String
    let container: String?
    let pov: String?
    let terminalBeat: String?
    let entryState: String?
    let dramaticEvent: String?
    let resultingChange: String?
    let terminalState: String?
    /// nil for manual/free-form sections (no story arc beat linkage).
    let storyArcBeatID: String?
    let recipeRequirementIDs: [String]?
    let targetWords: Int?

    init(
        title: String,
        summary: String,
        container: String?,
        pov: String?,
        terminalBeat: String?,
        entryState: String?,
        dramaticEvent: String?,
        resultingChange: String?,
        terminalState: String?,
        storyArcBeatID: String?,
        recipeRequirementIDs: [String]?,
        targetWords: Int? = nil
    ) {
        self.title = title
        self.summary = summary
        self.container = container
        self.pov = pov
        self.terminalBeat = terminalBeat
        self.entryState = entryState
        self.dramaticEvent = dramaticEvent
        self.resultingChange = resultingChange
        self.terminalState = terminalState
        self.storyArcBeatID = storyArcBeatID
        self.recipeRequirementIDs = recipeRequirementIDs
        self.targetWords = targetWords
    }
}

struct OutlineSuggestionJob: Codable {
    let runID: String
    let status: String
    let suggestions: [OutlineSuggestion]?
    let warnings: [String]?
    let error: String?
    let errorCode: String?
    let sourceRecipe: PromptPackExportPayload?
    let creditCostCharged: Double?
    let remainingCredits: Double?
    /// Server-authoritative lifecycle metadata. The UI uses this to explain
    /// recovery/checkpoint state instead of treating every non-terminal run as
    /// an indeterminate spinner.
    let diagnostics: [String: JSONValue]?
    let planningState: [String: JSONValue]?
    let attemptCount: Int?
    let updatedAt: String?
    let leaseExpiresAt: String?
    let storyBlueprint: JSONValue?
    let planningPath: String?
    /// The server-owned request and original idempotency identity are returned
    /// for cold-relaunch recovery. They must not be rebuilt from picker state.
    let request: OutlineSuggestionRequest?
    let idempotencyKey: String?

    /// The cloud's lineage lookup only discovers candidates. It cannot
    /// authorize exposing or replaying a run for the currently visible build.
    func matchesRecoverableIdentity(
        projectID: UUID, lineageID: UUID, outlineID: UUID, recipeID: UUID, currentRequestKey: String
    ) -> Bool {
        guard let request else { return false }
        return request.recipe.project.id == projectID &&
            request.project_lineage_id == lineageID &&
            request.outline_id == outlineID &&
            request.recipe.promptPack.id == recipeID &&
            currentRequestKey == (idempotencyKey ?? request.idempotencyKey)
    }

    enum CodingKeys: String, CodingKey {
        case runID = "run_id"
        case status, suggestions, warnings, error, sourceRecipe, creditCostCharged, remainingCredits
        case errorCode, diagnostics, planningState, attemptCount, updatedAt, leaseExpiresAt
        case storyBlueprint, planningPath, request, idempotencyKey
    }

    init(
        runID: String,
        status: String,
        suggestions: [OutlineSuggestion]?,
        warnings: [String]?,
        error: String?,
        errorCode: String?,
        sourceRecipe: PromptPackExportPayload?,
        creditCostCharged: Double?,
        remainingCredits: Double?,
        diagnostics: [String: JSONValue]?,
        planningState: [String: JSONValue]?,
        attemptCount: Int?,
        updatedAt: String?,
        leaseExpiresAt: String?,
        storyBlueprint: JSONValue? = nil,
        planningPath: String? = nil,
        request: OutlineSuggestionRequest? = nil,
        idempotencyKey: String? = nil
    ) {
        self.runID = runID
        self.status = status
        self.suggestions = suggestions
        self.warnings = warnings
        self.error = error
        self.errorCode = errorCode
        self.sourceRecipe = sourceRecipe
        self.creditCostCharged = creditCostCharged
        self.remainingCredits = remainingCredits
        self.diagnostics = diagnostics
        self.planningState = planningState
        self.attemptCount = attemptCount
        self.updatedAt = updatedAt
        self.leaseExpiresAt = leaseExpiresAt
        self.storyBlueprint = storyBlueprint
        self.planningPath = planningPath
        self.request = request
        self.idempotencyKey = idempotencyKey
    }
}

struct OutlineSuggestionResponse: Codable {
    let suggestions: [OutlineSuggestion]
    let warnings: [String]?
    let creditCostCharged: Double?
    let remainingCredits: Double?
}

struct OutlineSuggestionResult {
    let runID: String?
    let suggestions: [OutlineSuggestion]
    let warnings: [String]
    let creditCostCharged: Double?
    let remainingCredits: Double?
    /// Exact canonical recipe sent to the planner; carried into Accept All so
    /// the outline can freeze immutable provenance instead of rereading project state.
    let sourceRecipe: PromptPackExportPayload
    let storyBlueprint: JSONValue?
    let planningPath: String?

    init(
        runID: String? = nil,
        suggestions: [OutlineSuggestion],
        warnings: [String],
        creditCostCharged: Double?,
        remainingCredits: Double?,
        sourceRecipe: PromptPackExportPayload,
        storyBlueprint: JSONValue? = nil,
        planningPath: String? = nil
    ) {
        self.runID = runID
        self.suggestions = suggestions
        self.warnings = warnings
        self.creditCostCharged = creditCostCharged
        self.remainingCredits = remainingCredits
        self.sourceRecipe = sourceRecipe
        self.storyBlueprint = storyBlueprint
        self.planningPath = planningPath
    }
}
