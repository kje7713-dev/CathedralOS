#!/usr/bin/env python3
"""Deterministic completion gate for the xAI/Grok assignment.

Immutable requirements and mutable validation results are intentionally separate.
The hash is an integrity/checkpoint marker, not a tamper-proof security boundary.
"""
from __future__ import annotations
import hashlib, json, re, subprocess, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "docs/assignments/2026-12-10-xai-grok-operational"
MANIFEST = ROOT / "requirements-manifest.md"
IMMUTABLE = ROOT / "requirements-immutable.md"
ORIGINAL = ROOT / "original-assignment.md"
RESULTS = ROOT / "validation-results.json"
LOCK = ROOT / "requirements-immutable.sha256"
EXPECTED_IDS = [f"XAI-{i:03d}" for i in range(1, 49)]
STATUSES = {"PASS", "FAIL", "BLOCKED", "NOT IMPLEMENTED"}
EVIDENCE_CLASSES = {"source", "test", "ci", "live", "review", "blocker"}


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def manifest_rows(text: str):
    pattern = re.compile(
        r"^\|\s*(XAI-\d{3})\s*\|\s*(.*?)\s*\|\s*(.*?)\s*\|\s*(PASS|FAIL|BLOCKED|NOT IMPLEMENTED)\s*\|\s*(.*?)\s*\|$",
        re.MULTILINE,
    )
    return pattern.findall(text)


def current_commit() -> str | None:
    try:
        return subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=Path(__file__).resolve().parents[1], text=True
        ).strip()
    except Exception:
        return None


def validate(root: Path = ROOT) -> list[str]:
    errors: list[str] = []
    manifest = root / "requirements-manifest.md"
    immutable = root / "requirements-immutable.md"
    original = root / "original-assignment.md"
    results_path = root / "validation-results.json"
    lock = root / "requirements-immutable.sha256"
    rows = manifest_rows(manifest.read_text()) if manifest.exists() else []
    ids = [row[0] for row in rows]
    if len(rows) != len(EXPECTED_IDS) or ids != EXPECTED_IDS or len(set(ids)) != len(ids):
        errors.append("manifest must contain XAI-001..XAI-048 exactly once in order")
    if not immutable.exists() or not original.exists():
        errors.append("missing immutable requirements or original assignment")
    if not lock.exists():
        errors.append("missing requirements-immutable.sha256")
    else:
        expected = {line.split()[1]: line.split()[0] for line in lock.read_text().splitlines() if len(line.split()) == 2}
        for name, path in (("requirements-immutable.md", immutable), ("original-assignment.md", original)):
            if expected.get(name) != sha(path):
                errors.append(f"immutable checkpoint mismatch: {name}")
    try:
        payload = json.loads(results_path.read_text())
        result_rows = payload["results"]
        if not isinstance(result_rows, list): raise ValueError
    except Exception:
        errors.append("validation-results.json is missing or malformed")
        result_rows = []
    result_ids = [str(item.get("id")) for item in result_rows if isinstance(item, dict)]
    if len(result_rows) != len(EXPECTED_IDS) or sorted(result_ids) != EXPECTED_IDS or len(set(result_ids)) != len(result_ids):
        errors.append("validation results must contain each requirement ID exactly once")
    result_map = {item.get("id"): item for item in result_rows if isinstance(item, dict)}
    head = current_commit()
    for rid, _atomic, _criterion, manifest_status, _ref in rows:
        item = result_map.get(rid)
        if not item:
            errors.append(f"{rid}: missing validation result")
            continue
        status = item.get("status")
        if status not in STATUSES:
            errors.append(f"{rid}: invalid result status")
        if status != manifest_status:
            errors.append(f"{rid}: manifest/result status mismatch")
        evidence = item.get("evidence")
        if not isinstance(evidence, list) or not evidence:
            errors.append(f"{rid}: structured evidence required")
        else:
            for ev in evidence:
                if not isinstance(ev, dict) or ev.get("class") not in EVIDENCE_CLASSES or not ev.get("ref"):
                    errors.append(f"{rid}: malformed structured evidence")
        commit = item.get("implementation_commit")
        if not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{7,40}", commit):
            errors.append(f"{rid}: implementation commit required")
        elif head and len(commit) == 40 and commit != head:
            errors.append(f"{rid}: stale implementation evidence ({commit} != {head})")
        if status == "PASS":
            classes = {ev.get("class") for ev in evidence if isinstance(ev, dict)}
            if item.get("operational") is True and "live" not in classes:
                errors.append(f"{rid}: operational PASS requires live evidence")
            if not item.get("summary"):
                errors.append(f"{rid}: PASS requires evidence summary")
        if status in {"BLOCKED", "FAIL", "NOT IMPLEMENTED"} and not item.get("blocker"):
            errors.append(f"{rid}: unresolved result requires blocker")
        if status != "PASS":
            errors.append(f"{rid}: {status}")
    return errors


def main() -> int:
    errors = validate()
    if errors:
        print("ASSIGNMENT INCOMPLETE")
        print("\n".join(f"- {error}" for error in errors))
        return 1
    print(f"ASSIGNMENT COMPLETE: {len(EXPECTED_IDS)} requirements PASS with structured evidence")
    return 0

if __name__ == "__main__":
    sys.exit(main())
