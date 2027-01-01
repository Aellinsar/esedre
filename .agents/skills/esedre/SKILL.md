---
name: esedre
description: Tooling and workflow reference for interacting with the Esedre developer ticketing and roadmap system. Use this skill whenever inspecting planned work, viewing ticket specs, updating implementation plans, or posting developer notes.
---

# Esedre Planning & Roadmap Workflow

Esedre is the developer ticketing and LLM coding partner coordination platform. Interact with tickets for this workspace via the local snapshot (`.esedre/snapshot.json`), Esedre MCP tools (`esedre_*`), in-repo shell wrappers in `.esedre/` (`.esedre/ese` on POSIX/macOS/Linux/Git Bash, or `.\.esedre\ese.cmd` on Windows PowerShell/CMD), or the global `ese` CLI.

## 0. Authoritative Ingress Hierarchy & Zero-Latency Context (`.esedre/snapshot.json`)

All ticket discovery, inspection, and state management strictly follow this positive ingress hierarchy:

1. **Step 1 (Default for Read-Only Inspection) - Local Snapshot Projection**:
   Always read `.esedre/snapshot.json` in the workspace root first. It provides an immediate, zero-latency local index containing all active and completed tickets, summaries (for non-terminal tickets), links, plan presence (`hasPlan: boolean`), revision numbers, hashes (`sha1`), completion dates (`completedAt`), and staleness metrics (`daysSinceUpdate`). Full plan markdown (`planMarkdown`) and parsed specification arrays (`breakdown`, `technicalDetails`, `openQuestions`, `comments`) are intentionally omitted from the default snapshot to keep it compact; fetch them via `esedre_get_ticket` / `esedre_get_plan` (or pass `includePlans: true` / `--include-plans` when embedding plans).
2. **Step 2 (Dynamic Queries & State Mutations) - Esedre MCP Tools**:
   Use first-class MCP tools when active in the session (`esedre_list_tickets`, `esedre_get_ticket`, `esedre_get_plan`, `esedre_save_plan`, `esedre_update_ticket`, `esedre_move_ticket`, `esedre_claim_ticket`, `esedre_renew_lease`, `esedre_release_ticket`, `esedre_list_leases`, `esedre_add_comment`, `esedre_update_comment`, `esedre_delete_comment`, `esedre_snapshot`). Mutating MCP tools automatically refresh `.esedre/snapshot.json` across affected authorized workspaces and return `snapshotRefreshed: boolean` plus `refreshedProjects: string[]` (scoped to `allowedProjects`), so you do not need to call `esedre_snapshot` manually after normal writes.
3. **Step 3 (Terminal & Script Fallback) - In-Repo CLI Wrapper**:
   - **POSIX (macOS, Linux, Git Bash, WSL)**: `.esedre/ese <command>` (e.g. `.esedre/ese get`, `.esedre/ese plan`, `.esedre/ese update`, `.esedre/ese lease`, `.esedre/ese snapshot [--include-plans]`).
   - **Windows (PowerShell / CMD)**: `.\.esedre\ese.cmd <command>` or `.\.esedre\ese.ps1 <command>` (do not invoke the extensionless POSIX script `.esedre/ese` directly in PowerShell or `cmd.exe`, as Windows will fail or prompt to select an application to open the file).
4. **Storage Boundary**:
   All agent interactions with roadmap tickets flow through the workspace snapshot projection (`.esedre/snapshot.json`), Esedre MCP tools, or in-repo CLI wrappers.

## 1. Model Context Protocol (MCP) Tools

When Esedre MCP is active in your agent session (`.agents/mcp.json` or `.agents/mcp_config.json`), use these tools directly:

| Tool | Purpose | Key Arguments |
|---|---|---|
| `esedre_list_tickets` | List roadmap tickets with filters | `project` (e.g. `Core`, `Web`, `Esedre`, or `all`), `status`, `type`, `priority`, `milestone`, `release` (`"unreleased"`, `"none"`, `"released"`, or version tag e.g. `"v8.3.0"`/`"8.3.0"`), `featureFlag`, `leased`, `leasedBy`, `isBlocked`, `linkedTo`, `search`, `includePlan`, `compact`, `includeCompleted` |
| `esedre_get_ticket` | Full specification, summary, comments, links, lease, `hasPlan`, revision & sha1 (omits `planMarkdown` and `detail.raw` by default; use `esedre_get_plan` or `includePlan: true` for plans, and `detail.hasUnparsedMarkdown: true` hints code blocks/tables) | `ticketId` (numeric e.g. `12` or compound e.g. `Core-12`), `project`, `includePlan`, `includeRaw` |
| `esedre_get_plan` | Read active implementation plan markdown (preferred tool when inspecting a ticket plan) | `ticketId` (numeric or compound), `project` |
| `esedre_save_plan` | Save implementation plan markdown with OCC | `ticketId`, `planMarkdown`/`plan`/`content`, `lastHash` |
| `esedre_create_ticket` | Mint one or more tickets with auto sequential IDs (supports `tickets[]` atomic batch mode with single snapshot refresh, retro-ticketing `status`, and initial `comment`/`notes` at revision 1; omits `detail`, `comments`, and `planMarkdown` unless `includeDetails`/`includePlan`/`includeContent: true`) | `title` (max 48 chars) or `tickets[]`, `type`, `project`, `status`, `priority`, `milestone`, `release`, `featureFlag`, `effort`, `summary`, `detail`, `plan`, `comment`/`notes`, `branch`, `commit`/`commits`, `pr`/`prs`, `links` (`[{ relation, targetTicketId }]`), `includeDetails`, `includePlan`, `includeContent`, `includeRaw` |
| `esedre_update_ticket` | Update one or more tickets' attributes & Git provenance with OCC (pass `ticketIds[]` + optional `lastHashes` to apply shared fields atomically with one snapshot refresh and compact receipt; single-ticket mode also supports `title`, `summary`, `detail`, `plan`, and `lastHash`) | `ticketId`/`ticketIds`, `status`, `type`, `priority`, `milestone`, `release`, `title`, `summary`, `detail`, `detailMarkdown`, `plan`, `branch`, `commit`/`commits`, `unlinkCommit`, `pr`/`prs`, `unlinkPr`, `comment`, `links`, `complexity`, `effort`, `inDevelopment`, `featureFlag`, `lastHash`/`lastHashes`, `includePlan`, `includeDetails`, `includeContent`, `includeRaw` |
| `esedre_claim_ticket` | Claim an ephemeral TTL lease on one or more tickets (`In Development`, returns updated `sha1` & `revision`, preserves OCC `lastHash` continuity, adopts pre-claimed leases on matching same-host `sessionId`, and supports `ticketIds[]` atomic batch claiming with one snapshot refresh) | `ticketId`/`ticketIds`, `holder`/`workerId`, `agentType`/`system`, `sessionId`, `ttlMinutes`, `branch`, `force`, `project` |
| `esedre_renew_lease` | Extend one or more active ticket lease TTLs (supports `ticketIds[]` atomic batch renewal with one snapshot refresh; recognizes matching `holder` or same-host `sessionId` relay ownership) | `ticketId`/`ticketIds`, `holder`/`workerId`, `sessionId`, `system`, `ttlMinutes`, `force`, `project` |
| `esedre_release_ticket` | Release one or more ticket leases (supports `ticketIds[]` atomic batch release with one snapshot refresh; recognizes matching `holder` or same-host `sessionId`), retain lease `branch` on `Completed`, and optionally record `release` / commits / PRs | `ticketId`/`ticketIds`, `holder`/`workerId`, `sessionId`, `system`, `finalStatus`, `release`, `branch`, `commit`/`commits`, `pr`/`prs`, `notes`, `force`, `project` |
| `esedre_list_leases` | List all active unexpired ticket leases | `project` |
| `esedre_link_ticket` | Establish bi-directional ticket relationship(s) | `sourceTicketId`/`id`, `relation` (`relates-to` \| `blocks` \| `parent-of` \| `duplicates`), `targetTicketId`/`targetTicketIds`, `author` |
| `esedre_unlink_ticket` | Remove bi-directional ticket relationship(s) | `sourceTicketId`/`id`, `targetTicketId`/`targetTicketIds`, `relation` |
| `esedre_move_ticket` | Move ticket(s) to another project (clones spec/plan/notes/attachments & migrates links; marks original `Rejected` & unlinks source milestone) | `ticketId`/`ticketIds`, `targetProject`/`to`, `linkOriginal` (default `true`), `milestoneMode` (`clone` \| `select` \| `keep` \| `clear`), `milestone`, `force` |
| `esedre_list_milestones` | List project milestones and deliverables progress (`totalTickets`, `completedTickets`, `progressPercent`) | `project` |
| `esedre_get_milestone` | Get milestone specs, umbrella flag, and member tickets (pass `compact: true` to omit verbose summaries and `links[]`) | `milestoneId` (numeric or title), `project`, `compact`, `includeDetails`, `includeComments`, `includePlan`, `includeRaw` |
| `esedre_create_milestone` | Create a project milestone with optional umbrella flag | `title`, `project`, `featureFlag`, `status`, `targetDate`, `description` |
| `esedre_update_milestone` | Update milestone status, umbrella flag, or title | `milestoneId`, `project`, `title`, `featureFlag`, `status`, `targetDate`, `description` |
| `esedre_release_notes` | Read-only release rollup & grouped changelog compiler (omit `release`/`"all"` to list releases + `unreleasedCompletedCount`; pass `"unreleased"` or version tag for grouped notes with hydrated summaries) | `project`, `release`, `format` (`"json"` \| `"md"`), `includeCommits` |
| `esedre_cut_release` | Atomically stamp unreleased `Completed` tickets (or `ticketIds[]`/`branch` subset) into a release version and update `releases.json` | `version`, `project`, `ticketIds`, `branch`, `tag`, `notes`, `dryRun` |
| `esedre_add_comment` | Append developer or agent comment (auto-normalizes single-line escaped `\\n` line breaks) | `ticketId`, `text`/`content`/`comment`, `file`, `author` |
| `esedre_update_comment` | Edit an existing ticket comment by `commentId` | `ticketId`, `commentId`, `text`/`content`/`comment`, `file`, `author` |
| `esedre_delete_comment` | Delete an existing ticket comment by `commentId` | `ticketId`, `commentId` |
| `esedre_snapshot` | Regenerate `.esedre/snapshot.json` on disk (e.g. in secondary Git worktrees, after external hub pulls, or with plans) and return compact confirmation summary with `refreshedProjects[]` | `project` (optional, comma-separated, or `all`), `projects` (`string[]`), `includePlans` |

## 2. Core CLI Commands (Fallback via `run_command`)

Both `esedre` and `ese` work interchangeably. On POSIX shells use `.esedre/ese <command>`; on Windows PowerShell or CMD use `.\.esedre\ese.cmd <command>` (or `.\.esedre\ese.ps1 <command>`):

### List Tickets
```bash
.esedre/ese list [-p|--project <code|all>] [-s|--status <status>] [-t|--type <type>] [-P|--priority <priority>] [-m|--milestone <name|none>] [-R|--release <ver|unreleased|none|released>] [--flag <flag|none>] [--blocked] [--leased] [--leased-by <holder>] [--linked-to <ticketKey>] [-q|--search <q>] [--compact] [--include-completed | --no-include-completed] [--json]
```

### Read Ticket Details
```bash
.esedre/ese get <ticketId...> [--json]
```

### Read or Update Implementation Plans
```bash
.esedre/ese plan <ticketId> [--json]
.esedre/ese plan <ticketId> --file <planFilePath> [--json]
.esedre/ese plan <ticketId> --set "<markdownContent>" [--last-hash <hash>] [--json]
```

### Create a Ticket
```bash
.esedre/ese create --title "..." [-p|--project <code>] [-s|--status <status>] [-t|--type Feature] [-P|--priority High] [-m|--milestone <name>] [--flag <flag>] [--complexity Medium] [--effort "2.0 - 4.0 hours"] [--detail "<md>"] [--file <path>] [--comment "..."] [--branch <b>] [--commit <sha|HEAD|url>] [--pr <n|url>] [--link <relation>:<targetId>] [--json]
```

### Update Ticket Status & Attributes
```bash
.esedre/ese update <ticketId> --status "In Development" [--json]
.esedre/ese update <ticketId> --status "Completed" [--json]
.esedre/ese update <ticketId> --type Feature -P High --complexity Medium --effort "2.0 - 4.0 hours" [--json]
.esedre/ese update <ticketId> -P none           # Clears priority
.esedre/ese update <ticketId> -m "Release 1.0"  # Links ticket to milestone (inherits umbrella feature flag)
.esedre/ese update <ticketId> -m none           # Unlinks ticket from milestone
.esedre/ese update <ticketId> --summary "Concise summary"   # Updates ticket summary section
.esedre/ese update <ticketId> --detail "<markdownContent>"  # Updates specification markdown
.esedre/ese update <ticketId> --file <detailFilePath>       # Overwrites specification from file
.esedre/ese update <ticketId> --status "Completed" --commit HEAD --pr 42 --comment "Verified." [--json]
.esedre/ese update <ticketId> --branch feature/my-work --unlink-commit <sha|all> --unlink-pr <n|all> [--json]
.esedre/ese update <ticketId1> <ticketId2...> --branch main --commit HEAD --status "Completed" [--json]  # Batch update with single snapshot refresh
```

### Ticket Specification (`detail.md`) Sections
When authoring or updating a ticket's `detail.md` (via `--detail`, `--file`, or `esedre_update_ticket`), the specification parser and UI recognize both `##` and `###` headings (and preserve custom headings such as `## Problem`, `## Proposed Solution`, or `## Acceptance Criteria` in `detail.breakdown`):
- `### Summary`: Concise overview of the problem or feature (projected into `.esedre/snapshot.json` for non-terminal tickets).
- `### Feature Breakdown` (or aliases `### Task Breakdown`, `### Fix Breakdown`, `### Implementation Breakdown`): Numbered or bulleted deliverables and fix steps (indented sub-bullets are preserved under their parent item). Use `### Fix Breakdown` or `### Task Breakdown` naturally for `Bug` and `Tools` tickets.
- `### Technical Details` (or `### Technical Details & Architecture`): Bold-keyed architectural notes (e.g. `- **Architecture**: ...`, `- **Key Modules**: ...`, `- **Root Cause**: ...`, `- **Technical Detail**: ...`).
- `### Open Questions` (or `### Open Questions & Decisions`): Unresolved design questions (`- **QuestionId**: Question text?`), which populate `detail.openQuestions[]` in `esedre_get_ticket` / `ese get`.

### Ticket Leases (`ese lease`)
```bash
.esedre/ese lease claim <ticketId...> [--worker-id <id>] [--session-id <id>] [--system <name>] [--ttl <minutes>] [--branch <branch>] [--force] [--json]
.esedre/ese lease renew <ticketId...> [--worker-id <id>] [--session-id <id>] [--system <name>] [--ttl <minutes>] [--force] [--json]
.esedre/ese lease release <ticketId...> [--worker-id <id>] [--session-id <id>] [--system <name>] [--status <Completed|Planned>] [--release <ver>] [--commit <sha|HEAD|url>] [--pr <n|url>] [--notes "..."] [--force] [--json]
.esedre/ese lease list [-p|--project <code|all>] [--json]
# Top-level aliases (also support multiple ticket IDs): ese claim, ese renew, ese release, ese leases
```

### Append, Edit, or Delete Comments
```bash
.esedre/ese comment <ticketId> "Verified implementation." --author "Agent" [--json]
.esedre/ese comment <ticketId> --file <commentFilePath> --author "Agent" [--json]
.esedre/ese comment <ticketId> --text "Verified implementation." --author "Agent" [--json]
.esedre/ese comment edit <ticketId> <commentId> "Updated verification note." [--json]
.esedre/ese comment delete <ticketId> <commentId> [--json]
```

### Link, Unlink, or Move Tickets
```bash
.esedre/ese link <sourceId> <relation> <targetId...> [--author "..."] [--json]
.esedre/ese unlink <sourceId> <targetId...> [--relation <relation>] [--json]
.esedre/ese move <ticketId...> --to <project> [--link | --no-link] [--milestone-mode <clone|select|keep|clear>] [-m <milestone|none>] [--json]
# Supported relations: relates-to, blocks, parent-of, duplicates
# Inverse reciprocal links are automatically synchronized.
```

### Manage Milestones & Umbrella Feature Flags
```bash
.esedre/ese milestone list [-p|--project <code>] [--json]
.esedre/ese milestone get <id|title> [-p|--project <code>] [--compact] [--include-details] [--include-comments] [--include-plan] [--include-raw] [--json]
.esedre/ese milestone create --title "..." [-p|--project <code>] [--flag <flag>] [--status <status>] [--target-date <YYYY-MM-DD>] [--description "..."] [--json]
.esedre/ese milestone update <id|title> [-p|--project <code>] [--title "..."] [--flag <flag|none>] [--status <status>] [--target-date <YYYY-MM-DD>] [--description "..."] [--json]
.esedre/ese milestone delete <id|title> [-p|--project <code>] [--json]
```

### Manage Releases & Unreleased Rollups
```bash
.esedre/ese release list [-p|--project <code>] [--json]
.esedre/ese release notes [unreleased|<version>] [-p|--project <code>] [--format <md|json>] [--json]
.esedre/ese release cut <version> [-p|--project <code>] [--tickets <id,...>] [--branch <b>] [--tag <tag>] [--notes "..."] [--dry-run] [--json]
```

### Regenerate Snapshot
```bash
# Returns compact confirmation receipt in --json mode; pass --full to stream the full ProjectSnapshot payload
.esedre/ese snapshot [-p|--project <code|c1,c2|all>] [--projects <c1,c2>] [-a|--all] [--include-plans] [--full] [--json]
.esedre/ese refresh [-p|--project <code|c1,c2|all>] [--projects <c1,c2>] [-a|--all] [--include-plans] [--full] [--json]
```
Each Git checkout or secondary `git worktree` maintains its own `.gitignored` `.esedre/snapshot.json`. Fresh checkouts and worktrees hydrate lazily on the first MCP read (`ensureProjectSnapshotsIfMissing`); when switching into an existing secondary worktree or after pulling external data hub commits, run `esedre_snapshot` (or `.esedre/ese snapshot`) to refresh that checkout on demand.

### Server Lifecycle & Daemon Management
```bash
# Start background server daemon on port 5674 (default)
.esedre/ese start [--port 5674] [--quiet] [--json]

# Run foreground gateway server directly (Ctrl+C to stop)
.esedre/ese start -f [--port 5674]

# Check daemon health and diagnostics
.esedre/ese status [--port 5674] [--json]

# View recent daemon activity logs
.esedre/ese logs [--port 5674] [--lines <n>]

# Stop background server daemon
.esedre/ese stop [--port 5674] [--quiet] [--json]

# Synchronize dedicated Esedre data hub locally (--commit-only) or with Git remote
.esedre/ese sync [--status] [--commit-only] [--pull] [--push] [--all] [--json]
```

## 3. Embedded View & Theme Token Contract

When embedding `<PlannedWorkView />` inside a host app (e.g. `PlannedWorkModal.tsx`):

### Zero-Effort Drop-in (Default Fallback)
`PlannedWorkView` incorporates an internal CSS fallback bridge (`.esedre-host-bridge` / `.esedre-theme-root` with `ESEDRE_THEME_FALLBACK_CSS`).
If an embedding application supplies **zero CSS variables**, the component automatically falls back to clean, high-contrast light or dark themes matching the user's OS preference (`prefers-color-scheme: dark`) or host `.dark` / `[data-theme="night"]` classes.

### Theme Token Customization
If the host application declares any or all of the 12 core design tokens on `:root` or an ancestor container, `PlannedWorkView` automatically adopts them:
- **Surface**: `--bg-surface`, `--bg-surface-elevated`, `--bg-input`
- **Borders**: `--border-subtle`, `--border-strong`, `--border-accent`
- **Text**: `--text-primary`, `--text-secondary`, `--text-muted`
- **Accent**: `--accent-primary`, `--accent-bg-subtle`, `--accent-border-subtle`

## 4. Safety & Invariants
- **Always use `--json`** for CLI programmatic inspection.
- **Optimistic Concurrency**: Writes support `--last-hash <hash>` to prevent overwriting concurrent updates.
- **Ticket Leases (`ese lease`)**: Claim a lease (`ese lease claim <id>` or `esedre_claim_ticket`) when starting active work so concurrent agent sessions or subagents do not collide on the same ticket, and release it (`ese lease release <id>`) upon completion.
- **Universal Type Naming**: Always use `type` (`Feature`, `Platform`, `Tools`, `Idea`, `Bug`). The legacy name `category` is deprecated.
- **Ticket Priority**: The `priority` field is optional (`Critical`, `High`, `Medium`, `Low`, or unset/null). Backwards compatible with legacy tickets lacking a priority field. To clear via CLI use `-P none` or `--priority none` (in code/MCP, pass `null` or `'none'`).
- **Milestones & Umbrella Feature Flags**: Milestones group tickets into deliverables with completion metrics. Milestones can declare an optional umbrella feature flag which member tickets inherit automatically. Unlinking a ticket (`-m none`) removes inherited flags.
- **Compound IDs for Multi-Project Portfolios**: In `project=all`, ticket IDs are `${projectCode}-${id}` (e.g. `Core-1`, `Esedre-1`). DOM anchors strictly use `feature-card-${projectCode}-${id}`.
- **Never delete tickets** directly via filesystem.
- **Workspace Scoping**: An LLM coding partner operates strictly within the authorized project scope declared in the local repository configuration. Central repository linking and system-level configuration are managed separately; focus roadmap work, implementation plans, and verification notes on this project.
- **Secret Developer Hash Route (`#/planner`, `#/plan`, `#planner`, `#plan`)**:
  - In web applications embedding Esedre (such as your host web app), `#/planner` and `#/plan` serve as direct secret developer entry routes.
  - **SEO Invariant**: These developer routes are private and MUST NEVER be exposed in `sitemap.xml`, `robots.txt`, `llms.txt`, or public navigation links.
  - The URL hash is preserved across hard page refreshes (F5) without falling back to `#/chat` or other views.
