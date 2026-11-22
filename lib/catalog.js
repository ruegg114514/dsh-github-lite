// lib/catalog.js — the endpoint catalog: search + "did you mean" suggestions.
// The catalog lives on disk (endpoint-catalog.json) and is NEVER injected into
// the model context — it is only read when a discover/suggest call happens.
//
// NOTE: import.meta.url is unreliable here — the host loader rewrites module
// identity, so it can point at the CALLER's file rather than this module.
// Resolve the catalog by probing known plugin locations instead.
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

const HERE = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

function catalogCandidates() {
  const c = [join(HERE, 'endpoint-catalog.json')];
  const home = process.env.DSH_HOME;
  if (home) {
    const plug = join(home, 'plugins', 'dsh-github-lite');
    c.push(join(plug, 'lib', 'endpoint-catalog.json'));
    c.push(join(plug, 'endpoint-catalog.json'));
  }
  return c;
}

let CATALOG = null;
let SEGMENT_FREQ = null;
function catalog() {
  if (CATALOG) return CATALOG;
  for (const p of catalogCandidates()) {
    if (!existsSync(p)) continue;
    try {
      CATALOG = JSON.parse(readFileSync(p, 'utf8'));
      return CATALOG;
    } catch { /* try the next candidate */ }
  }
  return (CATALOG = []);
}

/** Verb synonyms so "list X" matches GET and "remove X" matches DELETE. */
const VERB_HINTS = {
  list: ['GET'], get: ['GET'], fetch: ['GET'], read: ['GET'], show: ['GET'],
  create: ['POST'], add: ['POST'], new: ['POST'], trigger: ['POST'], dispatch: ['POST'], run: ['POST'], start: ['POST'], enable: ['POST'], subscribe: ['POST'],
  update: ['PATCH', 'PUT'], edit: ['PATCH', 'PUT'], set: ['PATCH', 'PUT'], change: ['PATCH', 'PUT'], rename: ['PATCH', 'PUT'], move: ['PATCH', 'PUT'], transfer: ['POST', 'PATCH'],
  delete: ['DELETE'], remove: ['DELETE'], drop: ['DELETE'], destroy: ['DELETE'], dismiss: ['DELETE'], clear: ['DELETE'], revoke: ['DELETE'],
  merge: ['POST', 'PUT'], rerun: ['POST'], cancel: ['POST'], close: ['PATCH', 'POST'], reopen: ['PATCH', 'POST'], approve: ['POST'], submit: ['POST'],
};

/** Split a path into comparable segments. */
function pathSegments(p) {
  return p.toLowerCase().split('/').filter(Boolean);
}

/**
 * Normalise a query word so it can match a path segment: singular/plural and
 * simple word forms. "repository" must match the segment "repos".
 */
const STEMS = {
  repositor: 'repos', repository: 'repos', repo: 'repos',
  workflow: 'workflows', workflow_run: 'runs',
  discussion: 'discussions', comment: 'comments',
  secret: 'secrets', variable: 'variables',
  milestone: 'milestones', branch: 'branches',
  release: 'releases', label: 'labels',
  gists: 'gists', gist: 'gists',
  codespace: 'codespaces',
  webhook: 'hooks', hook: 'hooks',
  invitation: 'invitations',
  member: 'members', membership: 'memberships',
  project: 'projects',
  artifact: 'artifacts', runner: 'runners',
  deployment: 'deployments', environment: 'environments',
  package: 'packages', notification: 'notifications',
  team: 'teams', collaborator: 'collaborators',
  topic: 'topics', autolink: 'autolinks',
  subscription: 'subscriptions', permission: 'permissions',
};
function stem(w) {
  if (STEMS[w]) return STEMS[w];
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.endsWith('s') && w.length > 3) return w.slice(0, -1);
  return w;
}
/** All forms a word could take, so either side can match. */
function forms(w) {
  const s = stem(w);
  return new Set([w, s, s + 's', s + 'es']);
}

/**
 * Search the catalog.
 * @param {string} query free text, e.g. "delete workflow", "create pull request"
 * @param {number} limit max results
 * @returns {Array<{method,path,summary,score}>}
 */
export function searchEndpoints(query, limit = 12) {
  const cat = catalog();
  if (!cat.length) return [];
  const tokens = (String(query).toLowerCase().match(/[a-z0-9_]+/g) || []).filter(Boolean);
  if (!tokens.length) return [];

  // The leading verb (if any) decides the HTTP method we prefer.
  let wanted = null;
  const rest = [];
  for (const t of tokens) {
    if (!wanted && VERB_HINTS[t]) { wanted = t; continue; }
    rest.push(t);
  }
  const methods = wanted ? VERB_HINTS[wanted] : null;

  const scored = [];
  // Segment rarity: a path segment that appears in few endpoints is a stronger
  // signal than a common one ("pulls" in 40 endpoints, "gists" in 28, but
  // "discussions" in 6). Computed once over the whole catalog.
  if (!SEGMENT_FREQ) {
    SEGMENT_FREQ = new Map();
    for (const e of cat) {
      for (const sg of pathSegments(e.p)) SEGMENT_FREQ.set(sg, (SEGMENT_FREQ.get(sg) ?? 0) + 1);
    }
  }
  for (const e of cat) {
    const pathL = e.p.toLowerCase();
    const sumL = (e.s || '').toLowerCase();
    const tagL = (e.t || []).join(' ').toLowerCase();
    const segs = pathSegments(e.p);
    let score = 0;
    let hits = 0;          // how many of the query's content words matched
    let methodBonus = 0;

    if (methods) {
      if (methods.includes(e.m)) methodBonus = 14;
      else if (e.m === 'GET') methodBonus = -3;   // a write request rarely wants GET
    }
    for (const t of rest) {
      const fs2 = forms(t);
      let matched = false;
      for (const sg of segs) {
        if ([...fs2].some((f) => sg === f)) {
          // Rarer segments carry more signal.
          const freq = SEGMENT_FREQ.get(sg) ?? 1;
          score += 8 + Math.max(0, 4 - Math.log2(freq));
          hits++; matched = true; break;
        }
      }
      if (matched) continue;
      for (const sg of segs) {
        if (sg.length >= 3 && [...fs2].some((f) => f.length >= 3 && sg.includes(f))) { score += 5; hits++; matched = true; break; }
      }
      if (matched) continue;
      if ([...fs2].some((f) => f.length >= 3 && pathL.includes(f))) { score += 3; hits++; continue; }
      if ([...fs2].some((f) => f.length >= 3 && tagL.includes(f))) { score += 6; hits++; continue; }
      // The summary is GitHub's own endpoint description ("Create a pull
      // request"), so a whole-word hit there carries the same weight as a
      // path-segment hit.
      if ([...fs2].some((f) => f.length >= 3 && new RegExp(`\\b${f}\\b`).test(sumL))) { score += 7; hits++; continue; }
      if ([...fs2].some((f) => f.length >= 3 && sumL.includes(f))) { score += 2; hits++; }
    }
    // All content words must appear somewhere — otherwise the match is noise.
    if (rest.length > 0 && hits < rest.length) score = score * (hits / rest.length) * 0.5;
    else if (rest.length > 0) {
      // Complete match. Among complete matches prefer the SHORTEST path: a
      // request like "create pull request" should land on POST /repos/o/r/pulls
      // rather than on the longer .../pulls/{n}/requested_reviewers.
      score += 10 + Math.max(0, 8 - segs.length * 1.5);
    }
    score += methodBonus;
    if (score > 0) scored.push({ method: e.m, path: e.p, summary: e.s ?? '', tags: e.t ?? [], score, hits });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length);
  // Deduplicate by path (keep the best-scoring method per path).
  const seen = new Set();
  const out = [];
  for (const e of scored) {
    if (seen.has(e.p)) continue;
    seen.add(e.p);
    out.push(e);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Suggest endpoints similar to a path the caller got wrong.
 * @param {string} path the path that 404'd
 */
export function suggestEndpoints(path, limit = 5) {
  const cat = catalog();
  if (!cat.length || !path) return [];
  const clean = String(path).replace(/^https?:\/\/[^/]+/, '').split('?')[0].replace(/^\/+/, '');
  const target = pathSegments(clean);
  if (!target.length) return [];

  // Concrete (non-placeholder) segments of the target path.
  const targetWords = target.filter((t) => !t.startsWith('{') && t.length > 2);
  if (!targetWords.length) return [];

  const scored = [];
  for (const e of cat) {
    const segs = pathSegments(e.p);
    const eWords = segs.filter((t) => !t.startsWith('{') && t.length > 2);
    // Require a shared concrete word — a typo like "brnchs" must not produce
    // an unrelated suggestion, and a wholly wrong path should say nothing.
    let shared = 0, score = 0;
    for (const t of targetWords) {
      for (const sg of eWords) {
        if (sg === t) { shared++; score += 6; break; }
        if (sg.length >= 4 && t.length >= 4 && (sg.includes(t) || t.includes(sg))) { shared++; score += 3; break; }
      }
    }
    if (shared === 0) continue;
    score -= Math.abs(segs.length - target.length) * 0.5;
    scored.push({ method: e.m, path: e.p, summary: e.s ?? '', score });
  }
  scored.sort((a, b) => b.score - a.score);
  const seen = new Set();
  const out = [];
  for (const e of scored) {
    if (seen.has(e.path)) continue;
    seen.add(e.path);
    out.push(e);
    if (out.length >= limit) break;
  }
  return out;
}
/** Exposed for the tool's own op table. */
export function catalogSize() {
  return catalog().length;
}
