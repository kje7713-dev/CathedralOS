import Foundation

struct ProjectImportExportPayload: Codable {

    let schema: String
    let version: Int
    let project: ProjectPayload
    let setting: SettingPayload?
    let characters: [CharacterPayload]
    let storySparks: [StorySparkPayload]
    let aftertastes: [AftertastePayload]
    let relationships: [RelationshipPayload]
    let themeQuestions: [ThemeQuestionPayload]
    let motifs: [MotifPayload]
    let storyArcs: [StoryArcPayload]
    let outlines: [OutlinePayload]
    let promptPacks: [PromptPackPayload]

    // MARK: - CodingKeys

    enum CodingKeys: String, CodingKey {
        case schema, version, project, setting
        case characters, storySparks, aftertastes, relationships
        case themeQuestions, motifs
        case storyArcs, outlines
        case promptPacks
    }

    // MARK: - Decoder

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        schema         = try c.decode(String.self, forKey: .schema)
        version        = try c.decode(Int.self,    forKey: .version)
        project        = try c.decode(ProjectPayload.self, forKey: .project)
        setting        = try c.decodeIfPresent(SettingPayload.self, forKey: .setting)
        characters     = try c.decode([CharacterPayload].self, forKey: .characters)
        storySparks    = try c.decode([StorySparkPayload].self, forKey: .storySparks)
        aftertastes    = try c.decode([AftertastePayload].self, forKey: .aftertastes)
        relationships  = try c.decode([RelationshipPayload].self, forKey: .relationships)
        themeQuestions = try c.decode([ThemeQuestionPayload].self, forKey: .themeQuestions)
        motifs         = try c.decode([MotifPayload].self, forKey: .motifs)
        // Novel-building payloads: optional for backward-compat with v1 snapshots.
        storyArcs      = try c.decodeIfPresent([StoryArcPayload].self, forKey: .storyArcs) ?? []
        outlines       = try c.decodeIfPresent([OutlinePayload].self, forKey: .outlines) ?? []
        promptPacks    = try c.decodeIfPresent([PromptPackPayload].self, forKey: .promptPacks) ?? []
    }

    // MARK: - Explicit memberwise init

    init(
        schema: String,
        version: Int,
        project: ProjectPayload,
        setting: SettingPayload?,
        characters: [CharacterPayload],
        storySparks: [StorySparkPayload],
        aftertastes: [AftertastePayload],
        relationships: [RelationshipPayload],
        themeQuestions: [ThemeQuestionPayload],
        motifs: [MotifPayload],
        storyArcs: [StoryArcPayload],
        outlines: [OutlinePayload],
        promptPacks: [PromptPackPayload]
    ) {
        self.schema = schema
        self.version = version
        self.project = project
        self.setting = setting
        self.characters = characters
        self.storySparks = storySparks
        self.aftertastes = aftertastes
        self.relationships = relationships
        self.themeQuestions = themeQuestions
        self.motifs = motifs
        self.storyArcs = storyArcs
        self.outlines = outlines
        self.promptPacks = promptPacks
    }

    // MARK: - Nested Types

    struct ProjectPayload: Codable {
        let id: String?
        let lineageID: String?
        let name: String
        let summary: String
        let notes: String
        let tags: [String]
        let readingLevel: String
        let contentRating: String
        let intimacyRating: String
        let audienceNotes: String

        init(
            id: String? = nil,
            lineageID: String? = nil,
            name: String,
            summary: String,
            notes: String,
            tags: [String],
            readingLevel: String = "",
            contentRating: String = "",
            intimacyRating: String = "unspecified",
            audienceNotes: String = ""
        ) {
            self.id = id
            self.lineageID = lineageID
            self.name = name
            self.summary = summary
            self.notes = notes
            self.tags = tags
            self.readingLevel = readingLevel
            self.contentRating = contentRating
            self.intimacyRating = StoryIntimacyRating.storageValue(for: intimacyRating)
            self.audienceNotes = audienceNotes
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id           = try c.decodeIfPresent(String.self, forKey: .id)
            lineageID    = try c.decodeIfPresent(String.self, forKey: .lineageID)
            name         = try c.decode(String.self,   forKey: .name)
            summary      = try c.decode(String.self,   forKey: .summary)
            notes        = try c.decode(String.self,   forKey: .notes)
            tags         = try c.decode([String].self, forKey: .tags)
            readingLevel = try c.decodeIfPresent(String.self, forKey: .readingLevel) ?? ""
            contentRating = try c.decodeIfPresent(String.self, forKey: .contentRating) ?? ""
            intimacyRating = StoryIntimacyRating.storageValue(for: try c.decodeIfPresent(String.self, forKey: .intimacyRating))
            audienceNotes = try c.decodeIfPresent(String.self, forKey: .audienceNotes) ?? ""
        }
    }

    struct SettingPayload: Codable {
        let id: String?
        let summary: String
        let domains: [String]
        let constraints: [String]
        let themes: [String]
        let season: String
        let worldRules: [String]
        let historicalPressure: String
        let politicalForces: String
        let socialOrder: String
        let environmentalPressure: String
        let technologyLevel: String
        let mythicFrame: String
        let instructionBias: String
        let religiousPressure: String
        let economicPressure: String
        let taboos: [String]
        let institutions: [String]
        let dominantValues: [String]
        let hiddenTruths: [String]
        let fieldLevel: String
        let enabledFieldGroups: [String]
    }

    struct CharacterPayload: Codable {
        let id: String
        let name: String
        // Basic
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
        let notes: String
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
        let fieldLevel: String
        let enabledFieldGroups: [String]
    }

    struct StorySparkPayload: Codable {
        let id: String
        let title: String
        let situation: String
        let stakes: String
        let twist: String
        let urgency: String
        let threat: String
        let opportunity: String
        let complication: String
        let clock: String
        let triggerEvent: String
        let initialImbalance: String
        let falseResolution: String
        let reversalPotential: String
        let fieldLevel: String
        let enabledFieldGroups: [String]
    }

    struct AftertastePayload: Codable {
        let id: String
        let label: String
        let note: String
        let emotionalResidue: String
        let endingTexture: String
        let desiredAmbiguityLevel: String
        let readerQuestionLeftOpen: String
        let lastImageFeeling: String
        let fieldLevel: String
        let enabledFieldGroups: [String]
        var readerReaction: String? = nil
        var emotionalProfile: [String]? = nil
        var endingCharacteristics: [String]? = nil
        var avoid: [String]? = nil
    }

    struct RelationshipPayload: Codable {
        let id: String
        let name: String
        let sourceCharacterID: String
        let targetCharacterID: String
        let relationshipType: String
        let tension: String
        let loyalty: String
        let fear: String
        let desire: String
        let dependency: String
        let history: String
        let powerBalance: String
        let resentment: String
        let misunderstanding: String
        let unspokenTruth: String
        let whatEachWantsFromTheOther: String
        let whatWouldBreakIt: String
        let whatWouldTransformIt: String
        let notes: String
        let fieldLevel: String
        let enabledFieldGroups: [String]
    }

    struct ThemeQuestionPayload: Codable {
        let id: String
        let question: String
        let coreTension: String
        let valueConflict: String
        let moralFaultLine: String
        let endingTruth: String
        let notes: String
        let fieldLevel: String
        let enabledFieldGroups: [String]
    }

    struct MotifPayload: Codable {
        let id: String
        let label: String
        let category: String
        let meaning: String
        let examples: [String]
        let notes: String
        let fieldLevel: String
        let enabledFieldGroups: [String]
    }

    // MARK: - Novel-building payloads (cloud sync round-trip for StoryArc + Outline)

    struct StoryArcPayload: Codable {
        let id: String?
        let localProjectID: String
        let lineageID: String?
        let templateID: String?
        /// JSON-encoded `customizationsData` bytes as a UTF-8 string. nil if empty.
        let customizationsData: String?
        let beats: [StoryArcBeatPayload]
    }

    struct StoryArcBeatPayload: Codable {
        let id: String?
        let position: Int
        let role: String
        let label: String
        let details: String
    }

    struct OutlinePayload: Codable {
        let id: String?
        let localProjectID: String
        let lineageID: String?
        let storyArcID: String?
        let name: String
        let sections: [OutlineSectionPayload]
        var acceptanceRevision: UUID? = nil
    }

    struct OutlineSectionPayload: Codable {
        let coreSummary: String?
        let expandedSummary: String?
        let id: String?
        let position: Int
        let title: String
        let summary: String
        let container: String?
        let pov: String?
        let terminalBeat: String?
        let entryState: String?
        let dramaticEvent: String?
        let resultingChange: String?
        let terminalState: String?
        let targetWords: Int?
        let targetWordsMin: Int?
        let targetWordsMax: Int?
        let status: String
        let parentID: String?
        let storyArcBeatID: String?
        let recipeRequirementIDs: [String]

        enum CodingKeys: String, CodingKey {
            case id, position, title, summary, coreSummary, expandedSummary, container, pov, terminalBeat, entryState, dramaticEvent, resultingChange, terminalState, targetWords, targetWordsMin, targetWordsMax, status, parentID, storyArcBeatID, recipeRequirementIDs
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decodeIfPresent(String.self, forKey: .id)
            position = try c.decode(Int.self, forKey: .position)
            title = try c.decode(String.self, forKey: .title)
            summary = try c.decode(String.self, forKey: .summary)
            coreSummary = try c.decodeIfPresent(String.self, forKey: .coreSummary)
            expandedSummary = try c.decodeIfPresent(String.self, forKey: .expandedSummary)
            container = try c.decodeIfPresent(String.self, forKey: .container)
            pov = try c.decodeIfPresent(String.self, forKey: .pov)
            terminalBeat = try c.decodeIfPresent(String.self, forKey: .terminalBeat)
            entryState = try c.decodeIfPresent(String.self, forKey: .entryState)
            dramaticEvent = try c.decodeIfPresent(String.self, forKey: .dramaticEvent)
            resultingChange = try c.decodeIfPresent(String.self, forKey: .resultingChange)
            terminalState = try c.decodeIfPresent(String.self, forKey: .terminalState)
            targetWords = try c.decodeIfPresent(Int.self, forKey: .targetWords)
            targetWordsMin = try c.decodeIfPresent(Int.self, forKey: .targetWordsMin)
            targetWordsMax = try c.decodeIfPresent(Int.self, forKey: .targetWordsMax)
            status = try c.decode(String.self, forKey: .status)
            parentID = try c.decodeIfPresent(String.self, forKey: .parentID)
            storyArcBeatID = try c.decodeIfPresent(String.self, forKey: .storyArcBeatID)
            recipeRequirementIDs = try c.decodeIfPresent([String].self, forKey: .recipeRequirementIDs) ?? []
        }

        init(id: String?, position: Int, title: String, summary: String, container: String?, pov: String?, terminalBeat: String?, entryState: String? = nil, dramaticEvent: String? = nil, resultingChange: String? = nil, terminalState: String? = nil, targetWords: Int? = nil, targetWordsMin: Int? = nil, targetWordsMax: Int? = nil, status: String, parentID: String?, storyArcBeatID: String?, recipeRequirementIDs: [String] = [], coreSummary: String? = nil, expandedSummary: String? = nil) {
            self.coreSummary = coreSummary
            self.expandedSummary = expandedSummary
            self.id = id
            self.position = position
            self.title = title
            self.summary = summary
            self.container = container
            self.pov = pov
            self.terminalBeat = terminalBeat
            self.entryState = entryState
            self.dramaticEvent = dramaticEvent
            self.resultingChange = resultingChange
            self.terminalState = terminalState
            self.targetWords = targetWords
            self.targetWordsMin = targetWordsMin
            self.targetWordsMax = targetWordsMax
            self.status = status
            self.parentID = parentID
            self.storyArcBeatID = storyArcBeatID
            self.recipeRequirementIDs = recipeRequirementIDs
        }
    }
    struct PromptPackPayload: Codable {
        let id: String?
        let localProjectID: String
        let lineageID: String?
        let name: String
        let selectedCharacterIDs: [String]
        let selectedStorySparkID: String?
        let selectedAftertasteID: String?
        let notes: String?
        let instructionBias: String?
        let storyNonNegotiables: [String]?
        var creativeDirection: [String: String]? = nil
        let includeProjectSetting: Bool
        let selectedRelationshipIDs: [String]
        let selectedThemeQuestionIDs: [String]
        let selectedMotifIDs: [String]
    }

}
