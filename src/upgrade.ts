import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureGlobalEsedreStore } from './server/daemon.js';
import {
  EsedreConfig,
  migrateEsedreConfig,
  appendSnapshotToGitIgnore,
  DEFAULT_ESEDRE_PORT,
  resolvePorts,
  readGlobalConfig,
  findEsedreConfig,
  expandHome,
  addLocationToGlobalConfig,
  getGlobalConfigDir,
} from './config.js';
import { ensureAntigravityPreToolHookScript } from './mcp/antigravityHook.js';
import { generateProjectSnapshot } from './snapshot.js';
import { FilesystemStorageAdapter } from './storage/filesystem.js';
import { SecurityFilter } from './securityFilter.js';

import { CURRENT_ESEDRE_VERSION } from './types.js';
import { globalGitSyncCoordinator, withHubWorkingTreeLock } from './sync/gitSync.js';
import {
  CURRENT_DATA_VERSION,
  runProjectMigrations,
  type ProjectMigrationResult,
  type RunProjectMigrationsOptions,
} from './migrations/index.js';
export { CURRENT_ESEDRE_VERSION, CURRENT_DATA_VERSION, runProjectMigrations };
export type { ProjectMigrationResult, RunProjectMigrationsOptions };
export function computeNormalizedHash(content: string): string {
  const normalized = content.replace(/\r\n/g, '\n').trim();
  return crypto.createHash('sha1').update(normalized, 'utf-8').digest('hex');
}

export type ContentStatus = 'LATEST' | 'HISTORIC_DEFAULT' | 'CUSTOMIZED' | 'MISSING';

export function classifyContent(
  currentContent: string | null | undefined,
  latestTemplate: string,
  historicHashes: string[]
): ContentStatus {
  if (!currentContent || currentContent.trim().length === 0) {
    return 'MISSING';
  }
  const currentHash = computeNormalizedHash(currentContent);
  const latestHash = computeNormalizedHash(latestTemplate);

  if (currentHash === latestHash) {
    return 'LATEST';
  }
  if (historicHashes.includes(currentHash)) {
    return 'HISTORIC_DEFAULT';
  }
  return 'CUSTOMIZED';
}

export const WRAPPER_CMD = `@echo off
REM Esedre Autonomous Ticketing & Project Planning Engine Wrapper (Windows CMD)
call :run %*
exit /b %ERRORLEVEL%

:run
if defined ESEDRE_BUNDLE_PATH if exist "%ESEDRE_BUNDLE_PATH%" (
  node "%ESEDRE_BUNDLE_PATH%" %*
  goto :eof
)
if exist "%~dp0..\\dist\\esedre.mjs" (
  node "%~dp0..\\dist\\esedre.mjs" %*
  goto :eof
)
if exist "%~dp0..\\..\\esedre\\dist\\esedre.mjs" (
  node "%~dp0..\\..\\esedre\\dist\\esedre.mjs" %*
  goto :eof
)
if exist "%~dp0..\\esedre\\dist\\esedre.mjs" (
  node "%~dp0..\\esedre\\dist\\esedre.mjs" %*
  goto :eof
)
if exist "%~dp0ese.mjs" (
  node "%~dp0ese.mjs" %*
  goto :eof
)
if exist "%~dp0..\\node_modules\\esedre\\dist\\esedre.mjs" (
  node "%~dp0..\\node_modules\\esedre\\dist\\esedre.mjs" %*
  goto :eof
)
if exist "%~dp0..\\node_modules\\.bin\\ese.cmd" (
  call "%~dp0..\\node_modules\\.bin\\ese.cmd" %*
  goto :eof
)
if exist "%~dp0..\\node_modules\\.bin\\esedre.cmd" (
  call "%~dp0..\\node_modules\\.bin\\esedre.cmd" %*
  goto :eof
)

where ese >nul 2>nul
if %ERRORLEVEL% equ 0 (
  call ese %*
  goto :eof
)

where esedre >nul 2>nul
if %ERRORLEVEL% equ 0 (
  call esedre %*
  goto :eof
)

call npx --yes esedre %*
goto :eof
`;

export const WRAPPER_PS1 = `# Esedre Autonomous Ticketing & Project Planning Engine Wrapper (PowerShell)
$ErrorActionPreference = "Stop"

# Ensure UTF-8 console output and pipeline encoding on Windows
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    [Console]::InputEncoding  = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ($env:ESEDRE_BUNDLE_PATH -and (Test-Path $env:ESEDRE_BUNDLE_PATH)) {
    & node $env:ESEDRE_BUNDLE_PATH @args
    exit $LASTEXITCODE
}

$inRepoEsedre = Join-Path $scriptDir "..\\dist\\esedre.mjs"
if (Test-Path $inRepoEsedre) {
    & node $inRepoEsedre @args
    exit $LASTEXITCODE
}
$siblingEsedre = Join-Path $scriptDir "..\\..\\esedre\\dist\\esedre.mjs"
if (Test-Path $siblingEsedre) {
    & node $siblingEsedre @args
    exit $LASTEXITCODE
}
$distEsedre = Join-Path $scriptDir "..\\esedre\\dist\\esedre.mjs"
if (Test-Path $distEsedre) {
    & node $distEsedre @args
    exit $LASTEXITCODE
}
$eseMjsLauncher = Join-Path $scriptDir "ese.mjs"
if (Test-Path $eseMjsLauncher) {
    & node $eseMjsLauncher @args
    exit $LASTEXITCODE
}
$nodeModulesEsedre = Join-Path $scriptDir "..\\node_modules\\esedre\\dist\\esedre.mjs"
if (Test-Path $nodeModulesEsedre) {
    & node $nodeModulesEsedre @args
    exit $LASTEXITCODE
}
$localBin = Join-Path $scriptDir "..\\node_modules\\.bin\\ese.cmd"
if (Test-Path $localBin) {
    & $localBin @args
    exit $LASTEXITCODE
}
$localEsedreBin = Join-Path $scriptDir "..\\node_modules\\.bin\\esedre.cmd"
if (Test-Path $localEsedreBin) {
    & $localEsedreBin @args
    exit $LASTEXITCODE
}
if (Get-Command "ese" -ErrorAction SilentlyContinue) {
    & ese @args
    exit $LASTEXITCODE
}
if (Get-Command "esedre" -ErrorAction SilentlyContinue) {
    & esedre @args
    exit $LASTEXITCODE
}
& npx --yes esedre @args
exit $LASTEXITCODE
`;

export const WRAPPER_BASH = `#!/usr/bin/env bash
# Esedre Autonomous Ticketing & Project Planning Engine Wrapper (POSIX)
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.local/bin"
if [ -n "$ESEDRE_BUNDLE_PATH" ] && [ -f "$ESEDRE_BUNDLE_PATH" ]; then
  exec node "$ESEDRE_BUNDLE_PATH" "$@"
fi
set -e
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"

if [ -f "$DIR/../dist/esedre.mjs" ]; then
  exec node "$DIR/../dist/esedre.mjs" "$@"
fi
if [ -f "$DIR/../../esedre/dist/esedre.mjs" ]; then
  exec node "$DIR/../../esedre/dist/esedre.mjs" "$@"
fi
if [ -f "$DIR/../esedre/dist/esedre.mjs" ]; then
  exec node "$DIR/../esedre/dist/esedre.mjs" "$@"
fi
if [ -f "$DIR/ese.mjs" ] && command -v node >/dev/null 2>&1; then
  exec node "$DIR/ese.mjs" "$@"
fi
if [ -f "$DIR/../node_modules/esedre/dist/esedre.mjs" ]; then
  exec node "$DIR/../node_modules/esedre/dist/esedre.mjs" "$@"
fi
if [ -f "$DIR/../node_modules/.bin/ese" ]; then
  exec "$DIR/../node_modules/.bin/ese" "$@"
fi
if [ -f "$DIR/../node_modules/.bin/esedre" ]; then
  exec "$DIR/../node_modules/.bin/esedre" "$@"
fi
if command -v ese >/dev/null 2>&1; then
  exec ese "$@"
fi
if command -v esedre >/dev/null 2>&1; then
  exec esedre "$@"
fi
exec npx --yes esedre "$@"
`;

export const ESE_WRAPPER_CMD = `@echo off
REM Ese CLI short alias wrapper for Esedre (Windows CMD)
call "%~dp0esedre.cmd" %*
exit /b %ERRORLEVEL%
`;

export const ESE_WRAPPER_PS1 = `# Ese CLI short alias wrapper for Esedre (PowerShell)
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    [Console]::InputEncoding  = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ($env:ESEDRE_BUNDLE_PATH -and (Test-Path $env:ESEDRE_BUNDLE_PATH)) {
    & node $env:ESEDRE_BUNDLE_PATH @args
    exit $LASTEXITCODE
}
& (Join-Path $scriptDir "esedre.ps1") @args
exit $LASTEXITCODE
`;

export const ESE_WRAPPER_BASH = `#!/usr/bin/env bash
# Ese CLI short alias wrapper for Esedre (POSIX)
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
exec "$DIR/esedre" "$@"
`;

export const HISTORIC_SKILL_HASHES: string[] = [
  '8611116c276fdfb598b965c716b251ce7c77c7f7',
  '05f129fb6e06a18df00215af105567abcbf0bc67',
  '5d330ecf8fc96f383946e0351adb60378afa70f0',
  '23716c9db561e52e5115dc364fe154d3a7bc1e23',
  '75d50d5f9cf9348cca9d9b2466e04cf7992ef17e',
  'd0bd99ea93d9c65245b3be51188d4bc153024092',
  'e5d4fe4f2ae0bd464bad877ea1e5ab63cef747fa',
  'd25597e8c2c26cdc5873e5dbf02335032db07580',
  'b388a920b2bec50bba0117d18ea789ec1ddaf4e9',
  '1a717acbc6173cf6a598dff7dd0b52d521673972',
  'dc489ccd6abfe648981bb51b4eb4629a8b709960',
  '0911ec35ebca3d14be9f1b6c8b14a4fe730ae7db',
  'c218071f65eeacd7e1359e763b914cef5f37c34e',
  'b7fea0b4eda9615e307608237900425bd7c4b179',
  '3ba165aea0dd8bfb16461f72799bb3f435acc2bd',
  'f85188ccf5600d0ecc59c51406a34c7ac54a165f',
  'c63e3a0925ecd62e7cc6239a20e3f0441d9c98f1',
  '927dbed0a657200ca5f5103862af85b8c0dbbf21',
  '8d5b7c4b01d5a72421c243f136ca09ee46f1d039',
  '9f36de574882ed16a51287456e0df40b86270c59',
];


export const ESEDRE_SKILL_TEMPLATE = `---
name: esedre
description: Tooling and workflow reference for interacting with the Esedre developer ticketing and roadmap system. Use this skill whenever inspecting planned work, viewing ticket specs, updating implementation plans, or posting developer notes.
---

# Esedre Planning & Roadmap Workflow

Esedre is the developer ticketing and LLM coding partner coordination platform. Interact with tickets for this workspace via the local snapshot (\`.esedre/snapshot.json\`), Esedre MCP tools (\`esedre_*\`), in-repo shell wrappers in \`.esedre/\` (\`.esedre/ese\` on POSIX/macOS/Linux/Git Bash, or \`.\\.esedre\\ese.cmd\` on Windows PowerShell/CMD), or the global \`ese\` CLI.

## 0. Authoritative Ingress Hierarchy & Zero-Latency Context (\`.esedre/snapshot.json\`)

All ticket discovery, inspection, and state management strictly follow this positive ingress hierarchy:

1. **Step 1 (Default for Read-Only Inspection) - Local Snapshot Projection**:
   Always read \`.esedre/snapshot.json\` in the workspace root first. It provides an immediate, zero-latency local index containing all active and completed tickets, summaries (for non-terminal tickets), links, plan presence (\`hasPlan: boolean\`), revision numbers, hashes (\`sha1\`), completion dates (\`completedAt\`), and staleness metrics (\`daysSinceUpdate\`). Full plan markdown (\`planMarkdown\`) and parsed specification arrays (\`breakdown\`, \`technicalDetails\`, \`openQuestions\`, \`comments\`) are intentionally omitted from the default snapshot to keep it compact; fetch them via \`esedre_get_ticket\` / \`esedre_get_plan\` (or pass \`includePlans: true\` / \`--include-plans\` when embedding plans).
2. **Step 2 (Dynamic Queries & State Mutations) - Esedre MCP Tools**:
   Use first-class MCP tools when active in the session (\`esedre_list_tickets\`, \`esedre_get_ticket\`, \`esedre_get_plan\`, \`esedre_save_plan\`, \`esedre_update_ticket\`, \`esedre_move_ticket\`, \`esedre_claim_ticket\`, \`esedre_renew_lease\`, \`esedre_release_ticket\`, \`esedre_list_leases\`, \`esedre_add_comment\`, \`esedre_update_comment\`, \`esedre_delete_comment\`, \`esedre_snapshot\`). Mutating MCP tools automatically refresh \`.esedre/snapshot.json\` across affected authorized workspaces and return \`snapshotRefreshed: boolean\` plus \`refreshedProjects: string[]\` (scoped to \`allowedProjects\`), so you do not need to call \`esedre_snapshot\` manually after normal writes.
3. **Step 3 (Terminal & Script Fallback) - In-Repo CLI Wrapper**:
   - **POSIX (macOS, Linux, Git Bash, WSL)**: \`.esedre/ese <command>\` (e.g. \`.esedre/ese get\`, \`.esedre/ese plan\`, \`.esedre/ese update\`, \`.esedre/ese lease\`, \`.esedre/ese snapshot [--include-plans]\`).
   - **Windows (PowerShell / CMD)**: \`.\\.esedre\\ese.cmd <command>\` or \`.\\.esedre\\ese.ps1 <command>\` (do not invoke the extensionless POSIX script \`.esedre/ese\` directly in PowerShell or \`cmd.exe\`, as Windows will fail or prompt to select an application to open the file).
4. **Storage Boundary**:
   All agent interactions with roadmap tickets flow through the workspace snapshot projection (\`.esedre/snapshot.json\`), Esedre MCP tools, or in-repo CLI wrappers.

## 1. Model Context Protocol (MCP) Tools

When Esedre MCP is active in your agent session (\`.agents/mcp.json\` or \`.agents/mcp_config.json\`), use these tools directly:

| Tool | Purpose | Key Arguments |
|---|---|---|
| \`esedre_list_tickets\` | List roadmap tickets with filters | \`project\` (e.g. \`Core\`, \`Web\`, \`Esedre\`, or \`all\`), \`status\`, \`type\`, \`priority\`, \`milestone\`, \`release\` (\`"unreleased"\`, \`"none"\`, \`"released"\`, or version tag e.g. \`"v8.3.0"\`/\`"8.3.0"\`), \`featureFlag\`, \`leased\`, \`leasedBy\`, \`isBlocked\`, \`linkedTo\`, \`search\`, \`includePlan\`, \`compact\`, \`includeCompleted\` |
| \`esedre_get_ticket\` | Full specification, summary, comments, links, lease, \`hasPlan\`, revision & sha1 (omits \`planMarkdown\` and \`detail.raw\` by default; use \`esedre_get_plan\` or \`includePlan: true\` for plans, and \`detail.hasUnparsedMarkdown: true\` hints code blocks/tables) | \`ticketId\` (numeric e.g. \`12\` or compound e.g. \`Core-12\`), \`project\`, \`includePlan\`, \`includeRaw\` |
| \`esedre_get_plan\` | Read active implementation plan markdown (preferred tool when inspecting a ticket plan) | \`ticketId\` (numeric or compound), \`project\` |
| \`esedre_save_plan\` | Save implementation plan markdown with OCC | \`ticketId\`, \`planMarkdown\`/\`plan\`/\`content\`, \`lastHash\` |
| \`esedre_create_ticket\` | Mint one or more tickets with auto sequential IDs (supports \`tickets[]\` atomic batch mode with single snapshot refresh, retro-ticketing \`status\`, and initial \`comment\`/\`notes\` at revision 1; omits \`detail\`, \`comments\`, and \`planMarkdown\` unless \`includeDetails\`/\`includePlan\`/\`includeContent: true\`) | \`title\` (max 48 chars) or \`tickets[]\`, \`type\`, \`project\`, \`status\`, \`priority\`, \`milestone\`, \`release\`, \`featureFlag\`, \`effort\`, \`summary\`, \`detail\`, \`plan\`, \`comment\`/\`notes\`, \`branch\`, \`commit\`/\`commits\`, \`pr\`/\`prs\`, \`links\` (\`[{ relation, targetTicketId }]\`), \`includeDetails\`, \`includePlan\`, \`includeContent\`, \`includeRaw\` |
| \`esedre_update_ticket\` | Update one or more tickets' attributes & Git provenance with OCC (pass \`ticketIds[]\` + optional \`lastHashes\` to apply shared fields atomically with one snapshot refresh and compact receipt; single-ticket mode also supports \`title\`, \`summary\`, \`detail\`, \`plan\`, and \`lastHash\`) | \`ticketId\`/\`ticketIds\`, \`status\`, \`type\`, \`priority\`, \`milestone\`, \`release\`, \`title\`, \`summary\`, \`detail\`, \`detailMarkdown\`, \`plan\`, \`branch\`, \`commit\`/\`commits\`, \`unlinkCommit\`, \`pr\`/\`prs\`, \`unlinkPr\`, \`comment\`, \`links\`, \`complexity\`, \`effort\`, \`inDevelopment\`, \`featureFlag\`, \`lastHash\`/\`lastHashes\`, \`includePlan\`, \`includeDetails\`, \`includeContent\`, \`includeRaw\` |
| \`esedre_claim_ticket\` | Claim an ephemeral TTL lease on one or more tickets (\`In Development\`, returns updated \`sha1\` & \`revision\`, preserves OCC \`lastHash\` continuity, adopts pre-claimed leases on matching same-host \`sessionId\`, and supports \`ticketIds[]\` atomic batch claiming with one snapshot refresh) | \`ticketId\`/\`ticketIds\`, \`holder\`/\`workerId\`, \`agentType\`/\`system\`, \`sessionId\`, \`ttlMinutes\`, \`branch\`, \`force\`, \`project\` |
| \`esedre_renew_lease\` | Extend one or more active ticket lease TTLs (supports \`ticketIds[]\` atomic batch renewal with one snapshot refresh; recognizes matching \`holder\` or same-host \`sessionId\` relay ownership) | \`ticketId\`/\`ticketIds\`, \`holder\`/\`workerId\`, \`sessionId\`, \`system\`, \`ttlMinutes\`, \`force\`, \`project\` |
| \`esedre_release_ticket\` | Release one or more ticket leases (supports \`ticketIds[]\` atomic batch release with one snapshot refresh; recognizes matching \`holder\` or same-host \`sessionId\`), retain lease \`branch\` on \`Completed\`, and optionally record \`release\` / commits / PRs | \`ticketId\`/\`ticketIds\`, \`holder\`/\`workerId\`, \`sessionId\`, \`system\`, \`finalStatus\`, \`release\`, \`branch\`, \`commit\`/\`commits\`, \`pr\`/\`prs\`, \`notes\`, \`force\`, \`project\` |
| \`esedre_list_leases\` | List all active unexpired ticket leases | \`project\` |
| \`esedre_link_ticket\` | Establish bi-directional ticket relationship(s) | \`sourceTicketId\`/\`id\`, \`relation\` (\`relates-to\` \\| \`blocks\` \\| \`parent-of\` \\| \`duplicates\`), \`targetTicketId\`/\`targetTicketIds\`, \`author\` |
| \`esedre_unlink_ticket\` | Remove bi-directional ticket relationship(s) | \`sourceTicketId\`/\`id\`, \`targetTicketId\`/\`targetTicketIds\`, \`relation\` |
| \`esedre_move_ticket\` | Move ticket(s) to another project (clones spec/plan/notes/attachments & migrates links; marks original \`Rejected\` & unlinks source milestone) | \`ticketId\`/\`ticketIds\`, \`targetProject\`/\`to\`, \`linkOriginal\` (default \`true\`), \`milestoneMode\` (\`clone\` \\| \`select\` \\| \`keep\` \\| \`clear\`), \`milestone\`, \`force\` |
| \`esedre_list_milestones\` | List project milestones and deliverables progress (\`totalTickets\`, \`completedTickets\`, \`progressPercent\`) | \`project\` |
| \`esedre_get_milestone\` | Get milestone specs, umbrella flag, and member tickets (pass \`compact: true\` to omit verbose summaries and \`links[]\`) | \`milestoneId\` (numeric or title), \`project\`, \`compact\`, \`includeDetails\`, \`includeComments\`, \`includePlan\`, \`includeRaw\` |
| \`esedre_create_milestone\` | Create a project milestone with optional umbrella flag | \`title\`, \`project\`, \`featureFlag\`, \`status\`, \`targetDate\`, \`description\` |
| \`esedre_update_milestone\` | Update milestone status, umbrella flag, or title | \`milestoneId\`, \`project\`, \`title\`, \`featureFlag\`, \`status\`, \`targetDate\`, \`description\` |
| \`esedre_release_notes\` | Read-only release rollup & grouped changelog compiler (omit \`release\`/\`"all"\` to list releases + \`unreleasedCompletedCount\`; pass \`"unreleased"\` or version tag for grouped notes with hydrated summaries) | \`project\`, \`release\`, \`format\` (\`"json"\` \\| \`"md"\`), \`includeCommits\` |
| \`esedre_cut_release\` | Atomically stamp unreleased \`Completed\` tickets (or \`ticketIds[]\`/\`branch\` subset) into a release version and update \`releases.json\` | \`version\`, \`project\`, \`ticketIds\`, \`branch\`, \`tag\`, \`notes\`, \`dryRun\` |
| \`esedre_add_comment\` | Append developer or agent comment (auto-normalizes single-line escaped \`\\\\n\` line breaks) | \`ticketId\`, \`text\`/\`content\`/\`comment\`, \`file\`, \`author\` |
| \`esedre_update_comment\` | Edit an existing ticket comment by \`commentId\` | \`ticketId\`, \`commentId\`, \`text\`/\`content\`/\`comment\`, \`file\`, \`author\` |
| \`esedre_delete_comment\` | Delete an existing ticket comment by \`commentId\` | \`ticketId\`, \`commentId\` |
| \`esedre_snapshot\` | Regenerate \`.esedre/snapshot.json\` on disk (e.g. in secondary Git worktrees, after external hub pulls, or with plans) and return compact confirmation summary with \`refreshedProjects[]\` | \`project\` (optional, comma-separated, or \`all\`), \`projects\` (\`string[]\`), \`includePlans\` |

## 2. Core CLI Commands (Fallback via \`run_command\`)

Both \`esedre\` and \`ese\` work interchangeably. On POSIX shells use \`.esedre/ese <command>\`; on Windows PowerShell or CMD use \`.\\.esedre\\ese.cmd <command>\` (or \`.\\.esedre\\ese.ps1 <command>\`):

### List Tickets
\`\`\`bash
.esedre/ese list [-p|--project <code|all>] [-s|--status <status>] [-t|--type <type>] [-P|--priority <priority>] [-m|--milestone <name|none>] [-R|--release <ver|unreleased|none|released>] [--flag <flag|none>] [--blocked] [--leased] [--leased-by <holder>] [--linked-to <ticketKey>] [-q|--search <q>] [--compact] [--include-completed | --no-include-completed] [--json]
\`\`\`

### Read Ticket Details
\`\`\`bash
.esedre/ese get <ticketId...> [--json]
\`\`\`

### Read or Update Implementation Plans
\`\`\`bash
.esedre/ese plan <ticketId> [--json]
.esedre/ese plan <ticketId> --file <planFilePath> [--json]
.esedre/ese plan <ticketId> --set "<markdownContent>" [--last-hash <hash>] [--json]
\`\`\`

### Create a Ticket
\`\`\`bash
.esedre/ese create --title "..." [-p|--project <code>] [-s|--status <status>] [-t|--type Feature] [-P|--priority High] [-m|--milestone <name>] [--flag <flag>] [--complexity Medium] [--effort "2.0 - 4.0 hours"] [--detail "<md>"] [--file <path>] [--comment "..."] [--branch <b>] [--commit <sha|HEAD|url>] [--pr <n|url>] [--link <relation>:<targetId>] [--json]
\`\`\`

### Update Ticket Status & Attributes
\`\`\`bash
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
\`\`\`

### Ticket Specification (\`detail.md\`) Sections
When authoring or updating a ticket's \`detail.md\` (via \`--detail\`, \`--file\`, or \`esedre_update_ticket\`), the specification parser and UI recognize both \`##\` and \`###\` headings (and preserve custom headings such as \`## Problem\`, \`## Proposed Solution\`, or \`## Acceptance Criteria\` in \`detail.breakdown\`):
- \`### Summary\`: Concise overview of the problem or feature (projected into \`.esedre/snapshot.json\` for non-terminal tickets).
- \`### Feature Breakdown\` (or aliases \`### Task Breakdown\`, \`### Fix Breakdown\`, \`### Implementation Breakdown\`): Numbered or bulleted deliverables and fix steps (indented sub-bullets are preserved under their parent item). Use \`### Fix Breakdown\` or \`### Task Breakdown\` naturally for \`Bug\` and \`Tools\` tickets.
- \`### Technical Details\` (or \`### Technical Details & Architecture\`): Bold-keyed architectural notes (e.g. \`- **Architecture**: ...\`, \`- **Key Modules**: ...\`, \`- **Root Cause**: ...\`, \`- **Technical Detail**: ...\`).
- \`### Open Questions\` (or \`### Open Questions & Decisions\`): Unresolved design questions (\`- **QuestionId**: Question text?\`), which populate \`detail.openQuestions[]\` in \`esedre_get_ticket\` / \`ese get\`.

### Ticket Leases (\`ese lease\`)
\`\`\`bash
.esedre/ese lease claim <ticketId...> [--worker-id <id>] [--session-id <id>] [--system <name>] [--ttl <minutes>] [--branch <branch>] [--force] [--json]
.esedre/ese lease renew <ticketId...> [--worker-id <id>] [--session-id <id>] [--system <name>] [--ttl <minutes>] [--force] [--json]
.esedre/ese lease release <ticketId...> [--worker-id <id>] [--session-id <id>] [--system <name>] [--status <Completed|Planned>] [--release <ver>] [--commit <sha|HEAD|url>] [--pr <n|url>] [--notes "..."] [--force] [--json]
.esedre/ese lease list [-p|--project <code|all>] [--json]
# Top-level aliases (also support multiple ticket IDs): ese claim, ese renew, ese release, ese leases
\`\`\`

### Append, Edit, or Delete Comments
\`\`\`bash
.esedre/ese comment <ticketId> "Verified implementation." --author "Agent" [--json]
.esedre/ese comment <ticketId> --file <commentFilePath> --author "Agent" [--json]
.esedre/ese comment <ticketId> --text "Verified implementation." --author "Agent" [--json]
.esedre/ese comment edit <ticketId> <commentId> "Updated verification note." [--json]
.esedre/ese comment delete <ticketId> <commentId> [--json]
\`\`\`

### Link, Unlink, or Move Tickets
\`\`\`bash
.esedre/ese link <sourceId> <relation> <targetId...> [--author "..."] [--json]
.esedre/ese unlink <sourceId> <targetId...> [--relation <relation>] [--json]
.esedre/ese move <ticketId...> --to <project> [--link | --no-link] [--milestone-mode <clone|select|keep|clear>] [-m <milestone|none>] [--json]
# Supported relations: relates-to, blocks, parent-of, duplicates
# Inverse reciprocal links are automatically synchronized.
\`\`\`

### Manage Milestones & Umbrella Feature Flags
\`\`\`bash
.esedre/ese milestone list [-p|--project <code>] [--json]
.esedre/ese milestone get <id|title> [-p|--project <code>] [--compact] [--include-details] [--include-comments] [--include-plan] [--include-raw] [--json]
.esedre/ese milestone create --title "..." [-p|--project <code>] [--flag <flag>] [--status <status>] [--target-date <YYYY-MM-DD>] [--description "..."] [--json]
.esedre/ese milestone update <id|title> [-p|--project <code>] [--title "..."] [--flag <flag|none>] [--status <status>] [--target-date <YYYY-MM-DD>] [--description "..."] [--json]
.esedre/ese milestone delete <id|title> [-p|--project <code>] [--json]
\`\`\`

### Manage Releases & Unreleased Rollups
\`\`\`bash
.esedre/ese release list [-p|--project <code>] [--json]
.esedre/ese release notes [unreleased|<version>] [-p|--project <code>] [--format <md|json>] [--json]
.esedre/ese release cut <version> [-p|--project <code>] [--tickets <id,...>] [--branch <b>] [--tag <tag>] [--notes "..."] [--dry-run] [--json]
\`\`\`

### Regenerate Snapshot
\`\`\`bash
# Returns compact confirmation receipt in --json mode; pass --full to stream the full ProjectSnapshot payload
.esedre/ese snapshot [-p|--project <code|c1,c2|all>] [--projects <c1,c2>] [-a|--all] [--include-plans] [--full] [--json]
.esedre/ese refresh [-p|--project <code|c1,c2|all>] [--projects <c1,c2>] [-a|--all] [--include-plans] [--full] [--json]
\`\`\`
Each Git checkout or secondary \`git worktree\` maintains its own \`.gitignored\` \`.esedre/snapshot.json\`. Fresh checkouts and worktrees hydrate lazily on the first MCP read (\`ensureProjectSnapshotsIfMissing\`); when switching into an existing secondary worktree or after pulling external data hub commits, run \`esedre_snapshot\` (or \`.esedre/ese snapshot\`) to refresh that checkout on demand.

### Server Lifecycle & Daemon Management
\`\`\`bash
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
\`\`\`

## 3. Embedded View & Theme Token Contract

When embedding \`<PlannedWorkView />\` inside a host app (e.g. \`PlannedWorkModal.tsx\`):

### Zero-Effort Drop-in (Default Fallback)
\`PlannedWorkView\` incorporates an internal CSS fallback bridge (\`.esedre-host-bridge\` / \`.esedre-theme-root\` with \`ESEDRE_THEME_FALLBACK_CSS\`).
If an embedding application supplies **zero CSS variables**, the component automatically falls back to clean, high-contrast light or dark themes matching the user's OS preference (\`prefers-color-scheme: dark\`) or host \`.dark\` / \`[data-theme="night"]\` classes.

### Theme Token Customization
If the host application declares any or all of the 12 core design tokens on \`:root\` or an ancestor container, \`PlannedWorkView\` automatically adopts them:
- **Surface**: \`--bg-surface\`, \`--bg-surface-elevated\`, \`--bg-input\`
- **Borders**: \`--border-subtle\`, \`--border-strong\`, \`--border-accent\`
- **Text**: \`--text-primary\`, \`--text-secondary\`, \`--text-muted\`
- **Accent**: \`--accent-primary\`, \`--accent-bg-subtle\`, \`--accent-border-subtle\`

## 4. Safety & Invariants
- **Always use \`--json\`** for CLI programmatic inspection.
- **Optimistic Concurrency**: Writes support \`--last-hash <hash>\` to prevent overwriting concurrent updates.
- **Ticket Leases (\`ese lease\`)**: Claim a lease (\`ese lease claim <id>\` or \`esedre_claim_ticket\`) when starting active work so concurrent agent sessions or subagents do not collide on the same ticket, and release it (\`ese lease release <id>\`) upon completion.
- **Universal Type Naming**: Always use \`type\` (\`Feature\`, \`Platform\`, \`Tools\`, \`Idea\`, \`Bug\`). The legacy name \`category\` is deprecated.
- **Ticket Priority**: The \`priority\` field is optional (\`Critical\`, \`High\`, \`Medium\`, \`Low\`, or unset/null). Backwards compatible with legacy tickets lacking a priority field. To clear via CLI use \`-P none\` or \`--priority none\` (in code/MCP, pass \`null\` or \`'none'\`).
- **Milestones & Umbrella Feature Flags**: Milestones group tickets into deliverables with completion metrics. Milestones can declare an optional umbrella feature flag which member tickets inherit automatically. Unlinking a ticket (\`-m none\`) removes inherited flags.
- **Compound IDs for Multi-Project Portfolios**: In \`project=all\`, ticket IDs are \`\${projectCode}-\${id}\` (e.g. \`Core-1\`, \`Esedre-1\`). DOM anchors strictly use \`feature-card-\${projectCode}-\${id}\`.
- **Never delete tickets** directly via filesystem.
- **Workspace Scoping**: An LLM coding partner operates strictly within the authorized project scope declared in the local repository configuration. Central repository linking and system-level configuration are managed separately; focus roadmap work, implementation plans, and verification notes on this project.
- **Secret Developer Hash Route (\`#/planner\`, \`#/plan\`, \`#planner\`, \`#plan\`)**:
  - In web applications embedding Esedre (such as your host web app), \`#/planner\` and \`#/plan\` serve as direct secret developer entry routes.
  - **SEO Invariant**: These developer routes are private and MUST NEVER be exposed in \`sitemap.xml\`, \`robots.txt\`, \`llms.txt\`, or public navigation links.
  - The URL hash is preserved across hard page refreshes (F5) without falling back to \`#/chat\` or other views.
`;

export type ViteProxyStatus = 'CONFIGURED' | 'ALREADY_CONFIGURED' | 'SKIPPED' | 'MANUAL_REQUIRED' | 'NOT_APPLICABLE';

export interface ConfigureOptions {
  projectCode?: string;
  projectName?: string;
  allowedProjects?: string[];
  dataDir?: string | string[];
  port?: number;
  setupMcp?: boolean;
  setupProxy?: boolean;
  force?: boolean;
}

export const AGENT_RULE_MAX_BYTES = 24000;

export interface AgentRuleSizeWarning {
  file: string;
  bytes: number;
  limitBytes: number;
  message: string;
}

export function checkAgentRuleSizes(targetDir: string): AgentRuleSizeWarning[] {
  const candidates = [
    'AGENTS.md',
    'GEMINI.md',
    '.agents/AGENTS.md',
    '.agents/GEMINI.md',
    '.gemini/GEMINI.md',
  ];
  const warnings: AgentRuleSizeWarning[] = [];
  for (const rel of candidates) {
    const fullPath = path.join(targetDir, rel);
    if (fs.existsSync(fullPath)) {
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && stat.size > AGENT_RULE_MAX_BYTES) {
          warnings.push({
            file: rel,
            bytes: stat.size,
            limitBytes: AGENT_RULE_MAX_BYTES,
            message: `${rel} is ${stat.size.toLocaleString()} bytes (exceeds ${AGENT_RULE_MAX_BYTES.toLocaleString()}-byte agent rule context limit and will be truncated; extract detailed specs into .agents/skills/<name>/SKILL.md).`,
          });
        }
      } catch {}
    }
  }
  return warnings;
}

export interface ConfigureResult {
  esedreJsonCreatedOrUpdated: boolean;
  projectRegistered?: boolean;
  projectName?: string;
  wrappersPlanted: boolean;
  gitignoreUpdated: boolean;
  mcpConfigured: boolean;
  skillConfigured: boolean;
  skillStatus: ContentStatus;
  viteProxyStatus: ViteProxyStatus;
  viteConfigFile?: string;
  recommendedProxySnippet?: string;
  globalStoreStatus: 'ready' | 'warning';
  globalStorePath: string;
  globalStoreError?: string;
  ruleSizeWarnings: AgentRuleSizeWarning[];
}

export const ESE_MJS_LAUNCHER = `#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
const scriptPath = fileURLToPath(import.meta.url);
const scriptDir = path.dirname(scriptPath);
const cwd = process.cwd();
const localWrapper = path.resolve(cwd, '.esedre/ese.mjs');
const localWrapperDir = fs.existsSync(localWrapper) ? path.dirname(localWrapper) : path.join(cwd, '.esedre');
let configuredRepoBundle = '';
try {
  const cfgPaths = [
    path.join(scriptDir, 'config.json'),
    ...(process.env.ESEDRE_GLOBAL_DIR
      ? [path.join(process.env.ESEDRE_GLOBAL_DIR, 'config.json')]
      : [path.join(os.homedir(), '.esedre', 'config.json')]),
  ];
  for (const cp of cfgPaths) {
    if (fs.existsSync(cp)) {
      const cfg = JSON.parse(fs.readFileSync(cp, 'utf-8'));
      const projects = cfg?.projects && typeof cfg.projects === 'object' ? cfg.projects : {};
      const matchKey = Object.keys(projects).find((k) => k.trim().toLowerCase() === 'esedre');
      const repo = matchKey ? projects[matchKey] : undefined;
      if (typeof repo === 'string' && repo.trim()) {
        const expanded = repo.startsWith('~/') || repo.startsWith('~\\\\') ? path.join(os.homedir(), repo.slice(2)) : repo;
        const candidate = path.resolve(expanded, 'dist/esedre.mjs');
        if (fs.existsSync(candidate)) {
          configuredRepoBundle = candidate;
          break;
        }
      }
    }
  }
} catch {}
const candidates = [
  ...(process.env.ESEDRE_BUNDLE_PATH ? [process.env.ESEDRE_BUNDLE_PATH] : []),
  path.resolve(localWrapperDir, '../dist/esedre.mjs'),
  path.resolve(localWrapperDir, '../../esedre/dist/esedre.mjs'),
  path.resolve(localWrapperDir, '../esedre/dist/esedre.mjs'),
  path.resolve(scriptDir, '../dist/esedre.mjs'),
  path.resolve(scriptDir, '../../esedre/dist/esedre.mjs'),
  path.resolve(scriptDir, '../esedre/dist/esedre.mjs'),
  ...(configuredRepoBundle ? [configuredRepoBundle] : []),
  path.resolve(localWrapperDir, '../node_modules/esedre/dist/esedre.mjs'),
  path.resolve(scriptDir, '../node_modules/esedre/dist/esedre.mjs'),
  ...(process.env.APPDATA ? [path.join(process.env.APPDATA, 'npm', 'node_modules', 'esedre', 'dist', 'esedre.mjs')] : []),
  ...(process.env.NPM_CONFIG_PREFIX ? [
    path.join(process.env.NPM_CONFIG_PREFIX, 'lib', 'node_modules', 'esedre', 'dist', 'esedre.mjs'),
    path.join(process.env.NPM_CONFIG_PREFIX, 'node_modules', 'esedre', 'dist', 'esedre.mjs'),
  ] : []),
  path.resolve(path.dirname(process.execPath), '../lib/node_modules/esedre/dist/esedre.mjs'),
  path.resolve(path.dirname(process.execPath), 'node_modules/esedre/dist/esedre.mjs'),
  '/opt/homebrew/lib/node_modules/esedre/dist/esedre.mjs',
  '/usr/local/lib/node_modules/esedre/dist/esedre.mjs',
];
const resolvedBundle = candidates.find((p) => fs.existsSync(p));
if (resolvedBundle) {
  process.argv[1] = resolvedBundle;
  await import(pathToFileURL(resolvedBundle).href);
} else {
  const args = process.argv.slice(2);
  const child = spawn('npx', ['--yes', 'esedre', ...args], { stdio: 'inherit', shell: process.platform === 'win32' });
  child.on('exit', (code) => process.exit(code ?? 1));
  child.on('error', () => process.exit(1));
}
`;

export function ensureGlobalEseLauncherScript(globalDir = getGlobalConfigDir()): string {
  if (!fs.existsSync(globalDir)) {
    fs.mkdirSync(globalDir, { recursive: true });
  }
  const scriptPath = path.join(globalDir, 'ese.mjs');
  fs.writeFileSync(scriptPath, ESE_MJS_LAUNCHER.replace(/\r\n/g, '\n'), 'utf-8');
  try {
    fs.chmodSync(scriptPath, 0o755);
  } catch {}
  return scriptPath;
}

export function plantWrappers(targetDir: string): void {
  const esedreDir = path.join(targetDir, '.esedre');
  fs.mkdirSync(esedreDir, { recursive: true });

  const wrappers = [
    { name: 'esedre.cmd', content: WRAPPER_CMD, exec: false },
    { name: 'esedre.ps1', content: WRAPPER_PS1, exec: false },
    { name: 'esedre', content: WRAPPER_BASH, exec: true },
    { name: 'ese.cmd', content: ESE_WRAPPER_CMD, exec: false },
    { name: 'ese.ps1', content: ESE_WRAPPER_PS1, exec: false },
    { name: 'ese', content: ESE_WRAPPER_BASH, exec: true },
    { name: 'ese.mjs', content: ESE_MJS_LAUNCHER, exec: true },
    { name: '.gitattributes', content: `# Ensure POSIX shell wrappers and universal Node launchers always use LF line endings\nese text eol=lf\nesedre text eol=lf\n*.mjs text eol=lf\n*.cmd text eol=crlf\n*.ps1 text eol=crlf\n`, exec: false },
  ];

  for (const w of wrappers) {
    const fullPath = path.join(esedreDir, w.name);
    fs.writeFileSync(fullPath, w.exec || w.name === '.gitattributes' ? w.content.replace(/\r\n/g, '\n') : w.content, 'utf-8');
    if (w.exec) {
      try {
        fs.chmodSync(fullPath, 0o755);
      } catch {}
    }
  }
}

export function setupGlobalAntigravityMcpConfig(options: { geminiDir?: string; globalDir?: string } = {}): boolean {
  const globalDir = options.globalDir || getGlobalConfigDir();
  try {
    ensureGlobalEseLauncherScript(globalDir);
  } catch {}

  const geminiDir =
    options.geminiDir ||
    process.env.ESEDRE_GEMINI_DIR ||
    (process.env.VITEST ? null : path.join(os.homedir(), '.gemini'));

  if (!geminiDir || !fs.existsSync(geminiDir)) {
    return false;
  }

  try {
    const configDir = path.join(geminiDir, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    const mcpConfigPath = path.join(configDir, 'mcp_config.json');

    let configObj: any = { mcpServers: {} };
    if (fs.existsSync(mcpConfigPath)) {
      try {
        configObj = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf-8'));
        if (!configObj || typeof configObj !== 'object') configObj = {};
        if (!configObj.mcpServers || typeof configObj.mcpServers !== 'object') {
          configObj.mcpServers = {};
        }
      } catch {
        configObj = { mcpServers: {} };
      }
    }

    const globalEseMjsPath = ensureGlobalEseLauncherScript(globalDir).replace(/\\/g, '/');
    const existing = configObj.mcpServers.esedre;
    const isUpToDateNodeLauncher =
      Boolean(existing) &&
      existing.command === 'node' &&
      Array.isArray(existing.args) &&
      existing.args.length === 2 &&
      existing.args[0] === globalEseMjsPath &&
      existing.args[1] === 'mcp';

    if (!isUpToDateNodeLauncher) {
      configObj.mcpServers.esedre = {
        command: 'node',
        args: [globalEseMjsPath, 'mcp'],
      };
      fs.writeFileSync(mcpConfigPath, JSON.stringify(configObj, null, 2) + '\n', 'utf-8');
    }

    ensureAntigravityPreToolHookScript(globalDir);
    ensureAntigravityPreToolHookScript(configDir);
    const hooksConfigPath = path.join(configDir, 'hooks.json');
    let hooksObj: Record<string, any> = {};
    if (fs.existsSync(hooksConfigPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(hooksConfigPath, 'utf-8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          hooksObj = parsed;
        }
      } catch {
        hooksObj = {};
      }
    }
    hooksObj['esedre-isolation'] = {
      PreToolUse: [
        {
          matcher: 'call_mcp_tool|list_resources|read_resource|.*esedre.*',
          hooks: [
            {
              type: 'command',
              command: 'node ./agy-pre-tool-hook.mjs',
              timeout: 5,
            },
          ],
        },
      ],
    };
    fs.writeFileSync(hooksConfigPath, JSON.stringify(hooksObj, null, 2) + '\n', 'utf-8');
    return true;
  } catch {
    return false;
  }
}

export function setupMcpConfig(targetDir: string, options: { geminiDir?: string } = {}): boolean {
  const agentsDir = path.join(targetDir, '.agents');
  fs.mkdirSync(agentsDir, { recursive: true });

  const writeConfigFile = (fileName: string): boolean => {
    const mcpConfigPath = path.join(agentsDir, fileName);
    let configObj: any = { mcpServers: {} };
    if (fs.existsSync(mcpConfigPath)) {
      try {
        configObj = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf-8'));
        if (!configObj.mcpServers) configObj.mcpServers = {};
      } catch {}
    }

    if (process.platform === 'win32') {
      configObj.mcpServers.esedre = {
        command: 'node',
        args: ['.esedre/ese.mjs', 'mcp'],
      };
    } else {
      configObj.mcpServers.esedre = {
        command: 'node',
        args: ['.esedre/ese.mjs', 'mcp'],
      };
    }

    try {
      fs.writeFileSync(mcpConfigPath, JSON.stringify(configObj, null, 2) + '\n', 'utf-8');
      return true;
    } catch {
      return false;
    }
  };

  const okLegacy = writeConfigFile('mcp_config.json');
  const okModern = writeConfigFile('mcp.json');
  setupGlobalAntigravityMcpConfig(options);
  return okLegacy && okModern;
}

export function setupSkill(targetDir: string, options: { force?: boolean } = {}): { status: ContentStatus; updated: boolean } {
  const skillDir = path.join(targetDir, '.agents', 'skills', 'esedre');
  fs.mkdirSync(skillDir, { recursive: true });
  const skillFile = path.join(skillDir, 'SKILL.md');

  if (!fs.existsSync(skillFile)) {
    fs.writeFileSync(skillFile, ESEDRE_SKILL_TEMPLATE, 'utf-8');
    return { status: 'LATEST', updated: true };
  }

  const currentContent = fs.readFileSync(skillFile, 'utf-8');
  const status = classifyContent(currentContent, ESEDRE_SKILL_TEMPLATE, HISTORIC_SKILL_HASHES);

  if (status === 'LATEST' && !options.force) {
    return { status, updated: false };
  }

  const hasBannedOrDeprecatedTerms =
    currentContent.includes('companion agent') ||
    currentContent.includes('companion LLM') ||
    currentContent.includes('openQuestions[]` in `.esedre/snapshot.json') ||
    currentContent.includes('tools/esedre.mjs') ||
    currentContent.includes('aellinsar/esedre-data') ||
    currentContent.includes('Profe-96') ||
    (currentContent.includes('# Esedre Planning & Roadmap Workflow') &&
      (!currentContent.includes('ese.cmd') ||
        !currentContent.includes('Fix Breakdown') ||
        !currentContent.includes('<ticketId...>') ||
        !currentContent.includes('--summary "Concise summary"') ||
        !currentContent.includes('<targetId...>') ||
        !currentContent.includes('hasPlan: boolean') ||
        !currentContent.includes('[-m|--milestone <name|none>] [--flag <flag|none>]') ||
        !currentContent.includes('--include-details') ||
        !currentContent.includes('--include-comments') ||
        !currentContent.includes('\`text\`/\`content\`/\`comment\`') ||
        !currentContent.includes('--content "Verified implementation."') ||
        !currentContent.includes('esedre_snapshot')));

  if (options.force || status === 'HISTORIC_DEFAULT' || status === 'MISSING' || hasBannedOrDeprecatedTerms) {
    fs.writeFileSync(skillFile, ESEDRE_SKILL_TEMPLATE, 'utf-8');
    return { status: 'LATEST', updated: true };
  }

  return { status, updated: false };
}

export const VITE_CONFIG_FILES = [
  'vite.config.ts',
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.mts',
  'vite.config.cjs',
];

export function findViteConfig(targetDir: string): string | null {
  for (const name of VITE_CONFIG_FILES) {
    const fullPath = path.join(targetDir, name);
    if (fs.existsSync(fullPath)) {
      return fullPath;
    }
  }
  return null;
}

export function getRecommendedViteProxySnippet(port: number = DEFAULT_ESEDRE_PORT): string {
  return `proxy: {
  '/esedre': {
    target: 'http://127.0.0.1:${port}',
    changeOrigin: true,
    rewrite: (path) => path.replace(/^\\/esedre/, ''),
  },
}`;
}

export function detectLineEnding(content: string): string {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

export function injectViteProxy(content: string, port: number = DEFAULT_ESEDRE_PORT): string | null {
  if (content.includes("'/esedre'") || content.includes('"/esedre"')) {
    return content;
  }

  const eol = detectLineEnding(content);

  // Case 1: Inside existing proxy: { ... }
  const proxyMatch = content.match(/(proxy\s*:\s*\{)/);
  if (proxyMatch && proxyMatch.index !== undefined) {
    const insertIdx = proxyMatch.index + proxyMatch[0].length;
    const snippet = `${eol}      '/esedre': {${eol}        target: 'http://127.0.0.1:${port}',${eol}        changeOrigin: true,${eol}        rewrite: (path) => path.replace(/^\\/esedre/, ''),${eol}      },`;
    return content.slice(0, insertIdx) + snippet + content.slice(insertIdx);
  }

  // Case 2: Inside existing server: { ... }
  const serverMatch = content.match(/(server\s*:\s*\{)/);
  if (serverMatch && serverMatch.index !== undefined) {
    const insertIdx = serverMatch.index + serverMatch[0].length;
    const snippet = `${eol}    proxy: {${eol}      '/esedre': {${eol}        target: 'http://127.0.0.1:${port}',${eol}        changeOrigin: true,${eol}        rewrite: (path) => path.replace(/^\\/esedre/, ''),${eol}      },${eol}    },`;
    return content.slice(0, insertIdx) + snippet + content.slice(insertIdx);
  }

  // Case 3: Inside returned config object (return { ... })
  const returnMatch = content.match(/(return\s*\{)/);
  if (returnMatch && returnMatch.index !== undefined) {
    const insertIdx = returnMatch.index + returnMatch[0].length;
    const snippet = `${eol}    server: {${eol}      proxy: {${eol}        '/esedre': {${eol}          target: 'http://127.0.0.1:${port}',${eol}          changeOrigin: true,${eol}          rewrite: (path) => path.replace(/^\\/esedre/, ''),${eol}        },${eol}      },${eol}    },`;
    return content.slice(0, insertIdx) + snippet + content.slice(insertIdx);
  }

  // Case 4: Inside defineConfig({ ... })
  const defineMatch = content.match(/(defineConfig\s*\(\s*\{)/);
  if (defineMatch && defineMatch.index !== undefined) {
    const insertIdx = defineMatch.index + defineMatch[0].length;
    const snippet = `${eol}  server: {${eol}    proxy: {${eol}      '/esedre': {${eol}        target: 'http://127.0.0.1:${port}',${eol}        changeOrigin: true,${eol}        rewrite: (path) => path.replace(/^\\/esedre/, ''),${eol}      },${eol}    },${eol}  },`;
    return content.slice(0, insertIdx) + snippet + content.slice(insertIdx);
  }

  // Case 5: Inside export default { ... }
  const exportMatch = content.match(/(export\s+default\s*\{)/);
  if (exportMatch && exportMatch.index !== undefined) {
    const insertIdx = exportMatch.index + exportMatch[0].length;
    const snippet = `${eol}  server: {${eol}    proxy: {${eol}      '/esedre': {${eol}        target: 'http://127.0.0.1:${port}',${eol}        changeOrigin: true,${eol}        rewrite: (path) => path.replace(/^\\/esedre/, ''),${eol}      },${eol}    },${eol}  },`;
    return content.slice(0, insertIdx) + snippet + content.slice(insertIdx);
  }

  return null;
}

export function configureViteProxy(
  targetDir: string,
  port: number = DEFAULT_ESEDRE_PORT,
  setupProxy?: boolean
): {
  status: ViteProxyStatus;
  configFile?: string;
  recommendedProxySnippet?: string;
} {
  const configPath = findViteConfig(targetDir);
  const snippet = getRecommendedViteProxySnippet(port);

  if (!configPath) {
    return {
      status: 'NOT_APPLICABLE',
      recommendedProxySnippet: snippet,
    };
  }

  const relativeName = path.basename(configPath);
  let content = '';
  try {
    content = fs.readFileSync(configPath, 'utf-8');
  } catch {
    return {
      status: 'MANUAL_REQUIRED',
      configFile: relativeName,
      recommendedProxySnippet: snippet,
    };
  }

  if (content.includes("'/esedre'") || content.includes('"/esedre"') ) {
    return {
      status: 'ALREADY_CONFIGURED',
      configFile: relativeName,
      recommendedProxySnippet: snippet,
    };
  }

  if (setupProxy !== true) {
    return {
      status: 'SKIPPED',
      configFile: relativeName,
      recommendedProxySnippet: snippet,
    };
  }

  const injected = injectViteProxy(content, port);
  if (!injected) {
    return {
      status: 'MANUAL_REQUIRED',
      configFile: relativeName,
      recommendedProxySnippet: snippet,
    };
  }

  try {
    fs.writeFileSync(configPath, injected, 'utf-8');
    return {
      status: 'CONFIGURED',
      configFile: relativeName,
      recommendedProxySnippet: snippet,
    };
  } catch {
    return {
      status: 'MANUAL_REQUIRED',
      configFile: relativeName,
      recommendedProxySnippet: snippet,
    };
  }
}

export function configureWorkspace(targetDir: string, options: ConfigureOptions = {}): ConfigureResult {
  const esedreDir = path.join(targetDir, '.esedre');
  if (!fs.existsSync(esedreDir)) {
    fs.mkdirSync(esedreDir, { recursive: true });
  }

  // 1. .esedre/esedre.json
  const esedreJsonPath = path.join(esedreDir, 'esedre.json');
    
  let existingRaw: any = null;
  if (fs.existsSync(esedreJsonPath)) {
    try {
      existingRaw = JSON.parse(fs.readFileSync(esedreJsonPath, 'utf-8'));
    } catch {}
  }

  let config: EsedreConfig;
  let projectCode = options.projectCode || existingRaw?.projectCode;
  if (existingRaw?.projectCode && options.projectCode && existingRaw.projectCode.toLowerCase() === options.projectCode.toLowerCase()) {
    projectCode = existingRaw.projectCode;
  }
  const projectName = options.projectName || existingRaw?.projectName || (projectCode ? projectCode : undefined);
  const dataDir = options.dataDir !== undefined ? options.dataDir : existingRaw?.dataDir;

  if (existingRaw) {
    config = migrateEsedreConfig(existingRaw, CURRENT_ESEDRE_VERSION);
    if (projectCode) config.projectCode = projectCode;
    if (projectName) config.projectName = projectName;
    if (dataDir) config.dataDir = dataDir;
    if (options.allowedProjects) {
      config.allowedProjects = options.allowedProjects;
    } else if (projectCode) {
      if (!config.allowedProjects) {
        config.allowedProjects = [projectCode];
      } else if (!config.allowedProjects.some((p) => p.toUpperCase() === projectCode.toUpperCase())) {
        config.allowedProjects.push(projectCode);
      }
    }
    if (options.port) config.port = options.port;
  } else {
    config = {
      version: CURRENT_ESEDRE_VERSION,
      projectCode: projectCode || undefined,
      projectName: projectName || undefined,
      allowedProjects: options.allowedProjects || (projectCode ? [projectCode] : undefined),
      dataDir: dataDir || undefined,
      port: options.port || undefined,
    };
  }

  fs.writeFileSync(esedreJsonPath, JSON.stringify(config, null, 2) + '\n', 'utf-8');

  // Ensure in-repo tickets directory and project descriptor if projectCode is present and no hub exists
  let projectRegistered = false;
  if (projectCode) {
    const hasExistingTicketsDir =
      fs.existsSync(path.join(targetDir, 'tickets')) ||
      fs.existsSync(path.join(targetDir, 'src', 'data', 'planning', 'tickets'));

    const ticketsDir = path.join(esedreDir, 'tickets');
    if (!hasExistingTicketsDir && !fs.existsSync(ticketsDir)) {
      fs.mkdirSync(ticketsDir, { recursive: true });
    }
    const inRepoPJson = path.join(esedreDir, 'project.json');
    if (!fs.existsSync(inRepoPJson)) {
      const projDesc = {
        id: 1,
        code: projectCode,
        name: projectName || projectCode,
        description: `${projectName || projectCode} project`,
        colors: {
          badge: 'border-cyan-500/30 bg-cyan-500/10 text-cyan-300',
          dot: 'bg-cyan-400',
          border: 'border-cyan-500/40',
        },
        schemaVersion: CURRENT_DATA_VERSION,
        esedreVersion: CURRENT_ESEDRE_VERSION,
      };
      fs.writeFileSync(inRepoPJson, JSON.stringify(projDesc, null, 2) + '\n', 'utf-8');
      projectRegistered = true;
    } else if (projectName) {
      try {
        const existing = JSON.parse(fs.readFileSync(inRepoPJson, 'utf-8'));
        if (existing.name !== projectName) {
          existing.name = projectName;
          fs.writeFileSync(inRepoPJson, JSON.stringify(existing, null, 2) + '\n', 'utf-8');
        }
      } catch {}
    }

    try {
      addLocationToGlobalConfig(targetDir);
    } catch {}
  }

  // 2. Wrappers (.esedre/esedre.* and .esedre/ese.*)
  plantWrappers(targetDir);

  // 3. Gitignore check & update (.esedre/snapshot.json)
  const gitignoreUpdated = appendSnapshotToGitIgnore(targetDir);

  // 4. MCP setup
  let mcpConfigured = false;
  if (options.setupMcp !== false) {
    mcpConfigured = setupMcpConfig(targetDir);
  }

  // 5. Skill setup (.agents/skills/esedre/SKILL.md)
  const skillRes = setupSkill(targetDir, { force: options.force });

  // 6. Vite proxy check & setup
  const targetPort = resolvePorts(config).gateway;
  const proxyRes = configureViteProxy(targetDir, targetPort, options.setupProxy);

  // 7. Global store check & pre-creation (resilient, never crashes configure)
  const globalStoreRes = ensureGlobalEsedreStore();
  try {
    ensureGlobalEseLauncherScript();
    ensureAntigravityPreToolHookScript();
  } catch {}
  if (!globalStoreRes.ok) {
    console.warn(`\x1b[33m⚠️ Warning: Could not initialize global store at ${globalStoreRes.path}: ${globalStoreRes.error}\x1b[0m`);
  }

  const ruleSizeWarnings = checkAgentRuleSizes(targetDir);

  return {
    esedreJsonCreatedOrUpdated: true,
    projectRegistered,
    projectName: config.projectName || config.projectCode,
    wrappersPlanted: true,
    gitignoreUpdated,
    mcpConfigured,
    skillConfigured: skillRes.updated,
    skillStatus: skillRes.status,
    viteProxyStatus: proxyRes.status,
    viteConfigFile: proxyRes.configFile,
    recommendedProxySnippet: proxyRes.recommendedProxySnippet,
    globalStoreStatus: globalStoreRes.ok ? 'ready' : 'warning',
    globalStorePath: globalStoreRes.path,
    globalStoreError: globalStoreRes.error,
    ruleSizeWarnings,
  };
}

export const initWorkspace = configureWorkspace;

export const ESEDRE_HUB_AGENTS_TEMPLATE = `# Agent Guidelines: esedre-data

## 1. Role & Storage Boundary
- **Backing Storage Repository**: \`esedre-data\` is a dedicated, decoupled data hub storing raw tickets, metadata manifests, and implementation plans managed by the Esedre engine.
- **Authorized Ingress Channels**: Ticket discovery, read-only inspection, status updates, and plan authoring strictly ingress through the Esedre application layer in consuming project workspaces:
  1. **Local Workspace Snapshot**: Check the consuming workspace's \`.esedre/snapshot.json\` first for instant, zero-latency read access to ticket summaries, plan presence (\`hasPlan\`), Git provenance, and statuses.
  2. **Esedre MCP Tools**: Use \`esedre_get_ticket\`, \`esedre_list_tickets\`, \`esedre_get_plan\`, \`esedre_save_plan\`, \`esedre_create_ticket\`, \`esedre_update_ticket\`, \`esedre_move_ticket\`, \`esedre_link_ticket\`, \`esedre_unlink_ticket\`, \`esedre_claim_ticket\`, \`esedre_renew_lease\`, \`esedre_release_ticket\`, \`esedre_list_leases\`, \`esedre_list_milestones\`, \`esedre_get_milestone\`, \`esedre_create_milestone\`, \`esedre_update_milestone\`, \`esedre_add_comment\`, \`esedre_update_comment\`, \`esedre_delete_comment\`, and \`esedre_snapshot\`.
  3. **Esedre CLI**: Execute \`.esedre/ese get <id>\`, \`.esedre/ese list\`, \`.esedre/ese plan\`, \`.esedre/ese create\`, \`.esedre/ese update\`, \`.esedre/ese move\`, \`.esedre/ese link\`, \`.esedre/ese lease\`, \`.esedre/ese milestone\`, \`.esedre/ese comment\`, \`.esedre/ese sync\`, \`.esedre/ese snapshot [--include-plans]\`, or \`.esedre/ese refresh [--include-plans]\` from within the relevant project workspace.

## 2. Ingress Redirection Protocol
When inspecting or managing tickets for any project (such as \`Core\`, \`Web\`, or \`Esedre\`), navigate to that project's workspace and utilize its local \`.esedre/snapshot.json\`, Esedre MCP tools, or \`.esedre/ese\` CLI wrapper.
`;


export interface InitHubResult {
  projectsJsonCreated: boolean;
  projectsDirCreated: boolean;
  agentsMdCreated: boolean;
  hubDir: string;
}

export function initHub(targetDir: string): InitHubResult {
  const resolved = path.resolve(targetDir);
  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true });
  }

  const projectsDir = path.join(resolved, 'projects');
  let projectsDirCreated = false;
  if (!fs.existsSync(projectsDir)) {
    fs.mkdirSync(projectsDir, { recursive: true });
    projectsDirCreated = true;
  }

  const projectsJsonPath = path.join(resolved, 'projects.json');
  let projectsJsonCreated = false;
  if (!fs.existsSync(projectsJsonPath)) {
    fs.writeFileSync(projectsJsonPath, '[]\n', 'utf-8');
    projectsJsonCreated = true;
  }

  const agentsMdPath = path.join(resolved, 'AGENTS.md');
  let agentsMdCreated = false;
  if (!fs.existsSync(agentsMdPath)) {
    fs.writeFileSync(agentsMdPath, ESEDRE_HUB_AGENTS_TEMPLATE, 'utf-8');
    agentsMdCreated = true;
  }

  return {
    projectsJsonCreated,
    projectsDirCreated,
    agentsMdCreated,
    hubDir: resolved.replace(/\\/g, '/'),
  };
}

/**
 * Detect whether a Windows CMD wrapper (esedre.cmd) is legacy or outdated.
 * Legacy wrappers lack subroutine dispatch (call :run %*), use goto :done or goto done,
 * declare a :done label, or contain parenthesized blocks that invalidate cmd.exe token state.
 */
export function isWrapperOutdated(esedreCmdContent: string | null | undefined): boolean {
  if (!esedreCmdContent || typeof esedreCmdContent !== 'string') {
    return true;
  }
  // 1. Legacy wrappers use goto :done or goto done
  if (/goto\s+:?done\b/i.test(esedreCmdContent)) {
    return true;
  }
  // 2. Legacy wrappers declare a :done label
  if (/^:done\b/im.test(esedreCmdContent)) {
    return true;
  }
  // 3. Modern wrapper uses subroutine dispatch call :run %* and :run label
  if (!esedreCmdContent.includes('call :run %*') || !/^:run\b/im.test(esedreCmdContent)) {
    return true;
  }
  return false;
}

export interface OutdatedWrapperInfo {
  name: string;
  dir: string;
  wrapperPath: string;
}

/**
 * Scan the current workspace and registered projects from global config
 * to identify any workspaces retaining legacy CMD wrappers.
 */
export function findOutdatedWrappers(
  currentWorkspaceRoot?: string,
  globalConfig?: EsedreConfig | null
): OutdatedWrapperInfo[] {
  const outdated: OutdatedWrapperInfo[] = [];
  const checkedDirs = new Set<string>();

  const canonicalKey = (p: string): string => {
    try {
      const real = fs.realpathSync(p).normalize('NFC');
      return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
    } catch {
      const norm = p.normalize('NFC');
      return process.platform === 'win32' || process.platform === 'darwin' ? norm.toLowerCase() : norm;
    }
  };

  const checkDir = (dir: string, name: string) => {
    const resolved = path.resolve(expandHome(dir));
    if (!fs.existsSync(resolved)) return;
    const key = canonicalKey(resolved);
    if (checkedDirs.has(key)) return;
    checkedDirs.add(key);

    const cmdPath = path.join(resolved, '.esedre', 'esedre.cmd');
    if (fs.existsSync(cmdPath)) {
      try {
        const content = fs.readFileSync(cmdPath, 'utf-8');
        if (isWrapperOutdated(content)) {
          outdated.push({ name, dir: resolved, wrapperPath: cmdPath });
        }
      } catch {}
    }
  };

  if (currentWorkspaceRoot) {
    checkDir(currentWorkspaceRoot, path.basename(currentWorkspaceRoot));
  }

  if (globalConfig?.projects) {
    for (const [code, p] of Object.entries(globalConfig.projects)) {
      checkDir(p, code);
    }
  }

  return outdated;
}

export interface UpgradeAllOptions {
  currentWorkspaceRoot?: string;
  globalConfig?: EsedreConfig | null;
  force?: boolean;
  migrationOptions?: RunProjectMigrationsOptions;
}

export interface WorkspaceUpgradeResult {
  dir: string;
  name: string;
  projectCode?: string;
  upgrade: ConfigureResult;
  migration?: ProjectMigrationResult;
  totalTickets?: number;
  error?: string;
}

export interface UpgradeAllResult {
  workspaces: WorkspaceUpgradeResult[];
  projectMigrations: ProjectMigrationResult[];
  totalUpgraded: number;
}

/**
 * Run pending storage schema migrations and stamp schemaVersion + esedreVersion
 * for a single project resolved through FilesystemStorageAdapter.
 */
export async function upgradeProjectData(
  storage: FilesystemStorageAdapter,
  projectCode: string,
  options: RunProjectMigrationsOptions = {}
): Promise<ProjectMigrationResult> {
  const cleanCode = projectCode.trim();
  const cleanLower = cleanCode.toLowerCase();
  const locations = storage.resolveProjectLocations();
  const loc = locations.find((l) => l.project.code.toLowerCase() === cleanLower);
  if (!loc) {
    throw new Error(`Project "${cleanCode}" not found`);
  }
  const res =
    loc.sourceType === 'hub' && loc.hubDir
      ? await withHubWorkingTreeLock(loc.hubDir, () => runProjectMigrations(loc, storage, options))
      : await runProjectMigrations(loc, storage, options);
  if (
    loc.sourceType === 'hub' &&
    loc.hubDir &&
    (res.appliedMigrations.length > 0 || res.previousSchemaVersion !== res.currentSchemaVersion)
  ) {
    globalGitSyncCoordinator.enqueueMutation(
      {
        hubDir: loc.hubDir,
        action: 'upgrade-project',
        project: loc.project.code,
        timestamp: new Date().toISOString(),
      },
      readGlobalConfig()
    );
  }
  return res;
}

/**
 * Upgrade wrappers, configs, project data schemas, and snapshot projections across all registered
 * workspaces and data hubs declared in central ~/.esedre/config.json and the active workspace.
 */
export async function upgradeAllWorkspaces(options: UpgradeAllOptions = {}): Promise<UpgradeAllResult> {
  const globalCfg = options.globalConfig !== undefined ? options.globalConfig : readGlobalConfig();
  const workspaceMap = new Map<string, string>();
  const seenCanonical = new Set<string>();

  const canonicalKey = (p: string): string => {
    try {
      const real = fs.realpathSync(p).normalize('NFC');
      return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
    } catch {
      const norm = p.normalize('NFC');
      return process.platform === 'win32' || process.platform === 'darwin' ? norm.toLowerCase() : norm;
    }
  };

  // 1. Current workspace root if present and initialized (excluding os.homedir() / global ~/.esedre parent)
  if (options.currentWorkspaceRoot && fs.existsSync(options.currentWorkspaceRoot)) {
    const resolvedRoot = path.resolve(options.currentWorkspaceRoot);
    const candidateEsedreDir = path.join(resolvedRoot, '.esedre');
    const isGlobalEsedreParent =
      canonicalKey(resolvedRoot) === canonicalKey(os.homedir()) ||
      canonicalKey(candidateEsedreDir) === canonicalKey(getGlobalConfigDir());
    const hasWorkspaceEsedre =
      fs.existsSync(path.join(resolvedRoot, '.esedre', 'esedre.json')) ||
      fs.existsSync(path.join(resolvedRoot, 'esedre.json')) ||
      (!isGlobalEsedreParent && fs.existsSync(candidateEsedreDir));
    if (hasWorkspaceEsedre && !isGlobalEsedreParent) {
      const disc = findEsedreConfig(resolvedRoot, { fallbackToGlobal: true });
      seenCanonical.add(canonicalKey(resolvedRoot));
      workspaceMap.set(
        resolvedRoot,
        disc.config?.projectCode || path.basename(resolvedRoot)
      );
    }
  }

  try {
    ensureGlobalEseLauncherScript();
    setupGlobalAntigravityMcpConfig();
  } catch {}

  // 2. Registered projects in global config
  if (globalCfg?.projects) {
    for (const [code, p] of Object.entries(globalCfg.projects)) {
      const resolved = path.resolve(expandHome(p));
      if (fs.existsSync(resolved)) {
        const key = canonicalKey(resolved);
        if (!seenCanonical.has(key)) {
          seenCanonical.add(key);
          workspaceMap.set(resolved, code);
        }
      }
    }
  }

  const results: WorkspaceUpgradeResult[] = [];
  const projectMigrationsMap = new Map<string, ProjectMigrationResult>();
  const effectiveMigrationOptions: RunProjectMigrationsOptions | undefined = options.force
    ? { ...options.migrationOptions, forceStamp: true }
    : options.migrationOptions;

  for (const [targetDir, name] of workspaceMap.entries()) {
    try {
      const targetDiscovered = findEsedreConfig(targetDir, { fallbackToGlobal: true });
      const projectCode = targetDiscovered.config?.projectCode;
      const res = configureWorkspace(targetDir, {
        projectCode,
        allowedProjects: targetDiscovered.config?.allowedProjects,
        port: targetDiscovered.config?.port,
        force: options.force,
      });

      let totalTickets: number | undefined;
      let migration: ProjectMigrationResult | undefined;
      if (projectCode) {
        try {
          const rawStorage = new FilesystemStorageAdapter(targetDir, targetDiscovered.config);
          migration = await upgradeProjectData(rawStorage, projectCode, effectiveMigrationOptions);
          projectMigrationsMap.set(migration.projectCode.toLowerCase(), migration);

          const targetStorage = new SecurityFilter(rawStorage, targetDiscovered.config);
          const snapshot = await generateProjectSnapshot(targetStorage, projectCode, targetDir);
          totalTickets = snapshot.totalTickets;
        } catch {
          // If storage cannot be instantiated or snapshot fails, preserve wrapper upgrade
        }
      }

      results.push({
        dir: targetDir,
        name,
        projectCode,
        upgrade: res,
        migration,
        totalTickets,
      });
    } catch (err: any) {
      results.push({
        dir: targetDir,
        name,
        upgrade: {} as any,
        error: err.message || String(err),
      });
    }
  }

  // 3. Also migrate any hub or federated projects visible in globalCfg or currentWorkspaceRoot
  const portfolioRoot = options.currentWorkspaceRoot || process.cwd();
  const portfolioDiscovered = findEsedreConfig(portfolioRoot, { fallbackToGlobal: true });
  const portfolioConfig: EsedreConfig = {
    ...globalCfg,
    ...portfolioDiscovered.config,
    allowedProjects: ['*'],
  };
  try {
    const portfolioStorage = new FilesystemStorageAdapter(portfolioRoot, portfolioConfig);
    const allLocs = portfolioStorage.resolveProjectLocations();
    for (const loc of allLocs) {
      const key = loc.project.code.toLowerCase();
      if (!projectMigrationsMap.has(key) && loc.sourceType !== 'federated') {
        try {
          const mig = await runProjectMigrations(loc, portfolioStorage, effectiveMigrationOptions);
          projectMigrationsMap.set(key, mig);
        } catch {}
      }
    }
  } catch {}

  for (const wsRes of results) {
    if (!wsRes.error && wsRes.projectCode) {
      try {
        const targetDiscovered = findEsedreConfig(wsRes.dir, { fallbackToGlobal: true });
        const rawStorage = new FilesystemStorageAdapter(wsRes.dir, targetDiscovered.config);
        const targetStorage = new SecurityFilter(rawStorage, targetDiscovered.config);
        const snapshot = await generateProjectSnapshot(targetStorage, wsRes.projectCode, wsRes.dir);
        wsRes.totalTickets = snapshot.totalTickets;
      } catch {}
    }
  }

  const totalUpgraded = results.filter((r) => !r.error && r.upgrade.wrappersPlanted).length;
  return {
    workspaces: results,
    projectMigrations: Array.from(projectMigrationsMap.values()),
    totalUpgraded,
  };
}

