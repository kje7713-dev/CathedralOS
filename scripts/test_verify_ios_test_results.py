import importlib.util
from pathlib import Path
import unittest


SPEC = importlib.util.spec_from_file_location(
    "verify_ios_test_results",
    Path(__file__).with_name("verify-ios-test-results.py"),
)
GATE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GATE)


def case(identifier, result="Passed"):
    return {"nodeType": "Test Case", "nodeIdentifier": identifier + "()", "result": result}


def report(*cases):
    return {"testNodes": [{"nodeType": "Test Plan", "children": [
        {"nodeType": "Test Suite", "children": list(cases)},
    ]}]}


class TestVerifyIOSResults(unittest.TestCase):
    def test_all_required_cases_execute_and_pass(self):
        result = report(*(case(name) for name in GATE.REQUIRED_APP_CASES))
        counts, problems = GATE.verify(result, GATE.REQUIRED_APP_CASES)
        self.assertEqual(counts["Passed"], len(GATE.REQUIRED_APP_CASES))
        self.assertEqual(problems, [])

    def test_green_but_partial_or_skipped_suite_is_rejected(self):
        skipped, missing, *_ = sorted(GATE.REQUIRED_APP_CASES)
        cases = [case(name, "Skipped" if name == skipped else "Passed")
                 for name in GATE.REQUIRED_APP_CASES if name != missing]
        _, problems = GATE.verify(report(*cases), GATE.REQUIRED_APP_CASES)
        self.assertIn(f"Required case {skipped}: Skipped", problems)
        self.assertIn(f"Required case {missing}: not run", problems)

    def test_duplicate_or_wrong_suite_cannot_mask_a_bad_result(self):
        required = "RightSuite/testSimilarName"
        result = report(case("OtherSuite/testSimilarName"), case(required), case(required, "Failed"))
        _, problems = GATE.verify(result, {required})
        self.assertIn(f"{required}: Failed", problems)
        self.assertIn(f"Required case {required}: Passed, Failed", problems)

    def test_storekit_cannot_pass_with_no_successful_tests(self):
        _, problems = GATE.verify(report(case("StoreKit/testPurchases", "Skipped")), set())
        self.assertEqual(problems, ["No XCTest cases passed"])

    def test_storekit_requires_the_actual_transaction_cases(self):
        names = sorted(GATE.REQUIRED_STOREKIT_CASES)
        _, problems = GATE.verify(report(case("UnrelatedSuite/testNothing")), set(names))
        self.assertEqual(len(problems), len(names))
        self.assertTrue(all(problem.endswith(": not run") for problem in problems))
        cases = [case(name, "Skipped" if name == names[0] else "Passed") for name in names]
        _, problems = GATE.verify(report(*cases), set(names))
        self.assertEqual(problems, [f"Required case {names[0]}: Skipped"])
        _, problems = GATE.verify(report(*(case(name) for name in names)), set(names))
        self.assertEqual(problems, [])

    def test_unrelated_actual_failure_still_blocks_upload(self):
        result = report(case("StoreKit/testA"), case("StoreKit/testB", "Failed"))
        _, problems = GATE.verify(result, set())
        self.assertEqual(problems, ["StoreKit/testB: Failed"])


if __name__ == "__main__":
    unittest.main()
