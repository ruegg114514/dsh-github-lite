#!/usr/bin/env node
// test/run.mjs — offline regression suite for dsh-github-lite.
//
// Design goal: run WITHOUT a token and WITHOUT network, so it can gate every
// commit. It loads lib/index.js with a mock ctx (the module's only host contract
// is ctx.tools.register + ctx.effect), then asserts the invariants that the
// 2026-11 history actually broke:
//
//   * projection must not destroy list payloads (six ops returned [{},…] at 200)
//   * every list is readable at data.items + data.count
//   * a write must either write or fail (Projects v2 ops used to lie)
//   * a DECLARED parameter must be read by its op
//   * destructive ops must be guarded
//
// Live checks: set DSH_GITHUB_LIVE=1 to additionally hit the real API read-only.
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const LIB = join(PKG, 'lib');

// ── tiny assert framework ───────────────────────────────────────────────────
let passed = 0;
const failures = [];
let currentSection = '(root)';

function section(title) { currentSection = title; }
function check(name, fn) {
  try {
    const ret = fn();
    // A promise here would pass immediately and reject later as an unhandled
    // rejection — i.e. a silently green test. Refuse it loudly instead.
    if (ret && typeof ret.then === 'function') throw new Error('check() callbacks must be synchronous (compute async values before calling check)');
    passed++;
  } catch (e) { failures.push({ section: currentSection, name, message: String(e?.message ?? e) }); }
}
function eq(actual, expected, msg = '') {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${msg} expected ${b}, got ${a}`);
}
function ok(value, msg = 'expected truthy') { if (!value) throw new Error(msg); }
function throwsWith(fn, re, msg = '') {
  let threw = null;
  try { fn(); } catch (e) { threw = e; }
  if (!threw) throw new Error(`${msg}: expected a throw, none happened`);
  const text = String(threw?.message ?? threw);
  if (re && !re.test(text)) throw new Error(`${msg}: wrong error → ${text.slice(0, 200)}`);
  return text;
}

// ── load the plugin with a mock host ────────────────────────────────────────
const EXPORTS = ['ALL_OPS', 'OP_ALIASES', 'GITHUB_OP_TOOL', 'downloadToDisk', 'foreignParamsFor', 'PARAM_OWNERS', 'PARAM_DESCRIPTIONS', 'TOOL_TIMEOUT_MS', 'MAX_IN_TOOL_WAIT_MS', 'rateLimitSuffix', 'alternativesFor', 'suggestEndpoints', 'projectFields',
  'finalizeOutput', 'washValue', 'parsePagination', 'sanitizePagination',
  'toObjectPayload', 'toLosslessJson', 'userFilterFields', 'classifyOpError',
  'FIELDS_AWARE_OPS'];

const src = readFileSync(join(LIB, 'index.js'), 'utf8');
const patched = src
  .replace(/export \{ name, inject, apply \};\s*$/, `export { ${['name', 'inject', 'apply', ...EXPORTS].join(', ')} };\n`)
  .replace("from './catalog.js'", `from 'file:///${join(LIB, 'catalog.js').replace(/\\/g, '/')}'`);
const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-github-lite-test-'));
const tmpFile = join(tmpDir, 'mod.mjs');
writeFileSync(tmpFile, patched, 'utf8');

const mod = await import(`file:///${tmpFile.replace(/\\/g, '/')}`);
let TOOL = null;
mod.apply({ tools: { register: (t) => { TOOL = t; return () => {}; } }, effect: (fn) => fn() });

const OPS = mod.ALL_OPS;
const opNames = Object.keys(OPS);

// ════════════════════════════════════════════════════════════════════════════
section('plugin registration');
check('exports a name and injects tools', () => {
  ok(mod.name, 'name missing');
  eq(mod.inject, ['tools']);
});
check('registers exactly one tool named github_op', () => {
  ok(TOOL, 'no tool registered by apply()');
  eq(TOOL.name, 'github_op');
});
check('schema declares op as required the JSON-Schema way', () => {
  eq(TOOL.parameters.required, ['op'], 'parameters.required');
});
check('the parameters schema is valid JSON Schema (no SDK-DSL leftovers)', () => {
  // REGRESSION: a property-level `required: true` (the SDK's defineTool() DSL
  // form) is NOT valid JSON Schema. This plugin has no SDK import, so the host
  // validates the raw object and rejects the whole tool:
  //   "Tool N function has invalid 'parameters' schema: True is not of type
  //    'array' ... On schema['properties']['op']['required']: True"
  // That broke every session at startup. Walk the entire definition instead of
  // trusting one spot.
  const problems = [];
  const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
  const KEYWORD_RULES = {
    required: (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string') && new Set(v).size === v.length,
    type: (v) => (typeof v === 'string' ? TYPES.has(v) : Array.isArray(v) && v.length > 0 && v.every((x) => TYPES.has(x))),
    enum: (v) => Array.isArray(v) && v.length > 0,
    properties: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
    items: (v) => v !== null && typeof v === 'object',
    additionalProperties: (v) => typeof v === 'boolean' || (v !== null && typeof v === 'object'),
    minItems: (v) => Number.isInteger(v) && v >= 0,
    maxItems: (v) => Number.isInteger(v) && v >= 0,
    minLength: (v) => Number.isInteger(v) && v >= 0,
    maxLength: (v) => Number.isInteger(v) && v >= 0,
  };
  // Descend ONLY through keyword positions. A `properties` map is not itself a
  // schema — its keys are PARAMETER NAMES, and one of the ops has a parameter
  // literally called `type`, so a heuristic ("looks like a schema") misreads it.
  const walkSchema = (node, path) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    for (const [kw, rule] of Object.entries(KEYWORD_RULES)) {
      if (kw in node && !rule(node[kw])) problems.push(`${path}.${kw} = ${JSON.stringify(node[kw]).slice(0, 60)}`);
    }
    if (node.properties && typeof node.properties === 'object') {
      for (const [pk, pv] of Object.entries(node.properties)) walkSchema(pv, `${path}.properties.${pk}`);
    }
    for (const kw of ['items', 'additionalProperties']) {
      if (node[kw] && typeof node[kw] === 'object') walkSchema(node[kw], `${path}.${kw}`);
    }
    for (const kw of ['allOf', 'anyOf', 'oneOf']) {
      if (Array.isArray(node[kw])) node[kw].forEach((v, i) => walkSchema(v, `${path}.${kw}[${i}]`));
    }
  };
  walkSchema(TOOL.parameters, 'parameters');
  walkSchema(TOOL.output.schema, 'output.schema');
  eq(problems, [], 'invalid JSON-Schema keyword values');
});
check('op-less calls are still rejected at runtime', () => {
  ok(TOOL.parameters.required.includes('op'), 'op must be in the root required array');
});
check('op enum = named ops + raw/graphql/discover', () => {
  eq(TOOL.parameters.properties.op.enum.length, opNames.length + 3);
  for (const special of ['raw', 'graphql', 'discover']) ok(TOOL.parameters.properties.op.enum.includes(special), `${special} missing from enum`);
});
check('every op param is declared in the schema', () => {
  const schemaParams = new Set(Object.keys(TOOL.parameters.properties));
  const missing = [];
  for (const [name, e] of Object.entries(OPS)) {
    for (const p of Object.keys(e.params ?? {})) if (!schemaParams.has(p)) missing.push(`${name}.${p}`);
  }
  eq(missing, [], 'params declared by an op but absent from the schema');
});

// ════════════════════════════════════════════════════════════════════════════
section('prompt budget (the reason this plugin is one tool)');
// The founding tradeoff: ONE tool with a small static schema instead of 60+
// tools costing ~10K tokens. Nothing enforced "small", so it drifted 2.7x
// (~2.5K claimed → 6.9K measured) as per-parameter prose accumulated. A budget
// makes that drift a test failure instead of a discovery months later.
const TOOL_DEFINITION_BUDGET = 25_600;   // bytes; ~6.4K tokens
const toolDefinition = JSON.stringify({
  name: TOOL.name,
  description: TOOL.description,
  parameters: TOOL.parameters,
  output: TOOL.output.schema,
});

check(`tool definition stays within ${TOOL_DEFINITION_BUDGET}B (~${Math.round(TOOL_DEFINITION_BUDGET / 4)} tok)`, () => {
  ok(toolDefinition.length <= TOOL_DEFINITION_BUDGET,
    `${toolDefinition.length}B exceeds the budget by ${toolDefinition.length - TOOL_DEFINITION_BUDGET}B — trim a description or drop a parameter before adding one`);
});
check('no parameter description carries a "(op: …)" routing suffix', () => {
  const bad = Object.entries(TOOL.parameters.properties)
    .filter(([, v]) => /\(op: /.test(v.description ?? ''))
    .map(([k]) => k);
  eq(bad, [], 'these descriptions name one op even though sharing is opt-in');
});
check('shared-parameter overrides are actually applied (nothing clobbers them)', () => {
  const wrong = [];
  for (const [name, desc] of Object.entries(mod.PARAM_DESCRIPTIONS)) {
    const actual = TOOL.parameters.properties[name]?.description;
    if (actual !== desc) wrong.push(`${name}: "${String(actual).slice(0, 60)}"`);
  }
  eq(wrong, []);
});
check('a shared parameter is never described in terms of ONE op', () => {
  // Params used by >=4 ops must not claim a single meaning. These are the ones
  // that read wrong in the wild: name said "Repository name.", branch said
  // "Branch to commit to.", saveTo said "op=raw only".
  const shared = [...mod.PARAM_OWNERS.entries()].filter(([, owners]) => owners.length >= 4).map(([n]) => n);
  const covered = shared.filter((n) => mod.PARAM_DESCRIPTIONS[n]);
  ok(covered.length >= 20, `only ${covered.length} of ${shared.length} shared params have neutral wording`);
});
check('only genuinely raw-only params claim to be raw-only', () => {
  const RAW_ONLY = new Set(['endpoint', 'method', 'body', 'rawBody', 'contentFile', 'raw', 'accept']);
  const bad = Object.entries(TOOL.parameters.properties)
    .filter(([k, v]) => /op=raw only/.test(v.description ?? '') && !RAW_ONLY.has(k))
    .map(([k]) => k);
  eq(bad, []);
});

// ════════════════════════════════════════════════════════════════════════════
section('op-table invariants');
check('169 named ops', () => eq(opNames.length, 169));
check('every op has desc/params/required/run', () => {
  const bad = opNames.filter((n) => {
    const e = OPS[n];
    return !e.desc || !e.params || !Array.isArray(e.required) || typeof e.run !== 'function';
  });
  eq(bad, [], 'malformed op entries');
});
check('every required[] entry is a declared param', () => {
  const bad = [];
  for (const [name, e] of Object.entries(OPS)) {
    for (const r of e.required) if (!(r in e.params)) bad.push(`${name}.${r}`);
  }
  eq(bad, []);
});
check('no alias points at a missing op', () => {
  const bad = Object.entries(mod.OP_ALIASES).filter(([, t]) => !OPS[t]).map(([a, t]) => `${a}->${t}`);
  eq(bad, []);
});
check('descriptions do not reference nonexistent github_* ops', () => {
  const stale = [];
  for (const [name, e] of Object.entries(OPS)) {
    for (const m of String(e.desc).matchAll(/\b(github_[a-z_]+)\b/g)) {
      if (m[1] !== 'github_op') stale.push(`${name}: ${m[1]}`);
    }
  }
  eq(stale, []);
});

// ════════════════════════════════════════════════════════════════════════════
section('a declared parameter must be READ by its op');
// The audit the 2026-11 review was built on. It catches the class of bug that
// made nine ops accept page/per_page and ignore them, and made create_project
// accept a title and create nothing.
function helperBodies(source) {
  const map = new Map();
  const re = /function\s+([A-Za-z0-9_]+)\s*\(/g;
  let m;
  while ((m = re.exec(source))) {
    const open = source.indexOf('{', re.lastIndex);
    if (open < 0) continue;
    let depth = 0, i = open;
    for (; i < source.length; i++) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') { depth--; if (depth === 0) break; }
    }
    map.set(m[1], source.slice(open, i + 1));
  }
  return map;
}
const HELPERS = helperBodies(src);
const stripComments = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|\n)([ \t]*)\/\/[^\n]*/g, '$1');

check('no op declares a parameter its run never touches', () => {
  const dead = [];
  for (const [name, e] of Object.entries(OPS)) {
    let body = stripComments(String(e.run));
    // A run may delegate to a module-level helper that receives `a`.
    for (const [helperName, helperBody] of HELPERS) {
      if (new RegExp(String.raw`\b${helperName}\s*\(`).test(body)) body += `\n${stripComments(helperBody)}`;
    }
    for (const p of Object.keys(e.params ?? {})) {
      const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Property access of any kind (`a.p`, `mapped.p`, `args.p`) or dynamic key access.
      const touched = new RegExp(String.raw`\.` + escaped + String.raw`\b`).test(body) || /\ba\[/.test(body);
      if (!touched) dead.push(`${name}.${p}`);
    }
  }
  eq(dead, [], 'declared-but-unread params');
});

// ════════════════════════════════════════════════════════════════════════════
section('write-op safety');
check('no write-shaped op is flagged readOnly (batch could run it)', () => {
  const WRITE = /^(create|update|delete|remove|merge|add|set|transfer|fork|enable|disable|cancel|rerun|dispatch|approve|submit|dismiss|request|reprioritize|close|push|commit|upload|star|unstar|mark|reopen|lock|unlock|publish|replace|move|rename|edit|clear|revoke|subscribe|unsubscribe)/;
  const bad = Object.entries(OPS).filter(([n, e]) => WRITE.test(n) && e.readOnly === true).map(([n]) => n);
  eq(bad, []);
});
check('every destructive op has confirm, and confirm is required', () => {
  const bad = [];
  for (const [name, e] of Object.entries(OPS)) {
    if (e.destructive !== true) continue;
    if (!('confirm' in e.params)) bad.push(`${name}: no confirm param`);
    else if (!e.required.includes('confirm')) bad.push(`${name}: confirm not required`);
  }
  eq(bad, []);
});
check('batch is read-only and rejects nested batch', () => {
  // enforced inside run(); assert the declared contract here
  ok(OPS.batch.readOnly === true, 'batch must be readOnly');
  ok(OPS.batch.required.includes('ops'), 'batch.ops must be required');
});

// ════════════════════════════════════════════════════════════════════════════
section('projection semantics (projectFields)');
const bare = [{ id: 1, name: 'a' }, { id: 2, name: 'b' }];

check('REGRESSION: fields "items,count" on a bare array keeps the items', () => {
  const out = mod.projectFields(bare, 'items,count', 'default');
  eq(out.items, bare, 'items were destroyed');
  eq(out.count, 2);
});
check('REGRESSION: fields "items,count" on a wrapped envelope keeps the items', () => {
  const out = mod.projectFields({ total_count: 2, items: bare }, 'items,count', 'default');
  eq(out.items, bare);
  eq(out.count, 2);
});
check('bare item names project per item, envelope count is added', () => {
  eq(mod.projectFields(bare, 'id', 'default'), { items: [{ id: 1 }, { id: 2 }], count: 2 });
});
check('items.count still reaches a per-item field named count', () => {
  eq(mod.projectFields([{ id: 1, count: 7 }], 'items.count', 'default'), { items: [{ count: 7 }], count: 1 });
});
check('count alone is synthesized, not dropped', () => {
  eq(mod.projectFields(bare, 'count', 'default'), { count: 2 });
});
check('strict mode accepts count on a list', () => {
  eq(mod.projectFields(bare, 'items,count', 'strict'), { items: bare, count: 2 });
});
check('strict mode rejects an unknown name and lists keys', () => {
  const msg = throwsWith(() => mod.projectFields(bare, 'bogus_xyz', 'strict'), /matched nothing for: bogus_xyz/, 'strict');
  ok(/Available keys/.test(msg) || /no fields/.test(msg), 'error should name available keys');
});
check('dotted paths build real nesting', () => {
  eq(mod.projectFields({ license: { key: 'mit', spdx_id: 'MIT' } }, 'license.spdx_id'), { license: { spdx_id: 'MIT' } });
});
check('row-wise array projection (labels.name)', () => {
  eq(mod.projectFields([{ labels: [{ name: 'bug', color: 'f00' }] }], 'labels.name'), { items: [{ labels: [{ name: 'bug' }] }], count: 1 });
});
check('two paths into the same object merge instead of resetting', () => {
  const item = { commit: { message: 'm', author: { date: 'd' } } };
  eq(mod.projectFields(item, 'commit.message,commit.author.date'), { commit: { message: 'm', author: { date: 'd' } } });
});
check('null survives projection (GitHub uses null deliberately)', () => {
  eq(mod.projectFields({ a: null }, 'a'), { a: null });
});
check('empty list projects to an empty list without erroring', () => {
  eq(mod.projectFields([], 'items,count', 'strict'), { items: [], count: 0 });
});

// ════════════════════════════════════════════════════════════════════════════
section('response wash');
check('URL templates are dropped, html_url/download_url kept', () => {
  const out = mod.washValue({ html_url: 'h', download_url: 'd', avatar_url: 'a', forks_url: 'f', _links: {}, id: 1 });
  eq(out, { html_url: 'h', download_url: 'd', id: 1 });
});
check('actor objects shrink to login', () => {
  eq(mod.washValue({ user: { login: 'bob', avatar_url: 'x', id: 9 } }), { user: 'bob' });
});
check('repository shrinks to full_name, head/base to ref+sha+label', () => {
  eq(mod.washValue({ repository: { full_name: 'o/r' }, head: { ref: 'main', sha: 's', label: 'o:main' } }),
    { repository: 'o/r', head: { ref: 'main', sha: 's', label: 'o:main' } });
});
check('depth-0 url is kept (entity detection needs it)', () => {
  eq(mod.washValue({ url: 'u', id: 1 }), { url: 'u', id: 1 });
});
check('a caller-addressed scalar survives the wash', () => {
  // fields:"avatar_url" protects that exact key
  eq(mod.washValue({ avatar_url: 'keepme', forks_url: 'drop' }, 0, new Set(['avatar_url'])), { avatar_url: 'keepme' });
});

// ════════════════════════════════════════════════════════════════════════════
section('output contract (finalizeOutput)');
check('always returns integer status + object data', () => {
  const out = mod.finalizeOutput({ status: '200', data: [1, 2] });
  eq(out.status, 200);
  eq(out.data, { items: [1, 2], count: 2 });
});
check('bogus status degrades to 200', () => eq(mod.finalizeOutput({ status: 999, data: {} }).status, 200));
check('null data becomes {value:null}', () => eq(mod.finalizeOutput({ data: null }).data, { value: null }));
check('NaN/Infinity become null (lossless JSON)', () => {
  eq(mod.finalizeOutput({ data: { a: NaN, b: Infinity, c: 1 } }).data, { a: null, b: null, c: 1 });
});
check('undefined keys are omitted, not emitted', () => {
  eq(mod.finalizeOutput({ data: { a: undefined, b: 1 } }).data, { b: 1 });
});
check('cycles do not explode', () => {
  const d = { a: 1 }; d.self = d;
  eq(mod.finalizeOutput({ data: d }).data, { a: 1, self: null });
});
check('renames an endpoint-specific array key to items and keeps total_count', () => {
  const out = mod.finalizeOutput({ data: { total_count: 1, workflow_runs: [{ id: 1 }] } });
  eq(out.data, { total_count: 1, items: [{ id: 1 }], count: 1 });
});
check('leaves an entity that merely CONTAINS an array alone', () => {
  const repo = { full_name: 'o/r', topics: ['x'] };
  eq(mod.finalizeOutput({ data: repo }).data, repo);
});
check('keeps a self-shaped result like download_file {count,files,hint}', () => {
  const d = { count: 1, files: [{ path: 'a' }], hint: 'h' };
  eq(mod.finalizeOutput({ data: d }).data, d);
});
check('pagination is coerced or dropped, never fatal', () => {
  // An unparseable header degrades to "no more pages" rather than failing the call.
  eq(mod.finalizeOutput({ data: {}, pagination: 'garbage' }).pagination, { has_more: false });
  eq(mod.finalizeOutput({ data: {}, pagination: 42 }).pagination, undefined);
  eq(mod.finalizeOutput({ data: {}, pagination: { has_more: true, next_page: 2 } }).pagination, { has_more: true, next_page: 2 });
});

// ════════════════════════════════════════════════════════════════════════════
section('pagination parsing');
check('RFC 5988 next link becomes next_page + next_url', () => {
  const p = mod.parsePagination('<https://api.github.com/repositories/1/issues?page=3&per_page=5>; rel="next", <https://api.github.com/repositories/1/issues?page=1>; rel="prev"');
  eq(p, { has_more: true, next_page: 3, next_url: 'repositories/1/issues?page=3&per_page=5' });
});
check('no link header means no more pages', () => eq(mod.parsePagination(''), { has_more: false }));
check('sanitizePagination accepts a raw header string', () => {
  eq(mod.sanitizePagination('<https://api.github.com/x?page=2>; rel="next"'), { has_more: true, next_page: 2, next_url: 'x?page=2' });
});

// ════════════════════════════════════════════════════════════════════════════
section('user drop/keep');
check('drop removes keys and reports a miss as a note, not an error', () => {
  const r = mod.userFilterFields({ a: 1, b: 2 }, ['a'], undefined);
  eq(r.data, { b: 2 });
  eq(r.notes, []);
  const miss = mod.userFilterFields({ a: 1 }, ['zzz'], undefined);
  ok(miss.notes.length === 1 && /nothing to remove/.test(miss.notes[0]), 'drop miss should be a note');
});
check('keep is assertive: a miss throws', () => {
  throwsWith(() => mod.userFilterFields({ a: 1 }, undefined, ['zzz']), /keep matched nothing/, 'keep');
});
check('keep applies per level; a matched container is descended into', () => {
  // Top level keeps a and b; inside b only c matches, so d is dropped.
  eq(mod.userFilterFields({ a: 1, b: { c: 2, d: 3 } }, undefined, ['a', 'b', 'c']).data, { a: 1, b: { c: 2 } });
});
check('keep cannot reach a child of a dropped parent (documented)', () => {
  throwsWith(() => mod.userFilterFields({ a: 1, b: { c: 2 } }, undefined, ['c']), /keep matched nothing for: c/, 'keep');
});

// ════════════════════════════════════════════════════════════════════════════
section('error classification');
check('bad arguments are the caller\'s fault, not the tool\'s', () => {
  eq(mod.classifyOpError('BAD ARGUMENTS: x').kind, 'BAD ARGUMENTS');
  eq(mod.classifyOpError('op="get_repo" requires: owner, repo (missing: owner).').kind, 'BAD ARGUMENTS');
});
check('404 and NOT FOUND map to a resource miss', () => {
  eq(mod.classifyOpError('GitHub API 404 Not Found for GET repos/a/b').kind, 'NOT FOUND');
  eq(mod.classifyOpError('NOT FOUND: path "x" is not here').kind, 'NOT FOUND');
});
check('rate limit is distinguished from a permission error', () => {
  eq(mod.classifyOpError('GitHub API 403 Forbidden: rate limit exceeded').kind, 'RATE LIMIT');
  eq(mod.classifyOpError('GitHub API 403 Forbidden: Resource not accessible by integration').kind, 'PERMISSION');
});
check('network failures are labelled NETWORK', () => {
  eq(mod.classifyOpError('Network failure reaching api.github.com after 3 attempt(s): TypeError(fetch failed)').kind, 'NETWORK');
});
check('a DNS sinkhole gets its own advice (not "wait for the internet")', () => {
  const r = mod.classifyOpError('Network failure reaching x: Error(ECONNREFUSED). DNS SINKHOLE: "objects.githubusercontent.com" resolves to 127.0.0.1');
  eq(r.kind, 'NETWORK');
  ok(/DNS-level BLOCK/.test(r.advice), 'should say it is a DNS block');
});
check('a JS TypeError is flagged as a TOOL BUG', () => {
  eq(mod.classifyOpError('TypeError: a.b is not a function').kind, 'TOOL BUG');
});

// ════════════════════════════════════════════════════════════════════════════
section('dispatcher (offline paths)');
const call = async (args) => {
  try { return { ok: true, value: await TOOL.execute(args, {}) }; }
  catch (e) { return { ok: false, message: String(e?.message ?? e) }; }
};
await (async () => {
  const noOp = await call({});
  check('a missing op is a BAD ARGUMENTS error', () => {
    ok(!noOp.ok && /BAD ARGUMENTS: op is required/.test(noOp.message), noOp.message);
  });
  const unknown = await call({ op: 'get_repoo', owner: 'a', repo: 'b' });
  check('an unknown op suggests the closest names', () => {
    ok(!unknown.ok && /Unknown op "get_repoo"/.test(unknown.message) && /Did you mean/.test(unknown.message), unknown.message);
  });
  const alias = await call({ op: 'commits' });
  check('an alias resolves to the real op (and reports ITS required params)', () => {
    ok(!alias.ok && /op="list_commits" requires:/.test(alias.message), alias.message);
  });
  const noValue = await call({ op: 'update_project_item_field', project_id: 'PVT_x', item_id: 'PVTI_x', field_id: 'PVTF_x' });
  check('update_project_item_field refuses a call with no value (offline)', () => {
    ok(!noValue.ok && /pass the value for the field type/.test(noValue.message), noValue.message);
  });
  const twoValues = await call({ op: 'update_project_item_field', project_id: 'PVT_x', item_id: 'PVTI_x', field_id: 'PVTF_x', value: 'a', number_value: '1' });
  check('update_project_item_field refuses two value params', () => {
    ok(!twoValues.ok && /exactly one value parameter/.test(twoValues.message), twoValues.message);
  });
  const badProject = await call({ op: 'get_project', project_id: 'not-a-node-id' });
  check('get_project rejects a malformed node id (offline)', () => {
    ok(!badProject.ok && /PVT_/.test(badProject.message), badProject.message);
  });
  const noConfirm = await call({ op: 'delete_project_item', project_id: 'PVT_x', item_id: 'PVTI_x' });
  check('delete_project_item requires confirm', () => {
    ok(!noConfirm.ok && /confirm/.test(noConfirm.message), noConfirm.message);
  });
  // The reported failure: list_commits({branch}) returned the DEFAULT branch with
  // a note nobody read — a 200 that answers a different question. Must be a hard
  // error BEFORE any request (so this assertion works offline).
  const scopeErr = await call({ op: 'list_commits', owner: 'o', repo: 'r', branch: 'dev' });
  check('a scope param the op does not implement is a hard BAD ARGUMENTS (offline)', () => {
    ok(!scopeErr.ok && /has no "branch" parameter/.test(scopeErr.message), scopeErr.message);
    ok(/"sha"/.test(scopeErr.message), 'should name the parameter that WOULD work: ' + scopeErr.message);
  });
  const fieldsAndDetail = await call({ op: 'get_repo', owner: 'o', repo: 'r', fields: 'a', detail: true });
  check('fields + detail is rejected as contradictory', () => {
    ok(!fieldsAndDetail.ok && /mutually exclusive/.test(fieldsAndDetail.message), fieldsAndDetail.message);
  });
})();

// ════════════════════════════════════════════════════════════════════════════
section('scope parameters are never silently ignored');
check('push_files declares expected_head (concurrency guard)', () => {
  ok('expected_head' in OPS.push_files.params, 'expected_head missing');
});
check('list_workflow_artifacts declares run_id', () => {
  ok('run_id' in OPS.list_workflow_artifacts.params, 'run_id missing');
});
check('list_workflow_runs declares head_sha', () => {
  ok('head_sha' in OPS.list_workflow_runs.params, 'head_sha missing');
});
check('the in-tool wait cap leaves headroom under the transport cap', () => {
  ok(mod.MAX_IN_TOOL_WAIT_MS < mod.TOOL_TIMEOUT_MS, 'a wait could be cut off by the transport');
  eq(mod.TOOL_TIMEOUT_MS, 180_000);
  ok(/150000/.test(OPS.wait_workflow_run.params.timeout_ms.description), 'the documented cap must be the reachable one');
});
check('release write surface exists', () => {
  for (const op of ['create_release', 'create_tag', 'upload_release_asset']) ok(op in OPS, `${op} missing`);
  eq(OPS.create_release.required, ['owner', 'repo', 'tag_name']);
  eq(OPS.upload_release_asset.required, ['owner', 'repo', 'release_id', 'name', 'file']);
  ok(OPS.create_release.readOnly === false && OPS.create_tag.readOnly === false && OPS.upload_release_asset.readOnly === false, 'write ops must not be readOnly');
});

section('warnings and response metadata survive the output gate');
check('warnings are passed through at the top level', () => {
  eq(mod.finalizeOutput({ status: 200, data: {}, warnings: ['x', 'y'] }).warnings, ['x', 'y']);
  eq(mod.finalizeOutput({ status: 200, data: {} }).warnings, undefined);
});
check('op=raw headers and redirect url survive', () => {
  const out = mod.finalizeOutput({ status: 200, data: { value: '' }, headers: { 'content-length': '7' }, url: 'https://cdn/x' });
  eq(out.headers, { 'content-length': '7' });
  eq(out.url, 'https://cdn/x');
});
check('a foreign non-scope param still degrades to a warning, not an error', () => {
  const notes = mod.foreignParamsFor('get_repo', { op: 'get_repo', owner: 'a', repo: 'b', limit: 3 });
  ok(notes.length === 1 && /discover-only/.test(notes[0]), JSON.stringify(notes));
});

// ════════════════════════════════════════════════════════════════════════════
section('field-report 2026-11-22 regressions (D:\AI逆向平台)');
const hdrs = (remaining) => ({ status: 403, headers: { get: (k) => ({ 'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 2483) }[k] ?? '') } });

check('REGRESSION: a 403 business rejection with healthy quota is NOT a rate limit', () => {
  // The reported case: rerun_workflow_run on a run that cannot be retried
  // returned "Wait 2483s and retry the SAME call" — a wait that can never help.
  const suffix = mod.rateLimitSuffix(hdrs(4943));
  ok(!/rate limit/.test(suffix), `the suffix must not say "rate limit" when quota is left: ${suffix}`);
  const msg = 'GitHub API 403 Forbidden for POST repos/x/y/actions/runs/1/rerun: {"message":"This workflow run cannot be retried"}' + suffix;
  eq(mod.classifyOpError(msg).kind, 'REJECTED BY GITHUB');
});
check('REGRESSION: a real exhausted quota IS still a rate limit', () => {
  const suffix = mod.rateLimitSuffix(hdrs(0));
  ok(/\[rate limit:/.test(suffix), 'exhaustion must say so');
  eq(mod.classifyOpError('GitHub API 403 Forbidden: {"message":"API rate limit exceeded"}' + suffix).kind, 'RATE LIMIT');
  eq(mod.classifyOpError('GitHub API 403 Forbidden: rate limit exceeded').kind, 'RATE LIMIT');
});
check('REGRESSION: a failed file WRITE is offered other writes, not readers', () => {
  const alts = mod.alternativesFor('create_or_update_file');
  ok(alts.indexOf('commit_file') < alts.indexOf('get_file_contents'), 'writes must come before reads');
  ok(alts.includes('push_files'), 'push_files missing');
  const alts2 = mod.alternativesFor('commit_file');
  ok(alts2[0] === 'push_files', 'commit_file should be offered push_files first');
});
check('REGRESSION: an empty files value is a named-key BAD ARGUMENTS, not EISDIR', () => {
  // files: { services: "" } resolved to the CWD and readFileSync blew up with
  // "EISDIR: illegal operation on a directory, read" — no key name, no hint.
  const run = String(OPS.push_files.run);
  ok(/is empty\. files maps a repo path/.test(run), 'no empty-value guard');
  ok(/use content_map/.test(run), 'the error does not point at content_map');
});
check('REGRESSION: a directory value expands under the repo-path prefix', () => {
  // The first implementation started the walk at "" — files: {"services": dir}
  // landed services/README.md at the repo ROOT and overwrote the real README.
  const run = String(OPS.push_files.run);
  ok(/walk\(resolved, repoPath\)/.test(run), 'walk does not start from the repo-path prefix');
  ok(!/walk\(resolved, ''\)/.test(run), 'the empty-prefix walk is still there');
  ok(/expanded_directories/.test(run), 'the receipt does not report which values were directories');
  ok(readdirSyncImported(), 'readdirSync missing from imports');
});
function readdirSyncImported() {
  return /import \{[^}]*readdirSync[^}]*\} from 'node:fs';/.test(src);
}
check('REGRESSION: content_map refuses a local path before anything is written', () => {
  const run = String(OPS.push_files.run);
  ok(/looksLikeLocalPath/.test(run), 'no path-shape guard in push_files');
  ok(/values are the FILE CONTENTS themselves/.test(run), 'the error does not explain the files/content_map split');
});
check('REGRESSION: Git Data API POSTs are retried (content-addressed = safe)', () => {
  // read the whitelist out of rest() and test the policy, not the transport
  const mm = /IDEMPOTENT_POST = \/(.+?)\/;/.exec(src);
  ok(mm, 'whitelist regex not found in rest()');
  const re = new RegExp(mm[1]);
  ok(re.test('repos/o/r/git/blobs'), 'git/blobs');
  ok(re.test('repos/o/r/git/trees'), 'git/trees');
  ok(re.test('repos/o/r/git/commits'), 'git/commits');
  ok(!re.test('repos/o/r/issues/1/comments'), 'issue comments must stay non-retryable');
  ok(!re.test('repos/o/r/releases'), 'releases must stay non-retryable');
});
check('REGRESSION: a terminal 0-job run is not told to wait', () => {
  const run = String(OPS.get_workflow_failure.run);
  ok(/TERMINAL/.test(run), 'no terminal-run branch');
  ok(/startup_failure/.test(run), 'startup_failure (the classic 0-job failure) is not explained');
  ok(/actions\/permissions/.test(run), 'does not point at the Actions-permissions check');
});
check('REGRESSION: delete_file refuses a DIRECTORY path with an exit, before deleting', () => {
  // The field report: an agent deleted "docs" (a 0-byte FILE created by a path
  // bug) and read the 422 "is a directory" as "delete everything under it",
  // cascading 60+ real files away. The op now probes the path type first.
  const run = String(OPS.delete_file.run);
  ok(/is a DIRECTORY/.test(run), 'no directory refusal in delete_file');
  ok(/GitHub has no one-call recursive delete/.test(run), 'the error does not explain the no-recursive-delete rule');
  ok(/nothing was deleted/.test(run), 'the error does not state that nothing was deleted');
});
check('REGRESSION: delete_file refuses a stale sha with the current one', () => {
  const run = String(OPS.delete_file.run);
  ok(/does not match the current blob/.test(run), 'no sha-mismatch guard');
  ok(/Re-read it with get_file_contents/.test(run), 'no recovery hint in the sha-mismatch error');
});
check('REGRESSION: the delete_file probe is not projected (dir shape must survive)', () => {
  // rest() normalizes a bare array into {items,count}; a `fields` probe consumed
  // the signal and the dir check never fired. The probe must use detail:true.
  const run = String(OPS.delete_file.run);
  ok(/detail: true/.test(run.split('Type-check BEFORE the DELETE')[1].split('const body')[0]), 'probe still projected');
});

check('REGRESSION: get_tree implements the documented summary mode', () => {
  ok('summary' in OPS.get_tree.params, 'summary is not a declared parameter');
  const run = String(OPS.get_tree.run);
  for (const key of ['files', 'directories', 'total_bytes', 'by_extension', 'by_top_level']) {
    ok(run.includes(key), `summary is missing "${key}"`);
  }
});

// ════════════════════════════════════════════════════════════════════════════
section('download resume (HTTP Range)');
// Exercised against a real local HTTP server: downloadToDisk is the unit under
// test, so rest()'s GitHub host allowlist is not in the way.
const { createServer } = await import('node:http');

const BODY = Buffer.alloc(200_000);
for (let i = 0; i < BODY.length; i++) BODY[i] = i % 251;

async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/asset.bin`;
  try { return await fn(url); }
  finally { await new Promise((r) => server.close(r)); }
}
const ETAG = '"v1"';
function rangeAwareHandler(state = { hits: 0, ranges: [] }) {
  return (req, res) => {
    state.hits++;
    if (req.headers.range) state.ranges.push(req.headers.range);
    const range = req.headers.range;
    const ifRange = req.headers['if-range'];
    if (range && (!ifRange || ifRange === ETAG)) {
      const start = Number(/^bytes=(\d+)-$/.exec(range)[1]);
      if (start >= BODY.length) { res.writeHead(416, { 'content-range': `bytes */${BODY.length}` }); res.end(); return; }
      const slice = BODY.subarray(start);
      res.writeHead(206, { 'content-length': slice.length, 'content-range': `bytes ${start}-${BODY.length - 1}/${BODY.length}`, etag: ETAG, 'accept-ranges': 'bytes' });
      res.end(slice);
      return;
    }
    res.writeHead(200, { 'content-length': BODY.length, etag: ETAG, 'accept-ranges': 'bytes' });
    res.end(BODY);
  };
}
function freshDir() { return mkdtempSync(join(tmpdir(), 'dsh-gl-dl-')); }
{
  const dir = freshDir();
  const out = join(dir, 'a.bin');
  const r = await withServer(rangeAwareHandler(), (url) => mod.downloadToDisk({ url, headers: {}, outPath: out, limitBytes: 1e9 }));
  check('clean download: bytes, content and sha256 match', () => {
    eq(r.bytes, BODY.length);
    eq(r.resumedFrom, 0);
    ok(readFileSync(out).equals(BODY), 'file content differs');
    // A checksum is the only way a caller can prove the artifact is intact —
    // "the file exists at the right size" is exactly what a truncated download
    // also satisfies.
    const want = createHash('sha256').update(BODY).digest('hex');
    eq(r.sha256, want, 'sha256');
    ok(!existsSync(`${out}.part`), '.part left behind');
    ok(!existsSync(`${out}.part.meta.json`), 'sidecar left behind');
  });
}
{
  const dir = freshDir();
  const out = join(dir, 'b.bin');
  const resumeAt = 80_000;
  writeFileSync(`${out}.part`, BODY.subarray(0, resumeAt));
  writeFileSync(`${out}.part.meta.json`, JSON.stringify({ url: 'PLACEHOLDER', etag: ETAG, total: BODY.length }));
  const state = { hits: 0, ranges: [] };
  const r = await withServer(rangeAwareHandler(state), async (url) => {
    writeFileSync(`${out}.part.meta.json`, JSON.stringify({ url, etag: ETAG, total: BODY.length }));
    return mod.downloadToDisk({ url, headers: {}, outPath: out, limitBytes: 1e9 });
  });
  check('a matching .part is RESUMED with a Range request', () => {
    eq(r.resumedFrom, resumeAt);
    eq(state.ranges, [`bytes=${resumeAt}-`], 'server did not receive the expected Range');
    ok(readFileSync(out).equals(BODY), 'resumed file content differs');
  });
}
{
  const dir = freshDir();
  const out = join(dir, 'c.bin');
  writeFileSync(`${out}.part`, BODY.subarray(0, 50_000));
  const state = { hits: 0, ranges: [] };
  const r = await withServer((req, res) => {
    state.hits++;
    // Pretend not to understand Range: always 200 + the whole body.
    res.writeHead(200, { 'content-length': BODY.length, etag: ETAG });
    res.end(BODY);
  }, async (url) => {
    writeFileSync(`${out}.part.meta.json`, JSON.stringify({ url, etag: ETAG, total: BODY.length }));
    return mod.downloadToDisk({ url, headers: {}, outPath: out, limitBytes: 1e9 });
  });
  check('a server that ignores Range restarts instead of appending (no corruption)', () => {
    eq(r.resumedFrom, 0, 'should report a restart');
    ok(readFileSync(out).equals(BODY), 'file is corrupted (appended 200 on top of a fragment?)');
    eq(readFileSync(out).length, BODY.length);
  });
}
{
  // A 206 whose ETag differs from the recorded one means the object changed.
  // GitHub's CDN ignores a non-matching If-Range and answers 206 anyway, so the
  // guard has to be client-side.
  const dir = freshDir();
  const out = join(dir, 'h.bin');
  writeFileSync(`${out}.part`, BODY.subarray(0, 100));
  const r = await withServer((req, res) => {
    const range = req.headers.range;
    const start = range ? Number(/^bytes=(\d+)-$/.exec(range)[1]) : 0;
    const slice = BODY.subarray(start);
    res.writeHead(206, {
      'content-length': slice.length,
      'content-range': `bytes ${start}-${BODY.length - 1}/${BODY.length}`,
      etag: '"CHANGED"',
    });
    res.end(slice);
  }, async (url) => {
    writeFileSync(`${out}.part.meta.json`, JSON.stringify({ url, etag: ETAG, total: BODY.length }));
    return mod.downloadToDisk({ url, headers: {}, outPath: out, limitBytes: 1e9 });
  });
  check('a changed ETag on a 206 forces a restart (CDNs ignore If-Range)', () => {
    eq(r.resumedFrom, 0, 'must not report a resume');
    ok(readFileSync(out).equals(BODY), 'stale fragment was appended to a changed object');
  });
}
{
  // A fragment from a DIFFERENT url must never be appended to.
  const dir = freshDir();
  const out = join(dir, 'd.bin');
  writeFileSync(`${out}.part`, Buffer.alloc(1000, 0x41));
  writeFileSync(`${out}.part.meta.json`, JSON.stringify({ url: 'http://elsewhere/x', etag: ETAG, total: BODY.length }));
  const r = await withServer(rangeAwareHandler(), (url) => mod.downloadToDisk({ url, headers: {}, outPath: out, limitBytes: 1e9 }));
  check('a fragment belonging to another URL is discarded, not appended', () => {
    eq(r.resumedFrom, 0);
    ok(readFileSync(out).equals(BODY), 'stale fragment leaked into the result');
  });
}
{
  // Kill the stream mid-body on the first request; the retry must resume.
  const dir = freshDir();
  const out = join(dir, 'e.bin');
  let first = true;
  const state = { hits: 0, ranges: [] };
  const r = await withServer((req, res) => {
    state.hits++;
    if (req.headers.range) state.ranges.push(req.headers.range);
    if (first) {
      first = false;
      res.writeHead(200, { 'content-length': BODY.length, etag: ETAG });
      res.write(BODY.subarray(0, 60_000));            // partial, then die
      setTimeout(() => res.destroy(), 20);
      return;
    }
    rangeAwareHandler(state)(req, res);
  }, (url) => mod.downloadToDisk({ url, headers: {}, outPath: out, limitBytes: 1e9 }));
  check('an interrupted stream is retried and resumed, not restarted', () => {
    ok(r.bytes === BODY.length, `bytes ${r.bytes}`);
    ok(state.ranges.length >= 1, 'the retry should have sent a Range request');
    ok(r.resumedFrom > 0, `resumedFrom should be the retry offset, got ${r.resumedFrom}`);
    ok(readFileSync(out).equals(BODY), 'file content differs after resume');
  });
}
{
  // .part already holds the whole file → 416 → publish it.
  const dir = freshDir();
  const out = join(dir, 'f.bin');
  writeFileSync(`${out}.part`, BODY);
  const r = await withServer(rangeAwareHandler(), async (url) => {
    writeFileSync(`${out}.part.meta.json`, JSON.stringify({ url, etag: ETAG, total: BODY.length }));
    return mod.downloadToDisk({ url, headers: {}, outPath: out, limitBytes: 1e9 });
  });
  check('a complete .part is published via 416 handling', () => {
    ok(readFileSync(out).equals(BODY), 'file content differs');
    ok(!existsSync(`${out}.part`), '.part not cleaned up');
  });
}
{
  const dir = freshDir();
  const out = join(dir, 'g.bin');
  const r = await withServer(rangeAwareHandler(), (url) => mod.downloadToDisk({ url, headers: {}, outPath: out, limitBytes: 1000 }));
  check('exceeding limitBytes reports the resumable partial path', () => {
    eq(r.tooLarge, true);
    ok(r.partialPath.endsWith('.part'), 'partial path missing');
    ok(existsSync(r.partialPath), 'partial file was not kept');
    ok(!existsSync(out), 'final file must not exist for an incomplete download');
  });
}

// ════════════════════════════════════════════════════════════════════════════
// Optional live checks: read-only, one call each, only with a token present.
if (process.env.DSH_GITHUB_LIVE === '1') {
  section('live (read-only)');
  const live = async (args) => {
    try { return await TOOL.execute(args, {}); }
    catch (e) { return { error: String(e?.message ?? e) }; }
  };
  const rl = await live({ op: 'rate_limit' });
  check('rate_limit returns a status', () => eq(rl.status, 200));
  const repo = await live({ op: 'get_repo', owner: 'microsoft', repo: 'vscode' });
  check('get_repo returns the repo', () => eq(repo.data.full_name, 'microsoft/vscode'));
  const file = await live({ op: 'get_file_contents', owner: 'microsoft', repo: 'vscode', path: 'package.json', fields: 'path,size', max_bytes: 200 });
  check('REGRESSION: single-file fields is honoured (the 10-day regression)', () => {
    // Requesting exactly path+size must return exactly those keys, and must NOT
    // leak the three URL templates the old envelope carried.
    eq(Object.keys(file.data).sort(), ['path', 'size'], 'fields should restrict the single-file envelope');
    ok(!('url' in file.data) && !('html_url' in file.data) && !('download_url' in file.data), 'url templates leaked');
  });
  const gists = await live({ op: 'list_gists', per_page: 2 });
  check('REGRESSION: list_gists returns real items, not [{},…]', () => {
    ok(Array.isArray(gists.data.items), 'no items array');
    for (const g of gists.data.items) ok(Object.keys(g).length > 0, 'empty gist object — the projection bug is back');
  });
  const summary = await live({ op: 'get_tree', owner: 'octocat', repo: 'Hello-World', summary: true });
  check('REGRESSION: get_tree summary:true returns aggregates, no rows', () => {
    ok(summary.data?.summary && summary.data.summary.files >= 1, JSON.stringify(summary.data).slice(0, 200));
    ok(!Array.isArray(summary.data.items), 'summary mode must not return rows');
  });
  // git/trees/{branch} answers with the COMMIT sha in its `sha` field; echoing
  // it as tree_sha made the field disagree with git rev-parse HEAD^{tree}.
  const head = await live({ op: 'get_commit', owner: 'octocat', repo: 'Hello-World', sha: 'master', fields: 'sha,commit.tree.sha' });
  check('REGRESSION: tree_sha is the TREE sha, not the commit sha', () => {
    eq(summary.data.tree_sha, head.data?.commit?.tree?.sha, 'tree_sha must be the commit tree');
  });
  try { await live({ op: 'raw', endpoint: 'repos/octocat/Hello-World/actions/runs/99999999999/logs' }); }
  catch (e) {
    const t = String(e.message);
    check('REGRESSION: a run-logs 404 explains itself and does not echo the endpoint', () => {
      ok(/has NO logs yet/.test(t), 'no explanation for a logs 404');
      ok(!/actions\/runs\/\{run_id\}\/logs — Download workflow run logs/.test(t), 'the requested endpoint was echoed back as a suggestion');
    });
  }
  const runs = await live({ op: 'list_workflow_runs', owner: 'microsoft', repo: 'vscode', per_page: 1 });
  check('REGRESSION: list_workflow_runs honours per_page', () => {
    ok(Array.isArray(runs.data.items) && runs.data.items.length <= 1, `per_page ignored: got ${runs.data.items?.length} items`);
  });
}

// ── summary ────────────────────────────────────────────────────────────────
const total = passed + failures.length;
if (failures.length) {
  console.error(`\n✗ ${failures.length}/${total} checks FAILED\n`);
  for (const f of failures) console.error(`  [${f.section}] ${f.name}\n      ${f.message}\n`);
  process.exit(1);
}
console.log(`\n✓ all ${total} checks passed${process.env.DSH_GITHUB_LIVE === '1' ? ' (including live read-only calls)' : ' (offline)'}\n`);
