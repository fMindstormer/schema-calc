import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import Ajv2020 from 'ajv/dist/2020.js';
import { compile } from '../src/compiler.mjs';
import { presets } from '../src/presets.mjs';
import { schemaResources, MAX_DEPTH, MAX_SUBSCHEMAS } from '../src/resources.mjs';
import { prepareValidator } from '../src/ajv-validator.mjs';
import { describeFailures } from '../src/failures.mjs';
import { pythonStackWarning } from '../src/python-stack.mjs';
import { compileTally, encodeTally, decodeTally, MAX_TALLY_COPIES } from '../src/tally.mjs';
import { parseEquation, parseConstraint, parseRule, normalizeSpec, instantiate } from '../src/syntax.mjs';

const corpus = [];
const tallyCorpus = [];
// prepared checks a group as the playground does: stock Ajv's compiler recurses through
// references, and overflows its stack on schemas hundreds of references deep.
function contract(name, spec, { tally = true, prepared = false } = {}) {
  const { schema, stats } = compile(spec);
  // List positions are partial prefixItems tuples, which Ajv's strictTuples refuses.
  const validator = prepared ? prepareValidator(schema) : new Ajv2020({ strict: true, strictTuples: false, inlineRefs: false }).compile(schema);
  // test/cross_validate.py validates each group with the Python stack this bound allows.
  const group = { name, spec, schema, pythonFrames: stats.pythonStack.frames, cases: [] };
  corpus.push(group);
  if (!tally) {
    return (data, expected) => {
      assert.equal(validator(data), expected, `${name}: ${JSON.stringify(data)}`);
      group.cases.push({ data, expected });
    };
  }
  const tallySchema = compileTally(spec).schema;
  const tallyValidator = new Ajv2020({ strict: true, inlineRefs: false }).compile(tallySchema);
  const tallyGroup = { name, schema: tallySchema, cases: [] };
  tallyCorpus.push(tallyGroup);
  return (data, expected) => {
    assert.equal(validator(data), expected, `${name}: ${JSON.stringify(data)}`);
    group.cases.push({ data, expected });
    let encoded;
    try { encoded = encodeTally(spec, data); }
    catch (error) {
      assert.equal(expected, false, `Unexpected representation error: ${error.message}`);
      return; // Malformed decimal source is checked before it has a wire encoding.
    }
    assert.deepEqual(decodeTally(spec, encoded), data);
    assert.equal(tallyValidator(encoded), expected, `tally ${name}: ${JSON.stringify(data)}`);
    tallyGroup.cases.push({ data: encoded, expected });
  };
}
const money = (minor, scale = 2) => {
  const text = String(minor).padStart(scale + 1, '0');
  return scale ? `${text.slice(0, -scale)}.${text.slice(-scale)}` : text;
};
const amounts = values => values.map(value => money(value));
let seed = 0x531ECA1C;
function random(limit) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed % limit;
}

test('exhaustive one-digit addition, including overflow', () => {
  const check = contract('exhaustive addition', { fields: ['a', 'b', 'total'], constraints: ['total = a + b'], integerDigits: 1, scale: 0 });
  for (let a = 0; a < 10; a++) for (let b = 0; b < 10; b++) for (let total = 0; total < 10; total++) {
    check({ a: String(a), b: String(b), total: String(total) }, total === a + b);
  }
});

test('invoice agrees with an independent BigInt oracle', () => {
  const check = contract('invoice', presets.invoice.spec);
  check(presets.invoice.valid, true);
  check(presets.invoice.invalid, false);
  for (let i = 0; i < 350; i++) {
    const subtotal = BigInt(random(1000000)), shipping = BigInt(random(1000000)), discount = BigInt(random(1000000));
    const result = subtotal + shipping - discount;
    const total = result >= 0n && result < 1000000n ? result : BigInt(random(1000000));
    const row = { subtotal: money(subtotal), shipping: money(shipping), discount: money(discount), total: money(total) };
    check(row, total === result);
    const wrong = (total + 1n) % 1000000n;
    check({ ...row, total: money(wrong) }, wrong === result);
  }
});

test('every pair of two-digit addends, correct sums and one-unit errors', () => {
  const check = contract('exhaustive two-digit carries', { fields: ['a', 'b', 'total'], constraints: ['a + b = total'], integerDigits: 2, scale: 0 });
  for (let a = 0; a < 100; a++) for (let b = 0; b < 100; b++) {
    const sum = a + b;
    const total = sum % 100;
    check({ a: String(a), b: String(b), total: String(total) }, sum < 100);
    check({ a: String(a), b: String(b), total: String((total + 1) % 100) }, false);
  }
});

test('mixed-radix transitions agree with signed linear arithmetic', () => {
  // Coefficients and expected values are generated independently of the source parser.
  for (let i = 0; i < 16; i++) {
    const ca = random(7) - 3, cb = random(7) - 3, cc = random(7) - 3;
    const constant = random(19) - 9;
    const terms = [[ca, 'a'], [cb, 'b'], [cc, 'c']].flatMap(([c, name]) => Array.from({ length: Math.abs(c) }, () => `${c < 0 ? '-' : '+'} ${name}`));
    const equation = `result = 0 ${terms.join(' ')} ${constant < 0 ? '-' : '+'} ${Math.abs(constant)}`;
    const check = contract(`signed linear ${i}`, { fields: ['a', 'b', 'c', 'result'], constraints: [equation], integerDigits: 2, scale: 0 });
    for (let j = 0; j < 80; j++) {
      const a = random(30), b = random(30), c = random(30);
      const expected = BigInt(ca) * BigInt(a) + BigInt(cb) * BigInt(b) + BigInt(cc) * BigInt(c) + BigInt(constant);
      const result = expected >= 0n && expected < 100n ? expected : BigInt(random(100));
      check({ a: String(a), b: String(b), c: String(c), result: String(result) }, result === expected);
      const alternate = (result + 1n) % 100n;
      check({ a: String(a), b: String(b), c: String(c), result: String(alternate) }, alternate === expected);
    }
  }
});

test('cross-column carries, borrows, zero padding, and overflow', () => {
  const check = contract('carry chains', presets.carry.spec);
  for (const [a, b, result, expected] of [
    [99999n, 1n, 100000n, true], [99999n, 1n, 0n, false],
    [999999n, 1n, 0n, false], [999999n, 0n, 999999n, true],
    [0n, 0n, 0n, true], [1n, 9n, 10n, true], [9n, 91n, 100n, true],
    [9999n, 1n, 10000n, true], [1n, 0n, 0n, false]
  ]) check({ balance: money(a), deposit: money(b), result: money(result) }, expected);
});

test('constants and multiple simultaneous equations', () => {
  const check = contract('allocation', presets.allocation.spec);
  check(presets.allocation.valid, true); check(presets.allocation.invalid, false);
  const coupled = contract('coupled equations', { fields: ['a', 'b', 'c'], constraints: ['a + b = 1.00', 'c = a - b'], integerDigits: 2, scale: 2 });
  coupled({ a: '0.75', b: '0.25', c: '0.50' }, true);
  coupled({ a: '0.75', b: '0.25', c: '0.51' }, false);
  coupled({ a: '0.25', b: '0.75', c: '0.50' }, false);
  const overflow = contract('constant carry beyond width', { fields: ['a', 'b'], constraints: ['a + b = 9 + 9'], integerDigits: 1, scale: 0 });
  overflow({ a: '9', b: '9' }, true); overflow({ a: '1', b: '7' }, false);
  const reversed = contract('positive constant overflow', { fields: ['a', 'b'], constraints: ['9 + 9 = a + b'], integerDigits: 1, scale: 0 });
  reversed({ a: '9', b: '9' }, true); reversed({ a: '1', b: '7' }, false);
});

test('signed and repeated terms, cancellation, and constant-only equations', () => {
  const check = contract('repeated terms', { fields: ['a', 'b', 'c'], constraints: ['-a + b + b = c - 2'], integerDigits: 2, scale: 0 });
  for (let i = 0; i < 100; i++) {
    const a = random(100), b = random(50), c = -a + 2 * b + 2;
    if (c >= 0 && c < 100) check({ a: String(a), b: String(b), c: String(c) }, true);
    const candidate = random(100);
    check({ a: String(a), b: String(b), c: String(candidate) }, candidate === c);
  }
});

test('whole-number coefficients agree with an independent BigInt oracle', () => {
  // Coefficients and expected values are generated independently of the source parser.
  // 17 and above have no tally encoding; 1000 also overflowed Ajv's stack before region limits.
  const magnitudes = [2, 3, 7, 12, 16, 17, 100, 1000];
  for (let i = 0; i < magnitudes.length; i++) {
    const ca = magnitudes[i] * (i % 3 === 1 ? -1 : 1);
    const cb = (1 + random(16)) * (random(2) ? 1 : -1);
    const constant = random(41) - 20;
    const term = (c, name, swap) => `${c < 0 ? '-' : '+'} ${swap ? `${name} * ${Math.abs(c)}` : `${Math.abs(c)} * ${name}`}`;
    const equation = `result = ${term(ca, 'a', i % 2)} ${term(cb, 'b', i % 3 === 0)} ${constant < 0 ? '-' : '+'} ${money(Math.abs(constant), 1)}`;
    const spec = { fields: ['a', 'b', 'result'], constraints: [equation], integerDigits: 3, scale: 1 };
    const check = contract(`coefficients ${i}`, spec, { tally: Math.abs(ca) <= MAX_TALLY_COPIES });
    for (let j = 0; j < 80; j++) {
      // Keep each product within range half of the time, so that true cases occur.
      const bound = c => j % 2 ? Math.floor(10000 / Math.abs(c)) + 1 : 10000;
      const a = BigInt(random(bound(ca))), b = BigInt(random(bound(cb)));
      const expected = BigInt(ca) * a + BigInt(cb) * b + BigInt(constant);
      const result = expected >= 0n && expected < 10000n ? expected : BigInt(random(10000));
      check({ a: money(a, 1), b: money(b, 1), result: money(result, 1) }, result === expected);
      const alternate = (result + 1n) % 10000n;
      check({ a: money(a, 1), b: money(b, 1), result: money(alternate, 1) }, alternate === expected);
    }
  }
});

test('a coefficient means repeated terms, in either order', () => {
  const spec = normalizeSpec({ fields: ['a', 'b', 'c'], constraints: ['a = b'] });
  const terms = source => parseEquation(source, spec).terms;
  assert.deepEqual(terms('3 * a + b = c'), terms('a + a + a + b = c'));
  assert.deepEqual(terms('a*3 + b = c'), terms('3*a + b = c'));
  assert.deepEqual(terms('c - 2 * a = b'), [['a', -2], ['b', -1], ['c', 1]]);
  assert.deepEqual(terms('2 * a - a * 2 = 0'), []);
  assert.deepEqual(terms('1000 * a = c'), [['a', 1000], ['c', -1]]);
  const check = contract('coefficient and repetition', { fields: ['a', 'b'], constraints: ['16 * a = b + b'], integerDigits: 2, scale: 0 });
  for (let a = 0; a < 13; a++) for (const b of [8 * a, 8 * a + 1]) if (b < 100) check({ a: String(a), b: String(b) }, b === 8 * a);
});

const compare = { '=': (x, y) => x === y, '<=': (x, y) => x <= y, '>=': (x, y) => x >= y, '<': (x, y) => x < y, '>': (x, y) => x > y };

test('exhaustive one-digit inequalities', () => {
  for (const relation of ['<=', '>=', '<', '>']) {
    const check = contract(`exhaustive ${relation}`, { fields: ['a', 'b', 'total'], constraints: [`a + b ${relation} total`], integerDigits: 1, scale: 0 });
    for (let a = 0; a < 10; a++) for (let b = 0; b < 10; b++) for (let total = 0; total < 10; total++) {
      check({ a: String(a), b: String(b), total: String(total) }, compare[relation](a + b, total));
    }
  }
});

test('signed inequalities agree with an independent BigInt oracle, one unit either side', () => {
  // Coefficients, relations and expected values are generated independently of the source parser.
  for (let i = 0; i < 15; i++) {
    const relation = ['<=', '>=', '<', '>', '='][i % 5];
    const ca = random(11) - 5 || 1, cb = random(11) - 5 || -1, constant = random(41) - 20;
    const term = (c, name) => `${c < 0 ? '-' : '+'} ${Math.abs(c)} * ${name}`;
    const equation = `${term(ca, 'a')} ${term(cb, 'b')} ${constant < 0 ? '-' : '+'} ${money(Math.abs(constant), 1)} ${relation} c`;
    const check = contract(`signed inequality ${i}`, { fields: ['a', 'b', 'c'], constraints: [equation], integerDigits: 2, scale: 1 });
    for (let j = 0; j < 60; j++) {
      // Half the time keep |ca a| + |cb b| below 1000, so both sides can be close.
      const bound = coefficient => j % 2 ? Math.floor(500 / Math.abs(coefficient)) : 1000;
      const a = BigInt(random(bound(ca))), b = BigInt(random(bound(cb)));
      const left = BigInt(ca) * a + BigInt(cb) * b + BigInt(constant);
      // Near the boundary where possible: the exact value and one unit either side.
      const near = left + BigInt(random(3) - 1);
      const c = j % 3 && near >= 0n && near < 1000n ? near : BigInt(random(1000));
      check({ a: money(a, 1), b: money(b, 1), c: money(c, 1) }, compare[relation](left, c));
    }
  }
});

test('inequalities at full precision, against constants and alongside equations', () => {
  const wide = contract('inequality 10.2', { fields: ['a', 'b'], constraints: ['a <= b'], integerDigits: 10, scale: 2 });
  for (const [a, b] of [[999999999999n, 999999999999n], [999999999999n, 999999999998n], [0n, 0n], [1n, 0n], [0n, 999999999999n], [500000000000n, 499999999999n]]) {
    wide({ a: money(a), b: money(b) }, a <= b);
  }
  const bounds = contract('constant bounds', { fields: ['fee'], constraints: ['fee >= 0.50', 'fee < 100', '2 * fee <= 150.00'], integerDigits: 3, scale: 2 });
  for (let fee = 0n; fee < 100000n; fee += 1n + BigInt(random(997))) bounds({ fee: money(fee) }, fee >= 50n && fee < 7501n);
  for (const fee of [49n, 50n, 7500n, 7501n, 9999n, 10000n]) bounds({ fee: money(fee) }, fee >= 50n && fee <= 7500n);
  const constants = contract('constant-only relations', { fields: ['a'], constraints: ['1 <= 2', '2 >= 2', '0 < 0.01', 'a >= 0'], integerDigits: 1, scale: 2 });
  constants({ a: '0.00' }, true); constants({ a: '9.99' }, true);
  const never = contract('false constant relation', { fields: ['a'], constraints: ['2 < 2'], integerDigits: 1, scale: 0 });
  never({ a: '0' }, false);
  const split = contract('even split', presets.split.spec);
  split(presets.split.valid, true); split(presets.split.invalid, false);
  for (let i = 0; i < 300; i++) {
    const total = BigInt(i < 100 ? i : random(1000000)), share = total / 3n;
    for (const candidate of [share - 1n, share, share + 1n]) if (candidate >= 0n) split({ total: money(total), share: money(candidate) }, candidate === share);
  }
  const invoice = contract('invoice with a discount bound', { ...presets.invoice.spec, constraints: [...presets.invoice.spec.constraints, 'discount <= subtotal'] });
  invoice(presets.invoice.valid, true); invoice(presets.invoice.invalid, false);
  for (let i = 0; i < 200; i++) {
    const subtotal = BigInt(random(1000000)), shipping = BigInt(random(10000)), discount = BigInt(random(i % 2 ? 1000000 : Number(subtotal) + 2));
    const result = subtotal + shipping - discount;
    const total = result >= 0n && result < 1000000n ? result : BigInt(random(1000000));
    invoice({ subtotal: money(subtotal), shipping: money(shipping), discount: money(discount), total: money(total) }, total === result && discount <= subtotal);
  }
});

test('inequalities normalize to a sum at most zero', () => {
  const spec = normalizeSpec({ fields: ['a', 'b'], constraints: ['a = b'], scale: 2 });
  const parsed = source => { const { terms, constant, relation } = parseConstraint(source, spec); return { terms, constant, relation }; };
  assert.deepEqual(parsed('a <= b'), { terms: [['a', 1], ['b', -1]], constant: 0n, relation: '<=' });
  assert.deepEqual(parsed('a >= b + 1'), { terms: [['a', -1], ['b', 1]], constant: 100n, relation: '<=' });
  assert.deepEqual(parsed('a < b'), { terms: [['a', 1], ['b', -1]], constant: 1n, relation: '<=' });
  assert.deepEqual(parsed('a > 2 * b - 0.5'), { terms: [['a', -1], ['b', 2]], constant: -49n, relation: '<=' });
  assert.deepEqual(parsed('a = b'), { terms: [['a', 1], ['b', -1]], constant: 0n, relation: '=' });
  // The frozen benchmark compilers read every parsed result as an equality.
  assert.throws(() => parseEquation('a <= b', spec), /equality sign/);
});

test('lists sum their items, missing items count as zero', () => {
  for (const length of [1, 2, 5, 8]) {
    const check = contract(`list of ${length}`, { fields: ['subtotal'], lists: { lines: length }, constraints: ['sum(lines) = subtotal'], integerDigits: 4, scale: 2 }, { tally: false });
    for (let i = 0; i < 120; i++) {
      const count = i < length + 1 ? i : random(length + 1);
      const lines = Array.from({ length: count }, () => BigInt(random(Math.floor(1000000 / length))));
      const sum = lines.reduce((a, b) => a + b, 0n);
      for (const subtotal of [sum, sum + 1n, sum - 1n, BigInt(random(1000000))]) {
        if (subtotal >= 0n && subtotal < 1000000n) check({ lines: amounts(lines), subtotal: money(subtotal) }, subtotal === sum);
      }
    }
  }
});

test('lists with coefficients, inequalities, other fields and each other', () => {
  const invoice = contract('invoice lines', {
    fields: ['subtotal', 'shipping', 'discount', 'total'], lists: { lines: 6 },
    constraints: ['sum(lines) = subtotal', 'total = subtotal + shipping - discount', 'discount <= subtotal'], integerDigits: 4, scale: 2
  }, { tally: false });
  for (let i = 0; i < 200; i++) {
    const lines = Array.from({ length: random(7) }, () => BigInt(random(150000)));
    const sum = lines.reduce((a, b) => a + b, 0n), shipping = BigInt(random(5000)), discount = BigInt(random(i % 2 ? 20000 : 1000000));
    const subtotal = i % 3 ? sum : sum + BigInt(random(3)) - 1n, total = subtotal + shipping - discount;
    if (subtotal < 0n || subtotal >= 1000000n || total < 0n || total >= 1000000n) continue;
    invoice({ lines: amounts(lines), subtotal: money(subtotal), shipping: money(shipping), discount: money(discount), total: money(total) },
      subtotal === sum && discount <= subtotal);
  }
  const weighted = contract('weighted lists', { fields: ['limit'], lists: { a: 3, b: 3 }, constraints: ['2 * sum(a) <= sum(b) * 3 + limit'], integerDigits: 2, scale: 0 }, { tally: false });
  for (let i = 0; i < 300; i++) {
    // A small modulus of this generator repeats with a short period; reduce a prime one.
    const a = Array.from({ length: random(997) % 4 }, () => BigInt(random(100))), b = Array.from({ length: random(997) % 4 }, () => BigInt(random(60)));
    const total = list => list.reduce((x, y) => x + y, 0n), edge = 2n * total(a) - 3n * total(b) + BigInt(random(3)) - 1n;
    const limit = i % 2 && edge >= 0n && edge < 100n ? edge : BigInt(random(100));
    weighted({ a: a.map(String), b: b.map(String), limit: String(limit) }, 2n * total(a) <= 3n * total(b) + limit);
  }
  const balance = contract('balanced lists', { fields: [], lists: { debits: 4, credits: 4 }, constraints: ['sum(debits) = sum(credits)'], integerDigits: 3, scale: 2 }, { tally: false });
  balance({ debits: ['100.00', '0.50'], credits: ['50.25', '50.25'] }, true);
  balance({ debits: [], credits: [] }, true);
  balance({ debits: ['0.01'], credits: [] }, false);
  balance({ debits: ['999.99', '999.99', '999.99', '999.99'], credits: ['999.99', '999.99', '999.99', '999.99'] }, true);
  balance({ debits: ['999.99', '999.99', '999.99', '999.99'], credits: ['999.99', '999.99', '999.99', '999.98'] }, false);
});

test('list records are checked like fields', () => {
  const spec = { fields: ['subtotal'], lists: { lines: 3 }, constraints: ['sum(lines) = subtotal'], integerDigits: 4, scale: 2 };
  const check = contract('list domain', spec, { tally: false });
  check({ lines: ['1.00', '2.00', '3.00'], subtotal: '6.00' }, true);
  check({ lines: [], subtotal: '0.00' }, true);
  for (const lines of [['1.00', '2.00', '3.00', '0.00'], { 0: '6.00' }, '6.00', null, ['6.0'], [6], ['06.00'], ['6.00\n'], [null], [['6.00']]]) {
    check({ lines, subtotal: '6.00' }, false);
  }
  check({ subtotal: '0.00' }, false);
  check({ lines: [], subtotal: '0.00', extra: [] }, false);
  // Ajv finds embedded resources with json-schema-traverse, which skips prefixItems.
  for (const { name, schema } of corpus) {
    JSON.stringify(schema, (key, value) => {
      if (key === 'prefixItems') assert.ok(!JSON.stringify(value).includes('"$id"'), `${name} declares a resource under prefixItems`);
      return value;
    });
  }
  assert.throws(() => compileTally(spec), /tally encoding does not support lists/);
});

test('lists of objects sum named fields and allow other properties', () => {
  const lines = contract('object lines', { fields: ['subtotal'], lists: { lines: { maxItems: 5, fields: ['amount'] } }, constraints: ['sum(lines.amount) = subtotal'] }, { tally: false });
  for (let i = 0; i < 150; i++) {
    const amounts = Array.from({ length: random(997) % 6 }, () => BigInt(random(200000)));
    const sum = amounts.reduce((a, b) => a + b, 0n);
    const items = amounts.map((amount, j) => j % 2 ? { amount: money(amount) } : { description: `item ${j}`, amount: money(amount), quantity: j });
    for (const subtotal of [sum, sum + 1n, sum - 1n]) if (subtotal >= 0n && subtotal < 1000000n) lines({ lines: items, subtotal: money(subtotal) }, subtotal === sum);
  }
  for (const items of [[{ description: 'no amount' }], [{ amount: '1.0' }], ['1.00'], [null], [{ amount: 1 }], [{ amount: '1.00' }, { amount: '1.00' }, { amount: '1.00' }, { amount: '1.00' }, { amount: '1.00' }, { amount: '1.00' }]]) {
    lines({ lines: items, subtotal: '1.00' }, false);
  }
  const taxed = contract('net and tax lines', {
    fields: ['net', 'tax', 'total'], lists: { lines: { maxItems: 4, fields: ['net', 'tax'] } },
    constraints: ['sum(lines.net) = net', 'sum(lines.tax) = tax', 'total = net + tax', 'tax <= net']
  }, { tally: false });
  // Python's jsonschema spends most of its corpus time on this schema; fewer records still reach every length.
  for (let i = 0; i < 60; i++) {
    const items = Array.from({ length: random(997) % 5 }, () => [BigInt(random(200000)), BigInt(random(i % 2 ? 20000 : 200000))]);
    const net = items.reduce((a, [n]) => a + n, 0n), tax = items.reduce((a, [, x]) => a + x, 0n);
    const record = { lines: items.map(([n, x]) => ({ sku: 'A-1', net: money(n), tax: money(x) })) };
    for (const [n, x] of [[net, tax], [net, tax + 1n], [net + 1n, tax]]) {
      if (n + x < 1000000n) taxed({ ...record, net: money(n), tax: money(x), total: money(n + x) }, n === net && x === tax && tax <= net);
    }
  }
});

test('constraints on each line hold for every line, however long the list', () => {
  const spec = { fields: ['total'], lists: { lines: { maxItems: 5, fields: ['net', 'tax', 'amount'] } }, integerDigits: 3, scale: 2,
    constraints: ['lines.amount = lines.net + lines.tax', 'sum(lines.amount) = total'] };
  const lines = contract('taxed lines', spec, { tally: false });
  for (let i = 0; i < 120; i++) {
    const items = Array.from({ length: random(997) % 6 }, () => {
      const net = BigInt(random(15000)), tax = BigInt(random(3000));
      return { net, tax, amount: net + tax };
    });
    // A quarter of the records move one field of one line by a unit.
    if (items.length && i % 4 === 0) {
      const item = items[random(items.length)], field = ['net', 'tax', 'amount'][random(3)];
      item[field] = item[field] === 0n ? 1n : item[field] + (random(2) ? 1n : -1n);
    }
    const sum = items.reduce((a, { amount }) => a + amount, 0n), each = items.every(({ net, tax, amount }) => amount === net + tax);
    const record = items.map(({ net, tax, amount }, j) => ({ description: `line ${j}`, net: money(net), tax: money(tax), amount: money(amount) }));
    for (const total of i % 3 ? [sum] : [sum, sum + 1n]) lines({ lines: record, total: money(total) }, each && total === sum);
  }
  // The machine for each line is shared by every item, so the list's length barely changes its size.
  const longer = { ...spec, lists: { lines: { maxItems: 20, fields: ['net', 'tax', 'amount'] } }, constraints: [spec.constraints[0]] };
  assert.ok(compile(longer).stats.bytes - compile({ ...longer, lists: spec.lists }).stats.bytes < 8);

  const bounded = contract('bounded lines', { fields: [], lists: { lines: { maxItems: 3, fields: ['net', 'tax'] } }, integerDigits: 3, scale: 2,
    constraints: ['5 * lines.tax <= lines.net', 'lines.net > 0'] }, { tally: false });
  assert.equal(corpus.at(-1).schema.$defs._.allOf, undefined);
  bounded({ lines: [] }, true);
  for (let i = 0; i < 300; i++) {
    const items = Array.from({ length: 1 + random(997) % 3 }, () => {
      const net = BigInt(random(5) ? random(100000) : random(3)), near = net / 5n + BigInt(random(3)) - 1n;
      return [net, near < 0n ? 0n : near];
    });
    bounded({ lines: items.map(([net, tax]) => ({ sku: 'B-2', net: money(net), tax: money(tax) })) },
      items.every(([net, tax]) => 5n * tax <= net && net > 0n));
  }

  const cancelled = contract('a constraint on each line with no terms', { fields: ['x'], lists: { lines: { maxItems: 2, fields: ['a'] } },
    integerDigits: 1, scale: 2, constraints: ['lines.a - lines.a = 0.01', 'x = x'] }, { tally: false });
  cancelled({ lines: [], x: '0.00' }, true);
  cancelled({ lines: [{ a: '0.00' }], x: '0.00' }, false);

  const ledger = contract('constraints on each line of two lists', {
    fields: [], lists: { debits: { maxItems: 3, fields: ['amount'] }, credits: { maxItems: 3, fields: ['amount'] } }, integerDigits: 3, scale: 2,
    constraints: ['debits.amount >= 0.01', 'credits.amount <= 500.00', 'sum(debits.amount) = sum(credits.amount)']
  }, { tally: false });
  const entries = values => values.map(amount => ({ amount }));
  ledger({ debits: entries(['600.00']), credits: entries(['300.00', '300.00']) }, true);
  ledger({ debits: entries(['600.00']), credits: entries(['100.00', '500.01']) }, false);
  ledger({ debits: entries(['600.00', '0.00']), credits: entries(['300.00', '300.00']) }, false);
  ledger({ debits: entries(['0.01', '0.01']), credits: entries(['0.02']) }, true);
  ledger({ debits: [], credits: [] }, true);
  ledger({ debits: [], credits: entries(['0.00']) }, true);
  ledger({ debits: entries(['500.00', '500.00']), credits: entries(['500.00', '500.00']) }, true);
  ledger({ debits: entries(['600.00']), credits: entries(['600.00']) }, false);
});

const signedMoney = (minor, scale = 2) => (minor < 0n ? '-' : '') + money(minor < 0n ? -minor : minor, scale);

test('signed amounts: exhaustive one-digit sums and an oracle for inequalities', () => {
  const sum = contract('signed one-digit sums', { fields: ['a', 'b', 'c'], constraints: ['a + b = c'], integerDigits: 1, scale: 0, signed: true }, { tally: false });
  for (let a = -9; a <= 9; a++) for (let b = -9; b <= 9; b++) for (let c = -9; c <= 9; c++) {
    sum({ a: signedMoney(BigInt(a), 0), b: signedMoney(BigInt(b), 0), c: signedMoney(BigInt(c), 0) }, a + b === c);
  }
  sum({ a: '-0', b: '0', c: '-0' }, true);
  const range = 1000000n, draw = () => BigInt(random(2000000)) - range + 1n;
  const bound = contract('signed bounds', { fields: ['a', 'b', 'c'], constraints: ['3 * a - b <= c + 0.50', 'a > -100.00'], integerDigits: 4, scale: 2, signed: true }, { tally: false });
  for (let i = 0; i < 300; i++) {
    const a = draw(), b = draw(), edge = 3n * a - b - 50n + BigInt(random(3)) - 1n;
    const c = i % 2 && edge > -range && edge < range ? edge : draw();
    bound({ a: signedMoney(a), b: signedMoney(b), c: signedMoney(c) }, 3n * a - b <= c + 50n && a > -10000n);
  }
  for (const value of ['--1.00', '-', '+1.00', '1.00-', ' -1.00', '-01.00', '- 1.00', '-1.00\n', '-.50', '-1.0', '-10000.00', '−1.00']) {
    bound({ a: value, b: '0.00', c: '0.00' }, false);
  }
});

test('optional fields count as zero when absent', () => {
  const check = contract('optional terms', { fields: ['due', 'total', 'paid', 'rounding'], optional: ['paid', 'rounding'], integerDigits: 4, scale: 2, signed: true,
    constraints: ['due = total - paid + rounding'] }, { tally: false });
  for (let i = 0; i < 200; i++) {
    const total = BigInt(random(1000000)), paid = BigInt(random(4) ? 0 : random(1000000)), rounding = BigInt(random(5)) - 2n;
    const record = { total: signedMoney(total) };
    // An absent term and an explicit zero mean the same.
    if (paid || random(2)) record.paid = signedMoney(paid);
    if (rounding || random(2)) record.rounding = signedMoney(rounding);
    const right = total - paid + rounding, due = i % 3 ? right : right + BigInt(random(3)) - 1n;
    if (due > -1000000n && due < 1000000n) check({ ...record, due: signedMoney(due) }, due === right);
  }
  check({ total: '1.00', due: '1.00' }, true);
  check({ total: '1.00' }, false);
  check({ total: '1.00', due: '1.00', paid: null }, false);
  check({ total: '1.00', due: '1.00', paid: '0.0' }, false);
  check({ total: '1.00', due: '1.00', extra: '0.00' }, false);
  const unsigned = contract('optional without signs', { fields: ['a', 'b'], optional: ['b'], integerDigits: 2, scale: 0, constraints: ['a >= b + 1'] }, { tally: false });
  for (let a = 0; a < 100; a += 7) for (const b of [undefined, a - 1, a]) if (b === undefined || b >= 0) {
    unsigned(b === undefined ? { a: String(a) } : { a: String(a), b: String(b) }, a >= (b ?? 0) + 1);
  }
});

test('and, or, has and no combine relations with presence', () => {
  const check = contract('and, or, has and no', { fields: ['t', 'u', 'v'], optional: ['t', 'u'], lists: { xs: 2 }, integerDigits: 1, scale: 0,
    constraints: ['has t and t = sum(xs) or no t and no xs', 'no u or u + v = 9', 'v = t + 1 or v = 0 and has u'] }, { tally: false });
  // An independent oracle: an absent field is undefined, and arithmetic reads it as zero.
  const holds = ({ t, u, v, xs }) => {
    const sum = xs.reduce((a, b) => a + b, 0);
    return (t !== undefined && t === sum || t === undefined && !xs.length) && (u === undefined || u + v === 9) && (v === (t ?? 0) + 1 || v === 0 && u !== undefined);
  };
  const verdicts = [];
  for (let i = 0; i < 600; i++) {
    // A record that holds, then about half the time one value changed, added or removed.
    const xs = Array.from({ length: random(3) }, () => random(5)), sum = xs.reduce((a, b) => a + b, 0);
    let t = xs.length || random(2) ? sum : undefined, v = random(2) ? (t ?? 0) + 1 : 0, u = v === 0 || random(2) ? 9 - v : undefined;
    const change = random(8);
    if (change === 0) t = t === undefined ? random(10) : undefined;
    if (change === 1) u = u === undefined ? random(10) : undefined;
    if (change === 2) v = random(10);
    if (change === 3 && t !== undefined) t = (t + 1) % 10;
    const record = { v: String(v), xs: xs.map(String), ...(t !== undefined && { t: String(t) }), ...(u !== undefined && { u: String(u) }) };
    verdicts.push(holds({ t, u, v, xs }));
    check(record, verdicts.at(-1));
  }
  assert.ok(verdicts.filter(Boolean).length > 100 && verdicts.filter(v => !v).length > 100);
  check({ v: '1', xs: [] }, true);
  check({ v: '1', xs: [], t: '0' }, true);
  check({ v: '1', xs: ['0'] }, false);
  check({ v: '0', xs: [], u: '9' }, true);
  check({ v: '0', xs: [], u: '8' }, false);
});

test('and, or, has and no: syntax and refusals', () => {
  const spec = normalizeSpec({ fields: ['t', 'v', 'order', 'norm'], optional: ['t'], lists: { xs: 2, lines: { maxItems: 2, fields: ['a', 'b'] } }, constraints: ['v = 0'] });
  const shape = source => parseRule(source, spec).clauses.map(atoms => atoms.map(atom => atom.terms ? atom.source : atom));
  assert.deepEqual(shape('v = 1 or v = 2 and has t'), [['v = 1'], ['v = 2', { has: 't' }]]);
  assert.deepEqual(shape('order = norm or no xs and has lines'), [['order = norm'], [{ no: 'xs' }, { has: 'lines' }]]);
  assert.deepEqual(shape('  order = norm '), [['  order = norm ']]);
  assert.equal(parseRule('lines.a = lines.b', spec).each, 'lines');
  for (const [source, message] of [['has v', /v is always present/], ['no w', /Unknown field: w/], ['has t + 1', /Write has or no before one optional field or list/],
    ['v = 1 or', /each side of and and or/], ['and v = 1', /each side of and and or/], ['lines.a = lines.b or v = 1', /each line of lines joins only relations and tests on that line; found v = 1/],
    [Array.from({ length: 9 }, (_, i) => `v = ${i}`).join(' or '), /at most 8 relations and tests/], ['v = 1 or v == 2', /found "="/]]) {
    assert.throws(() => parseRule(source, spec), message, source);
  }
  for (const names of [{ fields: ['no'] }, { fields: ['a'], lists: { and: 2 } }, { fields: ['a'], lists: { lines: { maxItems: 2, fields: ['has'] } } }]) {
    assert.throws(() => normalizeSpec({ ...names, constraints: ['a = 0'] }), /words of the constraint language/, JSON.stringify(names));
  }
  assert.throws(() => compileTally({ fields: ['a', 'b'], constraints: ['a = b or a = 0'] }), /one relation per constraint/);
  // Only a constraint that uses them changes shape.
  const plain = compile({ fields: ['a', 'b'], constraints: ['a = b'] }).schema.$defs._.allOf[0];
  assert.deepEqual(Object.keys(plain), ['$comment', 'allOf']);
  assert.equal(plain.allOf.length, 1);
});

test('signed lists, sums and constraints on each line', () => {
  const ledger = contract('signed lines', { fields: ['total'], lists: { lines: { maxItems: 4, fields: ['net', 'tax', 'amount'] } }, integerDigits: 3, scale: 2, signed: true,
    constraints: ['lines.amount = lines.net + lines.tax', 'sum(lines.amount) = total'] }, { tally: false });
  for (let i = 0; i < 60; i++) {
    const items = Array.from({ length: random(997) % 5 }, () => {
      const net = BigInt(random(60000)) - 30000n, tax = BigInt(random(6000)) - 3000n;
      return { net, tax, amount: net + tax };
    });
    if (items.length && i % 3 === 0) items[random(items.length)].tax += 1n;
    const sum = items.reduce((a, { amount }) => a + amount, 0n), each = items.every(({ net, tax, amount }) => amount === net + tax);
    const record = items.map(({ net, tax, amount }) => ({ net: signedMoney(net), tax: signedMoney(tax), amount: signedMoney(amount) }));
    for (const total of i % 2 ? [sum] : [sum, sum - 1n]) ledger({ lines: record, total: signedMoney(total) }, each && total === sum);
  }
});

test('signed and optional declarations', () => {
  const base = { fields: ['a', 'b'], constraints: ['a = b'] };
  for (const [extra, message] of [[{ signed: 'yes' }, /signed must be true or false/], [{ optional: ['c'] }, /optional must list declared fields/],
    [{ optional: ['a', 'a'] }, /each once/], [{ optional: 'a' }, /optional must list/], [{ lists: { lines: 2 }, optional: ['lines'] }, /optional must list declared fields/]]) {
    assert.throws(() => normalizeSpec({ ...base, ...extra }), message, JSON.stringify(extra));
  }
  assert.deepEqual(normalizeSpec(base), normalizeSpec({ ...base, signed: false, optional: [] }));
  const many = Array.from({ length: 17 }, (_, i) => `f${i}`);
  assert.equal(normalizeSpec({ fields: many.slice(0, 16), constraints: ['f0 = f15'] }).fields.length, 16);
  assert.throws(() => normalizeSpec({ fields: many, constraints: ['f0 = f16'] }), /at most 16 fields/);
  assert.throws(() => compile(presets.invoice.spec, { maxDefinitions: 100 }), /exceeded the 100 definition limit/);
  assert.throws(() => compileTally({ ...base, signed: true }), /tally encoding does not support signed amounts/);
  assert.throws(() => compileTally({ ...base, optional: ['b'] }), /tally encoding does not support optional fields/);
  const { schema } = compile({ ...base, optional: ['b'], signed: true });
  assert.deepEqual(schema.$defs._.required, ['a']);
  assert.match(schema.$defs._.properties.a.pattern, /^\^-\?/);
});

const absolute = x => x < 0n ? -x : x;
// The generator's low bits repeat with short periods, so these tests read its high bits.
const draw = limit => Math.floor(random(2 ** 30) / 2 ** 30 * limit);

test('abs() reads an amount without its sign', () => {
  const check = contract('abs', { fields: ['a', 'b', 'c'], integerDigits: 3, scale: 2, signed: true,
    constraints: ['abs(a) + 2 * abs(b) <= c + 1.00', 'abs(a) - a <= abs(b) + b'] }, { tally: false });
  const holds = (a, b, c) => absolute(a) + 2n * absolute(b) <= c + 100n && absolute(a) - a <= absolute(b) + b;
  const verdicts = [];
  for (let i = 0; i < 400; i++) {
    const a = BigInt(draw(60000)) - 30000n, b = BigInt(draw(60000)) - 30000n;
    // Half the records put c one unit either side of the bound.
    const c = i % 2 ? absolute(a) + 2n * absolute(b) - 100n + BigInt(draw(3)) - 1n : BigInt(draw(200000)) - 100000n;
    if (c <= -100000n || c >= 100000n) continue;
    verdicts.push(holds(a, b, c));
    check({ a: signedMoney(a), b: signedMoney(b), c: signedMoney(c) }, verdicts.at(-1));
  }
  assert.ok(verdicts.filter(Boolean).length > 80 && verdicts.filter(v => !v).length > 80);
  check({ a: '-0.00', b: '0.00', c: '-1.00' }, true);
  check({ a: '-0.01', b: '0.00', c: '-1.00' }, false);
  // Without signs, abs(x) is x.
  const plain = contract('abs without signs', { fields: ['a', 'b'], integerDigits: 1, scale: 0, constraints: ['abs(a) = b'] }, { tally: false });
  for (let a = 0; a < 10; a++) for (let b = 0; b < 10; b++) plain({ a: String(a), b: String(b) }, a === b);
});

test('coefficients ending in zeros agree with an oracle, and cost no more than one', () => {
  const check = contract('decimal coefficients', { fields: ['a', 'b', 'c', 'd'], integerDigits: 4, scale: 2, signed: true,
    constraints: ['10 * a + 100 * b = 1000 * c + d', '20 * a <= 3 * b + 0.50'] }, { tally: false });
  const verdicts = [];
  for (let i = 0; i < 300; i++) {
    const a = BigInt(draw(2000)) - 1000n, b = BigInt(draw(2000)) - 1000n;
    const c = (10n * a + 100n * b) / 1000n + BigInt(draw(3)) - 1n, d = 10n * a + 100n * b - 1000n * c + (i % 3 ? 0n : BigInt(draw(3)) - 1n);
    verdicts.push(10n * a + 100n * b === 1000n * c + d && 20n * a <= 3n * b + 50n);
    check({ a: signedMoney(a), b: signedMoney(b), c: signedMoney(c), d: signedMoney(d) }, verdicts.at(-1));
  }
  assert.ok(verdicts.filter(Boolean).length > 60 && verdicts.filter(v => !v).length > 60);
  // A coefficient c 10^k reads its field k places later, so the carry is that of c.
  const size = constraint => compile({ fields: ['t', 'b'], constraints: [constraint], integerDigits: 6, scale: 2 }).stats.bytes;
  assert.ok(size('t = 1000 * b') < 1.2 * size('t = b') && size('t = 100 * b') < 1.2 * size('t = b'));
});

test('optional fields of a line count as zero; and, or and has join relations on each line', () => {
  const check = contract('optional line fields', { fields: ['total'], lists: { lines: { maxItems: 3, fields: ['net', 'tax', 'amount'], optional: ['tax'] } }, integerDigits: 2, scale: 0,
    constraints: ['lines.amount = lines.net + lines.tax', 'sum(lines.tax) = total', 'has lines.tax and lines.tax >= 1 or no lines.tax and lines.net <= 50'] }, { tally: false });
  const holds = (lines, total) => lines.every(({ net, tax, amount }) => amount === net + (tax ?? 0) && (tax !== undefined ? tax >= 1 : net <= 50)) &&
    lines.reduce((sum, { tax }) => sum + (tax ?? 0), 0) === total;
  const verdicts = [];
  for (let i = 0; i < 500; i++) {
    // Lines that hold, then about half the time one value changed, added or removed.
    const lines = Array.from({ length: draw(4) }, () => {
      const tax = draw(3) ? 1 + draw(19) : undefined, net = tax === undefined ? draw(51) : draw(61);
      return { net, tax, amount: net + (tax ?? 0) };
    });
    let total = lines.reduce((sum, { tax }) => sum + (tax ?? 0), 0);
    const change = draw(10), line = lines[draw(lines.length || 1)];
    if (change === 0) total = Math.max(0, total + draw(3) - 1);
    if (line && change === 1) line.tax = line.tax === undefined ? draw(3) : undefined;
    if (line && change === 2) line.net = draw(61);
    if (line && change === 3) line.amount = Math.max(0, line.amount + draw(3) - 1);
    if (line && change === 4 && line.tax !== undefined) line.tax = 0;
    verdicts.push(holds(lines, total));
    check({ total: String(total), lines: lines.map(({ net, tax, amount }) => ({ net: String(net), amount: String(amount), ...(tax !== undefined && { tax: String(tax) }) })) }, verdicts.at(-1));
  }
  assert.ok(verdicts.filter(Boolean).length > 100 && verdicts.filter(v => !v).length > 100);
  check({ total: '0', lines: [{ net: '10', amount: '10' }] }, true);
  check({ total: '0', lines: [{ net: '10', amount: '10', tax: '0' }] }, false);
  check({ total: '0', lines: [{ net: '51', amount: '51' }] }, false);
  check({ total: '0', lines: [{ net: '10', amount: '10', tax: null }] }, false);
  check({ total: '0', lines: [{ amount: '0' }] }, false);
});

// The Schematron's BR-CO-17 test, with exact integers: an amount in cents, a rate in
// hundredths of a percent. XPath's round takes halves toward positive infinity.
const roundHalfUp = (n, d) => { const floor = n / d - (n % d < 0n ? 1n : 0n); return 2n * (n - floor * d) >= d ? floor + 1n : floor; };
function vatHolds({ tax, base, rate }, strict) {
  if (rate === undefined || roundHalfUp(rate, 100n) === 0n) return roundHalfUp(tax, 100n) === 0n;
  const rounded = roundHalfUp(absolute(base) * rate, 10000n), t = absolute(tax);
  return strict ? t - 100n < rounded && t + 100n > rounded : t - 100n <= rounded && t + 100n >= rounded;
}
const vatRule = (list, bound) => `${list}.rate < 0.5 and ${list}.tax >= -0.5 and ${list}.tax < 0.5 or ${list}.rate >= 0.5 and ` +
  `${list}.rate * abs(${list}.base) - 100 * abs(${list}.tax) >= -${bound} and ${list}.rate * abs(${list}.base) - 100 * abs(${list}.tax) < ${bound}`;

test('a field with listed values multiplies another field: tax = base times rate, rounded, on every line', () => {
  const rates = [600n, 2500n, 2700n];
  for (const [name, bound, strict] of [['listed rates, strict tolerance', '99.5', true], ['listed rates, inclusive tolerance', '100.5', false]]) {
    // Zero is not listed, so a breakdown with a rate has one of three; one without counts as zero.
    const check = contract(name, { fields: ['vat'], lists: { vat_lines: { maxItems: 2, fields: ['tax', 'base', 'rate'], optional: ['rate'], values: { rate: ['6', '25', '27'] } } },
      integerDigits: 4, scale: 2, signed: true, constraints: [vatRule('vat_lines', bound), 'sum(vat_lines.tax) = vat'] }, { tally: false });
    const verdicts = [];
    for (let i = 0; i < 250; i++) {
      const lines = Array.from({ length: 1 + draw(2) }, () => {
        const rate = draw(4) ? rates[draw(3)] : undefined, base = BigInt(draw(1000000)) - 500000n;
        const exact = rate === undefined ? 0n : roundHalfUp(absolute(base) * rate, 10000n) * (draw(2) ? 1n : -1n);
        // Within the tolerance, or within ten cents of either of its ends.
        const deviation = rate === undefined ? BigInt(draw(121)) - 60n : draw(2) ? BigInt(draw(199)) - 99n : BigInt(draw(21)) - 10n + (draw(2) ? 100n : -100n);
        return { rate, base, tax: exact + deviation };
      }).filter(({ tax }) => absolute(tax) < 1000000n);
      const sum = lines.reduce((a, { tax }) => a + tax, 0n), vat = draw(4) ? sum : sum + BigInt(draw(2)) * 2n - 1n;
      if (absolute(vat) >= 1000000n) continue;
      verdicts.push(vat === sum && lines.every(line => vatHolds(line, strict)));
      check({ vat: signedMoney(vat), vat_lines: lines.map(({ rate, base, tax }) => ({ tax: signedMoney(tax), base: signedMoney(base), ...(rate !== undefined && { rate: signedMoney(rate) }) })) }, verdicts.at(-1));
    }
    assert.ok(verdicts.filter(Boolean).length > 50 && verdicts.filter(v => !v).length > 50, name);
    // 25% of 4.02 is 1.005, which rounds up to 1.01. A tax 1.00 off it holds only with the
    // inclusive tolerance; rounding the half down would turn both of these around.
    const line = tax => ({ vat: tax, vat_lines: [{ tax, base: '4.02', rate: '25.00' }] });
    check(line('2.01'), !strict); check(line('2.02'), false); check(line('2.00'), true); check(line('0.02'), true); check(line('0.01'), !strict); check(line('-2.01'), !strict);
    check({ vat: '0.49', vat_lines: [{ tax: '0.49', base: '100.00' }] }, true);
    check({ vat: '0.50', vat_lines: [{ tax: '0.50', base: '100.00' }] }, false);
    check({ vat: '-0.50', vat_lines: [{ tax: '-0.50', base: '100.00' }] }, true);
    check({ vat: '0.00', vat_lines: [{ tax: '0.00', base: '0.00', rate: '0.00' }] }, false);
    check({ vat: '0.00', vat_lines: [{ tax: '0.00', base: '0.00', rate: '7.00' }] }, false);
  }
});

test('listed values on the record: fractions, negative values and an absent multiplier', () => {
  const check = contract('listed multipliers', { fields: ['k', 'x', 'y'], optional: ['k'], values: { k: ['-1', '0', '2.5', '19'] }, integerDigits: 3, scale: 2, signed: true,
    constraints: ['k * x - y <= 0.05', 'y - k * abs(x) < 1'] }, { tally: false });
  // In ten-thousandths: k and x in hundredths each, y in hundredths times 100.
  const holds = (k, x, y) => k * x - 100n * y <= 500n && 100n * y - k * absolute(x) < 10000n;
  const verdicts = [];
  for (let i = 0; i < 300; i++) {
    const k = [undefined, -100n, 0n, 250n, 1900n][draw(5)], x = BigInt(draw(10000)) - 5000n;
    const y = roundHalfUp((k ?? 0n) * x, 100n) + BigInt(draw(201)) - 100n;
    if (absolute(y) >= 100000n) continue;
    verdicts.push(holds(k ?? 0n, x, y));
    check({ x: signedMoney(x), y: signedMoney(y), ...(k !== undefined && { k: signedMoney(k) }) }, verdicts.at(-1));
  }
  assert.ok(verdicts.filter(Boolean).length > 60 && verdicts.filter(v => !v).length > 60);
  check({ k: '-0.00', x: '1.00', y: '0.00' }, true);
  check({ k: '2.00', x: '1.00', y: '0.00' }, false);
  check({ k: '2.5', x: '1.00', y: '2.50' }, false);
});

test('abs, listed values, products and joined lines: syntax and refusals', () => {
  const spec = normalizeSpec({ fields: ['k', 'x', 'y'], optional: ['k'], values: { k: ['0', 2.5, '19.00'] }, signed: true,
    lists: { lines: { maxItems: 2, fields: ['rate', 'base', 'tax'], optional: ['rate'], values: { rate: ['7'] } }, xs: 2 }, constraints: ['x = 0'] });
  assert.deepEqual(spec.values, { k: ['0.00', '2.50', '19.00'] });
  assert.deepEqual(spec.lists.lines, { maxItems: 2, fields: ['rate', 'base', 'tax'], optional: ['rate'], values: { rate: ['7.00'] } });
  const { source, ...product } = parseConstraint('k * abs(x) + x < y', spec);
  assert.deepEqual(product, { relation: '<=', terms: [['x', 100], ['y', -100]], constant: 1n, by: 'k', products: [['x', 1, true]] });
  assert.deepEqual(instantiate(product, 250n).terms, [['x', 100], ['y', -100], ['x', 250, true]]);
  assert.deepEqual(instantiate(parseConstraint('k * x = x', spec), 100n).terms, []);
  assert.deepEqual(parseConstraint('2 * lines.rate >= lines.base', spec).products, undefined, 'a whole number times a listed field is linear');
  assert.deepEqual(parseConstraint('lines.base * lines.rate >= abs(lines.tax)', spec), { source: 'lines.base * lines.rate >= abs(lines.tax)', relation: '<=', terms: [['tax', 100, true]], constant: 0n, by: 'rate', products: [['base', -1]], each: 'lines' });
  for (const [constraint, message] of [['k * k = 0', /Two fields with listed values cannot be multiplied/], ['x * y = 0', /Fields cannot be multiplied together: x \* y/],
    ['k * sum(xs) = 0', /multiplies one field, not a sum/], ['lines.rate * lines.base = x', /reads only that line's fields and constants; found x/], ['2 * k * x = 0', /at most one coefficient/],
    ['abs(sum(xs)) = 0', /abs takes one field/], ['abs(xs) = 0', /xs is a list/], ['abs(w) = 0', /Unknown field: w/], ['abs(x = 0', /abs takes one field/]]) {
    assert.throws(() => parseConstraint(constraint, spec), message, constraint);
  }
  const twoListed = normalizeSpec({ fields: ['a', 'b', 'x'], values: { a: ['1'], b: ['2'] }, constraints: ['x = 0'] });
  assert.throws(() => parseConstraint('a * x + b * x = 0', twoListed), /one field with listed values; found a and b/);
  for (const [extra, message] of [[{ values: { w: ['1'] } }, /values names an unknown field: w/], [{ values: { x: [] } }, /between 1 and 32 values/],
    [{ values: { x: ['1e2'] } }, /must be decimals/], [{ values: { x: ['0.001'] } }, /exceeds the declared precision/], [{ values: { x: ['10000'] } }, /exceeds/],
    [{ values: { x: ['-1'] } }, /is negative; declare "signed": true/], [{ values: { x: ['1', '1.00'] } }, /must differ/], [{ values: ['x'] }, /must map fields/],
    [{ values: { x: Array.from({ length: 33 }, (_, i) => String(i)) } }, /between 1 and 32/], [{ lists: { lines: { maxItems: 2, fields: ['a'], optional: ['b'] } } }, /optional of lines must list declared fields/],
    [{ lists: { lines: { maxItems: 2, fields: ['a'], values: { a: [true] } } } }, /must be decimals/]]) {
    assert.throws(() => normalizeSpec({ fields: ['x'], constraints: ['x = 0'], ...extra }), message, JSON.stringify(extra));
  }
  const shape = source => parseRule(source, spec).clauses.map(atoms => atoms.map(atom => atom.terms ? atom.source : atom));
  assert.deepEqual(shape('has lines.rate and lines.tax = 0 or no lines . rate'), [[{ has: 'rate' }, 'lines.tax = 0'], [{ no: 'rate' }]]);
  assert.equal(parseRule('no lines.rate or lines.tax >= 0', spec).each, 'lines');
  for (const [source, message] of [['has lines.base or x = 0', /lines.base is always present/], ['has xs.a', /xs holds amounts; has and no test the whole list: write has xs/],
    ['has other.a', /Unknown list: other/], ['has lines.gross', /Unknown field of lines: gross/], ['no lines.rate or has k', /each line of lines joins only relations and tests on that line; found has k/],
    ['lines.tax = 0 or y = 0', /found y = 0/]]) {
    assert.throws(() => parseRule(source, spec), message, source);
  }
  assert.throws(() => compileTally({ fields: ['a', 'b'], constraints: ['abs(a) = b'] }), /tally encoding does not support abs/);
  assert.throws(() => compileTally({ fields: ['a', 'b'], values: { a: ['1'] }, constraints: ['a = b'] }), /tally encoding does not support listed values/);
  // The form admits only listed values, and -0 for a listed zero.
  const { schema } = compile({ fields: ['k', 'x'], values: { k: ['0', '7'] }, signed: true, constraints: ['k * x = 0'] });
  assert.deepEqual(schema.$defs._.properties.k, { type: 'string', enum: ['0.00', '-0.00', '7.00'] });
});

test('counting a list and reading its positions give the same verdicts', () => {
  // The corpus uses the default, counting; reading positions stays an option.
  const groups = corpus.filter(group => group.spec.lists && Object.keys(group.spec.lists).length);
  for (const group of groups) {
    const { schema } = compile(group.spec, { listSums: 'positions' });
    assert.ok(JSON.stringify(schema).includes('prefixItems') || !group.spec.constraints.some(c => c.includes('sum(')), group.name);
    const validate = new Ajv2020({ strict: true, strictTuples: false, inlineRefs: false }).compile(schema);
    for (const { data, expected } of group.cases) assert.equal(validate(data), expected, `positions ${group.name}: ${JSON.stringify(data)}`);
  }
  assert.throws(() => compile(presets.lines.spec, { listSums: 'rows' }), /Unknown listSums: rows/);
  // An absent list fails every count range; otherwise an anyOf of ranges would try every branch.
  const { schema } = compile({ fields: ['total'], lists: { lines: 12 }, constraints: ['sum(lines) = total'], integerDigits: 3, scale: 2 });
  assert.match(JSON.stringify(schema), /"anyOf"/);
  const validate = new Ajv2020({ strict: true }).compile(schema);
  const start = performance.now();
  assert.equal(validate({ total: '0.00' }), false);
  assert.ok(performance.now() - start < 1000);
});

test('list syntax and declarations', () => {
  const spec = normalizeSpec({ fields: ['total'], lists: { lines: 3 }, constraints: ['total = 0'] });
  const terms = source => parseConstraint(source, spec).terms;
  assert.deepEqual(terms('sum(lines) = total'), [['total', -1], ['lines[0]', 1], ['lines[1]', 1], ['lines[2]', 1]]);
  assert.deepEqual(terms('2 * sum( lines ) = total'), terms('sum(lines) * 2 = total'));
  assert.deepEqual(terms('sum(lines) - sum(lines) = total'), [['total', -1]]);
  for (const [equation, message] of [['lines = total', /lines is a list; write sum\(lines\)/], ['sum(other) = total', /Unknown list: other/],
    ['sum(total) = 0', /Unknown list: total/], ['sum(lines) * sum(lines) = 0', /cannot be multiplied/], ['sum(lines = total', /Unknown field: sum/]]) {
    assert.throws(() => parseConstraint(equation, spec), message, equation);
  }
  const base = { fields: ['total'], constraints: ['total = 0'] };
  for (const [lists, message] of [[{ lines: 0 }, /lines must be an integer from 1 to 20/], [{ lines: 21 }, /from 1 to 20/], [{ lines: 2.5 }, /integer/],
    [{ total: 2 }, /unique/], [{ __proto__: null, ['__proto__']: 2 }, /reserved/], [{ a: 1, b: 1, c: 1, d: 1, e: 1 }, /at most 4 lists/], [[3], /map each list name/]]) {
    assert.throws(() => normalizeSpec({ ...base, lists }), message, JSON.stringify(lists));
  }
  assert.throws(() => normalizeSpec({ fields: [], constraints: ['0 = 0'] }), /at least one field or list/);
  const objects = normalizeSpec({ fields: ['total'], lists: { lines: { maxItems: 2, fields: ['net', 'tax'] } }, constraints: ['total = 0'] });
  assert.deepEqual(parseConstraint('sum( lines . tax ) = total', objects).terms, [['total', -1], ['lines[0].tax', 1], ['lines[1].tax', 1]]);
  for (const [equation, message] of [['sum(lines) = total', /lines holds objects; write sum\(lines\.net\)/], ['lines = total', /write sum\(lines\.net\)/],
    ['sum(lines.gross) = total', /Unknown field of lines: gross/]]) {
    assert.throws(() => parseConstraint(equation, objects), message, equation);
  }
  assert.throws(() => parseConstraint('sum(lines.amount) = total', spec), /lines holds amounts; write sum\(lines\)/);
  const each = normalizeSpec({ fields: ['total'], lists: { lines: { maxItems: 2, fields: ['net', 'tax', 'amount'] }, refunds: { maxItems: 2, fields: ['amount'] } }, constraints: ['total = 0'] });
  const { source, ...line } = parseConstraint('lines . amount = lines.net + 2*lines.tax - 0.01', each);
  assert.deepEqual(line, { relation: '=', terms: [['net', -1], ['tax', -2], ['amount', 1]], constant: 1n, each: 'lines' });
  assert.equal(parseConstraint('lines.net >= 0.05', each).each, 'lines');
  assert.equal(parseConstraint('sum(lines.net) = total', each).each, undefined);
  for (const [equation, message] of [
    ['lines.net = total', /each line of lines reads only that line's fields and constants; found total\. To add up the list, write sum\(lines\.net\)/],
    ['lines.amount <= sum(lines.amount)', /found sum\(lines\.amount\)/], ['lines.amount = refunds.amount', /reads one list; found lines and refunds/],
    ['lines.gross = 0', /Unknown field of lines: gross/], ['total.amount = 0', /Unknown list: total/],
    ['lines.net.tax = 0', /Use one relation/]]) {
    assert.throws(() => parseConstraint(equation, each), message, equation);
  }
  assert.throws(() => parseConstraint('lines.amount = 0', spec), /lines holds amounts; write sum\(lines\)/);
  for (const [lists, message] of [[{ lines: { maxItems: 2 } }, /between 1 and 4 amount fields/], [{ lines: { maxItems: 2, fields: [] } }, /between 1 and 4/],
    [{ lines: { maxItems: 2, fields: ['a', 'a'] } }, /unique simple identifiers/], [{ lines: { maxItems: 2, fields: ['constructor'] } }, /unique simple identifiers/],
    [{ lines: { maxItems: 30, fields: ['a'] } }, /from 1 to 20/], [{ lines: { fields: ['a'] } }, /integer/], [{ lines: { maxItems: 2, fields: ['a'], extra: 1 } }, /Unknown option for lines: extra/],
    [{ lines: 'ten' }, /maximum length, or/]]) {
    assert.throws(() => normalizeSpec({ ...base, lists }), message, JSON.stringify(lists));
  }
});

test('tautologies still enforce field formats', () => {
  const check = contract('tautology', { fields: ['a'], constraints: ['a = a + 0'], integerDigits: 1, scale: 0 });
  check({ a: '0' }, true); check({ a: '9' }, true); check({ a: '10' }, false);
  const impossible = contract('contradiction', { fields: ['a'], constraints: ['1 = 2'], integerDigits: 1, scale: 0 });
  impossible({ a: '0' }, false);
});

test('malformed data cannot slip past arithmetic predicates', () => {
  // A tautology prevents arithmetic rejection from masking a faulty format check.
  const check = contract('strict domain', { ...presets.invoice.spec, constraints: ['subtotal = subtotal'] });
  for (const value of [127.5, null, true, {}, [], '-1.00', '01.00', '1', '1.0', '1.000', '1e2', ' 1.00', '1.00 ', '1.00\n', '1.00\r\n', '1.00\r', '1.00\u0085', '1.00\u2028', '1.00\u2029', '١.٠٠', '10000.00']) {
    check({ ...presets.invoice.valid, subtotal: value }, false);
  }
  const missing = { ...presets.invoice.valid }; delete missing.shipping;
  for (const data of [missing, { ...presets.invoice.valid, extra: '0.00' }, null, [], 'invoice']) check(data, false);
});

test('precision boundaries and zero fractional digits', () => {
  for (const [integerDigits, scale] of [[1, 4], [10, 2], [2, 0]]) {
    const spec = { fields: ['a', 'b'], constraints: ['a = b'], integerDigits, scale };
    const check = contract(`precision ${integerDigits}.${scale}`, spec);
    const maximum = 10n ** BigInt(integerDigits + scale) - 1n;
    check({ a: money(maximum, scale), b: money(maximum, scale) }, true);
    check({ a: money(0, scale), b: money(0, scale) }, true);
    check({ a: money(maximum, scale), b: money(maximum - 1n, scale) }, false);
  }
});

test('reject unsupported or ambiguous source syntax', () => {
  const base = { fields: ['a', 'b'], constraints: ['a = b'] };
  for (const equation of ['a == b', 'a = (b)', 'a = unknown', 'a =', '= b', 'a = 1.001', 'a = 10000', 'a = b; process.exit()', 'a + + b = 0']) {
    assert.throws(() => compile({ ...base, constraints: [equation] }), equation);
  }
  for (const [equation, message] of [
    ['a = b * b', /Fields cannot be multiplied together/], ['a * b = 0', /Fields cannot be multiplied together/],
    ['a = 1.5 * b', /whole number from 1 to 1000; found 1\.5/], ['a = 0 * b', /found 0\./], ['a = 02 * b', /found 02\./],
    ['a = 1001 * b', /found 1001\./], ['a = 2 * 3', /Multiply a field by a whole number/], ['a = 2b', /Write 2 \* b/],
    ['a = 2 * b * 3', /at most one coefficient/], ['a = b *', /Missing term/], ['a = * b', /found "\*"/], ['a = -2 * -b', /Multiply a field by a whole number/],
    ['a =< b', /found "<"/], ['a => b', /found ">"/], ['a <> b', /found ">"/], ['a < = b', /found "="/],
    ['a != b', /Use one relation/], ['a b', /Use one relation/], ['a <= b <= 1', /Unexpected token: <=/], ['a ≤ b', /Use one relation/]
  ]) assert.throws(() => compile({ ...base, constraints: [equation] }), message, equation);
  for (const bad of [{ fields: [] }, { fields: ['a', 'a'] }, { fields: ['__proto__'] }, { integerDigits: 0 }, { scale: 5 }, { integerDigits: 10, scale: 4 }, { constraints: [] }, { title: 42 }, { integerDigit: 3 }]) {
    assert.throws(() => compile({ ...base, ...bad }));
  }
});

test('output is deterministic, standard, and bounded', () => {
  const first = compile(presets.invoice.spec), second = compile(presets.invoice.spec);
  assert.deepEqual(first, second);
  assert.ok(first.stats.bytes < 42000, 'invoice should stay below 42 kB without compression');
  const text = JSON.stringify(first.schema);
  for (const extension of ['"$data"', '"$dynamicRef"', '"format"']) assert.ok(!text.includes(extension));
  assert.equal(first.stats.maxDigitTests, 96);
  // The root holds only a reference to its body, so Python's referencing crawls once per validation.
  assert.deepEqual(Object.keys(first.schema), ['$schema', '$id', 'title', '$ref', '$defs']);
  assert.equal(first.schema.$ref, '_');
  assert.equal(Object.keys(first.schema.$defs).at(-1), '_');
  // Default Ajv options must work too; inlineRefs:false is only a preparation-time preference.
  const validate = new Ajv2020().compile(first.schema);
  assert.equal(validate(presets.invoice.valid), true);
  assert.equal(validate(presets.invoice.invalid), false);
});

test('every reference resolves inside the self-contained standard schema document', () => {
  for (const preset of Object.values(presets)) {
    const { schema } = compile(preset.spec);
    const resources = schemaResources(schema);
    const uris = new Set(resources.map(r => r.uri));
    assert.equal(uris.size, resources.length, 'embedded resource identities are unique');
    const keywords = new Set(['$schema', '$id', 'title', 'type', 'required', 'additionalProperties', 'properties', 'pattern', 'allOf', 'not', 'if', 'then', 'else', '$ref', '$comment', '$defs',
      'minItems', 'maxItems', 'items', 'prefixItems', 'anyOf', 'contains', 'minContains', 'maxContains']);
    function walk(node, base = schema.$id) {
      if (typeof node === 'boolean') return;
      if (node.$id) base = new URL(node.$id, base).href;
      for (const [key, value] of Object.entries(node)) {
        assert.ok(keywords.has(key), `unexpected schema keyword ${key}`);
        if (key === '$ref') {
          const uri = new URL(value, base).href;
          assert.ok(uri.startsWith(schema.$id));
          assert.ok(uris.has(uri), `unbundled reference ${uri}`);
        } else if (key === 'properties' || key === '$defs') Object.values(value).forEach(child => walk(child, base));
        else if (['allOf', 'anyOf', 'prefixItems'].includes(key)) value.forEach(child => walk(child, base));
        else if (['not', 'if', 'then', 'else', 'items', 'contains'].includes(key)) walk(value, base);
      }
    }
    walk(schema);
  }
});

test('flat schemas avoid regex lookaround and stay within parser depth and size limits', () => {
  // RE2 has no lookaround; System.Text.Json reads 64 levels by default, and networknt slows sharply with depth.
  const depth = value => value && typeof value === 'object' ? 1 + Math.max(0, ...Object.values(value).map(depth)) : 0;
  // Subschemas reachable without crossing a $ref, which Ajv compiles into one function.
  const region = node => !node || typeof node !== 'object' ? 1 : 1 + Object.entries(node).reduce((n, [key, value]) =>
    n + (['if', 'then', 'else', 'not', 'items'].includes(key) ? region(value)
      : ['allOf', 'anyOf', 'properties'].includes(key) ? Object.values(value).reduce((m, child) => m + region(child), 0) : 0), 0);
  const largestRegion = schema => Math.max(region(schema), ...Object.values(schema.$defs ?? {}).map(region));
  const patterns = new Set();
  for (const { name, schema } of corpus) {
    assert.ok(depth(schema) <= MAX_DEPTH, `${name} nests ${depth(schema)} levels`);
    assert.ok(largestRegion(schema) <= MAX_SUBSCHEMAS, `${name} has ${largestRegion(schema)} subschemas in one region`);
    JSON.stringify(schema, (key, value) => (key === 'pattern' && patterns.add(value), value));
  }
  for (const pattern of patterns) assert.doesNotMatch(pattern, /\(\?[=!<]/);
  const check = (group, schema) => {
    const validate = new Ajv2020({ strict: true, strictTuples: false }).compile(schema);
    for (const { data, expected } of group.cases) assert.equal(validate(data), expected, `${group.name}: ${JSON.stringify(data)}`);
  };
  // A small limit moves many subschemas, including unshared ones, into $defs.
  for (const group of corpus.filter(g => depth(g.schema) > 24)) {
    const { schema } = compile(group.spec, { maxDepth: 8 });
    assert.ok(depth(schema) <= 8);
    check(group, schema);
  }
  for (const group of corpus.filter(g => largestRegion(g.schema) > 1000).slice(0, 4)) {
    const { schema } = compile(group.spec, { maxSubschemas: 50 });
    assert.ok(largestRegion(schema) <= 50);
    check(group, schema);
  }
  // The defs layout declares every resource directly in root $defs, none inside another.
  const ids = value => JSON.stringify(value).split('"$id"').length - 1;
  for (const group of corpus) {
    const { schema } = compile(group.spec, { layout: 'defs' });
    assert.equal(ids({ ...schema, $defs: {} }), 1);
    for (const resource of Object.values(schema.$defs ?? {})) assert.equal(ids(resource), 1);
    check(group, schema);
  }
  assert.throws(() => compile(presets.invoice.spec, { layout: 'nested' }), /Unknown layout/);
});

test('browser preparation avoids deep compiler recursion', () => {
  execFileSync(process.execPath, ['--stack_size=256', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import {compile} from './src/compiler.mjs';
    import {presets} from './src/presets.mjs';
    import {prepareValidator} from './src/ajv-validator.mjs';
    const validate = prepareValidator(compile(presets.invoice.spec).schema);
    assert.equal(validate(presets.invoice.valid), true);
    assert.equal(validate(presets.invoice.invalid), false);
  `], { cwd: new URL('../', import.meta.url), stdio: 'pipe' });
});

// After the checks above, which load every group's schema into stock Ajv in other layouts.
test('a signed sum within the limits that Python cannot check at its default recursion limit', () => {
  // Six signed amounts of twelve digits: stock Python jsonschema needs more than its default
  // 1,000 stack frames for most of these records, so compile() warns, and cross_validate.py
  // checks the group with the stack the bound allows.
  const spec = { title: 'Five signed amounts and their total', integerDigits: 10, scale: 2, signed: true,
    fields: ['f0', 'f1', 'f2', 'f3', 'f4', 'f5'], constraints: ['f0 + f1 + f2 + f3 + f4 = f5'] };
  const { stats } = compile(spec);
  assert.ok(stats.pythonStack.frames > 1000);
  assert.deepEqual(stats.pythonStack.constraints, [{ list: null, source: spec.constraints[0], frames: stats.pythonStack.frames }]);
  assert.match(pythonStackWarning(stats.pythonStack), /RecursionError.* Deepest: f0 \+ f1 \+ f2 \+ f3 \+ f4 = f5 \(1,\d{3} frames\)\.$/);
  const check = contract('deeper than Python\'s default stack', spec, { tally: false, prepared: true });
  const sign = (minor, negative) => negative ? `-${money(minor)}` : money(minor);
  // Eleven digits each, from 0 to 9 or, which tests more digits on the way, from 0 to 3.
  for (let i = 0; i < 6; i++) {
    const pool = i % 2 ? '0123' : '0123456789';
    const values = [0, 1, 2, 3, 4].map(j => BigInt(Array.from({ length: 11 }, (_, k) => pool[(i * 7 + j * 3 + k * 5) % pool.length]).join('')) * ((i + j) % 3 ? 1n : -1n));
    const total = values.reduce((a, b) => a + b, 0n);
    const record = Object.fromEntries(values.map((value, j) => [`f${j}`, sign(value < 0n ? -value : value, value < 0n)]));
    check({ ...record, f5: sign(total < 0n ? -total : total, total < 0n) }, true);
    check({ ...record, f5: sign((total < 0n ? -total : total) + 1n, total < 0n) }, false);
  }
  const most = 999999999999n, zeros = { f0: '0.00', f1: '0.00', f2: '0.00', f3: '0.00', f4: '0.00' };
  check({ ...zeros, f5: '0.00' }, true);
  check({ ...zeros, f5: '-0.01' }, false);
  check({ ...zeros, f0: money(most), f1: `-${money(most)}`, f5: '0.00' }, true);
  check({ ...zeros, f0: money(most), f1: '0.01', f5: money(most) }, false);
});

test('different contracts can coexist in one standard validator registry', () => {
  const a = compile(presets.invoice.spec).schema;
  const b = compile(presets.allocation.spec).schema;
  assert.notEqual(a.$id, b.$id);
  const ajv = new Ajv2020({ strict: true, inlineRefs: false });
  ajv.addSchema(a); ajv.addSchema(b);
  assert.equal(ajv.getSchema(a.$id)(presets.invoice.valid), true);
  assert.equal(ajv.getSchema(b.$id)(presets.allocation.invalid), false);
});

test('tally representation rejects malformed wire data and forged constants', () => {
  function fixture(name, spec, record) {
    const { schema } = compileTally(spec);
    const validate = new Ajv2020({ strict: true, inlineRefs: false }).compile(schema);
    const group = { name, schema, cases: [] }; tallyCorpus.push(group);
    const encoded = encodeTally(spec, record);
    return { encoded, check(data, expected) {
      assert.equal(validate(data), expected, name);
      group.cases.push({ data, expected });
    } };
  }
  const { encoded, check } = fixture('malformed tally domain', presets.invoice.spec, presets.invoice.valid);
  check(encoded, true);
  for (const bad of [null, true, [], {}, presets.invoice.valid, { ...encoded, extra: 0 }, { d: encoded.d },
    { ...encoded, d: encoded.d.slice(1) }, { ...encoded, d: [...encoded.d, 1] }, { ...encoded, $: null }]) check(bad, false);
  for (const token of [0, 2, 1.5, true, null, '1', {}, []]) {
    const bad = structuredClone(encoded); bad.d[0] = token; check(bad, false);
  }
  const extra = structuredClone(encoded);
  let end = extra; while (end.$ !== null) end = end.$;
  end.$ = structuredClone(end); check(extra, false);
  const permuted = structuredClone(encoded);
  for (let row = permuted; row !== null; row = row.$) {
    for (let i = 0; i < row.d.length; i += 9) row.d.splice(i, 9, ...row.d.slice(i, i + 9).toReversed());
  }
  check(permuted, true);
  assert.deepEqual(decodeTally(presets.invoice.spec, permuted), presets.invoice.valid);

  // Change the literal 100.00 to 100.01 and change an input to match it. The
  // arithmetic would pass, but the schema must reject the forged contract data.
  const allocation = fixture('forged literal tally', presets.allocation.spec,
    { research: '33.34', engineering: '33.33', operations: '33.34' });
  allocation.check(allocation.encoded, false);
  allocation.encoded.d[27] = 4;
  allocation.check(allocation.encoded, false);
  assert.throws(() => decodeTally(presets.allocation.spec, allocation.encoded));

  // Fake two copies of a repeated field as different values: 2 + 3 = 5.
  // Likewise, two equations may not read different copies of a shared field.
  const spec = { fields: ['a', 'total'], constraints: ['a + a = total', 'a = 2'], integerDigits: 1, scale: 0 };
  const duplicate = fixture('forged repeated field tally', spec, { a: '2', total: '5' });
  duplicate.encoded.d[11] = 2;
  duplicate.check(duplicate.encoded, false);
  assert.throws(() => decodeTally(spec, duplicate.encoded));
});

test('tally compiler is compact, deterministic, self-contained and uses only standard keywords', () => {
  const result = compileTally(presets.invoice.spec);
  assert.deepEqual(result, compileTally(presets.invoice.spec));
  assert.ok(result.stats.bytes < 4200);
  const allowed = new Set(['$schema', '$defs', '$ref', '$comment', 'title', 'type', 'allOf', 'if', 'then', 'else',
    'properties', 'required', 'additionalProperties', 'prefixItems', 'items', 'minItems', 'maxItems',
    'contains', 'minContains', 'maxContains', 'enum', 'const']);
  for (const { schema } of tallyCorpus) {
    function walk(node) {
      if (typeof node === 'boolean') return;
      for (const [key, value] of Object.entries(node)) {
        assert.ok(allowed.has(key), key);
        if (key === '$ref') assert.ok(value.startsWith('#/$defs/') && Object.hasOwn(schema.$defs, value.slice(8)));
        else if (['$defs', 'properties'].includes(key)) Object.values(value).forEach(walk);
        else if (['allOf', 'prefixItems'].includes(key)) value.forEach(walk);
        else if (['if', 'then', 'else', 'items', 'contains'].includes(key)) walk(value);
      }
    }
    walk(schema);
  }
  const validate = new Ajv2020().compile(result.schema);
  assert.equal(validate(encodeTally(presets.invoice.spec, presets.invoice.valid)), true);
  assert.equal(validate(encodeTally(presets.invoice.spec, presets.invoice.invalid)), false);
  const prepared = prepareValidator(result.schema);
  assert.equal(prepared(encodeTally(presets.invoice.spec, presets.invoice.valid)), true);
  execFileSync(process.execPath, ['--stack_size=256', '--input-type=module', '-e', `
    import { compileTally, encodeTally } from './src/tally.mjs';
    import { presets } from './src/presets.mjs';
    import { prepareValidator } from './src/ajv-validator.mjs';
    if (!prepareValidator(compileTally(presets.invoice.spec).schema)(encodeTally(presets.invoice.spec, presets.invoice.valid))) process.exit(1);
  `], { cwd: new URL('../', import.meta.url), stdio: 'pipe' });
});

test('the tally encoding refuses coefficients above sixteen', () => {
  const spec = constraints => ({ fields: ['a', 'b'], constraints, integerDigits: 2, scale: 0 });
  assert.ok(compileTally(spec([`${MAX_TALLY_COPIES} * a = b`])).stats.bytes > 0);
  for (const constraints of [['17 * a = b'], ['a * 9 + 8 * a = b'], ['a = b', '-17 * b = a - 99']]) {
    assert.throws(() => compileTally(spec(constraints)), /tally encoding supports coefficients up to 16/);
    assert.throws(() => encodeTally(spec(constraints), { a: '0', b: '0' }), /tally encoding/);
    assert.ok(compile(spec(constraints)).stats.bytes > 0);
  }
});

test('tally arithmetic scales to twelve digits and the sixteen-term limit', () => {
  const cases = [
    [{ fields: ['a', 'b', 'total'], constraints: ['a + b = total'], integerDigits: 10, scale: 2 },
      { a: '9999999999.98', b: '0.01', total: '9999999999.99' }, { a: '9999999999.99', b: '0.01', total: '0.00' }],
    [{ fields: ['a', 'total'], constraints: [`${Array(15).fill('a').join(' + ')} = total`], integerDigits: 2, scale: 0 },
      { a: '6', total: '90' }, { a: '7', total: '5' }]
  ];
  for (const [spec, good, bad] of cases) {
    const { schema } = compileTally(spec);
    const validate = new Ajv2020({ strict: true, inlineRefs: false }).compile(schema);
    const group = { name: `tally stress ${spec.integerDigits}.${spec.scale}`, schema, cases: [] };
    tallyCorpus.push(group);
    for (const [record, expected] of [[good, true], [bad, false]]) {
      const data = encodeTally(spec, record);
      assert.deepEqual(decodeTally(spec, data), record);
      assert.equal(validate(data), expected);
      group.cases.push({ data, expected });
    }
  }
});

// Last but one: the corpora are complete, and the next test writes them.
test('browser preparation preserves the entire independent arithmetic corpus, and explains each rejection', () => {
  // A rejected record's report goes into the corpus, for validate.py to give the same.
  for (const group of [...corpus, ...tallyCorpus]) {
    const validate = prepareValidator(group.schema);
    for (const item of group.cases) {
      assert.equal(validate(item.data), item.expected, `${group.name}: ${JSON.stringify(item.data)}`);
      if (item.expected) continue;
      const report = validate.failures(item.data);
      assert.ok(report.format.length || report.constraints.length, `${group.name}: ${JSON.stringify(item.data)} fails nothing on its own`);
      item.failures = describeFailures(report);
    }
  }
});

test('write independently checkable cross-validator corpora', async () => {
  await writeFile(new URL('corpus.json', import.meta.url), JSON.stringify(corpus));
  console.log(`Cross-validator corpus: ${corpus.reduce((n, g) => n + g.cases.length, 0)} cases across ${corpus.length} schemas.`);
  await writeFile(new URL('tally-corpus.json', import.meta.url), JSON.stringify(tallyCorpus));
  console.log(`Tally cross-validator corpus: ${tallyCorpus.reduce((n, g) => n + g.cases.length, 0)} cases across ${tallyCorpus.length} schemas.`);
});
