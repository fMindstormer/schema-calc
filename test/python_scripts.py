"""Test the two standalone Python scripts on input the corpora do not have: what
examples/validate.py prints and exits with, above all for files it cannot check, and
which decimals en16931/convert.py rewrites. npm run check:python runs this first.
"""
import importlib.util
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


class Convert(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("convert", ROOT / "en16931" / "convert.py")
        cls.convert = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.convert)

    def test_amounts_get_two_fractional_digits(self):
        for text, expected in [("130", "130.00"), ("1.5", "1.50"), ("+1.50", "1.50"), (".5", "0.50"), ("5.", "5.00"), ("007.10000", "7.10"), ("-0.01", "-0.01"),
                               ("-0", "0.00"), ("-0.000", "0.00"), ("999999.99", "999999.99"), ("0000999999", "999999.00"), (" \t\r\n1.00\n", "1.00")]:
            self.assertEqual(self.convert.amount(text), expected, repr(text))

    def test_anything_else_is_unchanged_and_the_schema_rejects_it(self):
        # What a decimal parser may accept but xs:decimal does not, then values that do not fit.
        for text in ["1E2", "1_000.00", "\u0661\u0662.\u0663\u0664", "NaN", "sNaN", "Infinity", "\u00a01.00", "1.00\u2003", "1,00", "1 000.00", "--1", "\u22121.00", "+", ".", "", " ", None,
                     "1.005", "1.0000000000000000000000000000001", "1000000.00", "-1000000"]:
            self.assertEqual(self.convert.amount(text), text, repr(text))
            self.assertIsNone(re.fullmatch(r"-?(0|[1-9][0-9]{0,5})\.[0-9]{2}", text or ""), repr(text))

    def test_only_xml_whitespace_is_trimmed(self):
        self.assertIs(self.convert.indicator("\n true "), True)
        self.assertIs(self.convert.indicator("0"), False)
        self.assertTrue(self.convert.vat(" Vat\t"))
        for text in ["\u00a0true", "TRUE", "", None]:
            self.assertIsNone(self.convert.indicator(text), repr(text))
        for text in ["\u00a0VAT", "V AT", "GST", "", None]:
            self.assertFalse(self.convert.vat(text), repr(text))


if __name__ == "__main__":
    unittest.main()
