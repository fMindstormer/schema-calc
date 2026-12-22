# Validator compatibility

Schema Calc's claim is that its output needs no Schema Calc: any conforming Draft 2020-12 validator should give the arithmetic's answer. This directory tests that claim against independent validators in five languages. Each one runs **with its default options** on the same generated corpora as the [Python cross-check](../README.md#verification), and every answer is compared with the arithmetic.

<!-- results:start -->
| Validator | Language | Version | Flat input (93) | Flat input, `$defs` layout (93) | Tally input (67) | Shipped examples (9) |
|---|---|---|---|---|---|---|
| ajv | JavaScript | 8.20.0 | all 45,467 agree | all 45,467 agree | all 31,521 agree | all 18 agree |
| @hyperjump/json-schema | JavaScript | 1.18.0 | all 45,467 agree | all 45,467 agree | all 31,521 agree | all 18 agree |
| @exodus/schemasafe | JavaScript | 1.3.0 | times out on 5 of 93 schemas; the other 44,536 cases agree | times out on 1 of 93 schemas; the other 45,451 cases agree | all 31,521 agree | all 18 agree |
| @cfworker/json-schema | JavaScript | 4.1.1 | refuses 81 of 93 schemas; the other 695 cases agree | all 45,467 agree | all 31,521 agree | refuses 5 of 9 schemas; the other 8 cases agree |
| jsonschema | Python | 4.25.1 | throws on 6 records of 93 schemas; the other 45,461 cases agree | throws on 8 records of 93 schemas; the other 45,459 cases agree | all 31,521 agree | all 18 agree |
| jsonschema-rs | Python | 0.60.3 | exceeds 2 GB on 56 of 93 schemas; the other 35,230 cases agree | exceeds 2 GB on 52 of 93 schemas; the other 35,713 cases agree | all 31,521 agree | exceeds 2 GB on 5 of 9 schemas; the other 8 cases agree |
| github.com/santhosh-tekuri/jsonschema/v6 | Go | v6.0.3 | all 45,467 agree | all 45,467 agree | all 31,521 agree | all 18 agree |
| github.com/kaptinlin/jsonschema | Go | v0.9.10 | all 45,467 agree | all 45,467 agree | all 31,521 agree | all 18 agree |
| com.networknt:json-schema-validator | Java | 3.0.8 | all 45,467 agree | all 45,467 agree | all 31,521 agree | all 18 agree |
| dev.harrel:json-schema | Java | 1.9.1 | all 45,467 agree | all 45,467 agree | all 31,521 agree | all 18 agree |
| com.github.erosb:json-sKema | Java | 0.32.0 | all 45,467 agree | all 45,467 agree | all 31,521 agree | all 18 agree |
| JsonSchema.Net | C# | 9.5.0 | all 45,467 agree | all 45,467 agree | all 31,521 agree | all 18 agree |
<!-- results:end -->

**No validator gave a wrong answer.** In every configuration, every record a validator checked got the arithmetic's answer. The validators differ in which schemas they will load, and in whether they have the stack for the deepest one:

- **Nine of the twelve load every schema with the default layout**, and @exodus/schemasafe loads all but a few of the largest. Version 0.1.0's schemas were refused by four of those nine. Both Go validators refused every flat schema, because Go's standard regexp (RE2) has no lookahead and the end-of-string test was `(?![\s\S])`. JsonSchema.Net stopped at System.Text.Json's limit of 64 nesting levels, which the invoice exceeded at 85. networknt did not finish loading the invoice within two minutes. The compiler now checks the end of a field with `$` plus a second pattern, `not: {pattern: "[^.0-9]"}` (in Python, Java and .NET `$` alone would also match before a final newline), and keeps every file within 32 levels. That costs 95–132 bytes per example; see [design.md](../docs/design.md#domain).
- **@cfworker/json-schema refuses resources embedded inside other resources.** It rejects exactly the 81 flat schemas in which one embedded `$id` resource sits inside another, reporting `Duplicate schema URI`: its dereferencing reaches such a resource both from the enclosing resource and from the root. The schemas are valid, and the other validators load them. With `compile(spec, { layout: 'defs' })` or `--defs`, every shared resource is declared in a root `$defs` instead; cfworker then loads every schema and agrees on every case, at 13–21% more bytes.
- **@exodus/schemasafe times out on some of the largest schemas.** Its loading time grows steeply with size, and from about 170 kB it can pass the harness's 120-second limit without reporting, so which schemas time out varies between runs and machines. In this run they were the five largest, from 364 to 927 kB: the signed list of lines, the three that multiply by a field with listed values, and the one made deeper than Python's default stack. With `$defs` only that last one timed out, and the slowest of the others loaded in 66 s. The schemas compiling `100 * a` and `1000 * a` timed out too while they were 333 kB and 911 kB; since a coefficient ending in zeros reads its field later instead, they are 37 kB and 31 kB. It gets every answer right. Of the other validators that load the five, networknt took up to 35 s, Ajv up to 19 s and the rest under 10 s.
- **jsonschema-rs runs out of memory loading the larger flat schemas** in either layout: it passes 2 GB while still loading 56 of the 93 (52 with `$defs`), including all five shipped ones. Which of the smaller ones do varies between runs. Unlimited, the 0.1.0 invoice reached nearly 4 GB within a minute without finishing. The flat schemas are small DAGs with heavily shared references, so this looks like expansion of shared subschemas at load time, but that is not verified. The nesting limit does not change it: on the 31 schemas before coefficients were added, between 16 and 56 levels, 9 to 11 still exceeded 2 GB. It loads the others in seconds and agrees on every case.
- **Python `jsonschema` runs out of stack on the deepest schema**, a sum of five signed amounts at 10+2 digits. Under Python's default recursion limit of 1,000 frames it raises `RecursionError` on 6 of that schema's 16 records (8 with `$defs`) and answers the others correctly. With a higher limit, which [validate.py](../examples/validate.py) sets, it answers all 16. `compile()` reports a bound on the frames a schema needs, and the command line and the playground warn when that is more than the default allows.
- **The same schema is near the limit of Ajv's own compiler**, which recurses along chains of references. Ajv loaded both layouts in this run, after the 92 schemas before it. In a fresh Node.js 24.6.0 process on an arm64 Mac, the `$defs` layout overflowed the JavaScript stack each time, because V8 had not yet optimised the compiler's functions, whose optimised frames are smaller; `node --stack-size=2000` avoids that. The default layout loaded in a fresh process too.
- **Lists are counted with `contains`.** A list's sum reads how many lines have each digit in a column, with `minContains` and `maxContains`. With `listSums: 'positions'` it reads each position through a partial `prefixItems` tuple instead, which Ajv's default strict mode warns about and refuses under `strict: true` unless `strictTuples` is off; the corpus uses the default.
- **Every validator loads every tally schema.** The [tally encoding](../docs/tally.md) uses no patterns or embedded resources and stays shallow, and all 31,521 cases agree everywhere.
- **Loading time varies widely for the same file.** The 41 kB shipped invoice took 4.8 s to load in schemasafe, 1.3 s in Ajv with its default options, 0.6 s in networknt, 0.3 s in json-sKema and 0.1 s in harrel; every other validator that loaded it took under a tenth of a second. The `$defs` layout loads faster in the slowest of them: 0.8 s in schemasafe, 0.2 s in Ajv and under 0.1 s in networknt. The 410 kB schema of listed multipliers took 11 s in Ajv, 3.9 s in networknt, 1.5 s in the santhosh-tekuri Go validator and 1.2 s in harrel. Python `jsonschema` builds lazily and pays instead while validating, crawling the whole schema for its `$id` resources on each validation: nearly four minutes for each flat suite, against seconds for most compiled validators. These timings come from a hosted Linux x64 runner, with two runners in parallel, and they only indicate scale.

Each refusal, timeout or exception comes from a limit of the validator or its runtime rather than the schemas' logic. The table shows which layout avoids it; for schemasafe and jsonschema-rs, smaller schemas do, and for jsonschema, a higher recursion limit.

## What is run

| Suite | Schemas | Cases | Source |
|---|---:|---:|---|
| Flat input | 93 | 45,467 | `test/corpus.json`, written by `npm test` |
| Flat input, `$defs` layout | 93 | 45,467 | The same contracts compiled with `layout: 'defs'` by the harness |
| Tally input, including malformed encodings | 67 | 31,521 | `test/tally-corpus.json`, written by `npm test` |
| Shipped examples | 9 | 18 | `examples/*.schema.json` with their `valid` and `invalid` records |

A case agrees when the validator accepts exactly the records whose arithmetic holds. **Wrong** counts a validator accepting a false equation or rejecting a true one; any wrong answer fails the run. A validator that refuses to load a schema, or throws while validating a record, gives no answer for it; the table reports those separately and never counts them as agreement. Runners report when a schema has loaded and after every 100 records. A runner that reports nothing for 120 seconds, or spends 15 minutes on one schema, is recorded as timed out. One whose resident memory passes 2 GB is recorded as exceeding memory. Either way it restarts at the next schema. The limits keep slow validators from being penalised for the corpus size, and keep a stalled one from exhausting a CI runner. Java runs with a fixed 1 GB heap and a 16 MB thread stack, so the JVM's lazy garbage collection is not mistaken for validator memory use. `results.json` has each schema's peak memory as sampled, which is 0 for a schema that finished before the first sample.

Every row is exactly what a new user of that library would write.

## Run it

Install the toolchains you want to test (Node.js, Python 3.13, Go, a JDK with Maven, the .NET SDK), then:

```sh
npm test                       # writes the two corpora
compat/setup.sh                # installs the pinned validators into bench/scratch/compat
npm run check:compat           # prints the comparison
npm run check:compat -- --write  # also updates results.json and the table above
```

`setup.sh` skips a toolchain that is missing, and the harness reports its rows as not run. `--only ajv,harrel` limits the run; `--require-all` fails if a runner is not installed. `COMPAT_TIMEOUT`, `COMPAT_SCHEMA_CAP` and `COMPAT_MEMORY_MB` set the limits above, and `COMPAT_JOBS` the number of runners at once. `--write` replaces only the rows that ran, and each row in [`results.json`](results.json) keeps its own date, platform, per-schema counts and error messages. The committed results are from the [Validator compatibility](../.github/workflows/compat.yml) workflow, which runs with `--write` and uploads its `results.json`.

Versions are pinned in [`js/package.json`](js/package.json) with its lockfile, [`python/requirements.txt`](python/requirements.txt), [`go/go.mod`](go/go.mod) with `go.sum`, [`java/pom.xml`](java/pom.xml) and [`dotnet/Compat.csproj`](dotnet/Compat.csproj) with its lockfile.

## Runner protocol

Each runner is a small program in its own language: `<runner> <validator> <corpus.json> [first group]`. It prints one JSON line naming the validator, its version and runtime, then one line per schema as it finishes:

```json
{"index":1,"name":"invoice","cases":2016,"falseAccepts":0,"falseRejects":0,"caseErrors":0,"caseError":null,"error":null,"seconds":0.84}
```

`error` is the validator's message when it refuses the schema; `caseError` is the first exception thrown while validating a record. [`scripts/compat.mjs`](../scripts/compat.mjs) starts the runners, enforces the time limit, restarts after a timeout or crash, and writes the results.
