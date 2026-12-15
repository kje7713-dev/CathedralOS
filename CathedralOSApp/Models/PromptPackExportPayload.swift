import Foundation

// MARK: - PromptPackExportPayload
// Canonical export model for structured JSON export of a Prompt Pack.
// Designed for direct LLM injection — no pruning, no summarization.
// Every section is always present so consumers never encounter missing keys.
// Nullable text fields are normalized to empty strings.
// selectedStorySpark and selectedAftertaste are encoded as JSON null when unselected.

struct PromptPackExportPayload: Codable {

    // MARK: Top-level envelope

    /// Schema identifier — stable key for consumers to version-gate.
    let schema: String
    /// Integer version of this export schema.
    let version: Int

    // MARK: Payload sections

    let project: ProjectPayload
    /// Setting is always present. Use `setting.included` to determine whether
    /// the user chose to include it in the pack.
    let setting: SettingPayload
    let selectedCharacters: [CharacterPayload]
    /// Always present — null when no spark is selected.
    let selectedStorySpark: StorySparkPayload?
    /// Always present — null when no aftertaste is selected.
    let selectedAftertaste: AftertastePayload?
    let selectedRelationships: [RelationshipPayload]
    let selectedThemeQuestions: [ThemeQuestionPayload]
    let selectedMotifs: [MotifPayload]
    /// User-authored requirements that must be materially realized by the outline.
    let storyNonNegotiables: [String]
    let creativeDirection: [String: String]?
    let promptPack: PromptPackPayload

    // MARK: Memberwise initializer

    init(
        schema: String,
        version: Int,
        project: ProjectPayload,
        setting: SettingPayload,
        selectedCharacters: [CharacterPayload],
        selectedStorySpark: StorySparkPayload?,
        selectedAftertaste: AftertastePayload?,
        selectedRelationships: [RelationshipPayload] = [],
        selectedThemeQuestions: [ThemeQuestionPayload] = [],
        selectedMotifs: [MotifPayload] = [],
        storyNonNegotiables: [String] = [],
        creativeDirection: [String: String]? = nil,
        promptPack: PromptPackPayload
    ) {
        self.schema = schema
        self.version = version
        self.project = project
        self.setting = setting
        self.selectedCharacters = selectedCharacters
        self.selectedStorySpark = selectedStorySpark
        self.selectedAftertaste = selectedAftertaste
        self.selectedRelationships = selectedRelationships
        self.selectedThemeQuestions = selectedThemeQuestions
        self.selectedMotifs = selectedMotifs
        self.storyNonNegotiables = storyNonNegotiables
        self.creativeDirection = creativeDirection
        self.promptPack = promptPack
    }

    // MARK: Codable — force null (not omit) for all optional fields

    private enum CodingKeys: String, CodingKey {
        case schema, version, project, setting, selectedCharacters
        case selectedStorySpark, selectedAftertaste, selectedRelationships, selectedThemeQuestions, selectedMotifs, storyNonNegotiables, creativeDirection, promptPack
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        schema             = try c.decode(String.self,             forKey: .schema)
        version            = try c.decode(Int.self,                forKey: .version)
        project            = try c.decode(ProjectPayload.self,     forKey: .project)
        setting            = try c.decode(SettingPayload.self,     forKey: .setting)
        selectedCharacters = try c.decode([CharacterPayload].self, forKey: .selectedCharacters)
        selectedStorySpark = try c.decodeIfPresent(StorySparkPayload.self, forKey: .selectedStorySpark)
        selectedAftertaste = try c.decodeIfPresent(AftertastePayload.self, forKey: .selectedAftertaste)
        selectedRelationships  = try c.decode([RelationshipPayload].self,   forKey: .selectedRelationships)
        selectedThemeQuestions = try c.decode([ThemeQuestionPayload].self,  forKey: .selectedThemeQuestions)
        selectedMotifs         = try c.decode([MotifPayload].self,          forKey: .selectedMotifs)
        storyNonNegotiables    = try c.decodeIfPresent([String].self,       forKey: .storyNonNegotiables) ?? []
        creativeDirection = try c.decodeIfPresent([String: String].self, forKey: .creativeDirection)
        promptPack         = try c.decode(PromptPackPayload.self,  forKey: .promptPack)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(schema,             forKey: .schema)
        try c.encode(version,            forKey: .version)
        try c.encode(project,            forKey: .project)
        try c.encode(setting,            forKey: .setting)
        try c.encode(selectedCharacters, forKey: .selectedCharacters)
        // Encode as null rather than omitting when nil, so the keys are always present.
        if let spark = selectedStorySpark { try c.encode(spark, forKey: .selectedStorySpark) }
        else                             { try c.encodeNil(forKey: .selectedStorySpark) }
        if let at = selectedAftertaste   { try c.encode(at,    forKey: .selectedAftertaste) }
        else                             { try c.encodeNil(forKey: .selectedAftertaste) }
        try c.encode(selectedRelationships,  forKey: .selectedRelationships)
        try c.encode(selectedThemeQuestions, forKey: .selectedThemeQuestions)
        try c.encode(selectedMotifs,         forKey: .selectedMotifs)
        try c.encode(storyNonNegotiables,    forKey: .storyNonNegotiables)
        try c.encodeIfPresent(creativeDirection, forKey: .creativeDirection)
        try c.encode(promptPack, forKey: .promptPack)
    }

    // MARK: Nested types

    struct ProjectPayload: Codable {
        let id: UUID
        let name: String
        let summary: String
        let readingLevel: String
        let contentRating: String
        let intimacyRating: String
        let audienceNotes: String

        init(id: UUID, name: String, summary: String,
             readingLevel: String = "", contentRating: String = "", intimacyRating: String = "unspecified", audienceNotes: String = "") {
            self.id = id
            self.name = name
            self.summary = summary
            self.readingLevel = readingLevel
            self.contentRating = contentRating
            self.intimacyRating = StoryIntimacyRating.storageValue(for: intimacyRating)
            self.audienceNotes = audienceNotes
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id      = try c.decode(UUID.self,   forKey: .id)
            name    = try c.decode(String.self, forKey: .name)
            summary = try c.decode(String.self, forKey: .summary)
            readingLevel  = try c.decodeIfPresent(String.self, forKey: .readingLevel)  ?? ""
            contentRating = try c.decodeIfPresent(String.self, forKey: .contentRating) ?? ""
            intimacyRating = StoryIntimacyRating.storageValue(for: try c.decodeIfPresent(String.self, forKey: .intimacyRating))
            audienceNotes = try c.decodeIfPresent(String.self, forKey: .audienceNotes) ?? ""
        }
    }

    struct SettingPayload: Codable {
        /// Mirrors `promptPack.includeProjectSetting`.
        let included: Bool
        // Basic
        let summary: String
        let domains: [String]
        let constraints: [String]
        let themes: [String]
        let season: String
        // Advanced
        let worldRules: [String]
        let historicalPressure: String
        let politicalForces: String
        let socialOrder: String
        let environmentalPressure: String
        let technologyLevel: String
        let mythicFrame: String
        /// Always present — empty string when not set.
        let instructionBias: String
        // Literary
        let religiousPressure: String
        let economicPressure: String
        let taboos: [String]
        let institutions: [String]
        let dominantValues: [String]
        let hiddenTruths: [String]

        init(
            included: Bool, summary: String, domains: [String], constraints: [String], themes: [String], season: String,
            worldRules: [String], historicalPressure: String, politicalForces: String, socialOrder: String,
            environmentalPressure: String, technologyLevel: String, mythicFrame: String, instructionBias: String,
            religiousPressure: String, economicPressure: String, taboos: [String], institutions: [String],
            dominantValues: [String], hiddenTruths: [String]
        ) {
            self.included = included
            self.summary = summary
            self.domains = domains
            self.constraints = constraints
            self.themes = themes
            self.season = season
            self.worldRules = worldRules
            self.historicalPressure = historicalPressure
            self.politicalForces = politicalForces
            self.socialOrder = socialOrder
            self.environmentalPressure = environmentalPressure
            self.technologyLevel = technologyLevel
            self.mythicFrame = mythicFrame
            self.instructionBias = instructionBias
            self.religiousPressure = religiousPressure
            self.economicPressure = economicPressure
            self.taboos = taboos
            self.institutions = institutions
            self.dominantValues = dominantValues
            self.hiddenTruths = hiddenTruths
        }

        private enum CodingKeys: String, CodingKey {
            case included, summary, domains, constraints, themes, season, worldRules
            case historicalPressure, politicalForces, socialOrder, environmentalPressure
            case technologyLevel, mythicFrame, instructionBias, religiousPressure
            case economicPressure, taboos, institutions, dominantValues, hiddenTruths
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            included = try c.decodeIfPresent(Bool.self, forKey: .included) ?? false
            summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
            domains = try c.decodeIfPresent([String].self, forKey: .domains) ?? []
            constraints = try c.decodeIfPresent([String].self, forKey: .constraints) ?? []
            themes = try c.decodeIfPresent([String].self, forKey: .themes) ?? []
            season = try c.decodeIfPresent(String.self, forKey: .season) ?? ""
            worldRules = try c.decodeIfPresent([String].self, forKey: .worldRules) ?? []
            historicalPressure = try c.decodeIfPresent(String.self, forKey: .historicalPressure) ?? ""
            politicalForces = try c.decodeIfPresent(String.self, forKey: .politicalForces) ?? ""
            socialOrder = try c.decodeIfPresent(String.self, forKey: .socialOrder) ?? ""
            environmentalPressure = try c.decodeIfPresent(String.self, forKey: .environmentalPressure) ?? ""
            technologyLevel = try c.decodeIfPresent(String.self, forKey: .technologyLevel) ?? ""
            mythicFrame = try c.decodeIfPresent(String.self, forKey: .mythicFrame) ?? ""
            instructionBias = try c.decodeIfPresent(String.self, forKey: .instructionBias) ?? ""
            religiousPressure = try c.decodeIfPresent(String.self, forKey: .religiousPressure) ?? ""
            economicPressure = try c.decodeIfPresent(String.self, forKey: .economicPressure) ?? ""
            taboos = try c.decodeIfPresent([String].self, forKey: .taboos) ?? []
            institutions = try c.decodeIfPresent([String].self, forKey: .institutions) ?? []
            dominantValues = try c.decodeIfPresent([String].self, forKey: .dominantValues) ?? []
            hiddenTruths = try c.decodeIfPresent([String].self, forKey: .hiddenTruths) ?? []
        }
    }

    struct CharacterPayload: Codable {
        let id: UUID
        // Basic
        let name: String
        let roles: [String]
        let goals: [String]
        let preferences: [String]
        let resources: [String]
        let failurePatterns: [String]
        // Advanced
        let fears: [String]
        let flaws: [String]
        let secrets: [String]
        let wounds: [String]
        let contradictions: [String]
        let needs: [String]
        let obsessions: [String]
        let attachments: [String]
        /// Always present — empty string when not set.
        let notes: String
        /// Always present — empty string when not set.
        let instructionBias: String
        // Literary
        let selfDeceptions: [String]
        let identityConflicts: [String]
        let moralLines: [String]
        let breakingPoints: [String]
        let virtues: [String]
        let publicMask: String
        let privateLogic: String
        let speechStyle: String
        let arcStart: String
        let arcEnd: String
        let coreLie: String
        let coreTruth: String
        let reputation: String
        let status: String
    }

    struct StorySparkPayload: Codable {
        let id: UUID
        // Basic
        let title: String
        let situation: String
        let stakes: String
        /// Always present — empty string when not set.
        let twist: String
        // Advanced
        let urgency: String
        let threat: String
        let opportunity: String
        let complication: String
        let clock: String
        // Literary
        let triggerEvent: String
        let initialImbalance: String
        let falseResolution: String
        let reversalPotential: String
    }

    struct AftertastePayload: Codable {
        let id: UUID
        // Basic
        let label: String
        /// Always present — empty string when not set.
        let note: String
        // Advanced
        let emotionalResidue: String
        let endingTexture: String
        let desiredAmbiguityLevel: String
        // Literary
        let readerQuestionLeftOpen: String
        let lastImageFeeling: String
        var readerReaction: String? = nil
        var emotionalProfile: [String]? = nil
        var endingCharacteristics: [String]? = nil
        var avoid: [String]? = nil
    }

    struct RelationshipPayload: Codable {
        let id: UUID
        // Basic
        let name: String
        let relationshipType: String
        let tension: String
        let loyalty: String
        let fear: String
        let desire: String
        // Advanced
        let dependency: String
        let history: String
        let powerBalance: String
        let resentment: String
        let misunderstanding: String
        let unspokenTruth: String
        // Literary
        let whatEachWantsFromTheOther: String
        let whatWouldBreakIt: String
        let whatWouldTransformIt: String
        let notes: String
    }

    struct ThemeQuestionPayload: Codable {
        let id: UUID
        // Basic
        let question: String
        // Advanced
        let coreTension: String
        let valueConflict: String
        // Literary
        let moralFaultLine: String
        let endingTruth: String
        let notes: String
    }

    struct MotifPayload: Codable {
        let id: UUID
        // Basic
        let label: String
        let category: String
        // Advanced
        let meaning: String
        let examples: [String]
        // Literary
        let notes: String
    }

    struct PromptPackPayload: Codable {
        let id: UUID
        let name: String
        let includeProjectSetting: Bool
        /// Always present — empty string when not set.
        let notes: String
        /// Always present — empty string when not set.
        let instructionBias: String

        init(id: UUID, name: String, includeProjectSetting: Bool, notes: String, instructionBias: String) {
            self.id = id
            self.name = name
            self.includeProjectSetting = includeProjectSetting
            self.notes = notes
            self.instructionBias = instructionBias
        }
    }
}
