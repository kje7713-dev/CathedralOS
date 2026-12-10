#!/usr/bin/env python3
"""Deterministic completion gate for the xAI/Grok assignment.

The committed SHA lock prevents an agent from deleting/downgrading requirements
or rewriting the original assignment to make completion appear possible.
"""
from pathlib import Path
import hashlib, re, sys

ROOT = Path(__file__).resolve().parents[1] / "docs/assignments/2026-12-10-xai-grok-operational"
MANIFEST = ROOT / "requirements-manifest.md"
ORIGINAL = ROOT / "original-assignment.md"
EVIDENCE = ROOT / "evidence.md"
LOCK = ROOT / "manifest.sha256"
GATE = Path(__file__)
EXPECTED_IDS = [f"XAI-{i:03d}" for i in range(1, 49)]

def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    errors=[]
    if not LOCK.exists(): errors.append("missing manifest.sha256")
    else:
        expected = {line.split()[1]: line.split()[0] for line in LOCK.read_text().splitlines() if len(line.split()) == 2}
        for name, path in (("requirements-manifest.md", MANIFEST), ("original-assignment.md", ORIGINAL), ("assignment-completion-gate.py", GATE)):
            if expected.get(name) != sha(path): errors.append(f"immutable hash mismatch: {name}")
    text = MANIFEST.read_text()
    evidence = EVIDENCE.read_text()
    rows = re.findall(r"\| (XAI-\d{3}) \|.*?\| (PASS|FAIL|BLOCKED|NOT IMPLEMENTED) \| (.*?) \|", text)
    row_ids = [rid for rid, _, _ in rows]
    if not rows: errors.append("no manifest rows found")
    if len(rows) != len(EXPECTED_IDS) or sorted(row_ids) != EXPECTED_IDS:
        errors.append(f"manifest IDs must contain exactly {EXPECTED_IDS[0]}..{EXPECTED_IDS[-1]} once")
    if len(set(row_ids)) != len(row_ids):
        errors.append("duplicate manifest requirement ID")
    for rid, status, ref in rows:
        if status != "PASS": errors.append(f"{rid}: {status}")
        if not ref.strip() or rid not in evidence: errors.append(f"{rid}: missing evidence")
        elif not re.search(rf"(^|\n).*{re.escape(rid)}.*", evidence): errors.append(f"{rid}: evidence reference is not materialized")
    if errors:
        print("ASSIGNMENT INCOMPLETE")
        print("\n".join(f"- {e}" for e in errors))
        return 1
    print(f"ASSIGNMENT COMPLETE: {len(rows)} requirements PASS with evidence")
    return 0

if __name__ == "__main__": sys.exit(main())
