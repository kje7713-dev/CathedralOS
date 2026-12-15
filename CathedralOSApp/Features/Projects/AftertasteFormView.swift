import SwiftUI
import SwiftData

struct AftertasteFormView: View {
    @Environment(\.modelContext) private var modelContext
    @Environment(\.dismiss) private var dismiss

    let project: StoryProject?
    let aftertaste: Aftertaste?

    // Basic
    @State private var label = ""
    @State private var note = ""
    @State private var readerReaction = ""
    @State private var emotionalProfile = ""
    @State private var endingCharacteristics = ""
    @State private var avoid = ""
    private let readerPresets: [(label: String, reaction: String, emotions: String, characteristics: String, avoid: String)] = [
        ("Sick", "Holy shit, that was insane.", "astonishment\ndark amusement\ndisbelief\nexhilaration", "audacious\nunexpected\nirreversible\nmemorable\nunconventional", "sentimental reflection\ngeneric moral lesson\nroutine restoration of normality\nanticlimactic explanation"),
        ("Filthy", "I can’t believe they went there.", "disbelief\nshameless amusement", "irreverent\nprovocative", "generic tasteful resolution"),
        ("Haunted", "I’m still thinking about that ending.", "unease\nlonging", "lingering\nresonant", "over-explanation"),
        ("Devastated", "That absolutely destroyed me.", "grief\nloss", "emotionally consequential\nirreversible", "easy consolation"),
        ("Mind-bent", "Everything means something different now.", "wonder\ndisorientation", "recontextualizing\nearned", "unsupported twists"),
        ("Unhinged", "What the fuck did I just read?", "astonishment\ndisbelief", "unpredictable\naudacious", "randomness without consequence"),
        ("Euphoric", "That was an incredible ride.", "exhilaration\njoy", "satisfying\nenergetic", "anticlimax"),
        ("Disturbed", "That made me deeply uncomfortable.", "disquiet\nunease", "unsettling\nmemorable", "tidy reassurance"),
        ("Bittersweet", "I’m happy and miserable simultaneously.", "joy\ngrief", "mixed\nearned", "one-note closure"),
        ("Triumphant", "That was immensely satisfying.", "triumph\nsatisfaction", "earned\ndecisive", "unearned victory"),
        ("Hilarious", "I couldn’t stop laughing.", "amusement\nsurprise", "comic\nironic", "explaining the joke"),
        ("Awestruck", "I’ve never imagined anything like that.", "wonder\nawe", "expansive\nextraordinary", "mundane resolution"),
        ("Hollow", "Everything feels strangely empty.", "emptiness\nloss", "quiet\nresonant", "obligatory reassurance"),
        ("Vicious", "That was brutal and uncompromising.", "shock\nintensity", "uncompromising\nconsequential", "arbitrary cruelty without narrative consequence")
    ]

    // Advanced
    @State private var emotionalResidue = ""
    @State private var endingTexture = ""
    @State private var desiredAmbiguityLevel = ""

    // Literary
    @State private var readerQuestionLeftOpen = ""
    @State private var lastImageFeeling = ""

    // Field depth
    @State private var currentFieldLevel: FieldLevel = .basic
    @State private var enabledGroups: Set<FieldGroupID> = []

    private var isEditing: Bool { aftertaste != nil }

    private func show(_ groupID: FieldGroupID, nativeLevel: FieldLevel) -> Bool {
        FieldTemplateEngine.shouldShow(
            groupID: groupID,
            nativeLevel: nativeLevel,
            currentLevel: currentFieldLevel,
            enabledGroups: enabledGroups
        )
    }

    var body: some View {
        NavigationStack {
            Form {
                // Field depth
                FieldDepthPicker(selection: $currentFieldLevel)

                // Basic
                Section {
                    TextField("e.g. Quiet dread that never fully resolves", text: $label)
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                } header: {
                    CathedralFormSectionHeader("Label")
                }

                Section {
                    TextField("Longer description of the feeling…", text: $note, axis: .vertical)
                        .font(CathedralTheme.Typography.body())
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                        .lineLimit(3...8)
                } header: {
                    CathedralFormSectionHeader("Note (optional)")
                }

                Section {
                    Menu("Apply aftertaste preset") {
                        ForEach(readerPresets.indices, id: \.self) { index in
                            Button(readerPresets[index].label) {
                                let preset = readerPresets[index]
                                label = preset.label
                                readerReaction = preset.reaction
                                emotionalProfile = preset.emotions
                                endingCharacteristics = preset.characteristics
                                avoid = preset.avoid
                            }
                        }
                    }
                    TextField("What should the reader say or feel?", text: $readerReaction, axis: .vertical)
                    TextField("Emotions, one per line", text: $emotionalProfile, axis: .vertical)
                    TextField("Ending characteristics, one per line", text: $endingCharacteristics, axis: .vertical)
                    TextField("Ending qualities to avoid, one per line", text: $avoid, axis: .vertical)
                } header: {
                    CathedralFormSectionHeader("Intended Reader Reaction")
                } footer: {
                    Text("Describe the reader's experience, not necessarily the protagonist's. These are creative targets, not mandatory plot events.")
                }

                // Advanced
                if show(.aftertasteDepth, nativeLevel: .advanced) {
                    Section {
                        TextField("What emotion lingers after the story ends?", text: $emotionalResidue, axis: .vertical)
                            .font(CathedralTheme.Typography.body())
                            .foregroundStyle(CathedralTheme.Colors.primaryText)
                            .lineLimit(2...6)
                    } header: {
                        CathedralFormSectionHeader("Emotional Residue")
                    }
                    Section {
                        TextField("What does the ending feel like structurally?", text: $endingTexture, axis: .vertical)
                            .font(CathedralTheme.Typography.body())
                            .foregroundStyle(CathedralTheme.Colors.primaryText)
                            .lineLimit(2...6)
                    } header: {
                        CathedralFormSectionHeader("Ending Texture")
                    }
                    Section {
                        TextField("How ambiguous should the ending feel? (e.g. 3 out of 5)", text: $desiredAmbiguityLevel)
                            .foregroundStyle(CathedralTheme.Colors.primaryText)
                    } header: {
                        CathedralFormSectionHeader("Desired Ambiguity Level")
                    }
                }

                // Literary
                if show(.aftertasteResonance, nativeLevel: .literary) {
                    Section {
                        TextField("What question should linger in the reader's mind?", text: $readerQuestionLeftOpen, axis: .vertical)
                            .font(CathedralTheme.Typography.body())
                            .foregroundStyle(CathedralTheme.Colors.primaryText)
                            .lineLimit(2...6)
                    } header: {
                        CathedralFormSectionHeader("Reader Question Left Open")
                    }
                    Section {
                        TextField("What image or feeling should close the story?", text: $lastImageFeeling, axis: .vertical)
                            .font(CathedralTheme.Typography.body())
                            .foregroundStyle(CathedralTheme.Colors.primaryText)
                            .lineLimit(2...6)
                    } header: {
                        CathedralFormSectionHeader("Last Image / Feeling")
                    }
                }

                // Optional sections
                OptionalSectionTogglePanel(
                    advancedGroups: FieldTemplateEngine.optionalAdvancedGroups(for: .aftertaste, at: currentFieldLevel),
                    literaryGroups: FieldTemplateEngine.optionalLiteraryGroups(for: .aftertaste, at: currentFieldLevel),
                    enabledGroups: $enabledGroups
                )
            }
            .cathedralFormStyle()
            .navigationTitle(isEditing ? "Edit Aftertaste" : "New Aftertaste")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { save() }
                        .disabled(label.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .onAppear { loadExisting() }
        }
        .tint(CathedralTheme.Colors.accent)
        .interactiveDismissDisabled(isEditing || !label.trimmingCharacters(in: .whitespaces).isEmpty)
    }

    private func loadExisting() {
        guard let a = aftertaste else { return }
        label                  = a.label
        note                   = a.note ?? ""
        readerReaction         = a.readerReaction ?? ""
        emotionalProfile       = (a.emotionalProfile ?? []).joined(separator: "\n")
        endingCharacteristics  = (a.endingCharacteristics ?? []).joined(separator: "\n")
        avoid                  = (a.avoid ?? []).joined(separator: "\n")
        emotionalResidue       = a.emotionalResidue ?? ""
        endingTexture          = a.endingTexture ?? ""
        desiredAmbiguityLevel  = a.desiredAmbiguityLevel ?? ""
        readerQuestionLeftOpen = a.readerQuestionLeftOpen ?? ""
        lastImageFeeling       = a.lastImageFeeling ?? ""
        currentFieldLevel      = FieldLevel(rawValue: a.fieldLevel) ?? .basic
        enabledGroups          = Set(a.enabledFieldGroups.compactMap(FieldGroupID.init(rawValue:)))

        // Ensure all field groups with populated data are visible.
        if !emotionalResidue.isEmpty || !endingTexture.isEmpty || !desiredAmbiguityLevel.isEmpty {
            enabledGroups.insert(.aftertasteDepth)
        }
        if !readerQuestionLeftOpen.isEmpty || !lastImageFeeling.isEmpty {
            enabledGroups.insert(.aftertasteResonance)
        }
    }

    private func save() {
        let trimmedLabel = label.trimmingCharacters(in: .whitespaces)
        guard !trimmedLabel.isEmpty else { return }

        func list(_ value: String) -> [String]? {
            let items = value.split(whereSeparator: { $0.isNewline })
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
            return items.isEmpty ? nil : items
        }

        func applyTo(_ a: Aftertaste) {
            a.readerReaction = readerReaction.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            a.emotionalProfile = list(emotionalProfile)
            a.endingCharacteristics = list(endingCharacteristics)
            a.avoid = list(avoid)
            a.label                  = trimmedLabel
            a.note                   = note.trimmingCharacters(in: .whitespaces).nilIfEmpty
            a.emotionalResidue       = emotionalResidue.trimmingCharacters(in: .whitespaces).nilIfEmpty
            a.endingTexture          = endingTexture.trimmingCharacters(in: .whitespaces).nilIfEmpty
            a.desiredAmbiguityLevel  = desiredAmbiguityLevel.trimmingCharacters(in: .whitespaces).nilIfEmpty
            a.readerQuestionLeftOpen = readerQuestionLeftOpen.trimmingCharacters(in: .whitespaces).nilIfEmpty
            a.lastImageFeeling       = lastImageFeeling.trimmingCharacters(in: .whitespaces).nilIfEmpty
            a.fieldLevel             = currentFieldLevel.rawValue
            a.enabledFieldGroups     = enabledGroups.map(\.rawValue)
        }

        if let a = aftertaste {
            applyTo(a)
        } else if let project {
            let a = Aftertaste(label: trimmedLabel)
            applyTo(a)
            modelContext.insert(a)
            project.aftertastes.append(a)
        }
        let parentProject = project ?? aftertaste?.project
        if let parentProject {
            let ctx = modelContext
            Task { await DataDurabilityCoordinator.shared.saveProject(parentProject, context: ctx) }
        }
        dismiss()
    }
}

