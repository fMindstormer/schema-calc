// Python jsonschema evaluates a schema with nested generators, so its call stack grows
// with every subschema on the path it is following, and Python stops it at the default
// recursion limit of 1,000 frames with RecursionError, accepted record or not. This
// bounds that stack for a compiled schema: the frames, counted from is_valid's own frame
// (or that of examples/validate.py's failures), that jsonschema 4.25.1 needs for any
// record. Each cost below was measured on CPython 3.13 by bisecting sys.setrecursionlimit,
// with the regex and URL caches cleared; other versions of either may differ by a few
// frames at the deepest point.
//
// Every subschema is evaluated in a frame of its own, descend's or, under is_valid,
// iter_errors'. Above it, each keyword runs in its own generator frame, so an edge costs
// 2 frames for allOf, anyOf, oneOf, properties, prefixItems, items, then, else and $ref,
// and 3 for if, not and contains, which call is_valid. The walk takes the deepest path
// through the file as shipped, embedded resources and all, and adds the calls made at
// its end: a regex compiled on first use, a URL parsed to look up a reference.

export const PYTHON_STACK_MODEL = { jsonschema: '4.25.1', python: '3.13' };
// The receiver's own frames come on top: a script uses a few, a web framework dozens.
// examples/validate.py, which raises Python's limit to 10,000, needs no margin.
export const PYTHON_STACK_WARNING = 900;

// Frames above a subschema's own frame, at the deepest point of each call it makes.
const DESCEND = 3;     // in_subresource(create_resource(...)), or evolve's __init__ and __attrs_post_init__
const DESCEND_ID = 5;  // with $id, in_subresource joins it: urljoin, urlparse, urlsplit, _coerce_args
const ID_REF = 9;      // above $ref's frame: _validate_reference, lookup, get_or_retrieve, a first crawl's URL joins
const POINTER_REF = 7; // _validate_reference, lookup, Resource.pointer, maybe_in_subresource, ...
const EVOLVE = 3;      // validator.evolve(...): evolve, __init__, __attrs_post_init__
const IS_TYPE = 3;     // validator.is_type: TypeChecker.is_type and the checker
const TYPE = 4;        // any(... for type in types), then is_type's 3
const REGEX = 9;       // re.search, _compile, compile, parse, _parse_sub, _parse, a SubPattern's __init__ and its shim
const REGEX_GROUP = 2; // each level of nested groups parses one level deeper
const ENUM = 3;        // a generator, equal, and an isinstance check against an ABC
const CONST = 2;       // equal, and its isinstance check
const ERROR = 1;       // a ValidationError's __init__
const EXTRAS = 2;      // additionalProperties: find_additional_properties, or extras_msg's generator

const LISTS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const MAPS = new Set(['properties', 'patternProperties', 'dependentSchemas']);
const SINGLE = new Set(['items', 'additionalProperties', 'propertyNames', 'contains', 'not', 'if', 'then', 'else']);
// Keywords jsonschema reads only through another keyword, or not at all.
const PASSIVE = new Set(['$schema', '$id', '$defs', '$comment', 'title', 'description', 'default', 'examples', 'then', 'else', 'minContains', 'maxContains', 'contentMediaType', 'contentEncoding', 'readOnly', 'writeOnly', 'deprecated']);
const ASSERTIONS = new Set(['required', 'minItems', 'maxItems', 'minProperties', 'maxProperties', 'minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'uniqueItems', 'dependentRequired']);

const isSchema = node => node !== null && typeof node === 'object' && !Array.isArray(node);
// A reference or $id resolved against a base URI. The compiler's are single relative
// path segments, which need no URL parser.
const SEGMENT = /^[A-Za-z0-9_-]+$/;
function join(ref, base) {
  if (ref === '') return base.split('#')[0];
  const slash = base.lastIndexOf('/');
  if (SEGMENT.test(ref) && slash > base.indexOf('//') + 1 && !/[?#]/.test(base)) return base.slice(0, slash + 1) + ref;
  return new URL(ref, base).href;
}
// The deepest nesting of groups in a regex, which sets how deep Python's parser goes.
function groupDepth(pattern) {
  let depth = 0, deepest = 0, inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') i++;
    else if (inClass) inClass = c !== ']';
    else if (c === '[') inClass = true;
    else if (c === '(') deepest = Math.max(deepest, ++depth);
    else if (c === ')') depth--;
  }
  return deepest;
}

/** The Python stack jsonschema needs to validate any record against a schema: frames
 * for the whole schema, and for each constraint the compiler marked with $comment, the
 * frames down its own deepest path, from is_valid. The schema must not recurse, as tally
 * schemas do: their depth follows the record's.
 * Returns { jsonschema, python, frames, constraints: [{ list, source, name?, frames }] }.
 */
export function pythonStack(schema) {
  const rootBase = typeof schema.$id === 'string' ? new URL(schema.$id).href : 'urn:schema-calc:document';
  // Every resource by URI, and the deepest JSON nesting, which failures() walks to index $ids.
  const resources = new Map([[rootBase, schema]]);
  let height = 1;
  const values = [schema], valueBases = [rootBase], levels = [1];
  const index = (child, base, level) => {
    if (level > height) height = level;
    if (child !== null && typeof child === 'object') { values.push(child); valueBases.push(base); levels.push(level); }
  };
  while (values.length) {
    const value = values.pop(), level = levels.pop();
    let base = valueBases.pop();
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) index(value[i], base, level + 1);
      continue;
    }
    if (typeof value.$id === 'string' && value !== schema) {
      base = join(value.$id, base);
      resources.set(base, value);
    }
    for (const key in value) index(value[key], base, level + 1);
  }
  // The base URI in effect inside a subschema, and the subschema a reference names,
  // with the base inside it. The compiler's references are names that repeat, and a
  // name resolves the same way against any base in one directory.
  const baseOf = (node, parentBase) => isSchema(node) && typeof node.$id === 'string' ? join(node.$id, parentBase) : parentBase;
  const resolved = new Map();
  function resolve(ref, base) {
    if (!SEGMENT.test(ref)) return locate(ref, base);
    const directory = base.slice(0, base.lastIndexOf('/') + 1);
    let known = resolved.get(directory);
    if (known === undefined) resolved.set(directory, known = new Map());
    let target = known.get(ref);
    if (target === undefined) known.set(ref, target = locate(ref, base));
    return target;
  }
  function locate(ref, base) {
    const hash = ref.indexOf('#');
    let uri = join(hash < 0 ? ref : ref.slice(0, hash), base), node;
    if (hash < 0 || hash === ref.length - 1) node = resources.get(uri);
    else {
      const fragment = decodeURIComponent(ref.slice(hash + 1));
      if (!fragment.startsWith('/')) throw new Error(`pythonStack: anchors are not modelled (${ref})`);
      node = resources.get(uri);
      for (const part of fragment.slice(1).split('/')) {
        const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
        if (node === null || typeof node !== 'object' || !Object.hasOwn(node, key)) throw new Error(`pythonStack: unresolved reference ${ref}`);
        node = node[key];
        uri = baseOf(node, uri);
      }
    }
    if (node === undefined) throw new Error(`pythonStack: unresolved reference ${ref}`);
    return { node, base: uri, pointer: hash >= 0 && hash < ref.length - 1 };
  }

  // Frames above each subschema's own frame at its deepest point, memoized, computed
  // after its children without recursion, so a deep schema cannot overflow this stack.
  // A subschema still being measured is marked OPEN, so a cycle shows.
  const above = new Map(), OPEN = -1;
  const frames = node => node === true ? 1 : node === false ? 1 + ERROR : 1 + above.get(node);
  const deepestOf = (floor, children) => {
    let deepest = floor;
    for (const child of children) deepest = Math.max(deepest, frames(child));
    return deepest;
  };
  function measure(node, base) {
    let deepest = typeof node.$id === 'string' ? DESCEND_ID : DESCEND;
    const keyword = n => { if (n > deepest) deepest = n; };
    for (const key in node) {
      const value = node[key];
      if (key === '$ref') {
        const target = resolve(value, base);
        keyword(1 + Math.max(target.pointer ? POINTER_REF : ID_REF, frames(target.node)));
      }
      else if (key === 'allOf' || key === 'anyOf' || key === 'oneOf') keyword(1 + deepestOf(ERROR, value));
      else if (key === 'prefixItems') keyword(1 + deepestOf(IS_TYPE, value));
      else if (MAPS.has(key)) keyword(1 + deepestOf(IS_TYPE, Object.values(value)));
      else if (key === 'items' || key === 'additionalProperties' || key === 'propertyNames') keyword(1 + Math.max(IS_TYPE, EXTRAS, frames(value)));
      else if (key === 'not') keyword(1 + Math.max(EVOLVE, ERROR, 1 + frames(value)));
      else if (key === 'contains') keyword(1 + Math.max(IS_TYPE, EVOLVE, ERROR, 1 + frames(value)));
      else if (key === 'if') keyword(1 + Math.max(EVOLVE, 1 + frames(value), Object.hasOwn(node, 'then') ? frames(node.then) : 0, Object.hasOwn(node, 'else') ? frames(node.else) : 0));
      else if (key === 'type') keyword(1 + TYPE);
      else if (key === 'pattern') keyword(1 + Math.max(IS_TYPE, REGEX + REGEX_GROUP * groupDepth(value)));
      else if (key === 'enum') keyword(1 + ENUM);
      else if (key === 'const') keyword(1 + CONST);
      else if (ASSERTIONS.has(key)) keyword(1 + Math.max(IS_TYPE, ERROR));
      else if (!PASSIVE.has(key)) throw new Error(`pythonStack: no frame model for the keyword ${key}`);
    }
    above.set(node, deepest);
  }
  // Depth-first, children before their parent, on parallel arrays.
  const nodes = [schema], nodeBases = [rootBase], expanded = [false];
  const recursion = () => new Error('pythonStack: the schema recurses, so its depth depends on the record.');
  const visit = (child, base) => {
    if (!isSchema(child)) return;
    const known = above.get(child);
    if (known === OPEN) throw recursion();
    if (known === undefined) { nodes.push(child); nodeBases.push(base); expanded.push(false); }
  };
  while (nodes.length) {
    const i = nodes.length - 1, node = nodes[i], known = above.get(node);
    if (expanded[i]) measure(node, nodeBases[i]);
    else if (known === OPEN) throw recursion();
    if (expanded[i] || known !== undefined) { nodes.pop(); nodeBases.pop(); expanded.pop(); continue; }
    expanded[i] = true;
    above.set(node, OPEN);
    const base = nodeBases[i];
    for (const key in node) {
      const value = node[key];
      if (key === '$ref') {
        const target = resolve(value, base);
        visit(target.node, target.base);
      } else if (LISTS.has(key)) for (let j = 0; j < value.length; j++) visit(value[j], baseOf(value[j], base));
      else if (MAPS.has(key)) for (const name in value) visit(value[name], baseOf(value[name], base));
      else if (SINGLE.has(key)) visit(value, baseOf(value, base));
    }
  }

  // Each constraint's subschema, found as failures.mjs and validate.py find it, and the
  // depth of its frame: is_valid is frame 1 and the root's iter_errors frame 2.
  const bare = node => isSchema(node) && Object.keys(node).length === 1 && typeof node.$ref === 'string';
  // A subschema reached from one whose frame is at depth, through a keyword costing 2 frames.
  function follow(node, parentBase, depth) {
    let base = baseOf(node, parentBase);
    depth += 2;
    while (bare(node)) {
      ({ node, base } = resolve(node.$ref, base));
      depth += 2;
    }
    return { node, base, depth };
  }
  const constraints = [];
  let body = { node: schema, base: rootBase, depth: 2 };
  if (typeof schema.$ref === 'string' && !schema.allOf && !schema.properties) {
    const target = resolve(schema.$ref, rootBase);
    body = { node: target.node, base: target.base, depth: 4 };
  }
  const collect = ({ node, base, depth }, list) => {
    for (const entry of isSchema(node) && Array.isArray(node.allOf) ? node.allOf : []) {
      const found = follow(entry, base, depth);
      if (isSchema(found.node) && typeof found.node.$comment === 'string') constraints.push({ list, source: found.node.$comment,
        ...(typeof found.node.title === 'string' && { name: found.node.title }), frames: found.depth + frames(found.node) - 1 });
    }
  };
  collect(body, null);
  for (const [name, property] of Object.entries(isSchema(body.node) && isSchema(body.node.properties) ? body.node.properties : {})) {
    const list = follow(property, body.base, body.depth);
    if (isSchema(list.node) && isSchema(list.node.items)) collect(follow(list.node.items, list.base, list.depth), name);
  }
  return { ...PYTHON_STACK_MODEL, frames: Math.max(1 + frames(schema), 1 + height), constraints };
}

/** What to tell whoever downloads a schema that stock Python receivers may be unable to
 * run at the default recursion limit, naming the constraints that go deepest; or null. */
export function pythonStackWarning({ jsonschema, frames, constraints }) {
  if (frames <= PYTHON_STACK_WARNING) return null;
  const n = value => value.toLocaleString('en-US');
  const deep = constraints.filter(c => c.frames > PYTHON_STACK_WARNING).sort((a, b) => b.frames - a.frames)
    .map(({ name, source, frames }) => `${name ? `${name}, ` : ''}${source} (${n(frames)} frames)`);
  return `Python jsonschema ${jsonschema} may need ${n(frames)} stack frames to validate a record against this schema, ` +
    `more than the ${n(PYTHON_STACK_WARNING)} or so that Python's default recursion limit of 1,000 leaves beside the caller's own. ` +
    'validate.py raises that limit itself. Any other receiver has to raise it too, or it can stop with RecursionError, on accepted and rejected records alike.' +
    (deep.length ? ` Deepest: ${deep.join('; ')}.` : '');
}
