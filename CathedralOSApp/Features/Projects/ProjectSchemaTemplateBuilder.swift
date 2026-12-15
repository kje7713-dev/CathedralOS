import Foundation
import SwiftData
import os

// MARK: - Schema Template Modes

enum SchemaTemplateMode {
    /// Empty-field structure for machine authoring from scratch.
    case blank
    /// Annotated structure with concise placeholder guidance for user + LLM co-authoring.
    case annotated
    /// Full representative example payload to teach the expected shape.
    case example
}

enum ProjectSchemaTemplateBuilder {

    static let schemaIdentifier = "cathedralos.project_schema"
    static let schemaVersion = 1

    // MARK: - LLM Instruction Block

    static let llmInstructionBlock = """
    TASK TYPE: SERIALIZATION — NOT CREATIVE WRITING.
    You are producing a machine-importable JSON payload for CathedralOS. \
    The output will be fed to a strict JSON parser with no tolerance for formatting drift. \
    If any instruction conflicts with prose quality or stylistic preference, \
    machine-import safety wins without exception.

    OUTPUT MUST BE ASCII-ONLY:
    Use ASCII characters only inside all string values and keys. \
    The importer rejects any non-ASCII character anywhere in the payload. \
    Do not use typographic punctuation for style under any circumstance.

    FORBIDDEN CHARACTERS (do not use any of these):
    - Curly/smart double quotes: \u{201C} \u{201D} (use straight " instead)
    - Curly/smart apostrophes: \u{2018} \u{2019} (use straight ' instead)
    - Em dash: \u{2014} (use hyphen - instead)
    - En dash: \u{2013} (use hyphen - instead)
    - Horizontal ellipsis: \u{2026} (use three periods ... instead)
    - Non-breaking space: \u{00A0} (use a normal space instead)
    - Any other non-ASCII Unicode punctuation or symbol

    PERMITTED PUNCTUATION ONLY:
    comma, period, colon, semicolon, question mark, exclamation mark, \
    hyphen-minus, parentheses, brackets, slash, straight quotes, straight apostrophe

    HARD RULES (import will be rejected if broken):
    1. "schema" must remain exactly: "cathedralos.project_schema" — do not change it.
    2. "version" must remain exactly: 1 — as a JSON integer, not a string.
    3. "project"."name" must be a non-empty, non-whitespace string. It is the only required field.
    4. Every "sourceCharacterID" and "targetCharacterID" in the "relationships" array \
    must exactly match an "id" value from the "characters" array. \
    Symbolic IDs like "char_1", "char_2" may be used as-is and will be remapped on import.

    FORMAT RULES (the output must be raw importable JSON):
    5. Return a single top-level JSON object only. The output must parse with a strict JSON parser.
    6. Do not wrap in markdown code fences (no ```json). \
    Do not include any explanation, commentary, or text outside the JSON object.
    7. Use only straight ASCII double quotes " for all keys and string values. \
    Never use curly or smart quotes such as \u{201C} or \u{201D}.
    8. Do not remove any keys — every key in the template must appear in your output.
    9. Use "" for optional text fields you are not filling in.
    10. Use [] for optional array fields you are not filling in.
    11. "fieldLevel" must be one of: "basic", "advanced", or "literary". Use "basic" if unsure.
    12. "enabledFieldGroups" is reserved for internal use — always set it to [].
    13. "setting" must appear in your output. \
    If there is no world-building context, set "setting": null instead of omitting it.

    FINAL COMPLIANCE PASS — before responding, verify:
    - All required keys are present and none have been removed.
    - "schema" is exactly "cathedralos.project_schema".
    - "version" is exactly the integer 1 (not a string).
    - Every relationship "sourceCharacterID" and "targetCharacterID" matches an existing character "id".
    - Every "enabledFieldGroups" is [].
    - Every "fieldLevel" is "basic", "advanced", or "literary".
    - No markdown code fences, commentary, or text appears outside the JSON object.
    - The entire output contains only ASCII characters — no curly quotes, no dashes other than \
    hyphen-minus, no ellipsis character, no non-breaking spaces, no typographic Unicode.

    Fill in the following JSON template with an original, complete story project:
    """

    // MARK: - Unified LLM Prompt (instructions + template, single copyable block)

    /// Returns a single copyable string suitable for pasting into an LLM:
    /// the full instruction block followed by the JSON template for the given mode.
    static func buildLLMPrompt(mode: SchemaTemplateMode) -> String {
        llmInstructionBlock + "\n\n" + buildJSON(mode: mode)
    }

    // MARK: - JSON Dispatcher

    static func buildJSON(mode: SchemaTemplateMode) -> String {
        switch mode {
        case .blank:    return buildBlankJSON()
        case .annotated: return buildAnnotatedJSON()
        case .example:  return buildExampleJSON()
        }
    }

    // MARK: - Blank Schema (machine use)

    static func buildBlank() -> ProjectImportExportPayload {
        ProjectImportExportPayload(
            schema: schemaIdentifier,
            version: schemaVersion,
            project: .init(name: "", summary: "", notes: "", tags: [],
                           readingLevel: "", contentRating: "", audienceNotes: ""),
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
    }

    static func buildBlankJSON() -> String {
        encode(buildBlank())
    }

    // MARK: - Annotated JSON Template (user + LLM co-authoring)

    static func buildAnnotatedJSON() -> String {
        // Symbolic IDs — stable, non-random, internally consistent.
        let char1ID = "char_1"
        let char2ID = "char_2"

        let char1 = ProjectImportExportPayload.CharacterPayload(
            id: char1ID,
            name: "(fill: character full name)",
            roles: ["(fill: protagonist, antagonist, mentor, etc.)"],
            goals: ["(fill: what this character wants)"],
            preferences: ["(fill: what this character prefers or avoids)"],
            resources: ["(fill: skills, tools, or assets)"],
            failurePatterns: ["(fill: recurring behavior that causes failure)"],
            fears: ["(fill: what this character fears)"],
            flaws: ["(fill: a character flaw)"],
            secrets: ["(fill: something hidden from others)"],
            wounds: ["(fill: past trauma or wound)"],
            contradictions: ["(fill: an internal contradiction)"],
            needs: ["(fill: what this character truly needs)"],
            obsessions: ["(fill: what this character fixates on)"],
            attachments: ["(fill: person, object, or idea they cling to)"],
            notes: "",
            instructionBias: "(fill: LLM tone instruction for this character)",
            selfDeceptions: [],
            identityConflicts: [],
            moralLines: [],
            breakingPoints: [],
            virtues: [],
            publicMask: "(fill: how they present to the world)",
            privateLogic: "(fill: how they reason privately)",
            speechStyle: "(fill: how they speak)",
            arcStart: "(fill: where they begin emotionally)",
            arcEnd: "(fill: where they end up)",
            coreLie: "(fill: the lie at their core)",
            coreTruth: "(fill: the truth they must accept)",
            reputation: "(fill: how others see them)",
            status: "(fill: social or economic status)",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let char2 = ProjectImportExportPayload.CharacterPayload(
            id: char2ID,
            name: "(fill: second character full name)",
            roles: ["(fill: role)"],
            goals: ["(fill: what this character wants)"],
            preferences: [],
            resources: [],
            failurePatterns: [],
            fears: [],
            flaws: [],
            secrets: [],
            wounds: [],
            contradictions: [],
            needs: [],
            obsessions: [],
            attachments: [],
            notes: "",
            instructionBias: "",
            selfDeceptions: [],
            identityConflicts: [],
            moralLines: [],
            breakingPoints: [],
            virtues: [],
            publicMask: "",
            privateLogic: "",
            speechStyle: "",
            arcStart: "",
            arcEnd: "",
            coreLie: "",
            coreTruth: "",
            reputation: "",
            status: "",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let relationship = ProjectImportExportPayload.RelationshipPayload(
            id: "rel_1",
            name: "(fill: relationship name or descriptor)",
            sourceCharacterID: char1ID,
            targetCharacterID: char2ID,
            relationshipType: "(fill: ally, rival, mentor, lover, etc.)",
            tension: "(fill: source of tension)",
            loyalty: "(fill: degree or nature of loyalty)",
            fear: "(fill: what each fears about the other)",
            desire: "(fill: what each wants from the other)",
            dependency: "(fill: dependency dynamic)",
            history: "(fill: shared history)",
            powerBalance: "(fill: who holds power and why)",
            resentment: "(fill: what causes resentment)",
            misunderstanding: "(fill: a core misunderstanding)",
            unspokenTruth: "(fill: something neither says aloud)",
            whatEachWantsFromTheOther: "(fill: the deeper want)",
            whatWouldBreakIt: "(fill: the breaking point)",
            whatWouldTransformIt: "(fill: what could transform it)",
            notes: "",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let spark = ProjectImportExportPayload.StorySparkPayload(
            id: "spark_1",
            title: "(fill: spark title)",
            situation: "(fill: describe the opening situation)",
            stakes: "(fill: what is at stake)",
            twist: "(fill: an unexpected complication, optional)",
            urgency: "(fill: why this must happen now)",
            threat: "(fill: the threatening force)",
            opportunity: "(fill: the opportunity presented)",
            complication: "(fill: what makes it harder)",
            clock: "(fill: a ticking clock element)",
            triggerEvent: "(fill: the inciting incident)",
            initialImbalance: "(fill: the disrupted equilibrium)",
            falseResolution: "(fill: a misleading resolution)",
            reversalPotential: "(fill: where the story could reverse)",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let aftertaste = ProjectImportExportPayload.AftertastePayload(
            id: "aftertaste_1",
            label: "(fill: aftertaste label)",
            note: "(fill: note on the ending feeling)",
            emotionalResidue: "(fill: emotion that lingers)",
            endingTexture: "(fill: quality of the ending)",
            desiredAmbiguityLevel: "(fill: how ambiguous the ending feels)",
            readerQuestionLeftOpen: "(fill: question left unanswered)",
            lastImageFeeling: "(fill: final image or feeling)",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let theme = ProjectImportExportPayload.ThemeQuestionPayload(
            id: "theme_1",
            question: "(fill: the central thematic question)",
            coreTension: "(fill: the tension driving the theme)",
            valueConflict: "(fill: two values in conflict)",
            moralFaultLine: "(fill: the moral division explored)",
            endingTruth: "(fill: what the ending reveals)",
            notes: "",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let motif = ProjectImportExportPayload.MotifPayload(
            id: "motif_1",
            label: "(fill: motif label)",
            category: "(fill: image, symbol, sound, color, etc.)",
            meaning: "(fill: what this motif represents)",
            examples: ["(fill: an instance of this motif in the story)"],
            notes: "",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let setting = ProjectImportExportPayload.SettingPayload(
            id: "setting_1",
            summary: "(fill: describe the world, time period, geography)",
            domains: ["(fill: domain such as Politics or Magic)"],
            constraints: ["(fill: a rule or limitation of this world)"],
            themes: ["(fill: a central theme)"],
            season: "(fill: season or time of year)",
            worldRules: ["(fill: a law of physics or society)"],
            historicalPressure: "(fill: recent historical event shaping this world)",
            politicalForces: "(fill: dominant political tension)",
            socialOrder: "(fill: class structure or social hierarchy)",
            environmentalPressure: "(fill: environmental challenge)",
            technologyLevel: "(fill: technology era or capability)",
            mythicFrame: "(fill: myth or legend underlying the world)",
            instructionBias: "(fill: tone or style instruction for LLM)",
            religiousPressure: "(fill: religious or spiritual tension)",
            economicPressure: "(fill: economic tension or scarcity)",
            taboos: ["(fill: forbidden act or belief)"],
            institutions: ["(fill: a powerful institution)"],
            dominantValues: ["(fill: a core cultural value)"],
            hiddenTruths: ["(fill: a secret the world conceals)"],
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let payload = ProjectImportExportPayload(
            schema: schemaIdentifier,
            version: schemaVersion,
            project: .init(
                id: "project_1",
                name: "(fill: your story project title)",
                summary: "(fill: a one-paragraph summary of your story)",
                notes: "",
                tags: ["(fill: genre or tag)"],
                readingLevel: "(fill: early_reader, middle_grade, young_adult, adult, or custom)",
                contentRating: "(fill: g, pg, pg_13, r, or custom)",
                audienceNotes: "(fill: optional tone or audience guidance for LLM output)"
            ),
            setting: setting,
            characters: [char1, char2],
            storySparks: [spark],
            aftertastes: [aftertaste],
            relationships: [relationship],
            themeQuestions: [theme],
            motifs: [motif],
            storyArcs: [],
            outlines: [],
            promptPacks: []
        )

        return encode(payload)
    }

    // MARK: - Example JSON Template (teach the expected shape)

    static func buildExampleJSON() -> String {
        let char1ID = "char_1"
        let char2ID = "char_2"

        let char1 = ProjectImportExportPayload.CharacterPayload(
            id: char1ID,
            name: "Mira Voss",
            roles: ["protagonist"],
            goals: ["Find the origin of the signal before the military does"],
            preferences: ["Works alone", "Prefers darkness and silence"],
            resources: ["Signal decryption skills", "Stolen access badge"],
            failurePatterns: ["Pushes away help until it's too late"],
            fears: ["Being erased from the historical record"],
            flaws: ["Arrogance disguised as self-sufficiency"],
            secrets: ["She was the one who first broadcast the original signal"],
            wounds: ["Her research partner disappeared three years ago"],
            contradictions: ["Craves recognition but destroys every bridge that offers it"],
            needs: ["To accept that she can't carry the truth alone"],
            obsessions: ["The recurring tone embedded in the signal"],
            attachments: ["A handwritten note she found in her partner's old locker"],
            notes: "",
            instructionBias: "Portray her as precise and controlled with flashes of raw grief.",
            selfDeceptions: ["She tells herself she doesn't miss anyone"],
            identityConflicts: ["Scientist vs. witness", "Loyal vs. self-protective"],
            moralLines: ["Will not destroy evidence even if it implicates her"],
            breakingPoints: ["Proof that her partner chose to disappear"],
            virtues: ["Ruthless intellectual honesty"],
            publicMask: "Detached professional",
            privateLogic: "If I understand it fully, I can control what happens next",
            speechStyle: "Clipped, technical, rarely uses first person",
            arcStart: "Isolated and certain",
            arcEnd: "Connected and uncertain",
            coreLie: "The truth is enough, I don't need anyone",
            coreTruth: "Understanding without witness is just loneliness",
            reputation: "Brilliant but unreliable",
            status: "Suspended researcher, unofficial contractor",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let char2 = ProjectImportExportPayload.CharacterPayload(
            id: char2ID,
            name: "Daan Aerts",
            roles: ["antagonist"],
            goals: ["Control the signal and suppress its origin story"],
            preferences: ["Order over truth", "Institutional loyalty"],
            resources: ["Military clearance", "Team of analysts"],
            failurePatterns: ["Mistakes suppression for resolution"],
            fears: ["History deciding he was wrong"],
            flaws: ["Confuses loyalty with morality"],
            secrets: ["He destroyed the original transmission logs"],
            wounds: ["Lost a squad because of bad intelligence he trusted too much"],
            contradictions: ["Believes in doing what's right but defines right by outcomes"],
            needs: ["To grieve the people his choices cost"],
            obsessions: ["Containment and control of narratives"],
            attachments: ["An old photograph of the squad he lost"],
            notes: "",
            instructionBias: "Portray him as principled and dangerous, not cartoonishly villainous.",
            selfDeceptions: [],
            identityConflicts: [],
            moralLines: [],
            breakingPoints: [],
            virtues: ["Genuine care for the people under his command"],
            publicMask: "Measured authority",
            privateLogic: "",
            speechStyle: "Formal, deliberate, never raises his voice",
            arcStart: "",
            arcEnd: "",
            coreLie: "",
            coreTruth: "",
            reputation: "Effective and feared",
            status: "Senior military intelligence officer",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let relationship = ProjectImportExportPayload.RelationshipPayload(
            id: "rel_1",
            name: "Mira / Daan",
            sourceCharacterID: char1ID,
            targetCharacterID: char2ID,
            relationshipType: "adversary",
            tension: "She wants the truth public; he needs it buried",
            loyalty: "None — they were never on the same side",
            fear: "She fears he'll succeed; he fears she'll make him the villain",
            desire: "She wants acknowledgment; he wants her to stop",
            dependency: "Each needs the other to justify their own choices",
            history: "He signed the order that shut down her lab",
            powerBalance: "He holds institutional power; she holds the actual evidence",
            resentment: "She blames him for her partner's disappearance",
            misunderstanding: "He thinks she's reckless; she thinks he's cruel",
            unspokenTruth: "They both believe they are protecting the same thing",
            whatEachWantsFromTheOther: "She wants a confession; he wants her silence",
            whatWouldBreakIt: "If either discovers the other had the same original motive",
            whatWouldTransformIt: "Shared grief over the partner they both failed",
            notes: "",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let spark = ProjectImportExportPayload.StorySparkPayload(
            id: "spark_1",
            title: "The Signal Returns",
            situation: "A dormant signal recorded three years ago suddenly reactivates on a closed military frequency.",
            stakes: "If decoded publicly, it will expose a cover-up. If suppressed, it will disappear forever.",
            twist: "The signal appears to be responding to Mira's own research broadcasts.",
            urgency: "The military has a 48-hour window before the satellite array reorients and the signal is gone.",
            threat: "Daan's team is already moving to intercept and destroy all records.",
            opportunity: "Mira has a partial decryption from her suspended research that nobody else has.",
            complication: "Her access to the equipment she needs requires going through someone she burned three years ago.",
            clock: "48 hours before the satellite window closes.",
            triggerEvent: "An anonymous package arrives at Mira's door containing a frequency key she recognizes.",
            initialImbalance: "The signal that should not exist is back, and only she can read it.",
            falseResolution: "Mira decrypts the first layer and believes she has the full truth — she doesn't.",
            reversalPotential: "The source of the signal is not who she assumed.",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let aftertaste = ProjectImportExportPayload.AftertastePayload(
            id: "aftertaste_1",
            label: "Open Signal",
            note: "The ending should feel like a transmission still in progress.",
            emotionalResidue: "A quiet, unresolvable grief alongside something like relief",
            endingTexture: "Still, cold, vast — like deep space at close range",
            desiredAmbiguityLevel: "The truth is known but what to do with it is not",
            readerQuestionLeftOpen: "Will she broadcast it or protect the people it would destroy?",
            lastImageFeeling: "Mira alone in the dark, the signal playing through her headphones, finger hovering over send.",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let theme = ProjectImportExportPayload.ThemeQuestionPayload(
            id: "theme_1",
            question: "Does truth have an obligation to be witnessed, even when witnessing destroys?",
            coreTension: "The ethics of disclosure vs. the cost of exposure",
            valueConflict: "Transparency vs. protection",
            moralFaultLine: "Who decides what the public can survive knowing",
            endingTruth: "Truth without witness is just noise; witness without courage is just complicity",
            notes: "",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let motif = ProjectImportExportPayload.MotifPayload(
            id: "motif_1",
            label: "The Recurring Tone",
            category: "Sound",
            meaning: "The signal that no one can explain represents the parts of us that outlast the systems built to erase them",
            examples: [
                "The opening frequency that Mira first recorded three years ago",
                "The hum Mira hears when she's close to something true",
                "The final scene: the signal playing through her headphones"
            ],
            notes: "",
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let setting = ProjectImportExportPayload.SettingPayload(
            id: "setting_1",
            summary: "A near-future surveillance state where military intelligence and civilian research overlap uncomfortably. Cold, bureaucratic, technically advanced.",
            domains: ["Military Intelligence", "Signal Research", "Surveillance Infrastructure"],
            constraints: ["All civilian research is subject to military review", "Signal frequencies above a certain range require clearance"],
            themes: ["Institutional opacity", "The persistence of suppressed truth"],
            season: "Late autumn — the cold is always present",
            worldRules: ["Information is property; owning it has consequences"],
            historicalPressure: "A classified incident three years ago was never publicly explained — everyone knows it happened",
            politicalForces: "Military-civilian research partnership officially exists; in practice the military has unilateral override",
            socialOrder: "Credentialed researchers have status; suspended ones are ghosts",
            environmentalPressure: "",
            technologyLevel: "Near-future — AI-assisted signal analysis, satellite arrays, biometric access systems",
            mythicFrame: "The signal as oracle — something speaking from beyond the reach of institutions",
            instructionBias: "Cold, precise, with flashes of something ancient and uncontainable.",
            religiousPressure: "",
            economicPressure: "Research funding is entirely military-controlled after the incident",
            taboos: ["Publicly naming the incident", "Contacting former colleagues without clearance"],
            institutions: ["The Signal Oversight Bureau", "The Civilian Research Collective (now largely defunded)"],
            dominantValues: ["Order", "Containment", "Institutional loyalty"],
            hiddenTruths: ["The original signal was not an anomaly — it was a response to human transmission"],
            fieldLevel: "basic",
            enabledFieldGroups: []
        )

        let payload = ProjectImportExportPayload(
            schema: schemaIdentifier,
            version: schemaVersion,
            project: .init(
                id: "project_1",
                name: "The Signal",
                summary: "A suspended researcher races to decode a reactivated military signal before the man who shut down her lab buries it permanently — and discovers the signal has been responding to her all along.",
                notes: "",
                tags: ["sci-fi", "thriller", "surveillance"],
                readingLevel: "adult",
                contentRating: "pg_13",
                audienceNotes: "Prioritize psychological tension over action. Keep the tone cold and precise."
            ),
            setting: setting,
            characters: [char1, char2],
            storySparks: [spark],
            aftertastes: [aftertaste],
            relationships: [relationship],
            themeQuestions: [theme],
            motifs: [motif],
            storyArcs: [],
            outlines: [],
            promptPacks: []
        )

        return encode(payload)
    }

    // MARK: - Build From Project

    static func build(project: StoryProject, modelContext: ModelContext) -> ProjectImportExportPayload {
        let projectID: UUID? = project.id
        let authoritativePromptPacks = (try? modelContext.fetch(FetchDescriptor<PromptPack>(
            predicate: #Predicate<PromptPack> { pack in pack.project?.id == projectID }
        ))) ?? []
        let authoritativeStoryArcs = (try? modelContext.fetch(FetchDescriptor<StoryArc>(
            predicate: #Predicate<StoryArc> { arc in arc.project?.id == projectID }
        ))) ?? []
        let authoritativeOutlines = (try? modelContext.fetch(FetchDescriptor<Outline>(
            predicate: #Predicate<Outline> { outline in outline.project?.id == projectID }
        ))) ?? []

        let settingPayload: ProjectImportExportPayload.SettingPayload?
        if let s = project.projectSetting {
            let historicalPressure: String = s.historicalPressure ?? ""
            let politicalForces: String = s.politicalForces ?? ""
            let socialOrder: String = s.socialOrder ?? ""
            let environmentalPressure: String = s.environmentalPressure ?? ""
            let technologyLevel: String = s.technologyLevel ?? ""
            let mythicFrame: String = s.mythicFrame ?? ""
            let settingInstructionBias: String = s.instructionBias ?? ""
            let religiousPressure: String = s.religiousPressure ?? ""
            let economicPressure: String = s.economicPressure ?? ""
            settingPayload = ProjectImportExportPayload.SettingPayload(
                id: s.id.uuidString,
                summary: s.summary,
                domains: s.domains,
                constraints: s.constraints,
                themes: s.themes,
                season: s.season,
                worldRules: s.worldRules,
                historicalPressure: historicalPressure,
                politicalForces: politicalForces,
                socialOrder: socialOrder,
                environmentalPressure: environmentalPressure,
                technologyLevel: technologyLevel,
                mythicFrame: mythicFrame,
                instructionBias: settingInstructionBias,
                religiousPressure: religiousPressure,
                economicPressure: economicPressure,
                taboos: s.taboos,
                institutions: s.institutions,
                dominantValues: s.dominantValues,
                hiddenTruths: s.hiddenTruths,
                fieldLevel: s.fieldLevel,
                enabledFieldGroups: s.enabledFieldGroups
            )
        } else {
            settingPayload = nil
        }

        let characterPayloads = project.characters.map { c -> ProjectImportExportPayload.CharacterPayload in
            let charNotes: String = c.notes ?? ""
            let charInstructionBias: String = c.instructionBias ?? ""
            let publicMask: String = c.publicMask ?? ""
            let privateLogic: String = c.privateLogic ?? ""
            let speechStyle: String = c.speechStyle ?? ""
            let arcStart: String = c.arcStart ?? ""
            let arcEnd: String = c.arcEnd ?? ""
            let coreLie: String = c.coreLie ?? ""
            let coreTruth: String = c.coreTruth ?? ""
            let reputation: String = c.reputation ?? ""
            let status: String = c.status ?? ""
            return ProjectImportExportPayload.CharacterPayload(
                id: c.id.uuidString,
                name: c.name,
                roles: c.roles,
                goals: c.goals,
                preferences: c.preferences,
                resources: c.resources,
                failurePatterns: c.failurePatterns,
                fears: c.fears,
                flaws: c.flaws,
                secrets: c.secrets,
                wounds: c.wounds,
                contradictions: c.contradictions,
                needs: c.needs,
                obsessions: c.obsessions,
                attachments: c.attachments,
                notes: charNotes,
                instructionBias: charInstructionBias,
                selfDeceptions: c.selfDeceptions,
                identityConflicts: c.identityConflicts,
                moralLines: c.moralLines,
                breakingPoints: c.breakingPoints,
                virtues: c.virtues,
                publicMask: publicMask,
                privateLogic: privateLogic,
                speechStyle: speechStyle,
                arcStart: arcStart,
                arcEnd: arcEnd,
                coreLie: coreLie,
                coreTruth: coreTruth,
                reputation: reputation,
                status: status,
                fieldLevel: c.fieldLevel,
                enabledFieldGroups: c.enabledFieldGroups
            )
        }

        let sparkPayloads = project.storySparks.map { s -> ProjectImportExportPayload.StorySparkPayload in
            let twist: String = s.twist ?? ""
            let urgency: String = s.urgency ?? ""
            let threat: String = s.threat ?? ""
            let opportunity: String = s.opportunity ?? ""
            let complication: String = s.complication ?? ""
            let clock: String = s.clock ?? ""
            let triggerEvent: String = s.triggerEvent ?? ""
            let initialImbalance: String = s.initialImbalance ?? ""
            let falseResolution: String = s.falseResolution ?? ""
            let reversalPotential: String = s.reversalPotential ?? ""
            return ProjectImportExportPayload.StorySparkPayload(
                id: s.id.uuidString,
                title: s.title,
                situation: s.situation,
                stakes: s.stakes,
                twist: twist,
                urgency: urgency,
                threat: threat,
                opportunity: opportunity,
                complication: complication,
                clock: clock,
                triggerEvent: triggerEvent,
                initialImbalance: initialImbalance,
                falseResolution: falseResolution,
                reversalPotential: reversalPotential,
                fieldLevel: s.fieldLevel,
                enabledFieldGroups: s.enabledFieldGroups
            )
        }

        let aftertastePayloads = project.aftertastes.map { a -> ProjectImportExportPayload.AftertastePayload in
            let note: String = a.note ?? ""
            let emotionalResidue: String = a.emotionalResidue ?? ""
            let endingTexture: String = a.endingTexture ?? ""
            let desiredAmbiguityLevel: String = a.desiredAmbiguityLevel ?? ""
            let readerQuestionLeftOpen: String = a.readerQuestionLeftOpen ?? ""
            let lastImageFeeling: String = a.lastImageFeeling ?? ""
            return ProjectImportExportPayload.AftertastePayload(
                id: a.id.uuidString,
                label: a.label,
                note: note,
                emotionalResidue: emotionalResidue,
                endingTexture: endingTexture,
                desiredAmbiguityLevel: desiredAmbiguityLevel,
                readerQuestionLeftOpen: readerQuestionLeftOpen,
                lastImageFeeling: lastImageFeeling,
                fieldLevel: a.fieldLevel,
                enabledFieldGroups: a.enabledFieldGroups,
                readerReaction: a.readerReaction,
                emotionalProfile: a.emotionalProfile,
                endingCharacteristics: a.endingCharacteristics,
                avoid: a.avoid
            )
        }

        let relationshipPayloads = project.relationships.map { r -> ProjectImportExportPayload.RelationshipPayload in
            let tension: String = r.tension ?? ""
            let loyalty: String = r.loyalty ?? ""
            let fear: String = r.fear ?? ""
            let desire: String = r.desire ?? ""
            let dependency: String = r.dependency ?? ""
            let history: String = r.history ?? ""
            let powerBalance: String = r.powerBalance ?? ""
            let resentment: String = r.resentment ?? ""
            let misunderstanding: String = r.misunderstanding ?? ""
            let unspokenTruth: String = r.unspokenTruth ?? ""
            let whatEachWantsFromTheOther: String = r.whatEachWantsFromTheOther ?? ""
            let whatWouldBreakIt: String = r.whatWouldBreakIt ?? ""
            let whatWouldTransformIt: String = r.whatWouldTransformIt ?? ""
            let relNotes: String = r.notes ?? ""
            return ProjectImportExportPayload.RelationshipPayload(
                id: r.id.uuidString,
                name: r.name,
                sourceCharacterID: r.sourceCharacterID.uuidString,
                targetCharacterID: r.targetCharacterID.uuidString,
                relationshipType: r.relationshipType,
                tension: tension,
                loyalty: loyalty,
                fear: fear,
                desire: desire,
                dependency: dependency,
                history: history,
                powerBalance: powerBalance,
                resentment: resentment,
                misunderstanding: misunderstanding,
                unspokenTruth: unspokenTruth,
                whatEachWantsFromTheOther: whatEachWantsFromTheOther,
                whatWouldBreakIt: whatWouldBreakIt,
                whatWouldTransformIt: whatWouldTransformIt,
                notes: relNotes,
                fieldLevel: r.fieldLevel,
                enabledFieldGroups: r.enabledFieldGroups
            )
        }

        let themePayloads = project.themeQuestions.map { t in
            ProjectImportExportPayload.ThemeQuestionPayload(
                id: t.id.uuidString,
                question: t.question,
                coreTension: t.coreTension ?? "",
                valueConflict: t.valueConflict ?? "",
                moralFaultLine: t.moralFaultLine ?? "",
                endingTruth: t.endingTruth ?? "",
                notes: t.notes ?? "",
                fieldLevel: t.fieldLevel,
                enabledFieldGroups: t.enabledFieldGroups
            )
        }

        let motifPayloads = project.motifs.map { m in
            ProjectImportExportPayload.MotifPayload(
                id: m.id.uuidString,
                label: m.label,
                category: m.category,
                meaning: m.meaning ?? "",
                examples: m.examples,
                notes: m.notes ?? "",
                fieldLevel: m.fieldLevel,
                enabledFieldGroups: m.enabledFieldGroups
            )
        }

        // MARK: Novel-building payloads (StoryArc + Outline)

        let storyArcPayloads = authoritativeStoryArcs.map { arc -> ProjectImportExportPayload.StoryArcPayload in
            // customizationsData is Data on the model — encode as UTF-8 string (JSON-encoded bytes).
            // Round-trip: nil/empty on the cloud decodes to nil on restore.
            let customizationsString: String? = arc.customizationsData.flatMap { data in
                String(data: data, encoding: .utf8)
            }

            // Use root StoryArcBeat fetch (not arc.beats) — the @Relationship
            // collection can retain deleted SwiftData objects and resurrect them.
            let beatPayloads: [ProjectImportExportPayload.StoryArcBeatPayload] = StoryArcSyncService
                .fetchAuthoritativeBeats(arc: arc, modelContext: modelContext)
                .map { beat in
                    ProjectImportExportPayload.StoryArcBeatPayload(
                        id: beat.id.uuidString,
                        position: beat.position,
                        role: beat.role,
                        label: beat.label,
                        details: beat.details
                    )
                }

            return ProjectImportExportPayload.StoryArcPayload(
                id: arc.id.uuidString,
                localProjectID: project.id.uuidString,
                lineageID: project.stableLineageID.uuidString,
                templateID: arc.templateID?.uuidString,
                customizationsData: customizationsString,
                beats: beatPayloads
            )
        }

        let outlinePayloads = authoritativeOutlines.map { outline -> ProjectImportExportPayload.OutlinePayload in
            // Do not serialize outline.sections directly. SwiftData relationship
            // collections can be incomplete/stale after background sync or a
            // delete; the persisted root fetch is authoritative for the cloud
            // snapshot. This also keeps snapshot uploads from silently shrinking
            // a project to whichever section the relationship cache happens to
            // contain.
            let outlineID = outline.id
            // Fetch ALL sections for this outline (including child sections) so the
            // Section Contract fields on grouped sub-sections survive the cloud
            // round-trip. PR #537 (fix the shit arc, PR3) closed the prior
            // "grouping is a follow-up" deferral; grouping is now first-class.
            let descriptor = FetchDescriptor<OutlineSection>(
                predicate: #Predicate<OutlineSection> { section in
                    section.outline?.id == outlineID
                }
            )
            let fetchedSections = (try? modelContext.fetch(descriptor)) ?? []
            // SwiftData may expose child rows through the parent relationship
            // before the inverse outline query is refreshed. Merge both views
            // so grouped sections cannot disappear from a snapshot.
            var authoritativeSections = fetchedSections
            var seenSectionIDs = Set(fetchedSections.map(\.id))
            func appendDescendants(_ section: OutlineSection) {
                for child in section.children where seenSectionIDs.insert(child.id).inserted {
                    authoritativeSections.append(child)
                    appendDescendants(child)
                }
            }
            for section in outline.sections { appendDescendants(section) }
            // Stable deterministic ordering: top-level sections first (by
            // position, then UUID as tie-breaker), then child sections grouped
            // by parent (by parent-UUID, position, UUID). Identical project
            // state must produce identical snapshots to avoid snapshot churn —
            // child groups commonly reuse positions such as 0, 1, 2, so the
            // UUID tie-breaker is required for a fully deterministic order.
            // NOTE: the import mapper does NOT depend on this order — its
            // two-pass reconciliation handles child-before-parent payloads
            // by creating every section in the first pass and resolving
            // parent references in the second pass.
            let topLevel = authoritativeSections.filter { $0.parent == nil }.sorted { lhs, rhs in
                if lhs.position != rhs.position { return lhs.position < rhs.position }
                return lhs.id.uuidString < rhs.id.uuidString
            }
            let children = authoritativeSections.filter { $0.parent != nil }.sorted { lhs, rhs in
                let lhsParent = lhs.parent?.id.uuidString ?? ""
                let rhsParent = rhs.parent?.id.uuidString ?? ""
                if lhsParent != rhsParent { return lhsParent < rhsParent }
                if lhs.position != rhs.position { return lhs.position < rhs.position }
                return lhs.id.uuidString < rhs.id.uuidString
            }
            let sortedSections = topLevel + children
            let sectionPayloads: [ProjectImportExportPayload.OutlineSectionPayload] = sortedSections
                .map { section in
                    ProjectImportExportPayload.OutlineSectionPayload(
                        id: section.id.uuidString,
                        position: section.position,
                        title: section.title,
                        summary: section.summary,
                        container: section.container,
                        pov: section.pov,
                        terminalBeat: section.terminalBeat,
                        entryState: section.entryState,
                        dramaticEvent: section.dramaticEvent,
                        resultingChange: section.resultingChange,
                        terminalState: section.terminalState,
                        targetWords: section.targetWords,
                        targetWordsMin: section.targetWordsMin,
                        targetWordsMax: section.targetWordsMax,
                        status: section.status,
                        parentID: section.parent?.id.uuidString,
                        storyArcBeatID: section.storyArcBeatID?.uuidString,
                        recipeRequirementIDs: section.recipeRequirementIDs,
                        coreSummary: section.coreSummary,
                        expandedSummary: section.expandedSummary
                    )
                }

            return ProjectImportExportPayload.OutlinePayload(
                id: outline.id.uuidString,
                localProjectID: project.id.uuidString,
                lineageID: project.stableLineageID.uuidString,
                // Serialize the persisted linkage exactly as stored on the
                // authoritative Outline row. Never infer it from a cached
                // project inverse relationship.
                storyArcID: outline.storyArcID?.uuidString,
                name: outline.name,
                sections: sectionPayloads,
                acceptanceRevision: outline.acceptanceRevision
            )
        }

        let promptPackPayloads = authoritativePromptPacks.map { pp -> ProjectImportExportPayload.PromptPackPayload in
            ProjectImportExportPayload.PromptPackPayload(
                id: pp.id.uuidString,
                localProjectID: project.id.uuidString,
                lineageID: project.stableLineageID.uuidString,
                name: pp.name,
                selectedCharacterIDs: pp.selectedCharacterIDs.map { $0.uuidString },
                selectedStorySparkID: pp.selectedStorySparkID?.uuidString,
                selectedAftertasteID: pp.selectedAftertasteID?.uuidString,
                notes: pp.notes,
                instructionBias: pp.instructionBias,
                storyNonNegotiables: pp.storyNonNegotiables,
                creativeDirection: pp.creativeDirection.isEmpty ? nil : pp.creativeDirection,
                includeProjectSetting: pp.includeProjectSetting,
                selectedRelationshipIDs: pp.selectedRelationshipIDs.map { $0.uuidString },
                selectedThemeQuestionIDs: pp.selectedThemeQuestionIDs.map { $0.uuidString },
                selectedMotifIDs: pp.selectedMotifIDs.map { $0.uuidString }
            )
        }

        return ProjectImportExportPayload(
            schema: schemaIdentifier,
            version: schemaVersion,
            project: .init(
                id: project.id.uuidString,
                lineageID: project.stableLineageID.uuidString,
                name: project.name,
                summary: project.summary,
                notes: project.notes,
                tags: [],
                readingLevel: project.readingLevel,
                contentRating: project.contentRating,
                intimacyRating: project.intimacyRating,
                audienceNotes: project.audienceNotes
            ),
            setting: settingPayload,
            characters: characterPayloads,
            storySparks: sparkPayloads,
            aftertastes: aftertastePayloads,
            relationships: relationshipPayloads,
            themeQuestions: themePayloads,
            motifs: motifPayloads,
            storyArcs: storyArcPayloads,
            outlines: outlinePayloads,
            promptPacks: promptPackPayloads
        )
    }

    // MARK: - Encoding Helper

    static func encodePayload(_ payload: ProjectImportExportPayload) -> String {
        encode(payload)
    }

    private static func encode(_ payload: ProjectImportExportPayload) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(payload),
              let json = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return json
    }
}

// MARK: - LocalProjectBackupService

struct LocalProjectBackupMetadata: Identifiable {
    let id = UUID()
    let url: URL
    let createdAt: Date
}

enum LocalProjectBackupError: LocalizedError {
    case noBackups
    case unreadableBackup
    case invalidBackup([ImportValidationIssue])

    var errorDescription: String? {
        switch self {
        case .noBackups:
            return "No local project backups were found."
        case .unreadableBackup:
            return "The latest backup file could not be read."
        case .invalidBackup(let issues):
            if let first = issues.first?.message {
                return "The latest backup is invalid: \(first)"
            }
            return "The latest backup is invalid."
        }
    }
}

final class LocalProjectBackupService: ProjectBackupDeletionServiceProtocol {

    static let shared = LocalProjectBackupService()

    // Retain only the newest 10 backups per project to cap local storage growth
    // while still keeping enough history for practical recovery.
    private let maxBackupsPerProject = 10
    private let backupDirectoryName = "ProjectBackups"
    private let fileManager: FileManager
    private let baseDirectory: URL?
    private let logger = Logger(subsystem: "CathedralOS", category: "ProjectBackup")

    init(baseDirectory: URL? = nil, fileManager: FileManager = .default) {
        self.baseDirectory = baseDirectory
        self.fileManager = fileManager
    }

    /// A backup is an on-device operation only. Uploads must go through the
    /// coordinator's recovery, acceptance, and tombstone gates.
    @discardableResult
    func backup(
        project: StoryProject,
        context: ModelContext,
        retainAllVersions: Bool = false
    ) -> URL? {
        let payload = ProjectSchemaTemplateBuilder.build(project: project, modelContext: context)
        guard let directory = ensureBackupDirectory() else {
            logger.error("Could not open the project backup directory")
            return nil
        }

        let timestamp = Self.timestampFormatter.string(from: Date())
        let marker = retainAllVersions ? "-recovery" : ""
        let prefix = "project-\(project.id.uuidString)-\(timestamp)\(marker)"
        let primaryURL = directory.appendingPathComponent("\(prefix).json")
        let url = fileManager.fileExists(atPath: primaryURL.path)
            ? directory.appendingPathComponent("\(prefix)-\(UUID().uuidString).json")
            : primaryURL
        do {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            let data = try encoder.encode(payload)
            // Incidental background saves must not prune the last distinct
            // versions by repeatedly appending an identical payload.
            if !retainAllVersions,
               let recent = sortedBackupURLs().first(where: {
                   $0.url.lastPathComponent.hasPrefix("project-\(project.id.uuidString)-")
               }),
               (try? Data(contentsOf: recent.url)) == data {
                return recent.url
            }
            try data.write(to: url, options: [.atomic])
            guard try Data(contentsOf: url) == data else {
                logger.error("Project backup failed readback verification")
                return nil
            }
            if !retainAllVersions { pruneBackups(forProjectID: project.id.uuidString) }
            return url
        } catch {
            logger.error("Project backup could not be written and verified")
            return nil
        }
    }

    func backupAllProjects(in modelContext: ModelContext) {
        let descriptor = FetchDescriptor<StoryProject>()
        guard let projects = try? modelContext.fetch(descriptor) else { return }
        for project in projects {
            _ = backup(project: project, context: modelContext)
        }
    }

    func backupCount() -> Int {
        guard let directory = ensureBackupDirectory(),
              let urls = try? fileManager.contentsOfDirectory(
                at: directory,
                includingPropertiesForKeys: [.creationDateKey],
                options: [.skipsHiddenFiles]
              ) else {
            return 0
        }
        return urls.filter { $0.pathExtension.lowercased() == "json" }.count
    }

    func hasBackups() -> Bool {
        backupCount() > 0
    }

    @discardableResult
    func deleteBackups(forProjectID projectID: String) throws -> Int {
        let prefix = "project-\(projectID)-".lowercased()
        var deletedCount = 0
        for backup in sortedBackupURLs()
            where backup.url.lastPathComponent.lowercased().hasPrefix(prefix) {
            do {
                try fileManager.removeItem(at: backup.url)
                deletedCount += 1
            } catch {
                logger.error(
                    "Could not delete backup for project \(projectID, privacy: .public): \(error.localizedDescription, privacy: .public)"
                )
                throw error
            }
        }
        return deletedCount
    }

    func latestBackup() -> LocalProjectBackupMetadata? {
        sortedBackupURLs().first
    }

    func restoreLatestProject(into modelContext: ModelContext) throws -> StoryProject {
        guard let latest = latestBackup() else {
            throw LocalProjectBackupError.noBackups
        }
        let data: Data
        do {
            data = try Data(contentsOf: latest.url)
        } catch {
            throw LocalProjectBackupError.unreadableBackup
        }
        guard let json = String(data: data, encoding: .utf8) else {
            throw LocalProjectBackupError.unreadableBackup
        }
        switch ProjectImportValidator.validate(jsonString: json) {
        case .success(let (payload, _)):
            let project = ProjectImportMapper.map(payload)
            modelContext.insert(project)
            return project
        case .failure(let error):
            throw LocalProjectBackupError.invalidBackup(error.issues)
        }
    }

    private func sortedBackupURLs() -> [LocalProjectBackupMetadata] {
        guard let directory = ensureBackupDirectory(),
              let urls = try? fileManager.contentsOfDirectory(
                at: directory,
                includingPropertiesForKeys: [.creationDateKey],
                options: [.skipsHiddenFiles]
              ) else {
            return []
        }

        return urls
            .filter { $0.pathExtension.lowercased() == "json" }
            .compactMap { url -> LocalProjectBackupMetadata? in
                let values = try? url.resourceValues(forKeys: [.creationDateKey])
                return LocalProjectBackupMetadata(
                    url: url,
                    createdAt: values?.creationDate ?? .distantPast
                )
            }
            .sorted { $0.createdAt > $1.createdAt }
    }

    private func pruneBackups(forProjectID projectID: String) {
        let matching = sortedBackupURLs().filter {
            $0.url.lastPathComponent.hasPrefix("project-\(projectID)-")
                && !$0.url.lastPathComponent.contains("-recovery")
        }
        guard matching.count > maxBackupsPerProject else { return }
        for backup in matching.dropFirst(maxBackupsPerProject) {
            try? fileManager.removeItem(at: backup.url)
        }
    }

    private func ensureBackupDirectory() -> URL? {
        do {
            let appSupport = try baseDirectory ?? fileManager.url(
                for: .applicationSupportDirectory,
                in: .userDomainMask,
                appropriateFor: nil,
                create: true
            )
            let directory = appSupport.appendingPathComponent(backupDirectoryName, isDirectory: true)
            if !fileManager.fileExists(atPath: directory.path) {
                try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
            }
            return directory
        } catch {
            return nil
        }
    }

    private static let timestampFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyyMMdd-HHmmssSSS"
        return formatter
    }()
}

enum GenerationOutputRecoveryProjectResolver {
    private static let fallbackProjectName = "Recovered Outputs"
    private static let recoveryNotePrefix = "Recovered generated outputs from "

    static func resolveProject(
        projectID: UUID? = nil,
        projectLineageID: UUID? = nil,
        projectName: String,
        in context: ModelContext,
        recoverySource: String
    ) -> StoryProject {
        if let existing = existingProject(
            projectID: projectID,
            projectLineageID: projectLineageID,
            projectName: projectName,
            in: context
        ) {
            return existing
        }

        let resolvedName = projectName.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            ?? fallbackProjectName
        let project = StoryProject(name: resolvedName)
        if let projectID {
            project.id = projectID
        }
        if let projectLineageID {
            project.lineageID = projectLineageID
        }
        project.notes = "\(recoveryNotePrefix)\(recoverySource)."
        context.insert(project)
        return project
    }

    static func existingProject(
        projectID: UUID? = nil,
        projectLineageID: UUID? = nil,
        projectName: String,
        in context: ModelContext
    ) -> StoryProject? {
        let projects = (try? context.fetch(FetchDescriptor<StoryProject>())) ?? []
        // PR-fix/canonical-rebind-on-cloud-sync: secondary hardening.
        // Order of preference for canonical-project identity:
        //   1. Stable lineage identity — authoritative across restored local
        //      copies and preferred over a transient local UUID.
        //   2. Local project `id` match.
        //   3. Name match (legacy/fallback recovery mechanism, retained
        //      for projects that never had lineage_id set).
        if let projectLineageID,
           let byLineage = projects.first(where: { $0.stableLineageID == projectLineageID }) {
            return byLineage
        }
        if let projectID, let byID = projects.first(where: { $0.id == projectID }) {
            return byID
        }

        let trimmedName = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedName.isEmpty {
            return projects.first {
                $0.name.trimmingCharacters(in: .whitespacesAndNewlines)
                    .localizedCaseInsensitiveCompare(fallbackProjectName) == .orderedSame
                    && $0.notes.hasPrefix(recoveryNotePrefix)
            }
        }
        return projects.first {
            $0.name.trimmingCharacters(in: .whitespacesAndNewlines)
                .localizedCaseInsensitiveCompare(trimmedName) == .orderedSame
        }
    }
}

struct LocalGenerationOutputBackupPayload: Codable {
    let localOutputID: String
    let projectID: String?
    let projectName: String
    let promptPackName: String
    let title: String
    let outputText: String
    let sourcePayloadJSON: String
    let model: String
    let generationAction: String
    let lengthMode: String
    let outputBudget: Int
    let status: String
    let syncStatus: String
    let syncErrorMessage: String?
    let createdAt: Date
    let updatedAt: Date
    let cloudGenerationOutputID: String?
    let cloudOwnerUserID: String?

    init(output: GenerationOutput) {
        self.localOutputID = output.id.uuidString
        self.projectID = output.project?.id.uuidString
        self.projectName = output.project?.name ?? ""
        self.promptPackName = output.sourcePromptPackName
        self.title = output.title
        self.outputText = output.outputText
        self.sourcePayloadJSON = output.sourcePayloadJSON
        self.model = output.modelName
        self.generationAction = output.generationAction
        self.lengthMode = output.generationLengthMode
        self.outputBudget = output.outputBudget
        self.status = output.status
        self.syncStatus = output.syncStatus
        self.syncErrorMessage = output.syncErrorMessage
        self.createdAt = output.createdAt
        self.updatedAt = output.updatedAt
        self.cloudGenerationOutputID = output.cloudGenerationOutputID.nilIfEmpty
        self.cloudOwnerUserID = output.cloudOwnerUserID.nilIfEmpty
    }

    enum CodingKeys: String, CodingKey {
        case localOutputID = "local_output_id"
        case projectID = "project_id"
        case projectName = "project_name"
        case promptPackName = "prompt_pack_name"
        case title
        case outputText = "output_text"
        case sourcePayloadJSON = "source_payload_json"
        case model
        case generationAction = "generation_action"
        case lengthMode = "length_mode"
        case outputBudget = "output_budget"
        case status
        case syncStatus = "sync_status"
        case syncErrorMessage = "sync_error_message"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
        case cloudGenerationOutputID = "cloud_generation_output_id"
        case cloudOwnerUserID = "cloud_owner_user_id"
    }
}

enum LocalGenerationOutputBackupError: LocalizedError {
    case noBackups
    case invalidBackup(URL)
    case persistenceFailed(Error)

    var errorDescription: String? {
        switch self {
        case .noBackups:
            return "No local generated-output backups were found."
        case .invalidBackup(let url):
            return "The generated-output backup at \(url.lastPathComponent) could not be restored."
        case .persistenceFailed(let error):
            return "Generated outputs were restored but could not be saved locally: \(error.localizedDescription)"
        }
    }
}

final class LocalGenerationOutputBackupService {
    static let shared = LocalGenerationOutputBackupService()

    private let backupDirectoryName = "GenerationOutputBackups"
    private let maxBackupsPerOutput = 10
    private let fileManager: FileManager
    private let baseDirectory: URL?
    private let logger = Logger(subsystem: "CathedralOS", category: "GenerationOutputBackup")

    init(baseDirectory: URL? = nil, fileManager: FileManager = .default) {
        self.baseDirectory = baseDirectory
        self.fileManager = fileManager
    }

    @discardableResult
    func backup(output: GenerationOutput, retainAllVersions: Bool = false) -> URL? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        encoder.dateEncodingStrategy = .iso8601

        guard let directory = ensureBackupDirectory() else {
            logger.error("Output backup skipped: could not create/open backup directory for output \(output.id.uuidString, privacy: .public)")
            return nil
        }

        do {
            let payload = LocalGenerationOutputBackupPayload(output: output)
            let data = try encoder.encode(payload)
            let filename = backupFileName(
                projectID: payload.projectID, outputID: payload.localOutputID,
                retainAllVersions: retainAllVersions
            )
            let primaryURL = directory.appendingPathComponent(filename)
            let url = fileManager.fileExists(atPath: primaryURL.path)
                ? primaryURL.deletingPathExtension()
                    .appendingPathExtension(UUID().uuidString).appendingPathExtension("json")
                : primaryURL
            try data.write(to: url, options: [.atomic])
            guard try Data(contentsOf: url) == data else {
                logger.error("Output backup failed readback verification")
                return nil
            }
            if !retainAllVersions {
                pruneBackups(projectID: payload.projectID, outputID: payload.localOutputID)
            }
            return url
        } catch {
            logger.error("Output backup write failed for output \(output.id.uuidString, privacy: .public): \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    func backupAllOutputs(in modelContext: ModelContext) {
        let outputs = (try? modelContext.fetch(FetchDescriptor<GenerationOutput>())) ?? []
        for output in outputs {
            _ = backup(output: output)
        }
    }

    func backupCount() -> Int {
        guard let directory = ensureBackupDirectory(),
              let urls = try? fileManager.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) else {
            return 0
        }
        return urls.filter { $0.pathExtension.lowercased() == "json" }.count
    }

    @discardableResult
    func deleteBackups(outputID: UUID) -> Int {
        let marker = "-\(outputID.uuidString)-"
        let matchingBackups = sortedBackupURLs().filter { metadata in
            let filename = metadata.url.lastPathComponent
            return filename.hasPrefix("generation-output-")
                && metadata.url.pathExtension.lowercased() == "json"
                && filename.contains(marker)
        }
        for backup in matchingBackups {
            try? fileManager.removeItem(at: backup.url)
        }
        return matchingBackups.count
    }

    func restoreLatestOutputs(into modelContext: ModelContext) throws -> Int {
        let latestBackupURLs = latestBackupsByOutput()
        guard !latestBackupURLs.isEmpty else {
            throw LocalGenerationOutputBackupError.noBackups
        }

        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601

        var restoredCount = 0
        for metadata in latestBackupURLs {
            let data: Data
            do {
                data = try Data(contentsOf: metadata.url)
            } catch {
                throw LocalGenerationOutputBackupError.invalidBackup(metadata.url)
            }

            let payload: LocalGenerationOutputBackupPayload
            do {
                payload = try decoder.decode(LocalGenerationOutputBackupPayload.self, from: data)
            } catch {
                throw LocalGenerationOutputBackupError.invalidBackup(metadata.url)
            }

            let projectID = payload.projectID.flatMap(UUID.init(uuidString:))
            let project = GenerationOutputRecoveryProjectResolver.resolveProject(
                projectID: projectID,
                projectName: payload.projectName,
                in: modelContext,
                recoverySource: "local backup"
            )

            let output = existingOutput(for: payload, in: modelContext) ?? GenerationOutput()
            apply(payload: payload, to: output, project: project)
            if output.modelContext == nil {
                modelContext.insert(output)
            }
            restoredCount += 1
        }

        do {
            try modelContext.save()
        } catch {
            throw LocalGenerationOutputBackupError.persistenceFailed(error)
        }

        return restoredCount
    }

    private func existingOutput(for payload: LocalGenerationOutputBackupPayload, in context: ModelContext) -> GenerationOutput? {
        let outputs = (try? context.fetch(FetchDescriptor<GenerationOutput>())) ?? []
        if let localID = UUID(uuidString: payload.localOutputID),
           let byLocalID = outputs.first(where: { $0.id == localID }) {
            return byLocalID
        }

        if let cloudID = payload.cloudGenerationOutputID, !cloudID.isEmpty,
           let byCloudID = outputs.first(where: { $0.cloudGenerationOutputID == cloudID }) {
            return byCloudID
        }

        return nil
    }

    private func apply(payload: LocalGenerationOutputBackupPayload, to output: GenerationOutput, project: StoryProject) {
        if let localID = UUID(uuidString: payload.localOutputID) {
            output.id = localID
        }
        output.project = project
        output.title = payload.title
        output.outputText = payload.outputText
        output.sourcePromptPackName = payload.promptPackName
        output.sourcePayloadJSON = payload.sourcePayloadJSON
        output.modelName = payload.model
        output.generationAction = payload.generationAction
        output.generationLengthMode = payload.lengthMode
        output.outputBudget = payload.outputBudget
        output.status = payload.status
        output.syncStatus = payload.syncStatus
        output.syncErrorMessage = payload.syncErrorMessage
        output.createdAt = payload.createdAt
        output.updatedAt = payload.updatedAt
        output.cloudGenerationOutputID = payload.cloudGenerationOutputID ?? ""
        output.cloudOwnerUserID = payload.cloudOwnerUserID ?? ""
        output.lastSyncedAt = payload.syncStatus == SyncStatus.synced.rawValue ? payload.updatedAt : output.lastSyncedAt
    }

    private func latestBackupsByOutput() -> [LocalProjectBackupMetadata] {
        Dictionary(grouping: sortedBackupURLs(), by: { outputBackupKey(from: $0.url) })
            .values
            .compactMap { $0.first }
            .sorted { $0.createdAt > $1.createdAt }
    }

    private func outputBackupKey(from url: URL) -> String {
        let fileName = url.lastPathComponent
        guard let range = fileName.range(
            of: "-\\d{8}-\\d{9}(?:-recovery)?(?:\\.[A-Fa-f0-9-]{36})?\\.json$",
            options: .regularExpression
        ) else {
            return fileName
        }
        return String(fileName[..<range.lowerBound])
    }

    private func sortedBackupURLs() -> [LocalProjectBackupMetadata] {
        guard let directory = ensureBackupDirectory(),
              let urls = try? fileManager.contentsOfDirectory(
                at: directory,
                includingPropertiesForKeys: [.creationDateKey],
                options: [.skipsHiddenFiles]
              ) else {
            return []
        }

        return urls
            .filter { $0.pathExtension.lowercased() == "json" }
            .compactMap { url -> LocalProjectBackupMetadata? in
                let values = try? url.resourceValues(forKeys: [.creationDateKey])
                return LocalProjectBackupMetadata(url: url, createdAt: values?.creationDate ?? .distantPast)
            }
            .sorted { $0.createdAt > $1.createdAt }
    }

    private func pruneBackups(projectID: String?, outputID: String) {
        let matching = sortedBackupURLs().filter {
            $0.url.lastPathComponent.hasPrefix("generation-output-\(projectID ?? "unassigned")-\(outputID)-")
                && !$0.url.lastPathComponent.contains("-recovery")
        }
        guard matching.count > maxBackupsPerOutput else { return }
        for backup in matching.dropFirst(maxBackupsPerOutput) {
            try? fileManager.removeItem(at: backup.url)
        }
    }

    private func ensureBackupDirectory() -> URL? {
        do {
            let appSupport: URL
            if let baseDirectory {
                appSupport = baseDirectory
            } else {
                appSupport = try fileManager.url(
                    for: .applicationSupportDirectory,
                    in: .userDomainMask,
                    appropriateFor: nil,
                    create: true
                )
            }
            let directory = appSupport.appendingPathComponent(backupDirectoryName, isDirectory: true)
            if !fileManager.fileExists(atPath: directory.path) {
                try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
            }
            return directory
        } catch {
            return nil
        }
    }

    private func backupFileName(projectID: String?, outputID: String, retainAllVersions: Bool) -> String {
        let timestamp = Self.timestampFormatter.string(from: Date())
        let marker = retainAllVersions ? "-recovery" : ""
        return "generation-output-\(projectID ?? "unassigned")-\(outputID)-\(timestamp)\(marker).json"
    }

    private static let timestampFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyyMMdd-HHmmssSSS"
        return formatter
    }()
}
