#!/usr/bin/env python3
"""Verify XCTest evidence exported by xcresulttool before authorizing upload."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path


REQUIRED_APP_CASES = {
    "LocalDurabilityReleaseGateTests/testForcedStoreOpenFailurePreservesOriginalAndUnsyncedRecoveryRows",
    "LocalDurabilityReleaseGateTests/testMissingVerifiedDraftBackupKeepsBothWorkingRowsAndBlocksCloudRestore",
    "LocalDurabilityReleaseGateTests/testSaveVerifiesLocalCopyBeforeCheckingCloud",
    "OutlineSuggestionRecoveryTests/testStoryShapePreflightErrorsDoNotReconnectToANonexistentJob",
    "OutlineSuggestionRecoveryTests/testFreshWireRequestChecksRealArcWithoutChangingReconnectIdentity",
    "OutlineSuggestionRecoveryTests/testLineageFallbackCannotSurfaceDifferentProjectOutlineRecipeOrGeneration",
    "OutlineSuggestionRecoveryTests/testColdAcceptanceReceiptDecodesScopeAndDeletionGap",
    "AcceptAllLifecycleTests/testReviewShowsScopedStoryShape409UntilSameDraftAccepts",
    "AcceptAllLifecycleTests/testAcceptedReceiptSurvivesEmptyRestoreAndRelaunchWithoutReaccepting",
}

REQUIRED_STOREKIT_CASES = {
    "StubEntitlementServiceBehaviorTests/testPurchaseGrantsProWhenFlagIsTrue",
    "StoreKitRestoreSelectionTests/testRestoreIncludesUnfinishedAndActiveSubscriptionsOnce",
    "StoreKitTransactionProcessorTests/testRetryableFailureLeavesConsumableTransactionRecoverable",
    "StoreKitTransactionProcessorTests/testConcurrentRecoverySharesOneValidationAndFinish",
}

VALID_RESULTS = {"Passed", "Failed", "Skipped", "Expected Failure"}


def test_cases(nodes):
    for node in nodes:
        if node.get("nodeType") == "Test Case":
            # XCTest identifiers include the suite; use exact keys, not the
            # case's display name or a substring of console output.
            yield node["nodeIdentifier"].removesuffix("()"), node["result"]
        else:
            yield from test_cases(node.get("children", []))


def verify(report, required):
    outcomes = defaultdict(list)
    counts = Counter()
    problems = []
    for identifier, result in test_cases(report["testNodes"]):
        outcomes[identifier].append(result)
        counts[result] += 1
        if result not in VALID_RESULTS or result == "Failed":
            problems.append(f"{identifier}: {result}")
    if not counts["Passed"]:
        problems.append("No XCTest cases passed")
    for identifier in sorted(required):
        results = outcomes.get(identifier)
        if not results or set(results) != {"Passed"}:
            outcome = ", ".join(results) if results else "not run"
            problems.append(f"Required case {identifier}: {outcome}")
    return counts, problems


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("suite", choices=("app", "storekit"))
    parser.add_argument("report", type=Path)
    args = parser.parse_args()
    required = REQUIRED_APP_CASES if args.suite == "app" else REQUIRED_STOREKIT_CASES
    try:
        counts, problems = verify(json.loads(args.report.read_text()), required)
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        parser.exit(1, f"Invalid XCTest evidence for {args.suite}: {error}\n")
    counts_summary = ", ".join(f"{result}: {count}" for result, count in sorted(counts.items()))
    print(f"XCTest {args.suite}: {counts_summary or 'no cases'}")
    if problems:
        parser.exit(1, "\n".join(problems) + "\n")
    if required:
        print(f"All {len(required)} required {args.suite} cases passed.")


if __name__ == "__main__":
    main()
