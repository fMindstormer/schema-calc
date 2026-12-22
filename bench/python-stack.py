"""Check the Python stack bound that compile() reports (stats.pythonStack) against what
stock jsonschema needs: for a spread sample of each group's records, bisect the smallest
recursion limit, counted from the call's own frame, at which is_valid, examples/validate.py's
failures() and, for a few records, an uncrawled stock validator still finish. Each trial
first clears the regex and URL caches and validate.py's index of the schema, so every
pattern and reference is parsed where it is first used, as in a fresh process. Exits 1 if
any record needs more than its group's bound.

    .venv/bin/python bench/python-stack.py test/corpus.json [RECORDS_PER_VERDICT]

Takes the corpus format npm test writes: groups with schema, cases and pythonFrames.
Prints one JSON line per group, then a summary. Sizes and frame counts only, no timings.
"""
import importlib.util
import json
import re
import sys
import threading
import urllib.parse
from pathlib import Path
from jsonschema import Draft202012Validator

spec = importlib.util.spec_from_file_location("validate", Path(__file__).resolve().parent.parent / "examples" / "validate.py")
validate_py = importlib.util.module_from_spec(spec)
spec.loader.exec_module(validate_py)


def depth():
    frame, n = sys._getframe(1), 0
    while frame is not None:
        frame, n = frame.f_back, n + 1
    return n


def finishes(limit, call, *args):
    """Whether call(*args) finishes with limit frames available from its own frame."""
    re.purge()
    urllib.parse.clear_cache()
    validate_py.indexed = None, {}
    base, old = depth(), sys.getrecursionlimit()
    sys.setrecursionlimit(base + limit)
    try:
        call(*args)
        return True
    except RecursionError:
        return False
    finally:
        sys.setrecursionlimit(old)


def need(call, *args, guess):
    hi = guess
    while not finishes(hi, call, *args):
        hi *= 2
    lo = 1
    while lo < hi:
        mid = (lo + hi) // 2
        if finishes(mid, call, *args):
            hi = mid
        else:
            lo = mid + 1
    return lo


def spread(items, n):
    return items if len(items) <= n else [items[i * len(items) // n] for i in range(n)]


def main():
    sys.setrecursionlimit(100000)
    per = int(sys.argv[2]) if len(sys.argv) > 2 else 12
    groups, under = json.loads(Path(sys.argv[1]).read_text()), []
    for group in groups:
        bound = group["pythonFrames"]
        crawled = validate_py.validator_of(group["schema"])
        stock = Draft202012Validator(group["schema"])
        records = spread([c["data"] for c in group["cases"] if c["expected"]], per) + spread([c["data"] for c in group["cases"] if not c["expected"]], per)
        found = {"isValid": 0, "failures": 0, "stock": 0}
        for i, record in enumerate(records):
            found["isValid"] = max(found["isValid"], need(crawled.is_valid, record, guess=bound))
            found["failures"] = max(found["failures"], need(validate_py.failures, crawled, record, guess=bound))
            if i in (0, len(records) - 1):
                found["stock"] = max(found["stock"], need(stock.is_valid, record, guess=bound))
        most = max(found.values())
        if most > bound:
            under.append(group["name"])
        print(json.dumps({"name": group["name"], "bound": bound, "needed": most, **found, "records": len(records)}), flush=True)
    print(json.dumps({"groups": len(groups), "underBound": under}))
    return 1 if under else 0


if __name__ == "__main__":
    # A raised limit needs a C stack to match.
    threading.stack_size(512 * 1024 * 1024)
    result = []
    thread = threading.Thread(target=lambda: result.append(main()))
    thread.start()
    thread.join()
    sys.exit(result[0] if result else 1)
