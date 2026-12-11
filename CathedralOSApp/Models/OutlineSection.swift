import Foundation
import SwiftData

/// A single section in an outline. One section = one future generation,
/// OR a parent group containing multiple child sections (e.g. "Chapter 1"
/// with 3 inner scenes).
///
/// Container, POV, and terminalBeat are stored as raw `String` to match the
/// `Container` and `POV` enum raw values in the model layer. Status is one of
/// `"draft"`, `"queued"`, `"generated"`, `"accepted"` — see
/// `outline_sections_status_valid` in the migration for the canonical list.
@Model
class OutlineSection: Identifiable {
    var id: UUID
    /// 0-indexed ordering within the parent (outline or parent section).
    var position: Int
    var title: String
    var summary: String
    /// Locked allocation text and the separately expanded prose brief.
    var coreSummary: String?
    var expandedSummary: String?
    /// Raw value of `Container` (`Container.scene.rawValue`, etc.). Nil =
    /// user hasn't picked a container yet.
    var container: String?
    /// Raw value of `POV`. Nil = not yet picked.
    var pov: String?
    var terminalBeat: String?
    /// Concrete Section Contract fields. Optional for legacy outlines.
    var entryState: String?
    var dramaticEvent: String?
    var resultingChange: String?
    var terminalState: String?
    /// Server-derived deterministic length contract.
    var targetWords: Int?
    var targetWordsMin: Int?
    var targetWordsMax: Int?
    /// One of: "draft", "queued", "generated", "accepted".
    var status: String
    /// UUID of the `StoryArcBeat` this section is tagged with (e.g. "this is
    /// the Inciting Incident scene"). Optional — sections without an arc link
    /// are allowed (free-form authoring). Resolved client-side by the picker
    /// in `OutlineSectionEditView` against the project's current arc beats.
    var storyArcBeatID: UUID?
    /// Server-owned recipe obligations materially advanced by this section.
    var recipeRequirementIDs: [String]

    @Relationship(inverse: \Outline.sections)
    var outline: Outline?
    /// Parent section for grouping (e.g. a scene inside a chapter). Nil for
    /// top-level sections.
    var parent: OutlineSection?
    @Relationship(deleteRule: .cascade, inverse: \OutlineSection.parent)
    var children: [OutlineSection]

    init(position: Int, title: String = "", summary: String = "") {
        self.id = UUID()
        self.position = position
        self.title = title
        self.summary = summary
        self.coreSummary = nil
        self.expandedSummary = nil
        self.container = nil
        self.pov = nil
        self.terminalBeat = nil
        self.entryState = nil
        self.dramaticEvent = nil
        self.resultingChange = nil
        self.terminalState = nil
        self.targetWords = nil
        self.targetWordsMin = nil
        self.targetWordsMax = nil
        self.status = "draft"
        self.storyArcBeatID = nil
        self.recipeRequirementIDs = []
        self.children = []
    }
}
