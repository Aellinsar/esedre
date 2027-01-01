---
name: esedre_mcp_development
description: Architectural specifications and developer guide for the Esedre Model Context Protocol (MCP) server.
---

# Esedre MCP Server Architecture & Development

This skill details how the Esedre Model Context Protocol (MCP) server is structured, how agents connect over JSON-RPC 2.0 stdio, and how to add or test MCP tools and resources.

## 1. Protocol Architecture & Transports

- **Transport**: Standard I/O (`stdio`).
  - Input: Agents send newline-delimited JSON-RPC 2.0 messages via `stdin`.
  - Output: The server responds with newline-delimited JSON-RPC 2.0 messages via `stdout`.
  - **Diagnostic Invariant**: All server logs, heartbeat diagnostics, and stack traces MUST strictly be written to `stderr` (`process.stderr.write`). Writing non-JSON text to `stdout` corrupts the stdio JSON-RPC stream.
- **Specification Version**: Compatible with the MCP protocol specification (`2024-11-05`).
- **Workspace & Global Antigravity Discovery**: `setupMcpConfig` writes `.agents/mcp.json`, `.agents/mcp_config.json`, registers `esedre` in the user's global `~/.gemini/config/mcp_config.json` (used by Antigravity 2.x standalone `language_server.exe` hub daemon), and installs the `PreToolUse` isolation hook (`~/.gemini/config/hooks.json` -> `~/.esedre/agy-pre-tool-hook.mjs`) which enforces per-session `workspace_roots` authorization and writes `~/.esedre/mcp-active-context.json` so global MCP daemons dynamically scope `SecurityFilter`, `projectCode`, and the underlying storage adapter (`HttpStorageAdapter` vs `FilesystemStorageAdapter` cached per workspace/dataDir with background `prewarmCache()` on startup) on every tool request.
- **Host Path Redaction Invariant**: Agent-facing MCP tool responses (`esedre_get_ticket`, `esedre_claim_ticket`, `esedre_renew_lease`, `esedre_release_ticket`, `esedre_list_leases`, and `-32001` conflict errors) and `stderr` snapshot logs MUST strip host filesystem paths (`lease.worktree` and local repository paths) so agents cannot discover external directories on disk.

## 2. Standard Tools Specification

The server registers the following tools in `tools/list`:

1. `esedre_list_tickets`:
   - Parameters: `{ project?: string, status?: string, type?: string, priority?: string, milestone?: string, release?: string, featureFlag?: string, isBlocked?: boolean, leased?: boolean, leasedBy?: string, linkedTo?: string, search?: string, includePlan?: boolean, compact?: boolean, includeCompleted?: boolean }`
   - Returns a structured list of roadmap tickets matching filters (`project: "all"` expands across all authorized `allowedProjects`; `status` supports `'Planned'`, `'In Development'`, `'Completed'`, `'Rejected'`, `'active'`/`'open'`, and `'closed'`). Active tickets include `summary` and hydrated `links` by default unless `compact: true` is passed (which omits `summary` and hydrated `links`, emitting scalar `linkCount` and `leasedBy` when present); terminal `Completed`/`Rejected` tickets are projected as compact index entries unless explicitly queried via `status` (or omitted entirely when `includeCompleted: false`). Supports optional `planMarkdown` hydration when `includePlan: true`.
2. `esedre_get_ticket`:
   - Parameters: `{ ticketId: number | string, id?: number | string, project?: string, includePlan?: boolean, includeRaw?: boolean }`
   - Returns full metadata (with `meta.links` and `meta.lease` deduplicated in favor of top-level enriched `links` and `lease`, and UI `projectDescriptor.colors` omitted), `hasPlan: boolean`, summary, feature/task/fix breakdown (preserving secondary `Overview`/`Background` and custom `##`/`###` sections), technical details, comments, links, lease state, blocker status, and SHA-1 hash. Defaults `includePlan` to `false` (omitting `planMarkdown` unless `includePlan: true` is passed; use `esedre_get_plan` when inspecting plans directly) and defaults `includeRaw` to `false` (omitting `detail.raw` unless `includeRaw: true` is passed, setting `detail.hasUnparsedMarkdown: true` whenever fenced code blocks or Markdown tables were omitted from structured arrays).
3. `esedre_get_plan`:
   - Parameters: `{ ticketId: number | string, project?: string }`
   - Returns implementation plan markdown.
4. `esedre_save_plan`:
   - Parameters: `{ ticketId: number | string, planMarkdown?: string, plan?: string, content?: string, text?: string, lastHash?: string }`
   - Persists updated plan markdown with optimistic concurrency control. Accepts `planMarkdown`, `plan`, `content`, or `text` as symmetric aliases with validated required parameter presence.
5. `esedre_create_ticket`:
   - Parameters: `{ title?: string, tickets?: Array<CreateTicketArgs>, type?: string, priority?: string, status?: string, inDevelopment?: boolean, milestone?: string, release?: string, featureFlag?: string, project?: string, complexity?: string, effort?: string, summary?: string, detail?: string, plan?: string, planMarkdown?: string, comment?: string, notes?: string, branch?: string, commit?: string | object, commits?: Array<string | object>, pr?: number | string | object, prs?: Array<number | string | object>, links?: Array<{ relation: string, targetTicketId: number | string }>, author?: string, includeDetails?: boolean, includePlan?: boolean, includeContent?: boolean, includeRaw?: boolean }`
   - Creates one or more tickets with optional initial status (e.g. `'Completed'` stamping `completedAt` at `revision: 1`), initial `comment`/`notes`, priority, milestone, release, specification markdown, implementation plan, and Git provenance (`branch`, `commits`, `prs`) in a single atomic call. Passing `tickets[]` validates all items upfront, allocates deterministic sequential IDs in input array order under one lock, inherits top-level defaults, refreshes `.esedre/snapshot.json` once per affected project, and returns `{ count, tickets, snapshotRefreshed, refreshedProjects }`. Returns compact confirmations by default (omitting `detail`, `comments`, and `planMarkdown` unless `includeDetails`, `includePlan`, `includeContent`, or `includeRaw` is `true`, while always returning `hasPlan: boolean` and `commentsCount` when comments exist).
6. `esedre_update_ticket`:
   - Parameters: `{ ticketId: number | string, status?: string, type?: string, priority?: string | null, milestone?: string, title?: string, summary?: string, detail?: string, detailMarkdown?: string, plan?: string, planMarkdown?: string, branch?: string | null, commit?: string | object, commits?: Array<string | object> | null, unlinkCommit?: string | string[], pr?: number | string | object, pullRequest?: number | string | object, prs?: Array<number | string | object> | null, unlinkPr?: number | string | Array<number | string>, comment?: string, notes?: string, links?: Array<{ relation: string, targetTicketId: number | string }>, complexity?: string, effort?: string, inDevelopment?: boolean, featureFlag?: string, lastHash?: string, includePlan?: boolean, includeDetails?: boolean, includeContent?: boolean, includeRaw?: boolean }`
   - Modifies ticket attributes, specification detail (accepting full `detail.raw` or headless sections with idempotent leading `# Ticket` metadata header reconciliation), implementation plan, and Git provenance (`branch`, `commits`, `prs`, with `"HEAD"` and SHA branch auto-resolution from local Git rather than falling back to older `meta.branch`, plus forge URL construction via `project.repoUrl` or local `remote.origin.url`) with optimistic concurrency control and automatic `detail.md` header reconciliation. Returns `hasPlan: boolean` and updated `meta` (`sha1`, `revision`, `status`, `updatedAt`, `completedAt`, `branch`, `commits`, `prs`, `links`), omitting `planMarkdown` by default (unless `includePlan` or `includeContent` is `true`) and omitting unchanged `detail` and `comments` when `summary` / `detail` / `detailMarkdown` were not modified in the call (unless `includeDetails` / `includeContent` / `includeRaw` is `true`).
7. `esedre_claim_ticket`:
   - Parameters: `{ ticketId?: number | string, id?: number | string, ticketIds?: Array<number | string>, ids?: Array<number | string>, holder?: string, workerId?: string, agentType?: string, system?: string, sessionId?: string, branch?: string, worktree?: string, workspace?: string, ttlMinutes?: number, force?: boolean, project?: string }`
   - Acquires a TTL-backed lease on one or more tickets (`In Development`, default 60m TTL) and prevents concurrent edits by other agents (`-32001`). Passing `ticketIds[]` / `ids[]` validates conflicts upfront across all tickets before writing, refreshes `.esedre/snapshot.json` once per affected project, and returns `{ success: true, count, claimed, affectedProjects, snapshotRefreshed, refreshedProjects }`. Automatically transitions `Planned` tickets to `In Development`, returns top-level `sha1` and `revision` (alongside `ticket.sha1` and `ticket.revision`), and records `preClaimSha1` on the lease so an immediate subsequent `esedre_update_ticket` or `esedre_save_plan` succeeds whether passed the pre-claim `sha1` or the new `sha1`. Defaults `lease.worktree` to the resolved project repository root whenever `process.cwd()` is outside the project tree, and automatically detects `branch` from the effective worktree if `branch` is omitted.
8. `esedre_renew_lease`:
   - Parameters: `{ ticketId?: number | string, id?: number | string, ticketIds?: Array<number | string>, ids?: Array<number | string>, holder?: string, workerId?: string, sessionId?: string, system?: string, ttlMinutes?: number, force?: boolean, project?: string }`
   - Extends the expiration timestamp (`expiresAt`) for one or more active ticket leases. Passing `ticketIds[]` / `ids[]` validates active lease existence and ownership upfront before writing, refreshes `.esedre/snapshot.json` once per affected project, and returns `{ success: true, count, leases, affectedProjects, snapshotRefreshed, refreshedProjects }`.
9. `esedre_release_ticket`:
   - Parameters: `{ ticketId?: number | string, id?: number | string, ticketIds?: Array<number | string>, ids?: Array<number | string>, holder?: string, workerId?: string, sessionId?: string, system?: string, status?: string, finalStatus?: string, release?: string | null, branch?: string | null, commit?: string | object, commits?: Array<string | object>, pr?: number | string | object, prs?: Array<number | string | object>, notes?: string, force?: boolean, project?: string }`
   - Releases active leases on one or more tickets, optionally transitions ticket status (automatically clearing `isActivePlanning: false` when `finalStatus` is `Completed` or `Rejected` and retaining `previousLease.branch` onto durable `meta.branch` when `Completed`), and optionally records release tags, commits, pull requests, and completion notes. Passing `ticketIds[]` / `ids[]` validates lease ownership upfront, batches status/provenance updates, refreshes `.esedre/snapshot.json` once per affected project, and returns `{ success: true, count, released, affectedProjects, snapshotRefreshed, refreshedProjects }`.
10. `esedre_list_leases`:
    - Parameters: `{ project?: string }`
    - Lists all active unexpired ticket leases across authorized projects.
11. `esedre_link_ticket`:
    - Parameters: `{ sourceTicketId: number | string, relation: string, targetTicketId?: number | string, targetTicketIds?: Array<number | string>, author?: string, project?: string }` (also accepts aliases `id`, `sourceId`, or `ticketId` for source, and `targetId` / `targetIds` for target).
   - Creates bi-directional links between the source ticket and one or more targets (`relates-to`, `blocks`, `parent-of`, `duplicates`) in a single atomic revision bump and snapshot refresh. Returns `{ success: true, sourceKey, relation, targetKey, targetKeys, sourceRevision, sourceSha1, sha1, targetRevision, targetSha1, targets, links }`.

12. `esedre_unlink_ticket`:
    - Parameters: `{ sourceTicketId: number | string, targetTicketId?: number | string, targetTicketIds?: Array<number | string>, project?: string }` (also accepts aliases `id`, `sourceId`, or `ticketId` for source, and `targetId` / `targetIds` for target).
   - Removes bi-directional links between the source ticket and one or more targets in a single atomic revision bump and snapshot refresh. Returns `{ success: true, sourceKey, targetKey, targetKeys, sourceRevision, sourceSha1, sha1, targetRevision, targetSha1, targets, links }`.

13. `esedre_add_comment`:
    - Parameters: `{ ticketId: number | string, text?: string, content?: string, comment?: string, message?: string, file?: string, author?: string }`
    - Appends a developer or LLM agent verification note to the ticket (accepts `text`, `content`, `comment`, or `message` symmetrically, and normalizes single-line double-escaped `\\n` sequences via `normalizeEscapedMultiline`).
14. `esedre_update_comment`:
    - Parameters: `{ ticketId: number | string, commentId: string, text?: string, content?: string, comment?: string, message?: string, file?: string, author?: string, project?: string }`
    - Updates comment text in `comments.json` and stamps `editedAt`.
15. `esedre_delete_comment`:
    - Parameters: `{ ticketId: number | string, commentId: string, project?: string }`
    - Removes a comment by `commentId` from `comments.json`.
16. `esedre_list_milestones`:
    - Parameters: `{ project?: string }`
    - Returns project milestones with status, umbrella feature flag, target date, and deliverables progress metrics (`totalTickets`, `completedTickets`, `progressPercent`) computed in a single pass without dumping `tickets[]` arrays.
17. `esedre_get_milestone`:
    - Parameters: `{ id?: number | string, milestoneId?: number | string, project?: string, includeDetails?: boolean, includeComments?: boolean, includePlan?: boolean, includeRaw?: boolean }`
    - Returns milestone specifications, umbrella feature flag, progress metrics (`totalTickets`, `completedTickets`, `progressPercent`), and deduplicated member tickets (hoisting `revision` to top level and omitting the duplicate `meta` sub-object). Defaults to compact member ticket summaries (omitting `detail`, `planMarkdown`, `comments` in favor of `commentsCount`, and `projectDescriptor`); pass `includeDetails: true` (omitting redundant `detail.summary` and header fields), `includeComments: true`, `includePlan: true`, or `includeRaw: true` to expand.
18. `esedre_create_milestone`:
    - Parameters: `{ title: string, project?: string, featureFlag?: string, status?: string, targetDate?: string, description?: string }`
    - Creates a new milestone with optional umbrella feature flag and target date.
19. `esedre_update_milestone`:
    - Parameters: `{ milestoneId: number | string, project?: string, title?: string, featureFlag?: string, status?: string, targetDate?: string, description?: string }`
    - Updates milestone attributes or unlinks umbrella flag.
20. `esedre_move_ticket`:
    - Parameters: `{ ticketId?: number | string, id?: number | string, ticketIds?: Array<number | string>, targetProject: string, to?: string, project?: string, sourceProject?: string, linkOriginal?: boolean, link?: boolean, milestoneMode?: 'clone' | 'select' | 'keep' | 'clear', milestone?: string | null, author?: string, holder?: string, workerId?: string, force?: boolean, lastHash?: string }`
    - Moves one or more tickets to `targetProject` (clone and close original): clones specification, implementation plan, comments, answers, inline comments, binary attachments, and Git provenance into sequential IDs in `targetProject`, migrates intra-batch and third-party blocker links, and marks the original `Rejected` (releasing any active lease after verifying `holder`/`force` and auto-unlinking it from its source milestone). Enforces `allowedProjects` on both source and destination projects (`-32603` when unauthorized) and refreshes snapshots across all `affectedProjects`.
21. `esedre_snapshot`:
    - Parameters: `{ project?: string, projects?: string[], includePlans?: boolean, includePlan?: boolean }`
    - Regenerates `.esedre/snapshot.json` on disk for the target project(s) (defaults to active workspace `projectCode`, accepts `projects: string[]` or comma-separated `project`, or `"all"` across all authorized projects) and returns a compact, host-path-redacted confirmation summary (`{ success: true, version, projectCode, path, writtenToDisk, refreshedCount, refreshedProjects, ... }`) without dumping the full ticket array. Validates every requested project in `projects[]` against `allowedProjects` atomically up front (`-32603` when unauthorized).
22. `esedre_release_notes`:
    - Parameters: `{ project?: string, release?: string, format?: 'json' | 'md', includeCommits?: boolean }`
    - Read-only release rollup and grouped changelog compiler. When `release` is omitted or `"all"`, returns coalesced project releases (`releases[]`) with counts by `type` plus `unreleasedCompletedCount`. When `release` is `"unreleased"` or a version tag (`"v8.3.0"` / `"8.3.0"`, interchangeable), returns tickets grouped by `type` with hydrated summaries, Git provenance, and optional rendered `markdown`.
23. `esedre_cut_release`:
    - Parameters: `{ version: string, project?: string, ticketIds?: Array<number | string>, branch?: string, tag?: string, notes?: string, dryRun?: boolean, author?: string }`
    - Atomically stamps all currently unreleased `Completed` tickets (or an explicit `ticketIds[]` / `branch` subset) with `version`, records release metadata in `releases.json`, refreshes `.esedre/snapshot.json` once, and returns the grouped release-notes receipt (`dryRun: true` previews without mutating disk).

## 3. Resource Endpoints

The server exposes read-only markdown resources for dynamic agent context injection:

- **URI Format**: `esedre://tickets/{id}`
- **MIME Type**: `text/markdown`
- **Behavior**:
  - `resources/list`: Returns URIs for all tickets within the authorized scope.
  - `resources/read`: Delivers the complete ticket specification markdown. Rejects unauthorized tickets with code `-32603`.

## 4. MCP Error Codes

| Code | Meaning | Usage in Esedre |
|---|---|---|
| `-32700` | Parse error | Invalid JSON sent on `stdin`. |
| `-32601` | Method not found | Unknown JSON-RPC method requested. |
| `-32602` | Invalid params | Missing required argument (e.g. ticket ID or URI). |
| `-32603` | Internal / Security / Lease Conflict error | Thrown when storage operation fails, when the Agent Project Allow-List denies access (`EsedreAuthorizationError`), or when a ticket is actively leased by another agent (`EsedreLeaseConflictError`). |

## 5. Automatic Snapshot Projection Refresh on Mutations & Lazy Read Hydration

Whenever any mutating MCP tool completes (`create_ticket`, `update_ticket`, `move_ticket`, `save_plan`, `add_comment`, `update_comment`, `delete_comment`, `claim_ticket`, `renew_lease`, `release_ticket`, `link_ticket`, `unlink_ticket`, `create_milestone`, `update_milestone`):
- **Workspace Resolution**: The server identifies target repository directories for the affected project code(s) by inspecting the active workspace root (`options.workspaceRoot`, `storage.getWorkspaceRoot()`, or `discovered.workspaceRoot`), local project configuration (`esedre.json` `projectCode` strictly takes precedence over existing `snapshot.json` so workspace-less hub projects never clobber another workspace's `.esedre/snapshot.json`), and any registered project repositories in central `~/.esedre/config.json` (including on remote client machines operating over `HttpStorageAdapter`).
- **Zero-Latency Ingress Parity & Allow-List Scoping**: The server automatically regenerates `.esedre/snapshot.json` across affected authorized project repositories and returns `snapshotRefreshed: boolean` plus `refreshedProjects: string[]` (canonical project codes strictly intersected with the active session's `allowedProjects` scope, with zero host directory paths and zero `stderr` disclosure of unauthorized cross-project links) on every mutating MCP tool response.
- **Lazy Fresh-Machine Read Hydration (`ensureProjectSnapshotsIfMissing`)**: Because `.esedre/snapshot.json` is `.gitignored`, read-only MCP tools (`esedre_list_tickets`, `esedre_get_ticket`, `esedre_get_plan`, `esedre_list_milestones`, `esedre_get_milestone`) check whether `.esedre/snapshot.json` exists on disk in the target project workspace and lazily build and deposit it when missing.
- **Per-Checkout Git Worktree Boundary**: Because `.esedre/snapshot.json` is `.gitignored` per checkout, MCP mutations refresh the active caller workspace and the canonical repository registered in `~/.esedre/config.json` without probing `.git/worktrees/*` internals or fanning out writes into idle secondary worktrees. Newly created worktrees lazily hydrate `.esedre/snapshot.json` on their first read-only MCP call (`ensureProjectSnapshotsIfMissing`), while pre-existing secondary worktrees refresh on demand via `esedre_snapshot` (or `ese snapshot`).
- **Resilient Stdio Diagnostics**: Snapshot regeneration is wrapped in safe error handling: any write or filesystem issues are reported to `stderr` (`process.stderr.write`), strictly preventing `stdout` JSON-RPC stream corruption and ensuring the tool response succeeds.

## 6. Request Serialization & Non-Blocking Stdio

- **Decoupled Stdio**: `readline.createInterface` reads strictly from `process.stdin` without binding `output: process.stdout`, preventing anonymous pipe buffer deadlocks on Windows and UNIX platforms.
- **Sequential Request Queue**: Incoming JSON-RPC requests are queued and processed sequentially via an internal promise queue, ensuring tool responses and diagnostics write cleanly to stdout and stderr without interleaving.
- **Snapshot Lock Map**: Concurrent mutations targeting the same repository directory serialize snapshot generation through a per-directory lock map (`snapshotLocks`), preventing concurrent file collisions on `.esedre/snapshot.json`.


