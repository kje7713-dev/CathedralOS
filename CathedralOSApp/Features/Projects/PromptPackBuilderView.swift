import SwiftUI
import SwiftData

struct PromptPackBuilderView: View {
    @Environment(\.modelContext) private var modelContext
    @Environment(\.dismiss) private var dismiss

    let project: StoryProject
    let pack: PromptPack?

    @State private var name = ""
    @State private var selectedCharacterIDs: Set<UUID> = []
    @State private var selectedSparkID: UUID?
    @State private var selectedAftertasteID: UUID?
    @State private var includeProjectSetting = true
    @State private var notes = ""
    @State private var instructionBias = ""
    @State private var creativeDirection: [String: String] = [:]
    private let creativeDimensions: [(key: String, title: String)] = [
        ("originality", "Originality"), ("unconventionality", "Unconventionality"),
        ("creativeRisk", "Creative risk"), ("absurdity", "Absurdity"), ("unpredictability", "Unpredictability"),
        ("irreverence", "Irreverence"), ("vulgarity", "Vulgarity"), ("profanity", "Profanity"),
        ("humor", "Humor"), ("darkHumor", "Dark humor"), ("horror", "Horror"), ("sexualAtmosphere", "Sexual atmosphere"), ("violence", "Violence"),
        ("grotesqueness", "Grotesqueness"), ("moralAmbiguity", "Moral ambiguity"),
        ("emotionalIntensity", "Emotional intensity"), ("shockValue", "Shock value"),
        ("narrativeComplexity", "Narrative complexity"), ("tonalRestraint", "Tonal restraint"),
        ("narrativeSeriousness", "Narrative seriousness"), ("proseIntensity", "Prose intensity")
    ]
    @State private var storyNonNegotiables = ""
    @State private var selectedRelationshipIDs: Set<UUID> = []
    @State private var selectedThemeQuestionIDs: Set<UUID> = []
    @State private var selectedMotifIDs: Set<UUID> = []
    @State private var saveErrorMessage: String?
    @State private var saveAlertTitle = "Recipe Save"
    @State private var pendingCreatedPack: PromptPack?
    @State private var isSaving = false

    private func directionBinding(_ key: String) -> Binding<String> {
        Binding(get: { creativeDirection[key] ?? "" }, set: { value in
            creativeDirection[key] = value.isEmpty ? nil : value
        })
    }

    private var isEditing: Bool { pack != nil }

    var body: some View {
        NavigationStack {
            Form {
                // Pack name
                Section {
                    TextField("Pack name", text: $name)
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                } header: {
                    CathedralFormSectionHeader("Name")
                }

                // Project context stays visible while the author creates an
                // explicit recipe. It informs the recipe without replacing it.
                Section {
                    VStack(alignment: .leading, spacing: CathedralTheme.Spacing.xs) {
                        if !project.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Text(project.summary)
                                .font(CathedralTheme.Typography.body())
                                .foregroundStyle(CathedralTheme.Colors.primaryText)
                        } else {
                            Text("Add a project summary in Define to give this recipe more context.")
                                .font(CathedralTheme.Typography.caption())
                                .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                        }
                        Text("Available context: \(project.characters.count) character\(project.characters.count == 1 ? "" : "s"), \(project.storySparks.count) spark\(project.storySparks.count == 1 ? "" : "s"), \(project.themeQuestions.count) theme question\(project.themeQuestions.count == 1 ? "" : "s"), and \(project.projectSetting == nil ? "no" : "a") setting.")
                            .font(CathedralTheme.Typography.caption())
                            .foregroundStyle(CathedralTheme.Colors.secondaryText)
                    }
                } header: {
                    CathedralFormSectionHeader("Project Context")
                } footer: {
                    Text("Use this as context while shaping the authored recipe. The recipe remains a distinct brief for Suggest and generation.")
                        .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                }

                // Characters
                Section {
                    let sorted = project.characters.sorted { $0.name < $1.name }
                    if sorted.isEmpty {
                        Text("No characters in this project yet.")
                            .font(CathedralTheme.Typography.caption())
                            .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                    } else {
                        ForEach(sorted) { char in
                            Toggle(isOn: Binding(
                                get: { selectedCharacterIDs.contains(char.id) },
                                set: { on in
                                    if on { selectedCharacterIDs.insert(char.id) }
                                    else { selectedCharacterIDs.remove(char.id) }
                                }
                            )) {
                                Text(char.name)
                                    .foregroundStyle(CathedralTheme.Colors.primaryText)
                            }
                            .tint(CathedralTheme.Colors.accent)
                        }
                    }
                } header: {
                    CathedralFormSectionHeader("Characters")
                } footer: {
                    Text("Select any number of characters to include.")
                        .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                }

                // Story Spark
                Section {
                    let sparks = project.storySparks.sorted { $0.title < $1.title }
                    if sparks.isEmpty {
                        Text("No story sparks in this project yet.")
                            .font(CathedralTheme.Typography.caption())
                            .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                    } else {
                        selectionRow(label: "None", isSelected: selectedSparkID == nil) {
                            selectedSparkID = nil
                        }
                        ForEach(sparks) { spark in
                            selectionRow(label: spark.title, isSelected: selectedSparkID == spark.id) {
                                selectedSparkID = spark.id
                            }
                        }
                    }
                } header: {
                    CathedralFormSectionHeader("Story Spark")
                }

                // Aftertaste
                Section {
                    let aftertastes = project.aftertastes.sorted { $0.label < $1.label }
                    if aftertastes.isEmpty {
                        Text("No aftertastes in this project yet.")
                            .font(CathedralTheme.Typography.caption())
                            .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                    } else {
                        selectionRow(label: "None", isSelected: selectedAftertasteID == nil) {
                            selectedAftertasteID = nil
                        }
                        ForEach(aftertastes) { a in
                            selectionRow(label: a.label, isSelected: selectedAftertasteID == a.id) {
                                selectedAftertasteID = a.id
                            }
                        }
                    }
                } header: {
                    CathedralFormSectionHeader("Aftertaste")
                }

                // Relationships
                Section {
                    let sorted = project.relationships.sorted { $0.name < $1.name }
                    if sorted.isEmpty {
                        Text("No relationships in this project yet.")
                            .font(CathedralTheme.Typography.caption())
                            .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                    } else {
                        ForEach(sorted) { r in
                            Toggle(isOn: Binding(
                                get: { selectedRelationshipIDs.contains(r.id) },
                                set: { on in
                                    if on { selectedRelationshipIDs.insert(r.id) }
                                    else { selectedRelationshipIDs.remove(r.id) }
                                }
                            )) {
                                Text(r.name)
                                    .foregroundStyle(CathedralTheme.Colors.primaryText)
                            }
                            .tint(CathedralTheme.Colors.accent)
                        }
                    }
                } header: {
                    CathedralFormSectionHeader("Relationships")
                } footer: {
                    Text("Select any number of relationships to include.")
                        .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                }

                // Theme Questions
                Section {
                    let sorted = project.themeQuestions.sorted { $0.question < $1.question }
                    if sorted.isEmpty {
                        Text("No theme questions in this project yet.")
                            .font(CathedralTheme.Typography.caption())
                            .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                    } else {
                        ForEach(sorted) { t in
                            Toggle(isOn: Binding(
                                get: { selectedThemeQuestionIDs.contains(t.id) },
                                set: { on in
                                    if on { selectedThemeQuestionIDs.insert(t.id) }
                                    else { selectedThemeQuestionIDs.remove(t.id) }
                                }
                            )) {
                                Text(t.question)
                                    .foregroundStyle(CathedralTheme.Colors.primaryText)
                            }
                            .tint(CathedralTheme.Colors.accent)
                        }
                    }
                } header: {
                    CathedralFormSectionHeader("Theme Questions")
                } footer: {
                    Text("Select any number of theme questions to include.")
                        .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                }

                // Motifs
                Section {
                    let sorted = project.motifs.sorted { $0.label < $1.label }
                    if sorted.isEmpty {
                        Text("No motifs in this project yet.")
                            .font(CathedralTheme.Typography.caption())
                            .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                    } else {
                        ForEach(sorted) { m in
                            Toggle(isOn: Binding(
                                get: { selectedMotifIDs.contains(m.id) },
                                set: { on in
                                    if on { selectedMotifIDs.insert(m.id) }
                                    else { selectedMotifIDs.remove(m.id) }
                                }
                            )) {
                                Text(m.label)
                                    .foregroundStyle(CathedralTheme.Colors.primaryText)
                            }
                            .tint(CathedralTheme.Colors.accent)
                        }
                    }
                } header: {
                    CathedralFormSectionHeader("Motifs")
                } footer: {
                    Text("Select any number of motifs to include.")
                        .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                }

                // Setting
                Section {
                    Toggle("Include Project Setting", isOn: $includeProjectSetting)
                        .tint(CathedralTheme.Colors.accent)
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                } header: {
                    CathedralFormSectionHeader("Setting")
                } footer: {
                    if project.projectSetting == nil {
                        Text("No setting defined for this project yet.")
                            .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                    }
                }

                // Notes
                Section {
                    TextField("Optional notes for this pack…", text: $notes, axis: .vertical)
                        .font(CathedralTheme.Typography.body())
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                        .lineLimit(3...6)
                } header: {
                    CathedralFormSectionHeader("Notes")
                }

                // Instruction Bias
                Section {
                    TextField("Optional instruction bias…", text: $instructionBias, axis: .vertical)
                        .font(CathedralTheme.Typography.body())
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                        .lineLimit(3...6)
                } header: {
                    CathedralFormSectionHeader("Instruction Bias")
                }

                // Independent creative directions, deliberately unspecified on existing packs.
                Section {
                    TextField("Genre (optional)", text: directionBinding("genre"))
                    TextField("Tone and reader experience (optional)", text: directionBinding("tone"), axis: .vertical)
                    Button("Apply wild adult satire preset") {
                        let preset = ["originality": "extreme", "unconventionality": "extreme", "creativeRisk": "high", "absurdity": "extreme", "unpredictability": "high", "irreverence": "extreme", "vulgarity": "extreme", "profanity": "unrestrained", "darkHumor": "high", "sexualAtmosphere": "high", "violence": "high", "grotesqueness": "high", "moralAmbiguity": "high", "emotionalIntensity": "high", "shockValue": "extreme", "narrativeComplexity": "high", "tonalRestraint": "low", "narrativeSeriousness": "mixed"]
                        creativeDirection.merge(preset) { _, selected in selected }
                    }
                    ForEach(creativeDimensions.indices, id: \.self) { index in
                        let dimension = creativeDimensions[index]
                        Picker(dimension.title, selection: directionBinding(dimension.key)) {
                            Text("Recipe default").tag("")
                            ForEach(["none", "low", "moderate", "high", "extreme"], id: \.self) { level in
                                Text(level.capitalized).tag(level)
                            }
                            if dimension.key == "profanity" {
                                Text("Unrestrained").tag("unrestrained")
                            }
                            if dimension.key == "narrativeSeriousness" {
                                Text("Mixed").tag("mixed")
                            }
                        }
                    }
                    Picker("Real-person depiction", selection: directionBinding("fictionalization")) {
                        Text("Follow authored recipe").tag("")
                        Text("Fictionalized named appearances").tag("fictionalized_named_appearances")
                        Text("Fictional stand-ins (where not explicitly required)").tag("fictional_stand_ins")
                    }
                } header: {
                    CathedralFormSectionHeader("Creative Direction")
                } footer: {
                    Text("These settings shape what happens, not just how it is written. Prose intensity is separate. Audience and intimacy settings still apply.")
                }

                Section {
                    TextField("Canonical fictional facts and world rules", text: directionBinding("canonicalFictionalFacts"), axis: .vertical)
                    TextField("Character beliefs (identify whose)", text: directionBinding("characterBeliefs"), axis: .vertical)
                    TextField("Satirical ideas and thematic possibilities", text: directionBinding("satiricalIdeas"), axis: .vertical)
                } header: {
                    CathedralFormSectionHeader("Recipe Interpretation")
                } footer: {
                    Text("Separate facts of the fictional world from what characters believe and what the story satirizes. These fields do not alter your authored identities or required events.")
                }

                // Story non-negotiables
                Section {
                    TextField("One must-happen requirement per line…", text: $storyNonNegotiables, axis: .vertical)
                        .font(CathedralTheme.Typography.body())
                        .foregroundStyle(CathedralTheme.Colors.primaryText)
                        .lineLimit(4...12)
                } header: {
                    CathedralFormSectionHeader("Story Non-Negotiables")
                } footer: {
                    Text("Add requirements the outline must satisfy. Keep each requirement on its own line.")
                        .foregroundStyle(CathedralTheme.Colors.tertiaryText)
                }
            }
            .cathedralFormStyle()
            .navigationTitle(isEditing ? "Edit Pack" : "New Pack")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }
                        .disabled(isSaving || name.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .onAppear { loadExisting() }
        }
        .tint(CathedralTheme.Colors.accent)
        .interactiveDismissDisabled(isEditing || !name.trimmingCharacters(in: .whitespaces).isEmpty)
        .alert(saveAlertTitle, isPresented: Binding(
            get: { saveErrorMessage != nil },
            set: { if !$0 { saveErrorMessage = nil } }
        )) {
            Button("OK", role: .cancel) { saveErrorMessage = nil }
        } message: {
            Text(saveErrorMessage ?? "An unknown error occurred.")
        }
    }

    // MARK: Selection Row

    @ViewBuilder
    private func selectionRow(label: String, isSelected: Bool, action: @escaping () -> Void) -> some View {
        HStack {
            Text(label)
                .foregroundStyle(CathedralTheme.Colors.primaryText)
            Spacer()
            if isSelected {
                Image(systemName: "checkmark")
                    .font(.system(size: CathedralTheme.Icons.selectionMark, weight: .semibold))
                    .foregroundStyle(CathedralTheme.Colors.accent)
            }
        }
        .contentShape(Rectangle())
        .onTapGesture { action() }
    }

    // MARK: Actions

    private func loadExisting() {
        guard let p = pack else { return }
        name = p.name
        selectedCharacterIDs = Set(p.selectedCharacterIDs)
        selectedSparkID = p.selectedStorySparkID
        selectedAftertasteID = p.selectedAftertasteID
        includeProjectSetting = p.includeProjectSetting
        notes = p.notes ?? ""
        instructionBias = p.instructionBias ?? ""
        creativeDirection = p.creativeDirection
        storyNonNegotiables = p.storyNonNegotiables.joined(separator: "\n")
        selectedRelationshipIDs = Set(p.selectedRelationshipIDs)
        selectedThemeQuestionIDs = Set(p.selectedThemeQuestionIDs)
        selectedMotifIDs = Set(p.selectedMotifIDs)
    }

    private func save() async {
        let trimmedName = name.trimmingCharacters(in: .whitespaces)
        guard !trimmedName.isEmpty, !isSaving else { return }
        isSaving = true
        defer { isSaving = false }

        let targetPack: PromptPack
        if let existing = pack ?? pendingCreatedPack {
            targetPack = existing
        } else {
            let newPack = PromptPack(name: trimmedName)
            modelContext.insert(newPack)
            newPack.project = project
            // A retry after a local-only save must update this same recipe.
            pendingCreatedPack = newPack
            targetPack = newPack
        }
        apply(to: targetPack, name: trimmedName)

        switch await DataDurabilityCoordinator.shared.saveProject(project, context: modelContext) {
        case .cloudSaved, .localOnly:
            dismiss()
        case .localFallback(let error):
            saveAlertTitle = "Recipe Backed Up on This Device"
            saveErrorMessage = "Cloud sync didn’t finish. \(error)"
        case .localUnprotected(let error):
            saveAlertTitle = "Recipe Backup Incomplete"
            saveErrorMessage = error
        case .notSaved(let error):
            saveAlertTitle = "Recipe Not Saved"
            saveErrorMessage = error
        }
    }

    private func apply(to p: PromptPack, name: String) {
        p.name = name
        p.selectedCharacterIDs = Array(selectedCharacterIDs)
        p.selectedStorySparkID = selectedSparkID
        p.selectedAftertasteID = selectedAftertasteID
        p.includeProjectSetting = includeProjectSetting
        p.notes = notes.trimmingCharacters(in: .whitespaces).nilIfEmpty
        p.instructionBias = instructionBias.trimmingCharacters(in: .whitespaces).nilIfEmpty
        p.creativeDirection = creativeDirection
        p.storyNonNegotiables = storyNonNegotiables
            .split(whereSeparator: { $0.isNewline })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        p.selectedRelationshipIDs = Array(selectedRelationshipIDs)
        p.selectedThemeQuestionIDs = Array(selectedThemeQuestionIDs)
        p.selectedMotifIDs = Array(selectedMotifIDs)
    }
}
