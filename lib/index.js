// lib/index.js — dsh-github-lite: the whole GitHub surface behind ONE tool.
//
// Architecture
//   ONE injected tool: `github_op`.
//   `op` selects the operation (150+ ops), each with structured parameters.
//   The schema is built ONCE at module load → the prompt-cache prefix is
//   byte-stable across sessions (registering many tools would change it).
//
// Auth: GITHUB_TOKEN from the process env or $DSH_HOME/.env.
//
// Zero bare imports on purpose: `.dsh\plugins` dirs get no peer resolution.
// ctx.tools.register() accepts the plain definition object that defineTool
// would produce, so we build that object by hand.
import { readFileSync, existsSync, writeFileSync, mkdirSync, statSync, rmSync, renameSync, readdirSync } from 'node:fs';
import { join, dirname, resolve as resolvePath } from 'node:path';
import { homedir } from 'node:os';
import { searchEndpoints, suggestEndpoints, catalogSize } from './catalog.js';

const name = 'github-api-ops';
const inject = ['tools'];

const API_BASE = 'https://api.github.com';
const INLINE_LIMIT = 64_000;      // bytes returned inline in data
// Spill-to-disk ceiling. Build artifacts are routinely 50-200MB, so this is
// deliberately generous; the guard stops a runaway multi-GB stream.
const FILE_FALLBACK_LIMIT = Number(process.env.DSH_GITHUB_MAX_FILE_BYTES ?? 500_000_000);
// Every call is cut off by the transport at TOOL_TIMEOUT_MS. Anything that waits
// INSIDE the tool must return before that, or the caller sees a bare
// "tool call timed out" instead of the op's own structured result.
const TOOL_TIMEOUT_MS = 180_000;
const MAX_IN_TOOL_WAIT_MS = TOOL_TIMEOUT_MS - 30_000;

// ── helpers ─────────────────────────────────────────────────────────────────

/**
 * The DSH home directory. `process.env.DSH_HOME` is NOT injected into plugin
 * processes (verified: the host exports DSH_PROFILE/DSH_PROFILE_DIR but not
 * DSH_HOME), so relying on it alone silently disabled every disk-write path —
 * binaries were inlined as base64 and files landed in the CWD (app install dir).
 * Resolve defensively instead:
 *   1. DSH_HOME (if a future host injects it)
 *   2. DSH_PROFILE_DIR → <home>/profiles/<name> → dirname(dirname(...)) = <home>
 *   3. os.homedir()/.dsh (the default layout)
 * undefined only when no candidate exists — callers that MUST write to disk
 * then fail loudly instead of degrading to inline.
 */
let _dshHomeCache;
function dshHome() {
  if (_dshHomeCache !== undefined) return _dshHomeCache || undefined;
  const candidates = [];
  if (process.env.DSH_HOME) candidates.push(process.env.DSH_HOME);
  const pd = process.env.DSH_PROFILE_DIR;
  if (pd) candidates.push(dirname(dirname(pd)));
  try { candidates.push(join(homedir(), '.dsh')); } catch { /* no os */ }
  for (const c of candidates) {
    try { if (c && existsSync(c)) { _dshHomeCache = c; return c; } } catch { /* unreadable */ }
  }
  _dshHomeCache = '';
  return undefined;
}

/**
 * A writable directory under the DSH home for spilled files. Throws instead of
 * falling back to the CWD: writing into the app install dir (or returning a
 * RELATIVE saved_to that resolves nowhere) is worse than failing loudly.
 */
function homeDirForWrites(sub) {
  const home = dshHome();
  if (!home) {
    throw new Error(
      'Cannot write files: no DSH home directory could be resolved (DSH_HOME is unset and ~/.dsh does not exist). '
      + 'Set DSH_HOME, or pass an explicit saveDir / absolute saveTo path.',
    );
  }
  const dir = sub ? join(home, 'storages', 'github-lite', sub) : join(home, 'storages', 'github-lite');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function findToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  const home = dshHome();
  if (home) {
    const envPath = join(home, '.env');
    if (existsSync(envPath)) {
      const m = readFileSync(envPath, 'utf8').match(/^GITHUB_TOKEN=(.+)$/m);
      if (m) return m[1].trim();
    }
  }
  return undefined;
}

/**
 * Normalize any payload to a plain object (DSH's schema DSL has no `json` type).
 * Entity objects (those carrying a `url` key — repos, issues, PRs, users) are
 * returned as-is: injecting items/count into them because one of their fields
 * happens to be an array (repo.topics, issue.labels) produced misleading keys.
 * {items:[...]} envelopes ALWAYS get `count` — the uniform contract says lists
 * live at data.items with data.count, and search responses used to violate it.
 */
function toObjectPayload(payload) {
  if (payload === null || payload === void 0) return { value: null };
  if (Array.isArray(payload)) return { items: payload, count: payload.length };
  if (typeof payload === 'object') {
    if ('url' in payload && !Array.isArray(payload.items)) return payload;
    if (!Array.isArray(payload.items)) {
      const arrKey = Object.keys(payload).find((k) => Array.isArray(payload[k]));
      if (arrKey) return { ...payload, items: payload[arrKey], count: payload[arrKey].length };
    } else if (payload.count === undefined) {
      return { ...payload, count: payload.items.length };
    }
    return payload;
  }
  return { value: payload };
}

/**
 * Rate-limit metadata for a failed response.
 *
 * A 403 is not automatically "your token lacks the scope": GitHub uses 403 for
 * BOTH permission problems and rate limits, and the two need opposite reactions
 * (get a scope vs. wait). Its headers tell them apart and carry the refill time,
 * so put them in the error message — the annotator can then tell the caller
 * exactly how long to wait instead of guessing.
 */
function rateLimitSuffix(response) {
  const code = Number(response?.status);
  if (code !== 403 && code !== 429) return '';
  const h = (k) => (response.headers?.get?.(k) ?? '');
  const parts = [];
  const resource = h('x-ratelimit-resource');
  if (resource) parts.push(`resource=${resource}`);
  const remaining = h('x-ratelimit-remaining');
  if (remaining !== '') parts.push(`remaining=${remaining}`);
  const reset = Number(h('x-ratelimit-reset'));
  if (reset > 0) parts.push(`resets_in=${Math.max(0, reset - Math.floor(Date.now() / 1000))}s`);
  const retryAfter = Number(h('retry-after'));
  if (retryAfter > 0) parts.push(`retry_after=${retryAfter}s`);
  if (!parts.length) return '';
  // "rate limit" is a DIAGNOSIS, not a header name. A 403 with 4943/5000 left is
  // a business rejection ("This workflow run cannot be retried"); labelling its
  // headers as a rate limit made the classifier tell the caller to wait 41
  // minutes for a retry that can never succeed. Reserve that phrase for real
  // exhaustion; otherwise it is just response headers.
  const exhausted = remaining === '0' || retryAfter > 0;
  return exhausted ? ` [rate limit: ${parts.join(' ')}]` : ` [response headers: ${parts.join(' ')}]`;
}

/**
 * Scope a SEARCH query to one repository.
 *
 * GitHub's search syntax owns the `repo:owner/name` qualifier; the tool's
 * `owner`/`repo` params are a convenience that COMPOSES it. The alternative is
 * exactly what the field report hit: the two params were declared by no op, so
 * they were dropped (with a note nobody read) and the search silently ran
 * across ALL of GitHub — 11824 unrelated repositories returned as if the scope
 * had applied.
 */
function scopeSearchQuery(op, query, a) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error(`BAD ARGUMENTS: op="${op}" needs a non-empty query.`);
  const hasOwner = !!(typeof a.owner === 'string' && a.owner.trim());
  const hasRepo = !!(typeof a.repo === 'string' && a.repo.trim());
  if (hasOwner !== hasRepo) {
    throw new Error(`BAD ARGUMENTS: owner and repo must be passed together — they compose the "repo:owner/name" qualifier. Got owner=${hasOwner ? `"${a.owner}"` : '(none)'}, repo=${hasRepo ? `"${a.repo}"` : '(none)'}.`);
  }
  if (!hasOwner) return q;
  const existing = q.match(/\brepo:\S+/i);
  if (existing) {
    throw new Error(`BAD ARGUMENTS: the query already contains "${existing[0]}", and owner/repo would scope it a second time. Drop one of them: either the owner+repo params, or the repo: qualifier inside the query.`);
  }
  return `repo:${a.owner}/${a.repo} ${q}`;
}

/**
 * Attach the facts GitHub's search payload states but never explains.
 *
 * A bare `total_count: 0` reads as "this string is not in that repo" (it may
 * simply be an unindexed repo), and `total_count: 1992294400` reads as a file
 * count (it is an approximate upper bound; GitHub stops serving after 1000 hits).
 */
function searchResultHints(res, { opName, scopedTo }) {
  const d = res?.data;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return res;
  const hints = [];
  const total = Number(d.total_count);
  if (total === 0) {
    hints.push(scopedTo
      ? `0 results inside ${scopedTo} is NOT proof the string is absent: GitHub's code search indexes only DEFAULT branches, excludes forks, and newly created or near-zero-traffic repositories can take days to appear. Verify with get_tree + get_file_contents (batch reads several files in one round trip).`
      : `${opName} found nothing. GitHub search is narrow by design — add a qualifier (repo:, org:, language:, path:, filename:, extension:) or check the spelling; index lag also hides very new repositories.`);
  } else if (Number.isFinite(total) && total > 1_000_000) {
    hints.push(`total_count (${total}) is GitHub's APPROXIMATE upper bound, not a file count — search stops serving results after 1000 hits (keep page*per_page <= 1000). Treat it as "very many" and narrow the query.`);
  }
  if (d.incomplete_results === true) {
    hints.push('incomplete_results: true — GitHub could not finish this query, so counts and pages are partial. Narrow it (add repo:/language:).');
  }
  return hints.length ? { ...res, data: { ...d, _hint: hints.join(' ') } } : res;
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 BYTES (not JS chars — CJK docs
 * are 3 bytes/char, and a char-count cap silently promised 3× more content than
 * it delivered), never splitting a surrogate pair. Returns { text, bytes }.
 */
function truncateToBytes(s, maxBytes) {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return { text: s, bytes: Buffer.byteLength(s, 'utf8') };
  // Binary-search the char cut point whose utf8 length fits; then fix any
  // dangling high surrogate at the boundary.
  let lo = 0, hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= maxBytes) lo = mid; else hi = mid - 1;
  }
  let cut = s.slice(0, lo);
  const code = cut.charCodeAt(cut.length - 1);
  if (code >= 0xD800 && code <= 0xDBFF) cut = cut.slice(0, -1);   // drop lone high surrogate
  return { text: cut, bytes: Buffer.byteLength(cut, 'utf8') };
}

/** Derive a meaningful file name for a spilled response. */
function deriveFileName(endpoint, contentType, saveTo) {
  if (typeof saveTo === 'string' && saveTo.trim()) {
    return saveTo.trim().replace(/[\\/:*?"<>|]/g, '_');
  }
  const cleaned = String(endpoint).replace(/[?#].*$/, '').replace(/[^A-Za-z0-9/_.-]/g, '_');
  const parts = cleaned.split('/').filter(Boolean);
  let base = parts.slice(-2).join('-') || 'response';
  base = base.replace(/\.(tar\.gz|tar|zip|gz|json|txt|md)$/i, '');
  const ext = /tarball($|[?#])/i.test(endpoint) ? '.tar.gz'
    : /zipball($|[?#])/i.test(endpoint) ? '.zip'
    : /\/contents\//i.test(endpoint) ? '.txt'
    : /\.json/i.test(contentType) ? '.json'
    : /\.txt/i.test(contentType) ? '.txt'
    : /\.(md|markdown)/i.test(contentType) ? '.md'
    : '';
  return `${base}${ext}`;
}

/**
 * Resolve one dotted path inside obj; returns {found, value}.
 * Array traversal: "assets.node_id" on {assets:[{node_id:…}]} maps INTO the
 * array, collecting the sub-key across elements. Without it, op defaults like
 * list_issues' labels.name silently dropped the field and user whitelists like
 * assets.node_id false-errored (both caught by the field report).
 */
function resolvePath2(obj, path) {
  const parts = path.split('.');
  let v = obj;
  for (const p of parts) {
    if (Array.isArray(v)) {
      const mapped = v.map((el) => (el !== null && typeof el === 'object' && p in el ? el[p] : undefined)).filter((x) => x !== undefined);
      // Mapping INTO an array that yields nothing means the path is NOT there.
      // Returning {found:true, value:[]} made an absent field look present and
      // empty — e.g. fields:"count" on an empty page produced count:[] instead
      // of a numbered count.
      if (mapped.length === 0) return { found: false, value: undefined };
      v = mapped;
      continue;
    }
    if (v === null || v === undefined || typeof v !== 'object') return { found: false, value: undefined };
    if (!(p in v)) return { found: false, value: undefined };
    v = v[p];
  }
  return { found: true, value: v };
}

/** Set one dotted path inside out, creating intermediate objects. */
function setPath(out, path, value) {
  const parts = path.split('.');
  let v = out;
  for (let i = 0; i < parts.length - 1; i++) {
    if (v[parts[i]] === undefined || typeof v[parts[i]] !== 'object') v[parts[i]] = {};
    v = v[parts[i]];
  }
  v[parts[parts.length - 1]] = value;
}

/**
 * Copy source's `path` into target — ROW-WISE through arrays: "labels.name" on
 * {labels:[{name,color},…]} yields labels:[{name:…},…] (per-element projection),
 * never the column-shaped {name:["bug",…]} a naive resolve+set would build, and
 * never a dropped field. Terminal arrays (parents:[sha,…]) pass raw.
 */
function projectInto(target, path, source) {
  let placed = false;   // did ANY segment land? (key-count growth is wrong: a
                        // second path merging into an existing object/array
                        // leaves the top-level key count unchanged)
  const project = (t, s, segs) => {
    const [p, ...rest] = segs;
    if (!s || typeof s !== 'object' || !(p in s)) return;
    const v = s[p];
    if (rest.length === 0) { t[p] = v; placed = true; return; }   // terminal: raw copy
    if (Array.isArray(v)) {
      // Merge per index into an existing array projection (labels.name THEN
      // labels.color must accumulate, not overwrite).
      const prev = Array.isArray(t[p]) ? t[p] : null;
      let any = false;
      t[p] = v.map((el, idx) => {
        if (el === null || typeof el !== 'object') return prev?.[idx] ?? undefined;
        const o = prev?.[idx] && typeof prev[idx] === 'object' ? { ...prev[idx] } : {};
        const before = Object.keys(o).length;
        project(o, el, rest);
        if (Object.keys(o).length > before || (prev && prev[idx] && typeof prev[idx] === 'object')) any = true;
        return Object.keys(o).length ? o : undefined;
      }).filter((x) => x !== undefined);
      if (any) placed = true;
      return;
    }
    if (v && typeof v === 'object') {
      // Reuse the intermediate object: a later path through the same node
      // (commit.author.date after commit.message) must MERGE, not reset —
      // the reset is what silently erased commit.message from list_commits.
      if (t[p] === undefined || typeof t[p] !== 'object' || Array.isArray(t[p])) t[p] = {};
      const before = Object.keys(t[p]).length;
      project(t[p], v, rest);
      if (Object.keys(t[p]).length > before) placed = true;
      return;
    }
    // primitive mid-path: nothing to project, field dropped (soft) — never shaped wrong
  };
  project(target, source, path.split('.'));
  return placed;
}

/**
 * THE projection — one implementation, one semantic, everywhere.
 *
 * Semantics (all three former behaviours collapse into this):
 * - `fields` is a WHITELIST: only requested paths appear (plus `count` alongside
 *   any projected `items`, to keep the list contract intact).
 * - Dotted paths are REAL paths resolved into nested output
 *   (`license.spdx_id` → `{license:{spdx_id}}`, never a flat "license.spdx_id").
 * - On a list response (top-level array or {items:[...]} envelope), BARE field
 *   names apply per ITEM and envelope-level names (total_count) stay at the top;
 *   `items.x` prefixes are also accepted and stripped. Both spellings work.
 * - mode 'strict' (user requested): a field matching NOTHING is a loud error
 *   listing available keys — never a silent `{}` row.
 * - mode 'default' (op-supplied soft projection): requested-but-absent keys are
 *   simply omitted (the data shape varies across endpoints; an op's default must
 *   not break on real payloads); it also merges the key into per-item defaults
 *   so list responses stay coherent.
 * - `null` values are kept (GitHub uses null deliberately).
 */
function projectFields(data, fields, mode = 'strict') {
  if (typeof fields !== 'string' || !fields.trim()) return data;
  const wanted = fields.split(',').map((s) => s.trim()).filter(Boolean);

  // A LIST ENVELOPE is: a bare array, an `items` key (search endpoints), or one
  // array key accompanied by `total_count`/`count` (list-with-count endpoints:
  // workflow_runs, artifacts, jobs, …). An ENTITY merely CONTAINING arrays
  // (repo.topics, issue.labels, release.assets) is NOT a list — that gate is
  // load-bearing: without it an empty topics[] became an "empty listing".
  // The `count` companion matters because a list op that already projected its
  // own lean default leaves {<array>, count} with total_count gone: without this
  // the second (user) projection mis-read the envelope as a single entity and
  // rejected perfectly valid bare field names (the report's Actions failures).
  const arrKey = !Array.isArray(data) && data && typeof data === 'object'
    ? Object.keys(data).find((k) => Array.isArray(data[k]))
    : undefined;
  const isList = Array.isArray(data) || (!!arrKey && (
    arrKey === 'items' || 'total_count' in data || ('count' in data && Object.keys(data).length <= 4)
  ));
  const listRoot = isList ? (Array.isArray(data) ? data : data[arrKey]) : undefined;
  const bareKey = Array.isArray(data) ? null : (isList ? arrKey : undefined);
  // On a bare array the items live under the implicit key "items" (that is the
  // shape we hand to callers), so "items.name" must be accepted and stripped
  // there too — same spelling on a wrapped or bare list, both work (P0-2a).
  const listPrefix = bareKey ?? 'items';

  // Split into per-item paths and top-level paths.
  const itemPaths = new Set();
  const topPaths = new Set();
  for (const f of wanted) {
    if (f === listPrefix && !bareKey) {
      // bare "items" on a bare array = the whole list, passthrough
      topPaths.add('items');
    } else if (f === listPrefix || f.startsWith(listPrefix + '.')) {
      const sub = f === listPrefix ? null : f.slice(listPrefix.length + 1);
      if (sub) itemPaths.add(sub); else topPaths.add(f);
    } else if (listRoot && (f === 'count' || f === 'total_count')) {
      // ENVELOPE COUNTERS: on any LIST response `count`/`total_count` name the
      // envelope's counter, never a per-item field. A bare array has no counter
      // of its own (`count` is synthesized by finalizeOutput), and on a wrapped
      // envelope the counter sits NEXT TO items. Routing either to itemPaths made
      // every element project down to nothing and return [{},{},…] while still
      // reporting status 200 and the right count: six ops hardcode
      // fields:'items,count' (list_gists / list_notifications / list_deployments /
      // list_repo_assignees / list_repo_milestones / list_repo_autolinks) and all
      // of them silently destroyed their payload. A genuine per-item `count` is
      // still reachable as "items.count" (handled by the branch above).
      topPaths.add(f);
    } else if (Array.isArray(data)) {
      // BARE array: every bare name is an ITEM field. (resolvePath2 now maps
      // INTO arrays, so a top-level lookup would falsely "find" name/path at
      // the envelope — routing them to topPaths leaked the full entries.)
      itemPaths.add(f);
    } else if (listRoot && !resolvePath2(data, f).found) {
      itemPaths.add(f);   // bare name absent at envelope level → per-item
    } else {
      topPaths.add(f);
    }
  }

  const missing = [];

  // ---- pure object / scalar response ----
  if (!listRoot) {
    const out = {};
    for (const f of wanted) {
      if (!projectInto(out, f, data) && mode === 'strict') missing.push(f);
    }
    if (missing.length) throw projectionError(data, missing);
    return out;
  }

  // An empty list projects to an empty list — validate names against nothing
  // and simply echo the envelope; strict mode still reports count:0 honestly.
  if (listRoot.length === 0) {
    const out = {};
    for (const f of topPaths) {
      const r = resolvePath2(data, f);
      if (r.found) setPath(out, f, r.value);
    }
    out[bareKey ?? 'items'] = [];
    if (out.count === undefined) out.count = 0;
    if (mode === 'strict') {
      // Names had nowhere to resolve; that is NOT a miss — total_count>0 with
      // an empty page just means paginate. Do not error.
    }
    return out;
  }

  const out = {};
  for (const f of topPaths) {
    if (bareKey && (f === bareKey || f.startsWith(bareKey + '.'))) continue;
    if (!bareKey && f === 'items') { out.items = data; continue; }   // whole-list passthrough
    if (!projectInto(out, f, data) && mode === 'strict') {
      // `count` is guaranteed present on every list response (it is synthesized
      // from the page length below), so asking for it is never a miss — even
      // though nothing named `count` exists on the envelope to copy from.
      if (!(f === 'count' && listRoot)) missing.push(f);
    }
  }

  if (itemPaths.size === 0) {
    // Wholly-explicit envelope request (e.g. fields:"total_count"): emit the
    // array ONLY when the list itself was asked for. Dumping it regardless broke
    // the strict whitelist — "give me the count" returned every run object.
    if (topPaths.has(listPrefix)) out[bareKey ?? 'items'] = listRoot;
    // A requested counter must actually be present: on a bare array there is no
    // source counter to copy, so synthesize it from the page length (that IS the
    // only honest answer for one page). Without this, fields:"count" alone
    // returned {} — a silent miss dressed as success.
    if (topPaths.has('count') && out.count === undefined) out.count = listRoot.length;
  } else {
    const firstItem = listRoot.find((x) => x !== null && typeof x === 'object');
    if (mode === 'strict' && firstItem) {
      // One probe element validates every requested name: an empty `{}` row for
      // 15 items is exactly the silent destruction we are done with.
      const bad = [...itemPaths].filter((p) => !projectInto({}, p, firstItem));
      if (bad.length) throw projectionError(firstItem, bad);
    }
    const projected = listRoot.map((item) => {
      if (item === null || typeof item !== 'object') return item;
      const o = {};
      for (const f of itemPaths) projectInto(o, f, item);   // ROW-WISE: labels:[{name}] not labels:{name:[…]}
      return o;
    });
    out[bareKey ?? 'items'] = projected;
    if (out.count === undefined) out.count = projected.length;
  }
  if (missing.length) throw projectionError(data, missing);
  return out;
}

/** Find a real dotted path that ends in `name` (2 levels deep max). */
function suggestPathFor(scope, name) {
  const hits = [];
  const walk = (obj, prefix, depth) => {
    if (!obj || typeof obj !== 'object' || depth > 3 || hits.length) return;
    for (const [k, v] of Object.entries(obj)) {
      if (!v || typeof v !== 'object') continue;
      const base = prefix ? `${prefix}.${k}` : k;
      const target = Array.isArray(v) ? (v.find((x) => x && typeof x === 'object') ?? null) : v;
      if (!target || typeof target !== 'object') continue;
      if (name in target) { hits.push(`${base}.${name}`); return; }
      walk(target, base, depth + 1);
    }
  };
  walk(scope, '', 0);
  return hits[0];
}

function projectionError(scopeObj, missingFields) {
  const avail = scopeObj && typeof scopeObj === 'object' && !Array.isArray(scopeObj)
    ? Object.keys(scopeObj).slice(0, 25).join(', ')
    : '(not an object)';
  // Print the CORRECT spelling, not just the shape: "sha" on a branch lives at
  // commit.sha, and the caller cannot guess that from "available keys".
  const hints = [];
  const subKeys = [];
  for (const f of missingFields) {
    const segs = String(f).split('.');
    const leaf = segs.pop();
    // An "items."-style LIST PREFIX on a payload that is a single object is a
    // shape mistake, not a spelling one. The fuzzy leaf search used to answer it
    // with nonsense ("items.id" → 'try "actor.id"'), sending the caller to a
    // nested field that has nothing to do with what they asked for.
    if (segs.length === 1 && segs[0] === 'items' && scopeObj && typeof scopeObj === 'object' && !Array.isArray(scopeObj)) {
      hints.push(leaf in scopeObj
        ? `"${f}" → this response is a single OBJECT, not a list: drop the prefix and use "${leaf}"`
        : `"${f}" → this response is a single OBJECT, not a list: drop the "items." prefix`);
      continue;
    }
    const hit = scopeObj && typeof scopeObj === 'object' ? suggestPathFor(scopeObj, leaf) : undefined;
    if (hit) hints.push(`"${f}" → try "${hit}"`);
    // If the miss is under a container (assets.size), name the keys that
    // container actually has — "Available keys: … assets" alone is useless.
    if (segs.length) {
      let cur = scopeObj;
      for (const s of segs) {
        if (!cur || typeof cur !== 'object') { cur = undefined; break; }
        cur = cur[s];
      }
      const elem = Array.isArray(cur) ? cur.find((x) => x && typeof x === 'object') : cur;
      if (elem && typeof elem === 'object') {
        subKeys.push(`"${segs.join('.')}[…]" has: ${Object.keys(elem).slice(0, 18).join(', ')}`);
      }
    }
  }
  throw new Error(
    `fields projection matched nothing for: ${missingFields.join(', ')}.`
    + (hints.length ? ` ${hints.join('; ')}.` : '')
    + (subKeys.length ? ` ${subKeys.join('; ')}.` : '')
    + ` Available keys here: ${avail}.`
    + ` Bare names are per-item fields; dotted paths are real paths (e.g. "commit.sha", "assets.name").`,
  );
}

/**
 * Parse a 1-based inclusive line range: "105-250", "105", "105-" (to the end).
 * Returns null for anything unparseable so the caller can say so out loud —
 * a typo must never be treated as "no lines requested".
 */
function parseLineRange(spec) {
  const s = String(spec).trim();
  const m = /^(\d+)\s*(?:-\s*(\d*))?$/.exec(s);
  if (!m) return null;
  const from = Number(m[1]);
  if (!Number.isFinite(from) || from < 1) return null;
  const hasDash = m[0].includes('-');
  const toRaw = m[2];
  if (!hasDash) return { from, to: from };              // "105" = one line
  if (toRaw === '' || toRaw === undefined) return { from, to: Infinity };  // "105-"
  const to = Number(toRaw);
  if (!Number.isFinite(to) || to < from) return null;
  return { from, to };
}

/**
 * Slice `text` to a 1-based inclusive line range, then cap the result at
 * `maxBytes` on a LINE boundary (never mid-word — that is what the byte window
 * did and it read like corruption: "s, its open folders…" was `files` cut in two).
 *
 * Reports total_lines and, when the range stopped short, next_line, so the
 * caller pages by line the way it already pages by byte.
 */
function windowByLines(text, spec, maxBytes) {
  const range = parseLineRange(spec);
  if (!range) {
    throw new Error(`BAD ARGUMENTS: lines "${spec}" is not a line range. Use "105", "105-250" or "105-".`);
  }
  const lines = text.split('\n');
  const totalLines = lines.length;
  const start = Math.min(range.from, totalLines + 1);          // past the end → empty window
  const end = Math.min(range.to, totalLines);                  // inclusive
  const picked = start > end ? [] : lines.slice(start - 1, end);

  let body = picked.join('\n');
  let lastLine = picked.length ? start + picked.length - 1 : start - 1;
  const cap = Math.max(1, Number(maxBytes ?? 64000));
  if (Buffer.byteLength(body, 'utf8') > cap) {
    // A SINGLE line longer than the cap has no line boundary to cut at, so it is
    // cut by bytes and flagged — checked FIRST, because the whole-lines loop
    // below can only stop after it has kept one line (its `kept.length` guard
    // exists to avoid returning nothing, which would let an overlong first line
    // through untouched).
    const firstSize = Buffer.byteLength(picked[0] ?? '', 'utf8');
    if (picked.length === 1 || firstSize > cap) {
      const one = Buffer.from(picked[0], 'utf8').subarray(0, cap).toString('utf8').replace(/\uFFFD$/, '');
      return {
        content: one, total_lines: totalLines, lines: `${start}-${start}`,
        line_truncated: true, offset: 0, total_bytes: Buffer.byteLength(text, 'utf8'),
        _truncated: true, _original_bytes: Buffer.byteLength(text, 'utf8'),
        _hint: `Line ${start} alone is longer than ${cap}B; it was cut mid-line. Raise max_bytes for the whole line.`,
      };
    }
    // Otherwise fill whole lines only, so a truncated window still ends at a
    // line break instead of mid-word.
    let used = 0;
    const kept = [];
    for (const line of picked) {
      const size = Buffer.byteLength(line, 'utf8') + (kept.length ? 1 : 0);
      if (used + size > cap) break;
      kept.push(line);
      used += size;
    }
    body = kept.join('\n');
    lastLine = start + kept.length - 1;
  }

  const out = {
    content: body,
    total_lines: totalLines,
    lines: picked.length ? `${start}-${lastLine}` : `${start}-${start - 1}`,
    offset: 0,
    total_bytes: Buffer.byteLength(text, 'utf8'),
  };
  const more = lastLine < end || end === Infinity && lastLine < totalLines;
  if (lastLine < totalLines) {
    out.next_line = lastLine + 1;
    out._truncated = true;
    out._original_bytes = Buffer.byteLength(text, 'utf8');
    out._hint = `Lines ${out.lines} of ${totalLines} (${Buffer.byteLength(body, 'utf8')}B). `
      + (more ? `Read on with lines:"${lastLine + 1}-".` : '');
  }
  return out;
}

/**
 * Default (soft) projection for list items when the user did not pass fields:
 * keep only keys present on a sample item, nested via dot paths. Returns the
 * input untouched when nothing matches, so an endpoint shape change can never
 * silently erase a listing.
 */
function defaultProjectItems(arr, keys) {
  if (!Array.isArray(arr) || arr.length === 0) return arr;
  const sample = arr.find((x) => x !== null && typeof x === 'object');
  if (!sample) return arr;
  const hit = keys.filter((k) => resolvePath2(sample, k).found);
  if (hit.length === 0) return arr;
  return arr.map((item) => {
    if (item === null || typeof item !== 'object') return item;
    const o = {};
    for (const k of hit) {
      const r = resolvePath2(item, k);
      if (r.found) setPath(o, k, r.value);
    }
    return o;
  });
}


// ── response wash ───────────────────────────────────────────────────────────
//
// GitHub JSON responses carry a lot of dead weight for an agent: URL templates
// on every entity, avatar URLs, permission blocks, reaction summaries, full
// nested user/repo objects. The wash strips the known noise so a single repo
// read stops costing thousands of tokens. Opt-outs: detail:true (verbatim),
// keep:[...] (whitelist), drop:[...] (extend the blacklist). `fields` implies
// an exact request and skips the default wash.

const WASH_DROP_KEYS = new Set([
  '_links', 'gravatar_id', 'temp_clone_token', 'custom_properties',
  'permissions', 'score', 'performed_via_github_app',
  'issue_dependencies_summary', 'sub_issues_summary', 'pinned_comment',
  'active_lock_reason', 'reactions',
]);
const WASH_KEEP_URLS = new Set(['html_url', 'download_url', 'browser_download_url', 'archive_download_url']);
// Objects that are pure actor identities — login is all an agent needs.
// (node_id is deliberately NOT dropped anywhere: set_issue_fields and friends
// read it straight out of washed list responses.)
const SHRINK_TO_LOGIN = new Set(['owner', 'user', 'creator', 'assignee', 'author', 'committer', 'organization', 'uploader', 'merged_by', 'closed_by', 'requested_uploader']);

function matchesPattern(key, patterns) {
  return patterns.some((p) => (p.endsWith('*') ? key.startsWith(p.slice(0, -1)) : key === p));
}

function washValue(value, depth = 0, protect = null) {
  if (Array.isArray(value)) return value.map((v) => washValue(v, depth, protect));
  if (value === null || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    // `protect` holds every path SEGMENT the caller named in `fields`:
    //   • addressed scalar  → survive cleaning (fields:"avatar_url" keeps it)
    //   • addressed container → keep its SHAPE (fields:"author.login" must still
    //     yield author:{login}, not the shrunk string), but clean inside it
    // Everything else obeys the standard noise rules — projection and wash
    // compose instead of cancelling each other out.
    const isScalar = v === null || typeof v !== 'object';
    const addressed = !!protect && protect.has(k);
    const protectedLeaf = addressed && isScalar;
    if (!protectedLeaf) {
      if (WASH_DROP_KEYS.has(k)) continue;
      if (/_url$/.test(k) && !WASH_KEEP_URLS.has(k)) continue;
      // Nested entities' bare `url` (release assets etc.) is api-glue the agent
      // never uses. At depth 0 it is KEPT: entity detection needs it.
      if (k === 'url' && depth > 0) continue;
    }
    // Shrink known heavyweight nested objects to their useful identity — unless
    // the caller explicitly addressed that object's interior.
    if (!protectedLeaf && !addressed && v && typeof v === 'object' && !Array.isArray(v)) {
      if (SHRINK_TO_LOGIN.has(k) && typeof v.login === 'string') { out[k] = v.login; continue; }
      if ((k === 'repository' || k === 'repo') && typeof v.full_name === 'string') { out[k] = v.full_name; continue; }
      if ((k === 'head' || k === 'base') && typeof v === 'object') {
        out[k] = { ref: v.ref, sha: v.sha, label: v.label };
        continue;
      }
    }
    out[k] = washValue(v, depth + 1, protect);
  }
  return out;
}

// NOTE: user drop/keep are NOT handled here — they run once at the tool exit
// (userFilterFields in shell-tool execute) over the FINAL data, so every one of
// the 160 ops honors them identically. Handling them here too would double-
// apply and turn a legitimate drop into a false "matched nothing" error.
function washResponse(data, { detail, hasFields }) {
  if (detail) return data;
  if (hasFields) return data;               // projection path re-washes explicitly
  return washValue(data);
}

/**
 * Wash a PROJECTED result without defeating the projection.
 *
 * `fields` used to skip the wash entirely ("you asked, you get exactly it"),
 * which made it a NEGATIVE optimisation: asking for `assets` returned every
 * asset's full uploader block (avatar_url, followers_url, …) — more noise than
 * not projecting at all. Projection and cleaning are orthogonal, so:
 *   - project from the RAW response first (nothing requested can go missing)
 *   - then strip noise, EXCEPT keys the caller named as a terminal scalar
 *     (`fields:"avatar_url"` still yields avatar_url; `fields:"assets"` yields a
 *     cleaned array because the request targeted the container, not a key).
 */
function washKeepRequested(value, keepScalars) {
  // One implementation: the standard wash, with the caller's terminal scalars protected.
  return washValue(value, 0, keepScalars);
}

/**
 * Narrow ARRAY-valued fields (release.assets, job lists…) to lean sub-columns,
 * using the SAME resolver and loud-miss contract as the main projection.
 * Applies to a single object's array fields OR to every entity inside an
 * {items:[...]} envelope / bare array — the releases case ships as an envelope.
 * Called only for op defaults (soft): a user's explicit fields is the
 * whitelist — exactly what they asked for, untrimmed.
 * - "assets.id" style keys collapse into assets:[{id}]
 * - a bare array key ("assets") shrinks to DEFAULT_ARRAY_COLS
 * - unknown names on ALL candidates missing → BAD ARGUMENTS
 */
// `digest` (a 71-char sha256 per asset) is NOT in the default: for "what's in
// this release / which version should I take" it is pure noise, and yt-dlp-sized
// releases ship 100+ assets. It is one `fields:"assets.digest"` away when a
// download actually needs verifying.
const DEFAULT_ARRAY_COLS = ['id', 'name', 'size', 'download_count', 'browser_download_url'];

function projectArraysOn(entity, list) {
  if (!entity || typeof entity !== 'object' || Array.isArray(entity)) return { out: entity, hitAny: false };
  const arrayKeys = Object.keys(entity).filter((k) => Array.isArray(entity[k]));
  const groups = {};
  const missed = [];
  for (const f of list) {
    const dot = f.indexOf('.');
    if (dot > 0) {
      const head = f.slice(0, dot), sub = f.slice(dot + 1);
      if (arrayKeys.includes(head)) (groups[head] ??= new Set()).add(sub);
      else missed.push(f);
    } else if (arrayKeys.includes(f)) groups[f] = 'DEFAULT';
    else missed.push(f);
  }
  if (missed.length === list.length) return { out: entity, hitAny: false, missed };
  const out = { ...entity };
  for (const [k, spec] of Object.entries(groups)) {
    const want = spec === 'DEFAULT' ? DEFAULT_ARRAY_COLS : [...spec];
    out[k] = entity[k].map((item) => {
      if (item === null || typeof item !== 'object') return item;
      const o = {};
      for (const w of want) {
        const r = resolvePath2(item, w);
        if (r.found) setPath(o, w, r.value);
      }
      return o;
    });
  }
  return { out, hitAny: true };
}

function projectArrays(data, list) {
  // OP-DEFAULT shrink — soft by contract. It runs only when the caller gave no
  // fields/detail, and must NEVER break on real data: a repo with no releases,
  // an empty items page, an endpoint variant without assets — all pass through
  // untouched. A user's explicit fields errors on a miss (projectFields strict);
  // that is the loud path. Silence here is correctness, not a bug.
  if (Array.isArray(data)) {
    if (data.length === 0) return data;
    return data.map((e) => projectArraysOn(e, list).out);
  }
  if (data && typeof data === 'object' && Array.isArray(data.items)) {
    if (data.items.length === 0) return data;
    return { ...data, items: data.items.map((e) => projectArraysOn(e, list).out) };
  }
  return projectArraysOn(data, list).out;
}

/**
 * USER drop/keep, applied at the tool exit on the final data — one path for all
 * 160 ops (named ops never forward these params to rest(), so applying them
 * there silently missed every non-raw op; the field report's P1 no-op).
 *
 * Asymmetric honesty, matching what the two verbs MEAN:
 * - `drop`  = subtract: idempotent. A pattern that matches nothing is already
 *   satisfied (the key is absent, possibly because the op's default projection
 *   removed it) → never blocks the call, but is reported in `notes` so a typo
 *   is still visible. Erroring here rejected perfectly valid calls.
 * - `keep`  = select: assertive. A pattern that matches nothing means the
 *   requested whitelist produced nothing → loud BAD ARGUMENTS.
 */
function userFilterFields(data, drop, keep) {
  const dropList = Array.isArray(drop) ? drop.map(String).filter(Boolean) : [];
  const keepList = Array.isArray(keep) ? keep.map(String).filter(Boolean) : [];
  if (!dropList.length && !keepList.length) return { data, notes: [] };
  const hit = new Set();
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== 'object') return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (keepList.length && !matchesPattern(k, keepList)) continue;
      if (!keepList.length && matchesPattern(k, dropList)) { hit.add(k); continue; }
      if (keepList.length) hit.add(k);
      out[k] = walk(v);
    }
    return out;
  };
  const result = walk(data);
  const touched = (p) => hit.has(p) || (p.endsWith('*') && [...hit].some((h) => matchesPattern(h, [p])));
  const missed = (keepList.length ? keepList : dropList).filter((p) => !touched(p));
  if (!missed.length) return { data: result, notes: [] };
  const sample = Array.isArray(data) ? data[0]
    : (data && typeof data === 'object' && Array.isArray(data.items) ? data.items[0] : data);
  const avail = sample && typeof sample === 'object' && !Array.isArray(sample)
    ? Object.keys(sample).slice(0, 20).join(', ')
    : data && typeof data === 'object' ? Object.keys(data).slice(0, 20).join(', ') : '(none)';
  if (keepList.length) {
    throw new Error(`BAD ARGUMENTS: keep matched nothing for: ${missed.join(', ')}. Visible keys: ${avail}.`);
  }
  return {
    data: result,
    notes: [`drop: nothing to remove for ${missed.map((m) => `"${m}"`).join(', ')} — already absent (visible keys: ${avail}). That is fine; drop is subtractive.`],
  };
}

// ── GraphQL connection → the SAME list envelope as REST ─────────────────────
// GraphQL returns {data:{<a>:{<b>:{totalCount,pageInfo,nodes}}}}. Hoisting it to
// {items,count,total_count,page_info} means "always read data.items" holds for
// GraphQL list ops too (before: only data.data.user.issues.nodes worked).
function connectionToEnvelope(conn) {
  const nodes = Array.isArray(conn?.nodes) ? conn.nodes : [];
  return {
    items: nodes,
    count: nodes.length,
    ...(Number.isInteger(conn?.totalCount) ? { total_count: conn.totalCount } : {}),
    ...(conn?.pageInfo ? { page_info: conn.pageInfo } : {}),
  };
}

function fromGraphqlConnection(res, segs) {
  let cur = res?.data?.data;
  for (const s of segs) cur = cur?.[s];
  const conn = cur;
  const out = { ...res, data: connectionToEnvelope(conn) };
  if (conn?.pageInfo?.hasNextPage) out.pagination = { has_more: true, next_cursor: conn.pageInfo.endCursor };
  else out.pagination = { has_more: false };
  return out;
}

// ── pagination ──────────────────────────────────────────────────────────────

/**
 * Per-op field budget (bytes). The hard 64KB inline ceiling exists to stop a
 * single result flooding the model's context — but a whole release tarball's
 * asset array must NEVER be trimmed away: download ops list assets precisely to
 * hand back a download URL, and silently dropping it is the "200 but empty
 * inside" failure mode. Release ops therefore get the full response budget.
 */
const FIELD_BUDGETS = {
  assets: 256 * 1024,        // yt-dlp releases ship 100+ assets; each ≤ ~400 bytes washed
  artifacts: 128 * 1024,
  files: 128 * 1024,
};

function trimEnvelope(data, budget, budgetBytes) {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const [key, cap] of Object.entries(budget)) {
      if (!Array.isArray(data[key]) || data[key].length === 0) continue;
      let total = 0, n = 0;
      for (const el of data[key]) {
        total += JSON.stringify(el).length;
        if (total > cap) break;
        n++;
      }
      if (n < data[key].length) {
        data = { ...data, [key]: data[key].slice(0, Math.max(n, 1)), _truncated: true, _original_bytes: budgetBytes, _hint: `Kept first ${Math.max(n, 1)} of ${data[key].length} ${key} to fit their ${cap}-byte budget.` };
      }
    }
  }
  return data;
}

/**
 * The response headers worth handing back to a caller.
 *
 * Needed for op=raw: the artifact/release-asset endpoints answer 302 to a signed
 * CDN URL, and `fetch` follows that redirect transparently — so without the final
 * `url` + `location` there is NO way to hand a large binary to an external
 * resumable downloader. `content-length`/`accept-ranges` are what tell you
 * whether a resume is even possible before you start.
 */
function responseHeaders(response) {
  const want = [
    'location', 'content-length', 'content-type', 'content-encoding', 'etag',
    'last-modified', 'accept-ranges', 'content-range', 'cache-control',
    'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'retry-after',
  ];
  const out = {};
  for (const k of want) {
    const v = response.headers?.get?.(k);
    if (v !== null && v !== undefined && v !== '') out[k] = v;
  }
  return out;
}

/** Attach the raw-response metadata (headers + final URL) when it was requested. */
function withResponseMeta(result, response, requestedUrl, exposeHeaders) {
  if (!exposeHeaders) return result;
  const headers = responseHeaders(response);
  const redirect = response.url && response.url !== requestedUrl ? { url: response.url } : {};
  return {
    ...result,
    ...(Object.keys(headers).length ? { headers } : {}),
    ...redirect,
  };
}

/** Parse an RFC 5988 Link header into a structured, model-usable shape. */
function parsePagination(link) {
  if (!link) return { has_more: false };
  const rels = {};
  for (const m of link.matchAll(/<([^>]+)>;\s*rel="([^"]+)"/g)) rels[m[2]] = m[1];
  if (!rels.next) return { has_more: false };
  let nextPage;
  let nextPath = rels.next;
  try {
    const u = new URL(rels.next);
    nextPage = Number(u.searchParams.get('page') ?? undefined) || undefined;
    nextPath = u.pathname.replace(/^\//, '') + (u.search || '');
  } catch { /* keep raw */ }
  // Omit absent keys: the output schema is lossless-JSON validated, and an
  // explicit undefined would fail it.
  const out = { has_more: true };
  if (nextPage !== undefined) out.next_page = nextPage;
  if (nextPath) out.next_url = nextPath;
  return out;
}

// ── output hygiene (degrade, never hard-fail) ───────────────────────────────
//
// Principle: DECORATIVE fields must never break a call. `pagination` is an
// enhancement — losing it costs the model a page hint, but a thrown error costs
// it the whole operation AND makes it distrust the entire tool (which is
// exactly how a schema bug once pushed a model to abandon github_op for shell
// git). So every optional envelope field is sanitised on the way out: if its
// value is not the declared shape, it is DROPPED (or degraded) rather than
// allowed to violate the output contract.
//
// `status` and `data` are REQUIRED and are never dropped — a call that cannot
// produce them is genuinely broken and must throw.

/** Coerce pagination to its declared shape, or drop it entirely. */
function sanitizePagination(p) {
  if (p === null || p === undefined) return undefined;
  // Tolerate a raw Link header string: parse it instead of leaking the string
  // into a field the schema declares as an object.
  if (typeof p === 'string') {
    try { return sanitizePagination(parsePagination(p)); } catch { return undefined; }
  }
  if (typeof p !== 'object' || Array.isArray(p)) return undefined;
  const out = { has_more: p.has_more === true };
  if (Number.isInteger(p.next_page)) out.next_page = p.next_page;
  if (typeof p.next_url === 'string' && p.next_url) out.next_url = p.next_url;
  if (typeof p.header === 'string' && p.header) out.header = p.header;
  // has_more is the one required member; anything else is optional.
  return out;
}

/**
 * Strip a payload down to lossless JSON (no undefined, no functions, no
 * cycles). The host rejects `undefined` anywhere in the output.
 */
function toLosslessJson(value, seen = new WeakSet()) {
  if (value === null) return null;
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') {
    // NaN / Infinity are not JSON — coerce to null so one bad number cannot
    // fail the entire response.
    if (t === 'number' && !Number.isFinite(value)) return null;
    return value;
  }
  if (t === 'bigint') return Number(value);
  if (t !== 'object') return undefined;          // functions, symbols, undefined
  if (seen.has(value)) return null;              // cycle guard
  seen.add(value);
  if (Array.isArray(value)) {
    const arr = [];
    for (const v of value) {
      const clean = toLosslessJson(v, seen);
      if (clean !== undefined) arr.push(clean);
    }
    seen.delete(value);
    return arr;
  }
  if (value instanceof Date) { seen.delete(value); return value.toISOString(); }
  if (value instanceof Uint8Array) { seen.delete(value); return Array.from(value); }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const clean = toLosslessJson(v, seen);
    if (clean !== undefined) out[k] = clean;     // omit absent, never emit undefined
  }
  seen.delete(value);
  return out;
}

/**
 * Final gate before the value leaves the tool. Guarantees the envelope matches
 * the declared output schema so the host never rejects it:
 *   { status: integer, data: object, pagination?: object, _original_bytes?: integer }
 * Degrades optional fields; only a missing status/data is fatal.
 */
function finalizeOutput(result) {
  const raw = result && typeof result === 'object' ? result : { data: result };
  const out = {};

  // status — required. Coerce to an integer, defaulting to 200.
  const status = Number(raw.status);
  out.status = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 200;

  // data — required, must be a plain object.
  let data = raw.data;
  if (data === undefined || data === null) data = { value: null };
  if (typeof data !== 'object' || Array.isArray(data)) data = toObjectPayload(data);
  // UNIFORM LIST CONTRACT: every list response is readable at data.items +
  // data.count, whatever the endpoint called its array (workflow_runs,
  // artifacts, jobs, environments, runners, variables…). The endpoint's own key
  // is RENAMED to `items` below (this is a rename, not a copy: `workflow_runs`
  // does not survive) — `count`/`total_count` and `page_info` are preserved, so
  // nothing but the array's name is lost, and a caller that follows "always read
  // data.items" is never wrong. Entities that merely CONTAIN arrays
  // (repo.topics, issue.labels, release.assets) are left alone: a list envelope
  // is one array key PLUS total_count/count, or `items` itself.
  if (data && typeof data === 'object' && !Array.isArray(data) && !Array.isArray(data.items)) {
    const arrKeys = Object.keys(data).filter((k) => Array.isArray(data[k]));
    if (arrKeys.length === 1) {
      const k = arrKeys[0];
      // Only a PURE envelope qualifies: the array plus counters, nothing else.
      // Ancillary payload keys mean the op shaped its own documented result
      // (download_file's {count, files, hint} must stay `files`).
      const extras = Object.keys(data).filter((x) => x !== k);
      const ENVELOPE_EXTRAS = new Set(['count', 'total_count', 'incomplete_results', 'page_info', 'pagination']);
      const pureEnvelope = extras.every((x) => ENVELOPE_EXTRAS.has(x));
      if (pureEnvelope && (k === 'items' || 'total_count' in data || 'count' in data)) {
        const arr = data[k];
        const { [k]: _drop, ...rest } = data;
        data = { ...rest, items: arr, count: Number.isInteger(data.count) ? data.count : arr.length };
      }
    }
  }
  const cleanData = toLosslessJson(data);
  out.data = cleanData && typeof cleanData === 'object' && !Array.isArray(cleanData)
    ? cleanData
    : { value: cleanData ?? null };

  // pagination — optional decoration. Degrade or drop, never fail.
  const pag = sanitizePagination(raw.pagination);
  if (pag !== undefined) out.pagination = pag;

  // _original_bytes — optional integer.
  if (Number.isInteger(raw._original_bytes)) out._original_bytes = raw._original_bytes;

  // Response metadata for op=raw (headers + redirect target). Optional: a
  // payload without them must not grow empty objects.
  if (raw.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers)) {
    const h = toLosslessJson(raw.headers);
    if (h && Object.keys(h).length) out.headers = h;
  }
  if (typeof raw.url === 'string' && raw.url) out.url = raw.url;

  // warnings — optional, always an array of strings.
  if (Array.isArray(raw.warnings) && raw.warnings.length) out.warnings = raw.warnings.map(String);

  return out;
}

// ── the two network layers ──────────────────────────────────────────────────

/**
 * Is a DNS filter blackholing one of GitHub's hosts?
 *
 * A blocked domain is usually answered with 127.0.0.1 / ::1 / 0.0.0.0, which
 * makes the TCP connect REFUSED — indistinguishable from "api.github.com is
 * down" unless the names are resolved. Release/archive/artifact DOWNLOADS are
 * redirected to *.githubusercontent.com, so the refused hop is often a host the
 * caller never named: everything else keeps working and only that call fails.
 * Runs only on a connect failure, never on the happy path.
 */
async function describeDnsSinkhole(requestUrl) {
  try {
    const { lookup } = await import('node:dns/promises');
    const asked = (() => { try { return new URL(requestUrl).hostname; } catch { return ''; } })();
    const hosts = [...new Set([
      asked,
      'api.github.com',
      'release-assets.githubusercontent.com',
      'objects.githubusercontent.com',
      'codeload.github.com',
      'uploads.github.com',
    ].filter(Boolean))];
    const addrsOf = async (h) => {
      try {
        const rows = await Promise.race([
          lookup(h, { all: true }),
          new Promise((r) => setTimeout(() => r([]), 1500)),
        ]);
        return (rows ?? []).map((r) => r.address);
      } catch { return []; }
    };
    const table = [];
    for (const h of hosts) table.push({ host: h, addrs: await addrsOf(h) });
    const isSink = (ip) => ip === '127.0.0.1' || ip === '::1' || ip === '0.0.0.0' || ip === '::';
    const sink = table.find((r) => r.addrs.some(isSink));
    if (!sink) return '';
    const api = table.find((r) => r.host === 'api.github.com');
    return `\nDNS SINKHOLE: "${sink.host}" resolves to ${sink.addrs.join(', ')} — a DNS filter/blocklist (Clash/AdGuard/router DNS) is refusing that host, so the connect is rejected while the rest of the internet is fine`
      + (api?.addrs.length ? ` (api.github.com itself resolves normally: ${api.addrs.join(', ')}).` : '.')
      + ' Release/archive/artifact downloads are REDIRECTED to *.githubusercontent.com, which is why only this call breaks. Fix: allow *.githubusercontent.com in the filter, or add a hosts entry pointing at a real CDN IP.';
  } catch { return ''; }
}

/** SHA-256 of a file on disk, streamed (never loads the file into memory). */
async function sha256OfFile(path) {
  const { createHash } = await import('node:crypto');
  const { createReadStream } = await import('node:fs');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Stream a binary response to disk, resuming across attempts AND across calls.
 *
 * Why: release assets, artifacts and raw files are routinely 50-200MB. Before
 * this, every interruption threw away everything already transferred (`open(w)`
 * truncates on each attempt), and — worse — the partial file sat at the FINAL
 * path, indistinguishable from a complete download.
 *
 * GitHub serves those hosts with `Accept-Ranges: bytes`, so a transfer that dies
 * at 180/200MB can continue. The archive endpoints (codeload) build the tarball
 * on the fly and ignore Range; those fall back to a full restart automatically.
 *
 * Rules that make resuming safe:
 *   - bytes land in `<outPath>.part`; the final name appears only via an atomic
 *     rename AFTER the byte count is verified, so a killed download can never
 *     masquerade as a finished file;
 *   - a sidecar `<outPath>.part.meta.json` remembers the URL + ETag. Resume only
 *     happens when the URL matches, and `If-Range` makes the SERVER confirm the
 *     entity is unchanged (it answers 200 + the full body when it is not);
 *   - a 200 in reply to a Range request means "no resume here" → truncate and
 *     restart, never append;
 *   - 416 means the partial file is already at/over the end → publish it if it
 *     matches the total, otherwise restart;
 *   - Content-Range / Content-Length totals are enforced before publishing.
 *
 * Returns { bytes, sha256, resumedFrom } on success — `resumedFrom` is the offset the
 * SUCCESSFUL transfer started at (0 when the server forced a full restart) —
 * or { tooLarge, bytes, partialPath }.
 */
async function downloadToDisk({ url, headers, signal, outPath, limitBytes, firstResponse, allowResume = true }) {
  const partPath = `${outPath}.part`;
  const metaPath = `${outPath}.part.meta.json`;
  const drop = (p) => { try { rmSync(p, { force: true }); } catch { /* best effort */ } };
  const sizeOf = (p) => { try { return statSync(p).size; } catch { return 0; } };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const MAX_ATTEMPTS = 4;

  // ── can a previous run be continued? ──────────────────────────────────────
  let meta = null;
  let startAt = 0;
  if (allowResume && existsSync(partPath) && sizeOf(partPath) > 0) {
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      // A different URL (or no sidecar) means the fragment is not ours to trust:
      // appending would corrupt the result while looking perfectly successful.
      if (meta && meta.url === url) startAt = sizeOf(partPath);
    } catch { meta = null; }
  }
  if (!startAt) { drop(partPath); drop(metaPath); meta = null; }

  let expectedTotal = meta && Number(meta.total) > 0 ? Number(meta.total) : null;
  let bytes = startAt;
  let attempts = 0;
  let pending = firstResponse && startAt === 0 ? firstResponse : null;
  // Offset at which the CURRENT (eventually successful) stream started. A server
  // that ignores Range forces a restart, and reporting the abandoned attempt's
  // offset as `resumed_from` would be a lie about what actually happened.
  let lastAttemptStart = 0;
  // A first response we cannot use (because we are resuming) must not keep its
  // socket open.
  if (firstResponse && startAt > 0) { try { await firstResponse.body?.cancel?.(); } catch { /* ignore */ } }

  for (;;) {
    attempts++;
    const reqHeaders = { ...headers };
    if (startAt > 0) {
      reqHeaders.range = `bytes=${startAt}-`;
      const validator = meta?.etag || meta?.lastModified;
      if (validator) reqHeaders['if-range'] = validator;
    }

    let res = pending;
    pending = null;
    if (!res) {
      try {
        res = await fetch(url, { method: 'GET', headers: reqHeaders, signal });
      } catch (err) {
        if (attempts < MAX_ATTEMPTS && !signal?.aborted) { await sleep(300 * 2 ** (attempts - 1)); continue; }
        throw new Error(
          `Download interrupted at ${bytes} byte(s). The resumable fragment is kept at ${partPath} — ` +
          `re-run the same call and it continues from there. Cause: ${err?.message ?? err}`,
        );
      }
    }

    // ── 416: the fragment is already at/over the end ────────────────────────
    if (res.status === 416) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      const cr = res.headers.get('content-range') || '';
      const total = Number((/bytes\s+\*\/(\d+)/.exec(cr) || [])[1] || 0) || null;
      if (total && bytes === total) {
        const sha256 = await sha256OfFile(partPath);
        renameSync(partPath, outPath); drop(metaPath);
        return { bytes, sha256, resumedFrom: bytes };
      }
      drop(partPath); drop(metaPath);
      meta = null; startAt = 0; bytes = 0; expectedTotal = null;
      if (attempts >= MAX_ATTEMPTS) throw new Error(`Download restart failed (server rejected the byte range). No partial file left behind.`);
      continue;
    }

    // ── Range ignored: the server sent the whole body anyway ────────────────
    if (startAt > 0 && res.status === 200) {
      drop(partPath); drop(metaPath);
      meta = null; startAt = 0; bytes = 0; expectedTotal = null;
    }

    if (res.status !== 200 && res.status !== 206) {
      const errText = await res.text().catch(() => '');
      let errDetail = errText;
      try { errDetail = JSON.stringify(JSON.parse(errText)).slice(0, 800); } catch { /* keep raw */ }
      throw new Error(`GitHub API ${res.status} ${res.statusText} for GET ${url.replace(/^https:\/\//, '')}: ${errDetail}${rateLimitSuffix(res)}`);
    }

    // ── totals from the response ────────────────────────────────────────────
    const cr = res.headers.get('content-range');
    if (cr) {
      const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/.exec(cr);
      if (m) {
        const serverStart = Number(m[1]);
        if (serverStart !== startAt) {
          // The server disagrees with our offset — trusting it would corrupt the
          // file, so start over instead of guessing.
          drop(partPath); drop(metaPath);
          meta = null; startAt = 0; bytes = 0; expectedTotal = null;
          if (attempts >= MAX_ATTEMPTS) throw new Error('Download restart failed: server byte range did not match the local fragment.');
          continue;
        }
        if (m[3] !== '*') expectedTotal = Number(m[3]);
      }
    } else if (res.status === 200) {
      const cl = Number(res.headers.get('content-length'));
      if (cl > 0) expectedTotal = cl;
    }

    // ── client-side entity check ────────────────────────────────────────────
    // `If-Range` is only advisory and real CDNs ignore a non-matching validator
    // (GitHub's asset CDN happily answers 206 anyway — verified). Appending bytes
    // of a DIFFERENT object would produce a corrupt file that looks complete, so
    // compare the validators WE recorded before writing anything.
    if (startAt > 0 && meta) {
      const serverEtag = res.headers.get('etag');
      const etagChanged = !!meta.etag && !!serverEtag && meta.etag !== serverEtag;
      const sizeChanged = !!meta.total && !!expectedTotal && Number(meta.total) !== expectedTotal;
      if (etagChanged || sizeChanged) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        drop(partPath); drop(metaPath);
        meta = null; startAt = 0; bytes = 0; expectedTotal = null;
        if (attempts >= MAX_ATTEMPTS) throw new Error('Download restart failed: the remote file changed between attempts.');
        continue;
      }
    }

    // ── record how to resume, then stream ───────────────────────────────────
    if (!meta) {
      meta = {
        url,
        etag: res.headers.get('etag') || undefined,
        lastModified: res.headers.get('last-modified') || undefined,
        total: expectedTotal || undefined,
      };
      try { writeFileSync(metaPath, JSON.stringify(meta), 'utf8'); } catch { /* sidecar is an optimisation */ }
    }

    if (!res.body) {
      // 204/HEAD-style response with no stream: nothing to write, and `for await`
      // on null would throw a confusing TypeError.
      drop(partPath); drop(metaPath);
      throw new Error(`No response body to write for GET ${url.replace(/^https:\/\//, '')} (status ${res.status}).`);
    }
    lastAttemptStart = startAt;
    const { open } = await import('node:fs/promises');
    const handle = await open(partPath, startAt > 0 ? 'a' : 'w');
    let streamError = null;
    try {
      for await (const chunk of res.body) {
        bytes += chunk.length;
        if (bytes > limitBytes) {
          await handle.close().catch(() => {});
          return { tooLarge: true, bytes, partialPath: partPath };
        }
        await handle.write(chunk);
      }
    } catch (err) {
      streamError = err;
    } finally {
      await handle.close().catch(() => {});
    }

    if (!streamError && expectedTotal && bytes !== expectedTotal) {
      streamError = new Error(`short body: ${bytes} of ${expectedTotal} byte(s)`);
    }
    if (!streamError) break;

    // ── resume from whatever actually reached the disk ──────────────────────
    bytes = sizeOf(partPath);
    startAt = bytes;
    if (attempts >= MAX_ATTEMPTS || signal?.aborted) {
      throw new Error(
        `Download failed at ${bytes}${expectedTotal ? ` of ${expectedTotal}` : ''} byte(s): ${streamError?.message ?? streamError}. ` +
        `The resumable fragment is kept at ${partPath} — re-run the same call to continue (the final file is only created once complete).`,
      );
    }
    await sleep(300 * 2 ** (attempts - 1));
  }

  // ── publish atomically ─────────────────────────────────────────────────────
  // Checksum BEFORE publishing: "the file exists" is not evidence that it is
  // complete, and a caller that unzips a truncated artifact only finds out the
  // hard way. The hash is over exactly the bytes being renamed into place.
  const sha256 = await sha256OfFile(partPath);
  renameSync(partPath, outPath);
  drop(metaPath);
  return { bytes, sha256, resumedFrom: lastAttemptStart };
}


async function rest(args, signal) {
  const token = findToken();
  if (!token) throw new Error('GITHUB_TOKEN not found. Set GITHUB_TOKEN=ghp_... in $DSH_HOME/.env and restart DSH.');
  const { endpoint, method = 'GET', body, rawBody, contentFile, raw, accept, fields, saveTo, saveToIfLarge, detail, drop, keep, fieldsStrict, budget, exposeHeaders } = args;
  if (typeof endpoint !== 'string' || !endpoint.trim()) throw new Error('endpoint required');
  const path = endpoint.replace(/^\/+/, '');
  const url = path.startsWith('http') ? path : `${API_BASE}/${path}`;
  if (!/^https:\/\/(api\.github\.com|github\.com|uploads\.github\.com)\//.test(url)) {
    throw new Error(`Blocked non-GitHub URL: ${url}`);
  }
  const headers = {
    authorization: `Bearer ${token}`,
    accept: accept || 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'dsh-github-lite',
  };

  let requestBody;
  if (rawBody !== undefined) {
    const resolved = resolvePath(String(rawBody));
    if (!existsSync(resolved)) throw new Error(`rawBody file not found: ${resolved}`);
    const stat = statSync(resolved);
    if (stat.size > 95 * 1024 * 1024) throw new Error(`rawBody too large (${Math.floor(stat.size / 1048576)}MB); GitHub limit is 100MB.`);
    requestBody = readFileSync(resolved);
    headers['content-type'] = 'application/octet-stream';
  } else {
    let jsonBody = body;
    // GET/HEAD cannot carry a body — fetch() throws on it.
    if (method === 'GET' || method === 'HEAD') {
      jsonBody = undefined;
    }
    // contentFile: commit an EXISTING local file — read from disk, base64 here.
    if (contentFile !== undefined) {
      const resolved = resolvePath(String(contentFile));
      if (!existsSync(resolved)) throw new Error(`contentFile not found: ${resolved}`);
      const stat = statSync(resolved);
      if (stat.size > 40 * 1024 * 1024) throw new Error(`contentFile too large (${Math.floor(stat.size / 1048576)}MB) for the contents API; use rawBody for binary uploads.`);
      jsonBody = { ...(jsonBody ?? {}), content: readFileSync(resolved).toString('base64') };
    }
    if (jsonBody !== undefined) {
      headers['content-type'] = 'application/json';
      requestBody = JSON.stringify(jsonBody);
    }
  }

  // ── transient-failure retry (inside the tool, not the model's job) ───────
  // undici wraps every network-layer failure as "fetch failed" and buries the
  // REAL reason (ENOTFOUND/ECONNRESET/ETIMEDOUT) in e.cause. Left as-is, the
  // model sees a meaningless message and reasonably distrusts the whole channel.
  // GET is idempotent: retry it 3 times with backoff before surfacing anything.
  // Non-GET retries risk double-executing a write on a reset-after-processing
  // response, so POST/PATCH requests only retry on connect-stage failures that
  // provably reached no server (DNS refused/unreachable), which GitHub never
  // processed.
  const verb = method.toUpperCase();
  // DELETE is idempotent by HTTP semantics: deleting twice ends in the same state.
  // A reset mid-flight used to fail the delete outright, which made delete-heavy
  // sweeps look broken while the resource was actually gone. PUT/POST still only
  // retry connect-stage failures — replaying one can create a SECOND commit.
  // Git Data API creations are content-addressed: re-POSTing the same blob /
  // tree / commit yields the SAME SHA, so replaying one after a reset is safe —
  // it costs a request, never a duplicate object. These are exactly the calls a
  // multi-file push makes (16-35 blob POSTs per push), so blanket "POSTs are not
  // retried" turned one flaky connection into a guaranteed dead push.
  const IDEMPOTENT_POST = /\/git\/(blobs|trees|commits)(?:\?|$)/;
  const idempotent = verb === 'GET' || verb === 'HEAD' || verb === 'DELETE'
    || (verb === 'POST' && IDEMPOTENT_POST.test(path));
  // RETRYABLE_CAUSE is module-level: graphqlCall's transport reuses the exact
  // same markers, so a network blip can never be diagnosed two different ways.
  const backoff = (n) => new Promise((r) => setTimeout(r, 300 * 2 ** n));

  let response;
  let attempt = 0;
  for (;;) {
    try {
      response = await fetch(url, { method: verb, headers, body: requestBody, signal });
      break;
    } catch (err) {
      attempt++;
      // Unwrap undici's cause chain into one honest line.
      const parts = [];
      let c = err;
      for (let d = 0; c && d < 4; d++) {
        parts.push(c.code ? `${c.name}(${c.code})` : String(c.message ?? c));
        c = c.cause;
      }
      const honest = [...new Set(parts)].join(' → ');
      const retryable = RETRYABLE_CAUSE.test(honest) || /fetch failed/i.test(String(err?.message));
      const canRetry = retryable
        && (idempotent || /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT/i.test(honest))
        && attempt <= 3
        && !signal?.aborted;
      if (canRetry) { await backoff(attempt - 1); continue; }
      if (retryable) {
        // A release/archive/artifact download is REDIRECTED to a *.githubusercontent.com
        // CDN host, so the failing hop is often not the URL we asked for. On a
        // connect refusal, ask DNS who is being blackholed before blaming "the
        // internet": a sinkholed CDN (127.0.0.1/::1) looks exactly like an outage.
        const where = /ECONNREFUSED|UND_ERR_CONNECT/i.test(honest) ? await describeDnsSinkhole(url) : '';
        throw new Error(
          `Network failure reaching ${url.replace(/^https:\/\//, '')} after ${attempt} attempt(s): ${honest}. ` +
          (attempt > 1 ? 'Retried with backoff — the connection is genuinely failing right now.' : '') +
          where,
        );
      }
      // A cut-off call (transport timeout, user cancel) is neither a network
      // fault nor an op fault, and "The operation was aborted due to timeout"
      // says nothing about how far a download got. Name it and point at the
      // resumable fragment.
      if (signal?.aborted || /AbortError|aborted/i.test(honest) || /aborted/i.test(String(err?.message ?? ''))) {
        throw new Error(
          `CALL TIMED OUT after ${attempt} attempt(s) before any response arrived for ${url.replace(/^https:\/\//, '')}. `
          + 'Nothing was partially written at this point. Large downloads are cut off by the transport limit: just call again — '
          + 'if bytes had started flowing they are kept in <destination>.part and the next call resumes from them.',
        );
      }
      throw err;
    }
  }
  const linkHeader = response.headers.get('link') || '';
  const pagination = { ...parsePagination(linkHeader), ...(linkHeader ? { header: linkHeader } : {}) };

  // Binary / large response: stream it straight to disk. Reading a 90MB build
  // artifact into a JS string first is exactly what we must avoid.
  const ct = response.headers.get('content-type') || '';
  const isOctet = /octet-stream/i.test(accept || '') || ct.includes('octet-stream');
  const isRawFile = /vnd\.github\.raw/i.test(accept || '');
  const isArchive = /\b(gzip|x-gzip|zip|x-tar|octet-stream)\b/i.test(ct);
  const isBinary = isOctet || isArchive;
  const contentLength = Number(response.headers.get('content-length') ?? 0);
  // `saveTo` FORCES a disk write. `saveToIfLarge` only names the destination IF
  // the payload ends up needing one (binary / over the inline budget) — that is
  // how an op can keep small text inline while still controlling where a large
  // or binary body lands. Without it, the auto-spill path ignored the caller's
  // directory entirely and flattened lib/core.js to storages/…/lib-core.js.txt.
  // HEAD/204/304 carry NO body. Sending one down the streaming path used to
  // iterate `response.body` (null) and surface as a TOOL BUG:
  // "Cannot read properties of null (reading 'Symbol(Symbol.asyncIterator)')".
  // A HEAD is exactly how a caller asks for the redirect/Length of an artifact,
  // so it must answer with metadata, not a body.
  const bodyless = verb === 'HEAD' || response.status === 204 || response.status === 304;
  const wantsDisk = !bodyless && (isBinary || saveTo || (isRawFile && contentLength > INLINE_LIMIT));
  const targetPath = saveTo !== undefined ? saveTo : saveToIfLarge;
  const home = dshHome();

  if (wantsDisk) {
    const hasPath = typeof targetPath === 'string' && /[\\/]/.test(targetPath);
    // NEVER silently inline a stream we promised to write to disk: that is how
    // a 13MB artifact became 31MB of base64 in the model's context while the
    // tool still reported status 200 (the invisible-failure mode). If we cannot
    // resolve a home and the caller gave no path, refuse loudly.
    if (!home && !hasPath) {
      throw new Error(
        'This response must be written to disk (binary or large), but no DSH home directory could be resolved '
        + '(DSH_HOME is unset and ~/.dsh does not exist). Set DSH_HOME, or pass saveTo with a path, '
        + `otherwise ${contentLength ? Math.ceil(contentLength / 1048576) + 'MB' : 'this payload'} would be inlined into the context as base64.`,
      );
    }
    if (contentLength && contentLength > FILE_FALLBACK_LIMIT) {
      return {
        status: response.status,
        data: {
          _too_large: true,
          bytes: contentLength,
          hint: `Response is ${Math.floor(contentLength / 1048576)}MB (over the ${Math.floor(FILE_FALLBACK_LIMIT / 1048576)}MB file-spill limit). Raise DSH_GITHUB_MAX_FILE_BYTES, or clone the repo locally.`,
        },
      };
    }
    // Where to write: an explicit path is honoured exactly (extension and folder
// structure included); a bare name goes to the storages dir; otherwise derive
    // a meaningful name from the endpoint.
    let outPath;
    if (hasPath) {
      outPath = resolvePath(targetPath);
      mkdirSync(dirname(outPath), { recursive: true });
    } else if (typeof targetPath === 'string' && targetPath.trim()) {
      // bare filename → storages dir, keeping the caller's exact name
      const outDir = join(home, 'storages', 'github-lite');
      mkdirSync(outDir, { recursive: true });
      outPath = join(outDir, targetPath.trim());
    } else {
      const outDir = join(home, 'storages', 'github-lite');
      mkdirSync(outDir, { recursive: true });
      outPath = join(outDir, deriveFileName(path, ct, undefined));
    }
    if (!response.ok) {
      const errText = await response.text();
      let errDetail = errText;
      try { errDetail = JSON.stringify(JSON.parse(errText)).slice(0, 800); } catch {}
      throw new Error(`GitHub API ${response.status} ${response.statusText} for ${method} ${path}: ${errDetail}${rateLimitSuffix(response)}`);
    }
    // Resume-aware streaming: bytes go to `<outPath>.part` and are published by
    // an atomic rename only after the size is verified. A failed 200MB asset
    // download used to leave a truncated file AT THE FINAL PATH (indistinguishable
    // from success) and re-download from zero; now it continues where it stopped.
    const dl = await downloadToDisk({
      url,
      headers,
      signal,
      outPath,
      limitBytes: FILE_FALLBACK_LIMIT,
      firstResponse: response,
      allowResume: method === 'GET',
    });
    if (dl.tooLarge) {
      return withResponseMeta({
        status: response.status,
        data: {
          _too_large: true,
          bytes: dl.bytes,
          partial_path: dl.partialPath,
          hint: `Streamed past the ${Math.floor(FILE_FALLBACK_LIMIT / 1048576)}MB file-spill limit. The fragment is kept at partial_path and the NEXT call resumes from it — raise DSH_GITHUB_MAX_FILE_BYTES to let it finish.`,
        },
      }, response, url, exposeHeaders);
    }
    return withResponseMeta({
      status: response.status,
      ...(linkHeader ? { pagination } : {}),
      data: {
        saved_to: outPath,
        bytes: dl.bytes,
        ...(dl.sha256 ? { sha256: dl.sha256 } : {}),
        ...(dl.resumedFrom > 0 ? { resumed_from: dl.resumedFrom } : {}),
        ...(contentLength ? { bytes_expected: contentLength } : {}),
        hint: 'Written to disk and size-verified. Read it with the read/fs tools from saved_to; sha256 is over the published file.',
      },
    }, response, url, exposeHeaders);
  }

  const text = await response.text();
  if (!response.ok) {
    let errDetail = text;
    try { errDetail = JSON.stringify(JSON.parse(text)).slice(0, 800); } catch {}
    throw new Error(`GitHub API ${response.status} ${response.statusText} for ${method} ${path}: ${errDetail}${rateLimitSuffix(response)}`);
  }

  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  const hasFields = typeof fields === 'string' && !!fields.trim();
  // raw:true wins over everything — the verbatim response body, no wash,
  // no projection. Pairing it with fields/drop/keep is contradictory, not a
  // silent override (P1-3): say so instead of quietly picking a winner.
  if (raw && (hasFields || (Array.isArray(drop) && drop.length) || (Array.isArray(keep) && keep.length))) {
    throw new Error('BAD ARGUMENTS: raw:true conflicts with fields/drop/keep. raw returns the verbatim body — drop the projection params, or drop raw:true.');
  }
  // A raw-body request (Accept: application/vnd.github.raw) must ALWAYS come
  // back as text. Without `isRawFile` here, a valid-JSON file (package.json!,
  // tsconfig.json, any .json asset) was JSON.parse'd into an object, so the raw
  // text was lost and download_file reported {note:"no content returned"} —
  // a silent failure on the most common file type in a repo.
  if (raw || isRawFile || typeof data === 'string') {
    // raw:true → the VERBATIM body text (P1-3). A JSON body must be handed back
    // as the original string, not the re-parsed object, or "verbatim" is a lie.
    const verbatim = typeof data === 'string' ? data : text;
    return withResponseMeta({ status: response.status, ...(linkHeader ? { pagination } : {}), data: { value: verbatim } }, response, url, exposeHeaders);
  }
  // Precedence:
  //   user fields (strict)  → whitelist, NOT washed ("you asked, you get exactly it")
  //   detail                → verbatim JSON, no projection, no wash
  //   op default fields     → soft projection THEN wash (lean columns + noise strip compose)
  //   neither               → wash
  // Projection and cleaning COMPOSE in both branches: asking for fewer fields
  // must never drag in more noise (the `fields:"assets"` case returned every
  // uploader's 12 URL templates). Explicitly-named scalar leaves stay verbatim.
  if (hasFields && fieldsStrict) {
    try { data = projectFields(data, fields, 'strict'); }
    catch (pe) { throw new Error(`BAD ARGUMENTS: ${String(pe?.message ?? pe)}`); }
    // Protect every named SEGMENT (containers keep their shape, leaves keep
    // their value) so projection+wash compose without reshaping what was asked.
    const addressed = new Set(fields.split(',').flatMap((s) => s.trim().split('.')).filter(Boolean));
    data = washKeepRequested(data, addressed);
  } else if (detail) {
    /* verbatim JSON — no projection, no wash */
  } else if (hasFields) {
    try { data = projectFields(data, fields, 'default'); }
    catch (pe) { throw new Error(`BAD ARGUMENTS: ${String(pe?.message ?? pe)}`); }
    data = washResponse(data, { detail: false, hasFields: false });
  } else {
    data = washResponse(data, { detail, hasFields });
  }

  const bytes = JSON.stringify(data)?.length ?? 0;
  let payload = data;
  let truncated = false;
  if (typeof budget === 'object' && budget !== null) {
    // Op-declared per-field budgets trim named arrays first: releases/artifacts
    // keep their asset lists (download URLs) instead of the whole listing being
    // item-trimmed or disk-spilled at 64KB. Whatever remains then falls through
    // to the generic inline checks below — a budget never skips the hard cap.
    payload = data = trimEnvelope(data, budget, bytes);
  }
  const payloadBytes = JSON.stringify(payload)?.length ?? 0;
  if (payloadBytes > 64_000 && budget === false) {
    // Caller opted out of the inline budget (get_file_contents): the op decodes
    // and byte-truncates the payload itself with better semantics than a
    // generic trim. The op MUST still bound what it returns.
  } else if (payloadBytes > 64_000) {
    truncated = true;
    // Degrade, never destroy: whatever array this envelope carries — `items`,
    // `tree`, `workflow_runs`, `artifacts` — is trimmed to the largest prefix
    // that fits. Recognizing only `items` meant a huge git tree was treated as a
    // non-list object, spilled to disk wholesale, and the caller then saw an
    // EMPTY listing (silent total loss, the worst possible degradation).
    let arr = null, arrKeyName = null;
    if (Array.isArray(data)) {
      arr = data;
    } else if (data && typeof data === 'object') {
      const k = Object.keys(data).find((kk) => Array.isArray(data[kk]));
      if (k) { arr = data[k]; arrKeyName = k; }
    }
    if (arr) {
      const key = arrKeyName;
      let n = arr.length;
      const container = (m) => (key ? { ...data, [key]: arr.slice(0, m), count: m } : arr.slice(0, m));
      while (n > 1 && JSON.stringify(container(n)).length > 64_000) n = Math.max(1, Math.floor(n * 0.8));
      let kept = container(n);
      while (n > 1 && JSON.stringify(kept).length > 64_000) { n--; kept = container(n); }
      payload = key
        ? { ...kept, _truncated: true, _original_bytes: bytes, _hint: `Kept first ${n} of ${arr.length} ${key} to fit 64KB; narrow with fields/per_page or filter (e.g. get_tree path).` }
        : { _truncated: true, _original_bytes: bytes, _hint: `Kept first ${n} of ${arr.length}; narrow with per_page or paginate.`, items: arr.slice(0, n) };
    } else {
      // Non-list object over budget: no safe trim — spill the FULL body to disk
      // and return a lean pointer, instead of destroying it.
      const home2 = dshHome();
      let savedTo;
      if (home2) {
        try {
          const outDir2 = join(home2, 'storages', 'github-lite');
          mkdirSync(outDir2, { recursive: true });
          savedTo = join(outDir2, deriveFileName(path, 'application/json', undefined));
          writeFileSync(savedTo, JSON.stringify(data, null, 1), 'utf8');
        } catch { savedTo = undefined; }
      }
      payload = {
        _truncated: true, _original_bytes: bytes,
        ...(savedTo ? { saved_to: savedTo } : {}),
        _hint: savedTo
          ? `Response over the 64KB inline budget; the FULL body is at saved_to — read it from disk or re-query with fields.`
          : `Response over the 64KB inline budget AND no DSH home was resolvable to spill it to — the full body was dropped. Pass fields/per_page to narrow, or set DSH_HOME.`,
      };
    }
  }
  return withResponseMeta({
    status: response.status,
    ...(linkHeader ? { pagination } : {}),
    ...(truncated ? { _original_bytes: bytes } : {}),
    data: payload,
  }, response, url, exposeHeaders);
}

/** Network-layer failure markers, in undici's `cause` chain (see rest()). */
const RETRYABLE_CAUSE = /ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|UND_ERR_|socket hang up|network|timed out/i;

/**
 * GraphQL transport — the SAME contract as rest(): one auth path, retry with
 * backoff, and undici's buried cause unwrapped into an honest line.
 *
 * It used to be a bare `fetch`. When that POST was reset the model got the
 * literal string "fetch failed" with no cause, no retry, and no clue whether
 * api.github.com was down or the query was bad.
 *
 * A GraphQL QUERY is read-only, so it is as idempotent as a GET and retries
 * freely. A MUTATION is not: it only retries connect-stage failures that
 * provably never reached the server (same rule as POST in rest()).
 */
async function graphqlCall({ query, variables }, signal) {
  const token = findToken();
  if (!token) throw new Error('GITHUB_TOKEN not found. Set GITHUB_TOKEN=ghp_... in $DSH_HOME/.env and restart DSH.');
  const url = `${API_BASE}/graphql`;
  const isMutation = /^\s*mutation\b/i.test(String(query ?? ''));
  const body = JSON.stringify({ query, variables });
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'dsh-github-lite' };

  let response;
  let attempt = 0;
  for (;;) {
    try {
      response = await fetch(url, { method: 'POST', headers, body, signal });
      break;
    } catch (err) {
      attempt++;
      const parts = [];
      let c = err;
      for (let d = 0; c && d < 4; d++) { parts.push(c.code ? `${c.name}(${c.code})` : String(c.message ?? c)); c = c.cause; }
      const honest = [...new Set(parts)].join(' → ');
      const retryable = RETRYABLE_CAUSE.test(honest) || /fetch failed/i.test(String(err?.message));
      const unreached = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT/i.test(honest);
      const canRetry = retryable && (attempt <= 3) && !signal?.aborted && (!isMutation || unreached);
      if (canRetry) { await new Promise((r) => setTimeout(r, 300 * 2 ** (attempt - 1))); continue; }
      if (retryable) {
        throw new Error(`Network failure reaching api.github.com/graphql after ${attempt} attempt(s): ${honest}.${attempt > 1 ? ' Retried with backoff — the connection is genuinely down right now.' : ''}`);
      }
      throw err;
    }
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`GitHub GraphQL ${response.status}: ${text.slice(0, 400)}${rateLimitSuffix(response)}`);
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (data?.errors?.length) throw new Error(`GraphQL errors: ${JSON.stringify(data.errors).slice(0, 300)}`);
  const bytes = JSON.stringify(data)?.length ?? 0;
  let payload = data;
  if (bytes > 64_000) {
    // SAME degradation contract as rest(): never destroy the payload. rest()
    // spills the full body to disk and returns a pointer; GraphQL used to return
    // ONLY a hint, so a large query result vanished with no way to retrieve it.
    let savedTo;
    const home = dshHome();
    if (home) {
      try {
        const outDir = join(home, 'storages', 'github-lite');
        mkdirSync(outDir, { recursive: true });
        savedTo = join(outDir, deriveFileName('graphql', 'application/json', `graphql-${Date.now()}.json`));
        writeFileSync(savedTo, JSON.stringify(data, null, 1), 'utf8');
      } catch { savedTo = undefined; }
    }
    payload = {
      _truncated: true,
      _original_bytes: bytes,
      ...(savedTo ? { saved_to: savedTo } : {}),
      _hint: savedTo
        ? 'GraphQL result over the 64KB inline budget; the FULL body is at saved_to — read it from disk, or narrow the query with first/after and fewer fields.'
        : 'GraphQL result over the 64KB inline budget and no DSH home was resolvable to spill it to — narrow the query with first/after and fewer fields.',
    };
  }
  return { status: response.status, data: payload };
}

// ── OP tables (generated from the authoritative sources) ──────────────────────
const OP_TABLE = {
  get_me: {
    desc: "Get details of the authenticated GitHub user (login, name, email, scopes hint). Use when a request concerns the user's own profile or to confirm token identity.",
    params: {

    },
    required: [],
    readOnly: true,
    run: async (_a, sig) => rest({ endpoint: 'user' }, sig),
  },
  rate_limit: {
    desc: "Current quota state per resource: core, search and code_search each get their own bucket (code_search is the tiny one, ~10/min). Call it BEFORE a search burst to see remaining/reset, and after a 403 to learn exactly how long the quota needs. Costs no quota.",
    params: {},
    required: [],
    readOnly: true,
    run: async (_a, sig) => rest({ endpoint: 'rate_limit' }, sig),
  },
  get_file_contents: {
    desc: "Read one file, MANY files (paths), or list a directory. TEXT files come back DECODED (data.content is readable text, encoding utf-8); binary keeps base64. Directories default to a lean listing (name/path/type/size/sha) — fields picks other columns, detail:true gives the full API entries. Size/range control: max_bytes caps the window (default 64000) and offset reads the NEXT chunk — data.next_offset tells you where to continue, no need to download the file to see its tail.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      path: { type: "string", description: "File path or directory path." },
      paths: { type: "array", description: "Read SEVERAL files in one call (comma-free list). Returns data.items[] of {path, content, encoding, size, sha} in order; per-file failures carry {path, error}." },
      ref: { type: "string", description: "Branch, tag, or commit SHA. Defaults to the default branch." },
      accept: { type: "string", description: "Override the Accept header, e.g. application/vnd.github.raw for the raw file body." },
      fields: { type: "string", description: "Whitelist projection, on directory listings AND on a single file's result (e.g. \"path,content\"). Directory listings default to name,path,type,size,sha. An unknown name is a loud BAD ARGUMENTS." },
      detail: { type: "boolean", description: "Directory listings: true returns the full API entries instead of the lean default." },
      max_bytes: { type: "integer", description: "Content window size in UTF-8 BYTES (default 64000). With `lines`, it caps the line range instead." },
      offset: { type: "integer", description: "Byte offset to start reading from (default 0). Pair with next_offset to page through a big file. Ignored when `lines` is given." },
      lines: { type: "string", description: "Read a LINE range instead of a byte window, 1-based and inclusive: \"105\", \"105-250\", or \"105-\" (to the end). Far better than offset for source code — you know the function is at line 105, not byte 4100. Returns total_lines and next_line." }
    },
    required: ["owner", "repo"],
    readOnly: true,
    run: async (a, sig) => {
      const ref = a.ref ? `?ref=${encodeURIComponent(a.ref)}` : '';
      // A single file's `fields` is a whitelist like everywhere else. This op
      // declares `params.fields` for directory listings, which put it in
      // FIELDS_AWARE_OPS and made the tool exit skip its fallback projection —
      // so a `fields` on a FILE was silently dropped, typos included. Honor it
      // here instead (and keep content/encoding reachable: they are the point).
      const applyFileFields = (data) => {
        if (typeof a.fields !== 'string' || !a.fields.trim() || a.detail) return data;
        return projectFields(data, a.fields, 'strict');   // unknown name → loud error
      };
      const readOne = async (relPath, acceptOverride) => {
        const res = await rest({
          endpoint: `repos/${a.owner}/${a.repo}/contents/${relPath.replace(/^\/+/, '')}${ref}`,
          ...(acceptOverride ? { accept: acceptOverride } : {}),
          // The op does its own decoding + byte-window with better semantics than
          // the generic inline budget; without this a 71KB README was spilled to
          // disk as a base64 envelope and the op saw no content at all.
          budget: false,
        }, sig);
        const body = res?.data;
        // Safety net: an undecodable binary over the inline budget goes to disk.
        if (body && typeof body === 'object' && body.encoding === 'base64' && typeof body.content === 'string' && !acceptOverride && body.content.length > 64_000) {
          const bytes2 = Buffer.from(body.content, 'base64');
          if (bytes2.subarray(0, 8000).includes(0)) {
            const outDir = homeDirForWrites(`${a.owner}-${a.repo}`);
            const outPath = join(outDir, body.name ?? (relPath || 'file').split('/').pop());
            writeFileSync(outPath, bytes2);
            return { ...res, data: { name: body.name, path: body.path, sha: body.sha, size: body.size, binary: true, saved_to: outPath, bytes: bytes2.length, _hint: 'Binary file written to disk (content too large to inline).' } };
          }
        }
        // Directory listing: lean by default; fields/detail widen.
        if (Array.isArray(body)) {
          if (a.detail) return res;
          const hasUserFields = typeof a.fields === 'string' && a.fields.trim();
          const fl = hasUserFields ? a.fields : 'name,path,type,size,sha';
          const proj = projectFields(body, fl, hasUserFields ? 'strict' : 'default');
          if (JSON.stringify(proj).length > 64_000 && Array.isArray(proj.items)) {
            let n = proj.items.length;
            let kept = { ...proj, items: proj.items.slice(0, n) };
            while (n > 1 && JSON.stringify(kept).length > 64_000) { n = Math.max(1, Math.floor(n * 0.8)); kept = { ...proj, items: proj.items.slice(0, n) }; }
            return { ...res, data: { ...kept, count: n, _truncated: true, _original_count: proj.items.length, _hint: `Kept first ${n} of ${proj.items.length} entries to fit 64KB; narrow with fields or paginate.` } };
          }
          return { ...res, data: proj };
        }
        // Single file: decode base64 text, then apply the WINDOW (lines or bytes).
        if (body && typeof body === 'object' && body.encoding === 'base64' && typeof body.content === 'string' && !acceptOverride) {
          const bytes2 = Buffer.from(body.content, 'base64');
          if (!bytes2.subarray(0, 8000).includes(0)) {
            const text = bytes2.toString('utf8');
            if (!text.includes('\uFFFD')) {
              // The three URL templates on a contents response are api-glue: the
              // caller addressed the file by owner/repo/path and needs none of
              // them. They made the envelope 3× the size of an 86-byte file, and
              // `fields` could not remove them (this branch ignored it).
              const lean = { name: body.name, path: body.path, sha: body.sha, size: body.size };
              // LINE MODE (1-based, inclusive): the same ergonomics as the local
              // read tool. Byte offsets forced callers to guess where a function
              // started; a line range is what they actually know.
              if (a.lines !== undefined && a.lines !== null && String(a.lines).trim() !== '') {
                const win = windowByLines(text, a.lines, a.max_bytes ?? 64000);
                const data = { ...lean, content: win.content, encoding: 'utf-8', total_lines: win.total_lines, lines: win.lines, total_bytes: win.total_bytes, ...(win.next_line ? { next_line: win.next_line } : {}), ...(win._truncated ? { _truncated: true, _original_bytes: win._original_bytes, _hint: win._hint } : {}) };
                return { ...res, data: applyFileFields(data) };
              }
              const maxB = Math.max(1, Number(a.max_bytes ?? 64000));
              const buf = Buffer.from(text, 'utf8');
              let start = Math.min(Math.max(0, Number(a.offset ?? 0)), buf.length);
              // never start in the middle of a multi-byte character
              while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
              const end = Math.min(start + maxB, buf.length);
              let piece = buf.subarray(start, end).toString('utf8');
              if (piece.endsWith('\uFFFD')) piece = piece.slice(0, -1);   // cut split a char
              const consumed = Buffer.byteLength(piece, 'utf8');
              const nextOffset = start + consumed;
              const more = nextOffset < buf.length;
              const data = {
                ...lean,
                content: piece,
                encoding: 'utf-8',
                offset: start,
                total_bytes: buf.length,
                ...(more ? { next_offset: nextOffset, _truncated: true, _original_bytes: buf.length, _hint: `Window of ${consumed}B from byte ${start} of ${buf.length}B. Read on with offset:${nextOffset}, or ask for lines:"1-200" to read whole lines.` } : {}),
              };
              return { ...res, data: applyFileFields(data) };
            }
          }
        }
        // Not decodable as text (binary / accept override): the raw response.
        return res;
      };

      // MANY files in one round trip — the read-side twin of download_file.
      if (Array.isArray(a.paths) && a.paths.length) {
        const wanted = [...new Set(a.paths.map((p2) => String(p2).replace(/^\/+/, '')).filter(Boolean))].slice(0, 40);
        const items = [];
        for (const p2 of wanted) {
          try {
            const r = await readOne(p2, a.accept);
            const d = r?.data ?? {};
            if (typeof d.content === 'string') {
              items.push({ path: p2, content: d.content, encoding: d.encoding, size: d.size, sha: d.sha, ...(d._truncated ? { _truncated: true, _original_bytes: d._original_bytes, next_offset: d.next_offset } : {}) });
            } else if (Array.isArray(d.items)) {
              items.push({ path: p2, directory: true, count: d.count, items: d.items });
            } else {
              items.push({ path: p2, data: d });
            }
          } catch (e) {
            items.push({ path: p2, error: String(e?.message ?? e).split('\n')[0].slice(0, 200) });
          }
        }
        const failed = items.filter((x) => x.error).length;
        return { status: 200, data: { items, count: items.length, failed, ...(failed ? { errors: items.filter((x) => x.error).map((x) => x.path) } : {}) } };
      }
      return readOne(a.path ?? '', a.accept);
    },
  },
  get_repo: {
    desc: "Repository metadata with lean default fields (name, description, default_branch, stars, forks, issues, language, license, topics, visibility, timestamps). fields picks other columns; detail: true returns the full API object.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      fields: { type: "string", description: "Comma-separated fields to return (dot paths allowed, e.g. license.spdx_id). Default: a lean, useful set." },
      detail: { type: "boolean", description: "true returns the full API object." }
    },
    required: ["owner", "repo"],
    readOnly: true,
    run: async (a, sig) => {
      const lean = 'name,full_name,description,default_branch,html_url,stargazers_count,forks_count,open_issues_count,watchers_count,language,license.spdx_id,visibility,topics,created_at,updated_at,pushed_at,archived';
      return rest({
        endpoint: `repos/${a.owner}/${a.repo}`,
        ...(a.detail ? {} : { fields: a.fields ?? lean, fieldsStrict: !!a.fields }),
      }, sig);
    },
  },
  get_readme: {
    desc: "Read a repository's README (any of README.md / readme.markdown / …) as plain text. Cheaper and more reliable than guessing the path with get_file_contents.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      ref: { type: "string", description: "Branch, tag, or commit SHA. Defaults to the default branch." },
      max_bytes: { type: "integer", description: "Window size in UTF-8 BYTES (default 12000 — enough for the intro + install section; READMEs hide the bulk in language lists, badge rows and thank-you tables at the END). Raise it for more." },
      offset: { type: "integer", description: "Byte offset to start reading from (default 0). data.next_offset says where the next chunk starts, so a 33KB README can be paged in without downloading it." }
    },
    required: ["owner", "repo"],
    readOnly: true,
    run: async (a, sig) => {
      const ref = a.ref ? `?ref=${encodeURIComponent(a.ref)}` : '';
      const res = await rest({ endpoint: `repos/${a.owner}/${a.repo}/readme${ref}`, accept: 'application/vnd.github.raw' }, sig);
      const text = typeof res?.data === 'string' ? res.data : res?.data?.value;
      const maxB = Math.max(1, Number(a.max_bytes ?? 12000));
      if (typeof text === 'string') {
        const buf = Buffer.from(text, 'utf8');
        let start = Math.min(Math.max(0, Number(a.offset ?? 0)), buf.length);
        while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;   // char boundary
        const end = Math.min(start + maxB, buf.length);
        let piece = buf.subarray(start, end).toString('utf8');
        if (piece.endsWith('\uFFFD')) piece = piece.slice(0, -1);              // cut split a char
        const consumed = Buffer.byteLength(piece, 'utf8');
        const nextOff = start + consumed;
        const more = nextOff < buf.length;
        if (start > 0 || more) {
          return {
            ...res,
            data: {
              value: piece,
              offset: start,
              total_bytes: buf.length,
              ...(more ? { next_offset: nextOff, _truncated: true, _original_bytes: buf.length, _hint: `Window of ${consumed}B from byte ${start} of ${buf.length}B. Read on with offset:${nextOff}.` } : {}),
            },
          };
        }
      }
      return res;
    },
  },
  create_or_update_file: {
    desc: "Create or update a single file in a GitHub repository (one commit). Small files only — content must be provided as text in `content`; for big files or many files use op=push_files (reads local files from disk, so content never enters the context) or op=commit_file.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      path: { type: "string", description: "File path in the repository." },
      content: { type: "string", description: "New file content (plain text; the tool base64-encodes it for you)." },
      message: { type: "string", description: "Commit message." },
      branch: { type: "string", description: "Branch to commit to. Defaults to the repository default branch." },
      sha: { type: "string", description: "Blob SHA of the file being replaced. REQUIRED when updating an existing file (get it from a prior get_file_contents)." }
    },
    required: ["owner","repo","path","content","message"],
    readOnly: false,
    run: async (a, sig) => {
      const body = { message: a.message, content: Buffer.from(a.content, 'utf8').toString('base64') };
      if (a.branch) body.branch = a.branch;
      let sha = a.sha;
      // Same idempotency fix as commit_file: an update without a caller-supplied
      // sha 422s. Resolve the blob SHA ourselves when the file already exists.
      if (!sha) {
        try {
          const cur = await rest({
            endpoint: `repos/${a.owner}/${a.repo}/contents/${a.path.replace(/^\/+/, '')}${a.branch ? '?ref=' + encodeURIComponent(a.branch) : ''}`,
          }, sig);
          if (cur.data && typeof cur.data === 'object' && cur.data.type === 'file' && typeof cur.data.sha === 'string') sha = cur.data.sha;
        } catch { /* absent → plain create */ }
      }
      if (sha) body.sha = sha;
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/contents/${a.path.replace(/^\/+/, '')}`, method: 'PUT', body }, sig);
    },
  },
  create_branch: {
    desc: "Create a new branch from an existing branch or commit SHA.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      branch: { type: "string", description: "Name for the new branch." },
      from_branch: { type: "string", description: "Source branch to branch from. Defaults to the repository default branch." },
      from_sha: { type: "string", description: "Commit SHA to branch from (overrides from_branch)." }
    },
    required: ["owner","repo","branch"],
    readOnly: false,
    run: async (a, sig) => {
      let sha = a.from_sha;
      if (!sha) {
        const ref = await rest({ endpoint: `repos/${a.owner}/${a.repo}/git/ref/heads/${encodeURIComponent(a.from_branch || '') || await defaultBranch(a)}` }, sig);
        sha = ref.data?.object?.sha;
        if (!sha) throw new Error('Could not resolve source branch SHA.');
      }
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/git/refs`, method: 'POST', body: { ref: `refs/heads/${a.branch}`, sha } }, sig);
    },
  },
  push_files: {
    desc: "Push multiple files to a GitHub repository in a single commit (atomic). Files are read from LOCAL PATHS via the files parameter -> content never passes through context. Small text-only alternative: inline via content_map. Pass expected_head (the branch SHA you believe is current) to make the push FAIL instead of silently overwriting a concurrent change.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      branch: { type: "string", description: "Target branch." },
      message: { type: "string", description: "Commit message." },
      files: { type: "object", description: "Map of repo-path -> LOCAL file path, e.g. {\"src/app.js\": \"D:/work/app.js\"}. Read from disk; binary-safe." },
      content_map: { type: "object", description: "Map of repo-path -> inline text content (for small generated files). Merge with files." },
      expected_head: { type: "string", description: "Optional commit SHA you expect the branch to be at (the base_sha from a previous push_files, or git rev-parse HEAD). If the branch moved, the push is refused BEFORE any blob/tree/commit is written — otherwise this op is a silent last-writer-wins." },
      parallel: { type: "integer", description: "How many blobs to upload concurrently (default 6, max 12). Content-addressed blobs make parallel POSTs safe; on a lossy link this is the difference between a 30-file push failing (serial = 30 round trips) and passing." }
    },
    required: ["owner","repo","branch","message"],
    readOnly: false,
    run: async (a, sig) => {
      // content_map values are FILE CONTENTS. The most damaging misuse is passing
      // a LOCAL PATH (the `files` shape) — the path string itself becomes the file
      // content and the commit SUCCEEDS: 55 of 58 remote files once became
      // 51-byte text saying "D:/.../DECISION-LEDGER.md". Refuse the unambiguous
      // shapes before anything is written; validate every value up front so a bad
      // batch costs zero network calls and zero orphan blobs.
      const looksLikeLocalPath = (v) => typeof v === 'string'
        && (/^[a-z]:[\/]/i.test(v) || /^\\/.test(v) || /^~[\/]/.test(v) || (/^\//.test(v) && existsSync(resolvePath(v))));
      for (const [key, value] of Object.entries(a.content_map ?? {})) {
        if (looksLikeLocalPath(value)) {
          throw new Error(
            `BAD ARGUMENTS: content_map[${JSON.stringify(key)}] looks like a LOCAL PATH (${JSON.stringify(String(value).slice(0, 90))}), `
            + 'but content_map values are the FILE CONTENTS themselves — that string would be committed as the whole file. '
            + `To read a file from disk use files: { ${JSON.stringify(key)}: ${JSON.stringify(String(value))} }. Nothing was written.`,
          );
        }
      }
      // Validate `files` BEFORE any network call, with named keys: an empty or
      // directory value used to fall through to readFileSync and blow up as
      // "EISDIR: illegal operation on a directory, read" — no key name, no hint.
      const fileJobs = [];   // { repoPath, localPath, resolved }
      const expandedDirs = [];
      for (const [repoPath, local] of Object.entries(a.files ?? {})) {
        const raw = String(local ?? '');
        const label = `files[${JSON.stringify(repoPath)}]`;
        if (!raw.trim()) {
          throw new Error(
            `BAD ARGUMENTS: ${label} is empty. files maps a repo path to a LOCAL FILE PATH on disk `
            + `(files: { ${JSON.stringify(repoPath)}: "D:/abs/path.js" }). `
            + `To commit inline text instead, use content_map: { ${JSON.stringify(repoPath)}: "<the text itself>" }. Nothing was written.`);
        }
        const resolved = resolvePath(raw);
        if (!existsSync(resolved)) {
          throw new Error(`BAD ARGUMENTS: ${label} -> ${resolved} does not exist on this machine. Nothing was written.`);
        }
        let st; try { st = statSync(resolved); } catch { st = null; }
        if (st && st.isDirectory()) {
          // A directory IS a legal request — expand it. Silently uploading zero
          // files was worse than a clear walk, and refusing it sent the caller to
          // hand-enumerate every path.
          const walk = (dir, prefix) => {
            for (const name of readdirSync(dir).sort()) {
              if (name === '.git' || name === 'node_modules') continue;
              const child = join(dir, name);
              const childSt = statSync(child);
              // The repo key IS the destination prefix: files: {"services": <dir>}
              // must land at services/… on the remote — starting the walk at ''
              // put the first file at the repo ROOT and overwrote whatever lived
              // there (verified: it clobbered this repo's README).
              if (childSt.isDirectory()) walk(child, `${prefix}/${name}`);
              else fileJobs.push({ repoPath: `${prefix}/${name}`, localPath: child, resolved: child });
            }
          };
          const before = fileJobs.length;
          walk(resolved, repoPath);
          const added = fileJobs.length - before;
          if (added === 0) throw new Error(`BAD ARGUMENTS: ${label} -> ${resolved} is an EMPTY directory — there is nothing to upload. Nothing was written.`);
          expandedDirs.push({ repo_path: repoPath, local_path: resolved, files_added: added });
          continue;
        }
        fileJobs.push({ repoPath, localPath: raw, resolved });
      }
      // Resolve base commit
      const ref = await rest({ endpoint: `repos/${a.owner}/${a.repo}/git/ref/heads/${encodeURIComponent(a.branch)}` }, sig);
      const baseSha = ref.data?.object?.sha;
      if (!baseSha) throw new Error(`Branch ${a.branch} not found.`);
      // Concurrency guard (opt-in): the op used to read the branch head and
      // commit on top of it with no way to say "I meant the version I saw".
      // A concurrent push to the same files then disappeared without a word.
      if (a.expected_head !== undefined && String(a.expected_head).trim() !== '') {
        const want = String(a.expected_head).trim();
        if (want.toLowerCase() !== String(baseSha).toLowerCase()) {
          throw new Error(
            `BAD ARGUMENTS: expected_head is ${want} but "${a.branch}" is at ${baseSha} — the branch moved since you read it. ` +
            `Re-read the branch (get_commit / list_branches), rebase your files onto ${baseSha}, then push again. Nothing was written.`,
          );
        }
      }
      const baseCommit = await rest({ endpoint: `repos/${a.owner}/${a.repo}/git/commits/${baseSha}` }, sig);
      const baseTreeSha = baseCommit.data?.tree?.sha;
      // ── blob upload: PARALLEL + resumable ──────────────────────────────────
      // The serial loop was the real "multi-file push always fails": N files = N
      // sequential round trips, and at this machine's measured 12-15% connection
      // -reset rate a 30-file push died with probability 1-(1-p)^30 ≈ 99%. Blobs
      // are content-addressed, so N parallel POSTs are exactly as safe as one —
      // same SHA for the same bytes, no ordering, no duplicate objects.
      const CONCURRENCY = Math.min(Math.max(Number(a.parallel ?? 6), 1), 12);
      // Upload ONE blob with per-attempt retry. Rest() retries idempotent verbs,
      // but its loop is per-call; here we also distinguish "reset mid-flight"
      // from "bad request" so a caller retrying the whole op skips finished work.
      const uploadBlob = async (contentBody, label) => {
        let lastErr;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            return await rest({ endpoint: `repos/${a.owner}/${a.repo}/git/blobs`, method: 'POST', body: contentBody }, sig);
          } catch (e) {
            lastErr = e;
            const msg = String(e?.message ?? e);
            const transient = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|UND_ERR_|Network failure|CALL TIMED OUT|fetch failed|aborted/i.test(msg);
            if (!transient || attempt === 3 || sig?.aborted) break;
            await new Promise((r) => setTimeout(r, 400 * 2 ** (attempt - 1)));
          }
        }
        throw new Error(`${label}: ${String(lastErr?.message ?? lastErr).split('\n')[0]}`);
      };

      // Prepare every job's payload first (disk reads are local and cheap).
      const jobs = [];
      for (const { repoPath, resolved } of fileJobs) {
        const content = readFileSync(resolved);
        const isText = content.length < 8_000_000 && !content.slice(0, 8000).some(b => b === 0);
        jobs.push({
          repoPath,
          bytes: content.length,
          body: isText
            ? { content: content.toString('utf8'), encoding: 'utf-8' }
            : { content: content.toString('base64'), encoding: 'base64' },
        });
      }
      for (const [p, text] of Object.entries(a.content_map ?? {})) {
        jobs.push({ repoPath: p, bytes: Buffer.byteLength(String(text), 'utf8'), body: { content: String(text), encoding: 'utf-8' } });
      }
      if (jobs.length === 0) throw new Error('No files provided (use files or content_map).');

      // Worker-pool over the jobs. Per-file results make the failure report name
      // the exact keys that failed, and the caller can re-run the op — the
      // already-uploaded blobs are the same SHAs, so nothing is wasted.
      const entries = [];
      const failures = [];
      let next = 0;
      const worker = async () => {
        for (;;) {
          const i = next++;
          if (i >= jobs.length || sig?.aborted) return;
          const j = jobs[i];
          try {
            const blob = await uploadBlob(j.body, `files[${JSON.stringify(j.repoPath)}]`);
            entries.push({ path: j.repoPath, mode: '100644', type: 'blob', sha: blob.data?.sha, bytes: j.bytes });
          } catch (e) {
            failures.push({ path: j.repoPath, error: String(e?.message ?? e).slice(0, 200) });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));
      entries.sort((x, y) => x.path.localeCompare(y.path));
      if (failures.length) {
        throw new Error(
          `PARTIAL UPLOAD: ${failures.length} of ${jobs.length} blob(s) failed after retries — nothing was committed, and re-running this op will reuse the ${jobs.length - failures.length} already-uploaded blob(s) (content-addressed, so the retry is free). `
          + `Failed: ${failures.slice(0, 6).map((f) => `${f.path} (${f.error.slice(0, 60)})`).join('; ')}${failures.length > 6 ? ' …' : ''}`,
        );
      }
      // Create tree + commit + update ref
      const tree = await rest({ endpoint: `repos/${a.owner}/${a.repo}/git/trees`, method: 'POST', body: { base_tree: baseTreeSha, tree: entries } }, sig);
      const commit = await rest({ endpoint: `repos/${a.owner}/${a.repo}/git/commits`, method: 'POST', body: { message: a.message, tree: tree.data?.sha, parents: [baseSha] } }, sig);
      const upd = await rest({ endpoint: `repos/${a.owner}/${a.repo}/git/refs/heads/${encodeURIComponent(a.branch)}`, method: 'PATCH', body: { sha: commit.data?.sha } }, sig);
      return {
        status: upd.status,
        data: {
          commit_sha: commit.data?.sha,
          tree_sha: tree.data?.sha,
          // Echo the base so the caller can verify what this commit was built on
          // — and pass it back as expected_head on the NEXT push to detect races.
          base_sha: baseSha,
          base_sha_is: `${a.owner}/${a.repo}@${a.branch}`,
          base_tree_sha: baseTreeSha,
          files: entries.map(e => e.path),
          file_count: entries.length,
          ...(expandedDirs.length ? { expanded_directories: expandedDirs } : {}),
          branch: a.branch,
          html_url: commit.data?.html_url,
        },
      };
    },
  },
  delete_issue: {
    desc: "DELETE an issue (IRREVERSIBLE). Uses the GraphQL deleteIssue mutation - the REST route answers 404 unless you are an organization owner. Works on issues you authored; pull requests are rejected.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Issue number (NOT a pull request)." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion." }
    },
    required: ["owner", "repo", "issue_number", "confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
      if (a.confirm !== true) throw new Error("confirm must be true to run a deletion.");
      const issue = await rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}` }, sig);
      const nodeId = issue.data?.node_id;
      if (!nodeId) throw new Error("Could not resolve the issue node ID.");
      if (String(nodeId).startsWith("PR_")) {
        throw new Error("That number is a pull request, not an issue - pull requests cannot be deleted, only closed.");
      }
      return graphqlCall({
        query: "mutation($id: ID!) { deleteIssue(input: {issueId: $id}) { clientMutationId } }",
        variables: { id: nodeId },
      }, sig);
    },
  },
  delete_file: {
    desc: "Delete ONE file from a GitHub repository (one commit). The path must be a FILE: a directory path is refused here (directories are not file objects — there is no one-call recursive delete; see hint in the error). `sha` is the blob SHA from get_file_contents on that file.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      path: { type: "string", description: "FILE path to delete. A directory path is refused — GitHub has no one-call recursive delete; list it with get_file_contents and delete each file." },
      message: { type: "string", description: "Commit message." },
      branch: { type: "string", description: "Branch to commit the deletion to." },
      sha: { type: "string", description: "Blob SHA of the file being deleted (required; from get_file_contents)." }
    },
    required: ["owner","repo","path","message","sha"],
    readOnly: false,
    run: async (a, sig) => {
      const cleanPath = String(a.path).replace(/^\/+/, '');
      // Type-check BEFORE the DELETE: the contents API answers a directory path
      // with either 409 (sha mismatch semantics) or 422 "is a directory" — neither
      // tells the caller what to do instead, and a field report shows an agent
      // reading a 422 as "delete everything under it" and cascading deletes.
      // One cheap GET decides: file → proceed; dir → refuse with the exit.
      // NO `fields` here: rest() normalizes a bare array (the directory shape)
      // into {items,count} BEFORE we see it, which destroys the exact signal this
      // check depends on. Keep the probe verbatim (with detail to skip the wash)
      // and read the raw shape.
      const probe = await rest({
        endpoint: `repos/${a.owner}/${a.repo}/contents/${cleanPath}${a.branch ? `?ref=${encodeURIComponent(a.branch)}` : ''}`,
        detail: true,
      }, sig);
      const probeBody = probe?.data;
      const rawEntries = Array.isArray(probeBody) ? probeBody
        : (probeBody && typeof probeBody === 'object' && Array.isArray(probeBody.items) ? probeBody.items : null);
      const isDir = rawEntries !== null || probeBody?.type === 'dir' || probeBody?.type === 'tree';
      if (isDir) {
        const listing = rawEntries ?? [];
        const names = listing.slice(0, 12).map((e) => `${e?.path ?? '?'}${e?.type === 'dir' || e?.type === 'tree' ? '/' : ''}`);
        throw new Error(
          `BAD ARGUMENTS: "${cleanPath}" is a DIRECTORY (${listing.length}${listing.length >= 12 ? '+' : ''} entries), and delete_file removes ONE file — GitHub has no one-call recursive delete, so nothing was deleted. `
          + `Delete each file individually (entries: ${names.join(', ')}${listing.length > 12 ? ' …' : ''}), `
          + `or remove the whole directory in ONE commit with push_files' sibling trick: build a tree via op=raw POST /repos/{o}/{r}/git/trees with base_tree and {path, sha: null} entries, then commit it.`,
        );
      }
      if (probeBody?.type === 'file' && probeBody?.sha && String(probeBody.sha) !== String(a.sha).trim()) {
        throw new Error(
          `BAD ARGUMENTS: sha ${a.sha} does not match the current blob of "${cleanPath}" (${probeBody.sha}) — the file changed since you read it. `
          + `Re-read it with get_file_contents and pass the fresh sha. Nothing was deleted.`,
        );
      }
      const body = { message: a.message, sha: a.sha };
      if (a.branch) body.branch = a.branch;
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/contents/${cleanPath}`, method: 'DELETE', body }, sig);
    },
  },
  get_file_blame: {
    desc: "Get git blame for a file: which commit last modified each line. Uses the GraphQL blame API (no REST blame endpoint exists).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      path: { type: "string", description: "File path." },
      ref: { type: "string", description: "Branch or SHA. Defaults to the default branch." }
    },
    required: ["owner","repo","path"],
    readOnly: true,
    run: async (a, sig) => {
      const expr = a.ref || 'HEAD';
      const query = `query($owner: String!, $repo: String!, $expr: String!, $path: String!) {
        repository(owner: $owner, name: $repo) {
          object(expression: $expr) {
            ... on Commit { blame(path: $path) { ranges { startingLine endingLine age commit { oid abbreviatedOid author { name email } committedDate message } } } }
          }
        }
      }`;
      // ONE transport for GraphQL (graphqlCall): it carries auth, retry and the
      // honest cause-unwrapping. This op used to inline its own fetch AND fire a
      // junk `rest({endpoint:'placeholder'})` first — two network calls per blame,
      // no retry, and a bare "fetch failed" whenever the connection blipped.
      const r = await graphqlCall({ query, variables: { owner: a.owner, repo: a.repo, expr, path: a.path } }, sig);
      const ranges = r?.data?.data?.repository?.object?.blame?.ranges ?? [];
      return { status: r?.status ?? 200, data: { path: a.path, ref: expr, ranges, range_count: ranges.length } };
    },
  },
  create_repository: {
    desc: "Create a new GitHub repository in your account or an organization.",
    params: {
      name: { type: "string", description: "Repository name." },
      description: { type: "string", description: "Repository description." },
      private: { type: "boolean", description: "Whether the repo is private. Default false (public)." },
      auto_init: { type: "boolean", description: "Initialize with README. Default false." },
      org: { type: "string", description: "Organization login to create under (omit for personal account)." }
    },
    required: ["name"],
    readOnly: false,
    run: async (a, sig) => {
      const body = { name: a.name, private: !!a.private, auto_init: !!a.auto_init };
      if (a.description) body.description = a.description;
      return rest({ endpoint: a.org ? `orgs/${a.org}/repos` : 'user/repos', method: 'POST', body }, sig);
    },
  },
  fork_repository: {
    desc: "Fork a repository to your account or an organization.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      org: { type: "string", description: "Organization to fork into (omit for personal account)." }
    },
    required: ["owner","repo"],
    readOnly: false,
    run: async (a, sig) => {
      const body = a.org ? { organization: a.org } : {};
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/forks`, method: 'POST', body }, sig);
    },
  },
  list_branches: {
    desc: "List branches in a repository.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      page: { type: "integer", description: "Page number (default 1)." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      if (a.page) q.set('page', String(a.page));
      if (a.per_page) q.set('per_page', String(a.per_page));
      const qs = q.toString() ? `?${q}` : '';
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/branches${qs}`, fields: a.fields ?? 'name,commit,protected', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    },
  },
  list_commits: {
    desc: "List commits of a branch in a repository, most recent first.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      sha: { type: "string", description: "Branch or SHA to list from." },
      path: { type: "string", description: "Only commits touching this file path." },
      page: { type: "integer", description: "Page number." },
      per_page: { type: "integer", description: "Results per page (max 100)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      if (a.sha) q.set('sha', a.sha);
      if (a.path) q.set('path', a.path);
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/commits?${q}`, fields: a.fields ?? 'sha,commit.message,commit.author.date,author.login', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    },
  },
  get_commit: {
    desc: "Get details of a single commit, including the file-level diff stats.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      sha: { type: "string", description: "Commit SHA (or branch name)." }
    },
    required: ["owner","repo","sha"],
    readOnly: true,
    run: async (a, sig) => {
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/commits/${a.sha}`, fields: a.fields ?? 'sha,commit.message,commit.author,author.login,stats,files', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    },
  },
  list_tags: {
    desc: "List git tags in a repository.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      page: { type: "integer", description: "Page number." },
      per_page: { type: "integer", description: "Results per page (max 100)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/tags?${q}`, fields: a.fields ?? 'name,commit', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    },
  },
  get_tag: {
    desc: "Get details of a git tag object (annotated tag info).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      tag_sha: { type: "string", description: "Tag object SHA (from list_tags commit.sha)." }
    },
    required: ["owner","repo","tag_sha"],
    readOnly: true,
    run: async (a, sig) => rest({ endpoint: `repos/${a.owner}/${a.repo}/git/tags/${a.tag_sha}` }, sig),
  },
  list_releases: {
    desc: "List releases in a repository. Default per_page is 5 and each release's assets are SUMMARIZED to names + asset_count (that answers \"what is the latest version, and for which platforms\"); pass assets:\"full\" or fields:\"assets.browser_download_url\" when you actually need sizes and download URLs. For one version prefer get_latest_release.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      page: { type: "integer", description: "Page number." },
      per_page: { type: "integer", description: "Releases per page (max 100). Default 5 — each one ships its asset list, so raise it only when you need the history." },
      assets: { type: "string", description: "Default \"summary\": asset names + asset_count. \"full\" returns id/size/download_count/browser_download_url per asset. Ignored when fields is given (fields is the exact whitelist)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      if (a.page) q.set('page', String(a.page));
      // 30 was the API default, not a good one: the question this op answers most
      // often is "what is the latest version", and every release drags its whole
      // asset list along (12 assets × ~200B = 2.4KB per version).
      q.set('per_page', String(a.per_page ?? 5));
      const res = await rest({ endpoint: `repos/${a.owner}/${a.repo}/releases?${q}`, fields: a.fields ?? 'tag_name,name,published_at,prerelease,assets', fieldsStrict: !!a.fields, detail: a.detail, budget: FIELD_BUDGETS }, sig);
      // Shrink each release's assets to lean columns ONLY when the caller did
      // not give an explicit fields whitelist (user fields = exact request).
      if (!a.fields && !a.detail) res.data = projectArrays(res.data, ['assets']);
      // …and then SUMMARIZE them by default. Five columns per asset is still
      // ~200B × 12 assets = 2.4KB per release, and 91% of the answer to "what
      // is the latest version" was download URLs nobody had asked for. The
      // count and the platform names answer that question; the URLs are one
      // `fields:"assets.browser_download_url"` (or get_latest_release) away.
      if (!a.fields && !a.detail && a.assets !== 'full') {
        const summarize = (rel) => {
          if (!rel || typeof rel !== 'object' || !Array.isArray(rel.assets)) return rel;
          const { assets, ...rest } = rel;
          return { ...rest, asset_count: assets.length, assets: assets.map((x) => x?.name).filter(Boolean) };
        };
        res.data = Array.isArray(res.data)
          ? res.data.map(summarize)
          : { ...res.data, items: (res.data?.items ?? []).map(summarize) };
        res.data._assets_summary = 'asset names + asset_count only. Pass assets:"full" for id/size/download_count/download URL per asset, or fields:"assets.browser_download_url".';
      }
      return res;
    },
  },
  get_latest_release: {
    desc: "Get the latest release of a repository.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const res = await rest({ endpoint: `repos/${a.owner}/${a.repo}/releases/latest`, fields: a.fields ?? 'tag_name,name,published_at,html_url,assets', fieldsStrict: !!a.fields, detail: a.detail, budget: FIELD_BUDGETS }, sig);
      if (!a.fields && !a.detail) res.data = projectArrays(res.data, ['assets']);
      return res;
    },
  },
  get_release_by_tag: {
    desc: "Get a specific release by its tag name.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      tag: { type: "string", description: "Tag name, e.g. v1.2.0." }
    },
    required: ["owner","repo","tag"],
    readOnly: true,
    run: async (a, sig) => {
      const res = await rest({ endpoint: `repos/${a.owner}/${a.repo}/releases/tags/${encodeURIComponent(a.tag)}`, ...(a.fields ? { fields: a.fields, fieldsStrict: true } : {}), ...(a.detail ? { detail: true } : {}), budget: FIELD_BUDGETS }, sig);
      if (!a.fields && !a.detail && res.data && typeof res.data === 'object' && Array.isArray(res.data.assets)) {
        res.data = projectArrays(res.data, ['assets']);
      }
      return res;
    },
  },
  list_repository_collaborators: {
    desc: "List collaborators of a repository.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      page: { type: "integer", description: "Page number." },
      per_page: { type: "integer", description: "Results per page." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/collaborators?${q}`, fields: a.fields ?? 'login,permissions', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    },
  },
  list_issues: {
    desc: "List issues in a repository (includes PRs; filter with is: qualifier via state or labels).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      state: { type: "string", description: "open, closed, or all. Default open." },
      labelFilter: { type: "string", description: "Comma-separated label names to filter by." },
      sort: { type: "string", description: "created, updated, or comments." },
      page: { type: "integer", description: "Page number." },
      per_page: { type: "integer", description: "Results per page (max 100)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => { const mapped = { ...a }; mapped.labels = mapped.labelFilter; delete mapped.labelFilter; return (async (a, sig) => {
      const q = new URLSearchParams();
      q.set('state', a.state ?? 'open');
      if (a.labels) q.set('labels', a.labels);
      if (a.sort) q.set('sort', a.sort);
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/issues?${q}`, fields: a.fields ?? 'number,title,state,user.login,labels.name,created_at,updated_at,pull_request', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    })(mapped, sig); },
  },
  issue_read: {
    desc: "Get details of a specific issue (body, labels, assignees, state). The `comments` field is only a COUNT — to read the actual comments use list_issue_comments.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Issue number." }
    },
    required: ["owner","repo","issue_number"],
    readOnly: true,
    run: async (a, sig) => rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}` }, sig),
  },
  list_issue_comments: {
    desc: "List an issue's (or PR's) comments with author, body and timestamps. Use this to READ the discussion — issue_read only returns the comment COUNT. Newest-first is NOT guaranteed; GitHub returns oldest-first. Paginate with per_page/page.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Issue or PR number." },
      since: { type: "string", description: "ISO timestamp — only comments updated after this." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." },
      page: { type: "integer", description: "Page number." },
      fields: { type: "string", description: "Field projection, e.g. \"user.login,body,created_at\". Default keeps the readable essentials." },
    },
    required: ["owner", "repo", "issue_number"],
    readOnly: true,
    run: async (a, sig) => {
      const q = [];
      if (a.since) q.push(`since=${encodeURIComponent(a.since)}`);
      if (a.per_page) q.push(`per_page=${a.per_page}`);
      if (a.page) q.push(`page=${a.page}`);
      const qs = q.length ? '?' + q.join('&') : '';
      const res = await rest({
        endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}/comments${qs}`,
        fields: a.fields ?? 'id,user.login,body,created_at,updated_at,author_association,html_url', fieldsStrict: !!a.fields, detail: a.detail,
      }, sig);
      return res;
    },
  },
  list_pull_request_comments: {
    desc: "List a pull request's REVIEW (inline/code) comments — the ones attached to specific lines. For the general PR conversation use list_issue_comments with the PR number instead.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "Pull request number." },
      sort: { type: "string", description: "created (default) or updated." },
      direction: { type: "string", description: "asc or desc." },
      since: { type: "string", description: "ISO timestamp filter." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." },
      page: { type: "integer", description: "Page number." },
      fields: { type: "string", description: "Field projection, e.g. \"user.login,body,path,line\"." },
    },
    required: ["owner", "repo", "pull_number"],
    readOnly: true,
    run: async (a, sig) => {
      const q = [];
      if (a.sort) q.push(`sort=${encodeURIComponent(a.sort)}`);
      if (a.direction) q.push(`direction=${encodeURIComponent(a.direction)}`);
      if (a.since) q.push(`since=${encodeURIComponent(a.since)}`);
      if (a.per_page) q.push(`per_page=${a.per_page}`);
      if (a.page) q.push(`page=${a.page}`);
      const qs = q.length ? '?' + q.join('&') : '';
      return rest({
        endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/comments${qs}`,
        fields: a.fields ?? 'id,user.login,body,path,line,created_at,html_url', fieldsStrict: !!a.fields, detail: a.detail,
      }, sig);
    },
  },
  issue_write: {
    desc: "Create a new issue or update an existing one. Update mode requires issue_number; then only provided fields change.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "EXISTING issue number to update (omit to create)." },
      title: { type: "string", description: "Issue title (required on create)." },
      body: { type: "string", description: "Issue body (markdown)." },
      labels: { type: "array", description: "Labels to set (replaces existing on update)." },
      assignees: { type: "array", description: "Logins to assign (replaces existing on update)." },
      state: { type: "string", description: "open or closed (update only)." },
      state_reason: { type: "string", description: "completed or not_planned (when closing)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      if (a.issue_number !== undefined && a.issue_number !== null) {
        const body = {};
        if (a.title !== undefined) body.title = a.title;
        if (a.body !== undefined) body.body = a.body;
        if (a.labels !== undefined) body.labels = a.labels;
        if (a.assignees !== undefined) body.assignees = a.assignees;
        if (a.state !== undefined) { body.state = a.state; if (a.state_reason) body.state_reason = a.state_reason; }
        return rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}`, method: 'PATCH', body }, sig);
      }
      if (!a.title) throw new Error('title is required when creating an issue.');
      const body = { title: a.title };
      if (a.body !== undefined) body.body = a.body;
      if (a.labels !== undefined) body.labels = a.labels;
      if (a.assignees !== undefined) body.assignees = a.assignees;
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/issues`, method: 'POST', body }, sig);
    },
  },
  add_issue_comment: {
    desc: "Add a comment to an issue or pull request.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Issue or PR number." },
      text: { type: "string", description: "Comment body (markdown)." }
    },
    required: ["owner","repo","issue_number","text"],
    readOnly: false,
    run: async (a, sig) => { const mapped = { ...a, body: a.text ?? a.body, text: a.text ?? a.body }; return (async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}/comments`, method: 'POST', body: { body: a.body } }, sig))(mapped, sig); },
  },
  update_issue_comment: {
    desc: "Update the body of an existing issue/PR conversation comment.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      comment_id: { type: "integer", description: "Comment ID." },
      text: { type: "string", description: "New comment body." }
    },
    required: ["owner","repo","comment_id","text"],
    readOnly: false,
    run: async (a, sig) => { const mapped = { ...a, body: a.text ?? a.body, text: a.text ?? a.body }; return (async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/comments/${a.comment_id}`, method: 'PATCH', body: { body: a.body } }, sig))(mapped, sig); },
  },
  update_issue_labels: {
    desc: "Replace the labels of an issue (empty array clears all).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Issue number." },
      labels: { type: "array", description: "Full label list to set." }
    },
    required: ["owner","repo","issue_number","labels"],
    readOnly: false,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}/labels`, method: 'PUT', body: { labels: a.labels } }, sig),
  },
  update_issue_assignees: {
    desc: "Replace the assignees of an issue (empty array clears all).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Issue number." },
      assignees: { type: "array", description: "Full assignee login list to set." }
    },
    required: ["owner","repo","issue_number","assignees"],
    readOnly: false,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}/assignees`, method: 'PUT', body: { assignees: a.assignees } }, sig),
  },
  add_issue_reaction: {
    desc: "Add a reaction to an issue or PR. content: +1, -1, laugh, confused, heart, hooray, rocket, eyes.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Issue or PR number." },
      content: { type: "string", description: "Reaction type: +1, -1, laugh, confused, heart, hooray, rocket, eyes." }
    },
    required: ["owner","repo","issue_number","content"],
    readOnly: false,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}/reactions`, method: 'POST', body: { content: a.content } }, sig),
  },
  remove_issue_reaction: {
    desc: "Remove a reaction from an issue or PR.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Issue or PR number." },
      content: { type: "string", description: "Reaction type to remove." }
    },
    required: ["owner","repo","issue_number","content"],
    readOnly: false,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}/reactions/${a.content}`, method: 'DELETE' }, sig),
  },
  add_issue_comment_reaction: {
    desc: "Add a reaction to an issue/PR comment.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      comment_id: { type: "integer", description: "Comment ID." },
      content: { type: "string", description: "Reaction type." }
    },
    required: ["owner","repo","comment_id","content"],
    readOnly: false,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/comments/${a.comment_id}/reactions`, method: 'POST', body: { content: a.content } }, sig),
  },
  remove_issue_comment_reaction: {
    desc: "Remove a reaction from an issue/PR comment.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      comment_id: { type: "integer", description: "Comment ID." },
      content: { type: "string", description: "Reaction type." }
    },
    required: ["owner","repo","comment_id","content"],
    readOnly: false,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/comments/${a.comment_id}/reactions/${a.content}`, method: 'DELETE' }, sig),
  },
  sub_issue_write: {
    desc: "Add a sub-issue to a parent issue (GitHub issue hierarchy).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Parent issue number." },
      sub_issue_id: { type: "integer", description: "ID (not number) of the issue to attach as sub-issue." }
    },
    required: ["owner","repo","issue_number","sub_issue_id"],
    readOnly: true,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}/sub_issues`, method: 'POST', body: { sub_issue_id: a.sub_issue_id } }, sig),
  },
  remove_sub_issue: {
    desc: "Remove a sub-issue from a parent issue.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Parent issue number." },
      sub_issue_id: { type: "integer", description: "Sub-issue ID to detach." }
    },
    required: ["owner","repo","issue_number","sub_issue_id"],
    readOnly: false,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}/sub_issue`, method: 'DELETE', body: { sub_issue_id: a.sub_issue_id } }, sig),
  },
  reprioritize_sub_issue: {
    desc: "Reprioritize (reorder) a sub-issue relative to other sub-issues. Provide exactly one of after_id or before_id.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Parent issue number." },
      sub_issue_id: { type: "integer", description: "Sub-issue ID to reorder." },
      after_id: { type: "integer", description: "Place the sub-issue directly after this sub-issue ID." },
      before_id: { type: "integer", description: "Place the sub-issue directly before this sub-issue ID." }
    },
    required: ["owner","repo","issue_number","sub_issue_id"],
    readOnly: false,
    run: async (a, sig) => {
      if ((a.after_id ? 1 : 0) + (a.before_id ? 1 : 0) !== 1) {
        throw new Error('Provide exactly one of after_id or before_id.');
      }
      const body = { sub_issue_id: a.sub_issue_id };
      if (a.after_id) body.after_id = a.after_id;
      if (a.before_id) body.before_id = a.before_id;
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}/sub_issues/priority`, method: 'PATCH', body }, sig);
    },
  },
  issue_dependency_write: {
    desc: "Add or remove an issue dependency relationship (blocked_by/blocking). Method add or remove; type blocked_by or blocking. Cross-repo allowed via related_owner/related_repo.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Subject issue number." },
      method: { type: "string", description: "add or remove." },
      type: { type: "string", description: "blocked_by or blocking." },
      related_issue_number: { type: "integer", description: "The other issue's number." },
      related_owner: { type: "string", description: "Other issue's owner (defaults to owner)." },
      related_repo: { type: "string", description: "Other issue's repo (defaults to repo)." }
    },
    required: ["owner","repo","issue_number","method","type","related_issue_number"],
    readOnly: true,
    run: async (a, sig) => {
      if (!['add', 'remove'].includes(a.method)) throw new Error('method must be add or remove.');
      if (!['blocked_by', 'blocking'].includes(a.type)) throw new Error('type must be blocked_by or blocking.');
      if (a.owner === (a.related_owner ?? a.owner) && a.repo === (a.related_repo ?? a.repo) && a.issue_number === a.related_issue_number) {
        throw new Error('An issue cannot block or depend on itself.');
      }
      // REST identifies the blocking issue by its global database ID -> resolve number -> id.
      const blockingOwner = a.type === 'blocked_by' ? (a.related_owner ?? a.owner) : a.owner;
      const blockingRepo = a.type === 'blocked_by' ? (a.related_repo ?? a.repo) : a.repo;
      const blockingNumber = a.type === 'blocked_by' ? a.related_issue_number : a.issue_number;
      const blockedOwner = a.type === 'blocked_by' ? a.owner : (a.related_owner ?? a.owner);
      const blockedRepo = a.type === 'blocked_by' ? a.repo : (a.related_repo ?? a.repo);
      const blockedNumber = a.type === 'blocked_by' ? a.issue_number : a.related_issue_number;
      const blockingIssue = await rest({ endpoint: `repos/${blockingOwner}/${blockingRepo}/issues/${blockingNumber}`, fields: 'id' }, sig);
      const blockingID = blockingIssue.data?.id;
      if (!blockingID) throw new Error('Could not resolve blocking issue database ID.');
      if (a.method === 'add') {
        return rest({ endpoint: `repos/${blockedOwner}/${blockedRepo}/issues/${blockedNumber}/dependencies/blocked_by`, method: 'POST', body: { issue_id: blockingID } }, sig);
      }
      return rest({ endpoint: `repos/${blockedOwner}/${blockedRepo}/issues/${blockedNumber}/dependencies/blocked_by/${blockingID}`, method: 'DELETE' }, sig);
    },
  },
  set_issue_fields: {
    desc: "Set custom issue-field values (org-level fields: text, number, date, single_select, multi_select) on an issue. Keys are FIELD NAMES as returned by list_issue_fields; values are coerced and validated against each field's data type. By default only the given fields are written; pass replace_all:true to REPLACE every existing field value on the issue.",
    params: {
      owner: { type: "string", description: "Repository owner (the ORGANIZATION that defines the issue fields)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Issue number." },
      fieldValues: { type: "object", description: "Map of field name -> value, e.g. {\"Priority\": \"P1\", \"Estimate\": 3}. single_select takes the option NAME, not its id." },
      replace_all: { type: "boolean", description: "true = PUT (replace ALL field values); default false = POST (set only the given ones)." }
    },
    required: ["owner","repo","issue_number","fieldValues"],
    readOnly: false,
    run: async (a, sig) => {
      const wanted = a.fieldValues;
      if (!wanted || typeof wanted !== 'object' || Array.isArray(wanted) || Object.keys(wanted).length === 0) {
        throw new Error('BAD ARGUMENTS: fieldValues must be an object mapping field name -> value, e.g. {"Priority": "P1"}.');
      }
      // Issue fields are defined on the repository's OWNER (an organization) and
      // addressed by NUMERIC field id — a name alone cannot be sent. The previous
      // implementation skipped this lookup entirely, sent an empty variables map
      // to a GraphQL mutation that needs three IDs, and swallowed the failure
      // into a status-200 result: it reported success while writing nothing.
      const defs = await issueFieldDefs(a.owner, sig);
      if (!defs.length) {
        throw new Error(`No issue fields are defined for owner "${a.owner}" (issue fields are org-level; a user-owned repository has none). Create them with the org's issue-fields API first.`);
      }
      const byName = new Map();
      for (const d of defs) {
        const name = d.name ?? d.issue_field_name;
        if (name) byName.set(String(name).toLowerCase(), d);
      }
      const payload = [];
      const problems = [];
      for (const [rawName, rawValue] of Object.entries(wanted)) {
        const def = byName.get(String(rawName).toLowerCase());
        const fieldId = def?.id ?? def?.issue_field_id;
        if (!def || fieldId === undefined) {
          problems.push(`"${rawName}": no such field (available: ${[...byName.keys()].join(', ')})`);
          continue;
        }
        const coerced = coerceIssueFieldValue(def, rawValue, problems, rawName);
        if (coerced === undefined) continue;
        payload.push({ field_id: fieldId, value: coerced });
      }
      if (!payload.length) throw new Error(`BAD ARGUMENTS: nothing valid to set. ${problems.join('; ')}`);
      const res = await rest({
        endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}/issue-field-values`,
        method: a.replace_all === true ? 'PUT' : 'POST',
        body: { issue_field_values: payload },
      }, sig);
      return {
        status: res?.status ?? 200,
        data: {
          issue_number: a.issue_number,
          mode: a.replace_all === true ? 'replace_all' : 'set_given',
          set: payload.map((p) => ({ field_id: p.field_id, value: p.value })),
          ...(problems.length ? { problems } : {}),
          result: res?.data ?? null,
        },
      };
    },
  },
  issue_dependency_read: {
    desc: "Read an issue's dependency relationships: issues that block it (blocking) or are blocked by it (blocked_by).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Issue number." },
      direction: { type: "string", description: "blocked_by or blocking. Default blocked_by." },
      page: { type: "integer", description: "Page number." },
      per_page: { type: "integer", description: "Results per page (max 100)." }
    },
    required: ["owner","repo","issue_number"],
    readOnly: true,
    run: async (a, sig) => {
      const direction = a.direction ?? 'blocked_by';
      const q = new URLSearchParams();
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}/dependencies/${direction}?${q}`, fields: a.fields ?? 'number,title,state,repository_url', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    },
  },
  list_issue_types: {
    desc: "List supported issue types for a repository or its owner organization. Uses the GraphQL API (REST /issue-types does not exist publicly).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const query = `query($owner: String!, $name: String!) {
        repository(owner: $owner, name: $name) { issueTypes(first: 50) { nodes { id name description isEnabled } } }
      }`;
      return graphqlCall({ query, variables: { owner: a.owner, name: a.repo } }, sig);
    },
  },
  list_issue_fields: {
    desc: "List the custom issue-field DEFINITIONS for a repository's owner (an ORGANIZATION): numeric id, name, data type and, for selects, the option names. Use the `name` keys with set_issue_fields. Issue fields are org-level — personal accounts have none, and an org the token cannot see answers 404.",
    params: {
      owner: { type: "string", description: "Repository owner — the ORGANIZATION that defines the issue fields." }
    },
    required: ["owner"],
    readOnly: true,
    run: async (a, sig) => {
      const defs = await issueFieldDefs(a.owner, sig);
      return {
        status: 200,
        data: {
          owner: a.owner,
          items: defs,
          count: defs.length,
          ...(defs.length ? {} : { _hint: `No issue fields for "${a.owner}". Issue fields are defined per ORGANIZATION; personal accounts have none.` }),
        },
      };
    },
  },
  get_label: {
    desc: "Get a specific label from a repository.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      name: { type: "string", description: "Label name." }
    },
    required: ["owner","repo","name"],
    readOnly: true,
    run: async (a, sig) => rest({ endpoint: `repos/${a.owner}/${a.repo}/labels/${encodeURIComponent(a.name)}` }, sig),
  },
  get_teams: {
    desc: "Get details of the teams the authenticated user belongs to.",
    params: {

    },
    required: [],
    readOnly: true,
    run: async (_a, sig) => rest({ endpoint: 'user/teams' }, sig),
  },
  get_team_members: {
    desc: "Get member usernames of a specific org team.",
    params: {
      org: { type: "string", description: "Organization login." },
      team_slug: { type: "string", description: "Team slug." }
    },
    required: ["org","team_slug"],
    readOnly: true,
    run: async (a, sig) => rest({ endpoint: `orgs/${a.org}/teams/${a.team_slug}/members`, fields: 'login' }, sig),
  },
  list_pull_requests: {
    desc: "List pull requests in a repository. To filter by author, use search_pull_requests with an author: qualifier in the query — a PR list has no author parameter.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      state: { type: "string", description: "open, closed, or all. Default open." },
      base: { type: "string", description: "Filter by base branch." },
      head: { type: "string", description: "Filter by head (user:branch)." },
      sort: { type: "string", description: "created, updated, or popularity." },
      page: { type: "integer", description: "Page number." },
      per_page: { type: "integer", description: "Results per page (max 100)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      q.set('state', a.state ?? 'open');
      if (a.base) q.set('base', a.base);
      if (a.head) q.set('head', a.head);
      if (a.sort) q.set('sort', a.sort);
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls?${q}`, fields: a.fields ?? 'number,title,state,user.login,head.ref,base.ref,created_at,updated_at,draft', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    },
  },
  pull_request_read: {
    desc: "Get details of a specific pull request, optionally its files or diff.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." },
      include: { type: "string", description: "details (default), files, or diff." }
    },
    required: ["owner","repo","pull_number"],
    readOnly: true,
    run: async (a, sig) => {
      if (a.include === 'files') return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/files` }, sig);
      if (a.include === 'diff') return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}`, accept: 'application/vnd.github.diff' }, sig);
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}` }, sig);
    },
  },
  create_pull_request: {
    desc: "Create a new pull request.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      title: { type: "string", description: "PR title." },
      head: { type: "string", description: "Source branch." },
      base: { type: "string", description: "Target branch." },
      text: { type: "string", description: "PR description (markdown)." },
      draft: { type: "boolean", description: "Create as draft." },
      maintainer_can_modify: { type: "boolean", description: "Allow maintainers to edit." }
    },
    required: ["owner","repo","title","head","base"],
    readOnly: false,
    run: async (a, sig) => { const mapped = { ...a, body: a.text ?? a.body, text: a.text ?? a.body }; return (async (a, sig) => {
      const body = { title: a.title, head: a.head, base: a.base, draft: !!a.draft, maintainer_can_modify: !!a.maintainer_can_modify };
      if (a.body !== undefined) body.body = a.body;
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls`, method: 'POST', body }, sig);
    })(mapped, sig); },
  },
  update_pull_request: {
    desc: "Update an existing pull request (title, body, state, branch).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." },
      title: { type: "string", description: "New title." },
      text: { type: "string", description: "New body." },
      state: { type: "string", description: "open or closed." },
      base: { type: "string", description: "New base branch." }
    },
    required: ["owner","repo","pull_number"],
    readOnly: false,
    run: async (a, sig) => { const mapped = { ...a, body: a.text ?? a.body, text: a.text ?? a.body }; return (async (a, sig) => {
      const body = {};
      if (a.title !== undefined) body.title = a.title;
      if (a.body !== undefined) body.body = a.body;
      if (a.state !== undefined) body.state = a.state;
      if (a.base !== undefined) body.base = a.base;
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}`, method: 'PATCH', body }, sig);
    })(mapped, sig); },
  },
  update_pull_request_draft_state: {
    desc: "Mark a pull request as draft or ready for review.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." },
      draft: { type: "boolean", description: "true = draft, false = ready for review." }
    },
    required: ["owner","repo","pull_number","draft"],
    readOnly: false,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}`, method: 'PATCH', body: { draft: a.draft } }, sig),
  },
  merge_pull_request: {
    desc: "Merge a pull request.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." },
      commit_title: { type: "string", description: "Custom merge commit title." },
      commit_message: { type: "string", description: "Custom merge commit message." },
      merge_method: { type: "string", description: "merge (default), squash, or rebase." }
    },
    required: ["owner","repo","pull_number"],
    readOnly: false,
    run: async (a, sig) => {
      const body = {};
      if (a.commit_title) body.commit_title = a.commit_title;
      if (a.commit_message) body.commit_message = a.commit_message;
      if (a.merge_method) body.merge_method = a.merge_method;
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/merge`, method: 'PUT', body }, sig);
    },
  },
  update_pull_request_branch: {
    desc: "Update the PR branch with the latest changes from the base branch (server-side rebase/merge).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." }
    },
    required: ["owner","repo","pull_number"],
    readOnly: false,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/update-branch`, method: 'PUT', body: {} }, sig),
  },
  pull_request_review_write: {
    desc: "Create a review on a PR. event: APPROVE, REQUEST_CHANGES, or COMMENT (submits immediately); omit event to create a pending review (then use submit).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." },
      event: { type: "string", description: "APPROVE, REQUEST_CHANGES, COMMENT, or omit for pending." },
      text: { type: "string", description: "Review body (required unless event is APPROVE)." },
      commit_id: { type: "string", description: "Commit SHA to review (optional)." }
    },
    required: ["owner","repo","pull_number"],
    readOnly: true,
    run: async (a, sig) => { const mapped = { ...a, body: a.text ?? a.body, text: a.text ?? a.body }; return (async (a, sig) => {
      const body = {};
      if (a.event) body.event = a.event;
      if (a.body !== undefined) body.body = a.body;
      if (a.commit_id) body.commit_id = a.commit_id;
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/reviews`, method: 'POST', body }, sig);
    })(mapped, sig); },
  },
  submit_pending_pull_request_review: {
    desc: "Submit a previously created pending PR review.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." },
      event: { type: "string", description: "APPROVE, REQUEST_CHANGES, or COMMENT." },
      text: { type: "string", description: "Final review body." }
    },
    required: ["owner","repo","pull_number","event"],
    readOnly: false,
    run: async (a, sig) => { const mapped = { ...a, body: a.text ?? a.body, text: a.text ?? a.body }; return (async (a, sig) =>
      (async () => { const pendingId = await pendingReviewId(a, sig); await rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/reviews/${pendingId}`, method: 'DELETE' }, sig); const body = { event: a.event }; if (a.body !== undefined) body.body = a.body; if (a.commit_id) body.commit_id = a.commit_id; return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/reviews`, method: 'POST', body }, sig); })())(mapped, sig); },
  },
  delete_pending_pull_request_review: {
    desc: "Delete the current user's pending PR review.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." }
    },
    required: ["owner","repo","pull_number"],
    readOnly: false,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/reviews/${await pendingReviewId(a, sig)}`, method: 'DELETE' }, sig),
  },
  add_comment_to_pending_review: {
    desc: "Add a comment to the current user's pending PR review.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." },
      path: { type: "string", description: "File path the comment anchors to." },
      line: { type: "integer", description: "Line number in the diff." },
      text: { type: "string", description: "Comment text." },
      side: { type: "string", description: "LEFT or RIGHT of the diff." }
    },
    required: ["owner","repo","pull_number","path","line","text"],
    readOnly: false,
    run: async (a, sig) => { const mapped = { ...a, body: a.text ?? a.body, text: a.text ?? a.body }; return (async (a, sig) => {
      const id = await pendingReviewId(a, sig);
      const body = { body: a.body, path: a.path, line: a.line };
      if (a.side) body.side = a.side;
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/reviews/${id}/comments`, method: 'POST', body }, sig);
    })(mapped, sig); },
  },
  add_pull_request_review_comment: {
    desc: "Add a review comment to the current user's pending PR review (alias of add_comment_to_pending_review with reply support).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." },
      path: { type: "string", description: "File path." },
      line: { type: "integer", description: "Line number." },
      text: { type: "string", description: "Comment text." }
    },
    required: ["owner","repo","pull_number","path","line","text"],
    readOnly: false,
    run: async (a, sig) => { const mapped = { ...a, body: a.text ?? a.body, text: a.text ?? a.body }; return (async (a, sig) =>
      (async () => { const pr = await rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}` }, sig); const commitId = a.commit_id ?? pr.data?.head?.sha; if (!commitId) throw new Error('Could not resolve the PR head commit SHA; pass commit_id explicitly.'); const body = { body: a.body, path: a.path, line: a.line, side: a.side ?? 'RIGHT', commit_id: commitId }; return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/comments`, method: 'POST', body }, sig); })())(mapped, sig); },
  },
  add_reply_to_pull_request_comment: {
    desc: "Reply to an existing PR review comment.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." },
      comment_id: { type: "integer", description: "Review comment ID to reply to." },
      text: { type: "string", description: "Reply text." }
    },
    required: ["owner","repo","pull_number","comment_id","text"],
    readOnly: false,
    run: async (a, sig) => { const mapped = { ...a, body: a.text ?? a.body, text: a.text ?? a.body }; return (async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/comments/${a.comment_id}/replies`, method: 'POST', body: { body: a.body } }, sig))(mapped, sig); },
  },
  add_pull_request_review_comment_reaction: {
    desc: "Add a reaction to a PR review comment.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      comment_id: { type: "integer", description: "Review comment ID." },
      content: { type: "string", description: "Reaction type." }
    },
    required: ["owner","repo","comment_id","content"],
    readOnly: false,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/comments/${a.comment_id}/reactions`, method: 'POST', body: { content: a.content } }, sig),
  },
  remove_pull_request_review_comment_reaction: {
    desc: "Remove a reaction from a PR review comment.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      comment_id: { type: "integer", description: "Review comment ID." },
      content: { type: "string", description: "Reaction type." }
    },
    required: ["owner","repo","comment_id","content"],
    readOnly: false,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/comments/${a.comment_id}/reactions/${a.content}`, method: 'DELETE' }, sig),
  },
  resolve_review_thread: {
    desc: "Resolve a PR review thread (no-op if already resolved).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." },
      thread_id: { type: "string", description: "Review thread ID." }
    },
    required: ["owner","repo","pull_number","thread_id"],
    readOnly: true,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/threads/${a.thread_id}/resolve`, method: 'PUT' }, sig),
  },
  unresolve_review_thread: {
    desc: "Unresolve a PR review thread (no-op if unresolved).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." },
      thread_id: { type: "string", description: "Review thread ID." }
    },
    required: ["owner","repo","pull_number","thread_id"],
    readOnly: true,
    run: async (a, sig) =>
      rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/threads/${a.thread_id}/unresolve`, method: 'PUT' }, sig),
  },
  request_pull_request_reviewers: {
    desc: "Request reviewers (users or teams) for a pull request.",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." },
      reviewers: { type: "array", description: "User logins to request." },
      team_reviewers: { type: "array", description: "Team slugs to request." }
    },
    required: ["owner","repo","pull_number"],
    readOnly: false,
    run: async (a, sig) => {
      const body = {};
      if (a.reviewers) body.reviewers = a.reviewers;
      if (a.team_reviewers) body.team_reviewers = a.team_reviewers;
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/requested_reviewers`, method: 'POST', body }, sig);
    },
  },
  search_code: {
    desc: "Code search across GitHub, or inside ONE repository when owner+repo are given (they compose the repo:owner/name qualifier). Other qualifiers: org:, language:, path:, filename:, extension:. GitHub indexes DEFAULT branches only, excludes forks, and allows only ~10 calls/minute — to inspect a repo you ALREADY know, get_tree + get_file_contents (batch reads many files per round trip) is faster and exact.",
    params: {
      query: { type: "string", description: "Code search query, e.g. \"addEventListener repo:owner/name\"." },
      owner: { type: "string", description: "With repo: scope the search to this repository (composed into repo:owner/name). Cannot be combined with a repo: qualifier already present in the query." },
      repo: { type: "string", description: "With owner: scope the search to this repository." },
      page: { type: "integer", description: "Page number." },
      per_page: { type: "integer", description: "Results per page (max 100)." }
    },
    required: ["query"],
    readOnly: true,
    run: async (a, sig) => {
      const q = scopeSearchQuery('search_code', a.query, a);
      const p = new URLSearchParams();
      p.set('q', q);
      if (a.page) p.set('page', String(a.page));
      p.set('per_page', String(a.per_page ?? 20));
      const res = await rest({ endpoint: `search/code?${p}`, fields: a.fields ?? 'total_count,incomplete_results,name,path,repository.full_name,html_url', fieldsStrict: !!a.fields, detail: a.detail }, sig);
      // `fields` is a strict whitelist and `detail` is verbatim — adding a key to
      // either would break the contract those two promise.
      if (a.fields || a.detail) return res;
      return searchResultHints(res, { opName: 'search_code', scopedTo: (a.owner && a.repo) ? `${a.owner}/${a.repo}` : '' });
    },
  },
  search_commits: {
    desc: "Search commits across GitHub, or inside ONE repository when owner+repo are given (composed into repo:owner/name).",
    params: {
      query: { type: "string", description: "Commit search query, e.g. \"fix crash repo:owner/name\"." },
      owner: { type: "string", description: "With repo: scope to this repository (repo:owner/name). Not combinable with a repo: qualifier in the query." },
      repo: { type: "string", description: "With owner: scope to this repository." },
      sort: { type: "string", description: "author-date, committer-date." },
      order: { type: "string", description: "asc or desc." },
      page: { type: "integer", description: "Page number." },
      per_page: { type: "integer", description: "Results per page (max 100)." }
    },
    required: ["query"],
    readOnly: true,
    run: async (a, sig) => {
      const q = scopeSearchQuery('search_commits', a.query, a);
      const p = new URLSearchParams();
      p.set('q', q);
      if (a.sort) p.set('sort', a.sort);
      if (a.order) p.set('order', a.order);
      if (a.page) p.set('page', String(a.page));
      p.set('per_page', String(a.per_page ?? 20));
      const res = await rest({ endpoint: `search/commits?${p}`, accept: 'application/vnd.github.cloak-preview+json', fields: a.fields ?? 'total_count,incomplete_results,sha,commit.message,repository.full_name', fieldsStrict: !!a.fields, detail: a.detail }, sig);
      if (a.fields || a.detail) return res;
      return searchResultHints(res, { opName: 'search_commits', scopedTo: (a.owner && a.repo) ? `${a.owner}/${a.repo}` : '' });
    },
  },
  find_duplicate: {
    desc: "Find likely duplicate issues for an existing issue in the same repository (read-only scoped search).",
    params: {
      owner: { type: "string", description: "Repository owner (user or org)." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Issue to find duplicates of." }
    },
    required: ["owner","repo","issue_number"],
    readOnly: true,
    run: async (a, sig) => {
      const src = await rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/${a.issue_number}` }, sig);
      const title = encodeURIComponent((src.data?.title ?? '').slice(0, 200));
      return rest({ endpoint: `search/issues?q=${title}+repo:${a.owner}/${a.repo}+-number:${a.issue_number}&per_page=10`, fields: a.fields ?? 'total_count,number,title,state,created_at', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    },
  },
  search_repositories: {
    desc: "Find GitHub repositories by name, description, topics, or other metadata.",
    params: {
      query: { type: "string", description: "Search query with GitHub search qualifiers." },
      sort: { type: "string", description: "Sort field." },
      order: { type: "string", description: "asc or desc." },
      page: { type: "integer", description: "Page number." },
      per_page: { type: "integer", description: "Results per page (max 100)." }
    },
    required: ["query"],
    readOnly: true,
    run: async (a, sig) => {
  const q = new URLSearchParams();
  q.set('q', a.query);
  if (a.sort) q.set('sort', a.sort);
  if (a.order) q.set('order', a.order);
  if (a.page) q.set('page', String(a.page));
  q.set('per_page', String(a.per_page ?? 20));
  return rest({ endpoint: `search/repositories?${q}`, fields: a.fields ?? "total_count,full_name,description,stargazers_count,updated_at", fieldsStrict: !!a.fields, detail: a.detail }, sig);
},
  },
  search_issues: {
    desc: "Search issues across GitHub with issue search syntax (is:, author:, label:, repo:).",
    params: {
      query: { type: "string", description: "Search query with GitHub search qualifiers." },
      sort: { type: "string", description: "Sort field." },
      order: { type: "string", description: "asc or desc." },
      page: { type: "integer", description: "Page number." },
      per_page: { type: "integer", description: "Results per page (max 100)." }
    },
    required: ["query"],
    readOnly: true,
    run: async (a, sig) => {
  const q = new URLSearchParams();
  q.set('q', a.query);
  if (a.sort) q.set('sort', a.sort);
  if (a.order) q.set('order', a.order);
  if (a.page) q.set('page', String(a.page));
  q.set('per_page', String(a.per_page ?? 20));
  return rest({ endpoint: `search/issues?${q}`, fields: a.fields ?? "total_count,number,title,state,repository_url,user.login,created_at", fieldsStrict: !!a.fields, detail: a.detail }, sig);
},
  },
  search_pull_requests: {
    desc: "Search pull requests — same syntax as issue search, pre-scoped to is:pr.",
    params: {
      query: { type: "string", description: "Search query with GitHub search qualifiers." },
      sort: { type: "string", description: "Sort field." },
      order: { type: "string", description: "asc or desc." },
      page: { type: "integer", description: "Page number." },
      per_page: { type: "integer", description: "Results per page (max 100)." }
    },
    required: ["query"],
    readOnly: true,
    run: async (a, sig) => {
  const q = new URLSearchParams();
  q.set('q', a.query);
  if (a.sort) q.set('sort', a.sort);
  if (a.order) q.set('order', a.order);
  if (a.page) q.set('page', String(a.page));
  q.set('per_page', String(a.per_page ?? 20));
  return rest({ endpoint: `search/issues?${q}`, fields: a.fields ?? "total_count,number,title,state,repository_url,user.login,created_at", fieldsStrict: !!a.fields, detail: a.detail }, sig);
},
  },
  search_users: {
    desc: "Find GitHub users by username, real name, or other profile information.",
    params: {
      query: { type: "string", description: "Search query with GitHub search qualifiers." },
      sort: { type: "string", description: "Sort field." },
      order: { type: "string", description: "asc or desc." },
      page: { type: "integer", description: "Page number." },
      per_page: { type: "integer", description: "Results per page (max 100)." }
    },
    required: ["query"],
    readOnly: true,
    run: async (a, sig) => {
  const q = new URLSearchParams();
  q.set('q', a.query);
  if (a.sort) q.set('sort', a.sort);
  if (a.order) q.set('order', a.order);
  if (a.page) q.set('page', String(a.page));
  q.set('per_page', String(a.per_page ?? 20));
  return rest({ endpoint: `search/users?${q}`, fields: a.fields ?? "total_count,login,type,score", fieldsStrict: !!a.fields, detail: a.detail }, sig);
},
  },
  commit_file: {
    desc: "Commit an EXISTING local file to a repository path (one commit). The file is read from disk and base64-encoded by the tool — content never passes through context. Use this instead of reading a file and pasting its base64.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      path: { type: "string", description: "Target path in the repository." },
      contentFile: { type: "string", description: "LOCAL FILE PATH to commit (read from disk)." },
      message: { type: "string", description: "Commit message." },
      branch: { type: "string", description: "Branch to commit to." },
      sha: { type: "string", description: "Blob SHA of the file being replaced (required for updates)." }
    },
    required: ["owner","repo","path","contentFile","message"],
    readOnly: false,
    run: async (a, sig) => {
      const body = { message: a.message };
      if (a.branch) body.branch = a.branch;
      let sha = a.sha;
      // Replace-vs-create is decided by a blob SHA only GitHub knows. Callers
      // (and retrying agents) almost never supply it — fetching it when the file
      // already exists makes commit_file idempotent instead of 422-ing on the
      // SECOND commit to the same path. 404 here just means "create", which is fine.
      if (!sha) {
        try {
          const cur = await rest({
            endpoint: `repos/${a.owner}/${a.repo}/contents/${a.path.replace(/^\/+/, '')}${a.branch ? '?ref=' + encodeURIComponent(a.branch) : ''}`,
          }, sig);
          if (cur.data && typeof cur.data === 'object' && cur.data.type === 'file' && typeof cur.data.sha === 'string') sha = cur.data.sha;
        } catch { /* absent → plain create */ }
      }
      if (sha) body.sha = sha;
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/contents/${a.path.replace(/^\/+/, '')}`, method: 'PUT', body, contentFile: a.contentFile }, sig);
    },
  },
};

const ALL_OPS = { ...OP_TABLE };

const DELETE_OPS = {
  delete_repository: {
    desc: "Delete an entire repository (IRREVERSIBLE). Requires the token to carry the delete_repo scope. Confirm the exact owner/repo with the user first.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}`, method: 'DELETE' }, sig);
},
  },
  delete_branch: {
    desc: "Delete a branch (its ref). The default branch cannot be deleted.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      branch: { type: "string", description: "Branch name (not a full ref)." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","branch","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/git/refs/heads/${encodeURIComponent(a.branch)}`, method: 'DELETE' }, sig);
},
  },
  delete_tag: {
    desc: "Delete a tag ref.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      tag: { type: "string", description: "Tag name." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","tag","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/git/refs/tags/${encodeURIComponent(a.tag)}`, method: 'DELETE' }, sig);
},
  },
  delete_release: {
    desc: "Delete a release (and its assets). The git tag is not removed.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      release_id: { type: "integer", description: "Release ID (not the tag)." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","release_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/releases/${a.release_id}`, method: 'DELETE' }, sig);
},
  },
  delete_release_asset: {
    desc: "Delete an uploaded release asset (binary).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      asset_id: { type: "integer", description: "Asset ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","asset_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/releases/assets/${a.asset_id}`, method: 'DELETE' }, sig);
},
  },
  delete_label: {
    desc: "Delete a label from a repository.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      name: { type: "string", description: "Label name." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","name","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/labels/${encodeURIComponent(a.name)}`, method: 'DELETE' }, sig);
},
  },
  delete_comment: {
    desc: "Delete an issue or PR conversation comment (IRREVERSIBLE).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      comment_id: { type: "integer", description: "Comment ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","comment_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/issues/comments/${a.comment_id}`, method: 'DELETE' }, sig);
},
  },
  delete_pull_request_review_comment: {
    desc: "Delete a pull request review comment.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      comment_id: { type: "integer", description: "Review comment ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","comment_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/comments/${a.comment_id}`, method: 'DELETE' }, sig);
},
  },
  delete_pull_request_review: {
    desc: "Delete a submitted pull request review (not just a pending one).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "PR number." },
      review_id: { type: "integer", description: "Review ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","pull_number","review_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/reviews/${a.review_id}`, method: 'DELETE' }, sig);
},
  },
  delete_gist: {
    desc: "Delete a gist.",
    params: {
      gist_id: { type: "string", description: "Gist ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["gist_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `gists/${a.gist_id}`, method: 'DELETE' }, sig);
},
  },
  delete_team_membership: {
    desc: "Remove a user from an organization team.",
    params: {
      org: { type: "string", description: "Organization login." },
      team_slug: { type: "string", description: "Team slug." },
      username: { type: "string", description: "Member login to remove." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["org","team_slug","username","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `orgs/${a.org}/teams/${a.team_slug}/memberships/${a.username}`, method: 'DELETE' }, sig);
},
  },
  delete_issue_type: {
    desc: "Delete an organization-level issue type.",
    params: {
      org: { type: "string", description: "Organization login." },
      issue_type_id: { type: "integer", description: "Issue type ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["org","issue_type_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `orgs/${a.org}/issue-types/${a.issue_type_id}`, method: 'DELETE' }, sig);
},
  },
  delete_custom_property: {
    desc: "Delete an organization-level custom property (issue field) definition.",
    params: {
      org: { type: "string", description: "Organization login." },
      property_id: { type: "integer", description: "Custom property ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["org","property_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `orgs/${a.org}/properties/schema/${a.property_id}`, method: 'DELETE' }, sig);
},
  },
  delete_discussion_category: {
    desc: "Delete a discussion category.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      category_id: { type: "integer", description: "Discussion category ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","category_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/discussion-categories/${a.category_id}`, method: 'DELETE' }, sig);
},
  },
  delete_notification_thread: {
    desc: "Delete (dismiss) a single notification thread.",
    params: {
      thread_id: { type: "string", description: "Notification thread ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["thread_id","confirm"],
    readOnly: false,
    destructive: false,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `notifications/threads/${a.thread_id}`, method: 'DELETE' }, sig);
},
  },
  delete_notification_subscription: {
    desc: "Unsubscribe from a repository's notifications.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","confirm"],
    readOnly: false,
    destructive: false,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/subscription`, method: 'DELETE' }, sig);
},
  },
  delete_star: {
    desc: "Remove a star from a repository (unstar).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","confirm"],
    readOnly: false,
    destructive: false,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `user/starred/${a.owner}/${a.repo}`, method: 'DELETE' }, sig);
},
  },
  delete_deploy_key: {
    desc: "Delete a deploy key from a repository.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      key_id: { type: "integer", description: "Deploy key ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","key_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/keys/${a.key_id}`, method: 'DELETE' }, sig);
},
  },
  delete_environment: {
    desc: "Delete a repository environment (and its secrets).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      environment: { type: "string", description: "Environment name." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","environment","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/environments/${encodeURIComponent(a.environment)}`, method: 'DELETE' }, sig);
},
  },
  delete_secret: {
    desc: "Delete a repository Actions secret.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      secret_name: { type: "string", description: "Secret name." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","secret_name","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/actions/secrets/${encodeURIComponent(a.secret_name)}`, method: 'DELETE' }, sig);
},
  },
  delete_variable: {
    desc: "Delete a repository Actions variable.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      variable_name: { type: "string", description: "Variable name." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","variable_name","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/actions/variables/${encodeURIComponent(a.variable_name)}`, method: 'DELETE' }, sig);
},
  },
  delete_workflow: {
    desc: "Delete a workflow file from a repository.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      workflow_id: { type: "string", description: "Workflow file name or ID (e.g. ci.yml)." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","workflow_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/actions/workflows/${a.workflow_id}`, method: 'DELETE' }, sig);
},
  },
  delete_package_version: {
    desc: "Delete one version of a package (needs delete:packages scope).",
    params: {
      org: { type: "string", description: "Owner login of the package." },
      package_name: { type: "string", description: "Package name." },
      version_id: { type: "string", description: "Package version ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["org","package_name","version_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `orgs/${a.org}/packages/${a.package_name}/versions/${a.version_id}`, method: 'DELETE' }, sig);
},
  },
  delete_package: {
    desc: "Delete an entire package (needs delete:packages scope).",
    params: {
      org: { type: "string", description: "Owner login of the package." },
      package_name: { type: "string", description: "Package name." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["org","package_name","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `orgs/${a.org}/packages/${a.package_name}`, method: 'DELETE' }, sig);
},
  },
  delete_ruleset: {
    desc: "Delete a repository ruleset.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      ruleset_id: { type: "integer", description: "Ruleset ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","ruleset_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/rulesets/${a.ruleset_id}`, method: 'DELETE' }, sig);
},
  },
  delete_ruleset_bypass_actor: {
    desc: "Remove a bypass actor from a repository ruleset.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      ruleset_id: { type: "integer", description: "Ruleset ID." },
      actor_id: { type: "integer", description: "Bypass actor ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","ruleset_id","actor_id","confirm"],
    readOnly: false,
    destructive: false,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/rulesets/${a.ruleset_id}/bypass_actors/${a.actor_id}`, method: 'DELETE' }, sig);
},
  },
  delete_deployment_status: {
    desc: "Delete a deployment status.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      deployment_id: { type: "integer", description: "Deployment ID." },
      status_id: { type: "integer", description: "Deployment status ID." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","deployment_id","status_id","confirm"],
    readOnly: false,
    destructive: false,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/deployments/${a.deployment_id}/statuses/${a.status_id}`, method: 'DELETE' }, sig);
},
  },
  delete_discussion: {
    desc: "Delete a discussion via GraphQL (IRREVERSIBLE). Needs write:discussion scope.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      discussion_number: { type: "integer", description: "Discussion number." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["owner","repo","discussion_number","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
  if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
  const q = await rest({ endpoint: `repos/${a.owner}/${a.repo}/discussions/${a.discussion_number}` }, sig);
  const id = q.data?.node_id;
  if (!id) throw new Error('Could not resolve the discussion node ID.');
  return graphqlCall({ query: 'mutation($id: ID!) { deleteDiscussion(input: {discussionId: $id}) { clientMutationId } }', variables: { id } }, sig);
},
  },
  delete_discussion_comment: {
    desc: "Delete a discussion comment via GraphQL. Takes the COMMENT'S NODE ID (get it from get_discussion, which lists each comment with its id) — the mutation is addressed by that id alone, so owner/repo/discussion_number are not needed and are not accepted.",
    params: {
      comment_id: { type: "string", description: "Discussion comment node ID (DC_…), from get_discussion." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["comment_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
      if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
      const id = String(a.comment_id ?? '').trim();
      if (!id) throw new Error('BAD ARGUMENTS: comment_id is required (the discussion comment node ID from get_discussion).');
      // The mutation is addressed by the comment's global node id. The previous
      // version forwarded `variables: a.variables` — a parameter this op never
      // declared — so the id was never sent and EVERY delete failed on
      // "Variable $id of type ID! was provided invalid value".
      const res = await graphqlCall({
        query: "mutation($id: ID!) { deleteDiscussionComment(input: {id: $id}) { clientMutationId } }",
        variables: { id },
      }, sig);
      return {
        status: 200,
        data: {
          deleted: true,
          comment_id: id,
          ...(res?.data?.data?.deleteDiscussionComment ? { mutation: res.data.data.deleteDiscussionComment } : {}),
        },
      };
    },
  },
  delete_project_item: {
    desc: "Remove an item from a Projects v2 board via GraphQL (the issue/PR itself is NOT deleted, only its card on the board). Needs the board's project_id (PVT_…) and the item_id (PVTI_…, from list_project_items).",
    params: {
      project_id: { type: "string", description: "Project node ID (PVT_…)." },
      item_id: { type: "string", description: "Project item node ID (PVTI_…)." },
      confirm: { type: "boolean", description: "Must be true to execute a deletion. Set it only after the user confirmed." }
    },
    required: ["project_id","item_id","confirm"],
    readOnly: false,
    destructive: true,
    run: async (a, sig) => {
      if (a.confirm !== true) throw new Error('confirm must be true to run a deletion.');
      const projectId = String(a.project_id ?? '').trim();
      const itemId = String(a.item_id ?? '').trim();
      if (!projectId || !itemId) throw new Error('BAD ARGUMENTS: project_id (PVT_…) and item_id (PVTI_…) are both required.');
      // Previously this forwarded `variables: a.variables` (an undeclared param)
      // and never placed project_id/item_id into the variables map, so the
      // mutation could never succeed — confirming did not help.
      const res = await graphqlCall({
        query: "mutation($projectId: ID!, $itemId: ID!) { deleteProjectV2Item(input: {projectId: $projectId, itemId: $itemId}) { deletedItemId } }",
        variables: { projectId, itemId },
      }, sig);
      const deleted = res?.data?.data?.deleteProjectV2Item?.deletedItemId;
      if (!deleted) throw new Error('GitHub did not confirm the deletion — the item may not belong to that board, or the token lacks project write access.');
      return { status: 200, data: { deleted_item_id: deleted, project_id: projectId } };
    },
  },
};
for (const [k, v] of Object.entries(DELETE_OPS)) ALL_OPS[k] = v;

const EXTRA_OPS = {
  list_workflows: {
    desc: "List the CI workflow files in a repository.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      page: { type: "integer", description: "Page number (1-based)." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/actions/workflows?${q}`, method: 'GET', fields: a.fields ?? 'total_count,workflows.id,workflows.name,workflows.path,workflows.state', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    },
  },
  list_workflow_runs: {
    desc: "List workflow runs (status, conclusion, timing, triggering actor). Filter by head_sha to answer \"the run for THIS commit\", which is what CI verification actually needs — branch alone returns whatever ran last on that branch.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      workflow_id: { type: "string", description: "Filter by workflow id or file name." },
      status: { type: "string", description: "Filter: queued, in_progress, completed, failed, cancelled, skipped." },
      branch: { type: "string", description: "Filter by branch." },
      head_sha: { type: "string", description: "Filter by the exact commit SHA the run built. Preferred over branch when verifying a build." },
      actor: { type: "string", description: "Filter by triggering user." },
      page: { type: "integer", description: "Page number (1-based)." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      // EVERY declared filter must reach the URL — page/per_page/branch/actor/status
      // were declared but never applied, so pagination silently returned page 1.
      const q = new URLSearchParams();
      if (a.status) q.set('status', a.status);
      if (a.branch) q.set('branch', a.branch);
      if (a.head_sha) q.set('head_sha', a.head_sha);
      if (a.actor) q.set('actor', a.actor);
      if (a.page) q.set('page', String(a.page));
      if (a.per_page) q.set('per_page', String(a.per_page));
      const qs = q.toString() ? '?' + q.toString() : '';
      const base = a.workflow_id
        ? `repos/${a.owner}/${a.repo}/actions/workflows/${encodeURIComponent(a.workflow_id)}/runs`
        : `repos/${a.owner}/${a.repo}/actions/runs`;
      return rest({ endpoint: base + qs, method: 'GET', fields: a.fields ?? 'total_count,workflow_runs.id,workflow_runs.name,workflow_runs.status,workflow_runs.conclusion,workflow_runs.head_branch,workflow_runs.head_sha,workflow_runs.run_number,workflow_runs.created_at,workflow_runs.html_url', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    },
  },
  get_workflow_run: {
    desc: "Get one workflow run's detail (including its jobs summary).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      run_id: { type: "integer", description: "Numeric ID." }
    },
    required: ["owner","repo","run_id"],
    readOnly: true,
    run: async (a, sig) => {
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/actions/runs/${a.run_id}`, method: 'GET', fields: a.fields ?? 'id,name,status,conclusion,head_branch,run_number,created_at,updated_at,html_url,jobs', fieldsStrict: !!a.fields, detail: a.detail }, sig);
},
  },
  list_workflow_jobs: {
    desc: "List the jobs of a workflow run.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      run_id: { type: "integer", description: "Numeric ID." },
      page: { type: "integer", description: "Page number (1-based)." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." }
    },
    required: ["owner","repo","run_id"],
    readOnly: true,
    run: async (a, sig) => {
  const q = new URLSearchParams();
  if (a.page) q.set('page', String(a.page));
  if (a.per_page) q.set('per_page', String(a.per_page));
  const qs = q.toString() ? '?' + q.toString() : '';
  // steps is what you actually need to see WHICH step failed — it used to be
  // dropped by the default projection, forcing detail:true for CI debugging.
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/actions/runs/${a.run_id}/jobs${qs}`, method: 'GET', fields: a.fields ?? 'total_count,jobs.id,jobs.name,jobs.status,jobs.conclusion,jobs.started_at,jobs.completed_at,jobs.steps.name,jobs.steps.status,jobs.steps.conclusion', fieldsStrict: !!a.fields, detail: a.detail }, sig);
},
  },
  get_job_logs: {
    desc: "Get a job's log. GitHub answers with a 302 to a temporary log URL — the URL is returned so it can be fetched separately (the log itself is a binary/gzip stream and is not inlined).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      job_id: { type: "integer", description: "Numeric ID." }
    },
    required: ["owner","repo","job_id"],
    readOnly: true,
    run: async (a, sig) => {
  const token = findToken();
  const logsUrl = `https://api.github.com/repos/${a.owner}/${a.repo}/actions/jobs/${a.job_id}/logs`;
  // GET → idempotent, so a reset connection retries instead of surfacing a bare
  // "fetch failed" from the one op left that talks to the network directly.
  let r;
  for (let i = 0; ; i++) {
    try {
      r = await fetch(logsUrl, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "dsh-github-lite" },
        redirect: "manual",
        signal: sig,
      });
      break;
    } catch (err) {
      const cause = err?.cause?.code ?? err?.cause?.message ?? err?.message;
      if (i >= 2 || sig?.aborted) throw new Error(`Network failure reaching api.github.com (job logs) after ${i + 1} attempt(s): ${cause}`);
      await new Promise((res) => setTimeout(res, 300 * 2 ** i));
    }
  }
  const location = r.headers.get("location");
  if (r.status === 302 && location) return { status: 302, data: { log_url: location, note: "Temporary URL — fetch it with ctx_fetch_and_index or curl; it expires." } };
  if (!r.ok) throw new Error(`GitHub API ${r.status} for job logs`);
  return { status: r.status, data: { note: "No redirect location returned." } };
},
  },
  list_workflow_artifacts: {
    desc: "List CI artifacts. Pass run_id to list ONE run's artifacts (the CI-safe form — the repo-wide list interleaves every workflow, so picking the newest row silently hands you a different build's file); omit it for the whole repository.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      run_id: { type: "integer", description: "List only this workflow run's artifacts. STRONGLY preferred when fetching a build product." },
      name: { type: "string", description: "Filter by artifact name." },
      page: { type: "integer", description: "Page number (1-based)." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      if (a.name) q.set('name', a.name);
      if (a.page) q.set('page', String(a.page));
      if (a.per_page) q.set('per_page', String(a.per_page));
      const qs = q.toString() ? '?' + q.toString() : '';
      // The repo-wide endpoint was the ONLY one wired up, so a `run_id` was
      // dropped with a note and the caller got every artifact in the repository.
      // That is a silent wrong-build risk: the newest row may belong to a
      // different workflow entirely.
      const base = a.run_id
        ? `repos/${a.owner}/${a.repo}/actions/runs/${a.run_id}/artifacts`
        : `repos/${a.owner}/${a.repo}/actions/artifacts`;
      return rest({ endpoint: base + qs, method: 'GET', fields: a.fields ?? 'total_count,artifacts.id,artifacts.name,artifacts.size_in_bytes,artifacts.expired,artifacts.created_at,artifacts.archive_download_url', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    },
  },
  delete_workflow_artifact: {
    desc: "Delete a workflow artifact (frees storage).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      artifact_id: { type: "integer", description: "Numeric ID." }
    },
    required: ["owner","repo","artifact_id"],
    readOnly: false,
    run: async (a, sig) => {
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/actions/artifacts/${a.artifact_id}`, method: 'DELETE' }, sig);
},
  },
  dispatch_workflow: {
    desc: "Trigger a workflow_dispatch run. GitHub answers 204 with NO body, so this op then looks the new run up (workflow + branch + created after dispatch) and returns data.run_id when it can be identified unambiguously — otherwise data.run_candidates and a hint. Poll it with wait_workflow_run.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      workflow_id: { type: "string", description: "Workflow file name (e.g. build.yml) or numeric id." },
      ref: { type: "string", description: "Branch or tag to run on." },
      inputs: { type: "object", description: "workflow_dispatch inputs." }
    },
    required: ["owner","repo","workflow_id","ref"],
    readOnly: false,
    run: async (a, sig) => {
      // Timestamp BEFORE dispatching: a run created at or after this is a
      // candidate. 60s of skew is allowed because created_at is server-side.
      const dispatchedAt = Date.now();
      const res = await rest({
        endpoint: `repos/${a.owner}/${a.repo}/actions/workflows/${encodeURIComponent(a.workflow_id)}/dispatches`,
        method: 'POST',
        body: { ref: a.ref, ...(a.inputs ? { inputs: a.inputs } : {}) },
      }, sig);

      // Best-effort run identification. Dispatch gives no run id, and "the newest
      // run on the branch" is ambiguous under concurrency — so say so explicitly
      // instead of pretending a guess is the answer.
      const qs = new URLSearchParams({ event: 'workflow_dispatch', per_page: '10' });
      if (a.ref) qs.set('branch', String(a.ref));
      let candidates = [];
      for (const delay of [900, 1600, 2600]) {
        await new Promise((r) => setTimeout(r, delay));
        try {
          const list = await rest({
            endpoint: `repos/${a.owner}/${a.repo}/actions/workflows/${encodeURIComponent(a.workflow_id)}/runs?${qs}`,
            fields: 'workflow_runs.id,workflow_runs.created_at,workflow_runs.head_branch,workflow_runs.status,workflow_runs.event',
          }, sig);
          const items = Array.isArray(list?.data?.items) ? list.data.items : [];
          const cutoff = dispatchedAt - 60_000;
          candidates = items.filter((r) => {
            const created = Date.parse(r.created_at ?? '');
            return Number.isFinite(created) && created >= cutoff;
          });
          if (candidates.length) break;
        } catch { /* a failed lookup must not fail the dispatch that already happened */ }
      }

      const ids = [...new Set(candidates.map((r) => r.id))];
      return {
        status: res?.status ?? 204,
        data: {
          dispatched: true,
          workflow_id: a.workflow_id,
          ref: a.ref,
          ...(a.inputs ? { inputs: a.inputs } : {}),
          ...(ids.length === 1 ? { run_id: ids[0] } : {}),
          ...(ids.length > 1 ? { run_candidates: ids } : {}),
          ...(ids.length === 0
            ? { run_id: null, _hint: 'The run was dispatched but is not listed yet. Wait a few seconds, then call list_workflow_runs (workflow_id + branch, or head_sha) to find it.' }
            : ids.length > 1
              ? { _hint: `${ids.length} runs were created around the same moment — pick the right one from run_candidates (or filter list_workflow_runs by head_sha).` }
              : { _hint: 'Poll this run with wait_workflow_run.' }),
        },
      };
    },
  },
  rerun_workflow_run: {
    desc: "Re-run a workflow run. failed_only:true re-runs just the failed jobs (POST /rerun-failed-jobs); otherwise the whole run is re-run (POST /rerun). enable_debug_logging maps to GitHub's `enable_debug_logging` body field and is sent in BOTH modes.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      run_id: { type: "integer", description: "Numeric ID." },
      enable_debug_logging: { type: "boolean", description: "Re-run with debug logging enabled." },
      failed_only: { type: "boolean", description: "Re-run only the failed jobs (uses the rerun-failed-jobs endpoint)." }
    },
    required: ["owner","repo","run_id"],
    readOnly: false,
    run: async (a, sig) => {
      const failedOnly = a.failed_only === true;
      const endpoint = `repos/${a.owner}/${a.repo}/actions/runs/${a.run_id}/${failedOnly ? 'rerun-failed-jobs' : 'rerun'}`;
      // These three parameters used to be declared and then dropped on the floor:
      // the request carried NO body at all, so enable_debug_logging could never
      // reach GitHub and failed_only silently re-ran everything. `restart_dependencies`
      // does not exist on either Actions endpoint and has been removed.
      const body = { ...(a.enable_debug_logging !== undefined ? { enable_debug_logging: a.enable_debug_logging === true } : {}) };
      const res = await rest({ endpoint, method: 'POST', body }, sig);
      return {
        status: res?.status ?? 200,
        data: {
          run_id: a.run_id,
          mode: failedOnly ? 'failed_jobs_only' : 'whole_run',
          ...(Object.keys(body).length ? { sent: body } : {}),
        },
      };
    },
  },
  cancel_workflow_run: {
    desc: "Cancel an in-progress workflow run.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      run_id: { type: "integer", description: "Numeric ID." }
    },
    required: ["owner","repo","run_id"],
    readOnly: false,
    run: async (a, sig) => {
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/actions/runs/${a.run_id}/cancel`, method: 'POST' }, sig);
},
  },
  list_runners: {
    desc: "List self-hosted runners. Pass `org` for ORGANIZATION-level runners, or owner+repo for repository-level ones.",
    params: {
      org: { type: "string", description: "Organization login — lists org-level runners. Omit to list repo-level runners (then owner+repo are required)." },
      owner: { type: "string", description: "Repository owner (repo-level runners only)." },
      repo: { type: "string", description: "Repository name (repo-level runners only)." },
      page: { type: "integer", description: "Page number (1-based)." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." }
    },
    required: [],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      // `org` was declared but never read: this op only ever hit the REPOSITORY
      // runners endpoint, so org-level runners were unreachable (and required
      // owner+repo made the parameter unusable). Route on what the caller gave.
      let endpoint;
      if (a.org) endpoint = `orgs/${encodeURIComponent(a.org)}/actions/runners?${q}`;
      else if (a.owner && a.repo) endpoint = `repos/${a.owner}/${a.repo}/actions/runners?${q}`;
      else throw new Error('BAD ARGUMENTS: pass `org` for organization runners, or `owner` + `repo` for repository runners.');
      return rest({ endpoint, method: 'GET', fields: a.fields ?? 'total_count,runners.id,runners.name,runners.os,runners.status,runners.busy', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    },
  },
  list_deployments: {
    desc: "List deployments in a repository, with optional ref/environment filters.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      ref: { type: "string", description: "Filter by ref (branch/tag/SHA)." },
      environment: { type: "string", description: "Filter by environment name." },
      page: { type: "integer", description: "Page number (1-based)." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      if (a.ref) q.set('ref', a.ref);
      if (a.environment) q.set('environment', a.environment);
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/deployments?${q}`, method: 'GET', fields: 'items,count' }, sig);
    },
  },
  create_deployment: {
    desc: "Create a deployment.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      ref: { type: "string", description: "SHA or branch to deploy." },
      environment: { type: "string", description: "Target environment." },
      description: { type: "string", description: "Description." },
      transient_environment: { type: "boolean", description: "Mark the environment as transient." },
      production_environment: { type: "boolean", description: "Mark the environment as production." }
    },
    required: ["owner","repo","ref"],
    readOnly: false,
    run: async (a, sig) => {
  const body = { ref: a.ref };
  if (a.environment) body.environment = a.environment;
  if (a.description) body.description = a.description;
  if (a.transient_environment !== undefined) body.transient_environment = a.transient_environment;
  if (a.production_environment !== undefined) body.production_environment = a.production_environment;
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/deployments`, method: "POST", body }, sig);
},
  },
  list_environments: {
    desc: "List the deployment environments of a repository.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      page: { type: "integer", description: "Page number (1-based)." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/environments?${q}`, method: 'GET', fields: a.fields ?? 'total_count,environments.id,environments.name,environments.protection_rules,environments.deployment_branch_policy', fieldsStrict: !!a.fields, detail: a.detail }, sig);
    },
  },
  list_projects: {
    desc: "List Projects v2 boards for an organization, a user, or (owner omitted) the authenticated user. Returns data.items[] of boards with item counts. Paginate with `after` = data.page_info.endCursor.",
    params: {
      owner: { type: "string", description: "Organization or user login; omit for the authenticated user's own boards." },
      first: { type: "integer", description: "How many boards (max 100, default 20)." },
      after: { type: "string", description: "Cursor from data.page_info.endCursor for the next page." }
    },
    required: [],
    readOnly: true,
    run: async (a, sig) => {
      const first = Math.min(Math.max(Number(a.first ?? 20), 1), 100);
      const { res, node } = await projectsV2Query(a, sig, { first, after: a.after, selection: PROJECT_CARD });
      return projectListEnvelope(res, node?.projectsV2, { owner: node?.login ?? a.owner ?? 'viewer' });
    },
  },
  get_project: {
    desc: "Get ONE Projects v2 board by its node ID (starts with PVT_): title, number, url, visibility, short description and item count. Find the ID with op=\"list_projects\".",
    params: {
      project_id: { type: "string", description: "Project node ID (starts with PVT_)." }
    },
    required: ["project_id"],
    readOnly: true,
    run: async (a, sig) => {
      const id = String(a.project_id ?? '').trim();
      if (!/^PVT_[A-Za-z0-9_=-]+$/.test(id)) {
        throw new Error('BAD ARGUMENTS: project_id must be a Projects v2 node ID of the form "PVT_…" (op="list_projects" returns these ids).');
      }
      const res = await graphqlCall({
        query: `query($id: ID!) { node(id: $id) { ... on ProjectV2 { ${PROJECT_CARD_FIELDS} owner { __typename ... on Organization { login } ... on User { login } } } } }`,
        variables: { id },
      }, sig);
      const node = res?.data?.data?.node;
      if (!node) throw new Error(`NOT FOUND: no Projects v2 board with id "${id}" is visible to this token (a classic project, a deleted board, or missing read:project scope all look like this).`);
      return { status: res?.status ?? 200, data: node };
    },
  },
  create_project: {
    desc: "Create a Projects v2 board owned by an organization or (owner omitted) the authenticated user. Returns the new board's id/number/url. `description` is applied as shortDescription with a follow-up updateProjectV2.",
    params: {
      owner: { type: "string", description: "Organization or user login; omit to create under the authenticated user." },
      title: { type: "string", description: "Board title." },
      description: { type: "string", description: "Board description (applied after creation)." }
    },
    required: ["title"],
    readOnly: false,
    run: async (a, sig) => {
      const title = String(a.title ?? '').trim();
      if (!title) throw new Error('BAD ARGUMENTS: title is required to create a board.');
      const owner = await projectOwnerId(a, sig);
      const created = await graphqlCall({
        query: "mutation($ownerId: ID!, $title: String!) { createProjectV2(input: {ownerId: $ownerId, title: $title}) { projectV2 { id title number url public } } }",
        variables: { ownerId: owner.id, title },
      }, sig);
      const project = created?.data?.data?.createProjectV2?.projectV2;
      if (!project?.id) throw new Error('GitHub did not return the created board — the token may lack the "project" scope on this owner.');
      const data = { ...project, owner: owner.login, owner_kind: owner.kind };
      if (typeof a.description === 'string' && a.description.trim()) {
        const upd = await graphqlCall({
          query: "mutation($projectId: ID!, $shortDescription: String!) { updateProjectV2(input: {projectId: $projectId, shortDescription: $shortDescription}) { projectV2 { id shortDescription } } }",
          variables: { projectId: project.id, shortDescription: a.description },
        }, sig);
        data.shortDescription = upd?.data?.data?.updateProjectV2?.projectV2?.shortDescription ?? a.description;
      }
      return { status: 200, data };
    },
  },
  list_project_items: {
    desc: "List the items (issues, PRs, draft issues) on a Projects v2 board, including each item's field values. Returns data.items[]; paginate with `after` = data.page_info.endCursor.",
    params: {
      project_id: { type: "string", description: "Project node ID." },
      first: { type: "integer", description: "How many items (max 100, default 20)." },
      after: { type: "string", description: "Cursor from data.page_info.endCursor for the next page." }
    },
    required: ["project_id"],
    readOnly: true,
    run: async (a, sig) => {
      const id = String(a.project_id ?? '').trim();
      if (!/^PVT_[A-Za-z0-9_=-]+$/.test(id)) {
        throw new Error('BAD ARGUMENTS: project_id must be a Projects v2 node ID of the form "PVT_…" (op="list_projects" returns these ids).');
      }
      const first = Math.min(Math.max(Number(a.first ?? 20), 1), 100);
      const res = await graphqlCall({
        query: `query($id: ID!, $first: Int!, $after: String) {
          node(id: $id) {
            ... on ProjectV2 {
              title
              items(first: $first, after: $after) {
                totalCount
                pageInfo { hasNextPage endCursor }
                nodes {
                  id
                  type
                  content {
                    __typename
                    ... on Issue { number title state url repository { nameWithOwner } }
                    ... on PullRequest { number title state url repository { nameWithOwner } }
                    ... on DraftIssue { title }
                  }
                  fieldValues(first: 20) {
                    nodes {
                      __typename
                      ... on ProjectV2ItemFieldTextValue { text field { ... on ProjectV2FieldCommon { name } } }
                      ... on ProjectV2ItemFieldNumberValue { number field { ... on ProjectV2FieldCommon { name } } }
                      ... on ProjectV2ItemFieldDateValue { date field { ... on ProjectV2FieldCommon { name } } }
                      ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } }
                    }
                  }
                }
              }
            }
          }
        }`,
        variables: { id, first, after: a.after ?? null },
      }, sig);
      const node = res?.data?.data?.node;
      if (!node) throw new Error(`NOT FOUND: no Projects v2 board with id "${id}" is visible to this token.`);
      return projectListEnvelope(res, node.items, { project: node.title, project_id: id });
    },
  },
  add_project_item: {
    desc: "Add an issue or PR to a Projects v2 board. `content_id` is the issue/PR node ID (issue_read returns data.node_id). Adding the same content twice returns the existing item rather than a duplicate.",
    params: {
      project_id: { type: "string", description: "Project node ID." },
      content_id: { type: "string", description: "Content node ID (the issue/PR node_id, e.g. I_kwDO…)." }
    },
    required: ["project_id","content_id"],
    readOnly: false,
    run: async (a, sig) => {
      const project = String(a.project_id ?? '').trim();
      const content = String(a.content_id ?? '').trim();
      if (!/^PVT_[A-Za-z0-9_=-]+$/.test(project)) throw new Error('BAD ARGUMENTS: project_id must be a Projects v2 node ID ("PVT_…").');
      if (!content) throw new Error('BAD ARGUMENTS: content_id must be the issue/PR node ID.');
      const res = await graphqlCall({
        query: "mutation($projectId: ID!, $contentId: ID!) { addProjectV2ItemById(input: {projectId: $projectId, contentId: $contentId}) { item { id } } }",
        variables: { projectId: project, contentId: content },
      }, sig);
      const item = res?.data?.data?.addProjectV2ItemById?.item;
      if (!item?.id) throw new Error('GitHub did not return the added item — check that content_id is an issue/PR node ID the token can see, and that the board accepts items.');
      return { status: 200, data: { project_id: project, content_id: content, item_id: item.id } };
    },
  },
  update_project_item_field: {
    desc: "Set ONE field value on a Projects v2 item. Pick the value by field type: value (text), number_value (number), date_value (ISO date), single_select_option_id (single select). Field and option IDs come from op=graphql or list_issue_fields; item IDs from list_project_items.",
    params: {
      project_id: { type: "string", description: "Project node ID." },
      item_id: { type: "string", description: "Item node ID (PVTI_…)." },
      field_id: { type: "string", description: "Field node ID (PVTF_… or PVTSSF_…)." },
      value: { type: "string", description: "New value for a TEXT field." },
      number_value: { type: "string", description: "Numeric value, for NUMBER fields." },
      date_value: { type: "string", description: "ISO date (YYYY-MM-DD), for DATE fields." },
      single_select_option_id: { type: "string", description: "Option node ID, for SINGLE_SELECT fields." }
    },
    required: ["project_id","item_id","field_id"],
    readOnly: false,
    run: async (a, sig) => {
      const project = String(a.project_id ?? '').trim();
      const item = String(a.item_id ?? '').trim();
      const field = String(a.field_id ?? '').trim();
      if (!project || !item || !field) throw new Error('BAD ARGUMENTS: project_id, item_id and field_id are all required.');
      // GitHub takes a ProjectV2FieldValue union-ish input: exactly ONE member.
      // Guessing wrong here is silent (the mutation succeeds on a no-op), so an
      // ambiguous or missing value is refused instead of defaulted.
      const given = [
        a.single_select_option_id !== undefined ? 'single_select_option_id' : null,
        a.number_value !== undefined ? 'number_value' : null,
        a.date_value !== undefined ? 'date_value' : null,
        (a.value !== undefined && a.value !== null) ? 'value' : null,
      ].filter(Boolean);
      if (given.length === 0) {
        throw new Error('BAD ARGUMENTS: pass the value for the field type — value (text), number_value (number), date_value (YYYY-MM-DD) or single_select_option_id.');
      }
      if (given.length > 1) {
        throw new Error(`BAD ARGUMENTS: exactly one value parameter is allowed, got ${given.join(' + ')}. Send one per call.`);
      }
      const fieldValue = {};
      if (given[0] === 'single_select_option_id') fieldValue.singleSelectOptionId = String(a.single_select_option_id);
      else if (given[0] === 'number_value') {
        const n = Number(a.number_value);
        if (!Number.isFinite(n)) throw new Error(`BAD ARGUMENTS: number_value "${a.number_value}" is not a number.`);
        fieldValue.number = n;
      } else if (given[0] === 'date_value') {
        const d = String(a.date_value);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`BAD ARGUMENTS: date_value "${d}" must be YYYY-MM-DD (GitHub rejects other formats).`);
        fieldValue.date = d;
      } else fieldValue.text = String(a.value);

      const res = await graphqlCall({
        query: "mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $value: ProjectV2FieldValue!) { updateProjectV2ItemFieldValue(input: {projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: $value}) { projectV2Item { id } } }",
        variables: { projectId: project, itemId: item, fieldId: field, value: fieldValue },
      }, sig);
      const updated = res?.data?.data?.updateProjectV2ItemFieldValue?.projectV2Item;
      if (!updated?.id) throw new Error('GitHub did not return the updated item — the field may belong to another board, or the token lacks project write access.');
      return { status: 200, data: { item_id: updated.id, field_id: field, set: fieldValue } };
    },
  },
  list_notifications: {
    desc: "List the authenticated user's notifications (unread by default).",
    params: {
      all: { type: "boolean", description: "Include read ones. Default false (unread only)." },
      participating: { type: "boolean", description: "Only threads the user participates in." },
      since: { type: "string", description: "ISO date — only newer." },
      before: { type: "string", description: "ISO date — only older." },
      page: { type: "integer", description: "Page number (1-based)." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." }
    },
    required: [],
    readOnly: true,
    run: async (a, sig) => {
      // Every one of these filters used to be accepted and then ignored (the
      // endpoint was the bare `notifications` path), so "only participating
      // since X" silently returned the full unread inbox.
      const q = new URLSearchParams();
      if (a.all !== undefined) q.set('all', String(a.all === true));
      if (a.participating !== undefined) q.set('participating', String(a.participating === true));
      if (a.since) q.set('since', a.since);
      if (a.before) q.set('before', a.before);
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      return rest({ endpoint: `notifications?${q}`, method: 'GET', fields: 'items,count' }, sig);
    },
  },
  mark_notifications_read: {
    desc: "Mark ALL notifications as read.",
    params: {

    },
    required: [],
    readOnly: false,
    run: async (a, sig) => {
  return rest({ endpoint: `notifications`, method: 'PUT' }, sig);
},
  },
  get_notification_details: {
    desc: "Get one notification thread's details (the subject issue/PR and its unread state).",
    params: {
      thread_id: { type: "string", description: "Notification thread ID." }
    },
    required: ["thread_id"],
    readOnly: true,
    run: async (a, sig) => {
  return rest({ endpoint: `notifications/threads/${a.thread_id}`, method: 'GET', fields: a.fields ?? 'id,unread,reason,subject', fieldsStrict: !!a.fields, detail: a.detail }, sig);
},
  },
  list_gists: {
    desc: "List gists. Without `login` this returns the AUTHENTICATED user's gists; `login` switches to that public user's gists.",
    params: {
      login: { type: "string", description: "User login — list that user's PUBLIC gists instead of the authenticated user's." },
      since: { type: "string", description: "ISO date — only gists updated after this." },
      page: { type: "integer", description: "Page number (1-based)." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." }
    },
    required: [],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      if (a.since) q.set('since', a.since);
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      const base = a.login ? `users/${encodeURIComponent(a.login)}/gists` : 'gists';
      return rest({ endpoint: `${base}?${q}`, method: 'GET', fields: 'items,count' }, sig);
    },
  },
  get_gist: {
    desc: "Get one gist (files, description, visibility).",
    params: {
      gist_id: { type: "string", description: "Gist ID." }
    },
    required: ["gist_id"],
    readOnly: true,
    run: async (a, sig) => {
  return rest({ endpoint: `gists/${a.gist_id}`, method: 'GET' }, sig);
},
  },
  create_gist: {
    desc: "Create a gist (public or secret) with one or more files.",
    params: {
      description: { type: "string", description: "Gist description." },
      public: { type: "boolean", description: "Public gist? Default false (secret)." },
      files: { type: "object", description: "Map of filename → file content, e.g. {\"a.py\": \"print(1)\"}." }
    },
    required: ["files"],
    readOnly: false,
    run: async (a, sig) => {
  return rest({ endpoint: "gists", method: "POST", body: { description: a.description ?? "", public: a.public ?? false, files: Object.fromEntries(Object.entries(a.files).map(([k, v]) => [k, { content: String(v) }])) } }, sig);
},
  },
  update_gist: {
    desc: "Update a gist's description and/or files (a null file entry deletes that file).",
    params: {
      gist_id: { type: "string", description: "Gist ID." },
      description: { type: "string", description: "New description." },
      files: { type: "object", description: "Map of filename → content; set a file to null to delete it." }
    },
    required: ["gist_id"],
    readOnly: false,
    run: async (a, sig) => {
  const body = {};
  if (a.description !== undefined) body.description = a.description;
  if (a.files !== undefined) body.files = Object.fromEntries(Object.entries(a.files).map(([k, v]) => [k, v === null ? null : { content: String(v) }]));
  return rest({ endpoint: `gists/${a.gist_id}`, method: "PATCH", body }, sig);
},
  },
  list_repo_topics: {
    desc: "List a repository's topics.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/topics`, method: 'GET', fields: 'names' }, sig);
},
  },
  set_repo_topics: {
    desc: "Replace a repository's topics (the full list — omitted topics are removed).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      names: { type: "array", description: "Complete topic list." }
    },
    required: ["owner","repo","names"],
    readOnly: false,
    run: async (a, sig) => {
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/topics`, method: "PUT", body: { names: a.names } }, sig);
},
  },
  list_repo_languages: {
    desc: "Get a repository's language breakdown (bytes per language).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/languages`, method: 'GET' }, sig);
},
  },
  list_repo_assignees: {
    desc: "List the users who can be assigned to issues in a repository.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      page: { type: "integer", description: "Page number (1-based)." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/assignees?${q}`, method: 'GET', fields: 'items,count' }, sig);
    },
  },
  list_repo_milestones: {
    desc: "List milestones in a repository. `state` defaults to open; pass \"all\" for both, \"closed\" for completed ones.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      state: { type: "string", description: "open (default), closed, or all." },
      sort: { type: "string", description: "due_on or completeness." },
      direction: { type: "string", description: "asc or desc." },
      page: { type: "integer", description: "Page number (1-based)." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      q.set('state', a.state ?? 'open');
      if (a.sort) q.set('sort', a.sort);
      if (a.direction) q.set('direction', a.direction);
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/milestones?${q}`, method: 'GET', fields: 'items,count' }, sig);
    },
  },
  create_milestone: {
    desc: "Create a milestone.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      title: { type: "string", description: "Milestone title." },
      description: { type: "string", description: "Description." },
      due_on: { type: "string", description: "ISO date." },
      state: { type: "string", description: "open or closed." }
    },
    required: ["owner","repo","title"],
    readOnly: false,
    run: async (a, sig) => {
  const body = { title: a.title };
  if (a.description !== undefined) body.description = a.description;
  if (a.due_on !== undefined) body.due_on = a.due_on;
  if (a.state !== undefined) body.state = a.state;
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/milestones`, method: "POST", body }, sig);
},
  },
  update_milestone: {
    desc: "Update a milestone (title, description, due date, state).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      milestone_number: { type: "integer", description: "Milestone number." },
      title: { type: "string", description: "New title." },
      description: { type: "string", description: "New description." },
      due_on: { type: "string", description: "New ISO due date." },
      state: { type: "string", description: "open or closed." }
    },
    required: ["owner","repo","milestone_number"],
    readOnly: false,
    run: async (a, sig) => {
  const body = {};
  if (a.title !== undefined) body.title = a.title;
  if (a.description !== undefined) body.description = a.description;
  if (a.due_on !== undefined) body.due_on = a.due_on;
  if (a.state !== undefined) body.state = a.state;
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/milestones/${a.milestone_number}`, method: "PATCH", body }, sig);
},
  },
  delete_milestone: {
    desc: "Delete a milestone (IRREVERSIBLE — issues assigned to it lose the link).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      milestone_number: { type: "integer", description: "Milestone number." }
    },
    required: ["owner","repo","milestone_number"],
    readOnly: false,
    run: async (a, sig) => {
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/milestones/${a.milestone_number}`, method: 'DELETE' }, sig);
},
  },
  list_repo_traffic: {
    desc: "Get a repository's clone/view traffic (requires push access).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/traffic/clones`, method: 'GET' }, sig);
},
  },
  list_repo_autolinks: {
    desc: "List the autolinks configured for a repository.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      page: { type: "integer", description: "Page number (1-based)." },
      per_page: { type: "integer", description: "Results per page (max 100, default 30)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const q = new URLSearchParams();
      if (a.page) q.set('page', String(a.page));
      q.set('per_page', String(a.per_page ?? 30));
      return rest({ endpoint: `repos/${a.owner}/${a.repo}/autolinks?${q}`, method: 'GET', fields: 'items,count' }, sig);
    },
  },
  create_repo_autolink: {
    desc: "Create a repository autolink (e.g. GH-123 → an issue).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      key_prefix: { type: "string", description: "Prefix of 1-6 letters/digits/hyphen, e.g. GH-." },
      url_template: { type: "string", description: "URL template with the <num> placeholder, e.g. https://github.com/o/r/issues/<num>. GitHub uses <num>, not :num." },
      is_alphanumeric: { type: "boolean", description: "Prefix may contain letters and digits." }
    },
    required: ["owner","repo","key_prefix","url_template"],
    readOnly: false,
    run: async (a, sig) => {
  const body = { key_prefix: a.key_prefix, url_template: a.url_template };
  if (a.is_alphanumeric !== undefined) body.is_alphanumeric = a.is_alphanumeric;
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/autolinks`, method: "POST", body }, sig);
},
  },
  delete_repo_autolink: {
    desc: "Delete a repository autolink.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      autolink_id: { type: "integer", description: "Autolink ID." }
    },
    required: ["owner","repo","autolink_id"],
    readOnly: false,
    run: async (a, sig) => {
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/autolinks/${a.autolink_id}`, method: 'DELETE' }, sig);
},
  },
  list_repo_variables: {
    desc: "List a repository's Actions variables.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/actions/variables`, method: 'GET', fields: a.fields ?? 'total_count,variables.name,variables.value,variables.created_at', fieldsStrict: !!a.fields, detail: a.detail }, sig);
},
  },
  create_repo_variable: {
    desc: "Create an Actions variable.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      name: { type: "string", description: "Variable name." },
      value: { type: "string", description: "Variable value." }
    },
    required: ["owner","repo","name","value"],
    readOnly: false,
    run: async (a, sig) => {
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/actions/variables`, method: "POST", body: { name: a.name, value: a.value } }, sig);
},
  },
  update_repo_variable: {
    desc: "Update an Actions variable's name and/or value.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      name: { type: "string", description: "Current variable name." },
      new_name: { type: "string", description: "New name (omit to keep)." },
      value: { type: "string", description: "New value." }
    },
    required: ["owner","repo","name"],
    readOnly: false,
    run: async (a, sig) => {
  const body = {};
  if (a.new_name !== undefined) body.name = a.new_name;
  if (a.value !== undefined) body.value = a.value;
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/actions/variables/${encodeURIComponent(a.name)}`, method: "PATCH", body }, sig);
},
  },
  delete_repo_variable: {
    desc: "Delete an Actions variable.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      name: { type: "string", description: "Variable name." }
    },
    required: ["owner","repo","name"],
    readOnly: false,
    run: async (a, sig) => {
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/actions/variables/${encodeURIComponent(a.name)}`, method: 'DELETE' }, sig);
},
  },
  update_repo_settings: {
    desc: "Update repository settings (description, default_branch, topics, archived, visibility, has_issues/wiki/projects, merge settings).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      description: { type: "string", description: "New description." },
      default_branch: { type: "string", description: "New default branch name." },
      topics: { type: "array", description: "Full topic list (replaces)." },
      archived: { type: "boolean", description: "Archive the repository." },
      private: { type: "boolean", description: "Change visibility (needs admin)." },
      has_issues: { type: "boolean", description: "Enable/disable issues." },
      has_wiki: { type: "boolean", description: "Enable/disable wiki." },
      has_projects: { type: "boolean", description: "Enable/disable projects." },
      has_discussions: { type: "boolean", description: "Enable/disable discussions." },
      allow_merge_commit: { type: "boolean", description: "Allow merge commits." },
      allow_squash_merge: { type: "boolean", description: "Allow squash merges." },
      allow_rebase_merge: { type: "boolean", description: "Allow rebase merges." },
      delete_branch_on_merge: { type: "boolean", description: "Auto-delete head branches on merge." },
      visibility: { type: "string", description: "public, private, or internal." }
    },
    required: ["owner","repo"],
    readOnly: false,
    run: async (a, sig) => {
  const body = {};
  for (const k of ["description", "default_branch", "topics", "archived", "private", "has_issues", "has_wiki", "has_projects", "has_discussions", "allow_merge_commit", "allow_squash_merge", "allow_rebase_merge", "delete_branch_on_merge", "visibility"]) {
    if (a[k] !== undefined) body[k] = a[k];
  }
  return rest({ endpoint: `repos/${a.owner}/${a.repo}`, method: "PATCH", body }, sig);
},
  },
  transfer_repo: {
    desc: "Transfer repository ownership to another user or organization (IRREVERSIBLE).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      new_owner: { type: "string", description: "Login that will own the repo." },
      team_ids: { type: "array", description: "Team IDs to transfer (org targets only)." }
    },
    required: ["owner","repo","new_owner"],
    readOnly: false,
    run: async (a, sig) => {
  const body = { new_owner: a.new_owner };
  if (a.team_ids) body.team_ids = a.team_ids;
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/transfer`, method: "POST", body }, sig);
},
  },
  merge_upstream: {
    desc: "Sync a fork with its upstream repository (server-side merge of upstream's default branch).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      branch: { type: "string", description: "Branch to update. Default: the fork's default branch." }
    },
    required: ["owner","repo"],
    readOnly: false,
    run: async (a, sig) => {
  const body = a.branch ? { branch: a.branch } : {};
  return rest({ endpoint: `repos/${a.owner}/${a.repo}/merge-upstream`, method: "POST", body }, sig);
},
  },
// ═══ added from the CI/artifact usage report ═══
  download_artifact: {
    desc: "Download a workflow artifact's ZIP to disk (never inlined). Pass artifact_id, or run_id (+ optional name) and it resolves the artifact first. Returns data.saved_to and data.bytes.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      artifact_id: { type: "integer", description: "Artifact ID (from list_workflow_artifacts)." },
      run_id: { type: "integer", description: "Resolve the artifact from this run instead (pair with name)." },
      name: { type: "string", description: "Artifact name to pick when run_id is given (default: newest)." },
      saveTo: { type: "string", description: "Absolute path or filename for the zip (default artifact-<id>.zip)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      let id = a.artifact_id;
      if (!id) {
        if (!a.run_id) throw new Error("Pass artifact_id, or run_id (optionally with name) to resolve the artifact.");
        const r = await rest({ endpoint: `repos/${a.owner}/${a.repo}/actions/runs/${a.run_id}/artifacts?per_page=100` }, sig);
        const items = r.data?.items ?? r.data?.artifacts ?? [];
        if (!items.length) throw new Error(`Run ${a.run_id} has no artifacts.`);
        const pick = a.name
          ? items.find((x) => x.name === a.name)
          : items.slice().sort((x, y) => String(y.created_at ?? "").localeCompare(String(x.created_at ?? "")))[0];
        if (!pick) throw new Error(`No artifact named "${a.name}" on run ${a.run_id}. Available: ${items.map((x) => x.name).join(", ")}.`);
        id = pick.id;
      }
      // The artifact /zip endpoint accepts ONLY application/json — sending
      // application/octet-stream is a hard 415. GitHub answers with a 302 to a
      // signed blob URL (content-type application/zip); fetch follows it and that
      // content-type triggers the stream-to-disk path.
      return rest({
        endpoint: `repos/${a.owner}/${a.repo}/actions/artifacts/${id}/zip`,
        accept: "application/json",
        saveTo: a.saveTo ?? `artifact-${id}.zip`,
      }, sig);
    },
  },
  wait_workflow_run: {
    desc: "Block until a workflow run finishes, then report status + conclusion (no manual sleep/poll loop). Returns data.timed_out=true when still running at the deadline — just call again to keep waiting.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      run_id: { type: "integer", description: "Workflow run ID." },
      timeout_ms: { type: "integer", description: "Max wait in ms (default 120000, capped 150000). The transport cuts every call at 180000ms, so a larger value can NEVER be honoured — at the cap this op returns data.timed_out=true and you call it again to keep waiting." },
      poll_interval_ms: { type: "integer", description: "Poll interval in ms (default 3000, min 1000)." }
    },
    required: ["owner","repo","run_id"],
    readOnly: true,
    run: async (a, sig) => {
      // The transport kills the WHOLE call at tool.timeoutMs (180s), so a longer
      // in-tool wait can never be honoured — asking for 600s returned a bare
      // "tool call timed out" that looked like a tool crash. Cap below that and
      // hand back the structured timed_out result that can simply be re-called.
      const timeoutMs = Math.min(Number(a.timeout_ms ?? 120000), MAX_IN_TOOL_WAIT_MS);
      const interval = Math.max(Number(a.poll_interval_ms ?? 3000), 1000);
      const t0 = Date.now();
      for (;;) {
        const r = await rest({
          endpoint: `repos/${a.owner}/${a.repo}/actions/runs/${a.run_id}`,
          fields: "id,name,status,conclusion,html_url,head_branch,event,created_at,run_started_at,updated_at",
        }, sig);
        const d = r.data ?? {};
        if (d.status === "completed") return { ...r, data: { ...d, waited_ms: Date.now() - t0 } };
        if (Date.now() - t0 >= timeoutMs) {
          const secs = Math.round((Date.now() - t0) / 1000);
          return { ...r, data: { ...d, timed_out: true, waited_ms: Date.now() - t0, _hint: `Still "${d.status}" after ${secs}s. Call wait_workflow_run again to keep waiting.` } };
        }
        if (sig?.aborted) throw new Error("Aborted while waiting for the workflow run.");
        await new Promise((res) => setTimeout(res, interval));
      }
    },
  },
  get_workflow_failure: {
    desc: "Diagnose a failed CI run in ONE call: failed jobs, the exact failed step names, and each failed job's log tail. Only the failing parts are returned — a full log is never pulled.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      run_id: { type: "integer", description: "Workflow run ID." },
      include_logs: { type: "boolean", description: "Also fetch each failed job's log tail (default true)." },
      log_lines: { type: "integer", description: "Trailing log lines per failed job (default 40, max 200)." }
    },
    required: ["owner","repo","run_id"],
    readOnly: true,
    run: async (a, sig) => {
      const run = await rest({
        endpoint: `repos/${a.owner}/${a.repo}/actions/runs/${a.run_id}`,
        fields: "id,name,status,conclusion,html_url,head_branch,event,created_at",
      }, sig);
      const jobsRes = await rest({
        endpoint: `repos/${a.owner}/${a.repo}/actions/runs/${a.run_id}/jobs?per_page=100`,
        fields: "total_count,jobs.id,jobs.name,jobs.status,jobs.conclusion,jobs.html_url,jobs.steps.name,jobs.steps.status,jobs.steps.conclusion",
      }, sig);
      const jobs = jobsRes.data?.items ?? jobsRes.data?.jobs ?? [];
      const FAIL = ["failure", "cancelled", "timed_out", "startup_failure", "action_required"];
      const failing = jobs.filter((j) => FAIL.includes(j.conclusion));
      const lines = Math.min(Number(a.log_lines ?? 40), 200);
      const wantLogs = a.include_logs !== false;
      const out = [];
      for (const j of failing) {
        const entry = {
          id: j.id,
          name: j.name,
          conclusion: j.conclusion,
          html_url: j.html_url,
          failed_steps: (j.steps ?? [])
            .filter((s) => ["failure", "cancelled", "timed_out"].includes(s.conclusion))
            .map((s) => ({ name: s.name, conclusion: s.conclusion })),
        };
        if (wantLogs) {
          try {
            const token = findToken();
            const resp = await fetch(`https://api.github.com/repos/${a.owner}/${a.repo}/actions/jobs/${j.id}/logs`, {
              headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "dsh-github-lite" },
              signal: sig,
            });
            if (resp.ok) {
              const text = await resp.text();
              const arr = text.replace(/\r/g, "").split("\n").filter((l) => l.trim());
              entry.log_line_count = arr.length;
              entry.log_tail = arr.slice(-lines).join("\n").slice(-8000);
            } else entry.log_note = `log fetch returned ${resp.status}`;
          } catch (e) {
            entry.log_note = `log fetch failed: ${String(e.message).slice(0, 80)}`;
          }
        }
        out.push(entry);
      }
      return {
        status: run.status,
        data: {
          run: run.data,
          total_jobs: jobs.length,
          failed_count: failing.length,
          failed_jobs: out,
          ...(jobs.length === 0
            ? (["failure", "cancelled", "timed_out", "startup_failure", "skipped", "neutral"].includes(run.data?.conclusion)
                ? (run.data?.conclusion === "startup_failure"
                    ? { _hint: "This run is TERMINAL with zero jobs and conclusion=startup_failure: the workflow FILE itself failed to load (YAML/syntax error, an unsupported runner label, or a trigger that does not match this event). The problem is in the workflow definition, not in any job — read .github/workflows/<file> with get_file_contents and check its state with list_workflows. wait_workflow_run cannot change a terminal run." }
                    : { _hint: `This run is TERMINAL (conclusion: ${run.data?.conclusion}) with ZERO jobs, so wait_workflow_run cannot change anything. Usual causes: the workflow file failed to load, Actions is disabled for this repo or the actor is not permitted (op=raw GET repos/${a.owner}/${a.repo}/actions/permissions), or private-repo Actions minutes are exhausted — that last one is account/billing level and is not visible through the API. Also check the run's event ("${run.data?.event ?? "?"}") actually matches a trigger in the workflow.` })
                : { _hint: `This run has NO jobs yet (conclusion: ${run.data?.conclusion ?? "unknown"}). GitHub allocates jobs only after the run starts; action_required/waiting runs have none. Use wait_workflow_run to let it progress.` })
            : (failing.length === 0 ? { _hint: "No failing jobs found. Check run.conclusion above if the run itself failed." } : {})),
        },
      };
    },
  },
  resolve_ref: {
    desc: "Resolve a ref BEFORE acting on it: reports whether the repo exists (and is private), and whether the given ref is a branch, tag or commit — so a 404 stops being ambiguous. Uses at most 3 cheap calls.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      ref: { type: "string", description: "Branch, tag, or commit SHA to resolve (optional)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
      const result = { repo: `${a.owner}/${a.repo}`, repo_exists: false };
      try {
        const r = await rest({ endpoint: `repos/${a.owner}/${a.repo}`, fields: "full_name,private,default_branch,html_url" }, sig);
        result.repo_exists = true;
        result.private = !!r.data?.private;
        result.default_branch = r.data?.default_branch;
      } catch (e) {
        const msg = String(e?.message ?? e);
        if (/\b404\b/.test(msg)) {
          return { status: 404, data: { ...result, _hint: "Repository not found, or not visible to this token — private repos look identical to missing ones." } };
        }
        throw e;
      }
      const ref = a.ref ? String(a.ref) : undefined;
      if (!ref) {
        return { status: 200, data: { ...result, _hint: "No ref passed — repo existence reported above. Pass ref to resolve a branch/tag/commit." } };
      }
      try {
        const b = await rest({ endpoint: `repos/${a.owner}/${a.repo}/git/ref/heads/${encodeURIComponent(ref)}`, fields: "ref,object.sha" }, sig);
        if (b.data?.object?.sha) return { status: 200, data: { ...result, ref, ref_exists: true, ref_type: "branch", sha: b.data.object.sha } };
      } catch { /* not a branch */ }
      try {
        const t = await rest({ endpoint: `repos/${a.owner}/${a.repo}/git/ref/tags/${encodeURIComponent(ref)}`, fields: "ref,object.sha" }, sig);
        if (t.data?.object?.sha) return { status: 200, data: { ...result, ref, ref_exists: true, ref_type: "tag", sha: t.data.object.sha } };
      } catch { /* not a tag */ }
      try {
        const c = await rest({ endpoint: `repos/${a.owner}/${a.repo}/commits/${encodeURIComponent(ref)}`, fields: "sha" }, sig);
        if (c.data?.sha) return { status: 200, data: { ...result, ref, ref_exists: true, ref_type: "commit", sha: c.data.sha } };
      } catch { /* not a commit */ }
      return {
        status: 200,
        data: { ...result, ref, ref_exists: false, _hint: `Repo exists (default branch "${result.default_branch}"), but "${ref}" is not a branch, tag, or commit.` },
      };
    },
  },
// ═══ added from the read-only audit report ═══
  compare: {
    desc: "Diff two refs: commits between base and head + per-file status/additions/deletions. Replaces cloning a repo just to see what changed between two tags. Use fields to trim (e.g. \"total_commits,files.filename,files.status\").",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      base: { type: "string", description: "Base ref (tag/branch/SHA), e.g. v1.0.0." },
      head: { type: "string", description: "Head ref (tag/branch/SHA), e.g. v1.1.0." },
      fields: { type: "string", description: "Field projection, e.g. \"total_commits,files.filename,files.status,files.additions,files.deletions\"." },
      detail: { type: "boolean", description: "true returns the full compare payload (including patches)." }
    },
    required: ["owner","repo","base","head"],
    readOnly: true,
    run: async (a, sig) => {
      const b = encodeURIComponent(a.base);
      const h = encodeURIComponent(a.head);
      const lean = 'status,ahead_by,behind_by,total_commits,commits.sha,commits.commit.message,files.filename,files.status,files.additions,files.deletions,files.changes';
      return rest({
        endpoint: `repos/${a.owner}/${a.repo}/compare/${b}...${h}`,
        ...(a.detail ? { detail: true } : { fields: a.fields ?? lean, fieldsStrict: !!a.fields }),
      }, sig);
    },
  },
  get_tree: {
    desc: "File inventory of a ref (git trees). recursive:true (default) walks the whole repo; `path` resolves that directory to its OWN tree SHA and lists from there, so the subtree is complete even when GitHub truncated the repo-wide recursive listing (and it is far cheaper on huge repos). Returns data.items of {path,type,size} (add fields:\"sha\" when you need delete_file) + data.truncated + data.tree_sha, plus data.subtree when scoped. blobs_only:true drops directory rows; summary:true returns no rows at all — just files/directories/total_bytes/by_extension/by_top_level. `fields` takes entry names bare (\"path,size\") or prefixed (\"items.path\"); an unknown name is a loud BAD ARGUMENTS that lists the keys which DO exist — never a silent empty row.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      ref: { type: "string", description: "Branch, tag, or commit SHA. Defaults to the default branch." },
      path: { type: "string", description: "List only this directory: it is resolved to its own tree SHA and walked from there, so its contents are complete even when the repo-wide tree is truncated. Naming a FILE returns that one entry. Entries keep repo-relative paths." },
      recursive: { type: "boolean", description: "Walk subdirectories (default true). recursive:false lists ONE level below `path` (or below the repo root)." },
      blobs_only: { type: "boolean", description: "Drop `tree` entries and return FILES only. A recursive listing interleaves every directory with the files inside it — \"which scripts live here?\" was 5 files buried in 6 directory rows. `count` then means file count." },
      summary: { type: "boolean", description: "Return NO rows — just the shape of the tree: files / directories / total_bytes / by_extension / by_top_level. For \"how big is this repo and how is it organised\" this is orders of magnitude cheaper than the listing." },
      fields: { type: "string", description: "Entry fields: path,type,size,sha,mode — bare or items.-prefixed. Envelope fields: ref,subtree,count,truncated,tree_sha. `type` is always kept when entries are addressed. Unknown names are a BAD ARGUMENTS listing the available keys. Default: path,type,size (add sha when you need delete_file)." },
      detail: { type: "boolean", description: "true returns the raw git-tree payload of the listed tree (every column, including url) — no projection, no wash." }
    },
    required: ["owner", "repo"],
    readOnly: true,
    run: async (a, sig) => {
      const enc = encodeURIComponent;
      const prefix = a.path ? String(a.path).replace(/^\/+/, '').replace(/\/+$/, '').trim() : '';
      const recursive = a.recursive !== false;
      const ref = a.ref ?? (await (async () => {
        const r = await rest({ endpoint: `repos/${a.owner}/${a.repo}`, fields: 'default_branch' }, sig);
        return r.data?.default_branch ?? 'main';
      })());
      // git/trees/{branch} answers with the COMMIT sha in its `sha` field (verified
      // against the API), so echoing it as `tree_sha` lied whenever the caller
      // named a branch. Resolve ref → commit → tree once; if the ref is already a
      // tree sha, the commit lookup 404s and we keep what GitHub returns.
      let treeShaOverride = null;
      try {
        // `commits/{ref}` accepts a branch name, tag or SHA — `git/commits/{sha}`
        // does NOT accept branch names, and `git/trees/{branch}` answers with the
        // COMMIT sha in its `sha` field (both verified against the API).
        const commit = await rest({
          endpoint: `repos/${a.owner}/${a.repo}/commits/${enc(ref)}`,
          fields: 'sha,commit.tree.sha',
        }, sig);
        treeShaOverride = commit.data?.commit?.tree?.sha ?? null;
      } catch { /* ref is not a commit — likely already a tree sha */ }
      // Every column an entry can carry is requested up front, so a user's
      // fields:"items.mode" has something to resolve against. budget:false — the
      // 64KB inline cap would otherwise trim the tree BEFORE path/fields ran,
      // which is how a subtree query once came back empty.
      const listTree = (shaOrRef, rec, detail) => rest({
        endpoint: `repos/${a.owner}/${a.repo}/git/trees/${enc(shaOrRef)}${rec ? '?recursive=1' : ''}`,
        ...(detail
          ? { detail: true }
          : { fields: 'sha,truncated,tree.path,tree.type,tree.size,tree.sha,tree.mode', fieldsStrict: false }),
        budget: false,
      }, sig);

      let target = ref;
      let scoped = false;
      let fileEntry = null;
      if (prefix) {
        // Walk the path ONE SEGMENT AT A TIME to find its tree SHA. Filtering a
        // repo-wide recursive listing cannot see a subtree that GitHub truncated
        // away — that returned just the directory itself (count:1), the
        // "200 but empty inside" failure this op exists to avoid. Walking from
        // the subtree SHA is also cheaper: a huge repo is never fetched whole.
        const segs = prefix.split('/').filter(Boolean);
        let cur = ref;
        for (let i = 0; i < segs.length; i++) {
          const walk = await listTree(cur, false, false);
          const list = Array.isArray(walk.data?.tree) ? walk.data.tree : [];
          const last = i === segs.length - 1;
          const hit = list.find((e) => e && e.path === segs[i]);
          if (!hit) {
            // Loud, and useful: name what IS there so one typo does not cost a
            // second blind round trip.
            const here = segs.slice(0, i).join('/') || '(repo root)';
            const names = list.slice(0, 30).map((e) => `${e.path}${e.type === 'tree' ? '/' : ''}`);
            throw new Error(`NOT FOUND: path "${prefix}" does not exist at ref ${ref}. Entries in ${here}: ${names.join(', ') || '(empty)'}`);
          }
          if (hit.type !== 'tree') {
            if (last) { fileEntry = hit; break; }
            throw new Error(`BAD ARGUMENTS: "${segs.slice(0, i + 1).join('/')}" is a file, not a directory, so "${prefix}" cannot be below it. Use get_file_contents to read that file.`);
          }
          cur = hit.sha;
          if (last) { target = hit.sha; scoped = true; }
        }
      }
      if (fileEntry) {
        // `path` named a FILE: return the single entry instead of an empty list.
        return {
          status: 200,
          data: {
            ref, subtree: prefix, count: 1, truncated: false,
            items: [{ path: prefix, type: 'blob', ...(fileEntry.size !== undefined ? { size: fileEntry.size } : {}), ...(fileEntry.sha ? { sha: fileEntry.sha } : {}) }],
            _hint: '"path" names a FILE, not a directory — that single entry is all there is. Use get_file_contents to read its content.',
          },
        };
      }
      if (a.detail) {
        // Raw payload of exactly the tree that was asked for (no projection, no
        // wash): the honest escape hatch behind every default here.
        return listTree(target, recursive, true);
      }
      const res = await listTree(target, recursive, false);
      const d = res.data ?? {};
      let raw = Array.isArray(d.tree) ? d.tree : [];
      // A tree SHA's listing is relative to THAT tree (verified against the API:
      // the .well-known tree returned "funding-manifest-urls", not
      // ".well-known/funding-manifest-urls"). Re-prefix so every path stays
      // repo-relative, the same convention get_file_contents uses.
      if (scoped) raw = raw.map((e) => (e && typeof e.path === 'string' ? { ...e, path: `${prefix}/${e.path}` } : e));
      const ghTruncated = !!d.truncated;
      // Uniform columns: a tree entry carries no `size`, so a strict projection
      // of fields:"items.size" would otherwise fail on the first directory met.
      const padded = raw.map((e) => (e && typeof e === 'object'
        ? { path: e.path, type: e.type, size: e.size ?? null, sha: e.sha ?? null, mode: e.mode ?? null }
        : e));
      // `tree_sha` semantics: a scoped query lists THAT subtree, so its own sha is
      // the honest answer; a ref-level query reports the commit's tree sha.
      const treeSha = scoped ? (d.sha ?? null) : (treeShaOverride ?? d.sha ?? null);
      // SUMMARY mode: the skill documented this shape for a long time without the
      // code ever implementing it, so callers followed the docs and got a full
      // listing anyway. Compute real aggregates and return no rows at all.
      if (a.summary) {
        const fileRows = padded.filter((e) => e && e.type === 'blob');
        const dirRows = padded.filter((e) => e && e.type === 'tree');
        const byExt = new Map();
        const byTop = new Map();
        let totalBytes = 0;
        for (const e of fileRows) {
          const bytes = Number(e.size) || 0;
          totalBytes += bytes;
          const base = String(e.path).split('/').pop() ?? '';
          const dot = base.lastIndexOf('.');
          const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '(no extension)';
          const ex = byExt.get(ext) ?? { count: 0, bytes: 0 };
          byExt.set(ext, { count: ex.count + 1, bytes: ex.bytes + bytes });
          const top = String(e.path).split('/')[0];
          const tp = byTop.get(top) ?? { files: 0, bytes: 0 };
          byTop.set(top, { files: tp.files + 1, bytes: tp.bytes + bytes });
        }
        const sortBytes = (a, b) => b[1].bytes - a[1].bytes;
        return {
          status: res.status,
          data: {
            ref,
            ...(scoped ? { subtree: prefix } : {}),
            summary: {
              files: fileRows.length,
              directories: dirRows.length,
              total_bytes: totalBytes,
              by_extension: Object.fromEntries([...byExt.entries()].sort(sortBytes).slice(0, 30)),
              by_top_level: Object.fromEntries([...byTop.entries()].sort(sortBytes).slice(0, 30)),
            },
            truncated: ghTruncated,
            ...(treeSha ? { tree_sha: treeSha } : {}),
            ...(a.blobs_only ? { _hint: 'blobs_only has no effect on summary — it always counts the real tree.' } : {}),
          },
        };
      }
      // FILES ONLY when asked: a recursive listing interleaves every directory
      // with the files inside it, so "which scripts are in this folder?" came
      // back as 5 files among 6 directory rows. Filtering here (not in the
      // caller) keeps `count` meaning what it says.
      const shown = a.blobs_only ? padded.filter((e) => !e || typeof e !== 'object' || e.type !== 'tree') : padded;
      const ENTRY_KEYS = ['path', 'type', 'size', 'sha', 'mode'];
      const userFields = typeof a.fields === 'string' && a.fields.trim() ? a.fields.trim() : '';
      const envelope = {
        ref,
        ...(scoped ? { subtree: prefix } : {}),
        items: shown,
        count: shown.length,
        truncated: ghTruncated,
        ...(treeSha ? { tree_sha: treeSha } : {}),
        ...(a.blobs_only && shown.length !== padded.length ? { _files_only: true, _directories_hidden: padded.length - shown.length } : {}),
      };
      let out;
      if (userFields) {
        // `type` is not a nicety: without it a directory and a file look the same
        // and `count` stops meaning "files". Keep it whenever entries are addressed.
        const names = userFields.split(',').map((s) => s.trim()).filter(Boolean);
        const addressesEntries = names.some((f) => f === 'items' || f.startsWith('items.') || ENTRY_KEYS.includes(f));
        if (addressesEntries && !names.includes('type') && !names.includes('items.type')) names.push('items.type');
        // One projection implementation (projectFields, strict): unknown names are
        // loud, `path` and `items.path` both resolve, rows stay row-wise.
        out = projectFields(envelope, names.join(','), 'strict');
      } else {
        // Default columns: `sha` is deliberately NOT one of them. It is 40 chars
        // per row (≈1KB across a 25-entry root, ≈9KB across a 218-entry subtree)
        // and is only needed for delete_file — one `fields:"sha"` away.
        out = {
          ...envelope,
          items: shown.map((e) => ({ path: e.path, type: e.type, ...(e.size !== undefined && e.size !== null ? { size: e.size } : {}) })),
        };
        out.count = out.items.length;
      }
      // Bound the payload, but SAY SO — a silently shorter listing is the one
      // failure this op must never repeat.
      let trimNote;
      if (Array.isArray(out.items) && JSON.stringify(out).length > 60_000) {
        const total = out.items.length;
        const keep = (m) => ({ ...out, items: out.items.slice(0, m), count: m });
        let n = total;
        while (n > 1 && JSON.stringify(keep(n)).length > 60_000) n = Math.max(1, Math.floor(n * 0.8));
        while (n > 1 && JSON.stringify(keep(n)).length > 60_000) n--;
        out = { ...keep(n), truncated: true, _truncated: true, _original_count: total };
        trimNote = `Kept first ${n} of ${total} entries to fit 64KB — scope it with path (a subtree is listed from its own SHA) or narrow it with fields.`;
      }
      const hints = [];
      if (ghTruncated) hints.push('GitHub truncated THIS tree listing — it is incomplete. Pass path to scope a subtree (resolved to its own tree SHA, so the repo-wide truncation no longer applies), or use recursive:false to walk one level at a time.');
      if (trimNote) hints.push(trimNote);
      const finalData = { ...out };
      if (Array.isArray(finalData.items)) finalData.count = finalData.items.length;
      if (hints.length) finalData._hint = hints.join(' ');
      return { status: res.status, data: finalData };
    },
  },
  get_user: {
    desc: "Public profile of a user or organisation: name, bio, company, blog, location, followers, public_repos, created_at. `search_users` CANNOT return these (GitHub's user-search payload only carries login/id/type/score) — this is the op for 'who is this login'.",
    params: {
      login: { type: "string", description: "User or organisation login." },
      fields: { type: "string", description: "Field projection (default: the useful profile fields)." },
      detail: { type: "boolean", description: "true returns the full API object." }
    },
    required: ["login"],
    readOnly: true,
    run: async (a, sig) => {
      const lean = 'login,name,type,company,blog,location,email,bio,twitter_username,public_repos,public_gists,followers,following,created_at,updated_at,html_url,hireable';
      return rest({
        endpoint: `users/${encodeURIComponent(a.login)}`,
        ...(a.detail ? { detail: true } : { fields: a.fields ?? lean, fieldsStrict: !!a.fields }),
      }, sig);
    },
  },
  batch: {
    desc: "Run up to 12 READ-ONLY ops in ONE call: pass ops:[{op, ...thatOpParams}]. results come back in order under data.items, so a repo+readme+languages+releases+tree sweep costs one round trip instead of five. Write/destructive ops and nested batch are rejected per item.",
    params: {
      ops: { type: "array", description: "Array of {op:'list_commits', owner, repo, ...} — max 12, read-only ops only." },
      stop_on_error: { type: "boolean", description: "Abort at the first failing item (default false: keep going and report each)." }
    },
    required: ["ops"],
    readOnly: true,
    run: async (a, sig) => {
      const list = Array.isArray(a.ops) ? a.ops.slice(0, 12) : [];
      if (!list.length) throw new Error('Pass ops:[{op, ...params}] — up to 12 read-only operations.');
      const results = [];
      for (const item of list) {
        const opName = item && item.op;
        const entry = opName ? ALL_OPS[opName] : undefined;
        const args = { ...(item ?? {}) };
        delete args.op;
        if (!opName || opName === 'batch' || opName === 'raw' || opName === 'graphql' || opName === 'discover' || !entry) {
          results.push({ op: opName ?? null, error: `"${opName}" is not allowed inside batch (read-only named ops only).` });
          if (a.stop_on_error) break;
          continue;
        }
        // Defence in depth: the readOnly flag alone is not trusted (32 write ops
        // used to carry readOnly:true by mistake — batch then CREATED a repo).
        // Require BOTH the flag and a read-shaped op name.
        const READ_SHAPED = /^(get|list|search|download|compare|resolve|check|rate_limit)(_|$)/;
        if (entry.readOnly !== true || !READ_SHAPED.test(opName)) {
          results.push({ op: opName, error: 'not a read-only op — batch only runs get/list/search/download/compare/resolve.' });
          if (a.stop_on_error) break;
          continue;
        }
        try {
          const r = await runOp(opName, args, sig);
          results.push({ op: opName, status: r?.status, data: r?.data });
        } catch (e) {
          // STRUCTURED failures: inside batch a raw string gives the agent no way
          // to tell "my参数错了" from "404" from "network down". Reuse the same
          // classifier the top-level annotator uses, plus same-channel fallbacks.
          const raw = String(e?.message ?? e);
          const { kind, advice } = classifyOpError(raw);
          const alts = kind === 'BAD ARGUMENTS' ? [] : alternativesFor(opName).filter((o) => o !== opName && ALL_OPS[o]);
          results.push({
            op: opName,
            error: {
              type: kind,
              message: raw.split('\n').filter((l) => l.trim()).slice(0, 3).join(' | ').slice(0, 400),
              advice,
              ...(alts.length ? { alternatives: alts } : {}),
            },
          });
          if (a.stop_on_error) break;
        }
      }
      return {
        status: 200,
        data: {
          items: results,
          count: results.length,
          failed: results.filter((r) => r.error).length,
          ...(results.some((r) => r.error) ? { _hint: 'Failed items carry error.type (BAD ARGUMENTS / NOT FOUND / PERMISSION / REJECTED BY GITHUB / NETWORK / OP FAILED) + advice + alternatives — retry those individually.' } : {}),
        },
      };
    },
  },
};
for (const [k, v] of Object.entries(EXTRA_OPS)) ALL_OPS[k] = v;

const DOWNLOAD_OPS = {
  download_file: {
    desc: "Download one OR MANY files from a repository. Give `path` (one file), `paths` (a list), or `directory` (every file under a folder, recursive). Small text files come back inline in data.files[].inline; binary/large files are written to disk and data.files[].saved_to points at the file. `saveDir` chooses where they land (default: $DSH_HOME/storages/github-lite/<owner>-<repo>/).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      path: { type: "string", description: "A single file path to download." },
      paths: { type: "array", description: "Several file paths to download in one call. Each becomes one entry in data.files." },
      directory: { type: "string", description: "Download every file under this directory (recursive)." },
      ref: { type: "string", description: "Branch, tag, or commit SHA. Defaults to the default branch." },
      saveDir: { type: "string", description: "Directory to write the files into. Defaults to $DSH_HOME/storages/github-lite/<owner>-<repo>/." },
      textInline: { type: "boolean", description: "Return small text files inline (default true) instead of writing them to disk." },
      saveTo: { type: "string", description: "Filename for a single-file download (path form only)." }
    },
    required: ["owner", "repo"],
    readOnly: true,
    run: async (a, sig) => {
      const ref = a.ref ? `?ref=${encodeURIComponent(a.ref)}` : '';
      const root = `repos/${a.owner}/${a.repo}/contents`;
      const wanted = [];
      const addPath = (x) => { if (typeof x === 'string' && x.trim()) wanted.push(x.replace(/^\/+/, '')); };
      for (const x of (a.paths ?? [])) addPath(x);
      if (a.path) addPath(a.path);
      if (a.directory) {
        const walk = async (dir) => {
          const res = await rest({ endpoint: `${root}/${dir}${ref}` }, sig);
          const items = Array.isArray(res?.data?.items) ? res.data.items : (Array.isArray(res?.data) ? res.data : []);
          for (const item of items) {
            // item.path from the contents API is already repo-root-relative.
            if (item.type === 'dir') await walk(item.path);
            else if (item.type === 'file') wanted.push(item.path);
          }
        };
        await walk(a.directory.replace(/^\/+/, ''));
      }
      if (wanted.length === 0) throw new Error('Nothing to download: pass path, paths, or directory.');
      const unique = [...new Set(wanted)];
      // saveTo names ONE file. With several files it used to be dropped in
      // silence — say so (the whole point of this family is "never silently
      // ignore a save target").
      if (a.saveTo && unique.length > 1) {
        throw new Error(`BAD ARGUMENTS: saveTo targets a single file, but ${unique.length} files were requested. Use saveDir (a directory), or call download_file once per path.`);
      }
      const outDir = a.saveDir
        ? resolvePath(a.saveDir)
        : homeDirForWrites(`${a.owner}-${a.repo}`);
      const files = [];
      for (const x of unique) {
        // Always tell rest WHERE a spilled body belongs: without this, a file
        // over the inline budget was written by rest's own fallback — ignoring
        // saveDir, flattening lib/core.js to storages/…/lib-core.js.txt.
        const dest = join(outDir, x);
        const res = await rest({
          endpoint: `${root}/${x}${ref}`,
          accept: 'application/vnd.github.raw',
          ...(a.saveTo && unique.length === 1 ? { saveTo: a.saveTo } : { saveToIfLarge: dest }),
        }, sig);
        const body = res?.data;
        const text = typeof body === 'string' ? body : (body && typeof body.value === 'string' ? body.value : undefined);
        if (text !== undefined) {
          if (a.textInline === false) {
            const dest = join(outDir, x);
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, text, 'utf8');
            files.push({ path: x, saved_to: dest, bytes: Buffer.byteLength(text, 'utf8') });
          } else {
            files.push({ path: x, inline: text, bytes: Buffer.byteLength(text, 'utf8') });
          }
        } else if (body?.saved_to) {
          files.push({ path: x, saved_to: body.saved_to, bytes: body.bytes });
        } else {
          // `note` used to stand in for an error here — the caller saw status 200
          // and kept reasoning as if the file had arrived. A file that produced
          // no content is a FAILURE, and must be counted as one.
          files.push({ path: x, error: 'NO CONTENT: the API returned no body for this path (it may be a symlink, a submodule, or exceed the API limit). Use get_file_contents to inspect it.' });
        }
      }
      const failed = files.filter((f) => f.error);
      return {
        status: 200,
        data: {
          count: files.length,
          failed: failed.length,
          files,
          ...(files.length === 1 && files[0].inline ? { inline: files[0].inline } : {}),
          ...(files.length === 1 && files[0].saved_to ? { saved_to: files[0].saved_to } : {}),
          ...(failed.length ? { errors: failed.map((f) => f.path) } : {}),
          hint: failed.length
            ? `${failed.length} of ${files.length} files produced no content — see data.files[].error.`
            : (files.some((f) => f.saved_to) ? 'Files were written to disk — read them from saved_to.' : 'Small text files are returned inline.'),
        },
      };
    },
  },
  download_repo_archive: {
    desc: "Download a whole repository as a tarball or zipball. The archive is written to disk (data.saved_to) — it is never inlined into the context.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      format: { type: "string", description: "tarball (default) or zipball." },
      ref: { type: "string", description: "Branch, tag, or SHA to archive. Defaults to the default branch." },
      saveTo: { type: "string", description: "Filename for the archive (default auto-generated)." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
  const fmt = a.format === 'zipball' ? 'zipball' : 'tarball';
  const ref = a.ref ? `/${a.ref}` : '';
  return rest({
    endpoint: `repos/${a.owner}/${a.repo}/${fmt}${ref}`,
    method: 'GET',
    ...(a.saveTo ? { saveTo: a.saveTo } : {}),
  }, sig);
},
  },
  download_release_asset: {
    desc: "Download a release asset (binary) to disk. Returns data.saved_to and data.bytes — the file is never inlined.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      asset_id: { type: "integer", description: "Release asset ID (from list_releases)." },
      saveTo: { type: "string", description: "Filename for the downloaded asset (default auto-generated)." }
    },
    required: ["owner","repo","asset_id"],
    readOnly: true,
    run: async (a, sig) => {
  return rest({
    endpoint: `repos/${a.owner}/${a.repo}/releases/assets/${a.asset_id}`,
    method: 'GET',
    accept: 'application/octet-stream',
    ...(a.saveTo ? { saveTo: a.saveTo } : {}),
  }, sig);
},
  },
  list_user_issues: {
    desc: "List the issues a user started, across all repositories. Paginates with a cursor — set after to the previous page's endCursor.",
    params: {
      login: { type: "string", description: "User login. Defaults to the authenticated user." },
      first: { type: "integer", description: "How many per page (max 100). Default 50." },
      after: { type: "string", description: "Cursor for the next page (from the previous page's endCursor)." },
      states: { type: "string", description: "Comma-separated states: open, closed. Default both." },
      exclude_repo: { type: "string", description: "Skip one repo (owner/name) — handy to filter noise." },
    },
    required: [],
    readOnly: true,
    run: async (a, sig) => {
      const me = a.login ?? (await rest({ endpoint: "user" }, sig)).data?.login;
      if (!me) throw new Error("Could not resolve the user login.");
      const first = a.first ?? 50;
      const states = a.states ? a.states.split(",").map((s) => s.trim().toUpperCase()) : ["OPEN", "CLOSED"];
      const after = a.after ? ", after: $after" : "";
      const afterDecl = a.after ? ", $after: String" : "";
      const query = `query($login: String!, $first: Int!${afterDecl}) {
  user(login: $login) {
    login
    issues(first: $first${after}, orderBy: {field: CREATED_AT, direction: DESC}, states: [${states.join(", ")}]) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        number title state createdAt updatedAt closedAt url
        repository { nameWithOwner isPrivate }
        comments { totalCount }
        labels(first: 10) { nodes { name } }
      }
    }
  }
}`;
      const vars = { login: me, first };
      if (a.after) vars.after = a.after;
      const r = await graphqlCall({ query, variables: vars }, sig);
      const conn = r.data?.data?.user?.issues;
      if (a.exclude_repo && conn?.nodes) {
        conn.nodes = conn.nodes.filter((n) => n.repository?.nameWithOwner !== a.exclude_repo);
      }
      return fromGraphqlConnection(r, ['user', 'issues']);
    },
  },
  list_user_pull_requests: {
    desc: "List the pull requests a user started, across all repositories. Paginates with a cursor.",
    params: {
      login: { type: "string", description: "User login. Defaults to the authenticated user." },
      first: { type: "integer", description: "How many per page (max 100). Default 50." },
      after: { type: "string", description: "Cursor for the next page." },
      states: { type: "string", description: "Comma-separated states: open, closed, merged. Default open and closed." },
      exclude_repo: { type: "string", description: "Skip one repo (owner/name)." },
    },
    required: [],
    readOnly: true,
    run: async (a, sig) => {
      const me = a.login ?? (await rest({ endpoint: "user" }, sig)).data?.login;
      if (!me) throw new Error("Could not resolve the user login.");
      const first = a.first ?? 50;
      const states = a.states ? a.states.split(",").map((s) => s.trim().toUpperCase()) : ["OPEN", "CLOSED"];
      const after = a.after ? ", after: $after" : "";
      const afterDecl = a.after ? ", $after: String" : "";
      const query = `query($login: String!, $first: Int!${afterDecl}) {
  user(login: $login) {
    login
    pullRequests(first: $first${after}, orderBy: {field: CREATED_AT, direction: DESC}, states: [${states.join(", ")}]) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        number title state createdAt updatedAt closedAt mergedAt isDraft url
        reviewDecision
        repository { nameWithOwner isPrivate }
        comments { totalCount }
        reviews(first: 10) { nodes { state submittedAt author { login } body } }
      }
    }
  }
}`;
      const vars = { login: me, first };
      if (a.after) vars.after = a.after;
      const r = await graphqlCall({ query, variables: vars }, sig);
      const conn = r.data?.data?.user?.pullRequests;
      if (a.exclude_repo && conn?.nodes) {
        conn.nodes = conn.nodes.filter((n) => n.repository?.nameWithOwner !== a.exclude_repo);
      }
      return fromGraphqlConnection(r, ['user', 'pullRequests']);
    },
  },
  list_user_issue_comments: {
    desc: "List the issue comments a user wrote, across all repositories.",
    params: {
      login: { type: "string", description: "User login. Defaults to the authenticated user." },
      first: { type: "integer", description: "How many (max 100). Default 50." },
      after: { type: "string", description: "Cursor for the next page." },
    },
    required: [],
    readOnly: true,
    run: async (a, sig) => {
      const me = a.login ?? (await rest({ endpoint: "user" }, sig)).data?.login;
      if (!me) throw new Error("Could not resolve the user login.");
      const first = a.first ?? 50;
      const after = a.after ? ", after: $after" : "";
      const afterDecl = a.after ? ", $after: String" : "";
      const query = `query($login: String!, $first: Int!${afterDecl}) {
  user(login: $login) {
    login
    issueComments(first: $first${after}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { id body createdAt url issue { number title state repository { nameWithOwner } } }
    }
  }
}`;
      const vars = { login: me, first };
      if (a.after) vars.after = a.after;
      return fromGraphqlConnection(await graphqlCall({ query, variables: vars }, sig), ['user', 'issueComments']);
    },
  },
  list_user_discussions: {
    desc: "List the discussions a user started, across all repositories. Uses User.repositoryDiscussions (GraphQL).",
    params: {
      login: { type: "string", description: "User login. Defaults to the authenticated user." },
      first: { type: "integer", description: "How many to return (max 100). Default 20." },
      after: { type: "string", description: "Cursor for the next page." },
      order_by: { type: "string", description: "created_at (default) or updated_at." },
      direction: { type: "string", description: "asc or desc." },
    },
    required: [],
    readOnly: true,
    run: async (a, sig) => {
      const me = a.login ?? (await rest({ endpoint: "user" }, sig)).data?.login;
      if (!me) throw new Error("Could not resolve the user login.");
      const first = a.first ?? 20;
      const field = a.order_by === "updated_at" ? "UPDATED_AT" : "CREATED_AT";
      const dir = a.direction === "asc" ? "ASC" : "DESC";
      const after = a.after ? ", after: $after" : "";
      const afterDecl = a.after ? ", $after: String" : "";
      const query = `query($login: String!, $first: Int!${afterDecl}) {
  user(login: $login) {
    login
    repositoryDiscussions(first: $first, orderBy: {field: ${field}, direction: ${dir}}${after}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { number title createdAt url category { name } repository { nameWithOwner } comments { totalCount } }
    }
  }
}`;
      const vars = { login: me, first };
      if (a.after) vars.after = a.after;
      return fromGraphqlConnection(await graphqlCall({ query, variables: vars }, sig), ['user', 'repositoryDiscussions']);
    },
  },
  list_user_discussion_comments: {
    desc: "List the discussion comments a user wrote, across all repositories. Uses User.repositoryDiscussionComments (GraphQL).",
    params: {
      login: { type: "string", description: "User login. Defaults to the authenticated user." },
      first: { type: "integer", description: "How many to return (max 100). Default 20." },
    },
    required: [],
    readOnly: true,
    run: async (a, sig) => {
      const me = a.login ?? (await rest({ endpoint: "user" }, sig)).data?.login;
      if (!me) throw new Error("Could not resolve the user login.");
      const first = a.first ?? 20;
      const query = `query($login: String!, $first: Int!) {
  user(login: $login) {
    login
    repositoryDiscussionComments(first: $first) {
      totalCount
      nodes { id body createdAt url discussion { number title repository { nameWithOwner } } }
    }
  }
}`;
      return fromGraphqlConnection(await graphqlCall({ query, variables: { login: me, first } }, sig), ['user', 'repositoryDiscussionComments']);
    },
  },
  list_discussions: {
    desc: "List a repository's discussions (GraphQL — REST has no discussion endpoint). Supports ordering and pagination.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      first: { type: "integer", description: "How many discussions (max 100). Default 20." },
      after: { type: "string", description: "Cursor for the next page (from the previous page's endCursor)." },
      orderBy: { type: "string", description: "created_at (default) or updated_at; pair with direction asc|desc." },
      direction: { type: "string", description: "asc or desc." }
    },
    required: ["owner","repo"],
    readOnly: true,
    run: async (a, sig) => {
  const first = a.first ?? 20;
  const field = a.orderBy === 'updated_at' ? 'UPDATED_AT' : 'CREATED_AT';
  const dir = a.direction === 'asc' ? 'ASC' : 'DESC';
  // $after declaration and its use must both be conditional.
  const useAfter = !!a.after;
  const after = useAfter ? ', after: $after' : '';
  const afterDecl = useAfter ? ', $after: String' : '';
  const query = `query($owner: String!, $repo: String!, $first: Int!${afterDecl}) {` +
    ` repository(owner: $owner, name: $repo) {` +
    `   discussions(first: $first, orderBy: {field: ${field}, direction: ${dir}}${after}) {` +
    `     totalCount` +
    `     pageInfo { hasNextPage endCursor }` +
    `     nodes { number title url createdAt author { login } category { name } comments { totalCount } }` +
    `   }` +
    ` }` +
    `}`;
  const vars = { owner: a.owner, repo: a.repo, first };
  if (useAfter) vars.after = a.after;
  return fromGraphqlConnection(await graphqlCall({ query, variables: vars }, sig), ['repository', 'discussions']);
},
  },
  get_discussion: {
    desc: "Read one discussion with its comments (GraphQL).",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      discussion_number: { type: "integer", description: "Discussion number." },
      comment_count: { type: "integer", description: "How many comments to include (max 100). Default 20." }
    },
    required: ["owner","repo","discussion_number"],
    readOnly: true,
    run: async (a, sig) => {
  const n = a.comment_count ?? 20;
  const query = `query($owner: String!, $repo: String!, $number: Int!, $n: Int!) {` +
    ` repository(owner: $owner, name: $repo) {` +
    `   discussion(number: $number) { number title url createdAt body` +
    `     author { login } category { name }` +
    `     comments(first: $n) { totalCount nodes { author { login } body createdAt } }` +
    `   }` +
    ` }` +
    `}`;
  return graphqlCall({ query, variables: { owner: a.owner, repo: a.repo, number: a.discussion_number, n } }, sig);
},
  },
};
for (const [k, v] of Object.entries(DOWNLOAD_OPS)) ALL_OPS[k] = v;

// ── release / tag write surface ─────────────────────────────────────────────
// The op enum used to have release READ ops only, so "publish the CI artifact as
// a Release" — the natural last step of a build — had to be hand-written in
// op=raw, where tag_name/target_commitish/assets are easy to get wrong.
const RELEASE_OPS = {
  create_release: {
    desc: "Create a GitHub Release (and, unless the tag already exists, the tag itself). `tag_name` is required; `target_commitish` defaults to the default branch. Follow up with upload_release_asset to attach a CI artifact.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      tag_name: { type: "string", description: "Tag to release, e.g. v1.2.0. Created at target_commitish if it does not exist yet." },
      target_commitish: { type: "string", description: "Commit SHA or branch the tag points at. Defaults to the repository's default branch." },
      name: { type: "string", description: "Release title (defaults to the tag name)." },
      release_notes: { type: "string", description: "Release body / notes (Markdown)." },
      draft: { type: "boolean", description: "Create as a draft (default false)." },
      prerelease: { type: "boolean", description: "Mark as a pre-release (default false)." },
      generate_release_notes: { type: "boolean", description: "Let GitHub generate the notes (ignored when release_notes is given)." }
    },
    required: ["owner","repo","tag_name"],
    readOnly: false,
    run: async (a, sig) => {
      const tag = String(a.tag_name ?? '').trim();
      if (!tag) throw new Error('BAD ARGUMENTS: tag_name is required.');
      const body = {
        tag_name: tag,
        ...(a.target_commitish ? { target_commitish: String(a.target_commitish) } : {}),
        ...(a.name ? { name: String(a.name) } : { name: tag }),
        ...(a.release_notes !== undefined ? { body: String(a.release_notes) } : {}),
        ...(a.draft !== undefined ? { draft: a.draft === true } : {}),
        ...(a.prerelease !== undefined ? { prerelease: a.prerelease === true } : {}),
        ...(a.generate_release_notes === true && a.release_notes === undefined ? { generate_release_notes: true } : {}),
      };
      const res = await rest({ endpoint: `repos/${a.owner}/${a.repo}/releases`, method: 'POST', body }, sig);
      const d = res?.data ?? {};
      return {
        status: res?.status ?? 201,
        data: {
          id: d.id,
          tag_name: d.tag_name,
          name: d.name,
          draft: d.draft,
          prerelease: d.prerelease,
          html_url: d.html_url,
          upload_url: d.upload_url,
          target_commitish: d.target_commitish,
          _hint: 'Attach a build product with upload_release_asset (owner, repo, release_id, name, file).',
        },
      };
    },
  },
  create_tag: {
    desc: "Create a Git tag pointing at a commit. Resolves the commit first (default: the branch head), creates the tag object, then the ref. Annotated tags carry `message`; without it a lightweight tag ref is still created.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      tag: { type: "string", description: "Tag name, e.g. v1.2.0." },
      sha: { type: "string", description: "Commit SHA the tag points at. Defaults to the head of `branch`." },
      branch: { type: "string", description: "Branch whose head is tagged when `sha` is omitted (default: the repository's default branch)." },
      message: { type: "string", description: "Annotated-tag message. Omit for a lightweight tag." }
    },
    required: ["owner","repo","tag"],
    readOnly: false,
    run: async (a, sig) => {
      const tag = String(a.tag ?? '').trim();
      if (!tag) throw new Error('BAD ARGUMENTS: tag is required.');
      // Resolve the target commit explicitly: createTag needs a commit, and
      // guessing "the default branch" silently is how tags land on the wrong commit.
      let commitSha = a.sha ? String(a.sha).trim() : '';
      if (!commitSha) {
        const branch = a.branch ? String(a.branch) : await defaultBranch(a);
        const ref = await rest({ endpoint: `repos/${a.owner}/${a.repo}/git/ref/heads/${encodeURIComponent(branch)}` }, sig);
        commitSha = ref?.data?.object?.sha;
        if (!commitSha) throw new Error(`Branch "${branch}" not found — pass sha or branch explicitly.`);
      }
      if (!a.message) {
        // Lightweight tag: a ref straight at the commit, no tag object.
        const res = await rest({
          endpoint: `repos/${a.owner}/${a.repo}/git/refs`,
          method: 'POST',
          body: { ref: `refs/tags/${tag}`, sha: commitSha },
        }, sig);
        return { status: res?.status ?? 201, data: { tag, annotated: false, commit_sha: commitSha, ref: res?.data?.ref, node_id: res?.data?.node_id } };
      }
      const tagObject = await rest({
        endpoint: `repos/${a.owner}/${a.repo}/git/tags`,
        method: 'POST',
        body: { tag, message: String(a.message), object: commitSha, type: 'commit' },
      }, sig);
      const tagSha = tagObject?.data?.sha;
      if (!tagSha) throw new Error('GitHub did not return the created tag object.');
      const refRes = await rest({
        endpoint: `repos/${a.owner}/${a.repo}/git/refs`,
        method: 'POST',
        body: { ref: `refs/tags/${tag}`, sha: tagSha },
      }, sig);
      return { status: refRes?.status ?? 201, data: { tag, annotated: true, commit_sha: commitSha, tag_sha: tagSha, ref: refRes?.data?.ref } };
    },
  },
  upload_release_asset: {
    desc: "Upload a LOCAL FILE as a release asset (binary-safe; the bytes never pass through context). GitHub requires the uploads host and a raw body, which is what this op handles. 100MB per asset limit.",
    params: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      release_id: { type: "integer", description: "Numeric release id (not the tag name), from create_release / list_releases." },
      name: { type: "string", description: "Asset file name as it appears on the release, e.g. setup-1.2.0.exe." },
      file: { type: "string", description: "LOCAL path of the file to upload." }
    },
    required: ["owner","repo","release_id","name","file"],
    readOnly: false,
    run: async (a, sig) => {
      const name = String(a.name ?? '').trim();
      const file = String(a.file ?? '').trim();
      if (!name || !file) throw new Error('BAD ARGUMENTS: name and file are required.');
      const resolved = resolvePath(file);
      if (!existsSync(resolved)) throw new Error(`File not found: ${resolved}`);
      const size = statSync(resolved).size;
      if (size > 100 * 1024 * 1024) throw new Error(`Asset is ${(size / 1048576).toFixed(1)}MB; GitHub's release-asset limit is 100MB.`);
      // The uploads host is a DIFFERENT origin from api.github.com, and the body is
      // raw bytes — exactly the combination op=raw had to be hand-written for.
      const res = await rest({
        endpoint: `https://uploads.github.com/repos/${a.owner}/${a.repo}/releases/${a.release_id}/assets?name=${encodeURIComponent(name)}`,
        method: 'POST',
        rawBody: resolved,
      }, sig);
      const d = res?.data ?? {};
      return {
        status: res?.status ?? 201,
        data: { id: d.id, name: d.name, size: d.size ?? size, content_type: d.content_type, download_url: d.browser_download_url, state: d.state },
      };
    },
  },
};
for (const [k, v] of Object.entries(RELEASE_OPS)) ALL_OPS[k] = v;


// shell-tool.js — the single injected tool, the dispatcher, and apply().
//
// Everything the model sees is ONE tool (`github_op`) whose `op` argument picks
// the operation. The schema is built once at module load, so the prompt-cache
// prefix stays byte-stable across sessions.

/** Common shorthand → the real op name (the model reaches for these). */
const OP_ALIASES = {
  commits: 'list_commits', commit: 'get_commit',
  issues: 'list_issues', issue: 'issue_read',
  pulls: 'list_pull_requests', prs: 'list_pull_requests',
  pull_request: 'pull_request_read', pr: 'pull_request_read',
  branches: 'list_branches', branch: 'create_branch',
  tags: 'list_tags', tag: 'get_tag',
  releases: 'list_releases', release: 'get_latest_release',
  workflows: 'list_workflows', workflow: 'list_workflows',
  runs: 'list_workflow_runs', artifacts: 'list_workflow_artifacts',
  artifact: 'list_workflow_artifacts',
  discussions: 'list_discussions', discussion: 'get_discussion',
  file: 'get_file_contents', read_file: 'get_file_contents',
  gists: 'list_gists', gist: 'get_gist',
  notifications: 'list_notifications',
  projects: 'list_projects', project: 'get_project',
  collaborators: 'list_repository_collaborators',
  labels: 'get_label', teams: 'get_teams',
  milestones: 'list_repo_milestones', milestone: 'update_milestone',
  variables: 'list_repo_variables', topics: 'list_repo_topics',
  envs: 'list_environments', environments: 'list_environments',
  deployments: 'list_deployments', runners: 'list_runners',
  my_issues: 'list_user_issues', my_prs: 'list_user_pull_requests',
  users: 'list_user_issues',
};

/** Closest op names by edit distance — turns "Unknown op" into a usable hint. */
function nearestOps(op, names, limit = 3) {
  const target = String(op).toLowerCase();
  const pool = [...names];
  for (const [aliasName, aliasTarget] of Object.entries(OP_ALIASES)) {
    if (!pool.includes(aliasTarget)) pool.push(aliasTarget);
    if (!pool.includes(aliasName)) pool.push(aliasName);
  }
  const scored = pool.map((n) => {
    const s = n.toLowerCase();
    const a = target, b = s;
    const prev = new Array(b.length + 1);
    for (let i = 0; i <= b.length; i++) prev[i] = i;
    for (let i = 1; i <= a.length; i++) {
      let diag = prev[0];
      prev[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const tmp = prev[j];
        prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
        diag = tmp;
      }
    }
    return { n, d: prev[b.length] };
  }).filter((x) => x.d <= Math.max(3, Math.ceil(target.length / 2)))
    .sort((x, y) => x.d - y.d);
  return scored.slice(0, limit).map((x) => (OP_ALIASES[x.n] ?? x.n));
}

/** The pending review of the current user on a PR (GitHub allows only one). */
async function pendingReviewId(a, sig) {
  const reviews = await rest({ endpoint: `repos/${a.owner}/${a.repo}/pulls/${a.pull_number}/reviews?per_page=50` }, sig);
  const items = Array.isArray(reviews?.data?.items) ? reviews.data.items : (Array.isArray(reviews?.data) ? reviews.data : []);
  const mine = items.find((r) => r.state === 'PENDING');
  if (!mine) throw new Error('No pending review found for the current user. Create one with pull_request_review_write (omit event).');
  return mine.id;
}

/** The default branch of a repo (used when no source branch is given). */
async function defaultBranch(a) {
  const r = await rest({ endpoint: `repos/${a.owner}/${a.repo}`, fields: 'default_branch' });
  return r.data?.default_branch ?? 'main';
}

// ── Projects v2 (GraphQL only) ──────────────────────────────────────────────
//
// Projects v2 has NO REST surface: boards, items and field values are all
// GraphQL, and a board hangs off an organization, a user, or the viewer. These
// helpers keep the six project ops on ONE code path so they cannot drift apart.
// (Before this, all six shared a body that ignored every required parameter and
// returned a generic board LIST — so create_project created nothing,
// add_project_item added nothing, and update_project_item_field mutated nothing
// while reporting status 200. A write that lies is worse than one that fails.)

const PROJECT_CARD_FIELDS = 'id title number url public closed shortDescription items { totalCount } updatedAt';
/** A projectsV2 connection: the list envelope's fields plus pageInfo. */
const PROJECT_CARD = `totalCount pageInfo { hasNextPage endCursor } nodes { ${PROJECT_CARD_FIELDS} }`;

/**
 * Wrap a connection in the tool's uniform list envelope ({items,count,…}).
 * `extra` keys are merged in for the op-specific context (owner login, board
 * title) — they are NOT part of the envelope contract, just useful echoes.
 */
function projectListEnvelope(res, conn, extra = {}) {
  const nodes = Array.isArray(conn?.nodes) ? conn.nodes : [];
  const out = {
    status: res?.status ?? 200,
    data: {
      ...extra,
      items: nodes,
      count: nodes.length,
      ...(Number.isInteger(conn?.totalCount) ? { total_count: conn.totalCount } : {}),
      ...(conn?.pageInfo ? { page_info: conn.pageInfo } : {}),
    },
  };
  if (conn?.pageInfo?.hasNextPage) out.pagination = { has_more: true, next_cursor: conn.pageInfo.endCursor };
  return out;
}

/**
 * Run ONE projectsV2 query against the board owner.
 *
 * An unknown login does NOT error in GraphQL — `organization(login:"…")` returns
 * null — so the org→user fallback must test the PAYLOAD. Checking only the
 * try/catch (the old behaviour) made a missing org look like an empty board list.
 */
async function projectsV2Query(a, sig, { first, after, selection }) {
  const run = async (root) => {
    const query = root === 'viewer'
      ? `query($first: Int!, $after: String) { viewer { login projectsV2(first: $first, after: $after) { ${selection} } } }`
      : `query($owner: String!, $first: Int!, $after: String) { ${root}(login: $owner) { login projectsV2(first: $first, after: $after) { ${selection} } } }`;
    const variables = root === 'viewer'
      ? { first, after: after ?? null }
      : { owner: String(a.owner), first, after: after ?? null };
    const res = await graphqlCall({ query, variables }, sig);
    return { res, node: res?.data?.data?.[root] };
  };

  if (!a.owner) return run('viewer');
  let firstError;
  try { const r = await run('organization'); if (r?.node) return r; }
  catch (e) { firstError = e; }
  try { const r = await run('user'); if (r?.node) return r; }
  catch (e) { if (!firstError) firstError = e; }
  // A transport/quota failure is a CHANNEL problem — do not disguise it as
  // "this owner does not exist", or the caller goes hunting for a typo.
  if (firstError && /Network failure|rate limit|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(String(firstError.message))) throw firstError;
  throw new Error(`Owner "${a.owner}" is neither an organization nor a user visible to this token (Projects v2 needs the read:project scope; creating/updating also needs the project scope and write access).`);
}

/** Resolve a board owner (login or the viewer) to its GraphQL node ID. */
async function projectOwnerId(a, sig) {
  if (!a.owner) {
    const res = await graphqlCall({ query: 'query { viewer { id login } }' }, sig);
    const viewer = res?.data?.data?.viewer;
    if (!viewer?.id) throw new Error('Could not resolve the authenticated user — check that GITHUB_TOKEN is valid.');
    return { id: viewer.id, login: viewer.login, kind: 'user' };
  }
  const login = String(a.owner);
  for (const root of ['organization', 'user']) {
    let res;
    try {
      res = await graphqlCall({ query: `query($login: String!) { ${root}(login: $login) { id login } }`, variables: { login } }, sig);
    } catch { continue; }
    const node = res?.data?.data?.[root];
    if (node?.id) return { id: node.id, login: node.login, kind: root };
  }
  throw new Error(`Owner "${login}" is not an organization or user visible to this token.`);
}

// ── Issue fields (org-level custom fields) ─────────────────────────────────
//
// Issue fields are defined per ORGANIZATION and addressed by a NUMERIC field id;
// the values endpoint MERGES on POST and REPLACES wholesale on PUT. A name alone
// cannot be sent, so the definitions must be fetched first — the old code sent an
// empty variables map into a GraphQL mutation and swallowed the failure, so it
// "succeeded" while writing nothing.
async function issueFieldDefs(owner, sig) {
  let res;
  try {
    res = await rest({ endpoint: `orgs/${encodeURIComponent(owner)}/issue-fields?per_page=100` }, sig);
  } catch (e) {
    const msg = String(e?.message ?? e);
    // This endpoint answers 404 — not 403 — when the token cannot see the org, and
    // when the owner simply defines no fields. Spelling out both reasons stops the
    // caller from "fixing" a repository name that was never wrong.
    if (/(?:^|[^0-9])404(?:[^0-9]|$)/.test(msg)) {
      throw new Error(`NOT FOUND: no issue fields are visible for "${owner}". Issue fields are ORGANIZATION-level: a personal account has none, and a token that is not a member of the org gets a 404 from this endpoint.`);
    }
    throw e;
  }
  const data = res?.data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data)) return data;
  return [];
}

/** Coerce one value to the shape GitHub expects for its field data_type. */
function coerceIssueFieldValue(def, rawValue, problems, rawName) {
  const type = String(def.data_type ?? def.dataType ?? '').toLowerCase();
  const options = Array.isArray(def.options) ? def.options : [];
  const optNames = options.map((o) => String(o.name ?? o)).filter(Boolean);
  if (rawValue === null || rawValue === undefined) { problems.push(`"${rawName}": value is null`); return undefined; }
  if (type === 'number') {
    const n = Number(rawValue);
    if (!Number.isFinite(n)) { problems.push(`"${rawName}": ${JSON.stringify(rawValue)} is not a number`); return undefined; }
    return n;
  }
  if (type === 'date') {
    const d = String(rawValue);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) { problems.push(`"${rawName}": "${d}" must be an ISO date (YYYY-MM-DD)`); return undefined; }
    return d;
  }
  if (type === 'single_select') {
    const want = String(rawValue).toLowerCase();
    const hit = optNames.find((n) => n.toLowerCase() === want);
    if (!hit) { problems.push(`"${rawName}": "${rawValue}" is not an option (options: ${optNames.join(', ') || 'none'})`); return undefined; }
    return hit;
  }
  if (type === 'multi_select') {
    const list = Array.isArray(rawValue)
      ? rawValue
      : String(rawValue).split(',').map((s) => s.trim()).filter(Boolean);
    const out = [];
    for (const v of list) {
      const want = String(v).toLowerCase();
      const hit = optNames.find((n) => n.toLowerCase() === want);
      if (!hit) { problems.push(`"${rawName}": "${v}" is not an option (options: ${optNames.join(', ')})`); return undefined; }
      out.push(hit);
    }
    return out;
  }
  return typeof rawValue === 'string' ? rawValue : String(rawValue);
}

// ── error annotation (channel vs operation) ─────────────────────────────────
//
// A model that hits one failing op tends to conclude THE WHOLE TOOL is broken
// and switch to shell git / curl. That inference is expensive and usually
// wrong: nearly every failure is operation-level (bad args, 404, scope), while
// the channel is perfectly healthy. Errors therefore state which one it is and
// name working alternatives on the same channel.

/** Ops that read commit history — usable when list_commits is unavailable. */
const COMMIT_ALTERNATIVES = ['get_commit', 'list_branches', 'list_tags', 'get_repo', 'get_file_blame', 'search_commits'];
const ISSUE_ALTERNATIVES = ['search_issues', 'issue_read', 'list_issues', 'list_user_issues'];
const PR_ALTERNATIVES = ['list_pull_requests', 'pull_request_read', 'search_pull_requests'];
const FILE_ALTERNATIVES = ['get_file_contents', 'get_readme', 'download_file', 'get_file_blame'];
const FILE_WRITE_ALTERNATIVES = ['commit_file', 'push_files', 'create_or_update_file'];
const FILE_FAMILY = /^(get_file_contents|get_readme|download_file|get_file_blame|create_or_update_file|commit_file|push_files|delete_file)$/;

/** Same-channel fallbacks for an op that just failed. */
function alternativesFor(op) {
  // The file family is handled FIRST (before /commit/ catches commit_file), and
  // a failed WRITE is offered the other write paths — "go read a file" cannot
  // fix a write that never happened.
  if (FILE_FAMILY.test(op)) {
    const isWrite = /^(create_or_update_file|commit_file|push_files|delete_file)$/.test(op);
    const writes = FILE_WRITE_ALTERNATIVES.filter((o) => o !== op);
    return isWrite ? [...writes, ...FILE_ALTERNATIVES] : [...FILE_ALTERNATIVES, ...writes];
  }
  if (/commit|branch|tag|blame/.test(op)) return COMMIT_ALTERNATIVES;
  if (/issue/.test(op)) return ISSUE_ALTERNATIVES;
  if (/pull|pr_|review/.test(op)) return PR_ALTERNATIVES;
  if (/file|content|readme|blob|tree/.test(op)) return FILE_ALTERNATIVES;
  return [];
}

/**
 * Resolve a likely-correct repo name for a 404 (P1-4). One cheap call: list the
 * owner's repos (public profile order, ≤100) and pick the closest names.
 * Uses the repo LIST endpoint, not search — search would cost a second rate
 * bucket and miss private repos the token can actually see.
 */
async function suggestRepoName(owner, missingRepo, signal) {
  try {
    // Does the owner exist at all? (An unknown owner is a different answer.)
    let repos;
    try {
      const lr = await rest({
        endpoint: `users/${encodeURIComponent(owner)}/repos?per_page=100&sort=pushed`,
        fields: 'name,stargazers_count',
      }, signal);
      repos = lr.data?.items ?? (Array.isArray(lr.data) ? lr.data : []);
    } catch {
      // org vs user fallback
      const or = await rest({ endpoint: `orgs/${encodeURIComponent(owner)}/repos?per_page=100`, fields: 'name,stargazers_count' }, signal);
      repos = or.data?.items ?? [];
    }
    if (!repos.length) return { ownerExists: false };
    const target = String(missingRepo).toLowerCase();
    const scored = repos
      .map((r) => {
        const n = String(r.name ?? r).toLowerCase();
        let d;
        try { d = editDistance(target, n); } catch { d = 99; }
        const sub = (n.includes(target) || target.includes(n)) ? d - 4 : d;   // substring bonus
        return { name: r.name, stars: r.stargazers_count, d: sub };
      })
      .sort((x, y) => x.d - y.d)
      .slice(0, 3);
    const best = scored[0];
    if (!best || best.d > Math.max(6, Math.ceil(target.length * 0.6))) return { ownerExists: true, candidates: [] };
    return { ownerExists: true, name: best.name, stars: best.stars, candidates: scored.filter((s) => s.d <= best.d + 2).map((s) => s.name) };
  } catch {
    return null;   // network flaked during error handling — degrade to plain 404
  }
}

/**
 * Clean the params people copy straight out of a browser address bar.
 *
 * "hajisensai/" and "@hajisensai" both used to build `repos/hajisensai//fushi`
 * (→ 404 that reads like a wrong repo name), and `repo:"owner/name"` pasted from
 * a URL built a two-segment path. Case is GitHub's own business (repo/owner
 * matching is case-insensitive server-side), so it is left alone.
 */
function cleanSlug(value) {
  if (typeof value !== 'string') return value;
  return value.trim().replace(/^@+/, '').replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '');
}

function normalizeSlugArgs(a) {
  if (!a || typeof a !== 'object') return a;
  for (const k of ['owner', 'login', 'username', 'org', 'enterprise']) {
    if (typeof a[k] === 'string') a[k] = cleanSlug(a[k]);
  }
  if (typeof a.repo !== 'string') return a;
  const repo = cleanSlug(a.repo);
  if (!repo.includes('/')) { a.repo = repo; return a; }
  const segs = repo.split('/').filter(Boolean);
  const owner = typeof a.owner === 'string' ? a.owner : '';
  if (segs.length !== 2) {
    // "a/b/c" is never a repository name. Say how to split it instead of 404ing.
    throw new Error(`BAD ARGUMENTS: repo "${a.repo}" is not a bare repository name — pass owner and repo as two params.`);
  }
  if (!owner) { a.owner = segs[0]; a.repo = segs[1]; return a; }
  if (segs[0].toLowerCase() === owner.toLowerCase()) { a.repo = segs[1]; return a; }
  throw new Error(`BAD ARGUMENTS: repo "${a.repo}" names ${segs[0]}/${segs[1]} but owner is "${owner}" — pass one owner/repo pair, not two.`);
}

// Small Levenshtein for name distances (repos are ≤100, words are short).
function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (m > n && n < 3) return 99;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

/**
 * Wrap an op failure with a header that tells the model:
 *   - which op failed (so one bad op never condemns the whole tool)
 *   - whether it is the CALL that is wrong or the TOOL (channel is healthy)
 *   - concrete next moves on the SAME channel
 */
/**
 * One classifier, two consumers: the top-level error annotator and `batch`
 * (which must report STRUCTURED failures, not raw strings — the report's bug 3:
 * inside batch you otherwise cannot tell a 404 from a network blip).
 */
function classifyOpError(msg) {
  const m = String(msg ?? "");
  // "fields projection matched nothing" is what projectFields raises on a
  // user-supplied typo (get_tree/get_file_contents call it directly, without
  // rest()'s BAD ARGUMENTS wrapper) — a wrong field NAME is an argument error,
  // never a tool failure.
  // "Unknown op" is a typo in an ARGUMENT: calling it OP FAILED sends the caller
  // looking for a broken operation instead of a misspelled name.
  if (/^op="?[a-z_]+"? requires:/.test(m) || /missing:/.test(m) || /BAD ARGUMENTS/.test(m) || /fields projection matched nothing/.test(m) || /Unknown op "/.test(m)) {
    return { kind: 'BAD ARGUMENTS', advice: 'The call was incomplete — add the missing parameters and retry. This is NOT a tool failure.' };
  }
  // Case-insensitive "not found": our own ops raise `NOT FOUND: path "x" is not
  // here` (get_tree's subtree walk), and that must classify as a 404-style
  // resource miss instead of falling through to a generic "OP FAILED".
  if (/(?:^|[^0-9])404(?:[^0-9]|$)/.test(m) || /\bnot[\s_-]*found\b/i.test(m)) {
    return { kind: 'NOT FOUND', advice: 'The resource or path does not exist (check owner/repo/number, or the ref/branch name). This is NOT a tool failure.' };
  }
  // Rate limiting is a 403 too, and telling the caller "your token lacks the
  // scope" is actively wrong advice: the SAME request works a minute later.
  // Only a REAL rate limit. `/rate limit/i` also matched the headers suffix
  // appended to every 403 — which mislabelled "This workflow run cannot be
  // retried" (remaining=4943/5000) as a quota problem with a 41-minute wait.
  if (/API rate limit exceeded|rate limit exceeded|secondary rate limit|abuse detection|you have exceeded|\[rate limit:/.test(m)) {
    return { kind: 'RATE LIMIT', advice: "GitHub's rate limit (search allows ~30/min; secondary limits hit after bursts). Wait 30-60s and retry the SAME call — do NOT switch to curl/git, which hit the same limit. Everything else keeps working." };
  }
  // A 403 that still has quota AND carries a response body is a BUSINESS
  // rejection — retrying, waiting, or adding scopes will never change it, and
  // the body says exactly why.
  if (/403|Forbidden/.test(m) && /"message"\s*:\s*"/.test(m) && /remaining=([1-9]\d*)/.test(m)) {
    return { kind: 'REJECTED BY GITHUB', advice: 'GitHub refused this request as a business rule — the response body quoted in the message above says why. Retrying, waiting, or changing token scopes will not change the outcome.' };
  }
  if (/(?:^|[^0-9])40[13](?:[^0-9]|$)|Forbidden|scope|not accessible/.test(m)) {
    return { kind: 'PERMISSION', advice: 'The token lacks the required scope or you lack access to this resource. Other ops on this repo may still work.' };
  }
  if (/(?:^|[^0-9])422(?:[^0-9]|$)|Validation Failed/.test(m)) {
    return { kind: 'REJECTED BY GITHUB', advice: 'GitHub refused the request (business rule, not a tool bug). Adjust the parameters.' };
  }
  if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|UND_ERR_|Network failure|socket hang up|fetch failed/i.test(m)) {
    // A DNS sinkhole looks exactly like an outage but needs the OPPOSITE fix:
    // nothing on the network is broken, one hostname is answered with a loopback
    // address by a local filter. Telling the caller "the internet is down, wait a
    // minute" makes them wait for something that never clears.
    if (/DNS SINKHOLE/.test(m)) {
      return {
        kind: 'NETWORK',
        advice: "This is a DNS-level BLOCK, not an outage: the host named above is answered with a loopback address (127.0.0.1/::1) by a DNS filter or hosts entry, so the connect is refused while the rest of the internet works. Allow *.githubusercontent.com in that filter (Clash/AdGuard/router DNS) or add a hosts entry with a real CDN IP — retrying, waiting, or switching to curl/git all fail identically. Note it only affects release/archive/artifact DOWNLOADS; every other op is fine.",
      };
    }
    const alreadyRetried = /attempt\(s\)|ALREADY retried/i.test(m);
    return {
      kind: 'NETWORK',
      advice: alreadyRetried
        ? "The tool ALREADY retried with backoff and connections are being reset right now. Small requests may still get through while larger ones fail, so this is intermittent rather than fully down: retrying is safe (git blob/tree/commit POSTs are content-addressed and replay cleanly), and if a multi-file push keeps failing, split it into smaller batches — some links survive short requests and reset long ones. Do NOT switch to shell git / curl for the same body: it rides the same network path. If reads succeed while writes reset, note that asymmetry — it points at the link/proxy, not at this tool."
        : 'Transient network failure — retry once; if it persists the channel is down, not the op.',
    };
  }
  // A cut-off call: the transport stopped us, not the network and not the op.
  if (/CALL TIMED OUT|aborted|AbortError/i.test(m)) {
    return {
      kind: 'TIMEOUT',
      advice: 'The call was cut off by a timeout or cancellation. This is NOT a bug in the op: retry it. For a large download, the bytes already received are kept in a .part file and the next call continues from there (data.resumed_from tells you how much was reused). If it keeps happening on a big file, raise DSH_GITHUB_MAX_FILE_BYTES or call the op again — each call adds progress.',
    };
  }
  // A JavaScript error inside our own code is NOT the caller's mistake. Saying
  // "this operation failed" sends them re-checking arguments and the token,
  // which is exactly the wrong work; name it for what it is.
  if (/TypeError|ReferenceError|Cannot assign to read only|Cannot read propert|is not a function|is not iterable|undefined is not an object|null is not an object/.test(m)) {
    return { kind: 'TOOL BUG', advice: 'This is an INTERNAL github_op defect (a JavaScript error in the tool), not a problem with your arguments, the repo or the token. Other ops keep working; retry once, then use an alternative op from the list and report the op name so it can be fixed.' };
  }
  return { kind: 'OP FAILED', advice: 'This operation failed; the github_op channel itself is healthy — other ops keep working.' };
}

function annotateOpError(error, op, { suppressAlternatives = false } = {}) {
  const msg = String(error?.message ?? error);
  // Already annotated (e.g. rethrown) — do not stack headers.
  if (msg.startsWith('[github_op')) return error;

  const { kind, advice } = classifyOpError(msg);

  // A PATH miss inside one op (get_tree's subtree walk) is fixed by that op's own
  // message — it lists the entries that DO exist. Offering "try search_code
  // instead" here would send the caller down an unrelated road.
  const pathMiss = /NOT FOUND: path "/.test(msg);
  // A rate limit is a channel-wide condition: every other op hits the same
  // quota, so "try another op" is noise, not help.
  const alts = (suppressAlternatives || kind === 'BAD ARGUMENTS' || kind === 'RATE LIMIT' || pathMiss)
    ? []   // resource 404: every alternative op depends on the SAME missing repo; param typo: other ops cannot fix a wrong param name
    : alternativesFor(op).filter((o) => o !== op && ALL_OPS[o]);
  const lines = [
    `[github_op] op="${op}" failed — ${kind}.`,
    msg,
    '',
    advice,
  ];
  if (kind === 'RATE LIMIT') {
    // The response headers carry the refill time; use it instead of a guess.
    const wait = /(?:retry_after|resets_in)=(\d+)s/.exec(msg);
    lines.push(wait
      ? `Wait ${wait[1]}s (the quota refill time from GitHub's own headers), then retry the SAME call — nothing about your arguments or the token is wrong.`
      : 'Wait 30-60s, then retry the SAME call — nothing about your arguments or the token is wrong.');
  }
  if (!suppressAlternatives) lines.push('Keep using github_op: switch to another op on the SAME tool rather than falling back to shell git / curl.');
  if (alts.length) lines.push(`Working alternatives for this task: ${alts.join(', ')}.`);
  return new Error(lines.join("\n"));
}

/** Execute one op by name. */
async function runOp(op, args, signal) {
  // One normalisation point for EVERY op (and for every item inside `batch`,
  // which calls runOp too): people paste "hajisensai/" or "@hajisensai" out of a
  // URL, and "owner/name" into repo. Untouched, those become repos/hajisensai//fushi
  // → a 404 that reads like a wrong repo name.
  //
  // The host hands `args` over READ-ONLY (frozen). Normalising in place threw
  // "Cannot assign to read only property 'owner'" on EVERY op — even when the
  // value needed no change. Work on a shallow copy: the caller's object is never
  // touched, and only the copy we derive from it is normalised.
  args = normalizeSlugArgs({ ...args });
  // Argument-only gate, BEFORE any request — and before any branch below decides
  // what to do. An ignored scope parameter is a wrong answer delivered with
  // status 200; `batch` calls runOp directly, so the check lives here rather than
  // in execute() where nested items would bypass it.
  assertScopeParams(op, args);
  if (op === 'discover') {
    // Search the built-in catalog of 1242 REST endpoints. The catalog lives on
    // disk and is never part of the model-facing schema.
    const query = typeof args.query === 'string' ? args.query : '';
    if (!query.trim()) throw new Error('op=discover requires `query` — e.g. "delete workflow", "create pull request", "codespace secrets".');
    const hits = searchEndpoints(query, args.limit ?? 12);
    return {
      status: 200,
      data: {
        query,
        catalog_size: catalogSize(),
        matches: hits.map((h) => ({ method: h.method, path: h.path, summary: h.summary, score: Math.round(h.score) })),
        hint: hits.length
          ? 'Use these with op=raw: {op:"raw", endpoint:"<path with values substituted>", method:"<METHOD>"}.'
          : 'No match. Try different words, or use op=raw with a path you know.',
      },
    };
  }
  if (op === 'raw') {
    try {
      return await rest({
        endpoint: args.endpoint,
        method: args.method ?? 'GET',
        body: args.body,
        rawBody: args.rawBody,
        contentFile: args.contentFile,
        raw: args.raw,
        accept: args.accept,
        fields: args.fields,
        fieldsStrict: true,
        saveTo: args.saveTo,
        detail: args.detail,
        drop: args.drop,
        keep: args.keep,
        // op=raw is the escape hatch: the caller needs the REAL response (status,
        // headers, and the URL a redirect landed on) to hand a large binary to an
        // external downloader. Named ops keep the clean envelope.
        exposeHeaders: true,
      }, signal);
    } catch (error) {
      // A wrong path is the most common failure — attach the closest endpoints
      // so the model can correct itself instead of guessing again.
      const msg = String(error?.message ?? error);
      if (/\b404\b/.test(msg) && args.endpoint) {
        // A resource 404 ("this run has no logs") is not a path typo, and the top
        // suggestion used to be the very endpoint the caller just used — which
        // reads as "you misspelled it" and helps no one. Compare SEGMENT BY
        // SEGMENT: a catalog placeholder (`{owner}`, `{run_id}`) matches anything
        // at its position, concrete segments must be equal. Only then is a
        // candidate the SAME endpoint, and only then is it dropped.
        const segmentsMatch = (requestPath, catalogPath) => {
          const a = String(requestPath).toLowerCase().split('/').filter(Boolean);
          const b = String(catalogPath).toLowerCase().split('/').filter(Boolean);
          return a.length === b.length && b.every((c, i) => (/^\{/.test(c) && c.endsWith('}')) || c === a[i]);
        };
        const suggestions = suggestEndpoints(args.endpoint, 8).filter((s) => !segmentsMatch(args.endpoint, s.path)).slice(0, 5);
        const logsHint = /runs\/[^/]+\/logs?(\?|$)/.test(String(args.endpoint).toLowerCase())
          ? '\nA 404 on a run-logs endpoint usually means the run has NO logs yet — a 0-job or startup_failure run never produced any. get_workflow_failure(owner, repo, run_id) diagnoses which.'
          : '';
        if (suggestions.length) {
          throw new Error(
            `${msg}${logsHint}\nDid you mean one of these?\n` +
            suggestions.map((s) => `  ${s.method} ${s.path} — ${s.summary}`).join('\n') +
            `\nUse them with op=raw (e.g. {op:"raw", endpoint:"${suggestions[0].path}", method:"${suggestions[0].method}"}). ` +
            `Call op=discover with a keyword to search the whole catalog.`,
          );
        }
        if (logsHint) throw new Error(`${msg}${logsHint}`);
      }
      throw error;
    }
  }
  if (op === 'graphql') {
    if (typeof args.query !== 'string' || !args.query.trim()) {
      throw new Error('op=graphql requires `query` (GraphQL query string).');
    }
    return graphqlCall({ query: args.query, variables: args.variables ?? {} }, signal);
  }

  const entry = ALL_OPS[op];
  if (!entry) {
    const alias = OP_ALIASES[op];
    if (alias && ALL_OPS[alias]) {
      const aliased = ALL_OPS[alias];
      const missingAliased = aliased.required.filter((r) => args[r] === undefined || args[r] === null);
      if (missingAliased.length === 0) return aliased.run(args, signal);
      // The alias IS valid — falling through to "Unknown op" read like a typo and
      // sent the caller hunting for a name they had actually spelled right.
      throw new Error(`op="${op}" is an alias for "${alias}": op="${alias}" requires: ${aliased.required.join(', ')} (missing: ${missingAliased.join(', ')}).`);
    }
    const near = nearestOps(op, Object.keys(ALL_OPS));
    throw new Error(
      ` Unknown op "${op}".` +
      (near.length ? ` Did you mean: ${near.map((n) => `"${n}"`).join(', ')}?` : '') +
      // Never dump all 168 names here: that costs ~1k tokens of context for a
      // typo, which is exactly the waste this tool exists to avoid. Point at the
      // two places the list already lives.
      ` (${Object.keys(ALL_OPS).length} ops exist — the op enum in the tool schema lists them all; op="discover" searches them by keyword; the github-ops skill documents each one's parameters.)`,
    );
  }
  const missing = entry.required.filter((r) => args[r] === undefined || args[r] === null);
  if (missing.length > 0) {
    throw new Error(`op="${op}" requires: ${entry.required.join(', ')} (missing: ${missing.join(', ')}).`);
  }
  return entry.run(args, signal);
}

// ── ops that already consume `fields` / `detail` inside their run ───────────
// The tool exit also applies a user `fields` whitelist for ops that don't
// declare one. Applying it a SECOND time over an already-projected envelope is
// what broke list_workflow_runs/list_workflow_artifacts (`{workflow_runs,count}`
// stopped looking like a list and every bare name was rejected). Detect the
// ops that forward it (§ they literally read a.fields/detail) and skip them.
//
// Two hardening rules, both from a real silent failure:
//  1. COMMENT OUT the source before matching. The old scan counted a mention
//     inside a `//` comment as "this op consumes fields", so documenting the
//     parameter could silently disable the exit-side projection.
//  2. Declaring `params.fields` is NOT evidence of consuming it — that is
//     exactly how get_file_contents lost `fields` on single files (it declared
//     the param for directory listings only, so the exit skipped it and the file
//     branch never read it: `fields` became a no-op that not even a typo could
//     surface). Declaration now only counts when the op ALSO reads it.
const stripJsComments = (code) => code
  .replace(/\/\*[\s\S]*?\*\//g, ' ')   // block comments
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1 '); // line comments (the [^:] guard keeps "https://" intact)

const FIELDS_AWARE_OPS = (() => {
  const s = new Set();
  for (const [opName, e] of Object.entries(ALL_OPS)) {
    try {
      const src = stripJsComments(String(e.run ?? ''));
      // Reads it (or hands it to rest(), which projects): the op owns the shape.
      if (/\ba\.fields\b|\ba\.detail\b|\bargs\.fields\b/.test(src)) s.add(opName);
    } catch { /* ignore */ }
  }
  return s;
})();

// ── parameter → owning-op map (P2-6 foreign-param notes) ───────────────────
// Which ops DECLARED a parameter is recorded at table-load time — it survives
// user field-projection. Reverse-mapping lets us tell "limit is discover-only"
// from "that key exists somewhere" even when the response was reshaped.
const PARAM_OWNERS = (() => {
  const map = new Map();
  for (const [opName, e] of Object.entries(ALL_OPS)) {
    for (const p of Object.keys(e.params ?? {})) {
      if (!map.has(p)) map.set(p, []);
      map.get(p).push(opName);
    }
  }
  return map;
})();

// ── foreign-parameter detection (P2-6) ──────────────────────────────────────
// 160 ops share ~200 flattened parameters; using another op's param is the most
// common silent mistake. Compute the union of every op's declared params once,
// then flag params that belong to OTHER ops (or to raw/graphql/discover only).
const ALL_PARAM_NAMES = (() => {
  const s = new Set();
  for (const e of Object.values(ALL_OPS)) for (const k of Object.keys(e.params ?? {})) s.add(k);
  for (const k of ['endpoint', 'method', 'body', 'rawBody', 'contentFile', 'raw', 'accept', 'fields', 'detail', 'drop', 'keep', 'max_bytes', 'saveTo', 'query', 'variables', 'limit']) s.add(k);
  return s;
})();
const GENERIC_PARAMS = new Set(['op', 'fields', 'detail', 'drop', 'keep', 'max_bytes', 'saveTo']);

/** Which generic/foreign params does this call use that the op does not declare? */
function foreignParamsFor(op, args) {
  const entry = ALL_OPS[op];
  if (!entry) return [];
  const mine = new Set(Object.keys(entry.params ?? {}));
  const notes = [];
  for (const k of Object.keys(args)) {
    if (k === 'op' || GENERIC_PARAMS.has(k)) continue;
    if (mine.has(k)) continue;
    if (k === 'limit' && op !== 'discover') notes.push('limit is op=discover-only — ignored here');
    else if (k === 'endpoint' || k === 'method' || k === 'body' || k === 'raw' || k === 'accept' || k === 'rawBody' || k === 'contentFile') {
      if (op !== 'raw') notes.push(`${k} is op=raw-only — ignored by op="${op}"`);
    } else if (k === 'query' && op !== 'graphql' && op !== 'discover') {
      notes.push('query is op=graphql/discover-only — ignored here');
    } else if (/^search_/.test(op) && (k === 'owner' || k === 'repo')) {
      // The worst kind of silent drop: the call SUCCEEDS and the results look
      // scoped. Say plainly that they are not — and how this particular search
      // can actually be scoped, which differs per endpoint.
      const how = op === 'search_issues' || op === 'search_pull_requests'
        ? 'Scope it with a query qualifier: "repo:owner/name <terms>".'
        : op === 'search_repositories'
          ? 'Repository search cannot target one repo; put "user:owner <terms>" (or "org:owner <terms>") in the query instead.'
          : 'This search has no repository scope; the result set is global — drop owner/repo.';
      notes.push(`"${k}" is not a parameter of op="${op}" — it was NOT applied, so the search ran UNSCOPED across all of GitHub. ${how} (search_code / search_commits do take owner+repo.)`);
    } else if (ALL_PARAM_NAMES.has(k)) {
      notes.push(`"${k}" belongs to other ops — ignored by op="${op}"`);
    } else {
      notes.push(`"${k}" is not a known parameter — ignored by op="${op}"`);
    }
  }
  return notes;
}

// ── scope parameters must never be silently ignored ────────────────────────
// A parameter that CHANGES WHAT YOU ASKED FOR is not a cosmetic extra. Sending
// `branch` to list_commits and getting the default branch back is a 200 that
// answers a different question; sending `run_id` to the repo-wide artifact list
// returns every build. Both were reported as "picked the wrong build, silently".
// So: a SCOPE parameter the op does not declare is a hard BAD ARGUMENTS with the
// name that WOULD work, and it is checked before any network call.
const SCOPE_PARAMS = new Set([
  'branch', 'ref', 'sha', 'head_sha', 'base_sha', 'commit_sha', 'tag', 'tag_name',
  'run_id', 'workflow_id', 'job_id', 'artifact_id', 'asset_id', 'release_id',
  'project_id', 'item_id', 'field_id', 'content_id', 'path', 'paths', 'directory',
  'org', 'login', 'issue_number', 'pull_number', 'discussion_number', 'comment_id',
]);

/** How to spell a scope parameter this op does not have. */
const SCOPE_SYNONYMS = {
  branch: ['sha', 'ref', 'head_branch'],
  ref: ['sha', 'branch', 'head_sha'],
  sha: ['ref', 'head_sha', 'branch'],
  head_sha: ['sha', 'ref'],
  tag: ['tag_name', 'ref'],
  tag_name: ['tag'],
  run_id: ['workflow_id'],
  workflow_id: ['run_id'],
  path: ['paths', 'file'],
  paths: ['path', 'directory'],
  login: ['owner', 'actor'],
  org: ['owner'],
  issue_number: ['pull_number', 'discussion_number'],
  pull_number: ['issue_number'],
};

/**
 * Refuse a scope parameter the op does not implement.
 * Returns an array of notes for the SOFT cases (unknown names) — the hard cases
 * throw, because a wrong scope is not something a warning can repair.
 */
function assertScopeParams(op, args) {
  const entry = ALL_OPS[op];
  if (!entry) return;                     // raw / graphql / discover are checked elsewhere
  const mine = new Set(Object.keys(entry.params ?? {}));
  for (const k of Object.keys(args)) {
    if (k === 'op' || GENERIC_PARAMS.has(k) || mine.has(k)) continue;
    if (!SCOPE_PARAMS.has(k)) continue;
    const alternatives = (SCOPE_SYNONYMS[k] ?? []).filter((alt) => mine.has(alt));
    const owners = [...new Set(PARAM_OWNERS.get(k) ?? [])].filter((o) => o !== op).slice(0, 4);
    const hint = alternatives.length
      ? `For op="${op}" use ${alternatives.map((alt) => `"${alt}"`).join(' or ')} instead.`
      : `op="${op}" takes no equivalent parameter — drop "${k}".`;
    throw new Error(
      `BAD ARGUMENTS: op="${op}" has no "${k}" parameter, and it was NOT applied — so the result would NOT be scoped the way you asked. `
      + `${hint}`
      + (owners.length ? ` (Ops that do take "${k}": ${owners.join(', ')}.)` : ''),
    );
  }
}

// ── one accurate description per SHARED parameter ───────────────────────────
//
// The schema is a FLAT union of every op's parameters, so a name like `name` or
// `branch` has exactly ONE description no matter how many ops use it. Taking
// whichever op happened to declare it first made the schema lie for everyone
// else: `name` read "Repository name." for the op that uploads a release ASSET,
// and `branch` read "Branch to commit to." for the op that DELETES one.
//
// The old fix was a "(op: …)" suffix — 157 of them, ~966 tokens — but it only
// names the FIRST owner, so it misleads the other 132 ops that use `owner`.
// Instead: short, op-neutral wording here, and the per-op detail stays in the
// github-ops skill (which is loaded only when needed).
const PARAM_DESCRIPTIONS = {
  owner: 'Repository owner (user or org).',
  repo: 'Repository name.',
  name: 'A name — repo, label, artifact filter, asset filename, workflow/variable/secret/team name. Which one is decided by the op.',
  branch: 'A branch name: the target, the source, the new one, or a filter — per the op.',
  org: 'Organization login: the scope of the operation, or a destination.',
  description: 'Free-text description for the thing being created or updated.',
  title: 'Title of the issue / pull request / project / milestone / release.',
  sha: 'A commit or blob SHA. The op decides which: base commit, blob being replaced, ref to read, or tag target.',
  ref: 'Branch, tag, or commit SHA to act on.',
  content: 'Content payload: file text for file ops, reaction content ("+1", "heart", …) for reaction ops.',
  text: 'Markdown body: comment, issue/PR description, or review body.',
  first: 'Page size (max 100 unless the op says otherwise).',
  after: 'Cursor for the next page, from data.page_info.endCursor.',
  login: 'User login to read, instead of the authenticated user.',
  since: 'ISO-8601 timestamp lower bound.',
  files: 'Files to write: repo-path → LOCAL path (push_files) or repo-path → text (gists).',
  base: "The pull request's base branch/ref, or a filter for it.",
  head: "The pull request's head branch/ref, or a filter for it.",
  thread_id: 'Review-thread or notification-thread ID, per the op.',
  run_id: 'Workflow run id.',
  tag: 'Tag name, e.g. v1.2.0.',
  query: 'Search text for search_* ops (GitHub qualifiers allowed: repo:, author:, language:). For op=graphql it is the GraphQL document — and do NOT put type:discussion inside it (that zeroes results; pass the type argument instead). For op=discover it is plain keywords, e.g. "delete workflow".',
  saveTo: 'Where to write the response body: an absolute path is honoured exactly, a bare name lands in $DSH_HOME/storages/github-lite/. Works for the download ops (download_artifact / download_file / download_repo_archive / download_release_asset) as well as op=raw.',
  comment_id: 'Comment ID.',
  project_id: 'Projects v2 node ID (PVT_…).',
  item_id: 'Projects v2 item node ID (PVTI_…).',
  field_id: 'Projects v2 field node ID (PVTF_… / PVTSSF_…).',
};

/** The single tool definition. Its schema is assembled once, at module load. */
const GITHUB_OP_TOOL = (() => {
  const properties = {
    op: {
      type: 'string',
      // NO property-level `required: true` here. That form belongs to the SDK's
      // defineTool() DSL, which compiles it into JSON Schema. This plugin cannot
      // import the SDK (a `.dsh/plugins` dir gets no peer resolution), so the
      // object is handed to the host AS JSON Schema — where a property's
      // `required` must be an ARRAY of names. A bare `true` fails the host's
      // metaschema and the whole run dies with "Tool N function has invalid
      // 'parameters' schema: True is not of type 'array'".
      enum: [...Object.keys(ALL_OPS), 'raw', 'graphql', 'discover'],
      description:
        'The operation to perform. Use a named op for everything the cookbook covers; ' +
        'op="raw" for any REST endpoint not listed (needs endpoint); op="graphql" for GraphQL (needs query); ' +
        'op="discover" to SEARCH the built-in catalog of 1242 GitHub REST endpoints (needs query) when you are not sure which endpoint or method to use. ' +
        'Load the github-ops skill first for the op cookbook (each op\'s parameters, examples, pitfalls).',
    },
  };
  for (const entry of Object.values(ALL_OPS)) {
    for (const [key, spec] of Object.entries(entry.params ?? {})) {
      if (key in properties) continue; // first definition wins for shared params
      // Shared params get the neutral wording above; the rest keep the text their
      // own op wrote (accurate, because only that op uses them). No "(op: …)"
      // suffix: it named the first owner, which is the wrong op for everyone else.
      properties[key] = { ...spec, description: PARAM_DESCRIPTIONS[key] ?? (spec.description ?? '') };
    }
  }
  // Generic escape-hatch params (op=raw / op=graphql).
  properties.endpoint = {
    type: 'string',
    description: 'op=raw only: REST path after https://api.github.com/, e.g. "repos/owner/repo".',
  };
  // `query` is declared by the search_* ops AND used by op=graphql/op=discover.
  // Assigning the GraphQL wording unconditionally made every search op advertise
  // itself as a GraphQL parameter.
  // `query` is declared by the search_* ops AND used by op=graphql/op=discover.
  // Assigning the GraphQL wording unconditionally made every search op advertise
  // itself as a GraphQL parameter. Text lives in PARAM_DESCRIPTIONS (one source).
  properties.query = { type: 'string', description: PARAM_DESCRIPTIONS.query };
  properties.method = { type: 'string', description: 'op=raw only: HTTP method. Default GET.' };
  properties.body = { type: 'object', description: 'op=raw only: JSON request body.' };
  properties.rawBody = {
    type: 'string',
    description: 'op=raw only: LOCAL FILE PATH sent as the raw request body (application/octet-stream) — release-asset/binary uploads. Read from disk; content never passes through context.',
  };
  properties.contentFile = {
    type: 'string',
    description: 'op=raw only: LOCAL FILE PATH whose contents get committed to the endpoint path (read from disk + base64 here).',
  };
  properties.raw = { type: 'boolean', description: 'op=raw only: return the verbatim response text instead of parsed JSON.' };
  properties.accept = { type: 'string', description: 'op=raw only: override the Accept header, e.g. application/vnd.github.raw.' };
  properties.fields = { type: 'string', description: 'Field projection for ANY op (comma-separated, dot paths allowed): return ONLY these fields. Works on every named op as well as op=raw — get_file_contents/get_repo/directory listings included. Bare names are per-item fields on a list; dotted paths are real paths (commit.sha, assets.name). A name that matches nothing is a loud BAD ARGUMENTS listing the keys that exist — it never silently returns the full object.' };
  properties.detail = { type: 'boolean', description: 'true = return the full raw API response: no default wash, no lean projection. Use only when the washed shape is genuinely not enough.' };
  properties.drop = { type: 'array', description: 'Extra keys to strip from the FINAL response of ANY op, on top of the default wash. Trailing * is a prefix wildcard, e.g. ["sha", "avatar_*"]. A pattern matching nothing is a loud BAD ARGUMENTS listing the visible keys.' };
  properties.keep = { type: 'array', description: 'Whitelist — return ONLY keys matching these (trailing * supported), for ANY op, skipping the default wash.' };
  properties.max_bytes = { type: 'integer', description: 'get_file_contents only: truncate file content to this many bytes (default 64000). Truncated output carries _truncated and _original_bytes.' };
  properties.saveTo = { type: 'string', description: PARAM_DESCRIPTIONS.saveTo };
  properties.limit = { type: 'integer', description: 'op=discover only: how many catalog matches to return (default 12).' };

  return {
    name: 'github_op',
    description:
      'The GitHub tool. Use it INSTEAD of gh CLI / curl / pwsh web requests for ANY GitHub read or write: repos, files, issues, PRs, branches, releases, search, Discussions, Projects, and account-repo operations like deleting a repository. ' +
      'Pick the operation with `op` (the enum lists all of them) and pass that op\'s parameters. ' +
      'Load the github-ops skill first for the op cookbook. ' +
      'Committing an existing local file: use the commit_file / push_files ops with the local path — the file is read from disk, so its content never passes through context. ' +
      'Auth is automatic via GITHUB_TOKEN — never ask the user for a token, never read .env through the shell.',
    // `op` is the ONE required argument: declaring it here lets the HOST reject a
    // call that omits it before it ever reaches execute(). The hand-written
    // BAD ARGUMENTS check below stays as the friendly message (it names
    // op="discover" as the way to find an op), but it is no longer the only gate.
    parameters: { type: 'object', properties, required: ['op'] },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'integer', description: 'HTTP status code.' },
          pagination: {
            type: 'object',
            description: 'Structured pagination. has_more true means pass next_page (or next_url) into the next call.',
            properties: {
              has_more: { type: 'boolean', description: 'Whether another page exists.' },
              next_page: { type: 'integer', description: 'Page number to request next.' },
              next_url: { type: 'string', description: 'Endpoint path + query for the next page; use it directly as endpoint.' },
              header: { type: 'string', description: 'Raw RFC 5988 Link header, kept for compatibility.' },
            },
            required: ['has_more'],
          },
          _original_bytes: { type: 'integer', description: 'Pre-truncation size, when the payload was shrunk.' },
          headers: { type: 'object', description: 'op=raw only: the real response headers (location, content-length, content-type, etag, accept-ranges, rate limits). Use these to decide whether a binary can be resumed, or to hand the CDN URL to an external downloader.' },
          url: { type: 'string', description: 'op=raw only: the final URL after redirects. For artifact/release-asset endpoints this is the signed CDN URL — fetch it directly (and resumably) yourself.' },
          warnings: { type: 'array', description: 'Top-level warnings about THIS call — chiefly parameters that were accepted but had no effect. Read them before trusting the result; they are deliberately not buried inside data.' },
          data: { type: 'object', description: 'Response payload. Lists are under data.items; plain text under data.value.' },
        },
        required: ['status', 'data'],
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const op = args.op;
      if (typeof op !== 'string' || !op.trim()) {
        // This is the most common mistake, so it must also be the CHEAPEST: the
        // full enum pasted here cost ~1.5k tokens per slip. The schema already
        // carries the list, `discover` searches it, and the skill documents it.
        throw annotateOpError(
          new Error('BAD ARGUMENTS: op is required. Pass an op name from this tool\'s enum (governed by the github-ops skill); op="discover" with a keyword finds one, e.g. {op:"discover", query:"delete workflow"}.'),
          '(none)',
          { suppressAlternatives: true },
        );
      }
      const cleanOp = op.trim();
      // Argument-only validation runs BEFORE the network call: a contradiction
      // the caller can fix must not cost a doomed round trip (and must not be
      // masked by a 404 the doomed call happens to return first).
      // fields + detail together: detail means "verbatim body, no projection",
      // so one of the two would be silently ignored. Say which instead.
      if (args.detail && typeof args.fields === 'string' && args.fields.trim()) {
        throw annotateOpError(
          new Error('BAD ARGUMENTS: fields and detail are mutually exclusive — detail returns the full verbatim body (no projection), so fields would be ignored. Pass one.'),
          cleanOp, { suppressAlternatives: true },
        );
      }
      let result;
      try {
        result = await runOp(cleanOp, args, exec?.signal);
      } catch (error) {
        // An OPERATION-level failure (bad args, 404, missing resource) must be
        // distinguishable from a CHANNEL-level failure (the tool itself is
        // broken). The model's correct response differs: fix the call vs. keep
        // using other ops on the same channel. Label the error accordingly so it
        // never abandons github_op for shell git over a single bad call.
        const msg0 = String(error?.message ?? error);
        // A repo-level 404 usually means a WRONG NAME, not a wrong op — and the
        // alternatives we would suggest all depend on the same missing repo, so
        // they are actively misleading. Resolve the right name first (one cheap
        // search round), then annotate with did-you-mean and suppressed alts.
        if (args.owner && args.repo && /\b404\b|Not Found/.test(msg0) && !msg0.startsWith('[github_op')) {
          // Use the NORMALISED pair for both the lookup and the message: with a
          // raw "owner/" the suggestions endpoint itself 404s and the did-you-mean
          // silently degrades to "nothing found".
          const slug = (() => { try { return normalizeSlugArgs({ ...args }); } catch { return args; } })();
          const guess = await suggestRepoName(String(slug.owner), String(slug.repo), exec?.signal);
          const annotated = annotateOpError(error, cleanOp, { suppressAlternatives: true });
          // `guess` used to be printed whenever it was truthy — but the "owner
          // exists, no similar name" answer is `{ownerExists:true, candidates:[]}`,
          // which has no `name`, and the line read:
          //   Did you mean hajisensai/undefined? Try: {op:"get_repo", repo:"undefined"}
          // A suggestion that is guaranteed to 404 again and makes the caller
          // doubt their own arguments. Only print a candidate that has a name.
          if (guess?.name) {
            annotated.message += `\nDid you mean ${slug.owner}/${guess.name}${guess.stars !== undefined ? ` (${guess.stars}★)` : ''}? Try: {op:"${cleanOp}", owner:"${slug.owner}", repo:"${guess.name}"}.`;
          } else if (guess && guess.ownerExists === false) {
            annotated.message += `\nOwner "${slug.owner}" does not exist (or is invisible to this token) — check the login first, then the repo name.`;
          } else if (guess === null) {
            annotated.message += `\nRepo "${slug.owner}/${slug.repo}" was not found — the name-similarity lookup also failed, so nothing can be suggested. Verify the exact name (private repos of other users look like 404).`;
          } else {
            annotated.message += `\nRepo "${slug.owner}/${slug.repo}" was not found and nothing similar exists under that owner — verify the exact name (private repos of other users are invisible to this token and look like 404).`;
          }
          throw annotated;
        }
        throw annotateOpError(error, cleanOp);
      }
      // User `fields` on an op that does NOT consume it: honor it anyway. A
      // whitelist is a RESPONSE-SHAPE control (drop/keep/detail already apply to
      // every op at this exit), not op behavior — silently ignoring it was the
      // "get_readme + fields → no-op" hole. Ops that read a.fields/detail inside
      // their run already projected (with their own lean default); re-projecting
      // their output made valid bare names fail (fd report: Actions ops).
      if (typeof args.fields === 'string' && args.fields.trim() && !args.detail && !FIELDS_AWARE_OPS.has(cleanOp)) {
        try {
          result = { ...result, data: projectFields(result?.data, args.fields, 'strict') };
        } catch (pe) {
          throw annotateOpError(new Error(`BAD ARGUMENTS: ${String(pe?.message ?? pe)}`), cleanOp, { suppressAlternatives: true });
        }
      }
      // User drop/keep act on the FINAL data shape, for EVERY op — named ops do
      // not forward these params to rest(), so applying them there would be the
      // silent no-op the field report caught (P1). drop is subtractive (a miss
      // is reported, not fatal); keep is assertive (a miss is an error).
      let filterNotes = [];
      if (Array.isArray(args.drop) || Array.isArray(args.keep)) {
        try {
          const filtered = userFilterFields(result?.data, args.drop, args.keep);
          result = { ...result, data: filtered.data };
          filterNotes = filtered.notes ?? [];
        } catch (fe) {
          // Param typo, not a wrong op — the alternatives list would be noise.
          throw annotateOpError(fe, cleanOp, { suppressAlternatives: true });
        }
      }
      // Final gate: degrade optional fields instead of letting them violate the
      // output contract. A decorative field must never fail the whole call.
      const out = finalizeOutput(result);
      // P2-6: a parameter that belongs to ANOTHER op must never vanish silently.
      const notes = [...foreignParamsFor(cleanOp, args), ...filterNotes];
      // WARNINGS live at the TOP level, not inside data: an agent reads
      // data.items and never scrolls the tail of the payload, so a note buried
      // there is a note nobody sees.
      if (notes.length) out.warnings = notes;
      return out;
    },
    presentCall: (args) => ({
      card: 'generic',
      kind: 'read',
      title: `github_op ${args.op ?? ''}`,
      rawInput: JSON.stringify(args).slice(0, 120),
    }),
  };
})();

function apply(ctx) {
  ctx.effect(() => {
    const disposers = [];
    disposers.push(ctx.tools.register(GITHUB_OP_TOOL));
    return () => { for (const d of disposers) d(); };
  }, 'dsh-github-lite.dispatcher');
}

export { name, inject, apply };
