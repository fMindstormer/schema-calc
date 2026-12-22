"""Test the standalone Python script on input the corpora do not have: what
examples/validate.py prints and exits with, above all for files it cannot check.
npm run check:python runs this first.
"""
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCHEMA, VALID, INVALID = (ROOT / "examples" / f"invoice.{kind}.json" for kind in ("schema", "valid", "invalid"))
ACCEPTED = "ACCEPT  invoice.valid.json\n"
REJECTED = "REJECT  invoice.invalid.json\n  fails: total = subtotal + shipping - discount\n"


class Validate(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)

    def file(self, name, text):
        path = self.folder / name
        path.write_text(text, encoding="utf-8")
        return path

    def validate(self, *args):
        """The exit code and output of the command, which must print no traceback."""
        run = subprocess.run([sys.executable, ROOT / "examples" / "validate.py", *args], capture_output=True, encoding="utf-8")
        self.assertEqual(run.stderr, "")
        return run.returncode, run.stdout

    def test_exits_0_or_1_with_the_verdicts(self):
        self.assertEqual(self.validate(SCHEMA, VALID), (0, ACCEPTED))
        self.assertEqual(self.validate("--check-schema", SCHEMA, VALID, INVALID), (1, ACCEPTED + REJECTED))
        self.assertEqual(self.validate(SCHEMA, INVALID, VALID), (1, REJECTED + ACCEPTED))

    def test_exits_2_for_a_record_it_cannot_read_and_checks_the_others(self):
        broken = self.file("broken.json", '{"total": ')
        code, output = self.validate(SCHEMA, self.folder / "missing.json", INVALID, broken, VALID)
        self.assertEqual(code, 2)
        self.assertRegex(output, r"\AERROR   missing\.json\n  FileNotFoundError: .+\n" + re.escape(REJECTED)
                         + r"ERROR   broken\.json\n  JSONDecodeError: .+\n" + re.escape(ACCEPTED) + r"\Z")

    def test_exits_2_for_a_schema_it_cannot_use(self):
        unknown_type = self.file("unknown.schema.json", '{"type": "strin"}')
        for args, error in [((self.folder / "missing.schema.json",), "FileNotFoundError"), ((self.file("broken.schema.json", "{"),), "JSONDecodeError"),
                            (("--check-schema", unknown_type), "SchemaError")]:
            code, output = self.validate(*args, VALID)
            self.assertEqual(code, 2)
            self.assertRegex(output, rf"\AERROR   {re.escape(args[-1].name)}\n  {error}: .+\n\Z")

    def test_exits_2_for_a_record_too_deep_for_any_verdict(self):
        nested = self.file("nested.schema.json", json.dumps({"$ref": "#/$defs/list", "$defs": {"list": {"items": {"$ref": "#/$defs/list"}}}}))
        fits, too_deep = (self.file(f"{name}.json", "[" * depth + "]" * depth) for name, depth in (("fits", 1000), ("too-deep", 5000)))
        code, output = self.validate(nested, too_deep, fits)
        self.assertEqual(code, 2)
        self.assertRegex(output, r"\AERROR   too-deep\.json\n  RecursionError: .+\nACCEPT  fits\.json\n\Z")


if __name__ == "__main__":
    unittest.main()
