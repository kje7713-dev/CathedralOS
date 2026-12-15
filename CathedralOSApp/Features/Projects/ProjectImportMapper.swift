import Foundation

enum ProjectImportMapper {

    static func map(_ payload: ProjectImportExportPayload, asIndependentRecoveryCopy: Bool = false) -> StoryProject {
        let displayName = asIndependentRecoveryCopy ? "\(payload.project.name) (Recovered Copy)" : payload.project.name
        let project = StoryProject(name: displayName)
        if !asIndependentRecoveryCopy {
            if let projectID = payload.project.id.flatMap(UUID.init(uuidString:)) {
                project.id = projectID
            }
            project.lineageID = payload.project.lineageID.flatMap(UUID.init(uuidString:))
                ?? payload.project.id.flatMap(UUID.init(uuidString:))
                ?? project.id
        }
        project.summary = payload.project.summary
        project.notes = payload.project.notes
        project.readingLevel = payload.project.readingLevel
        project.contentRating = payload.project.contentRating
        project.intimacyRating = StoryIntimacyRating.storageValue(for: payload.project.intimacyRating)
        project.audienceNotes = payload.project.audienceNotes

        if let sp = payload.setting {
            let setting = ProjectSetting()
            if !asIndependentRecoveryCopy, let settingID = sp.id.flatMap(UUID.init(uuidString:)) {
                setting.id = settingID
            }
            setting.summary = sp.summary
            setting.domains = sp.domains
            setting.constraints = sp.constraints
            setting.themes = sp.themes
            setting.season = sp.season
            setting.worldRules = sp.worldRules
            setting.historicalPressure = sp.historicalPressure.nilIfEmpty
            setting.politicalForces = sp.politicalForces.nilIfEmpty
            setting.socialOrder = sp.socialOrder.nilIfEmpty
            setting.environmentalPressure = sp.environmentalPressure.nilIfEmpty
            setting.technologyLevel = sp.technologyLevel.nilIfEmpty
            setting.mythicFrame = sp.mythicFrame.nilIfEmpty
            setting.instructionBias = sp.instructionBias.nilIfEmpty
            setting.religiousPressure = sp.religiousPressure.nilIfEmpty
            setting.economicPressure = sp.economicPressure.nilIfEmpty
            setting.taboos = sp.taboos
            setting.institutions = sp.institutions
            setting.dominantValues = sp.dominantValues
            setting.hiddenTruths = sp.hiddenTruths
            setting.fieldLevel = validatedFieldLevel(sp.fieldLevel)
            setting.enabledFieldGroups = sp.enabledFieldGroups
            project.projectSetting = setting
        }

        // Build characters and track old-ID (string) → new-ID mapping.
        // Accepts both real UUID strings and symbolic IDs like "char_1".
        var charIDMap: [String: UUID] = [:]
        var characters: [StoryCharacter] = []
        for cp in payload.characters {
            let char = StoryCharacter(name: cp.name)
            if !asIndependentRecoveryCopy, let characterID = UUID(uuidString: cp.id) {
                char.id = characterID
            }
            charIDMap[cp.id] = char.id
            char.roles = cp.roles
            char.goals = cp.goals
            char.preferences = cp.preferences
            char.resources = cp.resources
            char.failurePatterns = cp.failurePatterns
            char.fears = cp.fears
            char.flaws = cp.flaws
            char.secrets = cp.secrets
            char.wounds = cp.wounds
            char.contradictions = cp.contradictions
            char.needs = cp.needs
            char.obsessions = cp.obsessions
            char.attachments = cp.attachments
            char.notes = cp.notes.nilIfEmpty
            char.instructionBias = cp.instructionBias.nilIfEmpty
            char.selfDeceptions = cp.selfDeceptions
            char.identityConflicts = cp.identityConflicts
            char.moralLines = cp.moralLines
            char.breakingPoints = cp.breakingPoints
            char.virtues = cp.virtues
            char.publicMask = cp.publicMask.nilIfEmpty
            char.privateLogic = cp.privateLogic.nilIfEmpty
            char.speechStyle = cp.speechStyle.nilIfEmpty
            char.arcStart = cp.arcStart.nilIfEmpty
            char.arcEnd = cp.arcEnd.nilIfEmpty
            char.coreLie = cp.coreLie.nilIfEmpty
            char.coreTruth = cp.coreTruth.nilIfEmpty
            char.reputation = cp.reputation.nilIfEmpty
            char.status = cp.status.nilIfEmpty
            char.fieldLevel = validatedFieldLevel(cp.fieldLevel)
            char.enabledFieldGroups = cp.enabledFieldGroups
            characters.append(char)
        }
        project.characters = characters

        var sparkIDMap: [String: UUID] = [:]
        let sparks: [StorySpark] = payload.storySparks.map { sp in
            let spark = StorySpark(title: sp.title, situation: sp.situation, stakes: sp.stakes)
            if !asIndependentRecoveryCopy, let sparkID = UUID(uuidString: sp.id) {
                spark.id = sparkID
            }
            sparkIDMap[sp.id] = spark.id
            spark.twist = sp.twist.nilIfEmpty
            spark.urgency = sp.urgency.nilIfEmpty
            spark.threat = sp.threat.nilIfEmpty
            spark.opportunity = sp.opportunity.nilIfEmpty
            spark.complication = sp.complication.nilIfEmpty
            spark.clock = sp.clock.nilIfEmpty
            spark.triggerEvent = sp.triggerEvent.nilIfEmpty
            spark.initialImbalance = sp.initialImbalance.nilIfEmpty
            spark.falseResolution = sp.falseResolution.nilIfEmpty
            spark.reversalPotential = sp.reversalPotential.nilIfEmpty
            spark.fieldLevel = validatedFieldLevel(sp.fieldLevel)
            spark.enabledFieldGroups = sp.enabledFieldGroups
            return spark
        }
        project.storySparks = sparks

        var aftertasteIDMap: [String: UUID] = [:]
        let aftertastes: [Aftertaste] = payload.aftertastes.map { ap in
            let at = Aftertaste(label: ap.label)
            if !asIndependentRecoveryCopy, let aftertasteID = UUID(uuidString: ap.id) {
                at.id = aftertasteID
            }
            aftertasteIDMap[ap.id] = at.id
            at.note = ap.note.nilIfEmpty
            at.emotionalResidue = ap.emotionalResidue.nilIfEmpty
            at.endingTexture = ap.endingTexture.nilIfEmpty
            at.desiredAmbiguityLevel = ap.desiredAmbiguityLevel.nilIfEmpty
            at.readerQuestionLeftOpen = ap.readerQuestionLeftOpen.nilIfEmpty
            at.lastImageFeeling = ap.lastImageFeeling.nilIfEmpty
            at.readerReaction = ap.readerReaction
            at.emotionalProfile = ap.emotionalProfile
            at.endingCharacteristics = ap.endingCharacteristics
            at.avoid = ap.avoid
            at.fieldLevel = validatedFieldLevel(ap.fieldLevel)
            at.enabledFieldGroups = ap.enabledFieldGroups
            return at
        }
        project.aftertastes = aftertastes

        var relationshipIDMap: [String: UUID] = [:]
        let relationships: [StoryRelationship] = payload.relationships.map { rp in
            let resolvedSourceID = charIDMap[rp.sourceCharacterID] ?? UUID()
            let resolvedTargetID = charIDMap[rp.targetCharacterID] ?? UUID()
            let rel = StoryRelationship(
                name: rp.name,
                sourceCharacterID: resolvedSourceID,
                targetCharacterID: resolvedTargetID,
                relationshipType: rp.relationshipType
            )
            if !asIndependentRecoveryCopy, let relationshipID = UUID(uuidString: rp.id) {
                rel.id = relationshipID
            }
            relationshipIDMap[rp.id] = rel.id
            rel.tension = rp.tension.nilIfEmpty
            rel.loyalty = rp.loyalty.nilIfEmpty
            rel.fear = rp.fear.nilIfEmpty
            rel.desire = rp.desire.nilIfEmpty
            rel.dependency = rp.dependency.nilIfEmpty
            rel.history = rp.history.nilIfEmpty
            rel.powerBalance = rp.powerBalance.nilIfEmpty
            rel.resentment = rp.resentment.nilIfEmpty
            rel.misunderstanding = rp.misunderstanding.nilIfEmpty
            rel.unspokenTruth = rp.unspokenTruth.nilIfEmpty
            rel.whatEachWantsFromTheOther = rp.whatEachWantsFromTheOther.nilIfEmpty
            rel.whatWouldBreakIt = rp.whatWouldBreakIt.nilIfEmpty
            rel.whatWouldTransformIt = rp.whatWouldTransformIt.nilIfEmpty
            rel.notes = rp.notes.nilIfEmpty
            rel.fieldLevel = validatedFieldLevel(rp.fieldLevel)
            rel.enabledFieldGroups = rp.enabledFieldGroups
            return rel
        }
        project.relationships = relationships

        var themeQuestionIDMap: [String: UUID] = [:]
        let themeQuestions: [ThemeQuestion] = payload.themeQuestions.map { tp in
            let tq = ThemeQuestion(question: tp.question)
            if !asIndependentRecoveryCopy, let themeQuestionID = UUID(uuidString: tp.id) {
                tq.id = themeQuestionID
            }
            themeQuestionIDMap[tp.id] = tq.id
            tq.coreTension = tp.coreTension.nilIfEmpty
            tq.valueConflict = tp.valueConflict.nilIfEmpty
            tq.moralFaultLine = tp.moralFaultLine.nilIfEmpty
            tq.endingTruth = tp.endingTruth.nilIfEmpty
            tq.notes = tp.notes.nilIfEmpty
            tq.fieldLevel = validatedFieldLevel(tp.fieldLevel)
            tq.enabledFieldGroups = tp.enabledFieldGroups
            return tq
        }
        project.themeQuestions = themeQuestions

        var motifIDMap: [String: UUID] = [:]
        let motifs: [Motif] = payload.motifs.map { mp in
            let motif = Motif(label: mp.label, category: mp.category)
            if !asIndependentRecoveryCopy, let motifID = UUID(uuidString: mp.id) {
                motif.id = motifID
            }
            motifIDMap[mp.id] = motif.id
            motif.meaning = mp.meaning.nilIfEmpty
            motif.examples = mp.examples
            motif.notes = mp.notes.nilIfEmpty
            motif.fieldLevel = validatedFieldLevel(mp.fieldLevel)
            motif.enabledFieldGroups = mp.enabledFieldGroups
            return motif
        }
        project.motifs = motifs

        // MARK: - Story Arc + Outline (novel-building, PR #2e)

        var arcIDMap: [String: UUID] = [:]
        var beatIDMap: [String: UUID] = [:]
        let storyArcs: [StoryArc] = payload.storyArcs.map { ap in
            let arc = StoryArc()
            if !asIndependentRecoveryCopy, let arcID = ap.id.flatMap(UUID.init(uuidString:)) {
                arc.id = arcID
            }
            if let oldID = ap.id { arcIDMap[oldID] = arc.id }
            if let templateID = ap.templateID.flatMap(UUID.init(uuidString:)) {
                arc.templateID = templateID
            }
            if let customizationsString = ap.customizationsData,
               let data = customizationsString.data(using: .utf8) {
                arc.customizationsData = data
            }
            arc.project = project

            let beats: [StoryArcBeat] = ap.beats.map { bp in
                let beat = StoryArcBeat(
                    position: bp.position,
                    role: bp.role,
                    label: bp.label,
                    details: bp.details
                )
                if !asIndependentRecoveryCopy, let beatID = bp.id.flatMap(UUID.init(uuidString:)) {
                    beat.id = beatID
                }
                if let oldID = bp.id { beatIDMap[oldID] = beat.id }
                beat.storyArc = arc
                return beat
            }
            arc.beats = beats
            return arc
        }
        project.storyArcs = storyArcs

        let outlines: [Outline] = payload.outlines.map { op in
            let outline = Outline(name: op.name)
            // A recovery copy is not the previously accepted server outline.
            outline.acceptanceRevision = asIndependentRecoveryCopy ? nil : op.acceptanceRevision
            if !asIndependentRecoveryCopy, let outlineID = op.id.flatMap(UUID.init(uuidString:)) {
                outline.id = outlineID
            }
            outline.storyArcID = op.storyArcID.flatMap {
                asIndependentRecoveryCopy ? arcIDMap[$0] : UUID(uuidString: $0)
            }
            outline.project = project

            // Leave the existing import contract unchanged. A recovery copy
            // must retain nested sections from the backup, however.
            let sectionPayloads = asIndependentRecoveryCopy
                ? op.sections
                : op.sections.filter { $0.parentID == nil }
            var sectionIDMap: [String: OutlineSection] = [:]
            let sections = sectionPayloads.map { sp in
                let section = OutlineSection(
                    position: sp.position,
                    title: sp.title,
                    summary: sp.summary
                )
                if !asIndependentRecoveryCopy, let sectionID = sp.id.flatMap(UUID.init(uuidString:)) {
                    section.id = sectionID
                }
                if let oldID = sp.id { sectionIDMap[oldID] = section }
                section.coreSummary = sp.coreSummary
                section.expandedSummary = sp.expandedSummary
                section.container = sp.container
                section.pov = sp.pov
                section.terminalBeat = sp.terminalBeat
                section.entryState = sp.entryState
                section.dramaticEvent = sp.dramaticEvent
                section.resultingChange = sp.resultingChange
                section.terminalState = sp.terminalState
                section.targetWords = sp.targetWords
                section.targetWordsMin = sp.targetWordsMin
                section.targetWordsMax = sp.targetWordsMax
                section.status = sp.status
                section.storyArcBeatID = sp.storyArcBeatID.flatMap {
                    asIndependentRecoveryCopy ? beatIDMap[$0] : UUID(uuidString: $0)
                }
                section.recipeRequirementIDs = sp.recipeRequirementIDs
                section.outline = outline
                return section
            }
            if asIndependentRecoveryCopy {
                for (section, payload) in zip(sections, sectionPayloads) {
                    guard let parent = payload.parentID.flatMap({ sectionIDMap[$0] }),
                          parent !== section else { continue }
                    section.parent = parent
                }
            }
            outline.sections = sections
            return outline
        }
        project.outlines = outlines

        // MARK: - Prompt Packs (cloud sync round-trip, PR #2f)

        let promptPacks: [PromptPack] = payload.promptPacks.map { pp in
            let pack = PromptPack(name: pp.name)
            if !asIndependentRecoveryCopy, let packID = pp.id.flatMap(UUID.init(uuidString:)) {
                pack.id = packID
            }
            pack.selectedCharacterIDs = pp.selectedCharacterIDs.compactMap {
                asIndependentRecoveryCopy ? charIDMap[$0] : UUID(uuidString: $0)
            }
            pack.selectedStorySparkID = pp.selectedStorySparkID.flatMap {
                asIndependentRecoveryCopy ? sparkIDMap[$0] : UUID(uuidString: $0)
            }
            pack.selectedAftertasteID = pp.selectedAftertasteID.flatMap {
                asIndependentRecoveryCopy ? aftertasteIDMap[$0] : UUID(uuidString: $0)
            }
            pack.notes = pp.notes
            pack.instructionBias = pp.instructionBias
            pack.storyNonNegotiables = pp.storyNonNegotiables ?? []
            pack.creativeDirection = pp.creativeDirection ?? [:]
            pack.includeProjectSetting = pp.includeProjectSetting
            pack.selectedRelationshipIDs = pp.selectedRelationshipIDs.compactMap {
                asIndependentRecoveryCopy ? relationshipIDMap[$0] : UUID(uuidString: $0)
            }
            pack.selectedThemeQuestionIDs = pp.selectedThemeQuestionIDs.compactMap {
                asIndependentRecoveryCopy ? themeQuestionIDMap[$0] : UUID(uuidString: $0)
            }
            pack.selectedMotifIDs = pp.selectedMotifIDs.compactMap {
                asIndependentRecoveryCopy ? motifIDMap[$0] : UUID(uuidString: $0)
            }
            pack.project = project
            return pack
        }
        project.promptPacks = promptPacks

        return project
    }

    // MARK: - Helpers

    private static func validatedFieldLevel(_ rawValue: String) -> String {
        FieldLevel(rawValue: rawValue) != nil ? rawValue : FieldLevel.basic.rawValue
    }
}
