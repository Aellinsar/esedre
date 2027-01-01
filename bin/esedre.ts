#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { FilesystemStorageAdapter } from '../src/storage/filesystem.js';
import { StorageAdapter, MoveMilestoneMode } from '../src/storage/adapter.js';
import { createStorageAdapter } from '../src/storage/index.js';
import { SecurityFilter } from '../src/securityFilter.js';
import { formatTicketListTable, formatTicketDetail, formatMilestoneListTable, formatLeaseListTable, formatReleaseListTable, colors, normalizeDashesAndMojibake, normalizePriority, isClearSentinel, validateTicketType, validateTicketStatus } from '../src/utils/formatter.js';
import { renderReleaseNotesMarkdown } from '../src/utils/releases.js';
import { parseCliArgs, ParsedCliArgs } from '../src/utils/cliArgs.js';
import { EsedreMcpServer } from '../src/mcp/server.js';
import { handleAntigravityPreToolHookCli } from '../src/mcp/antigravityHook.js';
import { TicketType, TicketCategory, TicketStatus, TicketPriority, Milestone, MilestoneStatus, ProjectDescriptor, EsedreConflictError, EsedreLeaseConflictError, TicketLinkRelation, isTerminalTicketStatus } from '../src/types.js';
import { resolveWorkerIdentity } from '../src/utils/identity.js';
import { initLogger } from '../src/utils/logger.js';
import {
  findEsedreConfig,
  EsedreAuthorizationError,
  isProjectAuthorized,
  validateProjectCode,
  validateProjectName,
  getGlobalConfigPath,
  readGlobalConfig,
  writeGlobalConfig,
  addLocationToGlobalConfig,
  removeLocationFromGlobalConfig,
  setGlobalConfigKey,
  getGlobalConfigKey,
  resolvePorts,
  resolveGitSyncConfig,
  resolveSyncCliStages,
  expandHome,
  writeGlobalVersion,
  DEFAULT_ESEDRE_PORT,
  MAX_PROJECT_CODE_LENGTH,
  MAX_PROJECT_NAME_LENGTH,
} from '../src/config.js';
import { globalGitSyncCoordinator, getGitSyncStatusReport } from '../src/sync/gitSync.js';
import { detectProjectManifest } from '../src/utils/manifestDetector.js';
import { attachMilestoneProgress, generateProjectSnapshot, getConflictingWorkspaceProjectCode } from '../src/snapshot.js';
import {
  configureWorkspace,
  initWorkspace,
  initHub,
  CURRENT_ESEDRE_VERSION,
  CURRENT_DATA_VERSION,
  findViteConfig,
  findOutdatedWrappers,
  upgradeAllWorkspaces,
  upgradeProjectData,
  setupGlobalAntigravityMcpConfig,
} from '../src/upgrade.js';
import {
  EsedreVersionError,
  getProjectSchemaVersion,
  checkProjectCompatibility,
} from '../src/migrations/index.js';
import { startGatewayCluster } from '../src/server/gateway.js';
import { startDaemon, stopDaemon, getDaemonStatus, getRemoteDaemonStatus, printDaemonLogs } from '../src/server/daemon.js';
function resolveCliFilePath(rawPath: string): string { const expanded = expandHome(rawPath.trim()); return path.resolve(process.platform === 'win32' ? expanded : expanded.replace(/\\/g, '/')); }
function normalizeCliMultiline(val: string): string { const cleaned = normalizeDashesAndMojibake(val).replace(/\r\n/g, '\n').replace(/\r/g, '\n'); const unescaped = cleaned.replace(/\\r\\n/g, '\n').replace(/\\n\\n/g, '\n\n').replace(/\\n(?=\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```))/g, '\n').replace(/(^|[^\s.\\])([.!?;\)\]`"'])\s*\\n/g, '$1$2\n'); return /[A-Za-z]:\\|\.\\|\.\.\\/.test(unescaped) ? unescaped : unescaped.replace(/\\n/g, '\n'); }

function printHelp(config?: any): void {
  const port = config?.port || DEFAULT_ESEDRE_PORT;
  const projectCode = config?.projectCode;
  const webUrl = `http://localhost:${port}/app${projectCode ? '?project=' + encodeURIComponent(projectCode) : '?project=all'}`;

  console.log(`
${colors.bold}${colors.cyan}Esedre CLI (/eh-seh-dreh/)${colors.reset}: Developer Roadmap & LLM Coding Partner Coordination Engine

${colors.bold}WEB UI:${colors.reset}
  Interactive Planner: ${colors.cyan}${webUrl}${colors.reset}

${colors.bold}USAGE:${colors.reset}
  .esedre/esedre <command> [options]
  .esedre/ese <command> [options]
  esedre <command> [options]
  ese <command> [options]

${colors.bold}ROADMAP COMMANDS (Pair Programming & LLM Agents):${colors.reset}
  ${colors.bold}list${colors.reset}        [-p|--project <code|all>] [-s|--status <status>] [-t|--type <type>] [-P|--priority <prio>] [-m|--milestone <m|none>] [--flag <f|none>] [--blocked] [--leased] [--leased-by <h>] [--linked-to <key>] [-q|--search <q>] [--compact] [--no-include-completed] [--json]
               List roadmap tickets with optional filters (defaults to active project).
               • Status values: 'Planned', 'In Development', 'Completed', 'Rejected' (or 'active'/'closed')
               • Type values:   'Feature', 'Platform', 'Tools', 'Idea', 'Bug'

  ${colors.bold}get${colors.reset}         <id...> [--json]
               Inspect full ticket specification, feature breakdown, and comments for one or more tickets.

  ${colors.bold}plan${colors.reset}        <id> [--file <path> | --set "<markdown>"] [--last-hash <sha1>] [--json]
               View or update implementation plan with optimistic concurrency control.

  ${colors.bold}create${colors.reset}      --title "..." [-p|--project <code>] [-s|--status <status>] [-t|--type <type>] [-P|--priority <prio>] [--complexity <c>] [--effort "<e>"] [--summary "<s>"] [--detail "<md>"] [--file <path>] [--plan "<md>"] [--plan-file <path>] [--branch <b>] [--commit <sha|HEAD|url>] [--pr <n|url>] [--comment "..."] [--link <rel>:<targetId>] [--json]
               Mint a new roadmap ticket with sequential numeric ID.

  ${colors.bold}update${colors.reset}      <id...> [-s|--status <status>] [-t|--type <type>] [-P|--priority <prio>] [--title "..."] [--complexity <c>] [--effort "<e>"] [--summary "<s>"] [--detail "<md>"] [--file <path>] [--plan "<md>"] [--plan-file <path>] [--branch <b|none>] [--commit <sha|HEAD|url>] [--unlink-commit <sha|all>] [--pr <n|url>] [--unlink-pr <n|all>] [--comment "..."] [--link <rel>:<targetId>] [--in-dev] [--flag <name>] [--last-hash <sha1>] [--force] [--include-content] [--json]
               Mutate one or more tickets' shared status, type, priority, milestone, Git provenance, active state, feature flag, comment, or links (single-ticket mode also supports title, summary, detail, plan, and --last-hash OCC).

  ${colors.bold}comment${colors.reset}     [<id> ["<text>"] | edit <id> <commentId> "<text>" | delete <id> <commentId>] [--file <path>] [--text|--content "..."] [--author "..."] [--json]
               Append, edit, or delete a research finding, test verification, or note in ticket history.

  ${colors.bold}link${colors.reset}        <sourceId> <relation> <targetId...> [--author "..."] [--json]
               Establish bi-directional link(s) between a source ticket and one or more target tickets (within or across projects).
               • Relations: 'relates-to', 'blocks', 'blocked-by', 'parent-of', 'child-of', 'duplicates', 'duplicated-by'

  ${colors.bold}unlink${colors.reset}      <sourceId> <targetId...> [--relation <rel>] [--json]
               Remove bi-directional link(s) between a source ticket and one or more target tickets.

  ${colors.bold}move${colors.reset}        <id...> --to <project> [--link | --no-link] [--milestone-mode <clone|select|keep|clear>] [--clone-milestone] [-m <milestone|none>] [--force] [-y] [--json]
               Move one or more tickets to another project (clones ticket artifacts & links into target project and marks original Rejected).
               • Shorthand: ese move <id...> <targetProject>

  ${colors.bold}lease${colors.reset}       [claim <id...> | release <id...> | renew <id...> | list] [--by|--worker-id <holder>] [--ttl <mins>] [--branch <b>] [--status <stat>] [--commit <sha|HEAD|url>] [--pr <n|url>] [--notes "..."] [--force] [--json]
               Coordinate multi-agent / multi-machine ticket ownership via TTL-backed advisory leases.

  ${colors.bold}snapshot, refresh${colors.reset} [-p|--project <code|c1,c2|all>] [--projects <c1,c2>] [-a|--all] [--include-plans] [--full] [--json]
               Generate lean read-only projection snapshot (.esedre/snapshot.json) for zero-latency agent context.
               • Emits compact JSON receipt in --json mode (pass --full for full payload); run in secondary Git worktrees or after hub pulls to refresh on demand.

  ${colors.bold}milestone${colors.reset}   [list | get <id> | create | update <id> | delete <id>] [options] [--json]
               Manage project milestones with optional umbrella feature flags.
               • list:   ese milestone list [-p <project>]
               • get:    ese milestone get <id> [-p <project>] [--compact] [--include-details] [--include-comments] [--include-plan] [--include-raw]
               • create: ese milestone create --title "..." [-p <project>] [--flag <name>] [--status <status>] [--target-date <date>] [--desc "..."]
               • update: ese milestone update <id> [--title "..."] [--flag <name>] [--status <status>] [--target-date <date>] [--desc "..."]
               • delete: ese milestone delete <id> [-p <project>]

  ${colors.bold}release${colors.reset}     [list | notes [<ver|unreleased>] | cut <ver>] [options] [--json]
               Inspect unreleased completed tickets, compile grouped release notes, and stamp releases.
               • list:   ese release list [-p <project>] [--json]
               • notes:  ese release notes [unreleased|<ver>] [-p <project>] [--format <md|json>] [--json]
               • cut:    ese release cut <ver> [-p <project>] [--tickets <id,...>] [--branch <b>] [--tag <tag>] [--notes "..."] [--dry-run] [--json]

${colors.bold}SERVICE DAEMON COMMANDS:${colors.reset}
  ${colors.bold}start${colors.reset}       [--port <n>] [--foreground | -f] [--quiet] [--json]
               Start the Esedre background server and web UI daemon (default port ${DEFAULT_ESEDRE_PORT}).
               Use --foreground (-f) to run directly in terminal foreground (blocks terminal, Ctrl+C to stop).

  ${colors.bold}stop${colors.reset}        [--port <n>] [--quiet] [--json]
               Stop the running Esedre background server daemon.

  ${colors.bold}status${colors.reset}      [--port <n>] [--host <url>] [--json]
               Check health, uptime, and diagnostics of the running local or remote Esedre server.

  ${colors.bold}logs${colors.reset}        [--port <n>] [--lines <n>]
               Tail recent logs from the Esedre background server.

  ${colors.bold}sync${colors.reset}        [--status | -s] [--commit-only] [--pull | --no-pull] [--push | --no-push] [--commit | --no-commit] [--all] [--hub <path>] [--json]
               Synchronize configured Esedre data hub repository (esedre-data) locally (--commit-only / --no-push) or with its Git remote.
               • Commit Only: ese sync --commit-only       (stage & commit dirty hub files locally; zero network push)
               • Pull Only:   ese sync --pull              (fetch & rebase upstream commits without committing dirty files)
               • Push Only:   ese sync --push --no-commit  (push existing local commits without committing dirty files)
               • Full Sync:   ese sync --all               (commit + fetch/rebase + push to remote)

  ${colors.bold}mcp${colors.reset}         Start the Model Context Protocol (MCP) JSON-RPC 2.0 stdio server for autonomous LLM coding agents.

${colors.bold}DEVELOPER ADMINISTRATION (Human Setup & Configuration):${colors.reset}
  ${colors.bold}init${colors.reset}        [<path>] [--project <code>] [-n|--name <name>] [--hub <name|path>] [--allow <c1,c2>] [--port <n>] [-y|--yes] [--json]
               Bring a project repository online (.esedre footprint, wrappers, snapshot), bootstrap a data hub (--hub), or register a project directly into an Esedre ticket data hub (--project <code>).
               • In-repo workspace: ese init (creates .esedre/esedre.json in current directory)
               • Data hub project:  ese init --project <code> --name "<name>" (creates project in configured dataDir hub)

  ${colors.bold}configure${colors.reset}   [add <path> | remove <code|path> | set <key> <val> | get <key>] [--json]
               Inspect or mutate central Esedre configuration (~/.esedre/config.json).
               • add <path>       Link an external project repository (federated projects map) or register a data hub (dataDir)
               • remove <target>  Unlink a project or data hub
               • set <key> <val>  Update a central configuration setting (e.g. sync.autoCommit true, sync.autoPush true, sync.mode commit-only, server.host http://<ip>:5674)

  ${colors.bold}upgrade${colors.reset}     [<path>] [-p|--project <code>] [--all|-a] [--force|-f] [--json]
               Upgrade workspace configuration schema, wrappers, MCP configs, agent skills, and project data schema. Registers workspace in ~/.esedre/config.json and refreshes snapshot.
               Pass --project (-p) <code> to run storage schema migrations on a specific project.
               Pass --all (-a) to upgrade all registered workspaces and project schemas in central ~/.esedre/config.json.
               Pass --force to overwrite customized skills with the latest official template.

  ${colors.bold}projects${colors.reset}    [--json]
               List registered workspace projects, project codes (e.g. 'CORE', 'WEB', 'DOCS'), and descriptions.

  ${colors.bold}project${colors.reset}     [set <code> [-n|--name <name>] [-d|--desc <text>] [--repo <url|none>] | rename <old> <new>] [--json]
               Inspect, update metadata, or rename workspace projects.

  ${colors.bold}rename-project${colors.reset} <oldCode> <newCode> [-n|--name <name>] [--json]
               Safely rename a project code on disk, updating hub folders, manifests, ticket references, and workspace configs.

${colors.bold}OPTIONS:${colors.reset}
  -a, --all            Apply operation across all registered projects in central configuration.
  -p, --project <code> Project code (or comma-separated codes for 'snapshot').
  --projects <c1,c2>   Explicit comma-separated project filter for 'snapshot' / 'refresh'.
  -n, --name <name>    Project display name (e.g. "Web Application").
  -t, --type <type>    Ticket type ('Feature', 'Platform', 'Tools', 'Idea', 'Bug').
  -P, --priority <prio> Ticket priority ('Critical', 'High', 'Medium', 'Low', 'none').
  -R, --release <ver>  Release version tag (e.g. "v8.3.0", "unreleased", "none", "released").
  -m, --milestone <name|id> Ticket milestone association ('none' to unlink).
  -s, --status <stat>  Ticket status ('Planned', 'In Development', 'Completed', 'Rejected').
  -q, --search <query> Case-insensitive substring search across title, ID, detail, flags, branch, commits, and PRs.
  -r, --relation <rel> Link relation type ('relates-to', 'blocks', 'blocked-by', etc.).
  --to <target>        Target ticket ID (for 'link'/'unlink') or target project code (for 'move').
  --blocked            Filter tickets that are blocked by uncompleted tickets.
  --linked-to <key>    Filter tickets that are linked to a specific ticket.
  --branch <b|none>    Associate or clear a Git branch name on a ticket ('create', 'update', 'lease').
  --commit <sha|HEAD|url> Attach a Git commit SHA, 'HEAD', or GitHub/GitLab commit URL to a ticket.
  --unlink-commit <sha|all> Remove an attached commit SHA (or 'all') from a ticket.
  --pr <n|url>         Attach a pull request number or URL to a ticket.
  --unlink-pr <n|all>  Remove an attached pull request number (or 'all') from a ticket.
  --summary "<s>"      Concise feature or bug summary during create or update.
  --detail "<md>"      Specification markdown for ticket detail during create or update.
  --file <path>        Path to markdown file for detail (create, update), implementation plan (plan), or comment (comment).
  --plan "<md>"        Implementation plan markdown for ticket during create or update.
  --plan-file <path>   Path to markdown file for implementation plan during create or update.
  --include-plans      Embed full planMarkdown entries when generating '.esedre/snapshot.json'.
  --include-content    Include full detail, planMarkdown, and comments in 'update'/'link' --json receipts.
  --commit-only       Stage and commit data hub changes locally without pulling or pushing (for 'sync').
  --pull / --no-pull  Enable or skip remote fetch and rebase during 'sync'.
  --push / --no-push  Enable or skip remote push during 'sync'.
  --commit / --no-commit Enable or skip local staging and commit during 'sync'.
  --host <url|local>   Override target remote Esedre daemon host URL (or 'local' for local disk).
  --full              Stream full serialized ProjectSnapshot payload to stdout during 'snapshot --json'.
  --json              Output raw machine-readable JSON (strongly recommended for autonomous LLM coding agents).
  --last-hash <hash>  Optimistic concurrency control: last known sha1 hash of the ticket from 'get'.
  --force             Bypass optimistic concurrency last-hash or lease conflict checks on writes.
  -v, --version       Show the current version number.
  -h, --help          Show this help reference.

${colors.bold}TYPICAL AGENT WORKFLOW:${colors.reset}
  1. Inspect active tickets:  ese list --status "In Development" --json
  2. Inspect ticket spec:     ese get 96 --json
  3. Update plan markdown:    ese plan 96 --file plan.md --last-hash <sha1>
  4. Complete ticket:         ese update 96 --status "Completed" --last-hash <sha1>
  5. Add verification note:   ese comment 96 --text "Verified tests pass." --author "Agent"
  * Tip: Read .esedre/snapshot.json directly for zero-latency roadmap context without subprocess execution.
`);
}

function parseArgs(rawArgs: string[]): ParsedCliArgs {
  return parseCliArgs(rawArgs);
  const multiFlags: Record<string, string[]> = {};
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  let command = '';

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = rawArgs[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags[key] = next;
        if (!multiFlags[key]) multiFlags[key] = [];
        multiFlags[key].push(next);
        i++;
      } else {
        flags[key] = true;
      }
    } else if (arg.startsWith('-')) {
      const key = arg.slice(1);
      if (key === 'h') {
        flags['help'] = true;
      } else if (key === 'y') {
        flags['yes'] = true;
      } else if (key === 't' || key === 'p' || key === 's' || key === 'q' || key === 'n' || key === 'P' || key === 'm' || key === 'r') {
        const next = rawArgs[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next;
        if (!multiFlags[key]) multiFlags[key] = [];
        multiFlags[key].push(next);
          i++;
        } else {
          flags[key] = true;
        }
      } else {
        flags[key] = true;
      }
    } else {
      if (!command) {
        command = arg;
      } else {
        positionals.push(arg);
      }
    }
  }

  // Map canonical shorthand flags to their long-form equivalents
  if (flags['t'] && !flags['type']) flags['type'] = flags['t'];
  if (flags['p'] && !flags['project']) flags['project'] = flags['p'];
  if (flags['P'] && !flags['priority']) flags['priority'] = flags['P'];
  if (flags['m'] && !flags['milestone']) flags['milestone'] = flags['m'];
  if (flags['n'] && !flags['name']) flags['name'] = flags['n'];
  if (flags['s'] && !flags['status']) flags['status'] = flags['s'];
  if (flags['q'] && !flags['search']) flags['search'] = flags['q'];
  if (flags['r'] && !flags['relation']) flags['relation'] = flags['r'];
  if (flags['f'] && !flags['foreground']) flags['foreground'] = flags['f'];
  if (flags['a'] && !flags['all']) flags['all'] = flags['a'];

  return { command, positionals, flags, multiFlags };
}

function printDuplicateProjectWarnings(storage: StorageAdapter, isJson: boolean): void {
  if (isJson) return;
  const warnings = storage.getDuplicateProjectWarnings ? storage.getDuplicateProjectWarnings() : [];
  for (const warn of warnings) {
    console.error(
      `${colors.yellow}⚠️  Warning: Duplicate project code '${warn.code}' detected across multiple data hubs (${path.basename(warn.firstHub)} and ${path.basename(warn.duplicateHub)}). Duplicate project codes across hubs are not supported; only '${path.basename(warn.firstHub)}' is active.${colors.reset}`
    );
  }
}

async function refreshCliSnapshotAfterMutation(
  storage: StorageAdapter,
  discovered: { workspaceRoot: string; config?: any },
  projectCodes: (string | undefined | null)[]
): Promise<void> {
  const seen = new Set<string>();
  const configuredCode =
    typeof discovered.config?.projectCode === 'string' && discovered.config.projectCode.trim()
      ? discovered.config.projectCode.trim()
      : undefined;

  for (const rawCode of projectCodes) {
    if (!rawCode || typeof rawCode !== 'string' || !rawCode.trim()) continue;
    const code = rawCode.trim();
    const lower = code.toLowerCase();
    if (lower === 'all' || seen.has(lower)) continue;
    seen.add(lower);
    try {
      let targetOutputDir: string | undefined;
      if (configuredCode && configuredCode.toLowerCase() === lower) {
        targetOutputDir = discovered.workspaceRoot;
      } else {
        targetOutputDir = storage.getProjectRepoRoot?.(code);
        if (
          !targetOutputDir &&
          !configuredCode &&
          !getConflictingWorkspaceProjectCode(discovered.workspaceRoot, code)
        ) {
          const existingSnapPath = path.join(discovered.workspaceRoot, '.esedre', 'snapshot.json');
          if (fs.existsSync(existingSnapPath)) {
            try {
              const rawSnap = JSON.parse(fs.readFileSync(existingSnapPath, 'utf-8'));
              if (rawSnap?.projectCode && String(rawSnap.projectCode).trim().toLowerCase() === lower) {
                targetOutputDir = discovered.workspaceRoot;
              }
            } catch {}
          }
        }
      }
      if (
        targetOutputDir &&
        fs.existsSync(targetOutputDir) &&
        !getConflictingWorkspaceProjectCode(targetOutputDir, code)
      ) {
        await generateProjectSnapshot(storage, code, targetOutputDir);
      }
    } catch {}
  }
}

async function depositExistingProjectSnapshots(options?: {
  primaryTargetDir?: string;
  primaryProjectCode?: string;
  hostFlag?: string;
  onlyIfMissingForSecondary?: boolean;
}): Promise<{
  primarySnapshot?: { totalTickets: number; projectCode: string; dir: string };
  deposited: Array<{ projectCode: string; dir: string; totalTickets: number }>;
}> {
  const deposited: Array<{ projectCode: string; dir: string; totalTickets: number }> = [];
  const seenDirs = new Set<string>();
  let primarySnapshot: { totalTickets: number; projectCode: string; dir: string } | undefined;

  if (options?.primaryTargetDir && options?.primaryProjectCode) {
    const resolvedDir = path.resolve(options.primaryTargetDir);
    seenDirs.add(resolvedDir.toLowerCase());
    try {
      const freshDiscovered = findEsedreConfig(resolvedDir, { fallbackToGlobal: true });
      const { storage: freshStorage } = createStorageAdapter(freshDiscovered, {
        hostFlag: options.hostFlag,
        projectCode: options.primaryProjectCode,
      });
      const snap = await generateProjectSnapshot(freshStorage, options.primaryProjectCode, resolvedDir);
      primarySnapshot = {
        projectCode: options.primaryProjectCode,
        dir: resolvedDir,
        totalTickets: snap.totalTickets,
      };
      deposited.push(primarySnapshot);
    } catch {}
  }

  const candidateProjects: Array<{ code: string; dir: string }> = [];
  try {
    const globalCfg = readGlobalConfig();
    if (globalCfg?.projects && typeof globalCfg.projects === 'object') {
      for (const [code, rawPath] of Object.entries(globalCfg.projects)) {
        if (!code || typeof rawPath !== 'string' || !rawPath.trim() || /^https?:\/\//i.test(rawPath.trim())) continue;
        const resolved = path.resolve(expandHome(rawPath.trim()));
        candidateProjects.push({ code: code.trim(), dir: resolved });
      }
    }
  } catch {}

  if (options?.primaryTargetDir) {
    try {
      const freshDisc = findEsedreConfig(options.primaryTargetDir, { fallbackToGlobal: true });
      if (freshDisc.config?.projects && typeof freshDisc.config.projects === 'object') {
        for (const [code, rawPath] of Object.entries(freshDisc.config.projects)) {
          if (!code || typeof rawPath !== 'string' || !rawPath.trim() || /^https?:\/\//i.test(rawPath.trim())) continue;
          const resolved = path.resolve(options.primaryTargetDir, expandHome(rawPath.trim()));
          candidateProjects.push({ code: code.trim(), dir: resolved });
        }
      }
    } catch {}
  }

  for (const item of candidateProjects) {
    const normDir = item.dir.toLowerCase();
    if (seenDirs.has(normDir)) continue;
    seenDirs.add(normDir);
    if (!fs.existsSync(item.dir)) continue;
    const esedreDir = path.join(item.dir, '.esedre');
    const hasEsedreConfig =
      fs.existsSync(path.join(esedreDir, 'esedre.json')) || fs.existsSync(path.join(item.dir, 'esedre.json'));
    if (!hasEsedreConfig) continue;

    if (options?.onlyIfMissingForSecondary) {
      const snapPath = path.join(esedreDir, 'snapshot.json');
      if (fs.existsSync(snapPath)) continue;
    }

    try {
      const wsDiscovered = findEsedreConfig(item.dir, { fallbackToGlobal: true });
      const effectiveCode = wsDiscovered.config?.projectCode || item.code;
      const { storage: wsStorage } = createStorageAdapter(wsDiscovered, {
        hostFlag: options?.hostFlag,
        projectCode: effectiveCode,
      });
      const snap = await generateProjectSnapshot(wsStorage, effectiveCode, item.dir);
      deposited.push({
        projectCode: effectiveCode,
        dir: item.dir,
        totalTickets: snap.totalTickets,
      });
    } catch {}
  }

  return { primarySnapshot, deposited };
}

function parseCreateLinkSpecs(
  multiFlags: Record<string, string[]>,
  flags: Record<string, string | boolean>
): Array<{ relation: TicketLinkRelation; targetTicketId: string }> | undefined {
  const rawEntries: string[] = [
    ...(multiFlags['link'] || []),
    ...(multiFlags['links'] || []),
  ];
  if (rawEntries.length === 0) {
    if (typeof flags['link'] === 'string') rawEntries.push(flags['link']);
    if (typeof flags['links'] === 'string') rawEntries.push(flags['links']);
  }
  const specs: Array<{ relation: TicketLinkRelation; targetTicketId: string }> = [];
  for (const raw of rawEntries) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx > 0) {
        const rel = trimmed.slice(0, colonIdx).trim().toLowerCase().replace(/_/g, '-') as TicketLinkRelation;
        const target = trimmed.slice(colonIdx + 1).trim();
        if (target) {
          specs.push({ relation: rel, targetTicketId: target });
        }
      } else {
        specs.push({ relation: 'relates-to', targetTicketId: trimmed });
      }
    }
  }
  return specs.length > 0 ? specs : undefined;
}

function collectCliRefValues(
  multiFlags: Record<string, string[]>,
  flags: Record<string, string | boolean>,
  keys: string[]
): string[] | undefined {
  const rawEntries: string[] = [];
  for (const k of keys) {
    if (Array.isArray(multiFlags[k]) && multiFlags[k].length > 0) {
      rawEntries.push(...multiFlags[k]);
    } else if (typeof flags[k] === 'string') {
      rawEntries.push(flags[k] as string);
    }
  }
  const values: string[] = [];
  for (const raw of rawEntries) {
    if (/^https?:\/\//i.test(raw.trim())) {
      values.push(raw.trim());
      continue;
    }
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed) values.push(trimmed);
    }
  }
  return values.length > 0 ? values : undefined;
}

function formatCompactCliMutationTicket(
  ticket: any,
  options: {
    includePlan?: boolean;
    includeDetails?: boolean;
    includeContent?: boolean;
    includeRaw?: boolean;
  } = {}
): Record<string, any> {
  if (!ticket || typeof ticket !== 'object' || !ticket.meta) return ticket;
  const includeContent = Boolean(options.includeContent);
  const includePlan = Boolean(options.includePlan || includeContent);
  const includeRaw = Boolean(options.includeRaw);
  const includeDetails = Boolean(options.includeDetails || includeContent || includeRaw);

  const hasPlan = Boolean(ticket.planMarkdown && String(ticket.planMarkdown).trim().length > 0);
  const { links: _ml, lease: _mle, ...cleanMeta } = ticket.meta;
  const cleanDescriptor = ticket.projectDescriptor
    ? (() => {
        const { colors: _c, ...rest } = ticket.projectDescriptor;
        return rest;
      })()
    : undefined;

  let detailOut: any;
  if (includeDetails && ticket.detail) {
    if (includeRaw) {
      detailOut = ticket.detail;
    } else {
      const { raw: _r, ...rest } = ticket.detail;
      detailOut = rest;
    }
  } else if (includeRaw && ticket.detail?.raw !== undefined) {
    detailOut = { raw: ticket.detail.raw };
  }

  return {
    meta: cleanMeta,
    links: ticket.links || [],
    isBlocked: Boolean(ticket.isBlocked),
    sha1: ticket.sha1 || ticket.meta.sha1,
    lastHash: ticket.lastHash || ticket.sha1 || ticket.meta.sha1,
    hasPlan,
    lease: ticket.lease ?? null,
    ...(cleanDescriptor ? { projectDescriptor: cleanDescriptor } : {}),
    ...(detailOut !== undefined ? { detail: detailOut } : {}),
    ...(includePlan ? { planMarkdown: ticket.planMarkdown ?? null } : {}),
    ...(includeDetails ? { comments: ticket.comments || [] } : {}),
  };
}

async function main(): Promise<void> {
  // Ensure UTF-8 output encoding for standard streams
  if (process.stdout && typeof (process.stdout as any).setDefaultEncoding === 'function') {
    try { (process.stdout as any).setDefaultEncoding('utf-8'); } catch {}
  }
  if (process.stderr && typeof (process.stderr as any).setDefaultEncoding === 'function') {
    try { (process.stderr as any).setDefaultEncoding('utf-8'); } catch {}
  }

  const rawArgs = process.argv.slice(2);
  const parsedCli = parseArgs(rawArgs);
  const { command, positionals, flags, multiFlags } = parsedCli;
  if (parsedCli.error) {
    console.error(`${colors.red}Error: ${parsedCli.error}${colors.reset}`);
    process.exit(1);
  }
  initLogger({ debug: Boolean(flags['debug']) });

  try {
    writeGlobalVersion();
  } catch {}

  const discovered = findEsedreConfig(process.cwd(), { fallbackToGlobal: true });

  const isJson = Boolean(flags['json']);

  if (flags['version'] || flags['v'] || command === 'version') {
    if (isJson) {
      console.log(JSON.stringify({ version: CURRENT_ESEDRE_VERSION }));
    } else {
      console.log(`esedre v${CURRENT_ESEDRE_VERSION}`);
    }
    return;
  }

  if (!command || flags['help'] || flags['h']) {
    printHelp(discovered.config);
    return;
  }

  const hostFlag = typeof flags['host'] === 'string' ? flags['host'] : undefined;
  const { rawStorage, storage, remoteHost } = createStorageAdapter(discovered, {
    hostFlag,
    projectCode: typeof flags['project'] === 'string' && flags['project'] !== 'all' ? flags['project'] : undefined,
  });

  try {
    switch (command) {
      case 'init': {
        const rawTarget = positionals[0];
        const targetDir = rawTarget ? path.resolve(rawTarget) : discovered.workspaceRoot;
        const initDiscovered = rawTarget ? findEsedreConfig(targetDir, { fallbackToGlobal: true }) : discovered;
        const rawHubFlag = flags['hub'];
        const hubArg = typeof rawHubFlag === 'string' ? rawHubFlag : undefined;
        const isHubRequested = Boolean(rawHubFlag);

        if (isHubRequested && !flags['project'] && !flags['p']) {
          const hubRes = initHub(targetDir);
          try {
            addLocationToGlobalConfig(targetDir);
          } catch {}
          await depositExistingProjectSnapshots({ hostFlag });

          if (isJson) {
            console.log(JSON.stringify(hubRes, null, 2));
          } else {
            console.log(`${colors.bold}${colors.green}✔ Initialized Esedre ticket data hub!${colors.reset}`);
            console.log(`  • Location:      ${hubRes.hubDir}`);
            console.log(`  • Projects file: ${hubRes.projectsJsonCreated ? 'Created projects.json' : 'Existing projects.json'}`);
            console.log(`  • Projects dir:  ${hubRes.projectsDirCreated ? 'Created projects/ directory' : 'Existing projects/ directory'}`);
            console.log(`  • Global Config: Registered as dataDir in ~/.esedre/config.json`);
            console.log(`\n${colors.bold}Next Steps:${colors.reset}`);
            console.log(`  1. Link project repositories to this hub using:`);
            console.log(`     ${colors.cyan}ese configure add <projectPath>${colors.reset}`);
            console.log(`  2. Start the Esedre background server:`);
            console.log(`     ${colors.cyan}ese start${colors.reset}`);
          }
          return;
        }

        let projectCode = (flags['project'] as string) || (flags['p'] as string) || initDiscovered.config?.projectCode;
        let projectName = (flags['name'] as string) || (flags['n'] as string) || initDiscovered.config?.projectName;
        const allowArg = flags['allow'] as string;
        const port = flags['port'] ? parseInt(String(flags['port']), 10) : undefined;
        const setupMcp = flags['no-mcp'] ? false : true;
        const isYes = Boolean(flags['yes'] || flags['y']);

        const detected = detectProjectManifest(targetDir);
        const candidateCode = detected.candidateCode;
        const candidateName = detected.candidateName;

        if (!isJson && detected.manifestFile && !projectCode) {
          console.log(`${colors.dim}  • Detected ${detected.manifestType} project (${detected.manifestFile}): ${candidateName}${colors.reset}`);
        }

        if (isYes) {
          if (!projectCode) projectCode = candidateCode;
          if (!projectName) projectName = candidateName || projectCode;
        } else if (process.stdin.isTTY && (!projectCode || !projectName) && !isJson) {
          const readline = await import('node:readline/promises');
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          try {
            if (!projectCode) {
              const promptMsg = candidateCode
                ? `${colors.cyan}?${colors.reset} Project code (1-${MAX_PROJECT_CODE_LENGTH} alphanumeric characters) [${candidateCode}]: `
                : `${colors.cyan}?${colors.reset} Project code (1-${MAX_PROJECT_CODE_LENGTH} alphanumeric characters, e.g. CORE, WEB, DOCS): `;
              const codeAnswer = await rl.question(promptMsg);
              projectCode = codeAnswer.trim() || candidateCode;
            }
            if (!projectName && projectCode) {
              const defaultDisplayName = candidateName || `${projectCode} App`;
              const nameAnswer = await rl.question(
                `${colors.cyan}?${colors.reset} Project display name [${defaultDisplayName}]: `
              );
              projectName = nameAnswer.trim() || defaultDisplayName;
            }
          } finally {
            rl.close();
          }
        }

        if (!projectCode) {
          console.error(`${colors.red}Error: Project code is required (--project <code>, -p <code>, or in esedre.json).${colors.reset}`);
          process.exit(1);
        }

        const codeVal = validateProjectCode(projectCode);
        if (!codeVal.valid) {
          console.error(`${colors.red}Error: ${codeVal.error}${colors.reset}`);
          process.exit(1);
        }

        if (!projectName) {
          projectName = projectCode;
        }

        const nameVal = validateProjectName(projectName);
        if (!nameVal.valid) {
          console.error(`${colors.red}Error: ${nameVal.error}${colors.reset}`);
          process.exit(1);
        }

        // Detect workspaceless project registration into a data hub
        const isTargetHub =
          fs.existsSync(path.join(targetDir, 'projects.json')) ||
          (fs.existsSync(path.join(targetDir, 'projects')) && !fs.existsSync(path.join(targetDir, '.esedre', 'esedre.json')));
        const isWorkspaceless =
          isHubRequested ||
          isTargetHub ||
          (Boolean(discovered.config?.projectCode) && !rawTarget && discovered.config?.projectCode?.toLowerCase() !== projectCode.toLowerCase());

        let projectNewlyRegistered = false;
        let registeredProj: ProjectDescriptor;
        try {
          const existingProjects = await rawStorage.getProjects();
          const existing = existingProjects.find(
            (p) => p.code.toLowerCase() === projectCode!.toLowerCase()
          );
          if (!existing) {
            registeredProj = await rawStorage.registerProject({
              code: projectCode!,
              name: projectName,
              hub: hubArg,
            });
            projectNewlyRegistered = true;
          } else {
            registeredProj = existing;
            if (flags['name'] || flags['n']) {
              registeredProj = await rawStorage.registerProject({
                code: projectCode!,
                name: projectName,
                hub: hubArg,
              });
            }
          }
        } catch (err: any) {
          console.error(`${colors.red}Error: ${err.message}${colors.reset}`);
          process.exit(1);
        }

        if (isWorkspaceless) {
          await depositExistingProjectSnapshots({ hostFlag, onlyIfMissingForSecondary: true });
          if (isJson) {
            console.log(JSON.stringify({
              project: registeredProj,
              projectNewlyRegistered,
              registeredInHub: true,
              commands: {
                create: `ese create --title "..." --project ${registeredProj.code}`,
                list: `ese list --project ${registeredProj.code}`,
              },
            }, null, 2));
          } else {
            if (projectNewlyRegistered) {
              console.log(`${colors.bold}${colors.green}✔ Registered project '${registeredProj.code}' (${registeredProj.name}) in Esedre data hub!${colors.reset}`);
            } else {
              console.log(`${colors.bold}${colors.green}✔ Verified project '${registeredProj.code}' (${registeredProj.name}) in Esedre data hub!${colors.reset}`);
            }
            console.log(`  • Code: ${registeredProj.code}`);
            console.log(`  • Name: ${registeredProj.name}`);
            if (registeredProj.description) {
              console.log(`  • Description: ${registeredProj.description}`);
            }
            console.log(`\n${colors.bold}Next Steps:${colors.reset}`);
            console.log(`  1. Create your first ticket:`);
            console.log(`     ${colors.cyan}ese create --title "First feature" --type Feature --project ${registeredProj.code}${colors.reset}`);
            console.log(`  2. Inspect roadmap & tickets:`);
            console.log(`     ${colors.cyan}ese list --project ${registeredProj.code}${colors.reset}`);
          }
          return;
        }

        const allowedProjects = allowArg
          ? allowArg.split(',').map((s) => s.trim())
          : (initDiscovered.config?.allowedProjects || [projectCode!]);

        let setupProxy: boolean | undefined = undefined;
        if (flags['proxy'] !== undefined) {
          setupProxy = Boolean(flags['proxy']);
        } else if (flags['no-proxy'] !== undefined) {
          setupProxy = false;
        }

        const viteConfigPath = findViteConfig(targetDir);
        if (viteConfigPath && setupProxy === undefined && !isJson) {
          try {
            const rawContent = fs.readFileSync(viteConfigPath, 'utf-8');
            const alreadyConfigured = rawContent.includes("'/esedre'") || rawContent.includes('"/esedre"');
            if (!alreadyConfigured) {
              if (isYes) {
                setupProxy = true;
              } else if (process.stdin.isTTY) {
                const readline = await import('node:readline/promises');
                const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
                try {
                  const answer = await rl.question(
                    `${colors.cyan}?${colors.reset} Detected ${colors.bold}${path.basename(viteConfigPath)}${colors.reset}. Would you like to configure a reverse proxy for ${colors.bold}/esedre${colors.reset} targeting http://127.0.0.1:${port}? [Y/n] `
                  );
                  const trimmed = answer.trim().toLowerCase();
                  setupProxy = trimmed === '' || trimmed === 'y' || trimmed === 'yes';
                } finally {
                  rl.close();
                }
              }
            }
          } catch {}
        }

        const rawHub = (flags['data-dir'] as string) || (flags['hub'] as string) || initDiscovered.config?.dataDir;
        let hubRelPath: string | undefined = undefined;
        if (rawHub) {
          const singleHub = Array.isArray(rawHub) ? rawHub[0] : rawHub;
          const resolvedHub = path.resolve(expandHome(singleHub));
          if (fs.existsSync(resolvedHub)) {
            const rel = path.relative(targetDir, resolvedHub).replace(/\\/g, '/');
            const isSubdir = !rel.startsWith('..') && !path.isAbsolute(rel);
            // Normal use does not add dataDir to project's .esedre/esedre.json UNLESS dataDir is a subdir of project repo
            if (isSubdir || Boolean(flags['data-dir'])) {
              hubRelPath = rel.startsWith('.') ? rel : './' + rel;
            }
          }
        }

        const res = initWorkspace(targetDir, {
          projectCode,
          projectName: registeredProj.name,
          allowedProjects,
          dataDir: hubRelPath,
          port,
          setupMcp,
          setupProxy,
        });

        // Automatically link this project into central configuration
        try {
          addLocationToGlobalConfig(targetDir);
        } catch {}

        // Build and deposit initial projection snapshot (.esedre/snapshot.json) for this workspace and any missing linked workspaces
        const snapshotRes = await depositExistingProjectSnapshots({
          primaryTargetDir: targetDir,
          primaryProjectCode: projectCode,
          hostFlag,
          onlyIfMissingForSecondary: true,
        });
        const snapshotTickets = snapshotRes.primarySnapshot?.totalTickets ?? 0;

        const effectivePort = resolvePorts(initDiscovered.config, { port }).gateway;

        if (isJson) {
          console.log(JSON.stringify({
            ...res,
            project: registeredProj,
            projectNewlyRegistered,
            snapshotTickets,
            urls: {
              ui: `http://localhost:${effectivePort}/app?project=${projectCode}`,
              portfolio: `http://localhost:${effectivePort}/app?project=all`,
              api: `http://localhost:${effectivePort}/api`,
            },
            commands: {
              start: 'ese start',
              status: 'ese status',
              stop: 'ese stop',
              create: `ese create --title "..." --project ${projectCode}`,
              list: `ese list --project ${projectCode}`,
            },
          }, null, 2));
        } else {
          console.log(`${colors.bold}${colors.green}✔ Esedre workspace initialized successfully!${colors.reset}`);
          console.log(`  • Config: .esedre/esedre.json (Project: ${projectCode} (${registeredProj.name}), Version: ${CURRENT_ESEDRE_VERSION})`);
          if (projectNewlyRegistered) {
            console.log(`  • Project: ${colors.green}Registered new project '${projectCode}' (${registeredProj.name}) in Esedre${colors.reset}`);
          } else {
            console.log(`  • Project: Verified project '${projectCode}' (${registeredProj.name}) in Esedre`);
          }
          console.log(`  • In-repo wrappers: .esedre/esedre.cmd, .esedre/ese.cmd, .esedre/esedre, .esedre/ese`);
          console.log(`  • .gitignore: ${res.gitignoreUpdated ? 'Added .esedre/snapshot.json' : 'Already configured'}`);
          console.log(`  • Snapshot: Generated .esedre/snapshot.json (${snapshotTickets} tickets projected)`);
          console.log(`  • MCP: ${res.mcpConfigured ? 'Configured in .agents/mcp_config.json and .agents/mcp.json' : 'Skipped'}`);
          console.log(`  • Skill: ${res.skillConfigured ? 'Updated .agents/skills/esedre/SKILL.md' : `Retained (${res.skillStatus})`}`);
          console.log(`  • Central Config: Linked into ~/.esedre/config.json`);
          if (res.ruleSizeWarnings && res.ruleSizeWarnings.length > 0) {
            for (const rw of res.ruleSizeWarnings) {
              console.log(`  • ${colors.yellow}⚠️  Rule Size Warning: ${rw.message}${colors.reset}`);
            }
          }

          if (res.viteProxyStatus === 'CONFIGURED') {
            console.log(`  • ${colors.green}Vite Proxy: Added /esedre proxy to ${res.viteConfigFile} targeting http://127.0.0.1:${effectivePort}${colors.reset}`);
          } else if (res.viteProxyStatus === 'ALREADY_CONFIGURED') {
            console.log(`  • Vite Proxy: /esedre is already configured in ${res.viteConfigFile}`);
          } else if (res.viteProxyStatus === 'SKIPPED') {
            console.log(`  • Vite Proxy: Skipped configuring ${res.viteConfigFile}`);
            console.log(`\n${colors.bold}Recommendation:${colors.reset} To embed the dev planner within your UI, add this proxy to ${res.viteConfigFile}:`);
            console.log(colors.dim + (res.recommendedProxySnippet?.split('\n').map((l: string) => '    ' + l).join('\n') || '') + colors.reset);
          } else if (res.viteProxyStatus === 'NOT_APPLICABLE') {
            console.log(`\n${colors.bold}Recommendation:${colors.reset} If you wish to embed the dev planner within your project's UI, configure a reverse proxy for '/esedre' targeting http://127.0.0.1:${effectivePort}:`);
            console.log(colors.dim + (res.recommendedProxySnippet?.split('\n').map((l: string) => '    ' + l).join('\n') || '') + colors.reset);
          } else if (res.viteProxyStatus === 'MANUAL_REQUIRED') {
            console.log(`  • ${colors.yellow}Vite Proxy: Could not automatically inject proxy into ${res.viteConfigFile}.${colors.reset}`);
            console.log(`\n${colors.bold}Recommendation:${colors.reset} Please manually add this proxy to your dev server configuration:`);
            console.log(colors.dim + (res.recommendedProxySnippet?.split('\n').map((l: string) => '    ' + l).join('\n') || '') + colors.reset);
          }

          console.log(`\n${colors.bold}Next Steps:${colors.reset}`);
          console.log(`  1. ${colors.bold}Start the background server:${colors.reset}`);
          console.log(`     ${colors.cyan}ese start${colors.reset}   (or: ${colors.dim}.esedre/ese start${colors.reset})`);
          console.log(`\n  2. ${colors.bold}Open the visual Web UI:${colors.reset}`);
          console.log(`     ${colors.cyan}http://localhost:${effectivePort}/app?project=${projectCode}${colors.reset}`);
          if (res.viteProxyStatus === 'CONFIGURED' || res.viteProxyStatus === 'ALREADY_CONFIGURED') {
            console.log(`     ${colors.dim}Embedded via host dev server:${colors.reset} http://localhost:5173/esedre/app?project=${projectCode}`);
          }
          console.log(`\n  3. ${colors.bold}Create your first ticket:${colors.reset}`);
          console.log(`     ${colors.cyan}ese create --title "First feature" --type Feature --project ${projectCode}${colors.reset}`);
          console.log(`\n  4. ${colors.bold}Inspect roadmap & tickets:${colors.reset}`);
          console.log(`     ${colors.cyan}ese list --project ${projectCode}${colors.reset}`);
        }
        return;
      }

      case 'configure': {
        const subAction = positionals[0]?.toLowerCase();

        if (subAction === 'add') {
          const targetPath = positionals[1] || '.';
          const addRes = addLocationToGlobalConfig(targetPath);

          if (addRes.type === 'project' && addRes.code && addRes.path) {
            await depositExistingProjectSnapshots({
              primaryTargetDir: addRes.path,
              primaryProjectCode: addRes.code,
              hostFlag,
              onlyIfMissingForSecondary: true,
            });
          } else if (addRes.type === 'hub') {
            await depositExistingProjectSnapshots({ hostFlag });
          }

          if (isJson) {
            console.log(JSON.stringify(addRes, null, 2));
            return;
          }

          if (addRes.type === 'hub') {
            console.log(`${colors.bold}${colors.green}✔ Detected Esedre Data Hub (${addRes.projectCount || 0} projects)${colors.reset}`);
            console.log(`  • Registered in ~/.esedre/config.json -> dataDir: ${addRes.path}`);
          } else if (addRes.type === 'project') {
            console.log(`${colors.bold}${colors.green}✔ Detected Esedre project '${addRes.code}'${addRes.name ? ` (${addRes.name})` : ''}${colors.reset}`);
            console.log(`  • Linked in ~/.esedre/config.json -> projects.${addRes.code}: ${addRes.path}`);
          } else {
            console.log(`${colors.yellow}⚠️ No Esedre project or data hub detected at "${addRes.path}"${colors.reset}`);
            console.log(`👉 Run 'ese init ${targetPath}' to bring this repository online first.`);
          }
          return;
        }

        if (subAction === 'remove' || subAction === 'rm') {
          const target = positionals[1];
          if (!target) {
            console.error(`${colors.red}Error: Project code or directory path required (e.g. ese configure remove WEB)${colors.reset}`);
            process.exit(1);
          }
          const rmRes = removeLocationFromGlobalConfig(target);
          if (isJson) {
            console.log(JSON.stringify(rmRes, null, 2));
            return;
          }
          if (rmRes.removed) {
            console.log(`${colors.green}✔ Removed ${rmRes.type || 'entry'} "${rmRes.target || target}" from central configuration (~/.esedre/config.json)${colors.reset}`);
          } else {
            console.log(`${colors.yellow}○ "${target}" not found in central configuration.${colors.reset}`);
          }
          return;
        }

        if (subAction === 'set') {
          const key = positionals[1];
          const val = positionals[2];
          if (!key || val === undefined) {
            console.error(`${colors.red}Error: Key and value required (e.g. ese configure set port 5674)${colors.reset}`);
            process.exit(1);
          }
          const parsedVal = /^\d+$/.test(val) ? parseInt(val, 10) : val;
          const setRes = setGlobalConfigKey(key, parsedVal);
          const lowerKey = key.toLowerCase();
          if (
            lowerKey === 'server.host' ||
            lowerKey === 'serverurl' ||
            lowerKey === 'host' ||
            lowerKey === 'datadir' ||
            lowerKey.startsWith('remotes.') ||
            lowerKey.startsWith('remote.')
          ) {
            const hasLocalWsConfig = fs.existsSync(path.join(discovered.workspaceRoot, '.esedre', 'esedre.json'));
            await depositExistingProjectSnapshots({
              primaryTargetDir: hasLocalWsConfig ? discovered.workspaceRoot : undefined,
              primaryProjectCode: hasLocalWsConfig ? discovered.config?.projectCode : undefined,
              hostFlag,
            });
          }
          if (isJson) {
            console.log(JSON.stringify(setRes, null, 2));
            return;
          }
          const isCleared =
            typeof val === 'string' &&
            ['none', 'clear', 'null', 'local'].includes(val.trim().toLowerCase()) &&
            (key.toLowerCase() === 'server.host' ||
              key.toLowerCase() === 'serverurl' ||
              key.toLowerCase() === 'host' ||
              key.toLowerCase().startsWith('remotes.') ||
              key.toLowerCase().startsWith('remote.'));
          if (isCleared) {
            console.log(`${colors.green}✔ Cleared central configuration key: ${key}${colors.reset}`);
          } else {
            const actualVal = getGlobalConfigKey(key) ?? parsedVal;
            console.log(`${colors.green}✔ Updated central configuration: ${key} = ${JSON.stringify(actualVal)}${colors.reset}`);
          }
          return;
        }

        if (subAction === 'get') {
          const key = positionals[1];
          const cfg = readGlobalConfig() || {};
          const val = key ? getGlobalConfigKey(key) : cfg;
          if (isJson) {
            console.log(JSON.stringify({ key, value: val }, null, 2));
          } else {
            console.log(val !== undefined ? (typeof val === 'object' ? JSON.stringify(val, null, 2) : String(val)) : `${colors.dim}(not set)${colors.reset}`);
          }
          return;
        }

        // Default: display central configuration
        const globalCfg = readGlobalConfig() || {};
        const configPath = getGlobalConfigPath();

        if (isJson) {
          console.log(JSON.stringify({
            configPath,
            config: globalCfg,
          }, null, 2));
          return;
        }

        const configuredHost = globalCfg.server?.host || globalCfg.serverUrl;
        const resolvedSync = resolveGitSyncConfig(globalCfg);
        console.log(`\n${colors.bold}${colors.cyan}Esedre Central Configuration${colors.reset}`);
        console.log(`  • Config File:   ${configPath} ${fs.existsSync(configPath) ? colors.green + '(active)' + colors.reset : colors.dim + '(default)' + colors.reset}`);
        console.log(`  • Default Port:  ${globalCfg.port || DEFAULT_ESEDRE_PORT}`);
        console.log(`  • Remote Host:   ${configuredHost ? colors.cyan + configuredHost + colors.reset : colors.dim + '(local filesystem)' + colors.reset}`);
        console.log(
          `  • Git Auto-Sync: ${
            resolvedSync.enabled
              ? `${colors.green}${resolvedSync.mode}${colors.reset} (autoCommit: ${resolvedSync.autoCommit}, autoPush: ${resolvedSync.autoPush}, autoPull: ${resolvedSync.autoPull}, remote: ${resolvedSync.remote}, branch: ${resolvedSync.branch}, debounce: ${resolvedSync.debounceSeconds}s, interval: ${resolvedSync.intervalMinutes}m)`
              : `${colors.dim}off (enable local commit with 'ese configure set sync.autoCommit true' or full sync with 'ese configure set sync.mode commit-and-push')${colors.reset}`
          }`
        );

        console.log(`\n${colors.bold}Data Hubs (dataDir):${colors.reset}`);
        if (globalCfg.dataDir) {
          const hubs = Array.isArray(globalCfg.dataDir) ? globalCfg.dataDir : [globalCfg.dataDir];
          for (const h of hubs) {
            console.log(`  • ${colors.cyan}${h}${colors.reset}`);
          }
        } else {
          console.log(`  ${colors.dim}(none configured: add with 'ese configure add <hubPath>')${colors.reset}`);
        }

        console.log(`\n${colors.bold}Linked Projects (projects):${colors.reset}`);
        if (globalCfg.projects && Object.keys(globalCfg.projects).length > 0) {
          for (const [code, p] of Object.entries(globalCfg.projects)) {
            console.log(`  • ${colors.bold}${code}${colors.reset}: ${colors.cyan}${p}${colors.reset}`);
          }
        } else {
          console.log(`  ${colors.dim}(none linked: link with 'ese configure add <projectPath>')${colors.reset}`);
        }

        if (globalCfg.remotes && Object.keys(globalCfg.remotes).length > 0) {
          console.log(`\n${colors.bold}Remote Project Hosts (remotes):${colors.reset}`);
          for (const [code, hostUrl] of Object.entries(globalCfg.remotes)) {
            console.log(`  • ${colors.bold}${code}${colors.reset}: ${colors.cyan}${hostUrl}${colors.reset}`);
          }
        }

        console.log(`\n${colors.bold}Commands:${colors.reset}`);
        console.log(`  • Link external repository: ${colors.cyan}ese configure add <repoPath>${colors.reset}`);
        console.log(`  • Register a data hub:      ${colors.cyan}ese configure add <hubPath>${colors.reset}`);
        console.log(`  • Set remote server host:   ${colors.cyan}ese configure set server.host http://<host>:5674${colors.reset}`);
        console.log(`  • Enable local auto-commit: ${colors.cyan}ese configure set sync.autoCommit true${colors.reset}`);
        console.log(`  • Enable remote auto-push:  ${colors.cyan}ese configure set sync.autoPush true${colors.reset}`);
        console.log(`  • Set sync mode preset:     ${colors.cyan}ese configure set sync.mode <off|commit-only|pull-only|commit-and-push>${colors.reset}`);
        console.log(`  • Sync data hub manually:   ${colors.cyan}ese sync [--status | --commit-only | --pull | --push]${colors.reset}`);
        console.log(`  • Create hub project:       ${colors.cyan}ese init --project <code> --name "<name>"${colors.reset}`);
        console.log(`  • Unlink a project or hub:  ${colors.cyan}ese configure remove <code|path>${colors.reset}`);
        console.log(`  • Set setting value:        ${colors.cyan}ese configure set <key> <value>${colors.reset}`);
        console.log(`  • Bring new repo online:    ${colors.cyan}ese init [path]${colors.reset}`);
        return;
      }

      case 'upgrade': {
        const isAll = Boolean(flags['all'] || flags['a']);
        const isForce = Boolean(flags['force'] || flags['f']);
        const targetProjectFlag = (flags['project'] || flags['p']) as string | undefined;

        if (isAll) {
          const globalCfg = readGlobalConfig();
          const allRes = await upgradeAllWorkspaces({
            currentWorkspaceRoot: discovered.workspaceRoot,
            globalConfig: globalCfg,
            force: isForce,
          });

          if (isJson) {
            console.log(JSON.stringify(allRes, null, 2));
            return;
          }

          if (allRes.workspaces.length === 0 && allRes.projectMigrations.length === 0) {
            console.log(`${colors.yellow}No registered workspaces found to upgrade.${colors.reset}`);
            return;
          }

          console.log(`\n${colors.bold}${colors.green}✔ Esedre multi-workspace upgrade completed across ${allRes.workspaces.length} workspace(s):${colors.reset}`);
          for (const w of allRes.workspaces) {
            if (w.error) {
              console.log(`  • ${colors.red}✗ ${w.name} (${w.dir}): ${w.error}${colors.reset}`);
            } else {
              const snapStr = w.totalTickets !== undefined ? ` (${w.totalTickets} tickets projected)` : '';
              console.log(`  • ${colors.bold}${w.name}${colors.reset} (${w.dir}):`);
              console.log(`    - Wrappers updated in .esedre/`);
              if (w.migration) {
                console.log(
                  `    - Data Schema: v${w.migration.currentSchemaVersion} (${
                    w.migration.appliedMigrations.length > 0
                      ? `${w.migration.appliedMigrations.length} migration(s) applied`
                      : 'up to date'
                  })`
                );
              }
              if (w.totalTickets !== undefined) {
                console.log(`    - Refreshed .esedre/snapshot.json${snapStr}`);
              }
              if (w.upgrade.skillConfigured) {
                console.log(`    - Updated .agents/skills/esedre/SKILL.md`);
              } else if (w.upgrade.skillStatus === 'CUSTOMIZED') {
                console.log(`    - Preserved customized .agents/skills/esedre/SKILL.md`);
              }
              if (w.upgrade.ruleSizeWarnings && w.upgrade.ruleSizeWarnings.length > 0) {
                for (const rw of w.upgrade.ruleSizeWarnings) {
                  console.log(`    - ${colors.yellow}⚠️  ${rw.message}${colors.reset}`);
                }
              }
            }
          }
          if (allRes.projectMigrations.length > 0) {
            console.log(`\n${colors.bold}Project Data Schemas (${allRes.projectMigrations.length}):${colors.reset}`);
            for (const m of allRes.projectMigrations) {
              const migNote =
                m.appliedMigrations.length > 0
                  ? `${colors.green}migrated v${m.previousSchemaVersion} -> v${m.currentSchemaVersion} (${m.appliedMigrations.length} step(s))${colors.reset}`
                  : `v${m.currentSchemaVersion} (engine v${m.esedreVersion})`;
              console.log(`  • ${colors.bold}${m.projectCode}${colors.reset}: ${migNote}`);
            }
          }
          return;
        }

        if (targetProjectFlag && typeof targetProjectFlag === 'string') {
          const cleanCode = targetProjectFlag.trim();
          if (!isProjectAuthorized(cleanCode, discovered.config?.allowedProjects)) {
            throw new EsedreAuthorizationError(cleanCode);
          }
          const fsTarget =
            rawStorage instanceof FilesystemStorageAdapter
              ? rawStorage
              : new FilesystemStorageAdapter(discovered.workspaceRoot, discovered.config);
          const migration = await upgradeProjectData(fsTarget, cleanCode, { forceStamp: isForce });
          let snapshotTickets: number | undefined;
          const targetSnapshotDir =
            discovered.config?.projectCode &&
            discovered.config.projectCode.toLowerCase() === migration.projectCode.toLowerCase()
              ? discovered.workspaceRoot
              : storage.getProjectRepoRoot?.(migration.projectCode);
          if (targetSnapshotDir) {
            const snap = await generateProjectSnapshot(storage, migration.projectCode, targetSnapshotDir);
            snapshotTickets = snap.totalTickets;
          }
          if (isJson) {
            console.log(
              JSON.stringify(
                {
                  project: migration.projectCode,
                  migration,
                  ...(snapshotTickets !== undefined ? { snapshot: { totalTickets: snapshotTickets } } : {}),
                },
                null,
                2
              )
            );
          } else {
            console.log(
              `${colors.bold}${colors.green}✔ Project '${migration.projectCode}' data schema upgraded!${colors.reset}`
            );
            console.log(
              `  • Data Schema: v${migration.previousSchemaVersion} -> v${migration.currentSchemaVersion} (Esedre v${migration.esedreVersion})`
            );
            console.log(
              `  • Applied Migrations: ${
                migration.appliedMigrations.length > 0
                  ? migration.appliedMigrations.map((m) => `v${m.version} (${m.description})`).join(', ')
                  : '0 (schema metadata stamped)'
              }`
            );
            if (migration.backupPath) {
              console.log(`  • Pre-Migration Backup: ${migration.backupPath}`);
            }
            if (snapshotTickets !== undefined) {
              console.log(`  • Refreshed .esedre/snapshot.json (${snapshotTickets} tickets projected)`);
            }
          }
          return;
        }

        const targetDir = positionals[0] ? path.resolve(positionals[0]) : discovered.workspaceRoot;
        const targetDiscovered = targetDir === discovered.workspaceRoot
          ? discovered
          : findEsedreConfig(targetDir, { fallbackToGlobal: true });
        const res = configureWorkspace(targetDir, {
          projectCode: targetDiscovered.config?.projectCode,
          allowedProjects: targetDiscovered.config?.allowedProjects,
          port: targetDiscovered.config?.port,
          force: isForce,
        });

        // Also run project data schema migrations and refresh snapshot
        const projectCode = targetDiscovered.config?.projectCode;
        if (!projectCode) {
          console.error(`${colors.red}Error: "projectCode" is required in esedre.json configuration (no default fallback).${colors.reset}`);
          process.exit(1);
        }
        const targetAdapterBundle =
          targetDir === discovered.workspaceRoot
            ? { rawStorage, storage }
            : createStorageAdapter(targetDiscovered, { hostFlag });
        const migration =
          targetAdapterBundle.rawStorage instanceof FilesystemStorageAdapter
            ? await upgradeProjectData(targetAdapterBundle.rawStorage, projectCode, { forceStamp: isForce })
            : {
                projectCode,
                previousSchemaVersion: CURRENT_DATA_VERSION,
                currentSchemaVersion: CURRENT_DATA_VERSION,
                esedreVersion: CURRENT_ESEDRE_VERSION,
                appliedMigrations: [] as Array<{ version: string; description: string }>,
                backupPath: undefined,
              };
        const snapshot = await generateProjectSnapshot(targetAdapterBundle.storage, projectCode, targetDir);

        if (isJson) {
          console.log(
            JSON.stringify(
              {
                upgrade: res,
                migration,
                snapshot: { totalTickets: snapshot.totalTickets },
              },
              null,
              2
            )
          );
        } else {
          console.log(`${colors.bold}${colors.green}✔ Esedre upgrade completed!${colors.reset}`);
          console.log(`  • Esedre Engine Version: ${CURRENT_ESEDRE_VERSION}`);
          console.log(
            `  • Project Data Schema (${migration.projectCode}): v${migration.currentSchemaVersion}${
              migration.appliedMigrations.length > 0
                ? ` (${migration.appliedMigrations.length} migration(s) applied from v${migration.previousSchemaVersion})`
                : ''
            }`
          );
          if (migration.backupPath) {
            console.log(`  • Pre-Migration Backup: ${migration.backupPath}`);
          }
          console.log(`  • Wrappers updated in .esedre/`);
          console.log(`  • Refreshed .esedre/snapshot.json (${snapshot.totalTickets} tickets projected)`);
          if (res.skillConfigured) {
            console.log(`  • ${colors.green}Updated .agents/skills/esedre/SKILL.md to latest template${colors.reset}`);
          } else if (res.skillStatus === 'CUSTOMIZED') {
            console.log(`  • ${colors.yellow}Notice: .agents/skills/esedre/SKILL.md is customized; preserved user modifications (use --force to overwrite).${colors.reset}`);
          }
          if (res.ruleSizeWarnings && res.ruleSizeWarnings.length > 0) {
            for (const rw of res.ruleSizeWarnings) {
              console.log(`  • ${colors.yellow}⚠️  ${rw.message}${colors.reset}`);
            }
          }
        }
        return;
      }

      case 'refresh':
      case 'snapshot': {
        const includePlans = Boolean(flags['include-plans'] || flags['includePlans']);
        const isFull = Boolean(flags['full']);
        const configuredCode =
          typeof discovered.config?.projectCode === 'string' && discovered.config.projectCode.trim()
            ? discovered.config.projectCode.trim()
            : undefined;

        const rawCliProjTokens = collectCliRefValues(multiFlags, flags, ['project', 'p', 'projects']) || [];
        const hasExplicitProjectsFlag =
          Boolean(multiFlags['projects']?.length) || typeof flags['projects'] === 'string';
        const isAllFlag =
          Boolean(flags['all'] || flags['a']) ||
          rawCliProjTokens.some((c) => c.toLowerCase() === 'all');

        const dedupedCliCodes: string[] = [];
        const seenCliLower = new Set<string>();
        for (const c of rawCliProjTokens) {
          const lower = c.toLowerCase();
          if (!seenCliLower.has(lower)) {
            seenCliLower.add(lower);
            dedupedCliCodes.push(c);
          }
        }

        const runSingleCliSnapshot = async (
          code: string,
          allowSkipOnConflict: boolean
        ): Promise<{
          projectCode: string;
          writtenToDisk: boolean;
          snapshot: Awaited<ReturnType<typeof generateProjectSnapshot>>;
        }> => {
          const explicitTargetDir =
            configuredCode && configuredCode.toLowerCase() === code.trim().toLowerCase()
              ? discovered.workspaceRoot
              : storage.getProjectRepoRoot?.(code);
          const conflictingWorkspaceCode = !explicitTargetDir
            ? getConflictingWorkspaceProjectCode(discovered.workspaceRoot, code)
            : null;
          if (conflictingWorkspaceCode) {
            if (allowSkipOnConflict || isJson) {
              const memSnap = await generateProjectSnapshot(storage, code, discovered.workspaceRoot, {
                includePlans,
                skipDiskWrite: true,
              });
              return { projectCode: memSnap.projectCode, writtenToDisk: false, snapshot: memSnap };
            }
            console.error(
              `${colors.red}Error: Project '${code}' has no registered repository root, and current workspace belongs to '${conflictingWorkspaceCode}' (.esedre/snapshot.json preserved).${colors.reset}`
            );
            process.exit(1);
          }
          const targetOutputDir = explicitTargetDir || discovered.workspaceRoot;
          const snap = await generateProjectSnapshot(storage, code, targetOutputDir, { includePlans });
          return { projectCode: snap.projectCode, writtenToDisk: true, snapshot: snap };
        };

        if (isAllFlag || hasExplicitProjectsFlag || dedupedCliCodes.length > 1) {
          const visibleProjects = await storage.getProjects();
          let targetCodes: string[];
          if (isAllFlag) {
            targetCodes = visibleProjects.map((p) => p.code);
          } else {
            targetCodes = [];
            for (const reqCode of dedupedCliCodes) {
              // Atomic pre-flight authorization check before writing any snapshot
              await storage.listTickets({ project: reqCode });
              const matched = visibleProjects.find((p) => p.code.toLowerCase() === reqCode.toLowerCase());
              if (visibleProjects.length > 0 && !matched) {
                throw new Error(`Project '${reqCode}' not found.`);
              }
              targetCodes.push(matched?.code || reqCode);
            }
          }

          const results: Array<Record<string, any>> = [];
          const refreshedProjects: string[] = [];
          for (const code of targetCodes) {
            const single = await runSingleCliSnapshot(code, true);
            if (single.writtenToDisk) {
              refreshedProjects.push(single.projectCode);
            }
            results.push(
              isFull
                ? single.snapshot
                : {
                    success: true,
                    version: single.snapshot.version,
                    projectCode: single.projectCode,
                    path: single.writtenToDisk ? '.esedre/snapshot.json' : null,
                    writtenToDisk: single.writtenToDisk,
                    totalTickets: single.snapshot.totalTickets,
                    lastTicketId: single.snapshot.lastTicketId,
                    activeLeasesCount: single.snapshot.activeLeases?.length ?? 0,
                    milestonesCount: single.snapshot.milestones?.length ?? 0,
                    includePlans,
                    generatedAt: single.snapshot.generatedAt,
                  }
            );
          }

          if (isJson) {
            console.log(
              JSON.stringify(
                {
                  success: true,
                  version: CURRENT_ESEDRE_VERSION,
                  projectCode: isAllFlag ? 'all' : targetCodes.join(','),
                  writtenToDisk: refreshedProjects.length > 0,
                  refreshedCount: refreshedProjects.length,
                  refreshedProjects,
                  includePlans,
                  projects: results,
                  generatedAt: new Date().toISOString(),
                },
                null,
                2
              )
            );
          } else {
            console.log(
              `${colors.green}✔ Refreshed ${refreshedProjects.length} project snapshot(s)${
                refreshedProjects.length > 0 ? `: ${refreshedProjects.join(', ')}` : ''
              }${colors.reset}`
            );
          }
          return;
        }

        const projectCode = dedupedCliCodes[0] || configuredCode;
        if (!projectCode) {
          console.error(`${colors.red}Error: Project code is required (--project <code> or configure projectCode in esedre.json).${colors.reset}`);
          process.exit(1);
        }
        const single = await runSingleCliSnapshot(projectCode, false);
        const snapshot = single.snapshot;
        if (isJson) {
          if (isFull) {
            console.log(JSON.stringify(snapshot, null, 2));
          } else {
            console.log(
              JSON.stringify(
                {
                  success: true,
                  version: snapshot.version,
                  projectCode: snapshot.projectCode,
                  path: single.writtenToDisk ? '.esedre/snapshot.json' : null,
                  writtenToDisk: single.writtenToDisk,
                  refreshedProjects: single.writtenToDisk ? [snapshot.projectCode] : [],
                  totalTickets: snapshot.totalTickets,
                  lastTicketId: snapshot.lastTicketId,
                  activeLeasesCount: snapshot.activeLeases?.length ?? 0,
                  milestonesCount: snapshot.milestones?.length ?? 0,
                  includePlans,
                  generatedAt: snapshot.generatedAt,
                },
                null,
                2
              )
            );
          }
        } else {
          console.log(`${colors.green}✔ Generated projection snapshot for project '${snapshot.projectCode}'${colors.reset}`);
          console.log(`  • Location: .esedre/snapshot.json`);
          console.log(`  • Tickets: ${snapshot.totalTickets}`);
          console.log(`  • Timestamp: ${snapshot.generatedAt}`);
        }
        return;
      }

      case 'mcp': {
        try {
          setupGlobalAntigravityMcpConfig();
        } catch {}
        const mcpServer = new EsedreMcpServer(storage, {
          workspaceRoot: discovered.workspaceRoot,
          config: discovered.config,
          projectCode: discovered.config?.projectCode,
          useGlobalContextBridge: true,
        });
        mcpServer.start();
        return;
      }

      case 'hook': {
        const res = await handleAntigravityPreToolHookCli();
        process.stdout.write(JSON.stringify(res) + '\n');
        return;
      }

      case 'start': {
        const flagPort = flags['port'] ? parseInt(String(flags['port']), 10) : undefined;
        const ports = resolvePorts(discovered.config, { port: flagPort });
        const port = ports.gateway;
        const isForeground = Boolean(flags['foreground'] || flags['f']);

        // The gateway server hosts the developer's Web UI and portfolio view.
        // It must possess unconstrained visibility across all registered data hubs and projects.
        const serverConfig = {
          ...discovered.config,
          allowedProjects: ['*'],
        };
        const serverStorage = new FilesystemStorageAdapter(discovered.workspaceRoot, serverConfig);
        printDuplicateProjectWarnings(serverStorage, isJson);

        if (isForeground) {
          const cluster = startGatewayCluster({
            gatewayPort: ports.gateway,
            ...(ports.uiExplicit ? { uiPort: ports.ui } : {}),
            ...(ports.apiExplicit ? { apiPort: ports.api } : {}),
            storage: serverStorage,
            workspaceRoot: discovered.workspaceRoot,
          });

          console.log(`${colors.bold}${colors.green}✔ Esedre Server active on http://localhost:${ports.gateway}${colors.reset}`);
          console.log(`  • Web UI:      http://localhost:${ports.gateway}/app (internal: ${ports.ui || 'auto'})`);
          console.log(`  • REST API:    http://localhost:${ports.gateway}/api (internal: ${ports.api || 'auto'})`);
          console.log(`  • Rewrite /:   http://localhost:${ports.gateway}/ -> http://localhost:${ports.gateway}/app/`);
          console.log(`  • Portfolio:   http://localhost:${ports.gateway}/app?project=all`);
          console.log(`  • Press Ctrl+C to stop.`);

          const shutdownCluster = async () => { console.log(`\n${colors.dim}Shutting down Esedre cluster...${colors.reset}`); await cluster.close(); process.exit(0); }; process.on('SIGTERM', shutdownCluster); process.on('SIGINT', async () => {
            console.log(`\n${colors.dim}Shutting down Esedre cluster...${colors.reset}`);
            await cluster.close();
            process.exit(0);
          });
          return;
        }

        const quiet = Boolean(flags['quiet'] || isJson);
        const state = await startDaemon({ port, quiet, workspaceRoot: discovered.workspaceRoot });
        if (isJson) {
          console.log(JSON.stringify(state, null, 2));
        }
        return;
      }

      case 'stop': {
        const flagPort = flags['port'] ? parseInt(String(flags['port']), 10) : undefined;
        const port = resolvePorts(discovered.config, { port: flagPort }).gateway;
        const quiet = Boolean(flags['quiet'] || isJson);
        const stopped = await stopDaemon({ port, quiet, workspaceRoot: discovered.workspaceRoot });
        if (isJson) {
          console.log(JSON.stringify({ port, stopped }, null, 2));
        }
        return;
      }

      case 'status': {
        printDuplicateProjectWarnings(storage, isJson);
        const flagPort = flags['port'] ? parseInt(String(flags['port']), 10) : undefined;
        const port = resolvePorts(discovered.config, { port: flagPort }).gateway;
        const useRemoteStatus = Boolean(remoteHost && flagPort === undefined);
        const status = useRemoteStatus
          ? await getRemoteDaemonStatus(remoteHost!)
          : await getDaemonStatus({ port, workspaceRoot: discovered.workspaceRoot });
        const globalCfg = readGlobalConfig() || discovered.config;
        const outdatedWrappers = findOutdatedWrappers(discovered.workspaceRoot, globalCfg);
        let visibleProjects: ProjectDescriptor[] = [];
        if (!useRemoteStatus || status.running) {
          try {
            visibleProjects = await storage.getProjects();
          } catch {}
        }
        const pendingSchemaProjects = visibleProjects
          .map((p) => checkProjectCompatibility(p, { operation: 'read' }))
          .filter((c) => c.needsUpgrade);

        if (isJson) {
          console.log(
            JSON.stringify(
              {
                ...status,
                dataVersion: CURRENT_DATA_VERSION,
                outdatedWrappers,
                pendingSchemaProjects: pendingSchemaProjects.map((c) => ({
                  projectCode: c.projectCode,
                  currentSchemaVersion: c.schemaVersion,
                  targetSchemaVersion: CURRENT_DATA_VERSION,
                })),
              },
              null,
              2
            )
          );
        } else {
          if (status.remote) {
            if (status.running) {
              console.log(`${colors.bold}${colors.green}● Remote Esedre daemon is RUNNING${colors.reset}`);
              console.log(`  • Host:        ${status.host}`);
              console.log(`  • Port:        ${status.port}`);
              if (status.pid) console.log(`  • Remote PID:  ${status.pid}`);
              if (status.version) console.log(`  • Version:     v${status.version} (schema v${status.schemaVersion ?? CURRENT_DATA_VERSION})`);
              if (status.uptimeSeconds !== undefined) console.log(`  • Uptime:      ${status.uptimeSeconds}s`);
              if (status.startedAt) console.log(`  • Started:     ${status.startedAt}`);
              if (status.projects?.length) console.log(`  • Projects:    ${status.projects.join(', ')}`);
              if (status.sync) {
                const hubCount = status.sync.hubs.length;
                const pendingTotal = status.sync.hubs.reduce((sum, h) => sum + (h.pendingCommits || 0), 0);
                const modeLabel = status.sync.config?.mode || (status.sync.enabled ? 'enabled' : 'off');
                console.log(
                  `  • Git Sync:    ${status.sync.enabled ? `${colors.green}${modeLabel}${colors.reset}` : `${colors.dim}off${colors.reset}`} (${hubCount} hub(s), ${pendingTotal} pending commit(s))`
                );
              }
            } else {
              console.log(`${colors.yellow}○ Remote Esedre daemon is OFFLINE (${status.host})${colors.reset}`);
            }
          } else if (status.running) {
            console.log(`${colors.bold}${colors.green}● Esedre daemon is RUNNING${colors.reset}`);
            console.log(`  • Port:        ${status.port}`);
            if (status.pid) console.log(`  • PID:         ${status.pid}`);
            if (status.version) console.log(`  • Version:     v${status.version} (schema v${CURRENT_DATA_VERSION})`);
            if (status.uptimeSeconds !== undefined) console.log(`  • Uptime:      ${status.uptimeSeconds}s`);
            if (status.startedAt) console.log(`  • Started:     ${status.startedAt}`);
            if (status.projects?.length) console.log(`  • Projects:    ${status.projects.join(', ')}`);
            if (status.logFile) console.log(`  • Logs:        ${status.logFile}`);
            if (status.sync) {
              const hubCount = status.sync.hubs.length;
              const pendingTotal = status.sync.hubs.reduce((sum, h) => sum + (h.pendingCommits || 0), 0);
              const modeLabel = status.sync.config?.mode || (status.sync.enabled ? 'enabled' : 'off');
              console.log(
                `  • Git Sync:    ${status.sync.enabled ? `${colors.green}${modeLabel}${colors.reset}` : `${colors.dim}off${colors.reset}`} (${hubCount} hub(s), ${pendingTotal} pending commit(s))`
              );
            }

            if (status.staleVersion) {
              console.log(`\n${colors.yellow}⚠️  Warning: Daemon is running v${status.version}, but v${status.installedVersion} is installed.${colors.reset}`);
              console.log(`   Restart to apply updates: ${colors.cyan}ese stop && ese start${colors.reset}`);
            }
          } else {
            console.log(`${colors.yellow}○ Esedre daemon is STOPPED (port ${status.port})${colors.reset}`);
            if (status.logFile && fs.existsSync(status.logFile)) {
              console.log(`  • Recent Logs: ${status.logFile}`);
            }
          }

          if (outdatedWrappers.length > 0) {
            console.log(`\n${colors.yellow}Notice: ${outdatedWrappers.length} workspace(s) have legacy CMD wrappers (${outdatedWrappers.map((o) => o.name).join(', ')}). Run 'ese upgrade --all' to update.${colors.reset}`);
          }
          if (pendingSchemaProjects.length > 0) {
            const listStr = pendingSchemaProjects
              .map((c) => `${c.projectCode} (v${c.schemaVersion} -> v${CURRENT_DATA_VERSION})`)
              .join(', ');
            console.log(
              `\n${colors.yellow}Notice: ${pendingSchemaProjects.length} project(s) have pending data schema migrations: ${listStr}. Run 'ese upgrade --project <code>' or 'ese upgrade --all'.${colors.reset}`
            );
          }
        }
        return;
      }

      case 'logs': {
        const flagPort = flags['port'] ? parseInt(String(flags['port']), 10) : undefined;
        const port = resolvePorts(discovered.config, { port: flagPort }).gateway;
        const lines = flags['lines'] ? parseInt(String(flags['lines']), 10) : 40;
        printDaemonLogs({ port, lines, workspaceRoot: discovered.workspaceRoot });
        return;
      }

      case 'sync': {
        const sub = positionals[0]?.toLowerCase();
        const isStatusOnly = Boolean(flags['status'] || flags['s'] || sub === 'status');
        const hubFlag = typeof flags['hub'] === 'string' ? flags['hub'] : undefined;

        if (isStatusOnly) {
          const report = storage.getSyncStatus
            ? await storage.getSyncStatus(hubFlag)
            : await getGitSyncStatusReport(discovered.config || readGlobalConfig(), hubFlag);
          if (isJson) {
            console.log(JSON.stringify(report, null, 2));
            return;
          }
          console.log(`\n${colors.bold}${colors.cyan}Esedre Data Hub Git Sync Status${colors.reset}`);
          console.log(
            `  • Mode:      ${
              report.enabled
                ? `${colors.green}${report.config.mode}${colors.reset}`
                : `${colors.dim}off${colors.reset}`
            } (autoCommit: ${report.config.autoCommit}, autoPush: ${report.config.autoPush}, autoPull: ${report.config.autoPull}, remote: ${report.config.remote}, branch: ${report.config.branch}, debounce: ${report.config.debounceSeconds}s, interval: ${report.config.intervalMinutes}m)`
          );
          if (report.hubs.length === 0) {
            console.log(`  • Hubs:      ${colors.dim}(no data hubs configured in dataDir)${colors.reset}`);
            return;
          }
          for (const h of report.hubs) {
            const stateColor =
              h.status === 'idle'
                ? colors.green
                : h.status === 'disabled'
                  ? colors.dim
                  : h.status === 'offline'
                    ? colors.yellow
                    : colors.red;
            console.log(`\n  ${colors.bold}Hub:${colors.reset} ${colors.cyan}${h.hubDir}${colors.reset}`);
            console.log(`    - State:           ${stateColor}${h.status}${colors.reset} (mode: ${h.mode || report.config.mode})`);
            console.log(`    - Remote / Branch: ${h.remote} / ${h.branch}`);
            console.log(`    - Dirty Files:     ${h.dirtyFilesCount ?? 0}`);
            console.log(`    - Pending Commits: ${h.pendingCommits}`);
            if (h.lastCommitSha) {
              console.log(
                `    - Last Commit:     ${h.lastCommitSha}${h.lastCommitMessage ? ` (${h.lastCommitMessage})` : ''}`
              );
            }
            if (h.lastSyncedAt) {
              console.log(`    - Last Synced At:  ${h.lastSyncedAt}`);
            }
            if (h.lastError) {
              console.log(`    - Last Error:      ${colors.yellow}${h.lastError}${colors.reset}`);
            }
          }
          return;
        }

        const activeCfg = discovered.config || readGlobalConfig();
        const resolvedSync = resolveGitSyncConfig(activeCfg);
        const { commit, pull, push } = resolveSyncCliStages(flags, sub, resolvedSync);

        const results = storage.syncDataHub
          ? await storage.syncDataHub({
              hubDir: hubFlag,
              pull,
              push,
              commit,
              force: true,
            })
          : await globalGitSyncCoordinator.flushAll(activeCfg, {
              pull,
              push,
              commit,
              force: true,
            });

        const hasFailure = results.some((r) => r.status === 'error' || r.status === 'conflict');
        if (isJson) {
          console.log(
            JSON.stringify(
              {
                success: !hasFailure,
                results,
              },
              null,
              2
            )
          );
          if (hasFailure) process.exit(1);
          return;
        }

        if (results.length === 0) {
          console.log(`${colors.yellow}No configured data hubs found to synchronize.${colors.reset}`);
          return;
        }

        for (const r of results) {
          if (r.status === 'error' || r.status === 'conflict') {
            console.error(
              `${colors.red}✗ Sync ${r.status} for ${r.hubDir}: ${r.error || 'Unknown error'}${colors.reset}`
            );
          } else if (r.status === 'offline') {
            const offlinePrefix = r.committed
              ? `Synced local commit for ${r.hubDir}`
              : `Checked ${r.hubDir}`;
            console.log(
              `${colors.yellow}⚠️  ${offlinePrefix} (remote offline: ${r.error || 'deferred push'}, pending commits: ${r.pendingCommits})${colors.reset}`
            );
          } else {
            const commitDetail = r.committed
              ? `committed ${r.commitSha || ''} "${r.commitMessage || ''}"`
              : commit
                ? 'working tree clean'
                : 'commit skipped';
            console.log(
              `${colors.green}✔ Synced data hub ${r.hubDir}${colors.reset} (${commitDetail}, pulled: ${r.pulled ? 'yes' : 'no'}, pushed: ${r.pushed ? 'yes' : 'no'}, pending: ${r.pendingCommits})`
            );
          }
        }
        if (hasFailure) {
          process.exit(1);
        }
        return;
      }

      case 'rename-project': {
        const oldCode = positionals[0];
        const newCode = positionals[1];
        if (!oldCode || !newCode) {
          console.error(`${colors.red}Error: Both oldCode and newCode are required (e.g. ese rename-project OldApp NewApp)${colors.reset}`);
          process.exit(1);
        }
        const newName = (flags['name'] || flags['n']) as string | undefined;
        const result = await storage.renameProjectCode({ oldCode, newCode, newName });
        if (isJson) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(`${colors.green}✔ Successfully renamed project "${result.oldCode}" to "${result.newCode}"${colors.reset}`);
          console.log(`  • Display Name: ${result.project.name}`);
          console.log(`  • Migrated Tickets: ${result.migratedTicketsCount}`);
          if (result.updatedHubs.length > 0) {
            console.log(`  • Updated Data Hubs: ${result.updatedHubs.length}`);
          }
          if (result.updatedConfigs.length > 0) {
            console.log(`  • Updated Configs: ${result.updatedConfigs.join(', ')}`);
          }
        }
        return;
      }

      case 'project': {
        const sub = positionals[0]?.toLowerCase();
        if (sub === 'rename') {
          const oldCode = positionals[1];
          const newCode = positionals[2];
          if (!oldCode || !newCode) {
            console.error(`${colors.red}Error: Both oldCode and newCode are required (e.g. ese project rename OldApp NewApp)${colors.reset}`);
            process.exit(1);
          }
          const newName = (flags['name'] || flags['n']) as string | undefined;
          const result = await storage.renameProjectCode({ oldCode, newCode, newName });
          if (isJson) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            console.log(`${colors.green}✔ Successfully renamed project "${result.oldCode}" to "${result.newCode}"${colors.reset}`);
            console.log(`  • Display Name: ${result.project.name}`);
            console.log(`  • Migrated Tickets: ${result.migratedTicketsCount}`);
          }
          return;
        }

        if (sub === 'set') {
          const code = positionals[1] || (flags['project'] as string) || (flags['p'] as string);
          if (!code) {
            console.error(`${colors.red}Error: Project code is required (e.g. ese project set Core --name "Core Service")${colors.reset}`);
            process.exit(1);
          }
          const name = (flags['name'] || flags['n']) as string | undefined;
          const description = (flags['description'] || flags['desc'] || flags['d']) as string | undefined;
          const repoUrl =
            (flags['repo'] as string | undefined) ??
            (flags['repo-url'] as string | undefined) ??
            (flags['repoUrl'] as string | undefined);
          const updated = await storage.updateProject({ code, name, description, repoUrl });
          if (isJson) {
            console.log(JSON.stringify(updated, null, 2));
          } else {
            console.log(`${colors.green}✔ Updated project "${updated.code}"${colors.reset}`);
            console.log(`  • Name: ${updated.name}`);
            console.log(`  • Description: ${updated.description}`);
            if (updated.repoUrl) {
              console.log(`  • Repository: ${updated.repoUrl}`);
            }
          }
          return;
        }

        printDuplicateProjectWarnings(storage, isJson);
        const projects = await storage.getProjects();
        if (isJson) {
          console.log(JSON.stringify(projects, null, 2));
        } else {
          console.log(`${colors.bold}Registered Projects:${colors.reset}`);
          for (const p of projects) {
            const compat = checkProjectCompatibility(p, { operation: 'read' });
            const verTag = compat.needsUpgrade
              ? `${colors.yellow}[schema v${compat.schemaVersion} -> upgrade to v${CURRENT_DATA_VERSION} available]${colors.reset}`
              : `${colors.dim}[schema v${compat.schemaVersion}]${colors.reset}`;
            console.log(`  • ${colors.bold}${p.code}${colors.reset} (#${p.id}): ${p.name}: ${colors.dim}${p.description}${colors.reset} ${verTag}`);
          }
        }
        return;
      }

      case 'projects': {
        printDuplicateProjectWarnings(storage, isJson);
        const projects = await storage.getProjects();
        if (isJson) {
          console.log(JSON.stringify(projects, null, 2));
        } else {
          console.log(`${colors.bold}Registered Projects:${colors.reset}`);
          for (const p of projects) {
            const compat = checkProjectCompatibility(p, { operation: 'read' });
            const verTag = compat.needsUpgrade
              ? `${colors.yellow}[schema v${compat.schemaVersion} -> upgrade to v${CURRENT_DATA_VERSION} available]${colors.reset}`
              : `${colors.dim}[schema v${compat.schemaVersion}]${colors.reset}`;
            console.log(`  • ${colors.bold}${p.code}${colors.reset} (#${p.id}): ${p.name}: ${colors.dim}${p.description}${colors.reset} ${verTag}`);
          }
        }
        return;
      }

      case 'list': {
        printDuplicateProjectWarnings(storage, isJson);
        const rawProject = flags['project'] as string;
        const project =
          rawProject && rawProject.trim().toLowerCase() === 'all'
            ? undefined
            : (rawProject || discovered.config?.projectCode || undefined);
        const status = (flags['status'] as TicketStatus) || undefined;
        const isCompact = Boolean(flags['compact']);
        const includeCompleted =
          flags['include-completed'] !== undefined
            ? Boolean(flags['include-completed'])
            : flags['includeCompleted'] !== undefined
              ? Boolean(flags['includeCompleted'])
              : true;
        const rawStatusLower = typeof status === 'string' ? status.trim().toLowerCase() : '';
        const release = (flags['release'] as string) || undefined;
        const rawReleaseLower = typeof release === 'string' ? release.trim().toLowerCase() : '';
        const isReleaseQueryIncludingCompleted =
          Boolean(rawReleaseLower) && rawReleaseLower !== 'none' && rawReleaseLower !== 'unassigned';
        const isExplicitClosedQuery =
          rawStatusLower === 'completed' ||
          rawStatusLower === 'complete' ||
          rawStatusLower === 'rejected' ||
          rawStatusLower === 'closed' ||
          (isReleaseQueryIncludingCompleted && rawStatusLower !== 'active' && rawStatusLower !== 'open');
        const type = ((flags['type'] as TicketType) || (flags['category'] as TicketType)) || undefined;
        const category = type;
        const rawPriority = flags['priority'] as string;
        let priority: TicketPriority | 'none' | undefined;
        if (rawPriority) {
          const lower = rawPriority.trim().toLowerCase();
          if (lower === 'none' || lower === 'null') {
            priority = 'none';
          } else {
            const norm = normalizePriority(rawPriority);
            if (!norm) {
              console.error(`${colors.red}Error: Invalid priority filter '${rawPriority}'. Valid options: Critical, High, Medium, Low, none${colors.reset}`);
              process.exit(1);
            }
            priority = norm;
          }
        }
        const search = (flags['search'] as string) || undefined;
        const milestone = (flags['milestone'] as string) || (flags['m'] as string) || undefined;
        const featureFlag = ((flags['flag'] as string) || (flags['feature-flag'] as string)) || undefined;
        const isBlocked = flags['blocked'] !== undefined ? Boolean(flags['blocked']) : undefined;
        const linkedTo = (flags['linked-to'] as string) || (flags['linkedTo'] as string) || undefined;
        const leased = flags['leased'] !== undefined ? Boolean(flags['leased']) : undefined;
        const leasedBy = (flags['leased-by'] as string) || (flags['leasedBy'] as string) || undefined;

        const rawTickets = await storage.listTickets({
          project,
          status,
          type,
          category,
          priority,
          milestone,
          release,
          featureFlag,
          search,
          isBlocked,
          linkedTo,
          leased,
          leasedBy,
          ...(!isExplicitClosedQuery ? { includeCompleted } : {}),
        });
        const tickets =
          includeCompleted === false && !isExplicitClosedQuery
            ? rawTickets.filter((t) => !isTerminalTicketStatus(t.meta.status))
            : rawTickets;
        if (discovered.config?.projectCode && !fs.existsSync(path.join(discovered.workspaceRoot, '.esedre', 'snapshot.json'))) {
          await refreshCliSnapshotAfterMutation(storage, discovered, [discovered.config.projectCode, project]);
        }
        if (isJson) {
          console.log(JSON.stringify(tickets.map((t) => {
            const projectCode = t.projectDescriptor?.code || t.meta.project || 'UNASSIGNED';
            const ticketKey = `${projectCode}-${t.meta.id}`;
            if (isCompact) {
              return {
                id: t.meta.id,
                ticketKey,
                title: normalizeDashesAndMojibake(t.meta.title),
                type: t.meta.type || t.meta.category,
                category: t.meta.type || t.meta.category,
                status: t.meta.status,
                ...(t.meta.priority ? { priority: t.meta.priority } : {}),
                ...(t.meta.complexity ? { complexity: normalizeDashesAndMojibake(t.meta.complexity) } : {}),
                ...(t.meta.estimatedEffort ? { effort: normalizeDashesAndMojibake(t.meta.estimatedEffort) } : {}),
                ...(t.meta.milestone ? { milestone: t.meta.milestone } : {}),
                ...(t.meta.release ? { release: t.meta.release } : {}),
                ...(t.meta.featureFlag ? { featureFlag: t.meta.featureFlag } : {}),
                ...(t.meta.inheritedFeatureFlag ? { inheritedFeatureFlag: t.meta.inheritedFeatureFlag } : {}),
                project: projectCode,
                sha1: t.sha1 || t.meta.sha1,
                ...(t.isBlocked ? { isBlocked: true } : {}),
                ...(t.links && t.links.length > 0 ? { linkCount: t.links.length } : {}),
                ...(t.lease ? { leasedBy: t.lease.holder } : {}),
              };
            }
            return {
              id: t.meta.id,
              ticketKey,
              title: normalizeDashesAndMojibake(t.meta.title),
              type: t.meta.type || t.meta.category,
              category: t.meta.type || t.meta.category,
              status: t.meta.status,
              priority: t.meta.priority,
              complexity: normalizeDashesAndMojibake(t.meta.complexity),
              effort: normalizeDashesAndMojibake(t.meta.estimatedEffort),
              milestone: t.meta.milestone,
              ...(t.meta.release ? { release: t.meta.release } : {}),
              featureFlag: t.meta.featureFlag,
              inheritedFeatureFlag: t.meta.inheritedFeatureFlag,
              project: projectCode,
              sha1: t.sha1 || t.meta.sha1,
              isBlocked: t.isBlocked,
              links: t.links,
              lease: t.lease || null,
            };
          }), null, 2));
        } else {
          if (tickets.length === 0) {
            console.log(`${colors.dim}No tickets found matching criteria.${colors.reset}`);
            const projects = await storage.getProjects();
            if (discovered.config?.projectCode) {
              console.log(`${colors.dim}Tip: Create your first ticket with 'ese create --title "..." --type Feature'.${colors.reset}`);
            } else if (projects.length > 0) {
              const codes = projects.map((p) => p.code).join(', ');
              console.log(`${colors.dim}Tip: Create a ticket with 'ese create --title "..." --type Feature --project <${codes}>'.${colors.reset}`);
            } else {
              console.log(`${colors.dim}Tip: Run 'ese init' to initialize this repository.${colors.reset}`);
            }
          } else {
            console.log(formatTicketListTable(tickets));
            console.log(`\n${colors.dim}Total: ${tickets.length} tickets${colors.reset}`);
          }
        }
        return;
      }

      case 'get': {
        if (positionals.length === 0) {
          console.error(`${colors.red}Error: Ticket ID is required (e.g. ese get 1 or ese get Core-1)${colors.reset}`);
          process.exit(1);
        }
        const projectFlag = flags['project'] as string;
        const tickets = [];
        for (const idStr of positionals) {
          const lookupKey = projectFlag && /^\d+$/.test(idStr) ? `${projectFlag}-${idStr}` : idStr;
          const ticket = await storage.getTicket(lookupKey);
          if (!ticket) {
            console.error(`${colors.red}Error: Ticket #${lookupKey} not found.${colors.reset}`);
            process.exit(1);
          }
          tickets.push(ticket);
        }

        if (isJson) {
          console.log(JSON.stringify(tickets.length === 1 ? tickets[0] : tickets, null, 2));
        } else {
          console.log(
            tickets
              .map((t) => formatTicketDetail(t))
              .join(`\n${colors.dim}${'─'.repeat(60)}${colors.reset}\n\n`)
          );
        }
        return;
      }

      case 'plan': {
        const idStr = positionals[0];
        if (!idStr) {
          console.error(`${colors.red}Error: Ticket ID is required (e.g. ese plan 1 or ese plan Core-1)${colors.reset}`);
          process.exit(1);
        }
        const projectFlag = flags['project'] as string;
        const id = projectFlag && /^\d+$/.test(idStr) ? `${projectFlag}-${idStr}` : idStr;

        const setPlan = (flags['set'] ?? flags['content'] ?? flags['text'] ?? flags['plan']) as string | undefined;
        const filePath = flags['file'] as string;
        const isForce = Boolean(flags['force']);
        const lastHash = isForce ? undefined : (flags['last-hash'] as string);

        if (setPlan !== undefined || filePath) {
          let content = setPlan !== undefined ? normalizeCliMultiline(String(setPlan)) : '';
          if (filePath) {
            const resolvedPlanFile = resolveCliFilePath(filePath); if (!fs.existsSync(resolvedPlanFile)) {
              console.error(`${colors.red}Error: Plan file "${filePath}" not found.${colors.reset}`);
              process.exit(1);
            }
            content = normalizeDashesAndMojibake(fs.readFileSync(resolveCliFilePath(filePath), 'utf-8')).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
          }
          await storage.savePlan(id, content, lastHash);
          const updatedAfterPlan = await storage.getTicket(id);
          await refreshCliSnapshotAfterMutation(storage, discovered, [
            updatedAfterPlan?.projectDescriptor?.code || updatedAfterPlan?.meta?.project || projectFlag || discovered.config?.projectCode,
          ]);
          if (isJson) {
            const updated = await storage.getTicket(id);
            console.log(JSON.stringify({
              success: true,
              ticketId: id,
              project: updated?.projectDescriptor?.code || updated?.meta?.project || 'UNASSIGNED',
              planMarkdown: isClearSentinel(content) ? null : content,
              sha1: updated?.sha1 || updated?.meta?.sha1,
            }, null, 2));
          } else {
            console.log(`${colors.green}✔ Implementation plan saved for Ticket #${id}${colors.reset}`);
          }
          return;
        }

        const plan = await storage.getPlan(id);
        if (!plan) {
          if (isJson) {
            console.log(JSON.stringify({ ticketId: id, planMarkdown: null }, null, 2));
          } else {
            console.log(`${colors.dim}No implementation plan found for Ticket #${id}.${colors.reset}`);
          }
          return;
        }

        if (isJson) {
          console.log(JSON.stringify({ ticketId: id, planMarkdown: plan }, null, 2));
        } else {
          console.log(plan);
        }
        return;
      }

      case 'create': {
        const rawTitle = flags['title'] as string;
        if (!rawTitle || !String(rawTitle).trim()) {
          console.error(`${colors.red}Error: --title is required${colors.reset}`);
          process.exit(1);
        }
        const title = normalizeDashesAndMojibake(rawTitle);

        const type = validateTicketType((flags['type'] as string) || (flags['category'] as string) || 'Feature');
        const category = type;
        const rawStatusArg = flags['status'] as string | undefined;
        const status =
          rawStatusArg !== undefined && String(rawStatusArg).trim() !== ''
            ? validateTicketStatus(String(rawStatusArg))
            : undefined;
        const inDevelopment = flags['in-dev'] !== undefined ? Boolean(flags['in-dev']) : undefined;
        const rawCreateComment = flags['comment'] ?? flags['notes'] ?? flags['note'];
        const initialComment =
          typeof rawCreateComment === 'string' && rawCreateComment.trim()
            ? normalizeCliMultiline(rawCreateComment)
            : undefined;
        const rawPriority = flags['priority'] as string;
        let priority: TicketPriority | undefined;
        if (rawPriority) {
          const norm = normalizePriority(rawPriority);
          if (!norm) {
            console.error(`${colors.red}Error: Invalid priority '${rawPriority}'. Valid options: Critical, High, Medium, Low${colors.reset}`);
            process.exit(1);
          }
          priority = norm;
        }
        const projectCode = (flags['project'] as string) || discovered.config?.projectCode;
        if (!projectCode) {
          console.error(`${colors.red}Error: Project is required to create a ticket (--project <code> or configure projectCode in esedre.json).${colors.reset}`);
          console.error(`${colors.dim}Tip: Run 'ese init' to initialize this repository.${colors.reset}`);
          process.exit(1);
        }
        const complexity = normalizeDashesAndMojibake((flags['complexity'] as string) || 'Medium');
        const estimatedEffort = normalizeDashesAndMojibake((flags['effort'] as string) || '2.0 - 4.0 hours');
        const summary = flags['summary'] ? normalizeCliMultiline(flags['summary'] as string) : undefined;
        const submittedBy = (flags['author'] as string) || 'Developer';

        const val = validateProjectCode(projectCode);
        if (!val.valid) {
          console.error(`${colors.red}Error: ${val.error}${colors.reset}`);
          process.exit(1);
        }

        const detailArg = flags['detail'] as string;
        const fileArg = flags['file'] as string;
        const milestone = (flags['milestone'] as string) || (flags['m'] as string) || undefined;
        const release = typeof flags['release'] === 'string' ? flags['release'] : undefined;
        const featureFlag = ((flags['flag'] as string) || (flags['feature-flag'] as string)) || undefined;

        let detailMarkdown: string | undefined = detailArg ? normalizeCliMultiline(detailArg) : undefined;
        if (fileArg) {
          const filePath = resolveCliFilePath(fileArg);
          if (!fs.existsSync(filePath)) {
            if (isJson) {
              console.error(JSON.stringify({ error: `Detail file "${fileArg}" not found` }));
            } else {
              console.error(`${colors.red}Error: Detail file "${fileArg}" not found.${colors.reset}`);
            }
            process.exit(1);
          }
          detailMarkdown = normalizeDashesAndMojibake(fs.readFileSync(filePath, 'utf-8'));
        }

        const planArg = flags['plan'] as string;
        const planFileArg = (flags['plan-file'] || flags['planFile']) as string;
        let planMarkdown: string | undefined = planArg ? normalizeCliMultiline(planArg) : undefined;
        if (planFileArg) {
          const planFilePath = resolveCliFilePath(planFileArg);
          if (!fs.existsSync(planFilePath)) {
            if (isJson) {
              console.error(JSON.stringify({ error: `Plan file "${planFileArg}" not found` }));
            } else {
              console.error(`${colors.red}Error: Plan file "${planFileArg}" not found.${colors.reset}`);
            }
            process.exit(1);
          }
          planMarkdown = normalizeDashesAndMojibake(fs.readFileSync(planFilePath, 'utf-8'));
        }

        const created = await storage.createTicket({
          title,
          type,
          category,
          priority,
          projectCode,
          complexity,
          estimatedEffort,
          summary,
          submittedBy,
          detail: detailMarkdown,
          detailMarkdown,
          plan: planMarkdown,
          planMarkdown,
          milestone,
          ...(release !== undefined ? { release } : {}),
          featureFlag,
          ...(status !== undefined ? { status } : {}),
          ...(inDevelopment !== undefined ? { inDevelopment } : {}),
          ...(initialComment !== undefined ? { comment: initialComment } : {}),
          branch: typeof flags['branch'] === 'string' ? flags['branch'] : undefined,
          commits: collectCliRefValues(multiFlags, flags, ['commit', 'commits']),
          prs: collectCliRefValues(multiFlags, flags, ['pr', 'prs', 'pull-request', 'pullRequest']),
          links: parseCreateLinkSpecs(multiFlags, flags),
        });
        await refreshCliSnapshotAfterMutation(storage, discovered, [
          created.projectDescriptor?.code || created.meta.project || projectCode,
          ...(created.meta.links || []).map((l) => l.targetProject),
        ]);
        if (false) ({
        });

        if (isJson) {
          console.log(JSON.stringify(created, null, 2));
        } else {
          console.log(`${colors.green}✔ Created Ticket #${created.meta.id}: ${created.meta.title}${colors.reset} [${created.projectDescriptor?.code || created.meta.project || 'UNASSIGNED'}]${created.meta.priority ? ` [${created.meta.priority}]` : ''}${created.meta.status && created.meta.status !== 'Planned' ? ` [${created.meta.status}]` : ''} (SHA-1: ${created.sha1?.slice(0, 8)})`);
        }
        return;
      }

      case 'update': {
        if (positionals.length === 0) {
          console.error(`${colors.red}Error: Ticket ID is required (e.g. ese update 12 --status "Completed" or ese update Core-12 Core-13 --commit HEAD)${colors.reset}`);
          process.exit(1);
        }
        const projectFlag = flags['project'] as string;
        const lookupKeys: string[] = [];
        const seenLookupKeys = new Set<string>();
        for (const rawId of positionals) {
          const clean = rawId.trim().replace(/^#/, '');
          if (!clean) continue;
          const qualified = projectFlag && /^\d+$/.test(clean) ? `${projectFlag}-${clean}` : clean;
          const lower = qualified.toLowerCase();
          if (!seenLookupKeys.has(lower)) {
            seenLookupKeys.add(lower);
            lookupKeys.push(qualified);
          }
        }
        if (lookupKeys.length === 0) {
          console.error(`${colors.red}Error: Ticket ID is required (e.g. ese update 12 --status "Completed" or ese update Core-12)${colors.reset}`);
          process.exit(1);
        }
        const isBatchCliUpdate = lookupKeys.length > 1;
        const lookupKey = lookupKeys[0];

        const status = flags['status'] as TicketStatus;
        const title = flags['title'] !== undefined ? normalizeDashesAndMojibake(String(flags['title'])) : undefined;
        const complexity = flags['complexity'] ? normalizeDashesAndMojibake(flags['complexity'] as string) : undefined;
        const effort = flags['effort'] ? normalizeDashesAndMojibake(flags['effort'] as string) : undefined;
        const inDev = flags['in-dev'] !== undefined ? Boolean(flags['in-dev']) : undefined;
        const flag = (flags['flag'] !== undefined ? flags['flag'] : flags['feature-flag']) as string | undefined;
        const rawMilestone = flags['milestone'] !== undefined ? flags['milestone'] : flags['m'];
        const isForce = Boolean(flags['force']);
        const lastHash = isForce ? undefined : (flags['last-hash'] as string);

        if (isBatchCliUpdate) {
          if (lastHash !== undefined) {
            const msg = 'Error: --last-hash is only supported when updating a single ticket.';
            console.error(isJson ? JSON.stringify({ error: msg }) : `${colors.red}${msg}${colors.reset}`);
            process.exit(1);
          }
          const forbidden: string[] = [];
          if (title !== undefined) forbidden.push('--title');
          if (flags['summary'] !== undefined) forbidden.push('--summary');
          if (flags['detail'] !== undefined || flags['file'] !== undefined) forbidden.push('--detail/--file');
          if (flags['plan'] !== undefined || flags['plan-file'] !== undefined || flags['planFile'] !== undefined) {
            forbidden.push('--plan/--plan-file');
          }
          if (forbidden.length > 0) {
            const msg = `Error: Per-ticket content flags (${forbidden.join(', ')}) cannot be applied to multiple tickets at once.`;
            console.error(isJson ? JSON.stringify({ error: msg }) : `${colors.red}${msg}${colors.reset}`);
            process.exit(1);
          }
        }

        const updates: any = {};
        const type = ((flags['type'] as TicketType) || (flags['category'] as TicketType)) || undefined;
        if (type) { updates.type = type; updates.category = type; }
        if (status) updates.status = status;
        if (flags['priority'] !== undefined) {
          const raw = String(flags['priority']).trim();
          if (raw.toLowerCase() === 'none' || raw.toLowerCase() === 'clear' || raw.toLowerCase() === 'null') {
            updates.priority = 'none';
          } else {
            const norm = normalizePriority(raw);
            if (!norm) {
              console.error(`${colors.red}Error: Invalid priority '${raw}'. Valid options: Critical, High, Medium, Low, none${colors.reset}`);
              process.exit(1);
            }
            updates.priority = norm;
          }
        }
        if (title !== undefined) updates.title = title;
        if (complexity) updates.complexity = complexity;
        if (effort) updates.estimatedEffort = effort;
        if (inDev !== undefined) updates.isActivePlanning = inDev;
        if (flag !== undefined) updates.featureFlag = String(flag);
        if (rawMilestone !== undefined) updates.milestone = rawMilestone as string;
        if (flags['release'] !== undefined && typeof flags['release'] === 'string') {
          updates.release = flags['release'];
        }
        if (flags['summary'] !== undefined && typeof flags['summary'] === 'string') {
          updates.summary = normalizeCliMultiline(flags['summary']);
        }

        const detailArg = flags['detail'] as string;
        const fileArg = flags['file'] as string;
        let detailMarkdown: string | undefined = detailArg ? normalizeCliMultiline(detailArg) : undefined;
        if (fileArg) {
          const filePath = resolveCliFilePath(fileArg);
          if (!fs.existsSync(filePath)) {
            if (isJson) {
              console.error(JSON.stringify({ error: `Detail file "${fileArg}" not found` }));
            } else {
              console.error(`${colors.red}Error: Detail file "${fileArg}" not found.${colors.reset}`);
            }
            process.exit(1);
          }
          detailMarkdown = normalizeDashesAndMojibake(fs.readFileSync(filePath, 'utf-8'));
        }
        if (detailMarkdown !== undefined) updates.detailMarkdown = detailMarkdown;

        const planArg = flags['plan'] as string;
        const planFileArg = (flags['plan-file'] || flags['planFile']) as string;
        let planMarkdown: string | undefined = planArg ? normalizeCliMultiline(planArg) : undefined;
        if (planFileArg) {
          const planFilePath = resolveCliFilePath(planFileArg);
          if (!fs.existsSync(planFilePath)) {
            if (isJson) {
              console.error(JSON.stringify({ error: `Plan file "${planFileArg}" not found` }));
            } else {
              console.error(`${colors.red}Error: Plan file "${planFileArg}" not found.${colors.reset}`);
            }
            process.exit(1);
          }
          planMarkdown = normalizeDashesAndMojibake(fs.readFileSync(planFilePath, 'utf-8'));
        }
        if (planMarkdown !== undefined) {
          updates.planMarkdown = planMarkdown;
          updates.plan = planMarkdown;
        }

        if (typeof flags['branch'] === 'string') {
          updates.branch = flags['branch'];
        }
        const addCommits = collectCliRefValues(multiFlags, flags, ['commit', 'commits']);
        const removeCommits = collectCliRefValues(multiFlags, flags, [
          'unlink-commit',
          'unlinkCommit',
          'remove-commit',
          'removeCommit',
        ]);
        const addPrs = collectCliRefValues(multiFlags, flags, [
          'pr',
          'prs',
          'pull-request',
          'pullRequest',
        ]);
        const removePrs = collectCliRefValues(multiFlags, flags, [
          'unlink-pr',
          'unlinkPr',
          'remove-pr',
          'removePr',
        ]);
        if (addCommits) updates.commits = addCommits;
        if (removeCommits) updates.removeCommits = removeCommits;
        if (addPrs) updates.prs = addPrs;
        if (removePrs) updates.removePrs = removePrs;
        const explicitAuthor =
          (flags['author'] as string) ||
          (flags['by'] as string) ||
          discovered.config?.defaultAuthor ||
          undefined;
        if (explicitAuthor && (addCommits || addPrs)) {
          updates.author = explicitAuthor;
        }

        const inlineCommentArg = (flags['comment'] ?? flags['notes'] ?? flags['note']) as
          | string
          | undefined;
        const updateLinkSpecs = parseCreateLinkSpecs(multiFlags, flags);

        if (Object.keys(updates).length === 0 && !inlineCommentArg && !updateLinkSpecs) {
          console.error(`${colors.red}Error: No update fields specified for Ticket #${lookupKey}${colors.reset}`);
          process.exit(1);
        }

        if (isBatchCliUpdate) {
          let updatedList: any[];
          if (Object.keys(updates).length > 0) {
            if (storage.updateTickets) {
              updatedList = await storage.updateTickets(lookupKeys, updates);
            } else {
              updatedList = [];
              for (const k of lookupKeys) {
                updatedList.push(await storage.updateTicket(k, updates));
              }
            }
          } else {
            updatedList = [];
            for (const k of lookupKeys) {
              const t = await storage.getTicket(k);
              if (!t) {
                console.error(`${colors.red}Error: Ticket #${k} not found.${colors.reset}`);
                process.exit(1);
              }
              updatedList.push(t);
            }
          }

          const affectedProjects = new Set<string>();
          const canonicalKeys: string[] = [];
          for (const item of updatedList) {
            const pCode =
              item.projectDescriptor?.code ||
              item.meta.project ||
              projectFlag ||
              discovered.config?.projectCode;
            if (pCode) affectedProjects.add(pCode);
            canonicalKeys.push(pCode ? `${pCode}-${item.meta.id}` : String(item.meta.id));
            if (status) {
              for (const lnk of item.meta.links || []) {
                if (lnk.targetProject) affectedProjects.add(lnk.targetProject);
              }
            }
          }

          if (inlineCommentArg && String(inlineCommentArg).trim()) {
            const author =
              (flags['author'] as string) ||
              (flags['by'] as string) ||
              discovered.config?.defaultAuthor ||
              'User';
            for (const key of canonicalKeys) {
              await storage.addComment(key, {
                author,
                text: normalizeCliMultiline(String(inlineCommentArg)),
              });
            }
          }

          if (updateLinkSpecs && updateLinkSpecs.length > 0) {
            const author =
              (flags['author'] as string) ||
              (flags['by'] as string) ||
              discovered.config?.defaultAuthor ||
              'User';
            const byRelation = new Map<TicketLinkRelation, string[]>();
            for (const spec of updateLinkSpecs) {
              if (!byRelation.has(spec.relation)) byRelation.set(spec.relation, []);
              byRelation.get(spec.relation)!.push(spec.targetTicketId);
            }
            for (let i = 0; i < canonicalKeys.length; i++) {
              const key = canonicalKeys[i];
              const pCode =
                updatedList[i].projectDescriptor?.code ||
                updatedList[i].meta.project ||
                projectFlag ||
                discovered.config?.projectCode;
              for (const [rel, tIds] of byRelation.entries()) {
                const linkRes = storage.addTicketLinks
                  ? await storage.addTicketLinks(key, rel, tIds, { author, project: pCode })
                  : await (async () => {
                      const targets = [];
                      let lastSrc!: any;
                      for (const tid of tIds) {
                        const r = await storage.addTicketLink(key, rel, tid, { author, project: pCode });
                        lastSrc = r.source;
                        if (r.target) targets.push(r.target);
                      }
                      return { source: lastSrc, targets };
                    })();
                for (const t of linkRes.targets) {
                  const tProj = t?.projectDescriptor?.code || t?.meta?.project;
                  if (tProj) affectedProjects.add(tProj);
                }
              }
            }
          }

          if (inlineCommentArg || (updateLinkSpecs && updateLinkSpecs.length > 0)) {
            updatedList = await Promise.all(
              canonicalKeys.map(async (key, idx) => (await storage.getTicket(key)) || updatedList[idx])
            );
          }

          await refreshCliSnapshotAfterMutation(storage, discovered, Array.from(affectedProjects));

          const includePlan = Boolean(
            flags['include-plan'] || flags['includePlan'] || flags['include-plans'] || flags['includePlans']
          );
          const includeDetails = Boolean(flags['include-details'] || flags['includeDetails']);
          const includeContent = Boolean(flags['include-content'] || flags['includeContent'] || flags['full']);
          const includeRaw = Boolean(flags['include-raw'] || flags['includeRaw'] || flags['raw']);
          const expandItems = includePlan || includeDetails || includeContent || includeRaw;

          if (isJson) {
            console.log(
              JSON.stringify(
                {
                  count: updatedList.length,
                  updated: updatedList.map((item) => {
                    if (expandItems) {
                      return formatCompactCliMutationTicket(item, {
                        includePlan,
                        includeDetails,
                        includeContent,
                        includeRaw,
                      });
                    }
                    const pCode = item.projectDescriptor?.code || item.meta.project || 'UNASSIGNED';
                    return {
                      ticketKey: `${pCode}-${item.meta.id}`,
                      id: item.meta.id,
                      project: pCode,
                      title: item.meta.title,
                      status: item.meta.status,
                      revision: item.meta.revision,
                      sha1: item.sha1 || item.meta.sha1,
                      ...(flags['priority'] !== undefined ? { priority: item.meta.priority ?? null } : {}),
                      ...(rawMilestone !== undefined ? { milestone: item.meta.milestone ?? null } : {}),
                      ...(flag !== undefined ? { featureFlag: item.meta.featureFlag ?? null } : {}),
                      ...(typeof flags['branch'] === 'string' ? { branch: item.meta.branch ?? null } : {}),
                      ...(addCommits || removeCommits
                        ? { commitsCount: Array.isArray(item.meta.commits) ? item.meta.commits.length : 0 }
                        : {}),
                      ...(addPrs || removePrs
                        ? { prsCount: Array.isArray(item.meta.prs) ? item.meta.prs.length : 0 }
                        : {}),
                      ...(inlineCommentArg
                        ? { commentsCount: Array.isArray(item.comments) ? item.comments.length : 0 }
                        : {}),
                      ...(updateLinkSpecs && updateLinkSpecs.length > 0
                        ? { linksCount: Array.isArray(item.links) ? item.links.length : 0 }
                        : {}),
                    };
                  }),
                  affectedProjects: Array.from(affectedProjects),
                },
                null,
                2
              )
            );
          } else {
            const summaryList = updatedList
              .map((item) => {
                const pCode = item.projectDescriptor?.code || item.meta.project || 'Ticket';
                return `${pCode}-${item.meta.id} (${item.sha1?.slice(0, 8)})`;
              })
              .join(', ');
            console.log(`${colors.green}✔ Updated ${updatedList.length} tickets: ${summaryList}${colors.reset}`);
          }
          return;
        }

        let updated =
          Object.keys(updates).length > 0
            ? await storage.updateTicket(lookupKey, updates, lastHash)
            : await storage.getTicket(lookupKey);
        if (!updated) {
          console.error(`${colors.red}Error: Ticket #${lookupKey} not found.${colors.reset}`);
          process.exit(1);
        }

        const affectedProjects = new Set<string>();
        const primaryProj =
          updated.projectDescriptor?.code ||
          updated.meta.project ||
          projectFlag ||
          discovered.config?.projectCode;
        if (primaryProj) affectedProjects.add(primaryProj);

        if (inlineCommentArg && String(inlineCommentArg).trim()) {
          const author =
            (flags['author'] as string) ||
            (flags['by'] as string) ||
            discovered.config?.defaultAuthor ||
            'User';
          await storage.addComment(lookupKey, {
            author,
            text: normalizeCliMultiline(String(inlineCommentArg)),
          });
        }

        if (updateLinkSpecs && updateLinkSpecs.length > 0) {
          const author =
            (flags['author'] as string) ||
            (flags['by'] as string) ||
            discovered.config?.defaultAuthor ||
            'User';
          const byRelation = new Map<TicketLinkRelation, string[]>();
          for (const spec of updateLinkSpecs) {
            if (!byRelation.has(spec.relation)) byRelation.set(spec.relation, []);
            byRelation.get(spec.relation)!.push(spec.targetTicketId);
          }
          for (const [rel, tIds] of byRelation.entries()) {
            const linkRes = storage.addTicketLinks
              ? await storage.addTicketLinks(lookupKey, rel, tIds, { author, project: primaryProj })
              : await (async () => {
                  const targets = [];
                  let lastSrc!: any;
                  for (const tid of tIds) {
                    const r = await storage.addTicketLink(lookupKey, rel, tid, {
                      author,
                      project: primaryProj,
                    });
                    lastSrc = r.source;
                    if (r.target) targets.push(r.target);
                  }
                  return { source: lastSrc, targets };
                })();
            for (const t of linkRes.targets) {
              const tProj = t?.projectDescriptor?.code || t?.meta?.project;
              if (tProj) affectedProjects.add(tProj);
            }
          }
        }

        if (inlineCommentArg || (updateLinkSpecs && updateLinkSpecs.length > 0)) {
          updated = (await storage.getTicket(lookupKey)) || updated;
        }

        await refreshCliSnapshotAfterMutation(storage, discovered, Array.from(affectedProjects));

        const detailModified =
          flags['summary'] !== undefined ||
          detailMarkdown !== undefined;
        const includePlan = Boolean(
          flags['include-plan'] || flags['includePlan'] || flags['include-plans'] || flags['includePlans']
        );
        const includeDetails = Boolean(
          detailModified ||
            inlineCommentArg !== undefined ||
            flags['include-details'] ||
            flags['includeDetails']
        );
        const includeContent = Boolean(
          flags['include-content'] || flags['includeContent'] || flags['full']
        );
        const includeRaw = Boolean(flags['include-raw'] || flags['includeRaw'] || flags['raw']);

        if (isJson) {
          console.log(
            JSON.stringify(
              formatCompactCliMutationTicket(updated, {
                includePlan,
                includeDetails,
                includeContent,
                includeRaw,
              }),
              null,
              2
            )
          );
        } else {
          console.log(`${colors.green}✔ Updated Ticket #${lookupKey}: ${updated.meta.title} (Status: ${updated.meta.status}${updated.meta.priority ? `, Priority: ${updated.meta.priority}` : ''}${updated.meta.milestone ? `, Milestone: ${updated.meta.milestone}` : ''}, SHA-1: ${updated.sha1?.slice(0, 8)})${colors.reset}`);
        }
        return;
      }

      case 'milestone':
      case 'milestones': {
        const subAction = positionals[0] || 'list';
        const project = (flags['project'] as string) || (flags['p'] as string) || discovered.config?.projectCode;

        if (subAction === 'list') {
          const milestones = await storage.listMilestones(project);
          const allTickets = milestones.length > 0 ? await storage.listTickets({ project: 'all' }) : [];
          if (isJson) {
            console.log(JSON.stringify(attachMilestoneProgress(milestones, allTickets), null, 2));
          } else {
            console.log(formatMilestoneListTable(milestones, allTickets));
            if (milestones.length > 0) {
              console.log(`\n${colors.dim}Total: ${milestones.length} milestones${colors.reset}`);
            }
          }
          return;
        }

        if (subAction === 'get') {
          const idStr = positionals[1];
          if (!idStr) {
            console.error(`${colors.red}Error: Milestone ID or title is required (e.g. ese milestone get 1 or ese milestone get "v0.2.0")${colors.reset}`);
            process.exit(1);
          }
          const milestone = await storage.getMilestone(idStr, project);
          if (!milestone) {
            console.error(`${colors.red}Error: Milestone "${idStr}" not found.${colors.reset}`);
            process.exit(1);
          }
          const tickets = await storage.listTickets({
            project: 'all',
            milestone: `${milestone.project}:${milestone.id}`,
          });
          if (discovered.config?.projectCode && !fs.existsSync(path.join(discovered.workspaceRoot, '.esedre', 'snapshot.json'))) {
            await refreshCliSnapshotAfterMutation(storage, discovered, [discovered.config.projectCode, milestone.project]);
          }
          if (isJson) {
            const isCompact = Boolean(flags['compact']);
            const includeDetails = Boolean(flags['include-details'] || flags['includeDetails']);
            const includeComments = Boolean(flags['include-comments'] || flags['includeComments']);
            const includePlan = Boolean(flags['include-plan'] || flags['includePlan']);
            const includeRaw = Boolean(flags['include-raw'] || flags['includeRaw']);
            const completedTickets = tickets.filter((t) => t.meta.status === 'Completed').length;
            const totalTickets = tickets.length;
            const progressPercent = totalTickets > 0 ? Math.round((completedTickets / totalTickets) * 100) : 0;
            const compactTickets = tickets.map((t) => {
              const hasPlan = Boolean(t.planMarkdown && t.planMarkdown.trim().length > 0);
              const projectCode = t.projectDescriptor?.code || t.meta.project || milestone.project;
              const ticketKey = `${projectCode}-${t.meta.id}`;
              const ticketType = t.meta.type || t.meta.category;
              const commentsCount = Array.isArray(t.comments) ? t.comments.length : 0;
              let detailField: any = undefined;
              if (includeDetails && t.detail) {
                const {
                  summary: _summary,
                  title: _title,
                  type: _type,
                  category: _category,
                  priority: _priority,
                  complexity: _complexity,
                  estimatedEffort: _estimatedEffort,
                  raw: rawMarkdown,
                  ...specDetail
                } = t.detail;
                detailField = includeRaw
                  ? { ...specDetail, ...(rawMarkdown !== undefined ? { raw: rawMarkdown } : {}) }
                  : specDetail;
              } else if (includeRaw && t.detail?.raw !== undefined) {
                detailField = { raw: t.detail.raw };
              }
              if (isCompact && !includeDetails) {
                return {
                  id: t.meta.id,
                  ticketKey,
                  title: t.meta.title,
                  type: ticketType,
                  category: ticketType,
                  status: t.meta.status,
                  ...(t.meta.priority ? { priority: t.meta.priority } : {}),
                  ...(t.meta.complexity ? { complexity: t.meta.complexity } : {}),
                  ...(t.meta.estimatedEffort ? { effort: t.meta.estimatedEffort } : {}),
                  ...(t.meta.milestone ? { milestone: t.meta.milestone } : {}),
                  ...(t.meta.featureFlag ? { featureFlag: t.meta.featureFlag } : {}),
                  ...(t.meta.inheritedFeatureFlag ? { inheritedFeatureFlag: t.meta.inheritedFeatureFlag } : {}),
                  ...(t.meta.branch ? { branch: t.meta.branch } : {}),
                  ...(Array.isArray(t.meta.commits) && t.meta.commits.length > 0 ? { commits: t.meta.commits } : {}),
                  ...(Array.isArray(t.meta.prs) && t.meta.prs.length > 0 ? { prs: t.meta.prs } : {}),
                  project: projectCode,
                  ...(t.meta.revision !== undefined ? { revision: t.meta.revision } : {}),
                  hasPlan,
                  ...(includePlan ? { planMarkdown: t.planMarkdown || null } : {}),
                  ...(detailField ? { detail: detailField } : {}),
                  ...(includeComments
                    ? { comments: t.comments || [] }
                    : commentsCount > 0
                      ? { commentsCount }
                      : {}),
                  ...(t.meta.completedAt ? { completedAt: t.meta.completedAt } : {}),
                  ...(t.isBlocked ? { isBlocked: true } : {}),
                  ...(t.links && t.links.length > 0 ? { linkCount: t.links.length } : {}),
                  ...(t.lease ? { leasedBy: t.lease.holder } : {}),
                  sha1: t.sha1 || t.meta.sha1,
                };
              }
              return {
                id: t.meta.id,
                ticketKey,
                title: t.meta.title,
                type: ticketType,
                category: ticketType,
                status: t.meta.status,
                ...(t.meta.priority ? { priority: t.meta.priority } : {}),
                ...(t.meta.complexity ? { complexity: t.meta.complexity } : {}),
                ...(t.meta.estimatedEffort ? { effort: t.meta.estimatedEffort } : {}),
                ...(t.meta.milestone ? { milestone: t.meta.milestone } : {}),
                ...(t.meta.release ? { release: t.meta.release } : {}),
                ...(t.meta.featureFlag ? { featureFlag: t.meta.featureFlag } : {}),
                ...(t.meta.inheritedFeatureFlag ? { inheritedFeatureFlag: t.meta.inheritedFeatureFlag } : {}),
                ...(t.meta.branch ? { branch: t.meta.branch } : {}),
                ...(Array.isArray(t.meta.commits) && t.meta.commits.length > 0 ? { commits: t.meta.commits } : {}),
                ...(Array.isArray(t.meta.prs) && t.meta.prs.length > 0 ? { prs: t.meta.prs } : {}),
                project: projectCode,
                ...(t.meta.revision !== undefined ? { revision: t.meta.revision } : {}),
                ...(t.detail?.summary ? { summary: t.detail.summary } : {}),
                hasPlan,
                ...(includePlan ? { planMarkdown: t.planMarkdown || null } : {}),
                ...(detailField ? { detail: detailField } : {}),
                ...(includeComments
                  ? { comments: t.comments || [] }
                  : commentsCount > 0
                    ? { commentsCount }
                    : {}),
                ...(t.meta.completedAt ? { completedAt: t.meta.completedAt } : {}),
                ...(t.lease ? { lease: t.lease } : {}),
                sha1: t.sha1 || t.meta.sha1,
                isBlocked: Boolean(t.isBlocked),
                ...(t.links && t.links.length > 0 ? { links: t.links } : {}),
              };
            });
            console.log(
              JSON.stringify(
                {
                  ...milestone,
                  totalTickets,
                  completedTickets,
                  progressPercent,
                  tickets: compactTickets,
                },
                null,
                2
              )
            );
          } else {
            console.log(`${colors.bold}${colors.cyan}Milestone #${milestone.id}: ${milestone.title}${colors.reset}`);
            console.log(`${colors.dim}${'='.repeat(60)}${colors.reset}`);
            console.log(`${colors.bold}Project:${colors.reset}       ${milestone.project}`);
            console.log(`${colors.bold}Status:${colors.reset}        ${milestone.status}`);
            if (milestone.featureFlag) {
              console.log(`${colors.bold}Umbrella Flag:${colors.reset} ${colors.yellow}${milestone.featureFlag}${colors.reset} ${colors.dim}(inherited by all tickets in milestone)${colors.reset}`);
            }
            if (milestone.targetDate) {
              console.log(`${colors.bold}Target Date:${colors.reset}   ${milestone.targetDate}`);
            }
            if (milestone.description) {
              console.log(`\n${colors.bold}Description:${colors.reset}\n${milestone.description}`);
            }
            const completedCount = tickets.filter((t) => t.meta.status === 'Completed').length;
            const progress = tickets.length > 0 ? Math.round((completedCount / tickets.length) * 100) : 0;
            console.log(`\n${colors.bold}Progress:${colors.reset}      ${completedCount} / ${tickets.length} completed (${progress}%)`);
            if (tickets.length > 0) {
              console.log(`\n${colors.bold}Tickets:${colors.reset}`);
              for (const t of tickets) {
                console.log(`  • #${t.meta.id} [${t.meta.status}] [${t.meta.type}]: ${t.meta.title}${t.meta.priority ? ` (${t.meta.priority})` : ''}`);
              }
            }
          }
          return;
        }

        if (subAction === 'create') {
          const rawTitle = (flags['title'] as string) || positionals.slice(1).join(' ').trim();
          if (!rawTitle || !String(rawTitle).trim()) {
            console.error(`${colors.red}Error: --title is required to create a milestone (e.g. ese milestone create --title "v0.2.0")${colors.reset}`);
            process.exit(1);
          }
          const title = normalizeDashesAndMojibake(rawTitle);
          const projectCode = project;
          if (!projectCode) {
            console.error(`${colors.red}Error: Project is required to create a milestone (--project <code> or configure projectCode in esedre.json).${colors.reset}`);
            process.exit(1);
          }
          const description = (flags['desc'] as string) || (flags['description'] as string);
          const featureFlag = (flags['flag'] as string) || (flags['feature-flag'] as string);
          const targetDate = (flags['target-date'] as string) || (flags['date'] as string);
          const status = (flags['status'] as any) || 'Planned';

          const created = await storage.createMilestone({
            projectCode,
            title,
            description,
            featureFlag,
            targetDate,
            status,
          });
          await refreshCliSnapshotAfterMutation(storage, discovered, [created.project || projectCode]);

          if (isJson) {
            console.log(JSON.stringify(created, null, 2));
          } else {
            console.log(`${colors.green}✔ Created Milestone #${created.id}: ${created.title} [${created.project}]${created.featureFlag ? ` (Umbrella Flag: ${created.featureFlag})` : ''}${colors.reset}`);
          }
          return;
        }

        if (subAction === 'update') {
          const idStr = positionals[1];
          if (!idStr) {
            console.error(`${colors.red}Error: Milestone ID is required (e.g. ese milestone update 1 --status Active)${colors.reset}`);
            process.exit(1);
          }
          const updates: any = {};
          if (flags['title'] !== undefined) updates.title = String(flags['title']);
          if (flags['desc'] !== undefined || flags['description'] !== undefined) updates.description = String(flags['desc'] !== undefined ? flags['desc'] : flags['description']);
          if (flags['status']) updates.status = flags['status'];
          if (flags['flag'] !== undefined || flags['feature-flag'] !== undefined) {
            updates.featureFlag = flags['flag'] !== undefined ? flags['flag'] : flags['feature-flag'];
          }
          if (flags['target-date'] !== undefined || flags['date'] !== undefined) {
            updates.targetDate = flags['target-date'] !== undefined ? flags['target-date'] : flags['date'];
          }

          const updated = await storage.updateMilestone(idStr, updates, project);
          await refreshCliSnapshotAfterMutation(storage, discovered, [updated.project || project]);
          if (isJson) {
            console.log(JSON.stringify(updated, null, 2));
          } else {
            console.log(`${colors.green}✔ Updated Milestone #${updated.id}: ${updated.title} (Status: ${updated.status}${updated.featureFlag ? `, Flag: ${updated.featureFlag}` : ''})${colors.reset}`);
          }
          return;
        }

        if (subAction === 'delete') {
          const idStr = positionals[1];
          if (!idStr) {
            console.error(`${colors.red}Error: Milestone ID is required (e.g. ese milestone delete 1)${colors.reset}`);
            process.exit(1);
          }
          const success = await storage.deleteMilestone(idStr, project);
          if (success) {
            const targetMsProject = idStr.includes(':') ? idStr.split(':')[0] : project;
            await refreshCliSnapshotAfterMutation(storage, discovered, [targetMsProject]);
          }
          if (isJson) {
            console.log(JSON.stringify({ success, id: idStr }, null, 2));
          } else {
            if (success) {
              console.log(`${colors.green}✔ Deleted Milestone #${idStr}${colors.reset}`);
            } else {
              console.error(`${colors.red}Error: Milestone "${idStr}" not found.${colors.reset}`);
              process.exit(1);
            }
          }
          return;
        }

        console.error(`${colors.red}Error: Unknown milestone action "${subAction}". Valid actions: list, get, create, update, delete${colors.reset}`);
        process.exit(1);
      }

      case 'comment': {
        const firstPosLower = (positionals[0] || '').toLowerCase();
        const projectFlag = flags['project'] as string;

        if (firstPosLower === 'delete' || firstPosLower === 'rm' || firstPosLower === 'remove') {
          const rawTicket = positionals[1];
          const commentId = ((flags['comment-id'] ?? flags['commentId']) as string) || positionals[2];
          if (!rawTicket || !commentId) {
            console.error(
              `${colors.red}Error: Ticket ID and commentId are required (e.g. ese comment delete Core-12 <commentId>)${colors.reset}`
            );
            process.exit(1);
          }
          const lookupKey =
            projectFlag && /^\d+$/.test(rawTicket) ? `${projectFlag}-${rawTicket}` : rawTicket;
          const deletedRes = await storage.deleteComment(lookupKey, String(commentId));
          const afterTicket = await storage.getTicket(lookupKey);
          await refreshCliSnapshotAfterMutation(storage, discovered, [
            afterTicket?.projectDescriptor?.code ||
              afterTicket?.meta?.project ||
              projectFlag ||
              discovered.config?.projectCode,
          ]);
          if (isJson) {
            console.log(
              JSON.stringify(
                {
                  success: true,
                  ticketId: lookupKey,
                  ...deletedRes,
                  sha1: afterTicket?.sha1 || afterTicket?.meta?.sha1,
                },
                null,
                2
              )
            );
          } else {
            console.log(
              `${colors.green}✔ Deleted comment ${deletedRes.commentId} on Ticket #${lookupKey}${colors.reset}`
            );
          }
          return;
        }

        if (firstPosLower === 'edit' || firstPosLower === 'update') {
          const rawTicket = positionals[1];
          const explicitCommentId = (flags['comment-id'] ?? flags['commentId']) as string | undefined;
          const commentId = explicitCommentId || positionals[2];
          if (!rawTicket || !commentId) {
            console.error(
              `${colors.red}Error: Ticket ID and commentId are required (e.g. ese comment edit Core-12 <commentId> "Updated note")${colors.reset}`
            );
            process.exit(1);
          }
          const lookupKey =
            projectFlag && /^\d+$/.test(rawTicket) ? `${projectFlag}-${rawTicket}` : rawTicket;

          let editText: string | undefined;
          const filePath = flags['file'] as string | undefined;
          if (filePath) {
            const resolvedPath = resolveCliFilePath(filePath);
            if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
              console.error(`${colors.red}Error: File not found: ${filePath}${colors.reset}`);
              process.exit(1);
            }
            editText = fs.readFileSync(resolvedPath, 'utf-8');
          } else {
            const textStartIdx = explicitCommentId ? 2 : 3;
            const positionalText = positionals.slice(textStartIdx).join(' ').trim();
            const rawText =
              ((flags['text'] ?? flags['content'] ?? flags['comment'] ?? flags['message']) as string) ||
              (positionalText || undefined);
            editText = rawText ? normalizeCliMultiline(rawText) : undefined;
          }

          if (!editText || !editText.trim()) {
            console.error(
              `${colors.red}Error: Updated comment text or --file is required (e.g. ese comment edit Core-12 <commentId> "Updated note")${colors.reset}`
            );
            process.exit(1);
          }

          const authorFlag = flags['author'] as string | undefined;
          const updatedComment = await storage.updateComment(
            lookupKey,
            String(commentId),
            editText,
            authorFlag ? { author: authorFlag } : undefined
          );
          const afterTicket = await storage.getTicket(lookupKey);
          await refreshCliSnapshotAfterMutation(storage, discovered, [
            afterTicket?.projectDescriptor?.code ||
              afterTicket?.meta?.project ||
              projectFlag ||
              discovered.config?.projectCode,
          ]);
          if (isJson) {
            console.log(
              JSON.stringify(
                {
                  ...updatedComment,
                  sha1: afterTicket?.sha1 || afterTicket?.meta?.sha1,
                },
                null,
                2
              )
            );
          } else {
            console.log(
              `${colors.green}✔ Updated comment ${updatedComment.id} on Ticket #${lookupKey}${colors.reset}`
            );
          }
          return;
        }

        const idStr = positionals[0];
        if (!idStr) {
          console.error(`${colors.red}Error: Ticket ID is required (e.g. ese comment 12 --text "..." or ese comment Core-12)${colors.reset}`);
          process.exit(1);
        }
        const lookupKey = projectFlag && /^\d+$/.test(idStr) ? `${projectFlag}-${idStr}` : idStr;

        let text: string | undefined;
        const filePath = flags['file'] as string | undefined;
        if (filePath) {
          const resolvedPath = resolveCliFilePath(filePath);
          if (!fs.existsSync(resolvedPath)) {
            console.error(`${colors.red}Error: File not found: ${filePath}${colors.reset}`);
            process.exit(1);
          }
          if (!fs.statSync(resolvedPath).isFile()) {
            console.error(`${colors.red}Error: Path is not a file: ${filePath}${colors.reset}`);
            process.exit(1);
          }
          const fileContent = fs.readFileSync(resolvedPath, 'utf-8');
          if (!fileContent.trim()) {
            console.error(`${colors.red}Error: Comment file is empty: ${filePath}${colors.reset}`);
            process.exit(1);
          }
          text = fileContent;
        } else {
          const positionalText = positionals.slice(1).join(' ').trim();
          const rawText =
            ((flags['text'] ?? flags['content'] ?? flags['comment'] ?? flags['message']) as string) ||
            (positionalText || undefined);
          text = rawText ? normalizeCliMultiline(rawText) : undefined;
        }

        if (!text) {
          console.error(`${colors.red}Error: Comment text or --file is required (e.g. ese comment 96 --file note.md or ese comment 96 "Verified tests")${colors.reset}`);
          process.exit(1);
        }
        const author = (flags['author'] as string) || 'User';

          const comment = await storage.addComment(lookupKey, { author, text });
          const commentedTicket = await storage.getTicket(lookupKey);
          await refreshCliSnapshotAfterMutation(storage, discovered, [
            commentedTicket?.projectDescriptor?.code || commentedTicket?.meta?.project || projectFlag || discovered.config?.projectCode,
          ]);
        if (isJson) {
          console.log(JSON.stringify(comment, null, 2));
        } else {
          console.log(`${colors.green}✔ Added comment to Ticket #${lookupKey} by ${comment.author}${colors.reset}`);
        }
        return;
      }

      case 'move':
      case 'mv': {
        const rawTargetFlag = (flags['to'] ?? flags['target-project'] ?? flags['targetProject']) as
          | string
          | undefined;
        let targetProject = rawTargetFlag ? String(rawTargetFlag).trim() : '';
        let rawTicketArgs = [...positionals];

        if (!targetProject && rawTicketArgs.length >= 2) {
          const lastPos = rawTicketArgs[rawTicketArgs.length - 1].trim();
          const looksLikeTicketId =
            /^#?\d+$/.test(lastPos) || /^#?[a-zA-Z0-9]{1,8}[-_:]\d+$/.test(lastPos);
          if (!looksLikeTicketId && /^[a-zA-Z][a-zA-Z0-9]{0,7}$/.test(lastPos)) {
            targetProject = lastPos;
            rawTicketArgs = rawTicketArgs.slice(0, -1);
          }
        }

        if (rawTicketArgs.length === 0 || !targetProject) {
          console.error(
            `${colors.red}Error: Source ticket ID(s) and target project are required.${colors.reset}`
          );
          console.error(
            `${colors.dim}Usage: ese move <id...> --to <project> [--link | --no-link] [--milestone-mode <clone|select|keep|clear>]${colors.reset}`
          );
          console.error(
            `${colors.dim}   or: ese move <id...> <targetProject>${colors.reset}`
          );
          process.exit(1);
        }

        const sourceProject =
          ((flags['source-project'] ?? flags['sourceProject'] ?? flags['project']) as string | undefined) ||
          discovered.config?.projectCode;

        let linkOriginal = true;
        if (flags['no-link'] === true) {
          linkOriginal = false;
        } else if (typeof flags['linkOriginal'] === 'boolean') {
          linkOriginal = flags['linkOriginal'];
        } else if (typeof flags['link'] === 'boolean') {
          linkOriginal = flags['link'];
        }

        const rawMilestoneFlag = flags['milestone'] as string | undefined;
        let milestoneMode = (flags['milestone-mode'] ?? flags['milestoneMode']) as
          | MoveMilestoneMode
          | undefined;
        if (!milestoneMode && flags['clone-milestone']) {
          milestoneMode = 'clone';
        }
        if (milestoneMode) {
          milestoneMode = String(milestoneMode).trim().toLowerCase() as MoveMilestoneMode;
        }

        // Interactive milestone warning prompt when TTY and milestone handling was not specified
        if (
          !isJson &&
          !flags['yes'] &&
          process.stdin.isTTY &&
          process.stdout.isTTY &&
          rawMilestoneFlag === undefined &&
          !milestoneMode
        ) {
          const milestonesFound: string[] = [];
          for (const rawId of rawTicketArgs) {
            const lookup =
              sourceProject && /^\d+$/.test(rawId.replace(/^#/, ''))
                ? `${sourceProject}-${rawId.replace(/^#/, '')}`
                : rawId;
            try {
              const t = await storage.getTicket(lookup);
              if (t?.meta?.milestone) {
                milestonesFound.push(`${t.meta.project || sourceProject || 'Ticket'}-${t.meta.id} ("${t.meta.milestone}")`);
              }
            } catch {}
          }

          if (milestonesFound.length > 0) {
            console.error(
              `${colors.yellow}Warning: ${milestonesFound.join(', ')} is assigned to a milestone. Originals are unlinked from their source milestone when marked Rejected.${colors.reset}`
            );
            const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
            try {
              const answer = (
                await rl.question(
                  `Milestone handling in ${targetProject} ([1] Clone milestone into ${targetProject} [default], [2] Clear milestone, [3] Keep cross-project): `
                )
              )
                .trim()
                .toLowerCase();
              if (answer === '2' || answer === 'clear' || answer === 'none') {
                milestoneMode = 'clear';
              } else if (answer === '3' || answer === 'keep') {
                milestoneMode = 'keep';
              } else {
                milestoneMode = 'clone';
              }
            } finally {
              rl.close();
            }
          }
        }

        const holder =
          ((flags['holder'] ?? flags['worker-id'] ?? flags['workerId'] ?? flags['by']) as
            | string
            | undefined) || undefined;
        const author =
          ((flags['author'] ?? holder) as string | undefined) ||
          discovered.config?.defaultAuthor ||
          'Developer';
        const isForce = Boolean(flags['force']);
        const lastHash = isForce
          ? undefined
          : ((flags['last-hash'] ?? flags['hash']) as string | undefined);

        const moveRes = await storage.moveTickets({
          ticketIds: rawTicketArgs,
          targetProject,
          sourceProject,
          linkOriginal,
          milestoneMode,
          milestone: rawMilestoneFlag,
          keepRelease: Boolean(flags['keep-release'] || flags['keepRelease']),
          author,
          holder,
          force: isForce,
          lastHash,
        });

        await refreshCliSnapshotAfterMutation(storage, discovered, moveRes.affectedProjects);

        if (isJson) {
          console.log(
            JSON.stringify(
              {
                success: true,
                targetProject: moveRes.targetProject,
                moved: moveRes.moved.map((m) => ({
                  fromKey: m.fromKey,
                  fromProject: m.fromProject,
                  fromId: m.fromId,
                  toKey: m.toKey,
                  toProject: m.toProject,
                  toId: m.toId,
                  title: m.title,
                  linkedOriginal: m.linkedOriginal,
                  milestone: m.milestone ?? null,
                  clonedMilestone: m.clonedMilestone ?? null,
                  migratedLinksCount: m.migratedLinksCount,
                  sourceSha1: m.sourceTicket.sha1,
                  targetSha1: m.targetTicket.sha1,
                  targetRevision: m.targetTicket.meta.revision,
                })),
                clonedMilestones: moveRes.clonedMilestones,
                affectedProjects: moveRes.affectedProjects,
                warnings: moveRes.warnings,
              },
              null,
              2
            )
          );
        } else {
          for (const warn of moveRes.warnings) {
            console.error(`${colors.yellow}Warning: ${warn}${colors.reset}`);
          }
          for (const cm of moveRes.clonedMilestones) {
            console.log(
              `${colors.cyan}• Cloned milestone "${cm.title}" into ${cm.project} (#${cm.id})${colors.reset}`
            );
          }
          for (const m of moveRes.moved) {
            const linkNote = m.linkedOriginal ? 'linked via relates-to' : 'unlinked (--no-link)';
            const msNote = m.milestone ? `, milestone: ${m.milestone}` : '';
            console.log(
              `${colors.green}✔ Moved ${m.fromKey} -> ${m.toKey}: ${m.title} (${m.fromKey} marked Rejected, ${linkNote}${msNote})${colors.reset}`
            );
          }
        }
        return;
      }

      case 'link': {
        let sourceId = positionals[0];
        let relationArg = flags['relation'] as string;
        const targetIds: string[] = [];
        if (typeof flags['to'] === 'string' && flags['to'].trim()) {
          targetIds.push(...flags['to'].split(',').map((s) => s.trim()).filter(Boolean));
        }

        const validRels = ['blocks', 'blocked-by', 'relates-to', 'parent-of', 'child-of', 'duplicates', 'duplicated-by'];
        if (positionals.length >= 2) {
          const secondNorm = positionals[1].toLowerCase().replace(/_/g, '-');
          if (!flags['relation'] && validRels.includes(secondNorm)) {
            relationArg = secondNorm;
            targetIds.push(...positionals.slice(2));
          } else {
            relationArg = relationArg || 'relates-to';
            targetIds.push(...positionals.slice(1));
          }
        }

        if (!sourceId || targetIds.length === 0) {
          console.error(`${colors.red}Error: Both source and target ticket IDs are required.${colors.reset}`);
          console.error(`${colors.dim}Usage: ese link <sourceId> <relation> <targetId...> [options]${colors.reset}`);
          console.error(`${colors.dim}Relations: blocks, blocked-by, relates-to, parent-of, child-of, duplicates, duplicated-by${colors.reset}`);
          process.exit(1);
        }

        const relation = (relationArg || 'relates-to').toLowerCase().replace(/_/g, '-') as TicketLinkRelation;
        const project = (flags['project'] as string) || discovered.config?.projectCode;
        const author = (flags['author'] as string) || 'User';

        const batchRes = storage.addTicketLinks
          ? await storage.addTicketLinks(sourceId, relation, targetIds, { author, project })
          : await (async () => {
              const targets = [];
              let lastSource!: any;
              for (const tId of targetIds) {
                const r = await storage.addTicketLink(sourceId, relation, tId, { author, project });
                lastSource = r.source;
                targets.push(r.target);
              }
              return { source: lastSource, targets };
            })();

        await refreshCliSnapshotAfterMutation(storage, discovered, [
          batchRes.source.projectDescriptor?.code || batchRes.source.meta.project || project,
          ...batchRes.targets.map((t) => t?.projectDescriptor?.code || t?.meta?.project),
        ]);

        if (isJson) {
          const includeFull = Boolean(
            flags['include-content'] || flags['includeContent'] || flags['full']
          );
          const fmt = (t: any) =>
            t
              ? includeFull
                ? t
                : formatCompactCliMutationTicket(t, { includeContent: false })
              : null;
          console.log(
            JSON.stringify(
              {
                source: fmt(batchRes.source),
                target: fmt(batchRes.targets[0] ?? null),
                targets: batchRes.targets.map((t) => fmt(t)),
                sourceSha1: batchRes.source.sha1,
                targetSha1: batchRes.targets[0]?.sha1,
              },
              null,
              2
            )
          );
        } else {
          console.log(
            `${colors.green}✔ Linked #${batchRes.source.meta.id} (${batchRes.source.meta.project || 'Project'}) -> ${relation} -> ${targetIds.map((t) => `#${t}`).join(', ')}${colors.reset}`
          );
        }
        return;
      }

      case '__legacy_link__': {
        let sourceId = positionals[0];
        let relationArg = flags['relation'] as string;
        let targetId = (flags['to'] as string) || positionals[1];

        if (positionals.length >= 3) {
          sourceId = positionals[0];
          relationArg = positionals[1];
          targetId = positionals[2];
        } else if (positionals.length === 2 && !flags['relation']) {
          const normRel = positionals[1].toLowerCase().replace(/_/g, '-');
          if (['blocks', 'blocked-by', 'relates-to', 'parent-of', 'child-of', 'duplicates', 'duplicated-by'].includes(normRel)) {
            relationArg = normRel;
            targetId = (flags['to'] as string) || positionals[2];
          } else {
            targetId = positionals[1];
            relationArg = 'relates-to';
          }
        }

        if (!sourceId || !targetId) {
          console.error(`${colors.red}Error: Both source and target ticket IDs are required.${colors.reset}`);
          console.error(`${colors.dim}Usage: ese link <sourceId> <relation> <targetId> [options]${colors.reset}`);
          console.error(`${colors.dim}Relations: blocks, blocked-by, relates-to, parent-of, child-of, duplicates, duplicated-by${colors.reset}`);
          process.exit(1);
        }

        const relation = (relationArg || 'relates-to').toLowerCase().replace(/_/g, '-') as TicketLinkRelation;
        const project = (flags['project'] as string) || discovered.config?.projectCode;
        const author = (flags['author'] as string) || 'User';

        const result = await storage.addTicketLink(sourceId, relation, targetId, { author, project });
        if (isJson) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(`${colors.green}✔ Linked #${result.source.meta.id} (${result.source.meta.project || 'Project'}) -> ${relation} -> #${targetId}${colors.reset}`);
        }
        return;
      }

      case 'unlink': {
        const sourceId = positionals[0];
        const targetIds: string[] = [];
        if (typeof flags['to'] === 'string' && flags['to'].trim()) {
          targetIds.push(...flags['to'].split(',').map((s) => s.trim()).filter(Boolean));
        }
        if (positionals.length >= 2) {
          targetIds.push(...positionals.slice(1));
        }

        if (!sourceId || targetIds.length === 0) {
          console.error(`${colors.red}Error: Both source and target ticket IDs are required.${colors.reset}`);
          console.error(`${colors.dim}Usage: ese unlink <sourceId> <targetId...> [options]${colors.reset}`);
          process.exit(1);
        }

        const project = (flags['project'] as string) || discovered.config?.projectCode;
        const batchRes = storage.removeTicketLinks
          ? await storage.removeTicketLinks(sourceId, targetIds, { project })
          : await (async () => {
              const targets = [];
              let lastSource!: any;
              for (const tId of targetIds) {
                const r = await storage.removeTicketLink(sourceId, tId, { project });
                lastSource = r.source;
                targets.push(r.target);
              }
              return { source: lastSource, targets };
            })();

        await refreshCliSnapshotAfterMutation(storage, discovered, [
          batchRes.source.projectDescriptor?.code || batchRes.source.meta.project || project,
          ...batchRes.targets.map((t) => t?.projectDescriptor?.code || t?.meta?.project),
        ]);

        if (isJson) {
          const includeFull = Boolean(
            flags['include-content'] || flags['includeContent'] || flags['full']
          );
          const fmt = (t: any) =>
            t
              ? includeFull
                ? t
                : formatCompactCliMutationTicket(t, { includeContent: false })
              : null;
          console.log(
            JSON.stringify(
              {
                source: fmt(batchRes.source),
                target: fmt(batchRes.targets[0] ?? null),
                targets: batchRes.targets.map((t) => fmt(t)),
                sourceSha1: batchRes.source.sha1,
                targetSha1: batchRes.targets[0]?.sha1,
              },
              null,
              2
            )
          );
        } else {
          console.log(
            `${colors.green}✔ Unlinked #${batchRes.source.meta.id} from ${targetIds.map((t) => `#${t}`).join(', ')}${colors.reset}`
          );
        }
        return;
      }

      case '__legacy_unlink__': {
        const sourceId = positionals[0];
        const targetId = (flags['to'] as string) || positionals[1];

        if (!sourceId || !targetId) {
          console.error(`${colors.red}Error: Both source and target ticket IDs are required.${colors.reset}`);
          console.error(`${colors.dim}Usage: ese unlink <sourceId> <targetId> [options]${colors.reset}`);
          process.exit(1);
        }

        const project = (flags['project'] as string) || discovered.config?.projectCode;
        const result = await storage.removeTicketLink(sourceId, targetId, { project });
        if (isJson) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(`${colors.green}✔ Unlinked #${result.source.meta.id} from #${targetId}${colors.reset}`);
        }
        return;
      }

      case 'releases':
      case 'release': {
        const firstPos = (positionals[0] || '').trim();
        const looksLikeTicketIdForLease =
          command === 'release' &&
          Boolean(firstPos) &&
          (/^#?\d+$/.test(firstPos) || /^#?[a-zA-Z0-9]{1,8}[-_:]\d+$/.test(firstPos));

        if (!looksLikeTicketIdForLease) {
          const subAction = (firstPos || 'list').toLowerCase();
          const project =
            flags['all'] || flags['a'] || flags['project'] === 'all'
              ? 'all'
              : (flags['project'] as string) || discovered.config?.projectCode;

          if (subAction === 'list' || subAction === 'ls' || subAction === 'status') {
            if (!storage.listReleases) {
              console.error(`${colors.red}Error: Release rollups are not supported by the active storage adapter.${colors.reset}`);
              process.exit(1);
            }
            const report = await storage.listReleases(project);
            if (isJson) {
              console.log(JSON.stringify(report, null, 2));
            } else {
              console.log(formatReleaseListTable(report));
            }
            return;
          }

          if (subAction === 'notes' || subAction === 'changelog') {
            if (!storage.getReleaseNotes) {
              console.error(`${colors.red}Error: Release notes compilation is not supported by the active storage adapter.${colors.reset}`);
              process.exit(1);
            }
            const targetRelease = (positionals[1] || (flags['release'] as string) || 'unreleased').trim();
            const rawFormat = String(flags['format'] || (isJson ? 'json' : 'md')).trim().toLowerCase();
            const format = rawFormat === 'md' || rawFormat === 'markdown' ? 'md' : 'json';
            const report = await storage.getReleaseNotes({
              project,
              release: targetRelease,
              format,
            });
            if (isJson) {
              console.log(JSON.stringify(report, null, 2));
            } else if (format === 'md') {
              console.log(report.markdown || renderReleaseNotesMarkdown(report));
            } else {
              console.log(JSON.stringify(report, null, 2));
            }
            return;
          }

          if (subAction === 'cut' || subAction === 'stamp') {
            if (!storage.cutRelease) {
              console.error(`${colors.red}Error: Release cutting is not supported by the active storage adapter.${colors.reset}`);
              process.exit(1);
            }
            const version = (positionals[1] || (flags['release'] as string) || '').trim();
            if (!version) {
              console.error(`${colors.red}Error: Release version is required (e.g. ese release cut v8.3.0)${colors.reset}`);
              process.exit(1);
            }
            const explicitTickets: string[] = [];
            const rawTicketsFlag = collectCliRefValues(multiFlags, flags, ['tickets']);
            if (rawTicketsFlag) {
              for (const entry of rawTicketsFlag) {
                for (const part of entry.split(',')) {
                  const trimmed = part.trim();
                  if (trimmed) explicitTickets.push(trimmed);
                }
              }
            }
            if (positionals.length > 2) {
              for (const p of positionals.slice(2)) {
                const trimmed = p.trim();
                if (trimmed) explicitTickets.push(trimmed);
              }
            }
            const dryRun = Boolean(flags['dry-run'] || flags['dryRun']);
            const cutRes = await storage.cutRelease({
              version,
              project: project === 'all' ? undefined : project,
              ...(explicitTickets.length > 0 ? { ticketIds: explicitTickets } : {}),
              branch: typeof flags['branch'] === 'string' ? flags['branch'] : undefined,
              tag: typeof flags['tag'] === 'string' ? flags['tag'] : undefined,
              notes: typeof flags['notes'] === 'string' ? normalizeCliMultiline(flags['notes']) : undefined,
              dryRun,
              author:
                (flags['author'] as string) ||
                (flags['by'] as string) ||
                discovered.config?.defaultAuthor ||
                'Developer',
            });
            if (!cutRes.dryRun) {
              await refreshCliSnapshotAfterMutation(storage, discovered, [cutRes.project]);
            }
            if (isJson) {
              console.log(JSON.stringify(cutRes, null, 2));
            } else {
              const prefix = cutRes.dryRun ? '[DRY RUN] Would cut' : 'Cut';
              console.log(
                `${colors.green}✔ ${prefix} release ${colors.bold}${cutRes.version}${colors.reset} in ${cutRes.project} (${cutRes.count} ticket${cutRes.count === 1 ? '' : 's'})`
              );
              if (cutRes.stampedTicketKeys.length > 0) {
                console.log(`${colors.dim}Tickets: ${cutRes.stampedTicketKeys.join(', ')}${colors.reset}`);
              }
              console.log('');
              console.log(renderReleaseNotesMarkdown(cutRes.report));
            }
            return;
          }

          console.error(
            `${colors.red}Error: Unknown release subcommand '${subAction}'. Use: ese release [list|notes|cut]${colors.reset}`
          );
          process.exit(1);
        }
        // Falls through to lease release alias when positional[0] is a ticket ID (e.g. ese release 69)
      }

      case 'claim':
      case 'renew':
      case 'leases':
      case 'lease': {
        const isTopLevelAlias = command === 'claim' || command === 'release' || command === 'renew' || command === 'leases';
        const subAction = isTopLevelAlias
          ? (command === 'leases' ? 'list' : command)
          : (positionals[0]?.toLowerCase() || 'list');
        const rawTargetArgs = isTopLevelAlias ? positionals : positionals.slice(1);
        const targetArgs: string[] = [];
        const seenTargetArgs = new Set<string>();
        for (const raw of rawTargetArgs) {
          const clean = String(raw || '').trim().replace(/^#/, '');
          if (!clean) continue;
          const lower = clean.toLowerCase();
          if (!seenTargetArgs.has(lower)) {
            seenTargetArgs.add(lower);
            targetArgs.push(clean);
          }
        }
        const targetArg = targetArgs[0];
        const isBatchLease = targetArgs.length > 1;
        const project = (flags['project'] as string) || discovered.config?.projectCode;
        const holder =
          (flags['by'] as string) ||
          (flags['holder'] as string) ||
          (flags['worker-id'] as string) ||
          (flags['workerId'] as string) ||
          (flags['author'] as string) ||
          undefined;
        const agentType =
          (flags['agent'] as string) ||
          (flags['agent-type'] as string) ||
          (flags['system'] as string) ||
          undefined;
        const sessionId =
          (flags['session'] as string) ||
          (flags['session-id'] as string) ||
          (flags['sessionId'] as string) ||
          undefined;
        const hostname = (flags['hostname'] as string) || undefined;
        const branch = (flags['branch'] as string) || undefined;
        const ttlRaw = flags['ttl'] !== undefined ? Number(flags['ttl']) : undefined;
        const isForce = Boolean(flags['force'] || flags['f']);

        if (subAction === 'list' || subAction === 'ls') {
          const filterProject = (flags['all'] || flags['a'] || flags['project'] === 'all') ? 'all' : project;
          const leases = await storage.listLeases(filterProject);
          if (isJson) {
            console.log(JSON.stringify({ total: leases.length, leases }, null, 2));
          } else {
            console.log(formatLeaseListTable(leases));
            if (leases.length > 0) {
              console.log(`\n${colors.dim}Total: ${leases.length} active lease(s)${colors.reset}`);
            }
          }
          return;
        }

        if (subAction === 'claim') {
          if (!targetArg) {
            console.error(`${colors.red}Error: Ticket ID is required (e.g. ese lease claim 69 --by "agent-1" or ese lease claim 69 70 --by "agent-1")${colors.reset}`);
            process.exit(1);
          }
          const identity = resolveWorkerIdentity({
            holder,
            agentType,
            hostname,
            sessionId,
            branch,
            worktree: ((flags['worktree'] || flags['workspace']) as string)?.trim() || discovered.workspaceRoot,
            configDefaultAuthor: discovered.config?.defaultAuthor,
          });
          if (isBatchLease) {
            const results = storage.claimTickets
              ? await storage.claimTickets({
                  ticketIds: targetArgs,
                  holder: identity.holder,
                  agentType: identity.agentType,
                  hostname: identity.hostname,
                  sessionId: identity.sessionId,
                  branch: identity.branch,
                  worktree: identity.worktree,
                  ttlMinutes: ttlRaw,
                  force: isForce,
                  project,
                })
              : await Promise.all(
                  targetArgs.map((tid) =>
                    storage.claimTicket({
                      ticketId: tid,
                      holder: identity.holder,
                      agentType: identity.agentType,
                      hostname: identity.hostname,
                      sessionId: identity.sessionId,
                      branch: identity.branch,
                      worktree: identity.worktree,
                      ttlMinutes: ttlRaw,
                      force: isForce,
                      project,
                    })
                  )
                );
            const affectedProjects = Array.from(
              new Set(
                results
                  .map((r) => r.ticket?.projectDescriptor?.code || r.ticket?.meta?.project || r.lease?.project || project)
                  .filter((p): p is string => Boolean(p))
              )
            );
            await refreshCliSnapshotAfterMutation(storage, discovered, affectedProjects);
            if (isJson) {
              console.log(
                JSON.stringify(
                  {
                    success: true,
                    count: results.length,
                    claimed: results.map((res) => ({
                      ticketKey: res.lease.ticketKey,
                      renewed: res.renewed,
                      overridden: res.overridden || false,
                      revision: res.ticket.meta.revision,
                      sha1: res.ticket.sha1,
                      lease: res.lease,
                      ticket: {
                        id: res.ticket.meta.id,
                        project: res.ticket.meta.project,
                        title: res.ticket.meta.title,
                        status: res.ticket.meta.status,
                        revision: res.ticket.meta.revision,
                        sha1: res.ticket.sha1,
                      },
                    })),
                  },
                  null,
                  2
                )
              );
            } else {
              console.log(
                `${colors.green}✔ Claimed ${results.length} ticket lease(s)${colors.reset} for ${colors.bold}${identity.holder}${colors.reset}:`
              );
              for (const res of results) {
                const actionLabel = res.overridden ? 'Overrode & claimed' : res.renewed ? 'Renewed' : 'Claimed';
                console.log(
                  `  - ${res.lease.ticketKey} (${actionLabel}, status: ${res.ticket.meta.status}, expires ${res.lease.expiresAt})`
                );
              }
            }
            return;
          }

          const res = await storage.claimTicket({
            ticketId: targetArg,
            holder: identity.holder,
            agentType: identity.agentType,
            hostname: identity.hostname,
            sessionId: identity.sessionId,
            branch: identity.branch,
            worktree: identity.worktree,
            ttlMinutes: ttlRaw,
            force: isForce,
            project,
          });
          await refreshCliSnapshotAfterMutation(storage, discovered, [
            res.lease?.project || project,
          ]);
          if (isJson) {
            console.log(JSON.stringify(res, null, 2));
          } else {
            const actionLabel = res.overridden ? 'Overrode & claimed' : res.renewed ? 'Renewed lease on' : 'Claimed lease on';
            console.log(
              `${colors.green}✔ ${actionLabel} Ticket ${res.lease.ticketKey}${colors.reset} for ${colors.bold}${res.lease.holder}${colors.reset}${
                res.lease.hostname ? ` on ${res.lease.hostname}` : ''
              } (TTL: ${res.lease.ttlMinutes}m, expires ${res.lease.expiresAt})`
            );
          }
          return;
        }

        if (subAction === 'renew' || subAction === 'heartbeat') {
          if (!targetArg) {
            console.error(`${colors.red}Error: Ticket ID is required (e.g. ese lease renew 69 or ese lease renew 69 70)${colors.reset}`);
            process.exit(1);
          }
          const identity = resolveWorkerIdentity({
            holder,
            hostname,
            sessionId,
            configDefaultAuthor: discovered.config?.defaultAuthor,
          });
          if (isBatchLease) {
            const leases = storage.renewLeases
              ? await storage.renewLeases({
                  ticketIds: targetArgs,
                  holder,
                  hostname: identity.hostname,
                  sessionId: identity.sessionId,
                  ttlMinutes: ttlRaw,
                  force: isForce,
                  project,
                })
              : await Promise.all(
                  targetArgs.map((tid) =>
                    storage.renewLease({
                      ticketId: tid,
                      holder,
                      hostname: identity.hostname,
                      sessionId: identity.sessionId,
                      ttlMinutes: ttlRaw,
                      force: isForce,
                      project,
                    })
                  )
                );
            const affectedProjects = Array.from(
              new Set(leases.map((l) => l.project || project).filter((p): p is string => Boolean(p)))
            );
            await refreshCliSnapshotAfterMutation(storage, discovered, affectedProjects);
            if (isJson) {
              console.log(JSON.stringify({ success: true, count: leases.length, leases }, null, 2));
            } else {
              console.log(`${colors.green}✔ Renewed ${leases.length} ticket lease(s):${colors.reset}`);
              for (const lease of leases) {
                console.log(
                  `  - ${lease.ticketKey} for ${colors.bold}${lease.holder}${colors.reset} (expires ${lease.expiresAt})`
                );
              }
            }
            return;
          }

          const lease = await storage.renewLease({
            ticketId: targetArg,
            holder,
            hostname: identity.hostname,
            sessionId: identity.sessionId,
            ttlMinutes: ttlRaw,
            force: isForce,
            project,
          });
          await refreshCliSnapshotAfterMutation(storage, discovered, [
            lease.project || project,
          ]);
          if (isJson) {
            console.log(JSON.stringify({ success: true, lease }, null, 2));
          } else {
            console.log(
              `${colors.green}✔ Renewed lease on Ticket ${lease.ticketKey}${colors.reset} for ${colors.bold}${lease.holder}${colors.reset} (expires ${lease.expiresAt})`
            );
          }
          return;
        }

        if (subAction === 'release' || subAction === 'unlock') {
          if (!targetArg) {
            console.error(`${colors.red}Error: Ticket ID is required (e.g. ese lease release 69 or ese lease release 69 70)${colors.reset}`);
            process.exit(1);
          }
          const finalStatus = ((flags['status'] || flags['final-status'] || flags['finalStatus']) as TicketStatus) || undefined;
          const notes = (flags['notes'] as string) || undefined;
          const releaseTag = typeof flags['release'] === 'string' ? flags['release'] : undefined;
          const releaseBranch = typeof flags['branch'] === 'string' ? flags['branch'] : undefined;
          const releaseCommits = collectCliRefValues(multiFlags, flags, ['commit', 'commits']);
          const releaseRemoveCommits = collectCliRefValues(multiFlags, flags, [
            'unlink-commit',
            'unlinkCommit',
            'remove-commit',
            'removeCommit',
          ]);
          const releasePrs = collectCliRefValues(multiFlags, flags, [
            'pr',
            'prs',
            'pull-request',
            'pullRequest',
          ]);
          const releaseRemovePrs = collectCliRefValues(multiFlags, flags, [
            'unlink-pr',
            'unlinkPr',
            'remove-pr',
            'removePr',
          ]);
          const identity = resolveWorkerIdentity({
            holder,
            hostname,
            sessionId,
            configDefaultAuthor: discovered.config?.defaultAuthor,
          });
          const hasReleaseProvenance = Boolean(
            releaseTag !== undefined ||
              releaseBranch !== undefined ||
              releaseCommits ||
              releaseRemoveCommits ||
              releasePrs ||
              releaseRemovePrs
          );

          if (isBatchLease) {
            const affectedProjSet = new Set<string>();
            let mutatedAny = false;
            let refreshed = false;
            try {
              const releaseResults = storage.releaseTickets
                ? await storage.releaseTickets({
                    ticketIds: targetArgs,
                    holder,
                    hostname: identity.hostname,
                    sessionId: identity.sessionId,
                    force: isForce,
                    project,
                  })
                : await Promise.all(
                    targetArgs.map((tid) =>
                      storage.releaseTicket({
                        ticketId: tid,
                        holder,
                        hostname: identity.hostname,
                        sessionId: identity.sessionId,
                        force: isForce,
                        project,
                      })
                    )
                  );
              mutatedAny = releaseResults.some((r) => r.released);
              for (const r of releaseResults) {
                const match = String(r.ticketKey || '').match(/^([a-zA-Z0-9]+)-/);
                const pCode = r.previousLease?.project || (match ? match[1] : undefined) || project;
                if (pCode) affectedProjSet.add(pCode);
              }

              const updatedByKey = new Map<string, any>();
              if (finalStatus || hasReleaseProvenance) {
                const isTerminalStatus = finalStatus === 'Completed' || finalStatus === 'Rejected';
                const baseUpdates: any = {
                  ...(finalStatus ? { status: finalStatus } : {}),
                  ...(isTerminalStatus ? { isActivePlanning: false } : {}),
                  ...(releaseTag !== undefined ? { release: releaseTag } : {}),
                  ...(releaseBranch !== undefined ? { branch: releaseBranch } : {}),
                  ...(releaseCommits ? { commits: releaseCommits } : {}),
                  ...(releaseRemoveCommits ? { removeCommits: releaseRemoveCommits } : {}),
                  ...(releasePrs ? { prs: releasePrs } : {}),
                  ...(releaseRemovePrs ? { removePrs: releaseRemovePrs } : {}),
                };
                const groups = new Map<string, { keys: string[]; defaultBranch?: string; author: string }>();
                for (const r of releaseResults) {
                  const defBranch =
                    finalStatus === 'Completed' && releaseBranch === undefined ? r.previousLease?.branch : undefined;
                  const effectiveAuthor =
                    holder || r.previousLease?.holder || discovered.config?.defaultAuthor || 'Developer';
                  const groupKey = `${defBranch || ''}||${effectiveAuthor}`;
                  let grp = groups.get(groupKey);
                  if (!grp) {
                    grp = { keys: [], defaultBranch: defBranch, author: effectiveAuthor };
                    groups.set(groupKey, grp);
                  }
                  grp.keys.push(r.ticketKey);
                }
                for (const grp of groups.values()) {
                  const groupUpdates = {
                    ...baseUpdates,
                    ...(grp.defaultBranch ? { defaultBranch: grp.defaultBranch } : {}),
                    author: grp.author,
                  };
                  if (storage.updateTickets && grp.keys.length > 1) {
                    const updatedList = await storage.updateTickets(grp.keys, groupUpdates);
                    mutatedAny = true;
                    for (const t of updatedList) {
                      const pCode = t.projectDescriptor?.code || t.meta.project;
                      if (pCode) affectedProjSet.add(pCode);
                      updatedByKey.set(`${pCode}-${t.meta.id}`.toLowerCase(), t);
                      if (finalStatus && t.meta.links) {
                        for (const lnk of t.meta.links) {
                          if (lnk.targetProject) affectedProjSet.add(lnk.targetProject);
                        }
                      }
                    }
                  } else {
                    for (const key of grp.keys) {
                      const t = await storage.updateTicket(key, groupUpdates);
                      mutatedAny = true;
                      const pCode = t.projectDescriptor?.code || t.meta.project;
                      if (pCode) affectedProjSet.add(pCode);
                      updatedByKey.set(key.toLowerCase(), t);
                      if (finalStatus && t.meta.links) {
                        for (const lnk of t.meta.links) {
                          if (lnk.targetProject) affectedProjSet.add(lnk.targetProject);
                        }
                      }
                    }
                  }
                }
              }

              if (notes) {
                for (const r of releaseResults) {
                  await storage.addComment(r.ticketKey, {
                    author: holder || r.previousLease?.holder || discovered.config?.defaultAuthor || 'Agent',
                    text: notes,
                  });
                  mutatedAny = true;
                }
              }

              await refreshCliSnapshotAfterMutation(storage, discovered, Array.from(affectedProjSet));
              refreshed = true;

              const items = releaseResults.map((r) => {
                const updatedTicket = updatedByKey.get(r.ticketKey.toLowerCase());
                return {
                  ...r,
                  ...(updatedTicket
                    ? {
                        status: updatedTicket.meta.status,
                        isActivePlanning: Boolean(updatedTicket.meta.isActivePlanning),
                        ...(updatedTicket.meta.completedAt ? { completedAt: updatedTicket.meta.completedAt } : {}),
                        ...(updatedTicket.meta.release ? { release: updatedTicket.meta.release } : {}),
                        ...(updatedTicket.meta.branch ? { branch: updatedTicket.meta.branch } : {}),
                        ...(updatedTicket.meta.commits ? { commits: updatedTicket.meta.commits } : {}),
                        ...(updatedTicket.meta.prs ? { prs: updatedTicket.meta.prs } : {}),
                        sha1: updatedTicket.sha1,
                      }
                    : {}),
                };
              });

              if (isJson) {
                console.log(JSON.stringify({ success: true, count: items.length, released: items }, null, 2));
              } else {
                const releasedCount = items.filter((i) => i.released).length;
                console.log(
                  `${colors.green}✔ Processed lease release for ${items.length} ticket(s)${colors.reset} (${releasedCount} released)${
                    finalStatus ? ` -> ${finalStatus}` : ''
                  }:`
                );
                for (const item of items) {
                  if (item.released) {
                    console.log(
                      `  - ${item.ticketKey} released${item.previousLease ? ` (was ${item.previousLease.holder})` : ''}${
                        finalStatus ? ` -> ${finalStatus}` : ''
                      }`
                    );
                  } else {
                    console.log(`  - ${item.ticketKey} (no active lease)${finalStatus ? ` -> ${finalStatus}` : ''}`);
                  }
                }
              }
              return;
            } finally {
              if (mutatedAny && !refreshed && affectedProjSet.size > 0) {
                try {
                  await refreshCliSnapshotAfterMutation(storage, discovered, Array.from(affectedProjSet));
                } catch {}
              }
            }
          }

          const affectedProjSet = new Set<string>();
          let mutatedAny = false;
          let refreshed = false;
          try {
            const res = await storage.releaseTicket({
              ticketId: targetArg,
              holder,
              hostname: identity.hostname,
              sessionId: identity.sessionId,
              force: isForce,
              project,
            });
            if (res.released) mutatedAny = true;
            if (res.previousLease?.project) affectedProjSet.add(res.previousLease.project);
            else if (project) affectedProjSet.add(project);

            let updatedTicket;
            if (finalStatus || hasReleaseProvenance) {
              const isTerminalStatus = finalStatus === 'Completed' || finalStatus === 'Rejected';
              updatedTicket = await storage.updateTicket(res.ticketKey || targetArg, {
                ...(finalStatus ? { status: finalStatus } : {}),
                ...(isTerminalStatus ? { isActivePlanning: false } : {}),
                ...(finalStatus === 'Completed' && res.previousLease?.branch
                  ? { defaultBranch: res.previousLease.branch }
                  : {}),
                ...(releaseTag !== undefined ? { release: releaseTag } : {}),
                ...(releaseBranch !== undefined ? { branch: releaseBranch } : {}),
                ...(releaseCommits ? { commits: releaseCommits } : {}),
                ...(releaseRemoveCommits ? { removeCommits: releaseRemoveCommits } : {}),
                ...(releasePrs ? { prs: releasePrs } : {}),
                ...(releaseRemovePrs ? { removePrs: releaseRemovePrs } : {}),
                author: holder || res.previousLease?.holder || discovered.config?.defaultAuthor || 'Developer',
              });
              mutatedAny = true;
              const uProj = updatedTicket.projectDescriptor?.code || updatedTicket.meta?.project;
              if (uProj) affectedProjSet.add(uProj);
              if (finalStatus && updatedTicket.meta?.links) {
                for (const lnk of updatedTicket.meta.links) {
                  if (lnk.targetProject) affectedProjSet.add(lnk.targetProject);
                }
              }
            }
            if (notes) {
              await storage.addComment(res.ticketKey || targetArg, {
                author: holder || res.previousLease?.holder || discovered.config?.defaultAuthor || 'Agent',
                text: notes,
              });
              mutatedAny = true;
            }
            await refreshCliSnapshotAfterMutation(storage, discovered, Array.from(affectedProjSet));
            refreshed = true;
            if (isJson) {
              console.log(
                JSON.stringify(
                  {
                    ...res,
                    ...(updatedTicket
                      ? {
                          status: updatedTicket.meta.status,
                          isActivePlanning: Boolean(updatedTicket.meta.isActivePlanning),
                          ...(updatedTicket.meta.completedAt ? { completedAt: updatedTicket.meta.completedAt } : {}),
                          ...(updatedTicket.meta.release ? { release: updatedTicket.meta.release } : {}),
                          ...(updatedTicket.meta.branch ? { branch: updatedTicket.meta.branch } : {}),
                          ...(updatedTicket.meta.commits ? { commits: updatedTicket.meta.commits } : {}),
                          ...(updatedTicket.meta.prs ? { prs: updatedTicket.meta.prs } : {}),
                          sha1: updatedTicket.sha1,
                        }
                      : {}),
                  },
                  null,
                  2
                )
              );
            } else {
              if (res.released) {
                console.log(
                  `${colors.green}✔ Released lease on Ticket ${res.ticketKey}${colors.reset}${
                    res.previousLease ? ` (previously held by ${res.previousLease.holder})` : ''
                  }${finalStatus ? ` -> ${finalStatus}` : ''}`
                );
              } else {
                console.log(`${colors.dim}Ticket ${res.ticketKey} had no active lease.${colors.reset}`);
              }
            }
            return;
          } finally {
            if (mutatedAny && !refreshed && affectedProjSet.size > 0) {
              try {
                await refreshCliSnapshotAfterMutation(storage, discovered, Array.from(affectedProjSet));
              } catch {}
            }
          }
        }

        console.error(`${colors.red}Error: Unknown lease action "${subAction}". Valid actions: claim, renew, release, list${colors.reset}`);
        process.exit(1);
      }

      default: {
        console.error(`${colors.red}Error: Unknown command "${command}"${colors.reset}`);
        printHelp();
        process.exit(1);
      }
    }
  } catch (err: any) {
    if (err instanceof EsedreConflictError || err.name === 'EsedreConflictError') {
      console.error(`${colors.red}Conflict Error: ${err.message}${colors.reset}`);
      console.error(`${colors.dim}Use --force to override if you are certain.${colors.reset}`);
      process.exit(1);
    }
    if (err instanceof EsedreLeaseConflictError || err.name === 'EsedreLeaseConflictError') {
      if (isJson) {
        console.error(JSON.stringify({ error: err.message, ticketKey: err.ticketKey, activeLease: err.activeLease }, null, 2));
      } else {
        console.error(`${colors.red}${err.message}${colors.reset}`);
      }
      process.exit(1);
    }
    if (err instanceof EsedreAuthorizationError || err.name === 'EsedreAuthorizationError') {
      const cleanAuthMsg = String(err.message || '').replace(/^Access Denied:\s*/i, '');
      console.error(`${colors.red}Access Denied: ${cleanAuthMsg}${colors.reset}`);
      process.exit(1);
    }
    if (err instanceof EsedreVersionError || err.name === 'EsedreVersionError') {
      if (isJson) {
        console.error(
          JSON.stringify(
            {
              error: err.message,
              projectCode: err.projectCode,
              currentSchemaVersion: err.currentSchemaVersion,
              requiredSchemaVersion: err.requiredSchemaVersion,
              reason: err.reason,
              featureName: err.featureName,
            },
            null,
            2
          )
        );
      } else {
        console.error(`${colors.red}Version Compatibility Error: ${err.message}${colors.reset}`);
      }
      process.exit(1);
    }
    console.error(`${colors.red}Fatal Error: ${err.message}${colors.reset}`);
    process.exit(1);
  } finally {
    if (command !== 'mcp' && command !== 'start') {
      try {
        await globalGitSyncCoordinator.waitForIdle();
      } catch {}
    }
  }
}

export function createHotMcpDelegate(options: any) {
  const workspaceRoot = options?.workspaceRoot || process.cwd();
  const discovered = findEsedreConfig(workspaceRoot, { fallbackToGlobal: true });
  const effectiveConfig = options?.config || discovered.config;
  const { storage } = createStorageAdapter(
    {
      workspaceRoot: discovered.workspaceRoot,
      configPath: discovered.configPath,
      config: effectiveConfig,
    },
    { projectCode: options?.projectCode || effectiveConfig?.projectCode }
  );
  return new EsedreMcpServer(storage, {
    ...options,
    workspaceRoot: discovered.workspaceRoot,
    config: effectiveConfig,
    projectCode: options?.projectCode || effectiveConfig?.projectCode,
    useGlobalContextBridge: true,
    isHotDelegate: true,
  });
}

if (!import.meta.url.includes('?hotReload=')) {
  main();
}
