# dsh-github-lite

The whole GitHub API surface behind **one** DSH tool: `github_op`. The `op`
argument picks the operation; everything else is that op's parameters.

```
github_op({ op: "get_repo", owner: "microsoft", repo: "vscode" })
github_op({ op: "commit_file", owner, repo, path, message, files: {"a.js": "local/a.js"} })
github_op({ op: "discover", query: "delete workflow" })
```

## Why one tool instead of 60+

Every registered tool contributes its schema to the model-facing tools array,
which sits at the **front** of the prompt-cache key. Registering 60+ tools means
~10K tokens of schema in every session, and any change to the tool set
invalidates the cache for every live session. One tool with a **static** schema
(173 params, ~24KB, ≈6.0K tokens) keeps that prefix byte-stable.

That number is a **budget, not a description**: `test/run.mjs` fails if the
serialized tool definition exceeds 25,600 bytes. It had silently drifted to
6.9K tokens (2.7× the original ~2.5K target) before the budget existed — every
op added its parameters, and every parameter added prose. If you need room for a
new parameter, trim a description first.

The operation catalogue — each op's parameters, examples and pitfalls — lives in
the separate `github-ops` **skill**, which loads on demand instead of sitting in
every prompt.

## Install

Add the package to a DSH profile and list it in `dsh.profile.bundles`; the
bundle patch in `cordis.patch.yml` registers the tool.

Provide a token either way:

- `GITHUB_TOKEN` in the environment, or
- `GITHUB_TOKEN=ghp_…` in `$DSH_HOME/.env` (read at call time, so editing `.env`
  does not require restarting for the token itself).

Operations that write to disk (release assets, archives, large bodies) land in
`$DSH_HOME/storages/github-lite/` unless `saveTo` / `saveDir` says otherwise.

## What it covers

| Family | Examples |
|---|---|
| Repos & files | `get_repo`, `get_file_contents` (byte window or `lines`), `get_tree`, `commit_file`, `push_files`, `download_file`, `download_repo_archive` |
| Issues & PRs | `list_issues`, `issue_read`, `list_pull_requests`, `pull_request_read`, review comments, reviews, `merge_pull_request` |
| Actions | workflows, runs, jobs, artifacts, runners, `rerun_workflow_run`, `get_workflow_failure` |
| Projects v2 | `list_projects`, `get_project`, `create_project`, `list_project_items`, `add_project_item`, `update_project_item_field` (GraphQL only — Projects v2 has no REST surface) |
| Issue fields | `list_issue_fields`, `set_issue_fields` (org-level custom fields) |
| Search | `search_code`, `search_issues`, `search_repositories`, `search_commits`, `search_users`, `find_duplicate` |
| Releases | `create_release`, `create_tag`, `upload_release_asset` (local file, binary-safe), list/get/delete, `download_release_asset` |
| Account & repo ops | notifications, gists, stars, deploy keys, environments, secrets/variables, repo settings, 30 deletions |
| Escape hatches | `op=raw` (any REST endpoint), `op=graphql`, `op=discover` (1242-endpoint catalog) |
| Batching | `batch` runs up to 12 **read-only** ops in one round trip |

Cross-cutting parameters, honoured by every op where meaningful: `fields`
(whitelist projection), `detail` (verbatim body, no wash), `drop` / `keep`
(final-shape filtering), `max_bytes`, `saveTo`.

## Resumable downloads

Binary downloads (`download_release_asset`, `download_repo_archive`,
`download_artifact`, `download_file` and any `op=raw` body that lands on disk)
stream to `<destination>.part` and are renamed into place only after the size is
verified. If the transfer dies at 180 of 200MB, **re-running the same call
continues from byte 180MB** instead of restarting; the result reports
`resumed_from`.

How it stays safe:

- a sidecar `<destination>.part.meta.json` records the URL, ETag and total size;
  a fragment is only reused when the URL matches;
- the client compares the ETag and total itself on resume — GitHub's asset CDN
  ignores a non-matching `If-Range` and answers `206` anyway, so relying on the
  server would corrupt the file when the object changed;
- `200` in reply to a `Range` request means "no resume here" → restart, never
  append; `416` means the fragment is already complete → publish it;
- the final name appears only on success, so a killed download can no longer
  leave a truncated file at the real path.

A completed download reports `bytes`, `bytes_expected` and `sha256` — verify the
checksum instead of trusting "the file exists", which a truncated download also
satisfies.

GitHub's archive endpoints (`codeload`) build the tarball on the fly and ignore
`Range`; those fall back to a full restart automatically. Delete the `.part` file
to force a clean start.

If you would rather drive the transfer yourself, `op=raw` with `method: "HEAD"`
returns the real response `headers` and the final `url` after redirects. For
`actions/artifacts/{id}/zip` that URL is a signed CDN link advertising
`accept-ranges: bytes`, so any resumable downloader works.

## Design invariants

These are load-bearing; tests enforce them.

1. **One tool, one static schema.** Built once at module load.
2. **Every list is `data.items` + `data.count`.** Endpoint-specific array keys
   are renamed into `items`.
3. **Never destroy a payload to fit a budget.** Oversized responses are trimmed
   to a prefix, or spilled to disk with a `saved_to` pointer — never silently
   dropped. Both `rest()` and `graphqlCall()` follow this.
7. **A partial download is never published.** Binary bodies stream to
   `<file>.part` and are atomically renamed only after the byte count and SHA-256
   check out, so an interrupted transfer can neither masquerade as a finished
   file nor lose what it already transferred (see *Resumable downloads*).
9. **The schema has a byte budget.** See *Why one tool instead of 60+*: a test
   fails when the tool definition outgrows it.
8. **A scope parameter is never silently ignored.** `branch`, `ref`, `sha`,
   `run_id`, `workflow_id`, `path` and friends change *what you asked for*; if
   the op does not implement one, the call fails with `BAD ARGUMENTS` naming the
   parameter that would work — before any request is made. Ignored non-scope
   parameters degrade to a top-level `warnings` array, never to a note buried in
   `data`.
4. **A declared parameter must be read by its op.** A parameter that is accepted
   and then ignored is worse than one that is rejected (see `test/run.mjs`).
5. **A write must either write or fail.** No write op may report success having
   mutated nothing.
6. **Errors distinguish channel from operation.** A bad op call must never make
   the caller abandon the tool.

## Tests

```bash
npm test          # node test/run.mjs
```

The suite is offline by default (no token, no network): it loads the module with
a mock `ctx`, then asserts projection semantics, output-contract compliance,
schema invariants, destructive-op guards, and the declared-parameter audit
described above. Set `DSH_GITHUB_LIVE=1` to additionally exercise a few
read-only calls against the real API.

## Layout

```
lib/index.js              the tool definition, op tables, transport, output pipeline
lib/catalog.js            op=discover: catalog search + "did you mean"
lib/endpoint-catalog.json 1242 REST endpoints (never inlined into context)
test/run.mjs              offline regression suite
cordis.patch.yml          bundle patch that registers the tool
```

## Maintenance notes

`lib/index.js` is a single file on purpose (`.dsh/plugins` gets no peer
resolution, so it must have zero bare imports), but that means **two people
editing it cannot merge by hand**. Keep it in git, and never leave a
"fixed version" as a sibling file such as `index.js.bak2-…`: a 2026-10-31 batch
of fixes lived only in a `.bak` and silently never reached the live file, so
`get_file_contents(fields:…)` was broken again for nine days. If you must park a
version, park it **outside** `lib/` (anything in `lib/` ships in the npm
package).

## License

MIT — see [LICENSE](LICENSE).
