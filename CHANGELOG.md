# Changelog

All notable changes to `dsh-github-lite`.

## 2.1.0 — 2026-11-13

Reconciliation + fix release. The live `lib/index.js` had silently regressed to a
pre-fix lineage: a 2026-10-31 batch of fixes existed only in
`lib/index.js.bak2-20261031-160353` and had never been merged, while the
2026-11-09 DNS-diagnostic work existed only in the live file. This release
merges both lineages and fixes what neither had solved.

### Fixed — data loss / correctness

- **Six ops returned empty objects for every item (status 200, correct count).**
  `projectFields()` routed `count` to the per-item fields when the response was a
  bare array, so `fields: 'items,count'` projected every element down to `{}`
  before overwriting the whole-list passthrough. Affected `list_gists`,
  `list_notifications`, `list_deployments`, `list_repo_assignees`,
  `list_repo_milestones`, `list_repo_autolinks`. Envelope counters are now
  envelope-level on every list shape; a genuine per-item `count` is still
  reachable as `items.count`.
- **Projects v2 ops were stubs.** `list_projects`, `get_project`,
  `create_project`, `list_project_items`, `add_project_item` and
  `update_project_item_field` shared one body that ignored every required
  parameter and returned a generic board list — so `create_project` created
  nothing and `update_project_item_field` mutated nothing while reporting
  success. All six now run their own GraphQL operation, with owner
  (org/user/viewer) resolution, node-ID validation and per-field-type value
  coercion.
- **`delete_project_item` and `delete_discussion_comment` could never succeed.**
  Both forwarded `variables: a.variables` — a parameter neither declared — so the
  required IDs were never sent. Both now build their variables map; the unused
  `owner`/`repo`/`discussion_number` params were removed.
- **`set_issue_fields` reported success while writing nothing.** It sent an empty
  variables map to a GraphQL mutation needing three IDs and swallowed the error
  into a `status: 200` result. Rewritten against the documented REST endpoint
  (`PUT/POST …/issues/{n}/issue-field-values`): resolves field names to numeric
  ids, coerces/validates values per data type, and refuses partial garbage.
  `list_issue_fields` now uses the same REST source.
- **`rerun_workflow_run` sent no body at all.** `enable_debug_logging` and
  `failed_only` were declared and dropped; `failed_only` now uses the
  `rerun-failed-jobs` endpoint and the debug flag is sent in the body.
  `restart_dependencies` (not a GitHub Actions parameter) was removed.
- **Nine ops accepted pagination/filter parameters and ignored them**
  (`list_workflows`, `list_runners`, `list_deployments`, `list_environments`,
  `list_notifications`, `list_gists`, `list_repo_assignees`,
  `list_repo_milestones`, `list_repo_autolinks`). All wired up. `list_runners`
  gained real organization-level support; `list_notifications` honours
  `all`/`participating`/`since`/`before`; `list_repo_milestones` honours
  `state`/`sort`/`direction`; `list_gists` gained `login`/`since`.
- **`graphqlCall` discarded responses over 64KB.** It now spills the full body to
  `$DSH_HOME/storages/github-lite/` and returns `saved_to`, matching `rest()`.

### Fixed — restored from the 2026-10-31 batch

These existed only in the `.bak2` snapshot and are now merged into the mainline:

- single-file `fields` whitelist on `get_file_contents` (`applyFileFields`), with
  a loud error on an unknown name;
- lean single-file envelope (no more three URL templates per file);
- `get_file_contents` `lines` line-range mode, with byte-window fallback;
- `list_releases` `assets: "summary"` default (34KB → 2.5KB) and `per_page` 5;
- `get_tree` `blobs_only` and `sha`-free default columns;
- `FIELDS_AWARE_OPS` comment-stripping before its source scan.

### Added

- **Schema:** `op` is declared in `parameters.required` so the host rejects a
  call without it.
- `npm test` — offline regression suite (`test/run.mjs`), including a static
  audit that fails when an op declares a parameter its `run` never reads.
- `README.md`, `CHANGELOG.md`, `LICENSE`, `.gitignore`.

### Removed

- `lib/index.js.bak-*` and `lib/index.js.bak2-*` — they were shipping in the npm
  package (584KB of the 1.0MB unpacked size) and caused the regression above.
  Backups live outside the package.
- Four stale op-name references in descriptions (`github_push_files`,
  `github_list_issue_fields`, `github_search_pull_requests`, `github_api`).

## 2.3.7 — 2026-12-10

"push_files always fails on multi-file pushes" — root-caused to the SERIAL blob
loop, not the API: N files = N sequential round trips, and at this machine's
measured 12-15% connection-reset rate to api.github.com a 30-file push died with
probability 1-(1-p)^30 ≈ 99%. git push wins because it ships the whole changeset
over ONE connection.

### Changed — blob upload is now parallel and retry-aware

- Worker pool, default 6 concurrent uploads (`parallel` param, 1-12). Blobs are
  content-addressed, so parallel POSTs are exactly as safe as serial ones.
- Per-file retry with backoff on transient errors (reset/timeout/network); a
  permanent failure names the exact key (`files["…"]: …`) instead of a bare
  EISDIR-style socket error.
- A partial failure commits NOTHING and reports `PARTIAL UPLOAD: k of n failed`
  with the failed keys — and since the succeeded blobs already exist server-side
  under the same SHAs, simply re-running the op skips their work for free.

### Measured

24-file directory push, three consecutive runs on the lossy link:
6.6s / 6.2s / 6.1s (~255ms/file), 0 failures, all paths under the
`batch-probe/` prefix, cleaned up afterwards. Serial would be ~25s of exposed
round trips at ~99% batch-failure odds.

### Skill

The "git push always fails" claim was re-tested and RETRACTED: the Windows
credential manager holds working GitHub credentials, so a non-interactive push
succeeds. The skill now routes by scenario (git working tree → git push first;
scattered files / no clone → push_files) instead of banning one channel.

### Tests

98 offline checks unchanged + new live probes for the parallel path.

## 2.3.6 — 2026-12-09

From a second field report (ai-security-platform push). **Before changing any
code, all three claimed defects were re-tested against this version on a
throwaway branch** — none reproduced: multi-level keys (`.github/workflows/ci.yml`)
and leading dots land verbatim, `content_map` multi-level keys carry their
content, and GitHub itself refuses to delete a directory path. The report's
symptoms match the pre-2.3.5 bugs (the reporter's host was still running the old
module) plus two operator-side misreads. What the report DID expose, and what was
fixed:

### Fixed — `delete_file` guards (defense in depth)

- **A directory path is refused BEFORE the DELETE**, listing the entries and
  stating "nothing was deleted" — with the escape hatch (per-file deletes, or an
  `op=raw` base_tree with `{path, sha: null}` entries). GitHub's own 422 "is not
  a file" is what an agent previously misread as "delete everything under it",
  cascading 60+ real files away.
- **A stale sha is refused with the CURRENT sha** and a re-read hint, instead of
  GitHub's bare 409.
- Subtlety worth recording: the type probe originally requested a `fields`
  projection — but `rest()` normalizes a bare array (the DIRECTORY shape) into
  `{items,count}` before the check sees it, so the directory branch never fired
  and the probe added nothing. The probe now runs `detail: true`.

### Verified-not-broken (documented so nobody re-reports them)

`push_files` path handling: `.github/workflows/ci.yml`, `.gitignore-probe`,
`docs-probe/INDEX.md`, and content_map multi-level/dot keys all land verbatim
with correct content (throwaway-branch experiment, read back byte-exact).

### Skill rewritten where it lagged the code

- `push_files` / `content_map` type table (the two past incidents), directory
  expansion, `expected_head` concurrency guard;
- `delete_file` = ONE file, directory refusal, sha as optimistic lock, plus an
  incident note in the delete-behaviour section;
- the schema-cost claim (2.5K → the real 6.0K with its enforced budget);
- RATE LIMIT now documented as quota-based (not message-based), and the
  PERMISSION row no longer contradicts it;
- op=raw 404 suggestions: same-endpoint echo removed + the run-logs hint.

### Tests

98 offline + 7 live (was 95+6): the three delete_file guards and their
no-deletion guarantee.

## 2.3.5 — 2026-12-09

From a field report: `push_files` with `files: { "services": "" }` failed as
`EISDIR: illegal operation on a directory, read` — the empty string resolved to
the CWD, `existsSync` passed (directories exist), and `readFileSync` exploded
with no key name and no hint.

### Fixed

- **An empty `files` value is now a named-key `BAD ARGUMENTS`** raised BEFORE any
  network call, explaining the `files` (repo-path → local path) vs `content_map`
  (repo-path → inline text) split and offering the exact corrected call.
- **A nonexistent local path names the key too** ("files[\"src/x.js\"] → … does not
  exist"), not a bare ENOENT from the middle of a push.
- **A DIRECTORY value now expands.** `files: { "services": "D:/proj/services" }`
  uploads every file under it (recursive, `.git`/`node_modules` skipped) at
  `services/<relative path>` — the reported caller's actual intent. The result
  receipt includes `expanded_directories` with per-directory counts.
- **And the first expansion implementation had its own bug, caught by the live
  probe before it shipped clean:** the walk started at `""`, so
  `files: { "services": dir }` landed `README.md` at the repo ROOT and overwrote
  it. The walk now starts from the repo-path prefix; verified end-to-end on a
  throwaway branch (files at `services/README.md`, `services/app.py`,
  `services/sub/util.py`), then the probe's stray files were removed from `main`
  and the clobbered README restored.

### Tests

95 offline checks (was 93), including guards for the empty-value error, the
prefixed walk, and the receipt field.

## 2.3.4 — 2026-11-22

### Fixed — `get_tree` reported the COMMIT sha as `tree_sha`

`git/trees/{branch}` answers with the **commit** sha in its `sha` field (verified:
`git/trees/main` → `"sha":"2b176b7…"`, while the commit's tree is `8182291…`), and
`get_tree` echoed that as `tree_sha` — so the field disagreed with
`git rev-parse HEAD^{tree}` whenever the caller named a branch. Found while pushing
this repo to GitHub and comparing tree hashes.

Now the ref is resolved to its commit's tree first (`commits/{ref}`, which accepts a
branch name, tag or SHA — `git/commits/{sha}` does not accept branch names, and
`git/trees/{branch}` is the endpoint that lies). A `path`-scoped query still reports
the SUBTREE's own sha, and if `ref` is already a tree sha the commit lookup 404s and
GitHub's answer is kept.

### Tests

100 checks (94 offline + 6 live). The live tree_sha check compares `get_tree`'s
`tree_sha` against `get_commit`'s `commit.tree.sha` for the same ref.

## 2.3.3 — 2026-11-22

Seven issues from the field report `D:\AI逆向平台\github_op-问题报告-20261122.md`, each verified
against this version before fixing. The report's network observation (ECONNRESET on large
pushes) was investigated separately and is **not** a plugin defect — see
`D:\AI逆向平台\网络问题报告-20261122-api-github连接重置.md`.

### P1 — data integrity

- **`push_files` `content_map` silently accepted a LOCAL PATH as file content.** Passing the
  `files` shape by mistake wrote the path *string itself* as the file content and reported
  success: 55 of 58 remote files became 51-byte text. `content_map` values that look like a
  local path (Windows drive, UNC, `~`, or an existing absolute POSIX path) are now a
  `BAD ARGUMENTS` **before any blob is written**, with the error explaining the
  `files` / `content_map` split.

### P2 — misleading errors

- **A 403 business rejection was misclassified as RATE LIMIT.** `rateLimitSuffix()` appended
  "[rate limit: …]" to *every* 403/429 (the reporter's had 4943/5000 left), and the classifier
  matched its own suffix — producing "Wait 2483s and retry the SAME call" for a retry that can
  never succeed. The suffix now says "rate limit" only when the quota is actually exhausted or
  GitHub set `retry-after` (otherwise "response headers"), the classifier requires real
  exhaustion phrasing, and a 403 with a body message plus healthy quota is classified
  **REJECTED BY GITHUB**.
- **`alternativesFor()` offered only read ops for a failed write.** The file family is now
  write-aware: `create_or_update_file` / `commit_file` failures lead with `commit_file` /
  `push_files`, then the readers.
- **NETWORK advice asserted "the connection is genuinely failing"** while small requests were
  succeeding in the same minute. Reworded: intermittent resets, retrying is safe, and a
  multi-file push that keeps failing should be split into smaller batches.
- **`get_workflow_failure` told a TERMINAL 0-job run to `wait_workflow_run`** — a wait that
  cannot change anything. Terminal runs now get the real causes (startup_failure = the workflow
  FILE failed to load; Actions disabled for repo/actor → `actions/permissions`; private-repo
  minutes exhausted is account level), and only non-terminal runs are told to wait.
- **Git Data API POSTs are now retried.** `git/blobs` / `git/trees` / `git/commits` are
  content-addressed — replaying yields the same SHA — so they are whitelisted from the
  "POSTs are not retried" rule. That blanket rule is what turned one flaky connection into a
  guaranteed dead push.

### P3 — docs vs behaviour

- **`get_tree` `summary:true` was documented in the skill (with measured numbers) but never
  implemented** — the parameter did not exist in any version. It is now real: no rows, just
  `files` / `directories` / `total_bytes` / `by_extension` / `by_top_level`.
- **`op=raw` 404 suggested the endpoint just used.** Candidates are now compared segment by
  segment against the request (catalog placeholders match anything) and the identity match is
  dropped. A run-logs 404 also explains itself: a 0-job / startup_failure run has no logs;
  `get_workflow_failure` diagnoses which.

### Tests

93 offline + 6 live (was 89+5), including a regression section keyed to the field report and a
negative check that the network-investigation artefacts stay reproducible.

## 2.3.2 — 2026-11-14

### Fixed — the plugin could not register at all (session startup failure)

`2.3.0` added `required: true` to the `op` property of the tool schema, copying the
form used by another installed plugin. That form belongs to the SDK's
`defineTool()` DSL, which compiles it into JSON Schema **before** the host sees
it. This plugin cannot import the SDK (a `.dsh/plugins` directory gets no peer
resolution), so its hand-built object reaches the host as raw JSON Schema — where
a property's `required` must be an ARRAY of names. The host's metaschema rejected
it and every run died at startup:

```
Tool 7 function has invalid 'parameters' schema: True is not of type 'array'
... On schema['properties']['op']['required']: True
```

Removed the property-level flag; `parameters.required = ['op']` (the JSON Schema
form) still makes an op-less call invalid.

### Added — a guard for the whole schema, not one spot

The old test asserted `properties.op.required === true`, i.e. it enshrined the
mistaken assumption and passed while the plugin was unloadable. It is replaced by
a keyword-shape validator that walks `parameters` and `output.schema` and checks
`required` / `type` / `enum` / `properties` / `items` / `additionalProperties` /
the `min*/max*` pairs against JSON Schema rules. Re-introducing the exact bug now
fails the suite with `parameters.properties.op.required = true` (verified).

## 2.3.1 — 2026-11-13

### Fixed — the schema had drifted 2.7x off its own founding budget, and lied

The one-tool design existed to keep a *small* static schema in front of every
request (60+ tools ≈ 10K tokens, one tool ≈ "2.5K"). It had reached **6,856
tokens** while the comment still claimed 5.6K and the original design claimed
2.5K. Two causes:

- **`"(op: …)"` suffixes**: 157 of them, ~966 tokens. They named the op that
  happened to declare a shared parameter FIRST, which is the wrong op for
  everybody else — `owner` carries 133 ops, `repo` 130. Removed.
- **Descriptions written for one op, shown to all of them**: the schema is a flat
  union, so `name` read "Repository name." for `upload_release_asset` (asset
  filename), `branch` read "Branch to commit to." for `create_branch` (the NEW
  branch) and `delete_branch` (the one being deleted), `sha` read "Blob SHA of the
  file being replaced" for `create_tag` (tag target), `first` read "How many
  boards" for `list_user_issues`, `thread_id` read "Review thread ID" for
  notification threads. 18 shared parameters now have one accurate, op-neutral
  description (`PARAM_DESCRIPTIONS`), and per-op detail stays in the skill.
- **Generic assignments clobbered op-declared parameters**: `query` advertised
  itself as the GraphQL document even on `search_*`, and `saveTo` claimed
  "op=raw only" although four download ops use it. Both now describe every role,
  from a single source of truth.

Measured: tool definition **27,425B → 24,056B (6,856 → 6,014 tokens, −12%)**,
parameter prose **13,283B → 9,914B (−25%)**.

### Added — enforcement

`test/run.mjs` now fails when the serialized tool definition exceeds **25,600
bytes (~6.4K tokens)**, when any description carries an `"(op: …)"` style
routing suffix, when a shared-parameter override is not the description actually
in the schema (the `query`/`saveTo` drift above), or when a non-raw-only
parameter claims to be raw-only.

## 2.3.0 — 2026-11-13

Driven by a real CI run (a 52,866,438-byte artifact, 7 failed downloads, a HEAD
that returned a TOOL BUG). Every item below reproduces something that actually
happened.

### Fixed — downloads

- **`op=raw` + `method:"HEAD"` crashed** with `Cannot read properties of null
  (reading 'Symbol(Symbol.asyncIterator)')`: HEAD/204/304 carry no body but were
  still routed into the streaming path. A bodyless response now returns
  metadata instead of being iterated.
- **Timed-out calls reported `OP FAILED`.** An abort before the response arrived
  now says `CALL TIMED OUT`, states that nothing was partially written, and
  points at the `.part` resume path; `classifyOpError` gained a `TIMEOUT` kind
  whose advice is "retry — each call adds progress", not "the channel is fine".
- **Downloads now return `sha256` and `bytes_expected`.** "The file exists" was
  the only signal before, which a truncated download satisfies just as well. The
  checksum is computed over exactly the bytes being renamed into place.

### Added — `op=raw` response metadata

`op=raw` now returns `headers` (location, content-length, content-type, etag,
accept-ranges, rate limits) and `url` (the final URL after redirects). For
`actions/artifacts/{id}/zip` that URL is the signed CDN link — verified live
against the reported artifact: `content-length: 52866438`, `accept-ranges: bytes`.
This is the documented escape hatch for handing a large binary to a resumable
external downloader.

### Changed — scope parameters are a HARD ERROR, not a note

A parameter that changes what you asked for can no longer be silently dropped:
`branch`/`ref`/`sha`/`run_id`/`workflow_id`/`path`/… sent to an op that does not
implement them now raises `BAD ARGUMENTS` **before any request**, naming the
parameter that WOULD work (`list_commits({branch})` → "use sha") and which ops do
take it. Previously `list_commits({branch})` returned the default branch with a
note at the tail of `data` — a status-200 answer to a different question.

- Ignored NON-scope parameters still degrade to a warning, but warnings moved to
  the **top level** (`warnings: [...]`) instead of `data.notes`, where an agent
  that reads `data.items` never saw them.
- The check lives in `runOp`, so `batch` items are covered too.

### Added — CI and release surface

- `list_workflow_artifacts` **takes `run_id`** and queries
  `/actions/runs/{id}/artifacts`. The repo-wide list interleaves every workflow,
  so "newest row" could silently be a different build's file.
- `list_workflow_runs` gained **`head_sha`** — "the run for this commit" instead
  of "whatever last ran on this branch".
- `push_files` gained **`expected_head`**: a push whose base no longer matches is
  refused *before* any blob/tree/commit is written (it was silent
  last-writer-wins). It now also echoes `base_sha` / `base_tree_sha`.
- `dispatch_workflow` looks up the run it just started and returns `run_id` when
  unambiguous, or `run_candidates` + a hint when several appeared at once
  (dispatch answers 204 with no body, so this used to be a guess).
- **New write ops:** `create_release`, `create_tag` (annotated or lightweight),
  `upload_release_asset` (local file → uploads host, binary-safe). The release
  surface previously had read/delete only, so "publish the build" had to be
  hand-written in `op=raw`.

### Fixed — `wait_workflow_run` advertised an unreachable timeout

The schema said "capped 600000" while the transport cuts every call at 180s, so
asking for 600s produced a bare "tool call timed out" that looked like a crash.
The in-tool cap is now 150s (`TOOL_TIMEOUT_MS - 30s`, derived from one constant),
the documented cap matches it, and the deadline returns the structured
`timed_out: true` result that can simply be called again.

### Fixed — `fields` error advice

`fields:"items.id"` on a single-object response suggested `try "actor.id"` — a
fuzzy leaf match pointing at an unrelated field. A list prefix on a non-list
payload now says "this response is a single OBJECT, not a list: drop the
`items.` prefix". The `fields` description also no longer reads as if it were
`op=raw`-only.

### Tests

**79 offline checks + 5 live** (was 75). New coverage: scope-parameter hard
errors, top-level warnings, `headers`/`url` passthrough, `expected_head`
declaration, `run_id`/`head_sha` wiring, the wait-cap invariant, the release
write surface, and the download checksum. The harness now *rejects* an async
`check()` callback — it would otherwise pass immediately and reject later as an
unhandled rejection (one existing check had been silently green because of it).

## 2.2.0 — 2026-11-13

### Added — resumable downloads

Binary downloads no longer restart from zero after an interruption, and no longer
leave a truncated file **at the final path** (which previously looked exactly like
a successful download). Bytes stream to `<destination>.part`; the real file
appears only via an atomic rename after the size is verified.

- `Range`/`Content-Range` resume, both within one call (retry after a mid-stream
  reset) and ACROSS calls: re-running the same op continues from the `.part`
  fragment and reports `resumed_from`.
- Safe by construction: a sidecar records URL + ETag + total; the fragment is
  reused only for the same URL, and the ETag/total are re-checked client-side
  because GitHub's asset CDN ignores a non-matching `If-Range` and answers `206`
  anyway. `200` on a Range request → restart, never append; `416` → the fragment
  is already complete → publish it.
- Archive endpoints (`codeload`) ignore `Range` and fall back to a full restart
  automatically.
- Exceeding `DSH_GITHUB_MAX_FILE_BYTES` now keeps the fragment and returns
  `partial_path`, so raising the limit resumes instead of discarding the bytes.

### Tests

`npm test` is now **75 checks** (70 offline + 5 live). The offline suite drives a
real local HTTP server to cover: clean download, genuine resume, a server that
ignores `Range`, a changed ETag on a `206`, a fragment from another URL, a
mid-stream disconnect that must resume on retry, a complete `.part` published via
`416`, and the size-limit path.

## 2.0.0 — prior

Single-tool `github_op` architecture: 166 named ops + `raw` / `graphql` /
`discover`, static schema for a byte-stable prompt-cache prefix, response wash +
field projection + output-contract gate, `batch` for read-only fan-out.
