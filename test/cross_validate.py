"""Validate the exact exported schemas with the independent Python implementation,
both stock and as examples/validate.py prepares it, with its resources crawled once.

For an evenly spaced sample of each schema's rejected records, also check that
examples/validate.py explains the rejection as Ajv's report, written by npm test,
does: the same format problems, or the same failing constraints and lines.

A group with pythonFrames, the bound compile() reports, is validated with no more
Python stack than that, below the default recursion limit or above it. If the bound is
above it, examples/validate.py must also give the same answers when run as a command.
"""
import importlib.util
import json
import subprocess
import time
import sys
import tempfile
from pathlib import Path
from jsonschema import Draft202012Validator

REPORTS_PER_SCHEMA = 200
spec = importlib.util.spec_from_file_location("validate", Path(__file__).resolve().parent.parent / "examples" / "validate.py")
validate_py = importlib.util.module_from_spec(spec)
spec.loader.exec_module(validate_py)


def within(frames, label, call, *args):
    """call(*args) with at most frames frames on the stack, counted from call's own."""
    if frames is None:
        return call(*args)
    depth, frame = 0, sys._getframe()
    while frame is not None:
        depth, frame = depth + 1, frame.f_back
    limit = sys.getrecursionlimit()
    sys.setrecursionlimit(depth + frames)
    try:
        return call(*args)
    except RecursionError:
        raise AssertionError(f"{label} needs more than the {frames} Python stack frames compile() reported") from None
    finally:
        sys.setrecursionlimit(limit)


def check_command(group):
    """Run examples/validate.py on the group's schema and all of its records."""
    with tempfile.TemporaryDirectory() as folder:
        Path(folder, "schema.json").write_text(json.dumps(group["schema"]), encoding="utf-8")
        names, expected = [], []
        for i, case in enumerate(group["cases"]):
            names.append(f"{i}.json")
            Path(folder, names[-1]).write_text(json.dumps(case["data"]), encoding="utf-8")
            expected += [f"ACCEPT  {names[-1]}"] if case["expected"] else [f"REJECT  {names[-1]}", *case["failures"]]
        run = subprocess.run([sys.executable, validate_py.__file__, "schema.json", *names], cwd=folder, capture_output=True, encoding="utf-8")
    code = 0 if all(case["expected"] for case in group["cases"]) else 1
    if (run.returncode, run.stdout.splitlines()) != (code, expected):
        raise AssertionError(f'{group["name"]}: validate.py exited {run.returncode}, expected {code}, after printing:\n{run.stdout}{run.stderr}')


corpus_path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).with_name("corpus.json")
if not corpus_path.exists():
    raise SystemExit("Run npm test first to generate the corpus.")
corpus = json.loads(corpus_path.read_text())
started = time.perf_counter()
count = reports = 0
for group in corpus:
    Draft202012Validator.check_schema(group["schema"])
    stock = Draft202012Validator(group["schema"])
    validate = validate_py.validator_of(group["schema"])
    frames = group.get("pythonFrames")
    for case in group["cases"]:
        for label, validator in (("stock", stock), ("validate.py", validate)):
            actual = within(frames, f'{group["name"]}: {label} on {case["data"]!r}', validator.is_valid, case["data"])
            if actual != case["expected"]:
                raise AssertionError(f'{group["name"]}: {case["data"]!r}; expected {case["expected"]}, {label} got {actual}')
        count += 1
    rejected = [case for case in group["cases"] if not case["expected"]]
    step = max(1, -(-len(rejected) // REPORTS_PER_SCHEMA))
    for case in rejected[::step]:
        if "failures" not in case:
            raise SystemExit("Run npm test again: the corpus has no failure reports.")
        actual = validate_py.describe(*within(frames, f'{group["name"]}: failures() on {case["data"]!r}', validate_py.failures, validate, case["data"]))
        if actual != case["failures"]:
            raise AssertionError(f'{group["name"]}: {case["data"]!r}; Ajv reports {case["failures"]}, validate.py {actual}')
        reports += 1
    if frames is not None and frames > sys.getrecursionlimit():
        check_command(group)
    print(f'{group["name"]}: {len(group["cases"])} cases passed', flush=True)
print(f'PASS: {count} cases, {reports} reports, {len(corpus)} schemas, {time.perf_counter() - started:.2f}s')
