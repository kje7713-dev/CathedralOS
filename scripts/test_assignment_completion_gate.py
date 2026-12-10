#!/usr/bin/env python3
"""Small negative/transition tests for the assignment completion gate."""
import importlib.util, json, shutil, tempfile, unittest
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
GATE_PATH = HERE / "scripts/assignment-completion-gate.py"
spec = importlib.util.spec_from_file_location("completion_gate", GATE_PATH)
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


class CompletionGateTests(unittest.TestCase):
    def fixture(self):
        temp = Path(tempfile.mkdtemp())
        root = temp / "assignment"
        shutil.copytree(HERE / "docs/assignments/2026-12-10-xai-grok-operational", root)
        return temp, root

    def test_current_assignment_is_incomplete(self):
        temp, root = self.fixture()
        try:
            errors = gate.validate(root)
            self.assertTrue(any("XAI-031: BLOCKED" in error for error in errors))
        finally:
            shutil.rmtree(temp)

    def test_pass_without_structured_evidence_is_rejected(self):
        temp, root = self.fixture()
        try:
            payload = json.loads((root / "validation-results.json").read_text())
            row = next(item for item in payload["results"] if item["id"] == "XAI-001")
            row["status"] = "PASS"
            row["evidence"] = []
            (root / "validation-results.json").write_text(json.dumps(payload))
            errors = gate.validate(root)
            self.assertTrue(any("XAI-001: structured evidence required" in error for error in errors))
        finally:
            shutil.rmtree(temp)

    def test_duplicate_result_id_is_rejected(self):
        temp, root = self.fixture()
        try:
            payload = json.loads((root / "validation-results.json").read_text())
            payload["results"][-1]["id"] = "XAI-001"
            (root / "validation-results.json").write_text(json.dumps(payload))
            errors = gate.validate(root)
            self.assertTrue(any("validation results must contain" in error for error in errors))
        finally:
            shutil.rmtree(temp)

    def test_status_progress_does_not_invalidate_immutable_checkpoint(self):
        temp, root = self.fixture()
        try:
            manifest = root / "requirements-manifest.md"
            text = manifest.read_text().replace("| XAI-004 | Execute `/me` with configured credential. | Sanitized live status/duration/category recorded. | BLOCKED |", "| XAI-004 | Execute `/me` with configured credential. | Sanitized live status/duration/category recorded. | PASS |")
            manifest.write_text(text)
            payload = json.loads((root / "validation-results.json").read_text())
            row = next(item for item in payload["results"] if item["id"] == "XAI-004")
            row["status"] = "PASS"
            row["operational"] = True
            row["evidence"] = [{"class": "live", "ref": "evidence.md#XAI-004"}]
            row["blocker"] = None
            (root / "validation-results.json").write_text(json.dumps(payload))
            errors = gate.validate(root)
            self.assertFalse(any("immutable checkpoint mismatch" in error for error in errors))
            self.assertFalse(any("XAI-004: BLOCKED" in error for error in errors))
        finally:
            shutil.rmtree(temp)

    def test_stale_implementation_evidence_is_rejected(self):
        temp, root = self.fixture()
        try:
            payload = json.loads((root / "validation-results.json").read_text())
            payload["implementation_commit"] = "a" * 40
            for row in payload["results"]:
                row["implementation_commit"] = "a" * 40
            (root / "validation-results.json").write_text(json.dumps(payload))
            errors = gate.validate(root)
            self.assertTrue(any("stale or unverified implementation evidence" in error for error in errors))
        finally:
            shutil.rmtree(temp)

    def test_nonexistent_evidence_reference_is_rejected(self):
        temp, root = self.fixture()
        try:
            payload = json.loads((root / "validation-results.json").read_text())
            payload["results"][0]["evidence"][0]["ref"] = "missing.md#XAI-001"
            (root / "validation-results.json").write_text(json.dumps(payload))
            errors = gate.validate(root)
            self.assertTrue(any("evidence reference does not exist" in error for error in errors))
        finally:
            shutil.rmtree(temp)

    def test_changed_acceptance_criteria_is_rejected(self):
        temp, root = self.fixture()
        try:
            manifest = root / "requirements-manifest.md"
            manifest.write_text(manifest.read_text().replace("Source trace and deployed versions/evidence recorded.", "changed criterion"))
            errors = gate.validate(root)
            self.assertTrue(any("mutable manifest requirement text differs" in error for error in errors))
        finally:
            shutil.rmtree(temp)

    def test_inappropriate_evidence_classification_is_rejected(self):
        temp, root = self.fixture()
        try:
            payload = json.loads((root / "validation-results.json").read_text())
            payload["results"][0]["evidence"][0]["class"] = "bogus"
            (root / "validation-results.json").write_text(json.dumps(payload))
            errors = gate.validate(root)
            self.assertTrue(any("malformed structured evidence" in error for error in errors))
        finally:
            shutil.rmtree(temp)

    def test_pending_ci_cannot_be_reported_as_terminal(self):
        temp, root = self.fixture()
        try:
            payload = json.loads((root / "validation-results.json").read_text())
            payload["results"][0]["evidence"] = [{"class": "ci", "ref": "evidence.md#XAI-001"}]
            (root / "validation-results.json").write_text(json.dumps(payload))
            errors = gate.validate(root)
            self.assertTrue(any("hosted CI evidence must be terminal" in error for error in errors))
        finally:
            shutil.rmtree(temp)

    def test_unresolved_engineering_requirement_is_rejected(self):
        temp, root = self.fixture()
        try:
            payload = json.loads((root / "validation-results.json").read_text())
            row = next(item for item in payload["results"] if item["id"] == "XAI-031")
            row["status"] = "BLOCKED"
            row["blocker"] = "pending hosted CI"
            (root / "validation-results.json").write_text(json.dumps(payload))
            errors = gate.validate(root)
            self.assertTrue(any("XAI-031: BLOCKED" in error for error in errors))
        finally:
            shutil.rmtree(temp)


if __name__ == "__main__":
    unittest.main()
