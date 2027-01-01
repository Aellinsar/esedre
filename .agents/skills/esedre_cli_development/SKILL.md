---
name: esedre_cli_development
description: Guidelines and architectural reference for developing, extending, and testing the Esedre Command Line Interface (CLI).
---

# Esedre CLI Development

This skill documents how to maintain, extend, and debug the Esedre CLI executable (`bin/esedre.ts`).

## 1. Architecture & Execution Flow

1. **Shebang & Invocation**:
   - `bin/esedre.ts` begins with `#!/usr/bin/env node`.
   - In development: `npx tsx bin/esedre.ts <command> [options]`.
   - In production / bundle: `node dist/esedre.mjs <command> [options]`.

2. **Configuration Auto-Discovery & Adapter Selection**:
   - Every CLI execution begins by calling `findEsedreConfig(process.cwd(), { fallbackToGlobal: true })`.
   - The crawler climbs upward until it locates `esedre.json` (or reaches the filesystem root).
   - `createStorageAdapter(discovered, { hostFlag, projectCode })` resolves the 5-tier remote host hierarchy (`resolveRemoteHost`) and selects either `HttpStorageAdapter` (remote HTTP) or `FilesystemStorageAdapter` (local disk), wrapped in `SecurityFilter`.

3. **Argument Parsing (`src/utils/cliArgs.ts`)**:
   - Built on Node's standard `parseArgs` from `node:util` (`strict: false`, `allowPositionals: true`, `tokens: true`) with explicit `BOOLEAN_OPTIONS` and `STRING_OPTIONS` schemas.
   - Supports boolean flags before positionals (`ese get --json 102`), inline `--key=value` / `-k=value`, explicit boolean literals (`--in-dev false`), `--no-*` negation flags (`--no-in-dev`, `--no-leased`, `--no-blocked`, `--no-commit`, `--no-push`, `--no-pull`, `--no-include-completed`), and missing-value detection on string flags.
   - Extracts positional arguments (e.g. ticket ID for `get`, `plan`, `update`, `comment`, `lease`).

## 2. Standard CLI Commands

| Command | Syntax | Description |
|---|---|---|
| `init` | `esedre init [path] [--hub <name\|path>] [--project <code>] [--name "<name>"]` | Brings a repository online (creates `.esedre/esedre.json`, wrappers, initial snapshot), bootstraps a data hub (`--hub`), or registers a project directly into a data hub (`--project <code> [--hub <name\|path>]`). Warns if `AGENTS.md` or `GEMINI.md` exceeds 24,000 bytes. |
| `configure` | `esedre configure [add <path> \| remove <code\|path> \| set <k> <v> \| get <k>]` | Inspects or mutates central configuration in `~/.esedre/config.json` (including `server.host` and `remotes.<Code>`, cleared with `none`). |
| `start` | `esedre start [--port <n>] [--foreground \| -f] [--quiet] [--json]` | Starts the background server daemon (or foreground with `-f`). |
| `stop` | `esedre stop [--port <n>] [--quiet] [--json]` | Stops the running background server daemon. |
| `status` | `esedre status [--port <n>] [--host <url>] [--json]` | Checks health, PID, version, uptime, and diagnostics of the running local or remote server. |
| `logs` | `esedre logs [--port <n>] [--lines <n>]` | Tails recent server logs. |
| `sync` | `esedre sync [--status \| -s] [--commit-only] [--pull \| --no-pull] [--push \| --no-push] [--commit \| --no-commit] [--all] [--hub <path>] [--json]` | Synchronizes configured data hub repository (`esedre-data`) locally (`--commit-only` / `--no-push`) or with its Git remote (`origin/main`), or inspects sync status (`--status`). Honors configured `sync.autoCommit` / `sync.autoPush` / `sync.autoPull` stages when background sync is enabled (pass `--all` to force full commit + pull + push). `--pull` defaults to pull-only without committing dirty files (`--pull --commit` commits first); `--push` commits and pushes without pulling (`--push --no-commit` pushes existing commits only). Works locally or over `HttpStorageAdapter`. |
| `list` | `esedre list [--project <code\|all>] [-s\|--status <status>] [-t\|--type <type>] [-P\|--priority <priority>] [-m\|--milestone <name\|none>] [-R\|--release <ver\|unreleased\|none\|released>] [--flag <flag\|none>] [--blocked] [--leased] [--leased-by <holder>] [--linked-to <key>] [--compact] [--no-include-completed] [--json]` | Lists tickets. Defaults to the active repo's `projectCode` in `esedre.json`. `--project all` lists all permitted tickets; `-R unreleased` lists completed tickets without a release; `--compact` omits hydrated `links` and `lease` objects in `--json` mode; `--no-include-completed` omits terminal `Completed`/`Rejected` tickets. |
| `get` | `esedre get <id...> [--json]` | Displays complete ticket metadata, summary, feature/task/fix breakdown, comments, links, lease status, and blocker status for one or more tickets. |
| `plan` | `esedre plan <id> [--json] [--set "<markdown>"] [--file <path>]` | Reads or updates the implementation plan markdown. |
| `create` | `esedre create --title "..." [--project <code>] [-s\|--status <status>] [--type <type>] [-P\|--priority <priority>] [-m\|--milestone <name>] [--flag <flag>] [--effort "..."] [--detail "<md>"] [--file <path>] [--plan "<md>"] [--plan-file <path>] [--comment "..."] [--branch <b>] [--commit <sha\|HEAD\|url>] [--pr <n\|url>] [--link <relation>:<targetId>]` | Creates a new roadmap ticket with sequential ID, optional initial status (`Completed` stamps `completedAt` at revision 1), optional initial comment/notes, priority, milestone, feature flag, specification markdown, implementation plan, Git provenance (`--branch`, `--commit`, `--pr`), and atomic initial links (`--link` repeatable). Defaults to active project. |
| `update` | `esedre update <id> [-p\|--project <code>] [-s\|--status <status>] [-t\|--type <type>] [-P\|--priority <priority\|none>] [-m\|--milestone <name\|none>] [--title "..."] [--summary "..."] [--detail "<md>"] [--file <path>] [--plan "<md>"] [--plan-file <path>] [--branch <b\|none>] [--commit <sha\|HEAD\|url>] [--unlink-commit <sha\|all>] [--pr <n\|url>] [--unlink-pr <n\|all>] [--comment "..."] [--link <rel>:<targetId>] [--flag] [--last-hash <sha1>] [--force] [--include-content]` | Updates ticket status, type, priority, milestone, title, summary, specification markdown, implementation plan, Git provenance (`--branch`, `--commit`, `--unlink-commit`, `--pr`, `--unlink-pr`), active planning flag, feature flag, comment, or links, keeping `detail.md` headers synced with `meta.json` and emitting compact `--json` output by default (pass `--include-content` / `--full` to expand). |
| `lease` | `esedre lease [claim\|release\|renew\|list] <id...> [--worker-id\|--by <id>] [--system <name>] [--ttl <m>] [--branch <b>] [--status <status>] [--release <ver>] [--commit <sha\|HEAD\|url>] [--pr <n\|url>] [--notes "..."] [--force] [--json]` | Manages ephemeral TTL-backed ticket leases for multi-agent mutual exclusion across one or more tickets with a single snapshot refresh (automatically retaining `lease.branch` onto `meta.branch` when released with `Completed`). Top-level aliases: `ese claim`, `ese release`, `ese renew`, `ese leases`. |
| `link` | `esedre link <sourceId> <relation> <targetId...> [--author "..."]` | Creates bi-directional links between a source ticket and one or more target tickets (`relates-to`, `blocks`, `parent-of`, `duplicates`) in a single atomic batch. |
| `unlink` | `esedre unlink <sourceId> <targetId...> [--relation <relation>]` | Removes bi-directional links between a source ticket and one or more target tickets in a single atomic batch. |
| `move` | `esedre move <id...> --to <project> [--link \| --no-link] [--milestone-mode <clone\|select\|keep\|clear>] [--clone-milestone] [-m <milestone\|none>] [--force] [-y] [--json]` | Moves one or more tickets to another project (`ese move <id...> <targetProject>` shorthand also supported; alias `mv`): clones specification, plan, comments, answers, inline comments, and attachments into the target project, migrates intra-batch and third-party blocker links, and closes the original as `Rejected` (auto-unlinking it from its source milestone). |
| `milestone` | `esedre milestone [list\|get\|create\|update\|delete]` | Manages project milestones and umbrella feature flags with deliverables tracking. |
| `release` | `esedre release [list\|notes [<ver\|unreleased>]\|cut <ver>] [-p <code>] [--tickets <id,...>] [--branch <b>] [--tag <tag>] [--notes "..."] [--format <md\|json>] [--dry-run] [--json]` | Lists project releases + unreleased completed queue, compiles grouped release notes, or atomically cuts/stamps a release (preserves `ese release <ticketId>` as the lease-release alias). |
| `comment` | `esedre comment [<id> ["<text>"] \| edit <id> <commentId> "<text>" \| delete <id> <commentId>] [-p\|--project <code>] [--file <path>] [--text\|--content\|--comment "..."] [--author "..."]` | Appends, edits (`edit`/`update`), or deletes (`delete`/`rm`) a developer or agent comment in the ticket's history. Accepts compound ID or numeric with `-p`. |
| `projects` | `esedre projects [--json]` | Lists registered projects that are within the current authorized scope. |
| `rename-project` | `esedre rename-project <oldCode> <newCode> [--name "<name>"]` | Renames a project code across directory storage paths, manifests, and tickets. |
| `project` | `esedre project set <code> [--name "<name>"] [--desc "<text>"] [--repo <url\|none>]` | Updates project metadata (display name, description, or repository web URL `repoUrl`). |
| `snapshot`, `refresh` | `esedre snapshot [-p\|--project <code\|c1,c2\|all>] [--projects <c1,c2>] [-a\|--all] [--include-plans] [--full] [--json]` | Re-generates or refreshes `.esedre/snapshot.json` projection (`totalTickets`, `lastTicketId`, `activeLeases`, `tickets`) with lifecycle-tiered compaction (`planMarkdown` omitted by default unless `--include-plans` is passed; `Completed`/`Rejected` tickets projected as compact index records). Supports single project, repeatable/comma-separated multi-project subsets (atomically validated against `allowedProjects` up front), or `--all` / `-p all`, returning `refreshedProjects: string[]` in `--json` mode; pass `--full` to stream the complete `ProjectSnapshot` JSON to `stdout`. |
| `upgrade` | `esedre upgrade [<path>] [-p\|--project <code>] [--all \| -a] [--force \| -f] [--json]` | Upgrades workspace configuration, project data schema versions (with backups in `~/.esedre/backups/`), scripts, wrappers, workspace & global Antigravity MCP configs, and agent skills across current, target project, or all registered workspaces, warning if `AGENTS.md` or `GEMINI.md` exceeds 24,000 bytes. |
| `mcp` | `esedre mcp` | Starts the Model Context Protocol stdio server. |
| `hook` | `esedre hook agy-pre-tool` | Evaluates the Antigravity `PreToolUse` isolation hook and writes `~/.esedre/mcp-active-context.json` for global MCP daemon scoping. |

### Universal Shorthand Flags
- `-t` / `--type`: Ticket type filter or assignment (`Feature`, `Platform`, `Tools`, `Idea`, `Bug`).
- `-P` / `--priority`: Ticket priority filter or assignment (`Critical`, `High`, `Medium`, `Low`, or `none` to clear).
- `-m` / `--milestone`: Milestone filter or assignment (`-m none` to unlink).
- `-R` / `--release`: Release version filter or assignment (`-R v8.3.0`, `-R unreleased`, `-R none` to clear).
- `-p` / `--project`: Project code selector.
- `-s` / `--status`: Ticket status filter or assignment (`Planned`, `In Development`, `Completed`, `Rejected`, or list filter shorthands `active`/`open` and `closed`).
- `-q` / `--search`: Case-insensitive substring search across title, ID/key, summary, breakdown, technical details, feature flags, branch, commits, and PRs.

## 3. Machine-Readable `--json` Mode

- Autonomous LLM coding agents should always invoke CLI commands with `--json` for predictable, programmatic JSON output.
- All non-error output in `--json` mode must be strictly valid JSON written to `stdout`.
- Diagnostic messages or progress logs must be routed strictly to `stderr`.

## 4. Exit Codes & Error Handling

- **Code 0**: Successful execution.
- **Code 1**: Handled user or validation error (e.g. missing required flags, ticket not found, `EsedreLeaseConflictError`, or `EsedreVersionError`).
- **Access Denied**: When a `EsedreAuthorizationError` is caught, the CLI writes `Access Denied: <message>` to `stderr` in bold red and exits with code 1.

## 5. Automated Diagnostic & Repair Invariants

- **Mandatory Pre-Edit Backup Invariant**: Any diagnostic, repair, or automated fix operation (such as future `ese doctor` or `ese fix` routines) that mutates, rewrites, or repairs configuration files, manifests, tickets, plans, or source code MUST create an atomic timestamped backup (`.bak` or `.esedre/backups/<timestamp>/`) before modifying any file on disk.
- **24,000-Byte Rule Truncation Warning (`checkAgentRuleSizes`)**: During `ese init` and `ese upgrade`, Esedre inspects `AGENTS.md` and `GEMINI.md` in the workspace root and emits a non-fatal warning if either file exceeds `24,000` bytes so developers know to move detailed subsystem docs into `.agents/skills/`.

## 6. Cross-Platform Shell & Launcher Wrapper Invariants

1. **Windows CMD Wrapper (`ese.cmd` / `esedre.cmd`)**:
   - Subroutine dispatch: `call :run %*` with `goto :eof` and `exit /b %ERRORLEVEL%`. Eliminates legacy parenthesized blocks around `goto :done` that invalidate `cmd.exe` token stream memory in consuming repositories.
   - All internal batch invocations (`ese`, `esedre`, `npx`, and local `.bin\ese.cmd`) MUST use `call` (`call ese %*`).
   - Terminate with `exit /b %ERRORLEVEL%` to preserve and propagate return codes.
   - Diagnostic detection: `isWrapperOutdated()` identifies legacy wrappers and `ese status` prompts running `ese upgrade --all`.
2. **PowerShell Wrapper (`ese.ps1` / `esedre.ps1`)**:
   - Set console and output encoding to UTF-8 at startup (`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`, `$OutputEncoding = [System.Text.Encoding]::UTF8`).
   - Ensures non-ASCII Unicode characters render cleanly across Windows hosts.
3. **Universal Node Launcher & Bundle Precedence (`.esedre/ese.mjs`)**:
   - Shell wrappers (`esedre.cmd`, `esedre.ps1`, `esedre`) delegate to `.esedre/ese.mjs` before falling back to `node_modules/esedre`, global `ese`, or `npx`.
   - Bundle resolution strictly follows: `ESEDRE_BUNDLE_PATH` -> in-tree/sibling `dist/esedre.mjs` -> canonical `projects.Esedre` registered in `~/.esedre/config.json` (honoring `ESEDRE_GLOBAL_DIR` for hermetic test isolation) -> host-app `node_modules/esedre/dist/esedre.mjs` -> global `ese` / `esedre` -> `npx --yes esedre`.
   - This guarantees nested directories and secondary Git worktrees resolve the active developer engine build ahead of older UI-embedded `node_modules/esedre` packages.
