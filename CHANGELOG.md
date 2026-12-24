# Changelog

All notable changes to Esedre are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Deduplicated Milestone Payloads & Opt-In `includeComments` (Ticket #150)**:
  - Hoisted `revision` (plus `branch`, `commits`, `prs`, and `completedAt`) to the top level of member tickets in `esedre_get_milestone` and `ese milestone get --json`, removing the duplicate `meta` sub-object and omitting redundant `detail.summary` and header fields when `includeDetails: true`.
  - Added opt-in `includeComments` on `esedre_get_milestone` and `--include-comments` on `ese milestone get` (defaulting to `false` with `commentsCount` emitted when comments exist) so multi-ticket milestones stay within inline LLM tool output budgets.
- **Same-Host `sessionId` Relay Lease Handover (Ticket #142)**:
  - Recognized matching non-empty `sessionId` on the same `hostname` across `claim`, `renew`, and `release` so relayed agent sessions adopt pre-claimed leases cleanly without requiring `force: true`.
- **Milestone List Progress Counters & Atomic Batch Ticket Creation (Tickets #139, #141)**:
  - Added `totalTickets`, `completedTickets`, and `progressPercent` to `esedre_list_milestones` and `ese milestone list --json`.
  - Added `tickets[]` atomic batch creation with deterministic sequential IDs and a single snapshot refresh on `esedre_create_ticket`, `POST /api/planning/tickets`, and `StorageAdapter.createTickets`.
- **Derived Disk Search Cache, Filter Pushdown & Retro-Ticketing on Create (Tickets #137, #138)**:
  - Added per-location derived disk ticket indices under `~/.esedre/cache/tickets-v1/` (schema v2) with `allowedProjects` and `includeCompleted` filter pushdown.
  - Added optional initial `status` (stamping `completedAt` at revision 1 when `Completed`) and initial `comment`/`notes` on `ese create` and `esedre_create_ticket`.

### Fixed
- **Prevent & Strip Legacy Inline Metadata Blocks in Ticket Summaries (Ticket #151)**:
  - Added `Project` to `PREAMBLE_META_LINE_RE` in `splitDetailPreamble()` so `**Project**: ...` preambles are not dumped into `### Summary`.
  - Stripped leading UTF-8 BOM (`\uFEFF`) on `detail.md` parsing/reconciliation, stripped trailing legacy inline metadata blocks and `---` dividers from parsed summaries across `FilesystemStorageAdapter` and UI `planParser.ts`, healed misplaced summary metadata blocks into the preamble on subsequent ticket updates, and bumped `TICKET_DISK_CACHE_SCHEMA_VERSION` to `2` to auto-invalidate stale cached summaries.
- **Resolve Attached Commit Branch From Local Git & Align MCP Schema Descriptions (Tickets #140, #143)**:
  - Resolved attached commit branches directly from local Git (`detectCommitBranch`) instead of falling back to stale `meta.branch`, and aligned MCP `search` and `detail` schema descriptions with round-trip regression tests.

### Changed
- **Node Toolchain & Vite 8 Build Upgrade (Ticket #136)**:
  - Upgraded the Node toolchain, Vite 8 build configuration, and test runner scripts.

## [2.0.0] - 2026-12-01

### Added
- **Attach Git Commit, Pull Request & Branch Provenance Links to Tickets (Ticket #131)**:
  - Added optional durable `branch` (`string`), `commits` (`TicketCommitRef[]`), and `prs` (`TicketPullRequestRef[]`) provenance metadata on ticket `meta.json` and project-level `repoUrl` (`ese project set <code> --repo <url|none>` and Project Settings modal in the Web UI).
  - Added `src/utils/gitRefs.ts` to normalize full/short Git SHAs, `"HEAD"` (auto-resolving current SHA, commit subject, and branch from the target project repository), PR numbers (`42` or `#42`), and pasted GitHub/GitLab commit and PR URLs.
  - Added `--branch`, `--commit`/`--commits`, `--unlink-commit`, `--pr`/`--prs`, and `--unlink-pr` flags across CLI `ese create`, `ese update`, and `ese lease release`, with full parity on `esedre_create_ticket`, `esedre_update_ticket`, and `esedre_release_ticket` MCP tools and REST endpoints.
  - Automatically retains an active `lease.branch` onto durable `meta.branch` when a ticket is released as `Completed`, projects provenance onto both active and completed entries in `.esedre/snapshot.json`, and adds an interactive Git Provenance editor under a renamed **Links & Git** tab in the Web UI (`TicketGitProvenancePanel.tsx`).
- **Move Tickets Between Projects (`ese move` & `esedre_move_ticket`) (Ticket #123)**:
  - Added single and batch cross-project ticket movement across CLI (`ese move <id...> --to <project>`, shorthand `ese move <id...> <project>`, alias `mv`), MCP (`esedre_move_ticket`), REST (`POST /api/planning/tickets/move`), `HttpStorageAdapter`, and Web UI (`MoveTicketModal`).
  - Clones specification `detail.md`, `implementation_plan.md`, `comments.json`, `answers.json`, `inline-comments.json`, binary `attachments/`, and Git provenance into new sequential ticket IDs in the target project while closing source tickets as `Rejected` (auto-clearing source milestones and verifying active lease ownership).
  - Migrates both intra-batch and external third-party bi-directional links automatically, supports optional `relates-to` audit links (`--no-link` / `linkOriginal: false`), and provides 4 milestone handling modes (`clone`, `select`, `keep`, `clear`).
- **Comment Edit & Delete across Storage, CLI, REST & MCP (Ticket #129)**:
  - Added `updateComment` and `deleteComment` across `StorageAdapter`, `FilesystemStorageAdapter`, `HttpStorageAdapter`, and `SecurityFilter` (stamping `editedAt` on edits).
  - Added `esedre_update_comment` and `esedre_delete_comment` MCP tools, `ese comment edit|update <id> <commentId>` and `ese comment delete|rm <id> <commentId>` CLI subcommands, REST `PUT` / `DELETE /api/planning/comments`, and inline `--comment` / `--link` flags on `ese update` and `esedre_update_ticket`.
- **Automatic Data Hub Git Sync Engine & Global Settings UI (Tickets #6, #109, #114, #117)**:
  - Added `src/sync/` (`GitSyncCoordinator`, `syncDataHub`, `commitMessage.ts`) and `ese sync [--status] [--commit-only] [--pull | --no-pull] [--push | --no-push] [--commit | --no-commit] [--all] [--hub <path>]` for local auto-commit and remote Git synchronization of dedicated Esedre data hubs (`esedre-data`).
  - Separated `sync.autoCommit`, `sync.autoPush`, and `sync.autoPull` stages with named `sync.mode` presets (`off`, `commit-only`, `pull-only`, `push-only`, `commit-and-pull`, `commit-and-push`) configurable via `ese configure set` or the **Global Esedre Settings** gear modal and header sync status badge in `<PlannedWorkView />`.
  - Enforced hard data-hub boundary verification (`verifyDataHubGitRepo` refuses source code or workspace repositories), serialized local working-tree writes and Git index/rebase operations via cross-process `<gitDir>/esedre-worktree.lock`, excluded ephemeral `lease.json` / `*.tmp.*` / `*.bak` files, formatted clean `[#<ProjectCode>-<id>] <Imperative Summary>` commits, and invalidated in-memory storage and HTTP ETag caches immediately upon upstream pull.
- **Scoped `refreshedProjects[]`, Dedicated `esedre_snapshot` MCP Tool & Multi-Project Snapshot Filter (Tickets #110, #111, #115, #118, #119, #121, #132)**:
  - Added `esedre_snapshot` MCP tool (supporting `project`, `projects: string[]`, comma-separated project codes, `"all"`, and `includePlans`) and repeatable/comma-separated `-p|--project` / `--projects` on CLI `ese snapshot` / `ese refresh` with compact confirmation receipts (`--full` opt-in for full JSON dump).
  - Returned allow-list-scoped `refreshedProjects: string[]` alongside `snapshotRefreshed: boolean` across all 14 mutating MCP tools (propagating status unblock refreshes across linked authorized projects with zero host paths and zero disclosure of restricted projects).
  - Added lazy `.esedre/snapshot.json` hydration on `ese init` and first read-only MCP call (`ensureProjectSnapshotsIfMissing`), plus compact MCP ticket and milestone payloads (`includePlan`, `includeDetails`, `includeContent`, `includeRaw`, `compact`, `includeCompleted`) to minimize LLM context token usage.
- **Remote Server Host & Client-Server Federation (`HttpStorageAdapter`) (Ticket #51)**:
  - Added `HttpStorageAdapter` (`src/storage/http.ts`) and `createStorageAdapter` (`src/storage/index.ts`), enabling secondary client machines (such as laptops) to execute all CLI commands (`ese`) and stdio MCP tools (`ese mcp`) over HTTP against a remote Esedre daemon (`0.0.0.0:5674`) without cloning `esedre-data` locally.
  - Added 5-tier remote/local host precedence resolution (`resolveRemoteHost` in `src/config.ts`):
    1. Runtime `--host <url|local>` flag and `ESEDRE_HOST` environment variable override.
    2. Per-project remote mapping (`remotes.<ProjectCode>` in `.esedre/esedre.json` or `~/.esedre/config.json`).
    3. Self-contained local project precedence (`isSelfContainedLocalWorkspace`): workspaces with populated `.esedre/tickets/<id>/` directories or an in-repo `dataDir` automatically use `FilesystemStorageAdapter` even when a global `server.host` is configured.
    4. Workspace `server.host` in `.esedre/esedre.json` (bypassed automatically on the host machine that owns the local data hub).
    5. Machine-global default `server.host` in `~/.esedre/config.json` (`ese configure set server.host <url>`, cleared via `ese configure set server.host none`).
  - Added remote health diagnostics to `ese status` (`getRemoteDaemonStatus` in `src/server/daemon.ts`) and enriched `GET /api/ping` with `version`, `schemaVersion`, `startedAt`, and `uptimeSeconds`.
  - Expanded REST API (`src/server/apiServer.ts`) with full `ListTicketsFilter` query parameter support on `GET /api/planning/tickets`, single milestone lookup on `GET /api/planning/milestone/:id`, batch `targetIds` on `/api/planning/link` and `/api/planning/unlink`, and HTTP `409` serialization for `EsedreConflictError`.
  - Updated `EsedreMcpServer` (`src/mcp/server.ts`) to dynamically switch between `HttpStorageAdapter` and `FilesystemStorageAdapter` per workspace via `applyRequestContext` while still refreshing local `.esedre/snapshot.json` projections on client machines.
- **Responsive 35% / 65% Default UI Table of Contents Split Ratio (Ticket #107)**:
  - Updated `<PlannedWorkView />` (`src/ui/PlannedWorkView.tsx`) to calculate a responsive 35% / 65% default left/right split (`getDefaultTocWidth` clamped to `260px..720px`) on desktop viewports so 48-character ticket titles display without truncation.
  - Persisted user-dragged custom widths under `dev_plan_toc_width_v2` (dynamically tracking window resize when uncustomized) and updated double-click on the resize handle to reset or toggle between the 35% default and compact `320px`.
- **Storage Migration & Multi-Version Compatibility Engine (Tickets #85, #97)**:
  - Added `schemaVersion`, `esedreVersion`, and optional `pinSchemaVersion` stamps across `project.json` and ticket `meta.json` (`src/migrations/`).
  - Enforced non-intrusive compatibility guards (`assertProjectCompatible` throwing `EsedreVersionError`) and explicit migrations via `ese upgrade [--project <Code> | --all]` with atomic pre-migration backups in `~/.esedre/backups/`.
- **Multi-Repo Configuration Plumbing, Antigravity `PreToolUse` Isolation Hook & Host Path Redaction (Tickets #92, #93, #108)**:
  - Added scoped `globalConfig.projects` inheritance in `findEsedreConfig`, automatic workspace registration in `~/.esedre/config.json`, and cross-platform `node ~/.esedre/ese.mjs mcp` registration in `~/.gemini/config/mcp_config.json`.
  - Added self-contained Antigravity `PreToolUse` isolation hook (`~/.esedre/agy-pre-tool-hook.mjs` and `~/.gemini/config/hooks.json`, covering `project`, `projects[]`, comma-separated codes, and compound ticket IDs) and active context bridge (`~/.esedre/mcp-active-context.json`).
  - Redacted host filesystem paths (`lease.worktree`) from all MCP responses, conflict errors, and `.esedre/snapshot.json` projections.
- **Startup Cache Pre-Warming, Lazy Detail Hydration & Card Grid Windowing (Ticket #88)**:
  - Added chunked non-blocking startup cache pre-warming (`prewarmCache`), summary-mode `/api/planning/all?summary=true` initial load with on-demand ticket hydration, and paginated card rendering in `<PlannedWorkView />`.
- **Cross-Platform CLI/MCP Parity, Lifecycle-Tiered Snapshots & Batch Linking (Tickets #78..#81, #86..#91, #94..#106)**:
  - Added automatic `.esedre/snapshot.json` refresh across all mutating CLI and MCP operations, compact lifecycle-tiered snapshot projections (`completed` and `rejected` index arrays, `--include-plans` opt-in), batch ticket linking/unlinking (`targetTicketIds`), deduplicated MCP ticket payloads (`includeRaw`), cross-platform `.esedre/ese.mjs` Node launcher (prioritizing registered Esedre engine builds ahead of `node_modules`, Ticket #120), and 6-distro Linux Docker + GitHub Actions E2E test suites.

### Fixed
- **Gateway Ephemeral Loopback Port Fallback & High-Port Clamp (Ticket #133)**:
  - Clamped derived `ui` / `api` ports in `resolvePorts` against `> 65535` overflow and added automatic fallback to OS-assigned ephemeral `127.0.0.1:0` ports in `startGatewayCluster` (`uiServer.ts` and `apiServer.ts`) when unpinned `gatewayPort + 1` / `+ 2` ports hit `EADDRINUSE`, awaiting internal listener readiness before forwarding incoming gateway requests.
- **Escaped Newline Normalization, CLI `--json` Compaction, Duplicate Error Prefix & Legacy Inline Comments (Tickets #112, #116, #129, #130)**:
  - Normalized single-line double-escaped `\\n` / `\\r\\n` sequences in `esedre_add_comment` and `esedre_update_comment` (`normalizeEscapedMultiline`) without altering Windows drive paths (`C:\n...`).
  - Preserved OCC `lastHash` continuity across `esedre_claim_ticket` (`preClaimSha1`), honored `### Summary` section precedence in `detail.md`, deduplicated `Access Denied:` prefixes on CLI `stderr`, compacted `ese update --json` and `ese link --json` outputs (`--include-content` / `--full` opt-in), and supported legacy `inline_comments.json` (underscore) alongside `inline-comments.json`.
- **macOS `FSEvents` Watcher Race, Windows 8.3 Short Paths & Snapshot Workspace Guard (Tickets #6, #115, #122)**:
  - Fixed macOS `FSEvents` recursive watcher initialization delay and dynamic subdirectory cache invalidation, normalized Windows 8.3 short paths (`RUNNER~1`) via `fs.realpathSync.native` in Git sync boundary checks, and prevented workspace-less hub project mutations from overwriting another repository's `.esedre/snapshot.json` (`getConflictingWorkspaceProjectCode`).

### Security & Hardening
- **Loopback Binding, Strict CORS Origin Validation & Scoped Snapshot Isolation (`[Infra]`, Ticket #132)**:
  - Bound internal Vite dev (`127.0.0.1:5674`), UI (`127.0.0.1`), and REST API (`127.0.0.1`) listeners strictly to loopback, restricted CORS origins to localhost and configured tunnel hosts, enforced atomic up-front allow-list checks on multi-project `esedre_snapshot({ projects })` requests, and prevented `stderr` or JSON disclosure of restricted cross-project links during snapshot refreshes.

## [1.3.0] - 2026-10-15

### Added
- **TTL-Backed Advisory Ticket Leases (`ese lease`) (Ticket #69)**:
  - Added ephemeral ticket lease storage (`projects/<Code>/tickets/<id>/lease.json`) providing TTL-backed mutual exclusion across concurrent LLM coding agents, subagents, CLI scripts, and multi-machine sessions without overwriting durable `meta.assignee`.
  - Added `ese lease [claim|renew|release|list]` CLI commands (and top-level aliases `ese claim`, `ese renew`, `ese release`, `ese leases`), plus `--leased` and `--leased-by <holder>` filters on `ese list`.
  - Added `esedre_claim_ticket`, `esedre_renew_lease`, `esedre_release_ticket`, and `esedre_list_leases` MCP tools with lease conflict detection (`EsedreLeaseConflictError` / JSON-RPC `-32001`).
  - Added `activeLeases` summary array and per-ticket `lease` metadata to `.esedre/snapshot.json`.
- **First-Class `Task Breakdown`, `Fix Breakdown`, and `Implementation Breakdown` Heading Aliases (Ticket #71)**:
  - Extended `FilesystemStorageAdapter.parseDetailMarkdown` and `planParser.ts` to recognize `### Task Breakdown`, `### Fix Breakdown`, and `### Implementation Breakdown` as first-class aliases alongside `### Feature Breakdown`.
  - Preserved indented sub-bullets under numbered breakdown items instead of prematurely terminating the breakdown list.
  - Documented canonical `detail.md` section headings and bullet conventions in `ESEDRE_SKILL_TEMPLATE` (`.agents/skills/esedre/SKILL.md`).
- **Windows PowerShell & CMD CLI Invocation Documentation and Lease Flag Parity (Ticket #72)**:
  - Updated generated `.agents/skills/esedre/SKILL.md` to explicitly document `.\.esedre\ese.cmd` and `.\.esedre\ese.ps1` for Windows PowerShell/CMD environments alongside POSIX `.esedre/ese`.
  - Standardized `--worker-id` / `--by`, `--system`, and `release --status` / `--notes` flags across CLI and MCP lease tools.
- **Global Antigravity MCP Configuration Auto-Registration (Ticket #73)**:
  - Extended `setupMcpConfig` (`ese init`, `ese upgrade`, `ese configure`) to automatically register and maintain the `esedre` MCP entry in `~/.gemini/config/mcp_config.json` with a resilient launcher that prefers `.esedre\esedre.cmd` when inside an initialized workspace and falls back to global `ese mcp`.
- **Variadic Multi-Ticket Lookup in `ese get <id...>` (Ticket #75)**:
  - Extended `ese get <id...> [--json]` to accept one or more positional ticket IDs, returning a single object for 1 ID, a JSON array when multiple IDs are requested with `--json`, or divider-separated human-readable summaries in text mode.
- **`lastTicketId` High-Water Mark in `.esedre/snapshot.json` (Ticket #77)**:
  - Added `lastTicketId` alongside `totalTickets` in the root of `.esedre/snapshot.json` so agents can inspect the highest allocated numeric ticket ID even when historical ticket numbers were skipped or removed.

### Fixed
- **Support Parameter Aliases and Precise Errors in Link and Unlink MCP Tools (Ticket #83)**:
  - Supported `id`, `sourceId`, and `ticketId` as aliases for `sourceTicketId`, and `targetId` as an alias for `targetTicketId` in `esedre_link_ticket` and `esedre_unlink_ticket`.
  - Supported `id` as an alias for `ticketId` across single-ticket inspection, planning, update, comment, and lease MCP tools.
  - Parameterized `parseTicketId(val, paramName)` and added explicit parameter validation returning `"sourceTicketId and targetTicketId are required"`, `"sourceTicketId is required"`, or `"targetTicketId is required"` instead of ambiguous `"Ticket ID is required"`.
  - Exposed alias parameters in `getToolDefinitions()` schemas and documented them in skill guides.
- **`detail.md` Combined Technical Details & Open Questions Section Routing (Ticket #70)**:
  - Fixed `FilesystemStorageAdapter.parseDetailMarkdown` and `planParser.ts` so `- **Technical Detail**:`, `- **Architecture**:`, and `- **Root Cause**:` bullets under `### Technical Details` or combined `### Technical Detail(s) & Open Questions` headings route to `technicalDetails[]` rather than leaking into `openQuestions[]`.
- **In-Body `detail.md` Metadata Header Reconciliation on Partial Updates (Ticket #74)**:
  - Centralized `reconcileDetailMetadataHeaders` in `FilesystemStorageAdapter` so partial metadata updates (`ese update --status`, `--complexity`, `--effort`, `--priority`, `--type`, `--milestone`, `--title`, and `ese lease claim/release`) keep inline metadata headers (both unbulleted `**Key**:` and bulleted `- **Key**:`) at the top of `detail.md` synchronized with `meta.json` and deduplicate redundant header lines.
- **Duplicate `lease` Command Blocks in `ese --help` Output (Ticket #76)**:
  - Removed 3 duplicate `lease` command help blocks from `printHelp()` in `bin/esedre.ts`.
- **Preserve Estimated Effort and Prevent Undefined Values on Ticket Updates (Ticket #82)**:
  - Fixed `FilesystemStorageAdapter.updateTicket` and `reconcileDetailMetadataHeaders` to preserve `existing.meta.estimatedEffort` when `effort` is omitted from update payloads, preventing template interpolation from writing literal `"undefined"` to `detail.md`.
  - Filtered out literal `"undefined"` and `"null"` strings in `parseDetailMarkdown`, `planParser.ts`, and `normalizeTicketFields`.
  - Added automated test coverage in `tests/mcpServer.test.ts` and `tests/filesystemStorage.test.ts`.

## [1.2.0] - 2026-10-09

### Added
- **MCP Ticket Listing Implementation Plan Hydration (`includePlan` and `hasPlan`) (Ticket #58)**:
  - Extended `esedre_list_tickets` MCP tool to return `hasPlan: boolean` on all listed tickets, indicating whether an implementation plan exists on disk.
  - Added optional `includePlan: boolean` parameter to `esedre_list_tickets` to hydrate full `planMarkdown` directly in ticket listings, eliminating redundant sequential `esedre_get_plan` tool calls when agents review multiple active tickets.
  - Added unit test suite in `tests/mcpServer.test.ts` verifying `hasPlan` and `includePlan` behavior across multiple tickets.
- **Comment File Input Option for CLI & MCP Tool (Ticket #62)**:
  - Added `--file <path>` option to `ese comment` CLI command, reading verification notes directly from UTF-8 markdown or text files on disk.
  - Bypasses Windows `cmd.exe` `%VAR%` parameter expansion and stripping, preserving percent signs (`100%`) and literal characters verbatim.
  - Added priority precedence for `--file` over inline `--text` and positional arguments, with existence, regular file, and non-empty content validation.
  - Added parity `file?: string` property to `esedre_add_comment` MCP tool, with automatic local file resolution and relaxed `required: ['ticketId']` schema constraint.
  - Added comprehensive automated test suite in `tests/cliComment.test.ts` covering error handling, priority precedence, percent preservation, and MCP execution.

## [1.1.0] - 2026-10-02

### Added
- **Completed Full Set of Edit Capabilities in the UI & Interactive Planning Engine**:
  - **Open Decisions & Questions Answering**: Completed planned UI editing and persistence for developer answers to Open Decisions and Questions directly into ticket storage (`answers.json`), with real-time hydration across `/api/planning/answers` and `/api/planning/all`.
  - **Live Specification Detail Editing**: Completed planned real-time editing of ticket Markdown specifications in the UI via `POST /api/planning/details`, with direct sync to `detail.md` on disk, automatic timestamp tracking, and revision bumping.
  - **Interactive Inline Text Annotations**: Completed planned text selection commentary in the UI via `POST /api/planning/save-inline-comment` and `GET /api/planning/inline-comments`, persisting highlighted annotations to `inline-comments.json`.
  - **Discussion Media Attachments Pipeline**: Completed planned drag-and-drop and clipboard paste media attachment uploading and streaming via `POST /api/planning/upload-attachment` and `GET /api/planning/attachment`, with path traversal protections, deduplication guards, and automatic MIME detection.
  - **Local Draft Recovery**: Added automatic browser draft caching in `localStorage` (`dev_planner_question_drafts`) for developer question replies, ensuring in-progress answers are never lost during accidental reloads or tab navigation.
  - **CLI Answer Visibility**: Enhanced `ese get` output to automatically display recorded answers beneath their corresponding Open Decisions & Questions.
  - **Smart Data Hub Inheritance**: Enabled workspace configuration (`.esedre/esedre.json`) to omit `dataDir` and seamlessly inherit from user-level global configuration (`~/.esedre/config.json`) when the hub contains the project.
  - **Multi-Workspace Batch Upgrade Automation (`ese upgrade --all`)**: Extended `ese upgrade` with `--all` (`-a`) to automatically scan all registered workspace projects declared in `~/.esedre/config.json`, upgrade shell wrappers (`.esedre/esedre.cmd`, `.esedre/ese.cmd`, `.esedre/esedre.ps1`, `.esedre/ese.ps1`), synchronize agent skills, and regenerate `.esedre/snapshot.json` projections.
  - **Wrapper Health Diagnostics**: Added `isWrapperOutdated` and `findOutdatedWrappers` in `src/upgrade.ts` to detect legacy CMD wrappers containing parenthesized compound blocks or `goto :done`. Exposed non-blocking diagnostic notices in `ese status` and `ese status --json`.
  - **Ticket Card Pill Layout Standardization**: Reorganized ticket card header metadata into two distinct rows: fixed-width pills in Row 1 (Type, Complexity, Priority, Blocked indicator, Status) and flexible-width badges in Row 2 (Project badge in All Projects view, Feature Flag, Milestone).
  - **Ticket Specification Detail Updates via CLI & MCP (Ticket #49)**: Added `--detail "<md>"` and `--file <path>` options to `ese update`, and `detail` / `detailMarkdown` parameters to `esedre_update_ticket` MCP tool. Specification updates reconcile metadata headers, preserve OCC validation, and automatically invalidate caches.
  - **In-Memory Query Caching & Zero-Flash UI Fast-Path (Ticket #47)**: Added in-memory caching to `FilesystemStorageAdapter` with automatic mutation invalidation and background hydration, eliminating empty state flashing and load lag.
  - **Standardized Git Branching & Clean Commit Format**: Codified `release/upcoming` staging trunk integration workflow and `[#<ticket>] <Action Summary>` clean commit message standards, prohibiting conventional commit prefixes across repositories.

### Fixed
- **Windows CMD Batch Label Error in Consuming Workspaces**: Hardened `WRAPPER_CMD` subroutine dispatch and eliminated legacy parenthesized `goto :done` blocks in downstream consuming repositories that caused `cmd.exe` to fail with `'The system cannot find the batch label specified - done'` (Ticket #43).
- **Dual-Stack Loopback Binding**: Configured Vite development server (`vite.config.ts`) with `host: '0.0.0.0'`, ensuring consuming development reverse proxies can proxy planning endpoints to `http://127.0.0.1:5674` without `502 Bad Gateway` / `ECONNREFUSED` connection drops on Windows IPv4/IPv6 dual-stack setups.
- **Deep-Linking & History Push for Multi-Part Projects**: Enhanced hash parsing and resolution (`parseTicketHash`, `resolveFeatureFromHash`, `getFeatureHash`) to robustly support hyphens and multi-word project names (e.g. `#ticket-alce-web-1`), deep link directly to tickets on page load with automatic project filter switching and scrolling, while preserving history push in standalone mode and preventing history interference in embedded mode.
- **Root URL Hash Push Bug**: Fixed bug where navigating to the root standalone UI URL (`http://localhost:5674/`) automatically forced and pushed `#ticket-1` to the browser address bar. The UI now preserves clean root URLs without pushing ticket hashes unless a ticket is explicitly clicked or deep-linked.
- **Header Popover Viewport Containment**: Constrained card header dropdown popovers (Type, Priority, Status, Complexity, Feature Flag, Milestone) to fit within viewport height with smooth vertical scrolling and sticky subheadings, preventing offscreen vertical clipping.
- **Project Filter Dropdown & Hash Decoupling**: Fixed bug where ticket display names were assigned to feature project properties, causing corrupted URL search parameters and locking the project filter dropdown. Decoupled project selection from the hash listener effect and normalized filter lookups.
- **Test Suite Data Hub Isolation Guard**: Hardened `getGlobalConfigDir()` in `src/config.ts` to automatically redirect to a temporary sandbox directory when running under Vitest (`process.env.VITEST`), preventing unit test runs from reading or mutating developer machines' active `~/.esedre/config.json` and real data hubs.

### Security & Hardening
- **REST Endpoint Parameter Validation & Cache Invalidation**:
  - Added strict parameter checks on mutating planning endpoints (`ticketId` required on plans, comments, details, meta updates, and flags).
  - Wired real-time API cache invalidation across all mutating endpoints to ensure `/api/planning/all` never returns stale projections.
  - Hardened attachment endpoints against path traversal attacks (`..`, `.`, subpaths) and directory reads, verifying regular file integrity.
  - Enforced Agent Project Allow-List authorization across all attachment lookups and new storage endpoints.

## [1.0.1] - 2026-09-28

### Added
- **Public Open-Source Readiness & Repository Sanitization**:
  - Decoupled and gitignored local development tunnel credentials and endpoint configurations (`tools/tunnel/config.yml`), providing `tools/tunnel/config.yml.example` reference template for public contributors.
  - Dynamically resolve Vite allowed hostnames (`resolveAllowedHosts`) from local tunnel configurations and `ESEDRE_ALLOWED_HOSTS` environment variable, eliminating hardcoded domains.
  - Dynamically resolve development build artifact bridge destinations (`scripts/bridge.js`) via local gitignored `.bridge-dest` file or `ESEDRE_BRIDGE_DEST` environment variable.
  - Genericized documentation, agent skills, and built-in skill templates (`AGENTS.md`, `esedre_storage_engine`, `src/upgrade.ts`) to eliminate proprietary repository paths and internal domain references.

## [1.0.0] - 2026-09-27

### Added
- **Cross-Project Milestones & Deliverables Tracking**:
  - Support cross-project milestone grouping allowing tickets across multiple projects to be associated with a unified milestone deliverable.
  - Compound milestone selector syntax (`ProjectCode:MilestoneTitle` or `ProjectCode:MilestoneId`) for precise cross-project targeting and filtering.
  - Embedded view and allow-list isolation: Out-of-scope tickets in a milestone render as masked placeholders when viewed in embedded host applications or restricted agent scopes.
  - Dedicated CLI commands: `ese milestone list`, `ese milestone get`, `ese milestone create`, `ese milestone update`, `ese milestone delete`.
  - Dedicated MCP tools: `esedre_list_milestones`, `esedre_get_milestone`, `esedre_create_milestone`, `esedre_update_milestone`.
  - Web UI: Milestones view with real-time completion progress bars, umbrella feature flag status, and assigned ticket chips.
- **Cross-Project Ticket Linking & Dependencies**:
  - Support bi-directional linked issues across tickets in the same project or across different projects (e.g. `Profe-136` relates to `Lab151-1`).
  - Standard relations with inverse pairs: `relates-to` <-> `relates-to` (symmetric), `blocks` <-> `blocked-by` (inverse), `parent-of` <-> `child-of` (inverse), and `duplicates` <-> `duplicated-by` (inverse).
  - Cycle detection preventing circular dependencies on `blocks` and `parent-of` trees.
  - Automatic blocker detection (`isBlocked: true`) on tickets with uncompleted blockers.
  - Agent Project Allow-List isolation: Redacts target metadata to `[Restricted Project]` when target project is outside `allowedProjects`.
  - CLI commands: `ese link <sourceId> <relation> <targetId>` and `ese unlink <sourceId> <targetId>`, plus `--blocked` and `--linked-to <ticketKey>` query filters for `ese list`.
  - MCP tools: `esedre_link_ticket` and `esedre_unlink_ticket`, with `isBlocked` and `linkedTo` filter arguments on `esedre_list_tickets`.
  - Web UI: Standalone `LinkTicketModal`, Sub-tab 5: "Links" with relation badges and unlink actions, and `Blocked` warning pill in ticket headers.
- **Project Settings & Code Rename Engine**:
  - CLI commands: `ese rename-project <oldCode> <newCode> [--name "<name>"]` and `ese project set <code> [--name "<name>"]`.
  - Web UI: Project settings modal supporting live display name and code updates with automatic link and ticket migration.
- **Table of Contents Alignment & Layout Stability**:
  - Web UI: Fixed-width ticket numbering eliminating zig-zag alignment in All Projects view, expanded title area, and static Type and Status pills at the far right.

### Fixed
- **Windows CMD Batch Label Search Bug (`ese.cmd` / `esedre.cmd`)**:
  - Refactored `WRAPPER_CMD` to dispatch through a `:run` subroutine and return via `goto :eof`, eliminating user-defined `:done` labels entirely.
  - Resolved `cmd.exe` error `'The system cannot find the batch label specified - done'` caused when nested `call` invocations corrupted parent label search contexts.
  - Added direct in-repo (`..\dist\esedre.mjs`) and local `node_modules` detection to invoke Node directly without batch hopping.

### Security
- **API Server Hardening**:
  - Added 10MB payload ceiling to `readJsonBody` to prevent runaway memory allocation.
  - Added `x-esedre-allowed-projects` to CORS preflight `Access-Control-Allow-Headers` response for cross-origin browser requests.
  - Cleaned developer machine paths from staging tunnel configurations.

## [0.1.12] - 2026-09-26

### Fixed
- **UTF-8 En-Dash Mojibake Normalization**: Added `normalizeDashesAndMojibake` and `normalizeTicketFields` to transparently sanitize Windows-1252 mojibake (`â€“`), double-encoded UTF-8, and non-ASCII Unicode dashes (`\u2013`, `\u2014`, `\u2015`, `\u2012`, `\u2212`) into clean standard ASCII hyphens (`-`) across CLI tables, JSON projections, storage reads, and ticket mutations.

## [0.1.11] - 2026-09-26

### Fixed
- **Prevent Project Query Leak in Embedded Mode**: Guarded `window.history.replaceState` behind `!isEmbedded` in `PlannedWorkView` when switching project filters, added an explicit `isEmbedded` prop to `PlannedWorkViewProps`, and introduced `detectIsEmbedded` and `updateProjectUrlSearchParam` helpers to ensure embedded planners never mutate the host window's URL search parameters.
- **Published Version Collision Guard**: Added upfront registry version pre-check to `scripts/publish.js` to immediately detect and reject attempts to republish already-published versions before running the full build/test lifecycle.

## [0.1.10] - 2026-09-26

### Added
- **Single-Step Ticket Creation (`--detail` & `--file`)**: `ese create` accepts `--detail "<md>"` and `--file <path>` to populate `detail.md` specifications during ticket creation without requiring a secondary `ese plan` call.
- **MCP `esedre_create_ticket` Specification Markdown**: Added optional `detail` parameter to the MCP create tool for agents to mint tickets with full specifications in a single turn.
- **`ese refresh` CLI Alias**: Added `refresh` as a direct alias for `ese snapshot` to regenerate the `.esedre/snapshot.json` projection.

### Fixed
- **Windows CMD Batch Label Syntax Error**: Refactored `WRAPPER_CMD` (`ese.cmd` / `esedre.cmd`) to eliminate parenthesized `if (...)` blocks around `goto` statements, converted jump points to top-level labels, and prefixed all batch script invocations with `call` to prevent `'The system cannot find the batch label specified - done'` crashes on Windows.
- **PowerShell Console Stream UTF-8 Encoding**: Enforced `[Console]::OutputEncoding`, `[Console]::InputEncoding`, and `$OutputEncoding = UTF-8` in `ese.ps1` to prevent Unicode characters (en-dashes, quotes) from rendering as mojibake.
- **Structured JSON Output for `ese plan --json`**: Corrected `ese plan <id> --json` to emit a machine-readable JSON payload (`{ success, ticketId, project, planMarkdown, sha1 }`) instead of ANSI terminal text.

## [0.1.9] - 2026-09-25

### Added
- **Smart npm Publish Lifecycle Wrapper (`npm run pub`)**: Upfront authentication pre-check (`npm whoami`) with automatic interactive login before compilation, executing full prepublish test/lint/build lifecycle.
- **Multi-Layer Zero-Crawl Protection**: Edge and Vite middleware security preventing search spiders and AI crawler cataloging on development Cloudflare tunnels.
- **Canonical Apex Ecosystem Links**: Standardized all portfolio ecosystem references to canonical apex `https://arwam.com`.

## [0.1.8] - 2026-09-11

### Added
- **Dynamic Configuration & Manifest Reloading**: 3-second TTL polling (`ensureFreshConfig`) reloading external hubs and manifests in real time without daemon restarts.

### Changed
- **Gateway Server Portfolio Decoupling**: Background daemon and gateway cluster (`ese start`) serve unconstrained portfolio views across all registered data hubs regardless of which workspace directory the server was launched from.
- **Slug Normalization**: Removed redundant `slug` field from `ProjectDescriptor`, manifests, and storage adapters in favor of canonical case-remembering `code`.

## [0.1.7] - 2026-09-11

### Added
- **Case-Remembering Project Resolution**: Preserves canonical casing for project codes up to 8 characters on disk and manifests while supporting case-insensitive lookups across CLI, MCP, and REST endpoints.
- **Workspaceless & Multi-Hub Project Init**: `ese init --project <Code> [--hub <name|path>]` creates projects directly in configured hubs without overwriting existing workspace configurations.

## [0.1.6] - 2026-09-10

### Added
- **Multi-Manifest Detection in `ese init`**: Auto-detects project codes and names from `Cargo.toml`, `pyproject.toml`, `settings.gradle.kts`, `app/build.gradle.kts`, and `go.mod`.
- **Global Port Settings**: Centralized port configuration in `~/.esedre/config.json` with CLI overrides and workspace inheritance.
- **Agent Project Allow-List Isolation**: Multi-tenant workspace scoping strictly limiting CLI and MCP access to declared `allowedProjects`.

## [0.1.5] - 2026-09-09

### Added
- **Interactive Web UI Assets & Previews**: Standalone React 19 web dashboard assets, dark and light preview cards, and documentation guides.

## [0.1.4] - 2026-09-08

### Added
- **MPL-2.0 License Transition**: Open source licensing under Mozilla Public License 2.0.
- **LLM Agent Long-Term Grounding Mission**: Formalized ground-truth architecture providing persistent context across compaction events.

## [0.1.1] - 2026-09-08

### Added
- **Project Onboarding & Configuration Tools**: Initial interactive setup via `ese configure` and `ese init`.

## [0.1.0] - 2026-09-08

### Added
- Initial release of the Esedre ticketing engine, CLI (`ese` / `esedre`), background daemon, and Model Context Protocol (MCP) server.
