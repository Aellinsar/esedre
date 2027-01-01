# 🏛️ Esedre (`/eh-ˈseh-dreh/`)

<p align="center">
  <img src="https://cdn.jsdelivr.net/npm/esedre/docs/assets/esedre-hero.png" alt="Esedre: The Classical Council Forum for Developers & LLM Agents" width="100%" />
</p>

> **The open developer roadmap and ticketing engine engineered to provide long-term grounding for LLM agent context, powered by a fast CLI, local Web UI, and Model Context Protocol (MCP) server.**

[![License: MPL 2.0](https://img.shields.io/badge/License-MPL_2.0-blue.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/Tests-100%25%20Passing-emerald.svg)](tests/)
[![Website: esedre.com](https://img.shields.io/badge/Website-esedre.com-indigo.svg)](https://esedre.com)
[![Ecosystem: arwam.com](https://img.shields.io/badge/Ecosystem-arwam.com-cyan.svg)](https://arwam.com)

---

## 🌟 Overview

**Esedre** (with short CLI alias **`ese`**) is an open-source developer planning engine backed by plain text files (Markdown & JSON) that are easily version-controlled in git. Designed from the ground up for software engineers and autonomous LLM coding agents (such as Google Antigravity, Claude Code, and Cursor) to coordinate together, Esedre solves the single biggest bottleneck in LLM-assisted development: **agent context drift and session amnesia**.

<p align="center">
  <img src="https://cdn.jsdelivr.net/npm/esedre/docs/assets/esedre-dashboard-light.png" alt="Esedre Web Dashboard (Light Theme)" width="100%" />
</p>

### ⚓ Core Pillar: Long-Term Grounding for LLM Agent Context

LLM coding agents possess extraordinary implementation speed, but face a fundamental architectural ceiling: **context windows fill up, compact, and reset between turns and sessions**. External issue trackers live in distant web silos that agents cannot inspect reliably or locally without API keys and network overhead. Over multi-turn pair programming sessions, models lose track of architectural intent, past verification history, and upcoming milestones.

**Esedre's core feature is providing persistent, authoritative long-term grounding to LLM agent context:**

* **Git-Backed Ground Truth**: Tickets, feature breakdowns, architecture plans, and verification comments reside right alongside source code in git. They branch, merge, and stay synchronized with the codebase.
* **First-Class MCP Integration**: Through the official Model Context Protocol, LLM agents query roadmap priorities (`esedre_list_tickets`), inspect deep specifications (`esedre_get_ticket`), and update plans (`esedre_save_plan`) in real time.
* **Cross-Session Memory & Grounding**: When an LLM agent begins a new turn, recovers from a context compaction, or transitions across developer handoffs, Esedre grounds the model to concrete technical specifications, constraints, and upcoming milestones: preventing drift and hallucinated direction.
* **Optimistic Concurrency Protection**: Multi-agent pair-programming remains safe through SHA-1 content hash versioning, ensuring concurrent agents or developers never silently overwrite each other's work.

### ⚡ Key Capabilities

1. **Long-Term LLM Agent Grounding**: The primary architectural foundation: anchoring LLM agents to persistent project memory, architectural plans, and git-backed roadmap milestones across multi-turn sessions and context compactions.
2. **CLI Commands (`esedre` / `ese`)**: List, query, plan, create, update, link, and move tickets via simple terminal commands with human-readable colored tables or compact machine-readable `--json` output.
3. **Model Context Protocol (MCP) Server**: Full JSON-RPC 2.0 stdio server implementing the official MCP specification (`2024-11-05`), exposing 21 first-class roadmap, lease, milestone, provenance, and snapshot tools plus URI resources.
4. **Agent Project Allow-List (Multi-Project Isolation)**: Informs each LLM agent only of the projects it is authorized to access (including an Antigravity `PreToolUse` isolation hook and host-path redaction), keeping unrelated project tickets, specifications, and plans isolated.
5. **Optimistic Concurrency Control & Ticket Leases (`ese lease`)**: SHA-1 content hashing and ephemeral TTL-backed ticket leases (`lease.json`) prevent concurrent LLM agents, subagents, or multi-machine sessions from colliding or overwriting edits.
6. **Git Commit, Pull Request & Branch Provenance**: Attach branches, commit SHAs (`HEAD` auto-resolved), and pull requests directly to tickets across CLI, MCP, `.esedre/snapshot.json`, and the Web UI.
7. **Automatic Data Hub Git Sync & Remote Server Host**: Opt-in background auto-commit/push (`ese sync`) for dedicated `esedre-data` hubs with cross-process working-tree locks, plus client-server HTTP federation (`HttpStorageAdapter`) for secondary laptops without local hub clones.
8. **Local Web Dashboard & Embeddable Component**: Run a visual dashboard with `ese start` to manage tickets in your browser, or embed `<esedre-planner>` into any web app without adding UI framework dependencies to your project.
9. **Project Milestones, Umbrella Flags & Cross-Project Ticket Moves**: Group tickets into release deliverables with umbrella feature flag propagation, and move tickets cleanly across projects (`ese move`) while migrating links and preserving history.

---

## 🏛️ About the Name

### Origin

**Esedre** derives from classical Latin *exedra* (plural *esedre*), the semicircular architectural council pavilions where ancient architects, master builders, and planners gathered to debate designs, draft blueprints, and coordinate construction. That classical forum mirrors Esedre's mission: a structured, open workspace where developers and LLM coding partners collaborate to scope work, align on plans, and ship software.

### Pronunciation Guide

Esedre is pronounced **`eh-SEH-dreh`** (phonetically: **`/ɛˈsɛ.drɛ/`**).

* Short CLI alias: **`ese`** (pronounced **`/ˈɛ.sɛ/`**).

---

## 🚀 Quick Start

### 1. Installation

```bash
# Global CLI installation (recommended)
npm install -g esedre

# Or run instantly without global installation via npx
npx esedre init
```

### 2. Initialize Your Project

Run `ese init` inside any project repository. It automatically configures `.esedre/esedre.json`, plants in-repo shell wrappers (`.esedre/ese`), configures MCP for LLM agents, and generates your initial snapshot:

```bash
ese init

# Or non-interactive with custom project code and display name:
ese init --project MYAPP --name "My App" -y
```

### 3. Start the Web UI & Server

```bash
# Start background server daemon on port 5674
ese start

# Open dashboard: http://localhost:5674/app
```

The server launches with unconstrained portfolio visibility across all registered data hubs and projects, allowing the main Esedre Web UI (as opposed to embedded component and LLM agent project-scoped behavior) to manage them seamlessly. Incoming agent requests enforce project scoping dynamically via the `x-esedre-allowed-projects` header or `?allowedProjects=...` query parameter.

### 4. Create Your First Ticket

```bash
ese create --title "Build authentication flow" --type Feature --priority High
ese list
ese get 1
```

> **Multi-Project Tip**: Passing `"allowedProjects": ["*"]` in `.esedre/esedre.json` authorizes access to all registered projects in the workspace.

---

## 💻 CLI Commands

Both `esedre` and `ese` can be used interchangeably. Commands are structured into semantic categories:

### Roadmap Commands (Pair Programming & LLM Agents)

Core day-to-day workflow commands for scoping, viewing, planning, and verifying tickets:

| Command | Usage | Description |
|---|---|---|
| `list` | `ese list [-p\|--project <code\|all>] [-s\|--status <status>] [-t\|--type <type>] [-P\|--priority <priority>] [-m\|--milestone <name\|none>] [--flag <flag\|none>] [--blocked] [--leased] [--leased-by <holder>] [--linked-to <key>] [--compact] [--include-completed \| --no-include-completed] [--json]` | List roadmap tickets with optional filters. Defaults to the active project. |
| `get` | `ese get <id...> [--json]` | View ticket specifications, feature/task/fix breakdown, comments, links, active lease, and SHA-1 hash for one or more tickets. |
| `plan` | `ese plan <id> [--set "<markdown\|none>"] [--file <path>] [--last-hash <h>]` | Read, update, or clear the active implementation plan markdown. |
| `create` | `ese create --title "..." [-p\|--project <code>] [-s\|--status <status>] [-t\|--type <type>] [-P\|--priority <priority>] [-m\|--milestone <name>] [--flag <flag>] [--detail "<md>"] [--file <path>] [--plan "<md>"] [--plan-file <path>] [--comment "..."] [--branch <b>] [--commit <sha\|HEAD\|url>] [--pr <n\|url>] [--link <rel>:<targetId>]` | Create a new ticket with auto-sequential ID, optional initial status (`Completed` stamps `completedAt` at revision 1), initial comment/notes, priority, milestone, feature flag, specification markdown, implementation plan, Git provenance (`--branch`, `--commit`, `--pr`), and atomic initial links (`--link` repeatable). Title strictly capped at 48 chars. |
| `update` | `ese update <id...> [-s\|--status <status>] [-t\|--type <type>] [-P\|--priority <priority\|none>] [-m\|--milestone <name\|none>] [--flag <flag\|none>] [--title "..."] [--summary "..."] [--detail "<md>"] [--file <path>] [--plan "<md>"] [--plan-file <path>] [--branch <b\|none>] [--commit <sha\|HEAD\|url>] [--unlink-commit <sha\|all>] [--pr <n\|url>] [--unlink-pr <n\|all>] [--comment "..."] [--link <rel>:<targetId>] [--last-hash <h>] [--include-content]` | Update one or more tickets' shared status, type, priority, milestone, feature flag, Git provenance, comment, or links atomically with a single snapshot refresh (single-ticket mode also supports title, summary, specification detail, implementation plan, and `--last-hash` OCC). |
| `lease` | `ese lease [claim\|renew\|release\|list] [args...]` | Claim, renew, release (retaining `lease.branch` on `Completed` and optionally recording `--commit` / `--pr`), or list TTL-backed advisory ticket leases (aliases: `ese claim`, `ese renew`, `ese release`, `ese leases`). |
| `link` | `ese link <sourceId> <relation> <targetId...> [--author "..."]` | Establish bi-directional links between a source ticket and one or more target tickets (`relates-to`, `blocks`, `parent-of`, `duplicates`). |
| `unlink` | `ese unlink <sourceId> <targetId...> [--relation <relation>]` | Remove bi-directional links between a source ticket and one or more target tickets. |
| `move` | `ese move <id...> --to <project> [--link \| --no-link] [--milestone-mode <clone\|select\|keep\|clear>] [--clone-milestone] [-m <milestone\|none>] [--force] [--json]` | Move one or more tickets to another project (`ese move <id...> <targetProject>` shorthand supported): clones spec, plan, comments, answers, inline comments, attachments, and Git provenance into the target project, migrates blocker links, and marks the original `Rejected` (auto-unlinking it from its source milestone). |
| `milestone` | `ese milestone [list\|get\|create\|update\|delete] [args...] [--compact] [--include-details] [--include-comments] [--include-plan] [--include-raw]` | Manage project milestones and umbrella feature flags with deliverables tracking (`milestone get` supports `--compact` to omit verbose summaries and `links[]` arrays). |
| `comment` | `ese comment [<id> ["<text>"] \| edit <id> <commentId> "<text>" \| delete <id> <commentId>] [--file <path>] [--text\|--content "..."] [--author "..."]` | Append, edit, or delete a developer or LLM agent note in ticket history. |
| `snapshot`, `refresh` | `ese snapshot [-p\|--project <code\|c1,c2\|all>] [--projects <c1,c2>] [-a\|--all] [--include-plans] [--full] [--json]` | Generate or refresh projection `.esedre/snapshot.json` (`totalTickets`, `lastTicketId`, `activeLeases`, `tickets` with `hasPlan: boolean`) for one, multiple, or all authorized projects (`--json` returns a compact receipt with `refreshedProjects[]`; pass `--full` for full payload). |
| `projects` | `ese projects [--json]` | List registered projects within authorized scope. |

### Service Daemon Commands

Manage the local web dashboard and API server:

| Command | Usage | Description |
|---|---|---|
| `start` | `ese start [--port <n>] [--foreground \| -f]` | Start the Esedre background server daemon (or foreground with `-f`; unpinned internal UI/API ports fall back automatically to ephemeral loopback ports if `+1`/`+2` are occupied). |
| `stop` | `ese stop [--port <n>]` | Stop the running Esedre background server daemon. |
| `status` | `ese status [--port <n>] [--host <url>]` | Check health, uptime, and diagnostics of the running local or remote server. |
| `logs` | `ese logs [--port <n>] [--lines <n>]` | Tail recent server output logs. |
| `sync` | `ese sync [--status \| -s] [--commit-only] [--pull \| --no-pull] [--push \| --no-push] [--commit \| --no-commit] [--all] [--hub <path>] [--json]` | Synchronize configured Esedre data hub repository (`esedre-data`) locally (`--commit-only`) or with its Git remote. |
| `mcp` | `ese mcp` | Launch the Model Context Protocol stdio server for LLM agents. |

### Developer Administration (Human Machine Setup)

Commands for repository onboarding, central machine linking, and maintenance:

| Command | Usage | Description |
|---|---|---|
| `init` | `ese init [<path>] [--project <code>] [--name <name>] [--hub <name\|path>] [-y]` | Bring a project repository online, bootstrap a dedicated data hub (`--hub`), or create a project directly in a data hub (`--project <code>`). |
| `configure` | `ese configure [add <path> \| remove <code\|path> \| set <k> <v> \| get <k>]` | Inspect or mutate central configuration (`~/.esedre/config.json`). Link external project repositories, data hubs, or remote server hosts (`server.host`, `remotes.<Code>`). |
| `rename-project` | `ese rename-project <oldCode> <newCode> [--name "<name>"]` | Rename a project code across directory storage paths, manifests, and tickets. |
| `project set` | `ese project set <code> [--name "<name>"] [--desc "<text>"] [--repo <url\|none>]` | Update metadata for an existing project (display name, description, or repository web URL `repoUrl` for commit/PR links). |
| `upgrade` | `ese upgrade [<path>] [-p\|--project <code>] [--all \| -a] [--force \| -f]` | Upgrade workspace configuration schema, project data schema versions (`project.json` and ticket `meta.json` with atomic backups in `~/.esedre/backups/`), in-repo wrappers, workspace MCP configs, and agent skills across current, target project, or all registered workspaces, with automatic `~/.esedre/config.json` registration and 24 KB rule size checks. |

> **Human vs LLM Agent Workflows**: Developer Administration commands (`init`, `configure`, `upgrade`) manage system-level repository linking and central machine configuration. They are intended for human developers during initial setup. Autonomous LLM coding partners operate within the authorized workspace scope using Roadmap and Service Daemon commands (`list`, `get`, `plan`, `create`, `update`, `lease`, `comment`, `snapshot`, `start`, `status`).

#### Linking External Repositories vs Data Hub Projects

Esedre cleanly separates external repository linking from centralized data hub projects:
* **Link Existing Repositories (`ese configure add <repoPath>`)**: Registers an external code repository in your central `projects` map (`~/.esedre/config.json`) for federated multi-repo workflows.
* **Create Data Hub Projects (`ese init --project <code> [--name "<name>"] [--hub <hub>]`)**: Registers a non-development or standalone project directly inside your configured ticket data hub (`dataDir`). When multiple data hubs exist, pass `--hub <name|path>` to disambiguate.

#### Central Configuration & Hoisted Data Directories

Esedre employs a two-tier configuration model that cleanly isolates machine-specific paths from project repositories:
* **Central Machine Configuration (`~/.esedre/config.json`)**: Configured via `ese configure`, this file holds user-level settings for your machine: registered ticket data hubs (`dataDir`, such as `../esedre-data`), linked external repository paths (`projects`), and the default server port.
* **Workspace Repository Configuration (`.esedre/esedre.json`)**: Project code repositories only need a lightweight descriptor declaring their `projectCode` and authorized `allowedProjects` scope.
* **Smart Data Hub Inheritance**: When `dataDir` is omitted from `.esedre/esedre.json`, Esedre automatically checks if your central data hub in `~/.esedre/config.json` contains the project. If found, it inherits the hub path seamlessly. Different developers collaborating on the same codebase can maintain their ticket hubs in different filesystem locations without committing machine-specific relative paths to version control.
* **Scoped Repository Mapping Inheritance**: Both `ese init` and `ese upgrade` automatically register project repositories in `~/.esedre/config.json`'s `projects` map using canonical `projectCode` casing. At runtime, workspaces inherit only `allowedProjects`-authorized repository paths from `~/.esedre/config.json` (allowing `ese lease claim`, `ese snapshot --project <Code>`, and MCP snapshot refreshes to locate authorized sibling git repositories without manual path duplication), while keeping unauthorized repositories unmapped and isolated.
* **Subdirectory Guard in `ese init`**: Initializing a repository via `ese init` does not write `dataDir` to `.esedre/esedre.json` when the configured data hub is located outside the repository. A `dataDir` property is only written to `.esedre/esedre.json` if `dataDir` is a subdirectory within the project's repository (such as a monorepo subfolder or in-repo ticket directory), or if explicitly specified via `--data-dir`.
* **Local In-Repo Overrides**: If a repository explicitly specifies `dataDir` in its `.esedre/esedre.json`, the local configuration takes full precedence, ensuring standalone in-repo ticket stores remain completely independent.

#### Remote Server Host & Multi-Machine LAN Workflows (`HttpStorageAdapter`)

You can run the Esedre daemon (`ese start`) on a central desktop or intranet host and connect secondary machines (such as a laptop) over HTTP without cloning `esedre-data` onto client machines:

```bash
# Point a client machine's CLI and MCP server at a remote Esedre daemon
ese configure set server.host http://192.168.1.50:5674

# Optional: map a specific project code to a dedicated remote host
ese configure set remotes.Work http://intranet.example.com:5674

# Verify remote daemon health, version, uptime, and projects
ese status

# Clear remote host and revert to local filesystem storage
ese configure set server.host none
```

Esedre resolves whether to use `HttpStorageAdapter` (remote HTTP) or `FilesystemStorageAdapter` (local disk) using a 5-tier precedence hierarchy:
1. **Runtime Override (`--host <url|local>` / `ESEDRE_HOST`)**: Passing `--host http://192.168.1.50:5674` or `--host local` (or setting `ESEDRE_HOST`) overrides all configuration files for a single command.
2. **Per-Project Remote Mapping (`remotes.<ProjectCode>`)**: Explicit per-project remote URLs in `.esedre/esedre.json` or `~/.esedre/config.json` take precedence for that project.
3. **Self-Contained Local Project Precedence**: If the active workspace contains local in-repo tickets (`.esedre/tickets/<id>/`) or declares an in-repo `dataDir` (a directory inside the workspace root) in `.esedre/esedre.json`, local filesystem storage automatically takes precedence over a machine-global `server.host`.
4. **Workspace Server Host (`server.host` in `.esedre/esedre.json`)**: Shared team or intranet repositories can declare a default `server.host` in `.esedre/esedre.json` (automatically bypassed on the host machine itself when the host owns the local `dataDir` hub).
5. **Machine-Global Default (`server.host` in `~/.esedre/config.json`)**: Routes all non-standalone workspaces on a client machine to your primary Esedre server, while still generating local `.esedre/snapshot.json` files inside each client workspace for zero-latency LLM agent grounding.

#### Automatic Data Hub Git Sync (`sync.autoCommit`, `sync.autoPush` & `sync.mode`)

Esedre can automatically stage and commit mutations in your dedicated ticket data hub (`esedre-data`) locally (`commit-only`) or continuously rebase and push them to GitHub (`commit-and-push`), while strictly leaving your project source code repositories untouched:

```bash
# Option A: Safe local auto-commit only (commits to esedre-data locally after 5s debounce; zero network push)
ese configure set sync.autoCommit true          # equivalent preset: ese configure set sync.mode commit-only

# Option B: Full GitHub auto-sync (auto-commit + fetch/rebase + push to origin/main)
ese configure set sync.mode commit-and-push     # or also run: ese configure set sync.autoPush true

# Optional: customize debounce window (seconds), periodic pull interval (minutes), or auto-pull
ese configure set sync.debounceSeconds 5
ese configure set sync.intervalMinutes 15

# Inspect data hub sync mode, dirty file count, pending commits, and last synced SHA
ese sync --status

# Manual actions: Commit Only (--commit-only / --no-push), Pull Only (--pull), Push Only (--push --no-commit), or Full Sync (--all)
ese sync --commit-only
ese sync
```

You can also select a mode preset (`Off`, `Commit Only`, `Pull Only`, `Commit & Push`), toggle `sync.autoCommit` and `sync.autoPush`, inspect per-project hub eligibility, and trigger **Commit Only**, **Pull Only**, **Push Only**, or **Commit & Push** from the **Global Esedre Settings** gear modal in the local Web UI (`ese start`).

* **Hard Data-Hub Boundary (`verifyDataHubGitRepo`)**: Auto-sync verifies that the target directory is the top-level Git root of a dedicated Esedre data hub (`projects/` + `projects.json` or `.esedre-hub`) and refuses to operate on source code repositories, workspace repositories with `projectCode`, or subdirectories inside a parent repo.
* **Ephemeral Lease & Temp Exclusion**: `projects/*/tickets/*/lease.json`, `*.tmp.*`, and `*.bak` files are excluded from staging so high-frequency agent lease claims, heartbeats, and atomic file writes never pollute Git commit history.
* **Clean Human Commit Messages**: Mutations within the debounce window coalesce into clean ticket-anchored commits (`[#Esedre-6] Complete ticket and update verification records` or `[#Esedre-6, #Esedre-51] Sync 2 ticket updates`) with zero conventional commit prefixes and zero em dashes.
* **Working-Tree Lock Serialization & Conflict Recovery**: Concurrent ticket mutations (`ese`, MCP, REST API) and Git staging/rebase serialize cleanly through `<gitDir>/esedre-worktree.lock` while network `fetch` and `push` run outside the working-tree lock. Sync runs with `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=never`, fetches and rebases (`git rebase --autostash`) before pushing, invalidates in-memory ticket/API caches when upstream commits arrive, and automatically runs `git rebase --abort` if a merge conflict occurs so the data hub working tree is never left in a half-rebased state.

#### Unique Project Codes Across Data Hubs

Project codes must be unique across all configured data hubs. Esedre does not support duplicate project codes across data hubs. If duplicate project codes are detected across multiple hubs:
* The storage engine loads only the first registered location.
* The CLI issues a warning notifying you of the collision (`⚠️ Warning: Duplicate project code '<CODE>' detected across multiple data hubs...`).
* Registering a new project that matches a code already present in another hub is rejected.

#### Case-Remembering Casing & Case-Insensitive Matching

Esedre follows a strict **case-remembering but case-insensitive on matches** design across all storage, CLI, MCP, and configuration layers:
* **Case-Remembering Storage**: Project codes preserve their original registered casing (e.g. `Personal`, `Esedre`, `Core`) in directory names on disk (`projects/Personal/`) and in all metadata manifests (`project.json`, `meta.json`). Ticket metadata always records the canonical remembered casing. Re-registering or re-configuring a project preserves the existing remembered casing.
* **Case-Insensitive Lookups & Access**: All queries, CLI flags, MCP tool calls, ticket lookups (`ese get personal-1`, `ese get PERSONAL-1`, `ese get Personal-1`), and Agent Project Allow-List permissions (`allowedProjects`) match case-insensitively.
* **Cross-Platform Filesystem Normalization**: To prevent split directory fragmentation on case-sensitive filesystems (such as Linux ext4 or Docker), directory resolution matches existing parent directory entries case-insensitively, automatically reusing existing directory casing regardless of input variation.

---

## 🤖 Model Context Protocol (MCP) Setup

To connect Esedre to **Google Antigravity**, **Claude Code**, **Cursor**, or any MCP-compatible LLM agent:

```json
{
  "mcpServers": {
    "esedre": {
      "command": "esedre",
      "args": ["mcp"]
    }
  }
}
```

### Registered Tools
- `esedre_list_tickets`: List tickets with optional project, status, type, priority, milestone, release (`"unreleased"`, `"none"`, `"released"`, or interchangeable version tags like `"v8.3.0"` / `"8.3.0"`), featureFlag, isBlocked, leased, leasedBy, linkedTo, search, includePlan, compact, or includeCompleted filter (includes `ticketKey` on every record; defaults `includeCompleted: true`).
- `esedre_get_ticket`: Retrieve full specification, summary, comments, revision, links, active lease, blocker status, `hasPlan`, and content hash (`sha1`). Deduplicates `meta` fields, omits `planMarkdown` by default (`includePlan: false`; pass `includePlan: true` or call `esedre_get_plan` for plans), omits `detail.raw` by default (`includeRaw: false`; pass `includeRaw: true` to include raw markdown), and sets `detail.hasUnparsedMarkdown: true` when fenced code blocks or Markdown tables were omitted from parsed sections.
- `esedre_get_plan` & `esedre_save_plan`: Inspect and update implementation plans (`planMarkdown`, `plan`, or `content`) with optimistic concurrency (`lastHash`).
- `esedre_create_ticket`: Mint new roadmap tickets with project code validation (up to 8 chars), optional initial `status` (e.g. `Completed` at revision 1), initial `comment`/`notes`, priority, milestone, release, featureFlag, specification detail markdown, Git provenance (`branch`, `commit`/`commits`, `pr`/`prs`), and atomic initial `links` (returns compact confirmation omitting `detail`, `comments`, and `planMarkdown` unless `includeDetails`/`includePlan`/`includeContent: true`).
- `esedre_update_ticket`: Modify one or more tickets (`ticketId` or atomic batch `ticketIds[]` / `ids[]` with single snapshot refresh and compact receipt) for status, type, priority, milestone, release, Git provenance (`branch`, `commit`/`commits`, `unlinkCommit`, `pr`/`prs`, `unlinkPr`), complexity, effort, comments, or links (single-ticket mode also supports `title`, `summary`, `detail`/`detailMarkdown`, `plan`, and `lastHash`; batch mode supports optional per-ticket `lastHashes`), omitting `planMarkdown` and unchanged `detail`/`comments` from the mutation response by default unless `includeContent: true`.
- `esedre_claim_ticket`: Acquire an exclusive TTL-backed lease on one or more tickets (`ticketId` or atomic batch `ticketIds[]` / `ids[]` with single snapshot refresh; transitions `Planned` -> `In Development`, returns updated `sha1` and `revision` while preserving OCC `lastHash` continuity) with conflict protection (`-32001`).
- `esedre_renew_lease`: Extend the expiration TTL of one or more active ticket leases (`ticketId` or atomic batch `ticketIds[]` / `ids[]` with single snapshot refresh).
- `esedre_release_ticket`: Release one or more active ticket leases (`ticketId` or atomic batch `ticketIds[]` / `ids[]` with single snapshot refresh), automatically retain `lease.branch` onto `meta.branch` when `finalStatus` is `Completed`, and optionally transition status (`Completed`, `Planned`, etc.) or attach `release`, `commit`/`commits`, `pr`/`prs`, and `notes`.
- `esedre_list_leases`: List all active, unexpired ticket leases across authorized projects.
- `esedre_link_ticket`: Establish bi-directional link(s) between a source ticket and one or more target tickets (`targetTicketId` or `targetTicketIds`; relations: `relates-to`, `blocks`, `parent-of`, `duplicates`).
- `esedre_unlink_ticket`: Remove bi-directional relationship(s) between a source ticket and one or more target tickets (`targetTicketId` or `targetTicketIds`).
- `esedre_move_ticket`: Move one or more tickets to another project (`ticketId` or `ticketIds`, `targetProject`, `linkOriginal`, `milestoneMode`, `milestone`, `force`), cloning all ticket artifacts, migrating intra-batch and third-party blocker links, and closing the original as `Rejected` (auto-unlinking it from its source milestone).
- `esedre_list_milestones`: List milestones and progress metrics for a project.
- `esedre_get_milestone`: Retrieve milestone specifications, umbrella feature flag, and member tickets with `ticketKey` (supports `compact: true` to omit verbose `summary` paragraphs and `links[]` arrays, plus optional `includeDetails`, `includeComments`, `includePlan`, and `includeRaw` flags).
- `esedre_create_milestone`: Create a project milestone with optional umbrella feature flag and target date.
- `esedre_update_milestone`: Update milestone status, title, description, or umbrella feature flag.
- `esedre_release_notes`: Read-only release rollup and grouped release-notes compiler (omit `release` or pass `"all"` to list project releases + `unreleasedCompletedCount`; pass `"unreleased"` or a version tag like `"v8.3.0"` / `"8.3.0"` to compile grouped changelog notes with hydrated summaries and optional Markdown).
- `esedre_cut_release`: Atomically cut a release by stamping unreleased `Completed` tickets (or explicit `ticketIds[]` / `branch` subset) with a version tag, recording metadata in `releases.json`, and refreshing `.esedre/snapshot.json` once (supports `dryRun: true`).
- `esedre_add_comment`, `esedre_update_comment`, & `esedre_delete_comment`: Append, edit (`editedAt`), or delete developer or LLM agent verification notes via inline `text` / `content` / `comment` or `file` path (with automatic single-line `\\n` line-break normalization).
- `esedre_snapshot`: Regenerate `.esedre/snapshot.json` on disk (with optional `project`, `projects: string[]`, or `"all"`, and `includePlans`) and return a compact confirmation summary with `refreshedProjects: string[]` without dumping the full ticket array; mutating MCP tools also return `snapshotRefreshed: boolean` and allow-list-scoped `refreshedProjects: string[]`.

### Cross-Project Linked Issues & Dependencies

Esedre supports bi-directional ticket relationships across tickets within the same project or across different projects:

- **Semantic Relations**:
  - `relates-to` <-> `relates-to` (symmetric)
  - `blocks` <-> `blocked-by` (inverse)
  - `parent-of` <-> `child-of` (inverse)
  - `duplicates` <-> `duplicated-by` (inverse)
- **Automatic Reciprocal Linking**: Creating a link on Ticket A automatically establishes the reciprocal inverse relationship on Ticket B when both are in writable storage scope. Unlinking either removes both sides.
- **Blocker Tracking & Dependency Awareness**: Tickets with uncompleted `blocked-by` links are computed as `isBlocked: true`. The CLI highlights blocked items with `[BLOCKED]` warning badges, and LLM agents can query ready work via `ese list --blocked` or `isBlocked: false` in MCP.
- **Cycle Prevention**: Cycle detection on `blocks` and `parent-of` chains rejects circular dependencies that would deadlock workflows.
- **Agent Allow-List Redaction**: Links to external projects outside the active workspace's `allowedProjects` have target metadata redacted to `[Restricted Project]` to prevent cross-workspace information leakage.

### Project Milestones & Umbrella Feature Flags

Esedre introduces first-class milestone management to group related tickets toward target deliverables and release cycles:

- **Target Deliverables**: Organize tickets under sequential project milestones (e.g. `#1 Core Platform Foundation`, `#2 Public Release`).
- **Cross-Project Milestone Deliverables**: Milestones can group member tickets across multiple projects (e.g. platform, web, and tooling repositories) toward a unified delivery target.
- **Compound Milestone Notation**: In multi-project or portfolio context, milestones are addressed and filtered using compound notation (`ProjectCode:MilestoneTitle` or `ProjectCode:MilestoneId`).
- **Umbrella Feature Flag Inheritance**: Milestones can optionally link to an umbrella feature flag, which automatically propagates to all tickets in the milestone unless individually overridden.
- **Embed & Allow-List Isolation**: When viewed from embedded host applications or scoped agent environments, tickets belonging to external projects outside `allowedProjects` render as masked placeholders, preserving project security boundaries.
- **Visual Progress Tracking**: Real-time progress bars, completion metrics, and assigned ticket chips in the Web UI dashboard.
- **Full CLI & MCP Parity**: Manage milestones from the terminal via `ese milestone list`, `ese milestone get`, `ese milestone create`, and `ese milestone update`, or let autonomous LLM coding agents inspect deliverables via MCP tools (`esedre_list_milestones`, `esedre_get_milestone`).

<p align="center">
  <img src="https://cdn.jsdelivr.net/npm/esedre/docs/assets/esedre-milestones.png" alt="Esedre Milestones & Deliverables Tracking" width="100%" />
</p>

### Ticket Leases & Multi-Agent Mutual Exclusion (`ese lease`)

Esedre provides TTL-backed advisory ticket leases (`projects/<Code>/tickets/<id>/lease.json`) so concurrent LLM coding agents, subagents, CLI scripts, or multi-machine sessions can coordinate without colliding on the same ticket:

- **Ephemeral vs. Durable Ownership**: Leases track active real-time execution (`holder`, `system`, `claimedAt`, `expiresAt`, `ttlMinutes`, `branch`, `pid`) without overwriting the ticket's durable `meta.assignee`.
- **Automatic TTL Expiration & Completion Cleanup**: Leases default to a 60-minute TTL (`--ttl <minutes>`) and are automatically evicted once expired or when a ticket transitions to `Completed` or `Rejected`.
- **Conflict Protection**: Claiming a ticket already held by another active worker throws `EsedreLeaseConflictError` (CLI exit `1`, MCP JSON-RPC `-32001`, REST HTTP `409 Conflict`) unless `--force` is passed. Re-claiming by the same holder idempotently renews the lease.
- **CLI & MCP Parity**: Manage leases via `ese lease [claim|renew|release|list]` (or top-level aliases `ese claim`, `ese renew`, `ese release`, `ese leases`) and MCP tools (`esedre_claim_ticket`, `esedre_renew_lease`, `esedre_release_ticket`, `esedre_list_leases`).

### Git Commit, Pull Request & Branch Provenance

Attach concrete implementation artifacts directly to tickets so developers and LLM agents can trace where work happened across branches, commits, and pull requests:

```bash
# Configure a project repository URL once (optional if local git remote.origin.url is present)
ese project set Esedre --repo https://github.com/Aellinsar/esedre

# Attach the active commit (HEAD auto-resolves full SHA, commit title, and branch) and PR #42
ese update 131 --status "Completed" --commit HEAD --pr 42

# Or record provenance automatically while releasing a ticket lease (retains lease.branch on Completed)
ese release 131 --status "Completed" --commit HEAD --pr 42
```

- **Flexible Shorthands & URLs**: Accepts `"HEAD"`, short or full 7-40 hex SHAs, PR numbers (`42` or `#42`), and full GitHub/GitLab commit or PR URLs across CLI, MCP (`esedre_create_ticket`, `esedre_update_ticket`, `esedre_release_ticket`), and the Web UI **Links & Git** tab.
- **Snapshot Visibility**: Provenance (`branch`, `commits`, `prs`) is projected onto both active and completed entries in `.esedre/snapshot.json` for zero-latency post-compaction grounding while keeping `detail.md` free of metadata clutter.

### Moving Tickets Across Projects (`ese move`)

Re-home misplaced or promoted tickets cleanly across projects in single or batch operations:

```bash
# Move one or more tickets into another project and migrate their blocker links
ese move 99 100 101 --to Esedre --milestone-mode clone
```

- **Full Artifact Cloning**: Copies `detail.md`, `implementation_plan.md`, `comments.json`, `answers.json`, `inline-comments.json`, binary `attachments/`, and Git provenance into new sequential ticket IDs in the target project.
- **Link Migration & Audit Trail**: Rewrites both intra-batch and third-party bi-directional links automatically, closes the original source ticket as `Rejected` (clearing its source milestone), and links the two via `relates-to` unless `--no-link` (`linkOriginal: false`) is passed.

### Resources
- URI Scheme: `esedre://tickets/{id}` (MIME type: `text/markdown`)

---

## 🎨 Embeddable Component & Theming

Esedre includes a drop-in Web Component (`<esedre-planner>`) that allows you to embed the visual developer planner directly into any host web application (React, Vue, Svelte, or vanilla HTML) without adding UI framework dependencies to your project.

### Component Usage

```html
<!-- Load the Esedre embed script -->
<script type="module" src="node_modules/esedre/dist/web/embed.js"></script>

<!-- Embed the planner -->
<esedre-planner
  project="MYAPP"
  api-url="/esedre"
  show-header="false">
</esedre-planner>
```

### Component Attributes

| Attribute | Default | Description |
|---|---|---|
| `project` | `"all"` | Filter tickets to a specific project code (e.g. `Core`, `Web`) or `"all"` |
| `api-url` | `"/api/planning"` | Base URL of the Esedre server or reverse proxy endpoint |
| `show-header` | `"true"` | Set to `"false"` to hide the top navigation header for seamless dialog/drawer embedding |
| `read-only` | `"false"` | Disable ticket creation, editing, and plan modification |

### Theming with CSS Tokens

The planner UI is styled entirely using CSS custom properties. When embedding inside host applications, you can override these tokens to match your app's visual identity:

```css
:root {
  /* Surfaces & Backgrounds */
  --bg-main: #060812;              /* Main canvas background */
  --bg-card: #0b0f19;              /* Card containers */
  --bg-surface: #0a0e1a;           /* Surface panels */
  --bg-surface-elevated: #0f172a;  /* Headers & elevated panels */

  /* Borders & Accents */
  --border-subtle: #1e293b;        /* Subtle divider borders */
  --border-strong: #334155;        /* Interactive/hover borders */
  --accent-primary: #818cf8;       /* Primary interactive accent */

  /* Typography */
  --text-primary: #f8fafc;         /* High-contrast headings and titles */
  --text-secondary: #94a3b8;       /* Body and secondary text */
  --text-muted: #64748b;           /* Metadata and subtle labels */
}
```

* **Standalone Theme Toggle**: When running via `ese start`, users can toggle between Day (Light) and Night (Dark) themes with one click in the header. Theme preferences persist automatically in `localStorage`.

<p align="center">
  <img src="https://cdn.jsdelivr.net/npm/esedre/docs/assets/esedre-dashboard-dark.png" alt="Esedre Web Dashboard (Dark Theme)" width="100%" />
</p>

---

## 🛡️ Multi-Project Agent Isolation & Upward Discovery

Esedre enforces clean project isolation so each LLM agent is informed only of the projects it is authorized to access:
- **Upward Discovery**: When invoked in any subdirectory, Esedre climbs upward until it encounters the nearest `.esedre/esedre.json` or `esedre.json`, binding its execution to that repository's scope.
- **Scoped Project Awareness & Directional Hierarchies**: Storage operations and tools only inform and expose projects declared in `allowedProjects`. Umbrella workspaces can coordinate across sub-projects (e.g. `"allowedProjects": ["Platform", "WebApp"]`), while leaf sub-projects (`"allowedProjects": ["WebApp"]`) remain isolated from parent and sibling tickets.
- **Antigravity `PreToolUse` Isolation Hook & Scoped `refreshedProjects[]`**: `ese init` and `ese upgrade` automatically install `~/.esedre/agy-pre-tool-hook.mjs` and `~/.gemini/config/hooks.json` so global MCP daemons enforce per-session `workspacePaths` allow-lists on every tool call, while mutating MCP tools intersect `refreshedProjects: string[]` strictly against `allowedProjects`.
- **Zero Host Filesystem Path Leakage**: External repository paths are stripped from `.esedre/snapshot.json`, MCP tool responses, and diagnostics so agents remain cleanly scoped to their active workspace.
- Unauthorized requests throw `EsedreAuthorizationError`:
  - **CLI**: Prints `Access Denied: ...` and exits with status code 1.
  - **MCP**: Responds with standard JSON-RPC error `-32603`.
  - **REST API**: Responds with HTTP status code `403 Forbidden`.

---

## 🛠️ Development & Testing

```bash
# Run full unit and integration test suite
npm test

# Lint TypeScript types
npm run lint

# Build bundled standalone distribution & web components
npm run build

# Run multi-distro Linux cross-platform verification in Docker (Debian, Alpine, Ubuntu, Fedora, Arch)
npm run test:docker
```

---

## 📄 License & Changelog

- **License**: [Mozilla Public License 2.0 (MPL-2.0)](LICENSE) © [ARWAM](https://arwam.com)
- **Changelog**: See [CHANGELOG.md](CHANGELOG.md) for detailed release notes and version history.
