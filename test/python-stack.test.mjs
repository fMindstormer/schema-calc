import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '../src/compiler.mjs';
import { compileTally } from '../src/tally.mjs';
import { presets } from '../src/presets.mjs';
import { pythonStack, pythonStackWarning, PYTHON_STACK_WARNING } from '../src/python-stack.mjs';

const DRAFT = 'https://json-schema.org/draft/2020-12/schema';
const BASE = 'https://schema-calc.invalid/0123456789abcdef/';
const LEAF = { type: 'string', pattern: '[1-9].{11}$' };
const frames = body => pythonStack({ $schema: DRAFT, $id: BASE, ...body }).frames;
const chain = (wrap, n, node = LEAF) => { for (let i = 0; i < n; i++) node = wrap(node, i); return node; };

test('the stack bound counts the frames stock jsonschema 4.25.1 spends on each keyword', () => {
  // Each value is the smallest recursion limit, counted from is_valid's frame, at which
  // jsonschema 4.25.1 on CPython 3.13 validated a string that takes the whole chain, with
  // its regex and URL caches cleared: bisected with sys.setrecursionlimit, stock and as
  // examples/validate.py prepares it, for is_valid and for validate.py's failures().
  const measured = {
    allOf: [n => ({ allOf: [n] }), 34], anyOf: [n => ({ anyOf: [false, n] }), 34],
    then: [n => ({ if: true, then: n }), 34], else: [n => ({ if: false, else: n }), 34],
    if: [n => ({ if: n, then: true, else: true }), 44], not: [n => ({ not: { not: n } }), 74],
    properties: [n => ({ properties: { a: n } }), 34],
    items: [n => ({ type: 'array', items: n }), 34], prefixItems: [n => ({ type: 'array', prefixItems: [n] }), 34],
    contains: [n => ({ type: 'array', contains: n, minContains: 1 }), 44],
  };
  for (const [keyword, [wrap, expected]] of Object.entries(measured)) assert.equal(frames({ allOf: [chain(wrap, 10)] }), expected, keyword);
  // References by $id, declared in root $defs as the defs layout does, and by pointer.
  const defs = {}, pointers = {};
  const byId = chain((n, i) => { defs[`d${i}`] = { $id: `d${i}`, ...n }; return { $ref: `d${i}` }; }, 10);
  const byPointer = chain((n, i) => { pointers[`d${i}`] = n; return { $ref: `#/$defs/d${i}` }; }, 10);
  assert.equal(frames({ allOf: [byId], $defs: defs }), 34);
  assert.equal(frames({ allOf: [byPointer], $defs: pointers }), 34);
  // At the deepest point: a type check, a regex compiled on first use, a required check,
  // a reference's lookup, or a regex whose groups parse deeper.
  assert.equal(frames({ allOf: [{ type: 'string' }] }), 9);
  assert.equal(frames({ allOf: [LEAF] }), 14);
  assert.equal(frames({ allOf: [{ required: ['a'] }] }), 8);
  assert.equal(frames({ allOf: [{ $ref: '#/$defs/a' }], $defs: { a: true } }), 12);
  assert.equal(frames({ allOf: [{ pattern: '^-?(?:0|[1-9][0-9]{0,9})\\.[0-9]{2}$' }] }), 16);
});

test('the stack bound takes each constraint\'s deepest path, and the whole schema\'s', () => {
  for (const [name, expected] of Object.entries({ invoice: [247], allocation: [153], carry: [196], split: [145, 143], lines: [223, 200] })) {
    const { stats } = compile(presets[name].spec);
    assert.deepEqual(stats.pythonStack.constraints.map(c => c.frames), expected, name);
    assert.equal(stats.pythonStack.frames, Math.max(...expected), name);
    assert.equal(pythonStackWarning(stats.pythonStack), null, `${name} needs no warning`);
  }
  const { stats } = compile(presets.lines.spec);
  assert.deepEqual(stats.pythonStack.constraints, [
    { list: null, source: 'sum(lines.amount) = total', frames: 223 },
    { list: 'lines', source: 'lines.amount = lines.net + lines.tax', frames: 200 }]);
  assert.equal(stats.pythonStack.jsonschema, '4.25.1');
  // A named constraint keeps its name; another layout has a bound of its own.
  const named = compile({ ...presets.invoice.spec, constraints: [{ name: 'Total', constraint: presets.invoice.spec.constraints[0] }] }).stats.pythonStack;
  assert.equal(named.constraints[0].name, 'Total');
  assert.ok(compile(presets.invoice.spec, { layout: 'defs' }).stats.pythonStack.frames > 247);
});

test('the stack bound refuses what it cannot bound', () => {
  // A tally schema recurses along the record's columns; its depth is the record's.
  assert.throws(() => pythonStack(compileTally(presets.invoice.spec).schema), /recurses/);
  assert.throws(() => pythonStack({ $id: BASE, $dynamicRef: '#x' }), /no frame model for the keyword \$dynamicRef/);
  assert.throws(() => pythonStack({ $id: BASE, $ref: 'missing' }), /unresolved reference missing/);
  assert.throws(() => pythonStack({ $id: BASE, $ref: '#anchor' }), /anchors are not modelled/);
});

test('the warning names the constraints too deep for Python\'s default recursion limit', () => {
  const stack = constraints => ({ jsonschema: '4.25.1', python: '3.13', frames: Math.max(...constraints.map(c => c.frames)), constraints });
  assert.equal(pythonStackWarning(stack([{ list: null, source: 'a = b', frames: PYTHON_STACK_WARNING }])), null);
  const warning = pythonStackWarning(stack([{ list: null, source: 'a = b', frames: 950 }, { list: null, source: 'c = d', frames: 400 },
    { list: null, source: 'e = f + g', name: 'Total', frames: 1234 }]));
  assert.match(warning, /^Python jsonschema 4\.25\.1 may need 1,234 stack frames .*default recursion limit of 1,000/);
  assert.match(warning, /RecursionError/);
  assert.match(warning, / Deepest: Total, e = f \+ g \(1,234 frames\); a = b \(950 frames\)\.$/);
});

test('the command line reports the bound and warns above it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'schema-calc-stack-'));
  try {
    const run = spec => {
      writeFileSync(join(dir, 'contract.json'), JSON.stringify(spec));
      return spawnSync(process.execPath, [fileURLToPath(new URL('../bin/schema-calc.mjs', import.meta.url)), join(dir, 'contract.json'), join(dir, 'out.json')], { encoding: 'utf8' });
    };
    const invoice = run(presets.invoice.spec);
    assert.equal(invoice.status, 0);
    assert.match(invoice.stderr, /; at most 247 Python stack frames\.\n$/);
    assert.doesNotMatch(invoice.stderr, /warning/);
    const deep = run({ fields: ['f0', 'f1', 'f2', 'f3', 'f4', 'f5'], integerDigits: 10, scale: 2, signed: true, constraints: ['f0 + f1 + f2 + f3 + f4 = f5'] });
    assert.equal(deep.status, 0);
    assert.match(deep.stderr, /\nschema-calc: warning: Python jsonschema 4\.25\.1 may need 1,\d{3} stack frames.* Deepest: f0 \+ f1 \+ f2 \+ f3 \+ f4 = f5 \(1,\d{3} frames\)\.\n$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
