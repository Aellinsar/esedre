function isProjectMatch(code?: string, filter?: string): boolean {
  if (!code || !filter) return false;
  const f = filter.trim().toLowerCase();
  const c = code.trim().toLowerCase();
  if (c === f) return true;
  if ((f === 'profe' || f === 'prof' || f === 'core' || f === 'pasrc') && (c === 'profe' || c === 'prof' || c === 'core')) return true;
  if ((f === 'esedre' || f === 'ese' || f === 'docs') && (c === 'esedre' || c === 'docs')) return true;
  if ((f === 'alce' || f === 'web') && (c === 'alce' || c === 'web')) return true;
  return false;
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  EsedreTicket,
  TicketMeta,
  ProjectDescriptor,
  TicketComment,
  TicketDetail,
  TicketType,
  TicketCategory,
  TicketStatus,
  isTerminalTicketStatus,
  matchesTicketStatusFilter,
  EsedreConflictError,
  UpdateProjectInput,
  RenameProjectCodeInput,
  RenameProjectCodeResult,
  Milestone,
  CreateMilestoneInput,
  UpdateMilestoneInput,
  ProjectRelease,
  ReleaseListReport,
  ReleaseNotesReport,
  GetReleaseNotesOptions,
  CutReleaseInput,
  CutReleaseResult,
  TicketLinkRelation,
  TicketLink,
  EnrichedTicketLink,
  INVERSE_RELATIONS,
  TicketCommitRef,
  TicketPullRequestRef,
  TicketLease,
  ClaimLeaseInput,
  BatchClaimLeaseInput,
  RenewLeaseInput,
  BatchRenewLeaseInput,
  ReleaseLeaseInput,
  BatchReleaseLeaseInput,
  ClaimLeaseResult,
  ReleaseLeaseResult,
  EsedreLeaseConflictError,
  DEFAULT_LEASE_TTL_MINUTES,
  CURRENT_ESEDRE_VERSION,
  SyncMutationEvent,
  SyncMutationAction,
  GitSyncStatusReport,
  GitSyncResult,
} from '../types.js';
import {
  globalGitSyncCoordinator,
  getGitSyncStatusReport,
  withHubWorkingTreeLock,
  withMultiDirectoryLocks,
  normalizeRealPath,
} from '../sync/gitSync.js';
import {
  CURRENT_DATA_VERSION,
  assertProjectCompatible,
  getProjectSchemaVersion,
} from '../migrations/index.js';
import { resolveWorkerIdentity, isPathInside, isWorkspaceOrGitDir, isMatchingLeaseOwner } from '../utils/identity.js';
import {
  normalizeRepoWebUrl,
  detectGitRepoWebUrl,
  parseCommitRefInput,
  parsePullRequestRefInput,
  mergeCommitRefs,
  removeCommitRefs,
  mergePullRequestRefs,
  removePullRequestRefs,
} from '../utils/gitRefs.js';
import {
  StorageAdapter,
  CreateTicketInput,
  UpdateTicketInput,
  UpdateTicketsOptions,
  ListTicketsFilter,
  MoveMilestoneMode,
  MoveTicketsInput,
  MovedTicketEntry,
  MoveTicketsResult,
  RegisterProjectInput,
  DuplicateProjectWarning,
  SyncDataHubCallOptions,
} from './adapter.js';
import { EsedreConfig, findEsedreConfig, readGlobalConfig, expandHome, validateProjectCode, validateProjectName, getGlobalConfigPath, getGlobalConfigDir, isProjectAuthorized } from '../config.js';
import { computeTicketHash, verifyTicketHash } from '../snapshot.js';
import {
  normalizeDashesAndMojibake,
  normalizeEscapedMultiline,
  normalizeTicketFields,
  normalizePriority,
  normalizeComplexity,
  isClearSentinel,
  normalizeTicketType,
  validateTicketType,
  validateTicketStatus,
  validateMilestoneStatus,
} from '../utils/formatter.js';
import {
  validateReleaseTag,
  normalizeReleaseComparisonKey,
  matchesReleaseFilter,
  isCompletedStatus,
  coalesceReleaseRollups,
  buildReleaseNotesReport,
} from '../utils/releases.js';

function writeSafeFile(filePath: string, content: string | Buffer): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tempPath = `${filePath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(tempPath, content);
      fs.renameSync(tempPath, filePath);
    } else {
      const normalized = (typeof content === 'string' ? content : String(content ?? '')).replace(/\r\n/g, '\n');
      fs.writeFileSync(tempPath, normalized, 'utf-8');
      fs.renameSync(tempPath, filePath);
    }
  } catch {
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(filePath, content);
    } else {
      const normalized = (typeof content === 'string' ? content : String(content ?? '')).replace(/\r\n/g, '\n');
      fs.writeFileSync(filePath, normalized, 'utf-8');
    }
    if (fs.existsSync(tempPath)) {
      try { fs.unlinkSync(tempPath); } catch {}
    }
  }
}

function pickNonEmptyTimestamp(value?: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolvePreservedCreationTimestamps(options: {
  createdAt?: string;
  timestamp?: string;
  completedAt?: string;
  fallbackNow: string;
}): { createdAt: string; timestamp: string } {
  const explicitCreatedAt = pickNonEmptyTimestamp(options.createdAt);
  const legacyTimestamp = pickNonEmptyTimestamp(options.timestamp);
  const completedAt = pickNonEmptyTimestamp(options.completedAt);

  let resolvedCreatedAt = explicitCreatedAt || legacyTimestamp || options.fallbackNow;

  if (completedAt) {
    const completedMs = Date.parse(completedAt);
    const createdMs = Date.parse(resolvedCreatedAt);
    if (!Number.isNaN(completedMs) && !Number.isNaN(createdMs) && createdMs > completedMs) {
      const legacyMs = legacyTimestamp ? Date.parse(legacyTimestamp) : Number.NaN;
      if (legacyTimestamp && !Number.isNaN(legacyMs) && legacyMs <= completedMs) {
        resolvedCreatedAt = legacyTimestamp;
      } else {
        resolvedCreatedAt = completedAt;
      }
    }
  }

  return {
    createdAt: resolvedCreatedAt,
    timestamp: legacyTimestamp || resolvedCreatedAt,
  };
}

export interface ResolvedProjectLocation {
  project: ProjectDescriptor;
  ticketsDir: string;
  sourceType: 'hub' | 'in-repo' | 'federated';
  hubDir?: string;
  projectDir?: string;
  isSharedDir?: boolean;
}

export interface CachedMilestoneRecord {
  milestones: Milestone[];
  mtimeMs: number;
  size: number;
}

const TRACKED_TICKET_FILES = new Set([
  'meta.json',
  'detail.md',
  'implementation_plan.md',
  'comments.json',
  'answers.json',
  'inline-comments.json',
  'inline_comments.json',
  'lease.json',
]);

const TICKET_DISK_CACHE_SCHEMA_VERSION = 3;

export interface CachedTicketRecord {
  ticket: EsedreTicket;
  stats: Record<string, { mtimeMs: number; size: number }>;
  mutationSeq: number;
  searchText: string;
}

interface PersistedDiskCacheEntry {
  stats: Record<string, { mtimeMs: number; size: number }>;
  ticket: Omit<EsedreTicket, 'projectDescriptor' | 'links' | 'isBlocked'>;
  searchText: string;
}

interface PersistedLocationTicketCache {
  schema: number;
  esedreVersion: string;
  ticketsDir: string;
  milestonesMtimeMs?: number;
  milestonesSize?: number;
  updatedAt: string;
  entries: Record<string, PersistedDiskCacheEntry>;
}

function buildTicketSearchText(ticket: EsedreTicket): string {
  const meta = ticket.meta;
  const parts: string[] = [
    meta.title || '',
    String(meta.id),
    `${meta.project || ''}-${meta.id}`,
    meta.featureFlag || '',
    meta.inheritedFeatureFlag || '',
    meta.release || '',
    meta.branch || '',
    ticket.detail?.summary || '',
    ...(ticket.detail?.breakdown || []),
    ...(ticket.detail?.technicalDetails || []),
  ];
  if (Array.isArray(meta.commits)) {
    for (const c of meta.commits) {
      parts.push(c.sha || '', c.shortSha || '', c.message || '', c.url || '', c.repo || '');
    }
  }
  if (Array.isArray(meta.prs)) {
    for (const p of meta.prs) {
      parts.push(
        p.id || '',
        p.number !== undefined ? `#${p.number} ${p.number}` : '',
        p.title || '',
        p.url || '',
        p.repo || ''
      );
    }
  }
  return parts.filter(Boolean).join('\n').toLowerCase();
}

function matchesCachedTicketSearch(record: CachedTicketRecord, rawSearch: string): boolean {
  const term = rawSearch.toLowerCase();
  if (record.searchText.includes(term)) {
    return true;
  }
  const normalizedPr = term.replace(/^#/, '');
  return Boolean(
    record.ticket.meta.prs?.some(
      (p) => p.number !== undefined && String(p.number) === normalizedPr
    )
  );
}

export class FilesystemStorageAdapter implements StorageAdapter {
  private workspaceRoot: string;
  private config: EsedreConfig;
  private isConfigExplicit = false;
  private initialExplicitConfig?: EsedreConfig;
  private lastConfigCheck = 0;
  private configTtlMs = 3000;
  private duplicateProjectWarnings: DuplicateProjectWarning[] = [];
  private milestoneMemoryCache = new Map<string, CachedMilestoneRecord>();
  private ticketMemoryCache = new Map<string, CachedTicketRecord>();
  private loadedDiskCacheDirs = new Set<string>();
  private dirtyDiskCacheDirs = new Set<string>();
  private cacheGeneration = 0;
  private globalInvalidationSeq = 0;
  private dirMutationSeq = new Map<string, number>();
  private activeWatchers = new Map<string, fs.FSWatcher>();
  private dirtyDirsDuringPrewarm = new Set<string>();
  private isPrewarming = false;
  private prewarmAborted = false;

  private recordHubSyncMutation(
    loc: ResolvedProjectLocation | undefined,
    event: Omit<SyncMutationEvent, 'hubDir' | 'timestamp'>
  ): void {
    if (!loc || loc.sourceType !== 'hub' || !loc.hubDir) return;
    globalGitSyncCoordinator.enqueueMutation(
      {
        ...event,
        hubDir: loc.hubDir,
        timestamp: new Date().toISOString(),
      },
      this.getEffectiveSyncConfig()
    );
  }

  private withLocationsLock<T>(
    locs: Array<ResolvedProjectLocation | undefined>,
    fn: () => Promise<T>
  ): Promise<T> {
    const targets: Array<{ dir: string; crossProcess: boolean }> = [];
    for (const loc of locs) {
      if (!loc) continue;
      if (loc.sourceType === 'hub' && loc.hubDir) {
        targets.push({ dir: loc.hubDir, crossProcess: true });
      } else if (loc.ticketsDir) {
        targets.push({ dir: loc.ticketsDir, crossProcess: false });
      }
    }
    return withMultiDirectoryLocks(targets, fn);
  }

  public handleExternalHubWorkingTreeUpdate(_updatedHubDir: string): void {
    this.invalidateTicketCache();
    this.invalidateMilestoneCache();
    this.refreshConfig();
    if (this.activeWatchers.size > 0) {
      this.ensureTicketWatchers();
    }
  }

  private resolveTicketVersionStamps(
    project: ProjectDescriptor,
    existingDiskMeta?: Partial<TicketMeta> | null
  ): { schemaVersion?: string; esedreVersion?: string } {
    const projectSchema = project.schemaVersion;
    const projectEsedre = project.esedreVersion;
    const diskSchema = existingDiskMeta?.schemaVersion;
    const diskEsedre = existingDiskMeta?.esedreVersion;

    if (!projectSchema && !diskSchema) {
      return {};
    }

    const effectiveSchema = projectSchema || diskSchema;
    const effectiveEsedre =
      projectSchema && projectSchema !== CURRENT_DATA_VERSION && projectEsedre
        ? projectEsedre
        : (projectEsedre || diskEsedre || CURRENT_ESEDRE_VERSION);

    return {
      ...(effectiveSchema ? { schemaVersion: effectiveSchema } : {}),
      ...(effectiveEsedre ? { esedreVersion: effectiveEsedre } : {}),
    };
  }

  public getCacheGeneration(): number {
    return this.cacheGeneration;
  }

  public invalidateTicketCache(ticketDir?: string): void {
    this.cacheGeneration++;
    if (ticketDir) {
      const resolved = path.resolve(ticketDir);
      this.dirMutationSeq.set(resolved, (this.dirMutationSeq.get(resolved) ?? 0) + 1);
      this.ticketMemoryCache.delete(resolved);
      this.dirtyDiskCacheDirs.add(path.resolve(path.dirname(resolved)));
      if (this.isPrewarming) {
        this.dirtyDirsDuringPrewarm.add(resolved);
      }
    } else {
      this.globalInvalidationSeq++;
      this.ticketMemoryCache.clear();
      this.loadedDiskCacheDirs.clear();
      this.dirtyDiskCacheDirs.clear();
    }
  }

  public invalidateLocationTickets(ticketsDir: string): void {
    this.cacheGeneration++;
    const resolvedTicketsDir = path.resolve(ticketsDir);
    const prefix = resolvedTicketsDir + path.sep;
    for (const cachedPath of Array.from(this.ticketMemoryCache.keys())) {
      if (cachedPath.startsWith(prefix)) {
        this.dirMutationSeq.set(cachedPath, (this.dirMutationSeq.get(cachedPath) ?? 0) + 1);
        this.ticketMemoryCache.delete(cachedPath);
      }
    }
    this.dirtyDiskCacheDirs.add(resolvedTicketsDir);
  }

  private getDiskCacheFilePath(loc: ResolvedProjectLocation): string {
    const resolvedDir = path.resolve(loc.ticketsDir);
    const hash = crypto.createHash('sha1').update(resolvedDir).digest('hex').slice(0, 16);
    const prefix = loc.isSharedDir ? 'shared' : loc.project.code.replace(/[^a-zA-Z0-9_-]/g, '');
    return path.join(getGlobalConfigDir(), 'cache', 'tickets-v1', `${prefix}-${hash}.json`);
  }

  private ensureLocationDiskCacheLoaded(
    loc: ResolvedProjectLocation,
    locations: ResolvedProjectLocation[],
    codeToDescriptor?: Map<string, ProjectDescriptor>,
    idToDescriptor?: Map<number | string, ProjectDescriptor>
  ): void {
    const resolvedDir = path.resolve(loc.ticketsDir);
    if (this.loadedDiskCacheDirs.has(resolvedDir)) {
      return;
    }
    this.loadedDiskCacheDirs.add(resolvedDir);

    try {
      const cacheFile = this.getDiskCacheFilePath(loc);
      const raw = fs.readFileSync(cacheFile, 'utf-8');
      const parsed = JSON.parse(raw) as PersistedLocationTicketCache;
      if (
        !parsed ||
        parsed.schema !== TICKET_DISK_CACHE_SCHEMA_VERSION ||
        parsed.esedreVersion !== CURRENT_ESEDRE_VERSION ||
        !parsed.entries ||
        typeof parsed.entries !== 'object'
      ) {
        return;
      }

      const mPath = this.getMilestonesPath(loc);
      const mStat = fs.statSync(mPath, { throwIfNoEntry: false });
      const diskMtime = mStat ? mStat.mtimeMs : undefined;
      const diskSize = mStat ? mStat.size : undefined;
      if (parsed.milestonesMtimeMs !== diskMtime || parsed.milestonesSize !== diskSize) {
        return;
      }

      for (const [folderName, entry] of Object.entries(parsed.entries)) {
        if (!entry || !entry.ticket || !entry.stats) continue;
        const resolvedTicketDir = path.resolve(resolvedDir, folderName);
        if (this.ticketMemoryCache.has(resolvedTicketDir)) continue;
        if (this.isPrewarming && this.dirtyDirsDuringPrewarm.has(resolvedTicketDir)) continue;

        let effectiveLoc = loc;
        if (loc.isSharedDir) {
          let found: ResolvedProjectLocation | undefined;
          const tMeta = entry.ticket.meta;
          if (idToDescriptor && codeToDescriptor) {
            const desc =
              (tMeta.projectId !== undefined ? idToDescriptor.get(tMeta.projectId) : undefined) ||
              (tMeta.project ? codeToDescriptor.get(tMeta.project.toLowerCase()) : undefined);
            if (desc) {
              found = locations.find((l) => l.project.code.toLowerCase() === desc.code.toLowerCase());
            }
          } else {
            found = locations.find(
              (l) =>
                (tMeta.projectId !== undefined && l.project.id === tMeta.projectId) ||
                (tMeta.project && l.project.code.toLowerCase() === tMeta.project.toLowerCase())
            );
          }
          if (found) effectiveLoc = found;
        }

        const hydratedTicket: EsedreTicket = {
          ...entry.ticket,
          links: [],
          isBlocked: false,
          projectDescriptor: effectiveLoc.project,
        };
        const seqBase = (this.dirMutationSeq.get(resolvedTicketDir) ?? 0) + this.globalInvalidationSeq;
        this.ticketMemoryCache.set(resolvedTicketDir, {
          ticket: hydratedTicket,
          stats: entry.stats,
          mutationSeq: seqBase,
          searchText: typeof entry.searchText === 'string' ? entry.searchText : buildTicketSearchText(hydratedTicket),
        });
      }
    } catch {}
  }

  private flushDirtyDiskCaches(locations: ResolvedProjectLocation[]): void {
    if (this.dirtyDiskCacheDirs.size === 0) return;
    const dirtySnapshot = Array.from(this.dirtyDiskCacheDirs);
    this.dirtyDiskCacheDirs.clear();

    for (const dirtyDir of dirtySnapshot) {
      if (!this.loadedDiskCacheDirs.has(dirtyDir)) continue;
      const loc = locations.find((l) => path.resolve(l.ticketsDir) === dirtyDir);
      if (!loc) continue;

      try {
        const prefix = dirtyDir + path.sep;
        const entries: Record<string, PersistedDiskCacheEntry> = {};
        for (const [cachedPath, record] of this.ticketMemoryCache.entries()) {
          if (!cachedPath.startsWith(prefix)) continue;
          const folderName = path.basename(cachedPath);
          const {
            projectDescriptor: _projectDescriptor,
            links: _links,
            isBlocked: _isBlocked,
            ...leanTicket
          } = record.ticket;
          entries[folderName] = {
            stats: record.stats,
            ticket: leanTicket,
            searchText: record.searchText,
          };
        }

        const mPath = this.getMilestonesPath(loc);
        const mStat = fs.statSync(mPath, { throwIfNoEntry: false });
        const payload: PersistedLocationTicketCache = {
          schema: TICKET_DISK_CACHE_SCHEMA_VERSION,
          esedreVersion: CURRENT_ESEDRE_VERSION,
          ticketsDir: dirtyDir,
          ...(mStat ? { milestonesMtimeMs: mStat.mtimeMs, milestonesSize: mStat.size } : {}),
          updatedAt: new Date().toISOString(),
          entries,
        };
        writeSafeFile(this.getDiskCacheFilePath(loc), JSON.stringify(payload) + '\n');
      } catch {}
    }
  }

  public invalidateMilestoneCache(loc?: ResolvedProjectLocation): void {
    this.cacheGeneration++;
    if (loc) {
      const mPath = path.resolve(this.getMilestonesPath(loc));
      this.milestoneMemoryCache.delete(mPath);
    } else {
      this.milestoneMemoryCache.clear();
    }
  }

  public ensureTicketWatchers(): void {
    let locations: ResolvedProjectLocation[] = [];
    try {
      locations = this.resolveProjectLocations();
    } catch {
      return;
    }

    for (const loc of locations) {
      if (!loc.ticketsDir || !fs.existsSync(loc.ticketsDir)) continue;
      const resolvedTicketsDir = path.resolve(loc.ticketsDir);
      if (this.activeWatchers.has(resolvedTicketsDir)) continue;

      const onFsEvent = (_eventType: string, filename: string | Buffer | null) => {
        if (!filename) {
          this.invalidateTicketCache();
          return;
        }
        const rel = String(filename).trim();
        const firstSeg = rel.split(/[\\/]/)[0];
        if (firstSeg && /^\d+$/.test(firstSeg)) {
          this.invalidateTicketCache(path.join(resolvedTicketsDir, firstSeg));
        } else {
          this.invalidateTicketCache();
        }
      };

      try {
        const watcher = fs.watch(resolvedTicketsDir, { persistent: false, recursive: true }, onFsEvent);
        watcher.on('error', () => {
          try { watcher.close(); } catch {}
          this.activeWatchers.delete(resolvedTicketsDir);
        });
        if (typeof (watcher as any).unref === 'function') {
          (watcher as any).unref();
        }
        this.activeWatchers.set(resolvedTicketsDir, watcher);
      } catch {
        try {
          const fallbackWatcher = fs.watch(resolvedTicketsDir, { persistent: false }, onFsEvent);
          fallbackWatcher.on('error', () => {
            try { fallbackWatcher.close(); } catch {}
            this.activeWatchers.delete(resolvedTicketsDir);
          });
          if (typeof (fallbackWatcher as any).unref === 'function') {
            (fallbackWatcher as any).unref();
          }
          this.activeWatchers.set(resolvedTicketsDir, fallbackWatcher);
          const attachSubWatchers = (invalidateNew = false) => {
            try {
              for (const ent of fs.readdirSync(resolvedTicketsDir, { withFileTypes: true })) {
                if (!ent.isDirectory()) continue;
                const subDir = path.join(resolvedTicketsDir, ent.name);
                if (this.activeWatchers.has(subDir)) continue;
                try {
                  const sw = fs.watch(subDir, { persistent: false }, () => this.invalidateTicketCache(subDir));
                  sw.on('error', () => {
                    try { sw.close(); } catch {}
                    this.activeWatchers.delete(subDir);
                  });
                  if (typeof (sw as any).unref === 'function') {
                    (sw as any).unref();
                  }
                  this.activeWatchers.set(subDir, sw);
                  if (invalidateNew) {
                    this.invalidateTicketCache(subDir);
                  }
                } catch {}
              }
            } catch {}
          };
          attachSubWatchers(false);
          fallbackWatcher.on('change', () => attachSubWatchers(true));
        } catch {}
      }
    }
  }

  public closeWatchers(): void {
    this.prewarmAborted = true;
    for (const watcher of this.activeWatchers.values()) {
      try {
        watcher.close();
      } catch {}
    }
    this.activeWatchers.clear();
  }

  public async prewarmCache(options?: {
    chunkSize?: number;
    onChunkYield?: (processedCount: number, totalCount: number) => void | Promise<void>;
  }): Promise<void> {
    this.prewarmAborted = false;
    const chunkSize = Math.max(1, options?.chunkSize ?? 25);
    this.ensureTicketWatchers();

    let locations: ResolvedProjectLocation[] = [];
    try {
      locations = this.resolveProjectLocations();
    } catch {
      return;
    }

    const codeToDescriptor = new Map<string, ProjectDescriptor>();
    const idToDescriptor = new Map<number | string, ProjectDescriptor>();
    for (const l of locations) {
      codeToDescriptor.set(l.project.code.toLowerCase(), l.project);
      if (l.project.id !== undefined) {
        idToDescriptor.set(l.project.id, l.project);
        idToDescriptor.set(String(l.project.id), l.project);
      }
    }

    const workItems: Array<{ ticketDir: string; num: number; loc: ResolvedProjectLocation }> = [];
    const processedSharedTickets = new Set<string>();

    for (const loc of locations) {
      if (!fs.existsSync(loc.ticketsDir)) continue;
      this.ensureLocationDiskCacheLoaded(loc, locations, codeToDescriptor, idToDescriptor);
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(loc.ticketsDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const num = parseInt(entry.name, 10);
        if (isNaN(num)) continue;
        if (loc.isSharedDir) {
          const key = `${loc.ticketsDir}:${entry.name}`;
          if (processedSharedTickets.has(key)) continue;
          processedSharedTickets.add(key);
        }
        workItems.push({
          ticketDir: path.join(loc.ticketsDir, entry.name),
          num,
          loc,
        });
      }
    }

    this.isPrewarming = true;
    this.dirtyDirsDuringPrewarm.clear();
    const genAtStart = this.cacheGeneration;

    try {
      for (let i = 0; i < workItems.length; i++) {
        if (this.prewarmAborted) return;
        const item = workItems[i];
        this.readTicketFromDir(
          item.ticketDir,
          item.num,
          item.loc,
          locations,
          codeToDescriptor,
          idToDescriptor
        );

        if ((i + 1) % chunkSize === 0 && i + 1 < workItems.length) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          if (this.prewarmAborted) return;
          if (options?.onChunkYield) {
            await options.onChunkYield(i + 1, workItems.length);
          }
        }
      }

      if (this.prewarmAborted) return;

      // Re-validate any tickets dirtied or created during yielded pre-warming
      if (this.dirtyDirsDuringPrewarm.size > 0 || this.cacheGeneration !== genAtStart) {
        const dirtySnapshot = Array.from(this.dirtyDirsDuringPrewarm);
        this.dirtyDirsDuringPrewarm.clear();
        for (const dirtyDir of dirtySnapshot) {
          if (this.prewarmAborted) return;
          const num = parseInt(path.basename(dirtyDir), 10);
          if (isNaN(num)) continue;
          const parentTicketsDir = path.dirname(dirtyDir);
          const matchingLoc = locations.find(
            (l) => path.resolve(l.ticketsDir) === path.resolve(parentTicketsDir)
          );
          if (matchingLoc) {
            this.readTicketFromDir(
              dirtyDir,
              num,
              matchingLoc,
              locations,
              codeToDescriptor,
              idToDescriptor
            );
          }
        }
      }
      this.flushDirtyDiskCaches(locations);
    } finally {
      this.isPrewarming = false;
      this.dirtyDirsDuringPrewarm.clear();
    }
  }

  public getDuplicateProjectWarnings(): DuplicateProjectWarning[] {
    this.resolveProjectLocations();
    return [...this.duplicateProjectWarnings];
  }

  public getProjectRepoRoot(projectCode: string): string | undefined {
    if (!projectCode) return undefined;
    const normCode = projectCode.trim().toLowerCase();

    // 1. Check local config.projects
    if (this.config.projects && typeof this.config.projects === 'object') {
      for (const [key, rawPath] of Object.entries(this.config.projects)) {
        if (key.trim().toLowerCase() === normCode && typeof rawPath === 'string') {
          const expanded = expandHome(rawPath);
          const resolved = path.isAbsolute(expanded)
            ? path.resolve(expanded)
            : path.resolve(this.workspaceRoot, expanded);
          if (fs.existsSync(resolved)) {
            return resolved;
          }
        }
      }
    }

    // 2. Active workspace matching configured projectCode (supports worktrees and isolated test repos)
    if (
      this.config.projectCode &&
      this.config.projectCode.trim().toLowerCase() === normCode &&
      fs.existsSync(this.workspaceRoot)
    ) {
      return this.workspaceRoot;
    }

    // 3. Check resolved project locations
    const locations = this.resolveProjectLocations();
    const loc = locations.find((l) => l.project.code.trim().toLowerCase() === normCode);
    if (loc) {
      if (loc.projectDir && fs.existsSync(loc.projectDir)) {
        return loc.projectDir;
      }
      if (loc.sourceType === 'in-repo') {
        return this.workspaceRoot;
      }
      if (loc.sourceType === 'federated') {
        const pDir = path.resolve(loc.ticketsDir, '..');
        const candidate = path.basename(pDir) === '.esedre' ? path.resolve(pDir, '..') : pDir;
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }

    // 4. Check global config.projects (~/.esedre/config.json)
    try {
      const globalConfig = readGlobalConfig();
      if (globalConfig?.projects && typeof globalConfig.projects === 'object') {
        for (const [key, rawPath] of Object.entries(globalConfig.projects)) {
          if (key.trim().toLowerCase() === normCode && typeof rawPath === 'string') {
            const resolved = path.resolve(expandHome(rawPath));
            if (fs.existsSync(resolved)) {
              return resolved;
            }
          }
        }
      }
    } catch {}

    return undefined;
  }

  private resolveEffectiveRepoContext(loc: ResolvedProjectLocation): {
    repoDir?: string;
    repoUrl?: string;
  } {
    const repoDir = this.getProjectRepoRoot(loc.project.code);
    const repoUrl = normalizeRepoWebUrl(loc.project.repoUrl) || detectGitRepoWebUrl(repoDir);
    return { repoDir, repoUrl };
  }

  public getWorkspaceRoot(): string {
    return this.workspaceRoot;
  }

  constructor(workspaceRoot?: string, config?: EsedreConfig) {
    this.workspaceRoot = workspaceRoot || this.resolveWorkspaceRoot();
    if (config) {
      this.config = config;
      this.initialExplicitConfig = { ...config };
      this.isConfigExplicit = true;
      this.lastConfigCheck = Date.now();
    } else {
      this.config = {};
      this.refreshConfig();
    }
    globalGitSyncCoordinator.registerWeakHubUpdateListener(this, (adapter, updatedHubDir) => {
      adapter.handleExternalHubWorkingTreeUpdate(updatedHubDir);
    });
  }

  public refreshConfig(): void {
    if (this.isConfigExplicit) {
      try {
        const discovered = findEsedreConfig(this.workspaceRoot);
        if (discovered.config && Object.keys(discovered.config).length > 0) {
          this.config = {
            ...this.config,
            ...discovered.config,
          };
        }
      } catch {}
      this.lastConfigCheck = Date.now();
      return;
    }
    try {
      const discovered = findEsedreConfig(this.workspaceRoot);
      this.config = discovered.config || {};
    } catch {
      this.config = {};
    }
    this.lastConfigCheck = Date.now();
  }

  public ensureFreshConfig(): void {
    if (this.isConfigExplicit && this.config.allowedProjects?.includes('*')) {
      if (Date.now() - this.lastConfigCheck > this.configTtlMs) {
        try {
          const discovered = findEsedreConfig(this.workspaceRoot, { fallbackToGlobal: true });
          this.config = {
            ...(this.initialExplicitConfig || {}),
            ...discovered.config,
            allowedProjects: ['*'],
          };
        } catch {}
        this.lastConfigCheck = Date.now();
      }
      return;
    }

    if (!this.isConfigExplicit && Date.now() - this.lastConfigCheck > this.configTtlMs) {
      this.refreshConfig();
    }
  }

  private resolveWorkspaceRoot(): string {
    let current = process.cwd();
    while (current !== path.dirname(current)) {
      const candidateConfig = path.join(current, '.esedre', 'esedre.json');
      const candidateRootConfig = path.join(current, 'esedre.json');
      const candidateTickets = path.join(current, 'src', 'data', 'planning', 'tickets');
      const candidateProjectsDir = path.join(current, 'src', 'data', 'planning', 'projects', 'projects.json');
      const candidateProjects = path.join(current, 'src', 'data', 'planning', 'projects.json');
      if (
        fs.existsSync(candidateConfig) ||
        fs.existsSync(candidateRootConfig) ||
        fs.existsSync(candidateTickets) ||
        fs.existsSync(candidateProjectsDir) ||
        fs.existsSync(candidateProjects)
      ) {
        return current;
      }
      current = path.dirname(current);
    }
    return process.cwd();
  }

  public resolveProjectLocations(): ResolvedProjectLocation[] {
    this.ensureFreshConfig();
    const locations: ResolvedProjectLocation[] = [];
    const seenCodes = new Set<string>();
    const codeToSource = new Map<string, string>();
    this.duplicateProjectWarnings = [];

    // 1. Hub Directories from config.dataDir or auto-detected in-workspace hub
    const rawDataDirs = Array.isArray(this.config.dataDir)
      ? [...this.config.dataDir]
      : (this.config.dataDir ? [this.config.dataDir] : []);

    // Auto-detect if workspaceRoot or subfolder is itself a multi-project hub
    if (rawDataDirs.length === 0) {
      const candidateHubDirs = [
        this.workspaceRoot,
        path.join(this.workspaceRoot, 'data'),
        path.join(this.workspaceRoot, '.esedre'),
      ];
      for (const cand of candidateHubDirs) {
        const pSub = path.join(cand, 'projects');
        if (fs.existsSync(pSub)) {
          try {
            if (fs.statSync(pSub).isDirectory()) {
              rawDataDirs.push(cand);
              break;
            }
          } catch {}
        }
      }
    }

    for (const dDir of rawDataDirs) {
      const resolvedHub = path.resolve(this.workspaceRoot, expandHome(dDir));
      if (!fs.existsSync(resolvedHub)) continue;

      const projectsSubDir = path.join(resolvedHub, 'projects');
      if (fs.existsSync(projectsSubDir)) {
        let entries: fs.Dirent[] = [];
        try {
          entries = fs.readdirSync(projectsSubDir, { withFileTypes: true });
        } catch {}

        for (const ent of entries) {
          if (!ent.isDirectory()) continue;
          const projectDir = path.join(projectsSubDir, ent.name);
          const projectTicketsDir = path.join(projectDir, 'tickets');

          let desc: ProjectDescriptor | undefined;
          const pJsonPath = path.join(projectDir, 'project.json');
          if (fs.existsSync(pJsonPath)) {
            try {
              desc = JSON.parse(fs.readFileSync(pJsonPath, 'utf-8'));
            } catch {}
          }

          if (!desc) {
            const hubProjectsFile = path.join(resolvedHub, 'projects.json');
            const subHubProjectsFile = path.join(projectsSubDir, 'projects.json');
            for (const f of [hubProjectsFile, subHubProjectsFile]) {
              if (fs.existsSync(f)) {
                try {
                  const hubProjs: ProjectDescriptor[] = JSON.parse(fs.readFileSync(f, 'utf-8'));
                  desc = hubProjs.find(
                    (p) => p.code.toLowerCase() === ent.name.toLowerCase()
                  );
                  if (desc) break;
                } catch {}
              }
            }
          }

          if (!desc) {
            desc = {
              id: locations.length + 1,
              code: ent.name,
              name: ent.name,
              description: `${ent.name} project`,
            };
          }

          const codeKey = desc.code.toLowerCase();
          const sourceName = resolvedHub;
          if (!seenCodes.has(codeKey)) {
            seenCodes.add(codeKey);
            codeToSource.set(codeKey, sourceName);
            locations.push({
              project: desc,
              ticketsDir: projectTicketsDir,
              sourceType: 'hub',
              hubDir: resolvedHub,
            });
          } else {
            const firstSource = codeToSource.get(codeKey) || 'configured location';
            if (firstSource.toLowerCase() !== sourceName.toLowerCase()) {
              if (!this.duplicateProjectWarnings.some((w) => w.code.toLowerCase() === codeKey && w.duplicateHub.toLowerCase() === sourceName.toLowerCase())) {
                this.duplicateProjectWarnings.push({
                  code: desc.code,
                  firstHub: firstSource,
                  duplicateHub: sourceName,
                });
              }
            }
          }
        }
      } else {
        // Direct flat tickets in hub
        const flatTicketsDir = path.join(resolvedHub, 'tickets');
        const actualTicketsDir = fs.existsSync(flatTicketsDir) ? flatTicketsDir : resolvedHub;

        let descs: ProjectDescriptor[] = [];
        const pJsonCandidates = [
          path.join(resolvedHub, 'projects.json'),
          path.join(resolvedHub, 'project.json'),
        ];
        for (const cand of pJsonCandidates) {
          if (fs.existsSync(cand)) {
            try {
              const parsed = JSON.parse(fs.readFileSync(cand, 'utf-8'));
              descs = Array.isArray(parsed) ? parsed : [parsed];
              break;
            } catch {}
          }
        }
        if (descs.length === 0) {
          const pCode = this.config.projectCode || 'CORE';
          descs = [{
            id: 1,
            code: pCode,
            name: pCode,
            description: `${pCode} project`,
          }];
        }

        const isShared = descs.length > 1;
        for (const desc of descs) {
          const codeKey = desc.code.toLowerCase();
          const sourceName = resolvedHub;
          if (!seenCodes.has(codeKey)) {
            seenCodes.add(codeKey);
            codeToSource.set(codeKey, sourceName);
            locations.push({
              project: desc,
              ticketsDir: actualTicketsDir,
              sourceType: 'hub',
              hubDir: resolvedHub,
              isSharedDir: isShared,
            });
          } else {
            const firstSource = codeToSource.get(codeKey) || 'configured location';
            if (firstSource.toLowerCase() !== sourceName.toLowerCase()) {
              if (!this.duplicateProjectWarnings.some((w) => w.code.toLowerCase() === codeKey && w.duplicateHub.toLowerCase() === sourceName.toLowerCase())) {
                this.duplicateProjectWarnings.push({
                  code: desc.code,
                  firstHub: firstSource,
                  duplicateHub: sourceName,
                });
              }
            }
          }
        }
      }
    }

    // 2. Federated Projects from config.projects
    if (this.config.projects && typeof this.config.projects === 'object') {
      for (const [code, rawPath] of Object.entries(this.config.projects)) {
        const projectDir = path.resolve(this.workspaceRoot, expandHome(rawPath));
        if (!fs.existsSync(projectDir)) continue;

        let actualTicketsDir = path.join(projectDir, 'tickets');
        if (fs.existsSync(path.join(projectDir, '.esedre', 'tickets'))) {
          actualTicketsDir = path.join(projectDir, '.esedre', 'tickets');
        } else if (fs.existsSync(path.join(projectDir, 'tickets'))) {
          actualTicketsDir = path.join(projectDir, 'tickets');
        } else if (fs.existsSync(path.join(projectDir, 'src', 'data', 'planning', 'tickets'))) {
          actualTicketsDir = path.join(projectDir, 'src', 'data', 'planning', 'tickets');
        }

        let desc: ProjectDescriptor | undefined;
        const pJsonCandidates = [
          path.join(projectDir, '.esedre', 'project.json'),
          path.join(projectDir, 'project.json'),
        ];
        for (const cand of pJsonCandidates) {
          if (fs.existsSync(cand)) {
            try {
              desc = JSON.parse(fs.readFileSync(cand, 'utf-8'));
              break;
            } catch {}
          }
        }

        if (!desc) {
          desc = {
            id: locations.length + 1,
            code,
            name: code,
            description: `${code} project`,
          };
        }

        const codeKey = desc.code.toLowerCase();
        const cfgCodeKey = code.trim().toLowerCase();
        const sourceName = projectDir;
        if (!seenCodes.has(codeKey) && !seenCodes.has(cfgCodeKey)) {
          seenCodes.add(codeKey);
          codeToSource.set(codeKey, sourceName);
          locations.push({
            project: desc,
            ticketsDir: actualTicketsDir,
            sourceType: 'federated',
            projectDir,
          });
        } else {
          const existingLoc = locations.find(
            (l) => l.project.code.toLowerCase() === codeKey || l.project.code.toLowerCase() === cfgCodeKey
          );
          if (existingLoc && existingLoc.sourceType === 'hub') {
            existingLoc.projectDir = projectDir;
            continue;
          }
          const firstSource = codeToSource.get(codeKey) || codeToSource.get(cfgCodeKey) || 'configured location';
          if (firstSource.toLowerCase() !== sourceName.toLowerCase()) {
            if (!this.duplicateProjectWarnings.some((w) => w.code.toLowerCase() === codeKey && w.duplicateHub.toLowerCase() === sourceName.toLowerCase())) {
              this.duplicateProjectWarnings.push({
                code: desc.code,
                firstHub: firstSource,
                duplicateHub: sourceName,
              });
            }
          }
        }
      }
    }

    // 3. Standalone In-Repo fallback if no hubs and no federated projects were found
    if (locations.length === 0) {
      const candidateDirs = [
        path.join(this.workspaceRoot, '.esedre', 'tickets'),
        path.join(this.workspaceRoot, 'tickets'),
        path.join(this.workspaceRoot, 'src', 'data', 'planning', 'tickets'),
      ];

      const existingDirs = candidateDirs.filter((d) => fs.existsSync(d));
      const foundTicketsDir =
        existingDirs.find((d) => {
          try {
            return fs.readdirSync(d).length > 0;
          } catch {
            return false;
          }
        }) || existingDirs[0] || path.join(this.workspaceRoot, '.esedre', 'tickets');

      let descs: ProjectDescriptor[] = [];
      const pJsonCandidates = [
        path.join(this.workspaceRoot, '.esedre', 'projects.json'),
        path.join(this.workspaceRoot, '.esedre', 'project.json'),
        path.join(this.workspaceRoot, 'projects.json'),
        path.join(this.workspaceRoot, 'project.json'),
        path.join(this.workspaceRoot, 'src', 'data', 'planning', 'projects', 'projects.json'),
        path.join(this.workspaceRoot, 'src', 'data', 'planning', 'projects.json'),
      ];
      for (const cand of pJsonCandidates) {
        if (fs.existsSync(cand)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(cand, 'utf-8'));
            descs = Array.isArray(parsed) ? parsed : [parsed];
            break;
          } catch {}
        }
      }

      if (descs.length === 0) {
        if (this.config.projectCode) {
          const pName = this.config.projectName || this.config.projectCode;
          descs = [{
            id: 1,
            code: this.config.projectCode,
            name: pName,
            description: `${pName} project`,
          }];
        } else {
          return locations;
        }
      }

      const isShared = descs.length > 1;
      for (const desc of descs) {
        const codeKey = desc.code.toLowerCase();
        if (!seenCodes.has(codeKey)) {
          seenCodes.add(codeKey);
          locations.push({
            project: desc,
            ticketsDir: foundTicketsDir,
            sourceType: 'in-repo',
            projectDir: this.workspaceRoot,
            isSharedDir: isShared,
          });
        }
      }
    }

    return locations;
  }

  public async getProjects(): Promise<ProjectDescriptor[]> {
    return this.resolveProjectLocations().map((l) => l.project);
  }

  public async registerProject(input: RegisterProjectInput): Promise<ProjectDescriptor> {
    const rawCode = input.code.trim();
    const cleanCode = rawCode;
    const cleanName = input.name?.trim() || cleanCode;
    const cleanDesc = input.description?.trim() || `${cleanName} project`;
    const cleanLower = cleanCode.toLowerCase();
    let cleanRepoUrl: string | undefined;
    if (input.repoUrl !== undefined && !isClearSentinel(input.repoUrl)) {
      cleanRepoUrl = normalizeRepoWebUrl(input.repoUrl);
      if (!cleanRepoUrl) {
        throw new Error(`Invalid repository URL "${input.repoUrl}". Expected an HTTPS or SSH Git repository URL.`);
      }
    }

    const colors = input.colors || {
      badge: 'border-cyan-500/30 bg-cyan-500/10 text-cyan-300',
      dot: 'bg-cyan-400',
      border: 'border-cyan-500/40',
    };

    // 1. Check if dataDir hub is configured or in-workspace hub auto-detected
    const rawDataDirs = Array.isArray(this.config.dataDir)
      ? [...this.config.dataDir]
      : (this.config.dataDir ? [this.config.dataDir] : []);

    if (rawDataDirs.length === 0) {
      const candidateHubDirs = [
        this.workspaceRoot,
        path.join(this.workspaceRoot, 'data'),
        path.join(this.workspaceRoot, '.esedre'),
      ];
      for (const cand of candidateHubDirs) {
        const pSub = path.join(cand, 'projects');
        if (fs.existsSync(pSub)) {
          try {
            if (fs.statSync(pSub).isDirectory()) {
              rawDataDirs.push(cand);
              break;
            }
          } catch {}
        }
      }
    }

    const existingHubs: string[] = [];
    for (const dDir of rawDataDirs) {
      const resolved = path.resolve(this.workspaceRoot, expandHome(dDir));
      if (fs.existsSync(resolved) && !existingHubs.includes(resolved)) {
        existingHubs.push(resolved);
      }
    }

    let targetHub: string | null = null;
    if (input.hub) {
      const targetQuery = input.hub.trim().normalize('NFC');
      const resolvedQuery = path.resolve(this.workspaceRoot, expandHome(targetQuery)).toLowerCase();
      const isPathLike = targetQuery.includes('/') || targetQuery.includes('\\');
      const basenameMatches = existingHubs.filter(
        (h) => path.basename(h).normalize('NFC').toLowerCase() === targetQuery.toLowerCase()
      );

      if (!isPathLike && basenameMatches.length > 1) {
        const list = basenameMatches.map((h) => `  • ${h}`).join('\n');
        throw new Error(
          `Hub name collision: Multiple configured data hubs share basename "${targetQuery}". Please specify by unambiguous path:\n${list}`
        );
      } else if (basenameMatches.length === 1 && !isPathLike) {
        targetHub = basenameMatches[0];
      } else {
        const queryAbs = path.resolve(this.workspaceRoot, expandHome(targetQuery));
        const exactPathMatch = existingHubs.find((h) => h.normalize('NFC').toLowerCase() === resolvedQuery || (isPathInside(h, queryAbs) && isPathInside(queryAbs, h)));
        if (exactPathMatch) {
          targetHub = exactPathMatch;
        } else if (basenameMatches.length === 1) {
          targetHub = basenameMatches[0];
        } else {
          const directHubPath = path.resolve(this.workspaceRoot, expandHome(targetQuery));
          if (
            fs.existsSync(directHubPath) &&
            (fs.existsSync(path.join(directHubPath, 'projects')) || fs.existsSync(path.join(directHubPath, 'projects.json')))
          ) {
            targetHub = directHubPath;
          } else {
            const available = existingHubs.map((h) => `${path.basename(h)} (${h})`).join(', ');
            throw new Error(
              `Hub "${targetQuery}" not found. Configured data hubs: ${available || '(none)'}`
            );
          }
        }
      }
    } else {
      if (existingHubs.length === 1) {
        targetHub = existingHubs[0];
      } else if (existingHubs.length > 1) {
        const basenames = existingHubs.map((h) => path.basename(h));
        const hasCollision = new Set(basenames.map((b) => b.toLowerCase())).size < basenames.length;
        const formattedList = existingHubs.map((h) => `  • ${path.basename(h)} (${h})`).join('\n');
        throw new Error(
          `Multiple data hubs configured. Please specify --hub <name${hasCollision ? '|path' : ''}>:\n${formattedList}`
        );
      }
    }

    if (targetHub) {
      const resolvedTargetHub = targetHub;
      return withHubWorkingTreeLock(resolvedTargetHub, async () => {
        const normalizedTargetHub = path.resolve(resolvedTargetHub).toLowerCase();
        const existingLocations = this.resolveProjectLocations();
        const existingConflict = existingLocations.find((l) => {
          if (l.project.code.toLowerCase() !== cleanLower) return false;
          if (l.sourceType === 'hub' && l.hubDir) {
            return path.resolve(l.hubDir).toLowerCase() !== normalizedTargetHub;
          }
          return false;
        });
        if (existingConflict && existingConflict.hubDir) {
          const conflictLoc = path.basename(existingConflict.hubDir);
          throw new Error(
            `Project code "${cleanCode}" already exists in another data hub (${conflictLoc}). Duplicate project codes across hubs are not supported.`
          );
        }

        const hubProjectsDir = path.join(resolvedTargetHub, 'projects');
        let resolvedDirName = cleanCode;

        // Case-remembering directory resolution: match existing directory case-insensitively
        if (fs.existsSync(hubProjectsDir)) {
          try {
            const entries = fs.readdirSync(hubProjectsDir, { withFileTypes: true });
            const matchedDir = entries.find(
              (e) => e.isDirectory() && e.name.toLowerCase() === cleanLower
            );
            if (matchedDir) {
              resolvedDirName = matchedDir.name;
            }
          } catch {}
        }

        const projectDir = path.join(hubProjectsDir, resolvedDirName);
        const ticketsDir = path.join(projectDir, 'tickets');
        if (!fs.existsSync(ticketsDir)) {
          fs.mkdirSync(ticketsDir, { recursive: true });
        }

        const pJsonPath = path.join(projectDir, 'project.json');
        let existingPJson: any = null;
        if (fs.existsSync(pJsonPath)) {
          try { existingPJson = JSON.parse(fs.readFileSync(pJsonPath, 'utf-8')); } catch {}
        }

        // Case-remembering code resolution: preserve original code casing if project already exists
        const resolvedCode = existingPJson?.code || resolvedDirName || cleanCode;

        const existingProjects = await this.getProjects();
        const maxId = existingProjects.reduce((max, p) => Math.max(max, p.id || 0), 0);
        const id = existingPJson?.id || (maxId + 1);
        const projectDesc: ProjectDescriptor = {
          id,
          code: resolvedCode,
          name: cleanName,
          description: cleanDesc,
          ...(cleanRepoUrl || existingPJson?.repoUrl ? { repoUrl: cleanRepoUrl || existingPJson?.repoUrl } : {}),
          colors,
          ...(existingPJson ? (existingPJson.schemaVersion ? { schemaVersion: existingPJson.schemaVersion } : {}) : { schemaVersion: CURRENT_DATA_VERSION }),
          ...(existingPJson ? (existingPJson.esedreVersion ? { esedreVersion: existingPJson.esedreVersion } : {}) : { esedreVersion: CURRENT_ESEDRE_VERSION }),
          ...(existingPJson?.pinSchemaVersion !== undefined ? { pinSchemaVersion: existingPJson.pinSchemaVersion } : {}),
        };

        writeSafeFile(pJsonPath, JSON.stringify(projectDesc, null, 2) + '\n');

        const hubProjectsFile = path.join(resolvedTargetHub, 'projects.json');
        if (fs.existsSync(hubProjectsFile)) {
          try {
            const arr: ProjectDescriptor[] = JSON.parse(fs.readFileSync(hubProjectsFile, 'utf-8'));
            const idx = arr.findIndex((p) => p.code.toLowerCase() === cleanLower);
            if (idx >= 0) {
              arr[idx] = projectDesc;
            } else {
              arr.push(projectDesc);
            }
            writeSafeFile(hubProjectsFile, JSON.stringify(arr, null, 2) + '\n');
          } catch {}
        }

        globalGitSyncCoordinator.enqueueMutation(
          {
            hubDir: resolvedTargetHub,
            action: 'update-project',
            project: resolvedCode,
            title: cleanName,
            timestamp: new Date().toISOString(),
          },
          this.getEffectiveSyncConfig()
        );

        return projectDesc;
      });
    }

    // 2. Standalone in-repo topology
    const esedreDir = path.join(this.workspaceRoot, '.esedre');
    const ticketsDir = path.join(esedreDir, 'tickets');
    if (!fs.existsSync(ticketsDir)) {
      fs.mkdirSync(ticketsDir, { recursive: true });
    }

    const pJsonPath = path.join(esedreDir, 'project.json');
    let existingPJson: any = null;
    if (fs.existsSync(pJsonPath)) {
      try { existingPJson = JSON.parse(fs.readFileSync(pJsonPath, 'utf-8')); } catch {}
    }

    const resolvedCode = (existingPJson?.code && existingPJson.code.toLowerCase() === cleanLower)
      ? existingPJson.code
      : cleanCode;

    const id = existingPJson?.id || 1;
    const projectDesc: ProjectDescriptor = {
      id,
      code: resolvedCode,
      name: cleanName,
      description: cleanDesc,
      ...(cleanRepoUrl || existingPJson?.repoUrl ? { repoUrl: cleanRepoUrl || existingPJson?.repoUrl } : {}),
      colors,
      ...(existingPJson ? (existingPJson.schemaVersion ? { schemaVersion: existingPJson.schemaVersion } : {}) : { schemaVersion: CURRENT_DATA_VERSION }),
      ...(existingPJson ? (existingPJson.esedreVersion ? { esedreVersion: existingPJson.esedreVersion } : {}) : { esedreVersion: CURRENT_ESEDRE_VERSION }),
      ...(existingPJson?.pinSchemaVersion !== undefined ? { pinSchemaVersion: existingPJson.pinSchemaVersion } : {}),

    };

    writeSafeFile(pJsonPath, JSON.stringify(projectDesc, null, 2) + '\n');

    const projectsJsonPath = path.join(esedreDir, 'projects.json');
    if (fs.existsSync(projectsJsonPath)) {
      try {
        const arr: ProjectDescriptor[] = JSON.parse(fs.readFileSync(projectsJsonPath, 'utf-8'));
        const idx = arr.findIndex((p) => p.code.toLowerCase() === cleanLower);
        if (idx >= 0) {
          arr[idx] = projectDesc;
        } else {
          arr.push(projectDesc);
        }
        writeSafeFile(projectsJsonPath, JSON.stringify(arr, null, 2) + '\n');
      } catch {}
    }

    return projectDesc;
  }

  public async updateProject(input: UpdateProjectInput): Promise<ProjectDescriptor> {
    const cleanCode = input.code.trim();
    const cleanLower = cleanCode.toLowerCase();

    if (input.name !== undefined) {
      const nameVal = validateProjectName(input.name);
      if (!nameVal.valid) {
        throw new Error(nameVal.error);
      }
    }

    const locations = this.resolveProjectLocations();
    const loc = locations.find((l) => l.project.code.toLowerCase() === cleanLower);
    if (!loc) {
      throw new Error(`Project "${cleanCode}" not found`);
    }

    assertProjectCompatible(loc.project, { operation: 'write' });

    const shouldClearRepoUrl = input.repoUrl !== undefined && isClearSentinel(input.repoUrl);
    let normalizedRepoUrl: string | undefined;
    if (input.repoUrl !== undefined && !shouldClearRepoUrl) {
      normalizedRepoUrl = normalizeRepoWebUrl(input.repoUrl);
      if (!normalizedRepoUrl) {
        throw new Error(
          `Invalid repository URL "${input.repoUrl}". Expected an HTTPS or SSH Git repository URL (or "none" to clear).`
        );
      }
    }

    return this.withLocationsLock([loc], async () => {
      const updatedDesc: ProjectDescriptor = {
        ...loc.project,
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description.trim() } : {}),
        ...(normalizedRepoUrl !== undefined ? { repoUrl: normalizedRepoUrl } : {}),
        ...(input.colors !== undefined ? { colors: input.colors } : {}),
        ...(input.techStack !== undefined ? { techStack: input.techStack } : {}),
        ...(input.groundingRules !== undefined ? { groundingRules: input.groundingRules } : {}),
        ...(input.guidelinesRef !== undefined ? { guidelinesRef: input.guidelinesRef } : {}),
      };
      if (shouldClearRepoUrl) {
        delete updatedDesc.repoUrl;
      }

      if (loc.sourceType === 'hub' && loc.hubDir) {
        const projectDir = path.dirname(loc.ticketsDir);
        const pJsonPath = path.join(projectDir, 'project.json');
        let existingPJson: any = {};
        if (fs.existsSync(pJsonPath)) {
          try { existingPJson = JSON.parse(fs.readFileSync(pJsonPath, 'utf-8')); } catch {}
        }
        const mergedPJson = { ...existingPJson, ...updatedDesc };
        if (shouldClearRepoUrl) {
          delete mergedPJson.repoUrl;
        }
        writeSafeFile(pJsonPath, JSON.stringify(mergedPJson, null, 2) + '\n');

        const hubProjectsFile = path.join(loc.hubDir, 'projects.json');
        const subHubProjectsFile = path.join(loc.hubDir, 'projects', 'projects.json');
        for (const f of [hubProjectsFile, subHubProjectsFile]) {
          if (fs.existsSync(f)) {
            try {
              const arr: ProjectDescriptor[] = JSON.parse(fs.readFileSync(f, 'utf-8'));
              const idx = arr.findIndex((p) => p.code.toLowerCase() === cleanLower);
              if (idx >= 0) {
                const nextEntry = { ...arr[idx], ...updatedDesc };
                if (shouldClearRepoUrl) {
                  delete nextEntry.repoUrl;
                }
                arr[idx] = nextEntry;
                writeSafeFile(f, JSON.stringify(arr, null, 2) + '\n');
              }
            } catch {}
          }
        }
      } else {
        // In-repo or federated
        const projectDir = loc.sourceType === 'federated' ? path.dirname(loc.ticketsDir) : path.join(this.workspaceRoot, '.esedre');
        const candidates = [
          path.join(projectDir, 'project.json'),
          path.join(this.workspaceRoot, '.esedre', 'project.json'),
          path.join(this.workspaceRoot, 'project.json'),
        ];
        for (const pJsonPath of candidates) {
          if (fs.existsSync(pJsonPath)) {
            try {
              const existing = JSON.parse(fs.readFileSync(pJsonPath, 'utf-8'));
              const merged = { ...existing, ...updatedDesc };
              if (shouldClearRepoUrl) {
                delete merged.repoUrl;
              }
              writeSafeFile(pJsonPath, JSON.stringify(merged, null, 2) + '\n');
            } catch {}
          }
        }
        const pJsonListCandidates = [
          path.join(projectDir, 'projects.json'),
          path.join(this.workspaceRoot, '.esedre', 'projects.json'),
          path.join(this.workspaceRoot, 'projects.json'),
        ];
        for (const projectsJsonPath of pJsonListCandidates) {
          if (fs.existsSync(projectsJsonPath)) {
            try {
              const arr: ProjectDescriptor[] = JSON.parse(fs.readFileSync(projectsJsonPath, 'utf-8'));
              const idx = arr.findIndex((p) => p.code.toLowerCase() === cleanLower);
              if (idx >= 0) {
                const nextEntry = { ...arr[idx], ...updatedDesc };
                if (shouldClearRepoUrl) {
                  delete nextEntry.repoUrl;
                }
                arr[idx] = nextEntry;
                writeSafeFile(projectsJsonPath, JSON.stringify(arr, null, 2) + '\n');
              }
            } catch {}
          }
        }
      }

      this.refreshConfig();
      this.recordHubSyncMutation(loc, {
        action: 'update-project',
        project: updatedDesc.code,
        title: updatedDesc.name,
      });
      return updatedDesc;
    });
  }

  public async renameProjectCode(input: RenameProjectCodeInput): Promise<RenameProjectCodeResult> {
    const cleanOld = input.oldCode.trim();
    const cleanNew = input.newCode.trim();
    const oldLower = cleanOld.toLowerCase();
    const newLower = cleanNew.toLowerCase();

    const codeVal = validateProjectCode(cleanNew);
    if (!codeVal.valid) {
      throw new Error(codeVal.error);
    }

    if (input.newName !== undefined) {
      const nameVal = validateProjectName(input.newName);
      if (!nameVal.valid) {
        throw new Error(nameVal.error);
      }
    }

    const locations = this.resolveProjectLocations();
    const loc = locations.find((l) => l.project.code.toLowerCase() === oldLower);
    if (!loc) {
      throw new Error(`Project "${cleanOld}" not found`);
    }

    assertProjectCompatible(loc.project, { operation: 'write' });

    if (oldLower !== newLower) {
      const collision = locations.find((l) => l.project.code.toLowerCase() === newLower);
      if (collision) {
        throw new Error(`Project code "${cleanNew}" collides with existing project "${collision.project.code}".`);
      }
    }

    return this.withLocationsLock(locations, async () => {

    let migratedTicketsCount = 0;
    const updatedHubs: string[] = [];
    const updatedConfigs: string[] = [];

    const updatedDesc: ProjectDescriptor = {
      ...loc.project,
      code: cleanNew,
      ...(input.newName ? { name: input.newName.trim() } : {}),
    };

    if (loc.sourceType === 'hub' && loc.hubDir) {
      const hubDir = loc.hubDir;
      const oldProjectDir = path.dirname(loc.ticketsDir);
      const hubProjectsDir = path.dirname(oldProjectDir);
      const newProjectDir = path.join(hubProjectsDir, cleanNew);

      // Handle folder rename
      if (oldProjectDir.toLowerCase() === newProjectDir.toLowerCase()) {
        // Case-only rename
        if (path.basename(oldProjectDir) !== cleanNew) {
          const tempHop = `${oldProjectDir}__rename_hop_${Date.now()}`;
          fs.renameSync(oldProjectDir, tempHop);
          fs.renameSync(tempHop, newProjectDir);
        }
      } else {
        if (fs.existsSync(newProjectDir)) {
          throw new Error(`Target directory "${newProjectDir}" already exists.`);
        }
        fs.renameSync(oldProjectDir, newProjectDir);
      }

      // Update project.json in target directory
      const pJsonPath = path.join(newProjectDir, 'project.json');
      let existingPJson: any = {};
      if (fs.existsSync(pJsonPath)) {
        try { existingPJson = JSON.parse(fs.readFileSync(pJsonPath, 'utf-8')); } catch {}
      }
      const mergedPJson = { ...existingPJson, ...updatedDesc, code: cleanNew };
      writeSafeFile(pJsonPath, JSON.stringify(mergedPJson, null, 2) + '\n');

      // Update hub projects.json
      const hubProjectsFile = path.join(hubDir, 'projects.json');
      const subHubProjectsFile = path.join(hubDir, 'projects', 'projects.json');
      for (const f of [hubProjectsFile, subHubProjectsFile]) {
        if (fs.existsSync(f)) {
          try {
            const arr: ProjectDescriptor[] = JSON.parse(fs.readFileSync(f, 'utf-8'));
            const idx = arr.findIndex((p) => p.code.toLowerCase() === oldLower);
            if (idx >= 0) {
              arr[idx] = { ...arr[idx], ...updatedDesc, code: cleanNew };
              writeSafeFile(f, JSON.stringify(arr, null, 2) + '\n');
              if (!updatedHubs.includes(f)) updatedHubs.push(f);
            }
          } catch {}
        }
      }

      // Update tickets under newProjectDir/tickets/
      const newTicketsDir = path.join(newProjectDir, 'tickets');
      if (fs.existsSync(newTicketsDir)) {
        try {
          const entries = fs.readdirSync(newTicketsDir, { withFileTypes: true });
          for (const ent of entries) {
            if (!ent.isDirectory()) continue;
            const tMetaPath = path.join(newTicketsDir, ent.name, 'meta.json');
            if (fs.existsSync(tMetaPath)) {
              try {
                const meta = JSON.parse(fs.readFileSync(tMetaPath, 'utf-8'));
                meta.project = cleanNew;
                if (Array.isArray(meta.links)) {
                  for (const l of meta.links) {
                    if (l.targetProject && l.targetProject.toLowerCase() === oldLower) {
                      l.targetProject = cleanNew;
                      l.targetKey = `${cleanNew}-${l.targetId}`;
                    }
                  }
                }
                writeSafeFile(tMetaPath, JSON.stringify(meta, null, 2) + '\n');
                migratedTicketsCount++;
              } catch {}
            }
          }
        } catch {}
      }

      // Update links in other projects pointing to the renamed project code
      for (const otherLoc of locations) {
        if (otherLoc.project.code.toLowerCase() === oldLower) continue;
        if (fs.existsSync(otherLoc.ticketsDir)) {
          try {
            const entries = fs.readdirSync(otherLoc.ticketsDir, { withFileTypes: true });
            for (const ent of entries) {
              if (!ent.isDirectory()) continue;
              const tMetaPath = path.join(otherLoc.ticketsDir, ent.name, 'meta.json');
              if (fs.existsSync(tMetaPath)) {
                try {
                  const meta = JSON.parse(fs.readFileSync(tMetaPath, 'utf-8'));
                  if (Array.isArray(meta.links)) {
                    let changed = false;
                    for (const l of meta.links) {
                      if (l.targetProject && l.targetProject.toLowerCase() === oldLower) {
                        l.targetProject = cleanNew;
                        l.targetKey = `${cleanNew}-${l.targetId}`;
                        changed = true;
                      }
                    }
                    if (changed) {
                      writeSafeFile(tMetaPath, JSON.stringify(meta, null, 2) + '\n');
                    }
                  }
                } catch {}
              }
            }
          } catch {}
        }
      }

      // Update milestones.json under newProjectDir
      const newMilestonesPath = path.join(newProjectDir, 'milestones.json');
      if (fs.existsSync(newMilestonesPath)) {
        try {
          const arr: Milestone[] = JSON.parse(fs.readFileSync(newMilestonesPath, 'utf-8'));
          for (const m of arr) {
            m.project = cleanNew;
          }
          writeSafeFile(newMilestonesPath, JSON.stringify(arr, null, 2) + '\n');
        } catch {}
      }
    } else {
      // In-repo or federated
      const esedreDir = path.join(this.workspaceRoot, '.esedre');
      const pJsonPath = path.join(esedreDir, 'project.json');
      if (fs.existsSync(pJsonPath)) {
        try {
          const existing = JSON.parse(fs.readFileSync(pJsonPath, 'utf-8'));
          writeSafeFile(pJsonPath, JSON.stringify({ ...existing, ...updatedDesc, code: cleanNew }, null, 2) + '\n');
        } catch {}
      }

      const projectsJsonPath = path.join(esedreDir, 'projects.json');
      if (fs.existsSync(projectsJsonPath)) {
        try {
          const arr: ProjectDescriptor[] = JSON.parse(fs.readFileSync(projectsJsonPath, 'utf-8'));
          const idx = arr.findIndex((p) => p.code.toLowerCase() === oldLower);
          if (idx >= 0) {
            arr[idx] = { ...arr[idx], ...updatedDesc, code: cleanNew };
            writeSafeFile(projectsJsonPath, JSON.stringify(arr, null, 2) + '\n');
          }
        } catch {}
      }

      // Update tickets in in-repo tickets directory
      if (fs.existsSync(loc.ticketsDir)) {
        try {
          const entries = fs.readdirSync(loc.ticketsDir, { withFileTypes: true });
          for (const ent of entries) {
            if (!ent.isDirectory()) continue;
            const tMetaPath = path.join(loc.ticketsDir, ent.name, 'meta.json');
            if (fs.existsSync(tMetaPath)) {
              try {
                const meta = JSON.parse(fs.readFileSync(tMetaPath, 'utf-8'));
                meta.project = cleanNew;
                if (Array.isArray(meta.links)) {
                  for (const l of meta.links) {
                    if (l.targetProject && l.targetProject.toLowerCase() === oldLower) {
                      l.targetProject = cleanNew;
                      l.targetKey = `${cleanNew}-${l.targetId}`;
                    }
                  }
                }
                writeSafeFile(tMetaPath, JSON.stringify(meta, null, 2) + '\n');
                migratedTicketsCount++;
              } catch {}
            }
          }
        } catch {}
      }

      const milestonesJsonPath = path.join(esedreDir, 'milestones.json');
      if (fs.existsSync(milestonesJsonPath)) {
        try {
          const arr: Milestone[] = JSON.parse(fs.readFileSync(milestonesJsonPath, 'utf-8'));
          for (const m of arr) {
            if (m.project.toLowerCase() === oldLower) {
              m.project = cleanNew;
            }
          }
          writeSafeFile(milestonesJsonPath, JSON.stringify(arr, null, 2) + '\n');
        } catch {}
      }
    }

    // Workspace configuration update: .esedre/esedre.json
    const workspaceConfigFile = path.join(this.workspaceRoot, '.esedre', 'esedre.json');
    if (fs.existsSync(workspaceConfigFile)) {
      try {
        const wsCfg: EsedreConfig = JSON.parse(fs.readFileSync(workspaceConfigFile, 'utf-8'));
        let modified = false;
        if (wsCfg.projectCode && wsCfg.projectCode.toLowerCase() === oldLower) {
          wsCfg.projectCode = cleanNew;
          if (input.newName) wsCfg.projectName = input.newName.trim();
          modified = true;
        }
        if (Array.isArray(wsCfg.allowedProjects)) {
          const idx = wsCfg.allowedProjects.findIndex((p) => p.toLowerCase() === oldLower);
          if (idx >= 0) {
            wsCfg.allowedProjects[idx] = cleanNew;
            modified = true;
          }
        }
        if (modified) {
          writeSafeFile(workspaceConfigFile, JSON.stringify(wsCfg, null, 2) + '\n');
          updatedConfigs.push(workspaceConfigFile);
        }
      } catch {}
    }

    // Global configuration update: ~/.esedre/config.json
    const globalConfigFile = getGlobalConfigPath();
    if (fs.existsSync(globalConfigFile)) {
      try {
        const gCfg = JSON.parse(fs.readFileSync(globalConfigFile, 'utf-8'));
        let modified = false;
        if (gCfg.projects && typeof gCfg.projects === 'object') {
          for (const [key, val] of Object.entries(gCfg.projects)) {
            if (key.toLowerCase() === oldLower) {
              delete gCfg.projects[key];
              gCfg.projects[cleanNew] = val;
              modified = true;
              break;
            }
          }
        }
        if (modified) {
          writeSafeFile(globalConfigFile, JSON.stringify(gCfg, null, 2) + '\n');
          updatedConfigs.push(globalConfigFile);
        }
      } catch {}
    }

    if (this.config.projectCode && this.config.projectCode.toLowerCase() === oldLower) {
      this.config.projectCode = cleanNew;
      if (input.newName) this.config.projectName = input.newName.trim();
      if (this.initialExplicitConfig?.projectCode?.toLowerCase() === oldLower) {
        this.initialExplicitConfig.projectCode = cleanNew;
        if (input.newName) this.initialExplicitConfig.projectName = input.newName.trim();
      }
    }
    if (Array.isArray(this.config.allowedProjects)) {
      const idx = this.config.allowedProjects.findIndex((p) => p.toLowerCase() === oldLower);
      if (idx >= 0) {
        this.config.allowedProjects[idx] = cleanNew;
      }
    }

    this.invalidateTicketCache();
    this.invalidateMilestoneCache();
    this.refreshConfig();
    this.recordHubSyncMutation(loc, {
      action: 'update-project',
      project: cleanNew,
      title: updatedDesc.name,
    });
    return {
      success: true,
      oldCode: cleanOld,
      newCode: cleanNew,
      project: updatedDesc,
      migratedTicketsCount,
      updatedHubs,
      updatedConfigs,
    };
    });
  }

  public getMilestonesPath(loc: ResolvedProjectLocation): string {
    const parent = path.dirname(loc.ticketsDir);
    return path.join(parent, 'milestones.json');
  }

  public readProjectMilestones(loc: ResolvedProjectLocation): Milestone[] {
    const mPath = this.getMilestonesPath(loc);
    const resolvedPath = path.resolve(mPath);
    if (!fs.existsSync(mPath)) {
      this.milestoneMemoryCache.delete(resolvedPath);
      return [];
    }
    try {
      const stat = fs.statSync(mPath);
      const cached = this.milestoneMemoryCache.get(resolvedPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.milestones;
      }
      const raw = fs.readFileSync(mPath, 'utf-8');
      const parsed = JSON.parse(raw);
      const milestones = Array.isArray(parsed) ? parsed : [];
      this.milestoneMemoryCache.set(resolvedPath, {
        milestones,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
      return milestones;
    } catch {
      return [];
    }
  }

  public writeProjectMilestones(loc: ResolvedProjectLocation, milestones: Milestone[]): void {
    const mPath = this.getMilestonesPath(loc);
    writeSafeFile(mPath, JSON.stringify(milestones, null, 2) + '\n');
    this.invalidateMilestoneCache(loc);
    this.invalidateLocationTickets(loc.ticketsDir);
  }

  public getReleasesPath(loc: ResolvedProjectLocation): string {
    const parent = path.dirname(loc.ticketsDir);
    return path.join(parent, 'releases.json');
  }

  public readProjectReleases(loc: ResolvedProjectLocation): ProjectRelease[] {
    const rPath = this.getReleasesPath(loc);
    if (!fs.existsSync(rPath)) {
      return [];
    }
    try {
      const raw = fs.readFileSync(rPath, 'utf-8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  public writeProjectReleases(loc: ResolvedProjectLocation, releases: ProjectRelease[]): void {
    const rPath = this.getReleasesPath(loc);
    writeSafeFile(rPath, JSON.stringify(releases, null, 2) + '\n');
  }

  public async listReleases(projectCode?: string): Promise<ReleaseListReport> {
    const locations = this.resolveProjectLocations();
    const effectiveProject =
      projectCode && projectCode.trim()
        ? projectCode.trim()
        : this.config.projectCode || (locations.length === 1 ? locations[0].project.code : 'all');
    const isAll = effectiveProject.toLowerCase() === 'all';
    const targetLocs = isAll
      ? locations
      : locations.filter((l) => isProjectMatch(l.project.code, effectiveProject));

    const manifests: ProjectRelease[] = [];
    for (const loc of targetLocs) {
      for (const rel of this.readProjectReleases(loc)) {
        manifests.push({ ...rel, project: loc.project.code });
      }
    }

    const tickets = await this.listTickets({
      project: isAll ? 'all' : effectiveProject,
      includeCompleted: true,
    });
    const displayScope = isAll
      ? 'all'
      : targetLocs[0]?.project.code || effectiveProject;
    return coalesceReleaseRollups(displayScope, tickets, manifests);
  }

  public async getReleaseNotes(options: GetReleaseNotesOptions = {}): Promise<ReleaseNotesReport> {
    const locations = this.resolveProjectLocations();
    const effectiveProject =
      options.project && options.project.trim()
        ? options.project.trim()
        : this.config.projectCode || (locations.length === 1 ? locations[0].project.code : 'all');
    const isAll = effectiveProject.toLowerCase() === 'all';
    const targetLocs = isAll
      ? locations
      : locations.filter((l) => isProjectMatch(l.project.code, effectiveProject));

    const targetReleaseRaw = (options.release || 'unreleased').trim();
    const isUnreleased = targetReleaseRaw.toLowerCase() === 'unreleased';

    const matchedTickets = await this.listTickets({
      project: isAll ? 'all' : effectiveProject,
      release: isUnreleased ? 'unreleased' : targetReleaseRaw,
      includeCompleted: true,
    });

    let matchedManifest: ProjectRelease | undefined;
    if (!isUnreleased) {
      const targetKey = normalizeReleaseComparisonKey(targetReleaseRaw);
      for (const loc of targetLocs) {
        const found = this.readProjectReleases(loc).find(
          (r) => normalizeReleaseComparisonKey(r.version) === targetKey
        );
        if (found) {
          matchedManifest = { ...found, project: loc.project.code };
          break;
        }
      }
    }

    const displayScope = isAll
      ? 'all'
      : targetLocs[0]?.project.code || effectiveProject;

    return buildReleaseNotesReport(displayScope, targetReleaseRaw, matchedTickets, matchedManifest, {
      format: options.format,
      includeCommits: options.includeCommits,
    });
  }

  public async cutRelease(input: CutReleaseInput): Promise<CutReleaseResult> {
    const cleanVersion = validateReleaseTag(input.version);
    const cleanTag =
      input.tag && !isClearSentinel(input.tag)
        ? normalizeDashesAndMojibake(String(input.tag)).trim()
        : undefined;
    const cleanBranch =
      input.branch && !isClearSentinel(input.branch)
        ? normalizeDashesAndMojibake(String(input.branch)).trim()
        : undefined;
    const cleanNotes =
      input.notes && !isClearSentinel(input.notes)
        ? normalizeEscapedMultiline(String(input.notes)).trim()
        : undefined;

    const locations = this.resolveProjectLocations();
    const requestedProject = (input.project || this.config.projectCode || '').trim();
    let targetLoc: ResolvedProjectLocation | undefined;
    if (requestedProject && requestedProject.toLowerCase() !== 'all') {
      targetLoc = locations.find((l) => isProjectMatch(l.project.code, requestedProject));
      if (!targetLoc) {
        throw new Error(`Project "${requestedProject}" could not be located.`);
      }
    } else if (locations.length === 1) {
      targetLoc = locations[0];
    } else {
      throw new Error(
        'Project code is required to cut a release in a multi-project workspace (pass --project <code>).'
      );
    }

    assertProjectCompatible(targetLoc.project, { operation: 'write' });

    const resolveCandidates = async (): Promise<EsedreTicket[]> => {
      if (Array.isArray(input.ticketIds) && input.ticketIds.length > 0) {
        const seen = new Set<string>();
        const selected: EsedreTicket[] = [];
        for (const rawId of input.ticketIds) {
          const cleanId = String(rawId).trim().replace(/^#/, '');
          const lookupKey = /^\d+$/.test(cleanId)
            ? `${targetLoc!.project.code}-${cleanId}`
            : cleanId;
          const t = await this.getTicket(lookupKey);
          if (!t) {
            throw new Error(`Ticket #${rawId} does not exist`);
          }
          const tProj = t.projectDescriptor?.code || t.meta.project || '';
          if (!isProjectMatch(tProj, targetLoc!.project.code)) {
            throw new Error(
              `Ticket ${tProj}-${t.meta.id} belongs to project "${tProj}", not target release project "${targetLoc!.project.code}".`
            );
          }
          const key = `${targetLoc!.project.code}-${t.meta.id}`.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            selected.push(t);
          }
        }
        return selected;
      }

      const allProjectTickets = await this.listTickets({
        project: targetLoc!.project.code,
        includeCompleted: true,
      });
      return allProjectTickets.filter((t) => {
        if (!isCompletedStatus(t.meta.status)) return false;
        if (t.meta.release && t.meta.release.trim()) return false;
        if (cleanBranch) {
          return Boolean(t.meta.branch && t.meta.branch.trim().toLowerCase() === cleanBranch.toLowerCase());
        }
        return true;
      });
    };

    if (input.dryRun) {
      const candidates = await resolveCandidates();
      const stampedTicketKeys = candidates.map((t) => `${targetLoc!.project.code}-${t.meta.id}`);
      const previewManifest: ProjectRelease = {
        version: cleanVersion,
        project: targetLoc.project.code,
        status: 'Released',
        ...(cleanTag ? { tag: cleanTag } : {}),
        ...(cleanBranch ? { branch: cleanBranch } : {}),
        ...(cleanNotes ? { notes: cleanNotes } : {}),
      };
      const report = buildReleaseNotesReport(
        targetLoc.project.code,
        cleanVersion,
        candidates,
        previewManifest
      );
      return {
        success: true,
        dryRun: true,
        project: targetLoc.project.code,
        version: cleanVersion,
        ...(cleanTag ? { tag: cleanTag } : {}),
        ...(cleanBranch ? { branch: cleanBranch } : {}),
        ...(cleanNotes ? { notes: cleanNotes } : {}),
        count: candidates.length,
        stampedTicketKeys,
        report,
      };
    }

    return this.withLocationsLock([targetLoc], async () => {
      const now = new Date().toISOString();
      const candidates = await resolveCandidates();
      const stampedTicketKeys: string[] = [];

      for (const candidate of candidates) {
        const locInfo = this.findTicketLocation(
          `${targetLoc!.project.code}-${candidate.meta.id}`
        );
        if (!locInfo) continue;
        const metaPath = path.join(locInfo.ticketDir, 'meta.json');
        let diskMeta: Record<string, any> = {};
        if (fs.existsSync(metaPath)) {
          try {
            diskMeta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
          } catch {}
        }
        const nextMeta: TicketMeta = {
          ...(diskMeta as TicketMeta),
          id: candidate.meta.id,
          title: diskMeta.title ?? candidate.meta.title,
          type: (diskMeta.type || diskMeta.category || candidate.meta.type || 'Feature') as TicketType,
          category: (diskMeta.type || diskMeta.category || candidate.meta.category || 'Feature') as TicketType,
          status: (diskMeta.status || candidate.meta.status) as TicketStatus,
          complexity: diskMeta.complexity || candidate.meta.complexity || 'Medium',
          release: cleanVersion,
          updatedAt: now,
          revision: (diskMeta.revision || candidate.meta.revision || 1) + 1,
          ...this.resolveTicketVersionStamps(targetLoc!.project, diskMeta),
        };
        writeSafeFile(metaPath, JSON.stringify(nextMeta, null, 2) + '\n');
        this.invalidateTicketCache(locInfo.ticketDir);
        stampedTicketKeys.push(`${targetLoc!.project.code}-${candidate.meta.id}`);
      }

      const existingReleases = this.readProjectReleases(targetLoc!);
      const normKey = normalizeReleaseComparisonKey(cleanVersion);
      const existingIdx = existingReleases.findIndex(
        (r) => normalizeReleaseComparisonKey(r.version) === normKey
      );
      const prevEntry = existingIdx >= 0 ? existingReleases[existingIdx] : undefined;
      const releaseEntry: ProjectRelease = {
        version: cleanVersion,
        project: targetLoc!.project.code,
        status: 'Released',
        releasedAt: now,
        ...(cleanTag ? { tag: cleanTag } : prevEntry?.tag ? { tag: prevEntry.tag } : {}),
        ...(cleanBranch ? { branch: cleanBranch } : prevEntry?.branch ? { branch: prevEntry.branch } : {}),
        ...(cleanNotes ? { notes: cleanNotes } : prevEntry?.notes ? { notes: prevEntry.notes } : {}),
        createdAt: prevEntry?.createdAt || now,
        updatedAt: now,
      };
      if (existingIdx >= 0) {
        existingReleases[existingIdx] = releaseEntry;
      } else {
        existingReleases.push(releaseEntry);
      }
      this.writeProjectReleases(targetLoc!, existingReleases);

      this.recordHubSyncMutation(targetLoc, {
        action: 'cut-release',
        project: targetLoc!.project.code,
        releaseVersion: cleanVersion,
        count: stampedTicketKeys.length,
      });

      const releaseTickets = await this.listTickets({
        project: targetLoc!.project.code,
        release: cleanVersion,
        includeCompleted: true,
      });
      const report = buildReleaseNotesReport(
        targetLoc!.project.code,
        cleanVersion,
        releaseTickets,
        releaseEntry
      );

      return {
        success: true,
        dryRun: false,
        project: targetLoc!.project.code,
        version: cleanVersion,
        releasedAt: now,
        ...(releaseEntry.tag ? { tag: releaseEntry.tag } : {}),
        ...(releaseEntry.branch ? { branch: releaseEntry.branch } : {}),
        ...(releaseEntry.notes ? { notes: releaseEntry.notes } : {}),
        count: stampedTicketKeys.length,
        stampedTicketKeys,
        release: releaseEntry,
        report,
      };
    });
  }

  private parseExplicitMilestoneProjectPrefix(
    rawRef: string,
    locations: ResolvedProjectLocation[]
  ): { projectLoc: ResolvedProjectLocation; targetRef: string } | null {
    const colonIdx = rawRef.indexOf(':');
    if (colonIdx <= 0) return null;
    const projPrefix = rawRef.substring(0, colonIdx).trim();
    const targetRef = rawRef.substring(colonIdx + 1).trim();
    if (!projPrefix || !targetRef) return null;
    const projectLoc = locations.find((l) => isProjectMatch(l.project.code, projPrefix));
    if (!projectLoc) return null;
    return { projectLoc, targetRef };
  }

  public resolveMilestone(milestoneRef: string, localLoc?: ResolvedProjectLocation): Milestone | null {
    const cleanRef = normalizeDashesAndMojibake(milestoneRef).trim();
    if (!cleanRef) return null;

    const locations = this.resolveProjectLocations();

    // 1. Check for compound project notation: "ProjectCode:Milestone" or "ProjectCode:Id"
    const explicitPrefix = this.parseExplicitMilestoneProjectPrefix(cleanRef, locations);
    if (explicitPrefix) {
      const pMilestones = this.readProjectMilestones(explicitPrefix.projectLoc);
      const targetLower = explicitPrefix.targetRef.toLowerCase();
      const match = pMilestones.find(
        (m) =>
          String(m.id).toLowerCase() === targetLower ||
          m.title.toLowerCase() === targetLower
      );
      if (match) return { ...match, project: explicitPrefix.projectLoc.project.code };
      if (localLoc) {
        const exactLocalTitle = this.readProjectMilestones(localLoc).find(
          (m) => m.title.toLowerCase() === cleanRef.toLowerCase()
        );
        if (exactLocalTitle) return { ...exactLocalTitle, project: localLoc.project.code };
      }
      return null;
    }

    // 2. Check local project location first
    if (localLoc) {
      const localMilestones = this.readProjectMilestones(localLoc);
      const match = localMilestones.find(
        (m) =>
          String(m.id).toLowerCase() === cleanRef.toLowerCase() ||
          m.title.toLowerCase() === cleanRef.toLowerCase()
      );
      if (match) return { ...match, project: localLoc.project.code };
    }

    // 3. Fallback: Search all other registered project locations by title (bare numeric IDs are project-scoped)
    if (!/^\d+$/.test(cleanRef)) {
      for (const loc of locations) {
        if (localLoc && isProjectMatch(loc.project.code, localLoc.project.code)) continue;
        const list = this.readProjectMilestones(loc);
        const match = list.find(
          (m) => m.title.toLowerCase() === cleanRef.toLowerCase()
        );
        if (match) return { ...match, project: loc.project.code };
      }
    }

    return null;
  }

  private matchesMilestoneFilter(
    metaMilestone: string | undefined,
    ticketLoc: ResolvedProjectLocation,
    filterMilestone: string,
    filterProject: string | undefined,
    locations: ResolvedProjectLocation[]
  ): boolean {
    if (!metaMilestone) return false;
    const rawMetaMs = normalizeDashesAndMojibake(metaMilestone).trim();
    if (!rawMetaMs) return false;

    const rawFilter = normalizeDashesAndMojibake(filterMilestone).trim();
    if (!rawFilter) return false;
    const mFilter = rawFilter.toLowerCase();

    const filterExplicit = this.parseExplicitMilestoneProjectPrefix(rawFilter, locations);
    const ticketExplicit = this.parseExplicitMilestoneProjectPrefix(rawMetaMs, locations);

    // Reject unknown "<Prefix>:<Target>" cross-project references when the prefix does not match the queried project
    const rawTicketColon = rawMetaMs.match(/^([a-zA-Z0-9]{1,8}):(.+)$/);
    const rawFilterColon = rawFilter.match(/^([a-zA-Z0-9]{1,8}):(.+)$/);

    const effectiveFilterProject = filterExplicit
      ? filterExplicit.projectLoc.project.code
      : rawFilterColon
        ? rawFilterColon[1]
        : filterProject && filterProject.trim().toLowerCase() !== 'all'
          ? filterProject.trim()
          : undefined;

    const filterContextLoc =
      filterExplicit?.projectLoc ||
      (effectiveFilterProject
        ? locations.find((l) => isProjectMatch(l.project.code, effectiveFilterProject))
        : undefined);

    let resolvedFilterMilestone: Milestone | null = null;
    if (filterExplicit) {
      resolvedFilterMilestone = this.resolveMilestone(rawFilter, filterExplicit.projectLoc);
    } else if (!rawFilterColon) {
      if (filterContextLoc) {
        resolvedFilterMilestone = this.resolveMilestone(rawFilter, filterContextLoc);
      } else if (!/^\d+$/.test(rawFilter)) {
        resolvedFilterMilestone = this.resolveMilestone(rawFilter);
      }
    }

    const mMatch = rawTicketColon && !ticketExplicit
      ? null
      : this.resolveMilestone(rawMetaMs, ticketExplicit ? ticketExplicit.projectLoc : ticketLoc);

    if (resolvedFilterMilestone) {
      if (mMatch) {
        return (
          isProjectMatch(mMatch.project, resolvedFilterMilestone.project) &&
          String(mMatch.id).toLowerCase() === String(resolvedFilterMilestone.id).toLowerCase()
        );
      }
      if (rawTicketColon) {
        const prefix = ticketExplicit ? ticketExplicit.projectLoc.project.code : rawTicketColon[1];
        const target = (ticketExplicit ? ticketExplicit.targetRef : rawTicketColon[2]).trim().toLowerCase();
        return (
          isProjectMatch(prefix, resolvedFilterMilestone.project) &&
          (target === String(resolvedFilterMilestone.id).toLowerCase() ||
            target === resolvedFilterMilestone.title.toLowerCase())
        );
      }
      if (isProjectMatch(ticketLoc.project.code, resolvedFilterMilestone.project)) {
        const metaLower = rawMetaMs.toLowerCase();
        return (
          metaLower === String(resolvedFilterMilestone.id).toLowerCase() ||
          metaLower === resolvedFilterMilestone.title.toLowerCase()
        );
      }
      return rawMetaMs.toLowerCase() === resolvedFilterMilestone.title.toLowerCase();
    }

    // Fallback when filter milestone does not resolve to a registered milestones.json record
    if (rawFilterColon) {
      const filterProj = filterExplicit ? filterExplicit.projectLoc.project.code : rawFilterColon[1];
      const filterTarget = (filterExplicit ? filterExplicit.targetRef : rawFilterColon[2]).trim().toLowerCase();
      if (mMatch) {
        return (
          isProjectMatch(mMatch.project, filterProj) &&
          (String(mMatch.id).toLowerCase() === filterTarget ||
            mMatch.title.toLowerCase() === filterTarget)
        );
      }
      if (rawTicketColon) {
        const ticketProj = ticketExplicit ? ticketExplicit.projectLoc.project.code : rawTicketColon[1];
        const ticketTarget = (ticketExplicit ? ticketExplicit.targetRef : rawTicketColon[2]).trim().toLowerCase();
        return isProjectMatch(ticketProj, filterProj) && ticketTarget === filterTarget;
      }
      return isProjectMatch(ticketLoc.project.code, filterProj) && rawMetaMs.toLowerCase() === filterTarget;
    }

    // Unqualified rawFilter that did not resolve to a registered milestone
    if (rawTicketColon) {
      const ticketProj = ticketExplicit ? ticketExplicit.projectLoc.project.code : rawTicketColon[1];
      const ticketTarget = (ticketExplicit ? ticketExplicit.targetRef : rawTicketColon[2]).trim().toLowerCase();
      const expectedProj = effectiveFilterProject || ticketLoc.project.code;
      if (!isProjectMatch(ticketProj, expectedProj)) {
        return rawMetaMs.toLowerCase() === mFilter;
      }
      if (mMatch) {
        return (
          String(mMatch.id).toLowerCase() === mFilter ||
          mMatch.title.toLowerCase() === mFilter
        );
      }
      return ticketTarget === mFilter || rawMetaMs.toLowerCase() === mFilter;
    }

    if (mMatch) {
      const expectedProj = effectiveFilterProject || ticketLoc.project.code;
      if (String(mMatch.id).toLowerCase() === mFilter) {
        return isProjectMatch(mMatch.project, expectedProj);
      }
      if (mMatch.title.toLowerCase() === mFilter) {
        return !effectiveFilterProject || isProjectMatch(mMatch.project, effectiveFilterProject) || isProjectMatch(ticketLoc.project.code, effectiveFilterProject);
      }
    }

    return rawMetaMs.toLowerCase() === mFilter;
  }

  public async listMilestones(projectCode?: string): Promise<Milestone[]> {
    const locations = this.resolveProjectLocations();
    const milestones: Milestone[] = [];
    for (const loc of locations) {
      if (projectCode && projectCode.trim().toLowerCase() !== 'all') {
        if (!isProjectMatch(loc.project.code, projectCode)) continue;
      }
      const list = this.readProjectMilestones(loc);
      for (const m of list) {
        milestones.push({
          ...m,
          project: loc.project.code,
        });
      }
    }
    return milestones.sort((a, b) => {
      if (a.project !== b.project) return a.project.localeCompare(b.project);
      return (Number(a.id) || 0) - (Number(b.id) || 0);
    });
  }

  public async getMilestone(id: number | string, projectCode?: string): Promise<Milestone | null> {
    const target = String(id).trim();
    const colonIdx = target.indexOf(':');
    let effectiveProject = projectCode;
    let effectiveId = target;
    if (colonIdx > 0 && (!projectCode || projectCode.trim().toLowerCase() === 'all')) {
      effectiveProject = target.substring(0, colonIdx).trim();
      effectiveId = target.substring(colonIdx + 1).trim();
    }
    const all = await this.listMilestones(effectiveProject);
    const targetLower = effectiveId.toLowerCase();
    const found = all.find(
      (m) => String(m.id).toLowerCase() === targetLower || m.title.toLowerCase() === targetLower
    );
    return found || null;
  }

  public async createMilestone(input: CreateMilestoneInput): Promise<Milestone> {
    const locations = this.resolveProjectLocations();
    const projectCode = input.projectCode || this.config.projectCode;
    let targetLoc: ResolvedProjectLocation | undefined;
    if (projectCode) {
      targetLoc = locations.find((l) => isProjectMatch(l.project.code, projectCode));
    } else if (locations.length === 1) {
      targetLoc = locations[0];
    }
    if (!targetLoc) {
      throw new Error('Project is required to create a milestone.');
    }

    assertProjectCompatible(targetLoc.project, { operation: 'write', feature: 'milestones' });

    const now = new Date().toISOString();
    const title = normalizeDashesAndMojibake(input.title || '').trim();
    if (!title) {
      throw new Error('Milestone title is required.');
    }

    const chosenLoc = targetLoc;
    return this.withLocationsLock([chosenLoc], async () => {
      const existing = this.readProjectMilestones(chosenLoc);
      const existingIds = existing
        .map((m) => (typeof m.id === 'number' ? m.id : parseInt(String(m.id), 10)))
        .filter((n) => !isNaN(n));
      const nextId = existingIds.length > 0 ? Math.max(...existingIds) + 1 : 1;

      const milestone: Milestone = {
        id: nextId,
        project: chosenLoc.project.code,
        title,
        description: input.description && !isClearSentinel(input.description) ? normalizeDashesAndMojibake(input.description).trim() : undefined,
        status: input.status !== undefined ? validateMilestoneStatus(String(input.status)) : 'Planned',
        featureFlag: input.featureFlag ? normalizeDashesAndMojibake(input.featureFlag).trim() : undefined,
        targetDate: input.targetDate ? normalizeDashesAndMojibake(input.targetDate).trim() : undefined,
        createdAt: now,
        updatedAt: now,
      };

      existing.push(milestone);
      this.writeProjectMilestones(chosenLoc, existing);
      this.recordHubSyncMutation(chosenLoc, {
        action: 'create-milestone',
        project: chosenLoc.project.code,
        milestoneId: milestone.id,
        title: milestone.title,
      });
      return milestone;
    });
  }

  public async updateMilestone(id: number | string, input: UpdateMilestoneInput, projectCode?: string): Promise<Milestone> {
    const locations = this.resolveProjectLocations();
    const targetId = String(id).trim().toLowerCase();
    let foundLoc: ResolvedProjectLocation | undefined;

    for (const loc of locations) {
      if (projectCode && projectCode !== 'all' && !isProjectMatch(loc.project.code, projectCode)) continue;
      const list = this.readProjectMilestones(loc);
      const idx = list.findIndex(
        (m) => String(m.id).toLowerCase() === targetId || m.title.toLowerCase() === targetId
      );
      if (idx >= 0) {
        foundLoc = loc;
        break;
      }
    }

    if (!foundLoc) {
      throw new Error(`Milestone '${id}' not found.`);
    }

    assertProjectCompatible(foundLoc.project, { operation: 'write', feature: 'milestones' });

    const chosenLoc = foundLoc;
    return this.withLocationsLock([chosenLoc], async () => {
      const now = new Date().toISOString();
      const list = this.readProjectMilestones(chosenLoc);
      const foundIndex = list.findIndex(
        (m) => String(m.id).toLowerCase() === targetId || m.title.toLowerCase() === targetId
      );
      if (foundIndex < 0) {
        throw new Error(`Milestone '${id}' not found.`);
      }
      const m = list[foundIndex];

      if (input.title !== undefined) { const nextTitle = normalizeDashesAndMojibake(String(input.title)).trim(); if (!nextTitle) throw new Error('Milestone title cannot be empty.'); m.title = nextTitle; }
      if (input.description !== undefined) {
        if (isClearSentinel(input.description)) { delete m.description; } else { m.description = normalizeDashesAndMojibake(String(input.description)).trim(); }
      }
      if (input.status !== undefined) {
        const nextStatus = validateMilestoneStatus(String(input.status)); input.status = nextStatus; m.status = nextStatus;
        if (input.status === 'Completed' && !m.completedAt) {
          m.completedAt = now;
        } else if (input.status !== 'Completed') {
          delete m.completedAt;
        }
      }
      if (input.featureFlag !== undefined) {
        if (isClearSentinel(input.featureFlag)) {
          delete m.featureFlag;
        } else {
          m.featureFlag = normalizeDashesAndMojibake(String(input.featureFlag)).trim();
        }
      }
      if (input.targetDate !== undefined) {
        if (isClearSentinel(input.targetDate)) {
          delete m.targetDate;
        } else {
          m.targetDate = normalizeDashesAndMojibake(String(input.targetDate)).trim();
        }
      }
      m.updatedAt = now;
      m.project = chosenLoc.project.code;

      this.writeProjectMilestones(chosenLoc, list);
      this.recordHubSyncMutation(chosenLoc, {
        action: 'update-milestone',
        project: chosenLoc.project.code,
        milestoneId: m.id,
        title: m.title,
      });
      return m;
    });
  }

  public async deleteMilestone(id: number | string, projectCode?: string): Promise<boolean> {
    const locations = this.resolveProjectLocations();
    const targetId = String(id).trim().toLowerCase();

    for (const loc of locations) {
      if (projectCode && projectCode !== 'all' && !isProjectMatch(loc.project.code, projectCode)) continue;
      const preview = this.readProjectMilestones(loc);
      const hasMatch = preview.some(
        (m) => String(m.id).toLowerCase() === targetId || m.title.toLowerCase() === targetId
      );
      if (hasMatch) {
        assertProjectCompatible(loc.project, { operation: 'write', feature: 'milestones' });
        return this.withLocationsLock([loc], async () => {
          const list = this.readProjectMilestones(loc);
          const filtered = list.filter(
            (m) => String(m.id).toLowerCase() !== targetId && m.title.toLowerCase() !== targetId
          );
          if (filtered.length !== list.length) {
            this.writeProjectMilestones(loc, filtered);
            this.recordHubSyncMutation(loc, {
              action: 'update-milestone',
              project: loc.project.code,
              milestoneId: id,
            });
            return true;
          }
          return false;
        });
      }
    }
    return false;
  }

  private findTicketLocation(
    id: number | string,
    preResolvedLocations?: ResolvedProjectLocation[]
  ): { loc: ResolvedProjectLocation; ticketDir: string; id: number } | null {
    const locations = preResolvedLocations ?? this.resolveProjectLocations();
    if (locations.length === 0) return null;

    const strId = String(id).trim().replace(/^#/, '');

    // Check if prefixed with project code (e.g. "Prof-35", "Esedre-1", "Prof_35", "Prof:35")
    const prefixMatch = strId.match(/^([a-zA-Z0-9]{1,8})[-_:](\d+)$/i);
    if (prefixMatch) {
      const code = prefixMatch[1].toLowerCase();
      const num = parseInt(prefixMatch[2], 10);
      const loc = locations.find((l) => isProjectMatch(l.project.code, code));
      if (!loc) return null;
      const ticketDir = path.join(loc.ticketsDir, String(num));
      const metaPath = path.join(ticketDir, 'meta.json');
      if (fs.existsSync(metaPath)) {
        if (loc.isSharedDir) {
          try {
            const metaRaw = fs.readFileSync(metaPath, 'utf-8');
            const meta: TicketMeta = JSON.parse(metaRaw);
      meta.type = meta.type || meta.category || 'Feature';
      meta.category = meta.type;
            const mProj = (meta.project || '').toLowerCase();
            if (mProj && mProj !== code && mProj !== loc.project.code.toLowerCase()) {
              return null;
            }
          } catch {}
        }
        return { loc, ticketDir, id: num };
      }
      return null;
    }

    // Pure numeric ID
    const num = typeof id === 'number' ? id : parseInt(strId, 10);
    if (isNaN(num)) return null;

    // Check all candidate locations
    const matches: { loc: ResolvedProjectLocation; ticketDir: string; id: number }[] = [];
    const checkedDirs = new Set<string>();

    for (const loc of locations) {
      const ticketDir = path.join(loc.ticketsDir, String(num));
      const metaPath = path.join(ticketDir, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;

      if (loc.isSharedDir) {
        if (checkedDirs.has(ticketDir)) continue;
        checkedDirs.add(ticketDir);
        try {
          const metaRaw = fs.readFileSync(metaPath, 'utf-8');
          const meta: TicketMeta = JSON.parse(metaRaw);
          const matchedLoc =
            locations.find(
              (l) =>
                (meta.projectId !== undefined && l.project.id === meta.projectId) ||
                (meta.project && l.project.code.toLowerCase() === meta.project.toLowerCase())
            ) || loc;
          matches.push({ loc: matchedLoc, ticketDir, id: num });
        } catch {
          matches.push({ loc, ticketDir, id: num });
        }
      } else {
        matches.push({ loc, ticketDir, id: num });
      }
    }

    if (this.config.projectCode) {
      const prefLower = this.config.projectCode.toLowerCase();
      const preferredMatch = matches.find(
        (m) => m.loc.project.code.toLowerCase() === prefLower
      );
      if (preferredMatch) return preferredMatch;
    }

    if (matches.length === 1) {
      return matches[0];
    }
    if (matches.length > 1) {
      const codes = matches.map((m) => m.loc.project.code);
      throw new Error(
        `Ambiguous ticket #${num}: exists in multiple projects (${codes.join(', ')}). Please specify as <ProjectCode>-${num} (e.g. ${codes[0]}-${num}).`
      );
    }

    return null;
  }

  private readTicketFromDir(
    ticketDir: string,
    num: number,
    loc: ResolvedProjectLocation,
    locations: ResolvedProjectLocation[],
    codeToDescriptor?: Map<string, ProjectDescriptor>,
    idToDescriptor?: Map<number | string, ProjectDescriptor>
  ): EsedreTicket | null {
    const resolvedTicketDir = path.resolve(ticketDir);

    for (let attempt = 0; attempt < 3; attempt++) {
      const seqBefore = (this.dirMutationSeq.get(resolvedTicketDir) ?? 0) + this.globalInvalidationSeq;
      let dirEntries: string[];
      try {
        dirEntries = fs.readdirSync(ticketDir);
      } catch {
        return null;
      }
      if (!dirEntries.includes('meta.json')) {
        return null;
      }

      const currentStats: Record<string, { mtimeMs: number; size: number }> = {};
      for (const f of dirEntries) {
        if (!TRACKED_TICKET_FILES.has(f)) continue;
        const p = path.join(ticketDir, f);
        try {
          const st = fs.statSync(p, { throwIfNoEntry: false });
          if (st) {
            currentStats[f] = { mtimeMs: st.mtimeMs, size: st.size };
          }
        } catch {}
      }

      if (!currentStats['meta.json']) return null;

      const cached = this.ticketMemoryCache.get(resolvedTicketDir);
      if (cached) {
        const cachedKeys = Object.keys(cached.stats);
        const currentKeys = Object.keys(currentStats);
        if (cachedKeys.length === currentKeys.length) {
          let match = true;
          for (const key of currentKeys) {
            const c = cached.stats[key];
            const s = currentStats[key];
            if (!c || c.mtimeMs !== s.mtimeMs || c.size !== s.size) {
              match = false;
              break;
            }
          }
          if (match) {
            let ticket = cached.ticket;
            if (ticket.lease) {
              const expMs = Date.parse(ticket.lease.expiresAt);
              if (!isNaN(expMs) && expMs <= Date.now()) {
                try { fs.unlinkSync(path.join(ticketDir, 'lease.json')); } catch {}
                this.ticketMemoryCache.delete(resolvedTicketDir);
                this.dirtyDiskCacheDirs.add(path.resolve(loc.ticketsDir));
              } else {
                if (ticket.meta.links && ticket.meta.links.length > 0) {
                  ticket = {
                    ...ticket,
                    meta: { ...ticket.meta, links: ticket.meta.links.map((l) => ({ ...l })) },
                  };
                  this.enrichTicketLinks(ticket, locations);
                }
                return ticket;
              }
            } else {
              if (ticket.meta.links && ticket.meta.links.length > 0) {
                ticket = {
                  ...ticket,
                  meta: { ...ticket.meta, links: ticket.meta.links.map((l) => ({ ...l })) },
                };
                this.enrichTicketLinks(ticket, locations);
              }
              return ticket;
            }
          }
        }
      }

      try {
        const metaPath = path.join(ticketDir, 'meta.json');
        const metaRaw = fs.readFileSync(metaPath, 'utf-8');
        const meta: TicketMeta = JSON.parse(metaRaw);
        meta.id = meta.id ?? num;
        meta.type = meta.type || meta.category || 'Feature';
        meta.category = meta.type;
        if (meta.priority) {
          meta.priority = normalizePriority(meta.priority);
        }

        let effectiveLoc = loc;
        if (loc.isSharedDir) {
          let found: ResolvedProjectLocation | undefined;
          if (idToDescriptor && codeToDescriptor) {
            const desc = (meta.projectId !== undefined ? idToDescriptor.get(meta.projectId) : undefined)
              || (meta.project ? codeToDescriptor.get(meta.project.toLowerCase()) : undefined);
            if (desc) {
              found = locations.find((l) => l.project.code.toLowerCase() === desc.code.toLowerCase());
            }
          } else {
            found = locations.find(
              (l) =>
                (meta.projectId !== undefined && l.project.id === meta.projectId) ||
                (meta.project && l.project.code.toLowerCase() === meta.project.toLowerCase())
            );
          }
          if (found) effectiveLoc = found;
        }

        meta.project = effectiveLoc.project.code;
        meta.projectId = effectiveLoc.project.id;

        if (meta.milestone) {
          meta.milestone = normalizeDashesAndMojibake(meta.milestone);
          const mMatch = this.resolveMilestone(meta.milestone, effectiveLoc);
          if (mMatch?.featureFlag) {
            meta.inheritedFeatureFlag = mMatch.featureFlag;
            if (!meta.featureFlag) {
              meta.featureFlag = mMatch.featureFlag;
            }
          }
        }

        let detail: TicketDetail | undefined;
        const detailPath = path.join(ticketDir, 'detail.md');
        if (currentStats['detail.md']) {
          const raw = fs.readFileSync(detailPath, 'utf-8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
          detail = this.parseDetailMarkdown(raw);
        }

        let planMarkdown: string | undefined;
        const planPath = path.join(ticketDir, 'implementation_plan.md');
        if (currentStats['implementation_plan.md']) {
          planMarkdown = fs.readFileSync(planPath, 'utf-8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        }

        let comments: TicketComment[] = [];
        const commentsPath = path.join(ticketDir, 'comments.json');
        if (currentStats['comments.json']) {
          try {
            comments = JSON.parse(fs.readFileSync(commentsPath, 'utf-8'));
          } catch {}
        }

        let answers: Record<string, string> | undefined;
        const answersPath = path.join(ticketDir, 'answers.json');
        if (currentStats['answers.json']) {
          try {
            answers = JSON.parse(fs.readFileSync(answersPath, 'utf-8'));
          } catch {}
        }

        let inlineComments: any[] | undefined;
        if (currentStats['inline-comments.json'] || currentStats['inline_comments.json']) {
          const merged = this.readInlineCommentsFromDir(ticketDir);
          if (merged.length > 0 || currentStats['inline-comments.json'] || currentStats['inline_comments.json']) {
            inlineComments = merged;
          }
        }

        let lease: TicketLease | null = null;
        const leasePath = path.join(ticketDir, 'lease.json');
        if (currentStats['lease.json']) {
          try {
            const parsedLease: TicketLease = JSON.parse(fs.readFileSync(leasePath, 'utf-8'));
            const expMs = Date.parse(parsedLease.expiresAt);
            if (!isNaN(expMs) && expMs <= Date.now()) {
              try {
                fs.unlinkSync(leasePath);
                delete currentStats['lease.json'];
              } catch {}
            } else {
              parsedLease.project = effectiveLoc.project.code;
              parsedLease.ticketId = meta.id;
              parsedLease.ticketKey = `${effectiveLoc.project.code}-${meta.id}`;
              lease = parsedLease;
            }
          } catch {}
        }
        if (lease) {
          meta.lease = lease;
        } else {
          delete meta.lease;
        }

        // Verify no concurrent CLI/API write modified files in this directory mid-read
        const seqAfter = (this.dirMutationSeq.get(resolvedTicketDir) ?? 0) + this.globalInvalidationSeq;
        if (seqAfter !== seqBefore && attempt < 2) {
          continue;
        }
        let changedDuringRead = false;
        const postCheckFiles = currentStats['detail.md'] ? ['meta.json', 'detail.md'] : ['meta.json'];
        for (const f of postCheckFiles) {
          const p = path.join(ticketDir, f);
          let postStat: { mtimeMs: number; size: number } | undefined;
          try {
            const st = fs.statSync(p, { throwIfNoEntry: false });
            if (st) postStat = { mtimeMs: st.mtimeMs, size: st.size };
          } catch {}
          const preStat = currentStats[f];
          if (Boolean(preStat) !== Boolean(postStat)) {
            changedDuringRead = true;
            break;
          }
          if (preStat && postStat && (preStat.mtimeMs !== postStat.mtimeMs || preStat.size !== postStat.size)) {
            changedDuringRead = true;
            break;
          }
        }
        if (changedDuringRead && attempt < 2) {
          continue;
        }

        const ticketObj: EsedreTicket = {
          meta,
          detail,
          planMarkdown,
          comments,
          answers,
          inlineComments,
          lease,
          projectDescriptor: effectiveLoc.project,
        };
        normalizeTicketFields(ticketObj);
        if (!ticketObj.meta.estimatedEffort) {
          ticketObj.meta.estimatedEffort = '2.0 - 4.0 hours';
        }
        this.enrichTicketLinks(ticketObj, locations);
        ticketObj.sha1 = computeTicketHash(ticketObj);
        ticketObj.lastHash = ticketObj.sha1;

        const existingCached = this.ticketMemoryCache.get(resolvedTicketDir);
        if (existingCached && existingCached.mutationSeq > seqAfter) {
          return existingCached.ticket;
        }

        const searchText = buildTicketSearchText(ticketObj);
        this.ticketMemoryCache.set(resolvedTicketDir, {
          ticket: ticketObj,
          stats: currentStats,
          mutationSeq: seqAfter,
          searchText,
        });
        this.dirtyDiskCacheDirs.add(path.resolve(loc.ticketsDir));

        return ticketObj;
      } catch {
        if (attempt < 2) continue;
        return null;
      }
    }

    return null;
  }

  public async listTickets(filter?: ListTicketsFilter): Promise<EsedreTicket[]> {
    const locations = this.resolveProjectLocations();
    const tickets: EsedreTicket[] = [];
    const processedSharedTickets = new Set<string>();

    const codeToDescriptor = new Map<string, ProjectDescriptor>();
    const idToDescriptor = new Map<number | string, ProjectDescriptor>();
    for (const l of locations) {
      codeToDescriptor.set(l.project.code.toLowerCase(), l.project);
      if (l.project.id !== undefined) {
        idToDescriptor.set(l.project.id, l.project);
        idToDescriptor.set(String(l.project.id), l.project);
      }
    }

    const rawStatusFilter = typeof filter?.status === 'string' ? filter.status.trim().toLowerCase() : '';
    const rawReleaseFilter = typeof filter?.release === 'string' ? filter.release.trim().toLowerCase() : '';
    const isReleaseQueryIncludingCompleted =
      Boolean(rawReleaseFilter) && rawReleaseFilter !== 'none' && rawReleaseFilter !== 'unassigned';
    const isExplicitClosedQuery =
      rawStatusFilter === 'completed' ||
      rawStatusFilter === 'complete' ||
      rawStatusFilter === 'rejected' ||
      rawStatusFilter === 'closed' ||
      (isReleaseQueryIncludingCompleted && rawStatusFilter !== 'active' && rawStatusFilter !== 'open');

    for (const loc of locations) {
      if (filter?.project && filter.project.trim().toLowerCase() !== 'all') {
        if (!isProjectMatch(loc.project.code, filter.project)) {
          continue;
        }
      }
      if (
        !loc.isSharedDir &&
        filter?.allowedProjects &&
        filter.allowedProjects.length > 0 &&
        !filter.allowedProjects.includes('*') &&
        !isProjectAuthorized(loc.project.code, filter.allowedProjects)
      ) {
        continue;
      }

      if (!fs.existsSync(loc.ticketsDir)) continue;

      this.ensureLocationDiskCacheLoaded(loc, locations, codeToDescriptor, idToDescriptor);

      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(loc.ticketsDir, { withFileTypes: true });
      } catch {
        continue;
      }

      const activeDirNames = new Set<string>();

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const num = parseInt(entry.name, 10);
        if (isNaN(num)) continue;

        activeDirNames.add(entry.name);
        const ticketDir = path.join(loc.ticketsDir, entry.name);

        if (loc.isSharedDir) {
          const key = `${loc.ticketsDir}:${entry.name}`;
          if (processedSharedTickets.has(key)) continue;
          processedSharedTickets.add(key);
        }

        const ticketObj = this.readTicketFromDir(
          ticketDir,
          num,
          loc,
          locations,
          codeToDescriptor,
          idToDescriptor
        );
        if (!ticketObj) continue;

        const meta = ticketObj.meta;

        if (filter?.project && filter.project.trim().toLowerCase() !== 'all') {
          if (!isProjectMatch(meta.project, filter.project)) {
            continue;
          }
        }
        if (
          filter?.allowedProjects &&
          filter.allowedProjects.length > 0 &&
          !filter.allowedProjects.includes('*') &&
          meta.project &&
          !isProjectAuthorized(meta.project, filter.allowedProjects)
        ) {
          continue;
        }
        if (filter?.includeCompleted === false && !isExplicitClosedQuery && isTerminalTicketStatus(meta.status)) {
          continue;
        }

        if (filter?.milestone !== undefined) {
          if (isClearSentinel(filter.milestone)) {
            if (meta.milestone) continue;
          } else {
            const targetLoc =
              (meta.project &&
                locations.find((l) => l.project.code.toLowerCase() === meta.project!.toLowerCase())) ||
              loc;
            if (
              !this.matchesMilestoneFilter(
                meta.milestone,
                targetLoc,
                filter.milestone,
                filter.project,
                locations
              )
            ) {
              continue;
            }
          }
        }

        if (filter?.featureFlag !== undefined) {
          if (isClearSentinel(filter.featureFlag)) {
            if (meta.featureFlag) continue;
          } else if (!meta.featureFlag || meta.featureFlag.toLowerCase() !== filter.featureFlag.trim().toLowerCase()) {
            continue;
          }
        }
        if (filter?.release !== undefined) {
          if (!matchesReleaseFilter(meta.release, meta.status, filter.release, Boolean(rawStatusFilter))) {
            continue;
          }
        }
        if (filter?.status && !matchesTicketStatusFilter(meta.status, filter.status)) {
          continue;
        }
        const filterCatRaw = filter?.type || filter?.category;
        if (filterCatRaw && (meta.type || meta.category || '').toLowerCase() !== (normalizeTicketType(filterCatRaw) || String(filterCatRaw).trim()).toLowerCase()) {
          continue;
        }
        if (filter?.priority !== undefined) {
          const fPrio = String(filter.priority).trim().toLowerCase();
          if (isClearSentinel(filter.priority)) {
            if (meta.priority) {
              continue;
            }
          } else {
            if (!meta.priority || meta.priority.toLowerCase() !== fPrio) {
              continue;
            }
          }
        }
        if (filter?.search) {
          const cachedRecord = this.ticketMemoryCache.get(path.resolve(ticketDir));
          if (cachedRecord) {
            if (!matchesCachedTicketSearch(cachedRecord, filter.search)) {
              continue;
            }
          } else if (
            !matchesCachedTicketSearch(
              {
                ticket: ticketObj,
                stats: {},
                mutationSeq: 0,
                searchText: buildTicketSearchText(ticketObj),
              },
              filter.search
            )
          ) {
            continue;
          }
        }

        if (filter?.isBlocked !== undefined && Boolean(ticketObj.isBlocked) !== Boolean(filter.isBlocked)) {
          continue;
        }
        if (filter?.linkedTo) {
          const target = filter.linkedTo.trim().toLowerCase();
          const hasLink = ticketObj.meta.links?.some((l) => {
            const tk = l.targetKey.toLowerCase();
            const idStr = String(l.targetId);
            return tk === target || idStr === target;
          });
          if (!hasLink) {
            continue;
          }
        }

        if (filter?.leased !== undefined) {
          const hasActiveLease = Boolean(ticketObj.lease);
          if (hasActiveLease !== Boolean(filter.leased)) {
            continue;
          }
        }
        if (filter?.leasedBy) {
          const holderFilter = filter.leasedBy.trim().toLowerCase();
          if (!ticketObj.lease || ticketObj.lease.holder.toLowerCase() !== holderFilter) {
            continue;
          }
        }

        tickets.push(ticketObj);
      }

      // Tombstone pruning for this location: remove any cache entries for deleted ticket folders
      const locResolvedDir = path.resolve(loc.ticketsDir);
      for (const cachedPath of Array.from(this.ticketMemoryCache.keys())) {
        if (cachedPath.startsWith(locResolvedDir + path.sep)) {
          const folderName = path.basename(cachedPath);
          if (!activeDirNames.has(folderName)) {
            this.ticketMemoryCache.delete(cachedPath);
            this.dirtyDiskCacheDirs.add(locResolvedDir);
          }
        }
      }
    }

    this.flushDirtyDiskCaches(locations);

    return tickets.sort((a, b) => {
      if (a.meta.project !== b.meta.project) {
        return (a.meta.project || '').localeCompare(b.meta.project || '');
      }
      return a.meta.id - b.meta.id;
    });
  }

  public async getTicket(id: number | string): Promise<EsedreTicket | null> {
    const locInfo = this.findTicketLocation(id);
    if (!locInfo) return null;
    const locations = this.resolveProjectLocations();
    this.ensureLocationDiskCacheLoaded(locInfo.loc, locations);
    const ticket = this.readTicketFromDir(locInfo.ticketDir, locInfo.id, locInfo.loc, locations);
    this.flushDirtyDiskCaches(locations);
    return ticket;
  }

  private extractSummaryFromAliasSection(text: string): string {
    const match = text.match(
      /(?:^|\n)[ \t]*(?:##|###)\s*(?:Problem(?:\s+Statement)?|Overview|Background|Context|Motivation|Description|Issue|Symptom|Goal|Objective|Executive\s+Summary)\s*\n([\s\S]*?)(?=\n[ \t]*(?:##|###|#)\s+|$)/i
    );
    if (!match) return '';
    return this.stripSummaryPlaceholder(match[1]);
  }

  private extractBreakdownItemsFromBlock(block: string, allowProseFallback: boolean = true): string[] {
    const items: string[] = [];
    const lines = block.split('\n');
    let currentItem = '';
    let sawListLine = false;
    let inCodeBlock = false;
    for (const line of lines) {
      if (line.trim().startsWith('```')) {
        inCodeBlock = !inCodeBlock;
        continue;
      }
      if (inCodeBlock) continue;
      if (/^[ \t]*---+[ \t]*$/.test(line)) continue;
      const numberedMatch = line.match(/^\s*\d+\.\s+(.*)$/);
      if (numberedMatch) {
        sawListLine = true;
        if (currentItem) items.push(currentItem);
        currentItem = numberedMatch[1].trim();
      } else if (/^\s*[-*•]\s+/.test(line)) {
        sawListLine = true;
        const bulletText = line.trim().replace(/^[-*•]\s+/, '').trim();
        if (/^\s{2,}[-*•]\s+/.test(line) && currentItem) {
          currentItem += '\n  - ' + bulletText;
        } else {
          if (currentItem) {
            items.push(currentItem);
            currentItem = '';
          }
          items.push(bulletText);
        }
      } else if (currentItem && line.trim()) {
        currentItem += ' ' + line.trim();
      }
    }
    if (currentItem) items.push(currentItem);

    if (!sawListLine && items.length === 0 && allowProseFallback) {
      const paragraphs = block
        .split(/\n\s*\n/)
        .map((p) =>
          p
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l && !/^---+\s*$/.test(l) && !l.startsWith('```') && !l.startsWith('|'))
            .join(' ')
            .trim()
        )
        .filter(
          (p) =>
            Boolean(p) &&
            !/^(?:Details to be populated during planning|Architecture specifications to be documented|None|None recorded at initialization|N\/A|Summary to be defined)\.?$/i.test(
              p
            )
        );
      items.push(...paragraphs);
    }
    return items;
  }

  private extractTechAndQuestionItemsFromBlock(
    block: string,
    technicalDetails: string[],
    openQuestions: string[],
    mode: 'tech' | 'questions'
  ): void {
    const lines = block.split('\n');
    let sawListLine = false;
    let inCodeBlock = false;
    for (const line of lines) {
      if (line.trim().startsWith('```')) {
        inCodeBlock = !inCodeBlock;
        continue;
      }
      if (inCodeBlock) continue;
      if (/^[ \t]*---+[ \t]*$/.test(line)) continue;
      const itemMatch = line.match(/^\s*(?:\d+\.|\*|-|•)\s+(.*)/);
      if (!itemMatch) continue;
      sawListLine = true;
      const content = itemMatch[1].trim();
      if (!content) continue;
      if (mode === 'questions' || /^\*\*Open Questions?\*\*:\s*/i.test(content)) {
        const q = content.replace(/^\*\*Open Questions?\*\*:\s*/i, '').trim();
        if (q && !/^(?:None|None recorded at initialization|N\/A)\.?$/i.test(q)) {
          openQuestions.push(q);
        }
      } else {
        const td = content.replace(/^\*\*Technical Details?\*\*:\s*/i, '').trim();
        if (td && !/^Architecture specifications to be documented\.?$/i.test(td)) {
          technicalDetails.push(td);
        }
      }
    }

    if (!sawListLine) {
      const paragraphs = block
        .split(/\n\s*\n/)
        .map((p) =>
          p
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l && !/^---+\s*$/.test(l) && !l.startsWith('```') && !l.startsWith('|'))
            .join(' ')
            .trim()
        )
        .filter(
          (p) =>
            Boolean(p) &&
            !/^(?:Architecture specifications to be documented|None|None recorded at initialization|N\/A|Summary to be defined)\.?$/i.test(
              p
            )
        );
      for (const p of paragraphs) {
        if (mode === 'questions') {
          openQuestions.push(p);
        } else {
          technicalDetails.push(p);
        }
      }
    }
  }

  private parseDetailSections(raw: string): {
    summary: string | undefined;
    breakdown: string[];
    technicalDetails: string[];
    openQuestions: string[];
  } {
    const sections: Array<{ title: string; body: string }> = [];
    const lines = raw.split('\n');
    let currentTitle: string | null = null;
    let currentLines: string[] = [];
    let inCodeBlock = false;

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('```')) {
        inCodeBlock = !inCodeBlock;
      }
      if (!inCodeBlock) {
        const headingMatch = line.match(/^[ \t]*(?:##|###)\s+([^\n]+)$/);
        if (headingMatch) {
          if (currentTitle !== null) {
            sections.push({ title: currentTitle, body: currentLines.join('\n') });
          }
          currentTitle = headingMatch[1].trim();
          currentLines = [];
          continue;
        }
        if (/^[ \t]*#\s+[^\n]+$/.test(line) && currentTitle !== null) {
          sections.push({ title: currentTitle, body: currentLines.join('\n') });
          currentTitle = null;
          currentLines = [];
          continue;
        }
      }
      if (currentTitle !== null) {
        currentLines.push(line);
      }
    }
    if (currentTitle !== null) {
      sections.push({ title: currentTitle, body: currentLines.join('\n') });
    }

    let summary: string | undefined;
    let rawSummaryPlaceholder: string | undefined;
    const breakdown: string[] = [];
    const technicalDetails: string[] = [];
    const openQuestions: string[] = [];
    const deferredProblemSections: Array<{ title: string; body: string }> = [];

    const canonicalSummaryRe = /^(?:Summary|Rationale)$/i;
    const overviewAliasRe = /^(?:Overview|Background|Context|Description|Executive\s+Summary)$/i;
    const problemAliasRe = /^(?:Problem(?:\s+Statement)?|Issue|Symptom|Motivation|Goal|Objective)$/i;
    const breakdownRe =
      /^(?:(?:Feature|Task|Fix|Implementation|Work|Scope|Deliverables?|Action|Change|Step|Requirement|Component|Module|Design|Architecture|Bug)\s+Breakdown|Breakdown|Proposed\s+(?:Solutions?|Fix(?:es)?|Changes?|Approach|Implementation|Design|Plan|Work|Resolution)|Solutions?|Proposals?|Resolution|Deliverables?|Action\s+Items?|Steps?|Implementation\s+Steps?|Reproduction\s+Steps?|Steps?\s+to\s+Reproduce|Repro\s+Steps?|Requirements?|Acceptance\s+Criteria|Scope|Changes?|Key\s+Changes?|What\s+Changed|Objectives?|Goals?|Tasks?|Todo|To-Do|Work\s+Items?)$/i;
    const combinedTechQuestionsRe = /^Technical Details?\s*(?:&|and)\s*Open Questions?$/i;
    const techRe =
      /^(?:Technical Details?(?!\s*(?:&|and)\s*Open Questions?)(?:\s*(?:&|and)\s*Architecture)?|Architecture(?:\s*(?:&|and)\s*(?:Design|Technical\s+Details?))?|Root\s+Cause(?:\s*(?:&|and)\s*[^\n]+|\s+Analysis)?|Technical\s+(?:Approach|Notes?|Analysis|Context|Background|Design|Specifications?|Specs?)|Implementation\s+(?:Details?|Notes?|Approach|Design)|Design(?:\s+Notes?|\s+Details?)?|Verification(?:\s+Plan|\s+Steps?|\s+Notes?)?|Testing(?:\s+Plan|\s+Strategy|\s+Notes?)?|Impact(?:\s+Analysis)?|Edge\s+Cases?|Risks?(?:\s*(?:&|and)\s*Mitigations?)?)$/i;
    const questionsRe =
      /^(?:Open Questions?(?:\s*(?:&|and)\s*Decisions)?|Decisions?(?:\s*(?:&|and)\s*Open Questions?)?|Questions?|Unresolved\s+Questions?|Trade-?offs?)$/i;

    for (const sec of sections) {
      const title = sec.title;
      const body = sec.body;

      if (canonicalSummaryRe.test(title)) {
        const rawText = body.trim();
        const cleaned = this.stripSummaryInlineMetadata(this.stripSummaryPlaceholder(rawText)).cleaned;
        if (cleaned && !summary) {
          summary = cleaned;
        } else if (cleaned && cleaned !== summary) {
          deferredProblemSections.push({ title, body: cleaned });
        } else if (!rawSummaryPlaceholder && rawText) {
          rawSummaryPlaceholder = rawText;
        }
      } else if (overviewAliasRe.test(title)) {
        const cleaned = this.stripSummaryInlineMetadata(this.stripSummaryPlaceholder(body.trim())).cleaned;
        if (cleaned && !summary) {
          summary = cleaned;
        } else if (cleaned && cleaned !== summary) {
          deferredProblemSections.push({ title, body: cleaned });
        }
      } else if (problemAliasRe.test(title)) {
        const cleaned = this.stripSummaryInlineMetadata(this.stripSummaryPlaceholder(body.trim())).cleaned;
        if (cleaned && !summary) {
          summary = cleaned;
        } else if (cleaned) {
          deferredProblemSections.push({ title, body: cleaned });
        }
      } else if (breakdownRe.test(title)) {
        breakdown.push(...this.extractBreakdownItemsFromBlock(body, true));
      } else if (combinedTechQuestionsRe.test(title)) {
        this.extractTechAndQuestionItemsFromBlock(body, technicalDetails, openQuestions, 'tech');
      } else if (techRe.test(title)) {
        this.extractTechAndQuestionItemsFromBlock(body, technicalDetails, openQuestions, 'tech');
      } else if (questionsRe.test(title)) {
        this.extractTechAndQuestionItemsFromBlock(body, technicalDetails, openQuestions, 'questions');
      } else {
        // Non-canonical ##/### section: preserve items/prose in breakdown so custom sections are never silently dropped
        const listItems = this.extractBreakdownItemsFromBlock(body, false);
        if (listItems.length > 0) {
          breakdown.push(...listItems);
        } else {
          const proseParagraphs = this.extractBreakdownItemsFromBlock(body, true);
          for (const p of proseParagraphs) {
            breakdown.push(p.startsWith('**') ? p : `**${title}**: ${p}`);
          }
        }
      }
    }

    if (!summary) {
      const { preambleProse } = this.splitDetailPreamble(raw);
      if (preambleProse) {
        summary = preambleProse;
      } else if (rawSummaryPlaceholder) {
        summary = rawSummaryPlaceholder;
      }
    }

    for (let i = deferredProblemSections.length - 1; i >= 0; i--) {
      const prob = deferredProblemSections[i];
      if (prob.body !== summary) {
        const items = this.extractBreakdownItemsFromBlock(prob.body, false);
        if (items.length > 0) {
          breakdown.unshift(...items);
        } else {
          const singleLine = prob.body.replace(/\s*\n\s*/g, ' ').trim();
          if (singleLine) {
            breakdown.unshift(`**${prob.title}**: ${singleLine}`);
          }
        }
      }
    }

    return { summary, breakdown, technicalDetails, openQuestions };
  }

  private parseDetailMarkdown(rawInput: string): TicketDetail {
    const raw = rawInput.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const titleMatch = raw.match(/^#\s*(?:Ticket\s*#?\d+\s*:\s*|\d+\s*:\s*)?([^\n]+)/im);
    const title = titleMatch ? titleMatch[1].trim() : 'Untitled Ticket';

    const typeMatch = raw.match(/\*\*(?:Type|Category)\*\*:\s*([^\n]+)/i);
    const type = (typeMatch ? typeMatch[1].trim() : 'Feature') as TicketType;
    const category = type;

    const complexityMatch = raw.match(/\*\*Complexity\*\*:\s*([^\n]+)/i);
    const rawComplexity = complexityMatch ? normalizeDashesAndMojibake(complexityMatch[1].replace(/  +$/, '').trim()) : undefined;
    const complexity = rawComplexity && rawComplexity.toLowerCase() !== 'undefined' && rawComplexity.toLowerCase() !== 'null'
      ? normalizeComplexity(rawComplexity)
      : 'Medium';

    const effortMatch = raw.match(/\*\*(?:Estimated\s+)?Effort\*\*:\s*([^\n]+)/i);
    const rawEffort = effortMatch ? normalizeDashesAndMojibake(effortMatch[1].replace(/  +$/, '').trim()) : undefined;
    const estimatedEffort = rawEffort && rawEffort.toLowerCase() !== 'undefined' && rawEffort.toLowerCase() !== 'null'
      ? rawEffort
      : '2.0 - 4.0 hours';

    const parsedSections = this.parseDetailSections(raw);
    const priorityMatchEarly = raw.match(/\*\*Priority\*\*:\s*([^\n]+)/i);
    const priorityEarly = priorityMatchEarly ? normalizePriority(priorityMatchEarly[1].trim()) : undefined;
    if (parsedSections) {
      return {
        title,
        type,
        category,
        priority: priorityEarly,
        complexity,
        estimatedEffort,
        summary: parsedSections.summary,
        breakdown: parsedSections.breakdown,
        technicalDetails: parsedSections.technicalDetails,
        openQuestions: parsedSections.openQuestions,
        raw,
      };
    }
    let summary: string | undefined;
    const summaryMatch = raw.match(/(?:##|###)\s*(?:Summary|Rationale)\s*\n([\s\S]*?)(?=\n##|\n###|\n#|$)/i);
    if (summaryMatch) {
      const rawSummary = summaryMatch[1].trim();
      const cleaned = this.stripSummaryPlaceholder(rawSummary);
      summary = cleaned || rawSummary;
    } else {
      const { preambleProse } = this.splitDetailPreamble(raw);
      if (preambleProse) {
        summary = preambleProse;
      }
    }

    const breakdown: string[] = [];
    const breakdownMatch = raw.match(/(?:##|###)\s*(?:Feature|Task|Fix|Implementation)\s+Breakdown\s*\n([\s\S]*?)(?=\n##|\n###|\n#|$)/i);
    if (breakdownMatch) {
      const lines = breakdownMatch[1].split('\n');
      let currentItem = '';
      for (const line of lines) {
        const numberedMatch = line.match(/^\s*\d+\.\s+(.*)$/);
        if (numberedMatch) {
          if (currentItem) breakdown.push(currentItem);
          currentItem = numberedMatch[1].trim();
        } else if (/^\s*[-*•]\s+/.test(line)) {
          const bulletText = line.trim().replace(/^[-*•]\s+/, '').trim();
          if (/^\s{2,}[-*•]\s+/.test(line) && currentItem) {
            currentItem += '\n  - ' + bulletText;
          } else {
            if (currentItem) {
              breakdown.push(currentItem);
              currentItem = '';
            }
            breakdown.push(bulletText);
          }
        } else if (currentItem && line.trim()) {
          currentItem += ' ' + line.trim();
        }
      }
      if (currentItem) breakdown.push(currentItem);
    }

    const technicalDetails: string[] = [];
    const openQuestions: string[] = [];

    // 1. Combined heading: ### Technical Detail(s) & Open Questions
    const combinedMatch = raw.match(/(?:##|###)\s*Technical Details?\s*&\s*Open Questions?\s*\n+([\s\S]*?)(?=\n###|\n---|\n##|\n#|$)/i);
    if (combinedMatch) {
      const lines = combinedMatch[1].split('\n');
      for (const line of lines) {
        const itemMatch = line.match(/^\s*(?:\d+\.|\*|-|•)\s+(.*)/);
        if (!itemMatch) continue;
        const content = itemMatch[1].trim();
        if (!content) continue;
        if (/^\*\*Open Questions?\*\*:\s*/i.test(content)) {
          const q = content.replace(/^\*\*Open Questions?\*\*:\s*/i, '').trim();
          if (q && !/^(?:None|None recorded at initialization|N\/A)\.?$/i.test(q)) {
            openQuestions.push(q);
          }
        } else {
          const td = content.replace(/^\*\*Technical Details?\*\*:\s*/i, '').trim();
          if (td && !/^Architecture specifications to be documented\.?$/i.test(td)) {
            technicalDetails.push(td);
          }
        }
      }
    }

    // 2. Standalone Technical Details / Architecture heading
    const techMatch = raw.match(/(?:##|###)\s*(?:Technical Details?(?!\s*&\s*Open Questions?)(?:\s*&\s*Architecture)?|Architecture)\s*\n+([\s\S]*?)(?=\n###|\n---|\n##|\n#|$)/i);
    if (techMatch) {
      const lines = techMatch[1].split('\n');
      for (const line of lines) {
        const itemMatch = line.match(/^\s*(?:\d+\.|\*|-|•)\s+(.*)/);
        if (!itemMatch) continue;
        const content = itemMatch[1].trim();
        if (!content) continue;
        if (/^\*\*Open Questions?\*\*:\s*/i.test(content)) {
          const q = content.replace(/^\*\*Open Questions?\*\*:\s*/i, '').trim();
          if (q && !/^(?:None|None recorded at initialization|N\/A)\.?$/i.test(q)) {
            openQuestions.push(q);
          }
        } else {
          const td = content.replace(/^\*\*Technical Details?\*\*:\s*/i, '').trim();
          if (td && !/^Architecture specifications to be documented\.?$/i.test(td)) {
            technicalDetails.push(td);
          }
        }
      }
    }

    // 3. Standalone Open Questions / Decisions heading
    const questionsMatch = raw.match(/(?:##|###)\s*(?:Open Questions?(?:\s*&\s*Decisions)?|Decisions)\s*\n+([\s\S]*?)(?=\n###|\n---|\n##|\n#|$)/i);
    if (questionsMatch) {
      const lines = questionsMatch[1].split('\n');
      for (const line of lines) {
        const itemMatch = line.match(/^\s*(?:\d+\.|\*|-|•)\s+(.*)/);
        if (!itemMatch) continue;
        const content = itemMatch[1].trim().replace(/^\*\*Open Questions?\*\*:\s*/i, '').trim();
        if (content && !/^(?:None|None recorded at initialization|N\/A)\.?$/i.test(content)) {
          openQuestions.push(content);
        }
      }
    }

    const priorityMatch = raw.match(/\*\*Priority\*\*:\s*([^\n]+)/i);
    const priority = priorityMatch ? normalizePriority(priorityMatch[1].trim()) : undefined;

    return {
      title,
      type,
      category,
      priority,
      complexity,
      estimatedEffort,
      summary,
      breakdown,
      technicalDetails,
      openQuestions,
      raw,
    };
  }

  private static readonly PREAMBLE_META_LINE_RE =
    /^[ \t]*(?:[-*•]\s+)?\*\*(?:Project|Type|Category|Priority|Milestone|Complexity|(?:Estimated\s+)?Effort|Status|(?:Feature\s+)?Flag|Submitted\s+By)\*\*:\s*[^\n]*$/i;

  private static readonly INLINE_SUMMARY_META_LINE_RE =
    /^[ \t]*\*\*(?:Project|Type|Category|Priority|Milestone|Complexity|(?:Estimated\s+)?Effort|Status|(?:Feature\s+)?Flag|Submitted\s+By)\*\*:\s*[^\n]*$/i;

  private stripSummaryInlineMetadata(text: string): { cleaned: string; strippedMetaBlock: boolean } {
    if (!text) return { cleaned: '', strippedMetaBlock: false };
    const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    let end = lines.length;
    let hadTrailingDivider = false;

    while (end > 0) {
      const trimmed = lines[end - 1].trim();
      if (!trimmed) {
        end--;
      } else if (/^---+\s*$/.test(trimmed)) {
        hadTrailingDivider = true;
        end--;
      } else {
        break;
      }
    }

    let scan = end;
    let metaLineCount = 0;
    let firstMetaIdx = -1;
    while (scan > 0) {
      const rawLine = lines[scan - 1];
      const trimmed = rawLine.trim();
      if (!trimmed || /^---+\s*$/.test(trimmed)) {
        scan--;
        continue;
      }
      if (FilesystemStorageAdapter.INLINE_SUMMARY_META_LINE_RE.test(rawLine)) {
        metaLineCount++;
        firstMetaIdx = scan - 1;
        scan--;
        continue;
      }
      break;
    }

    let strippedMetaBlock = false;
    if (firstMetaIdx >= 0) {
      const precededByBlankOrDivider =
        firstMetaIdx === 0 ||
        !lines[firstMetaIdx - 1].trim() ||
        /^---+\s*$/.test(lines[firstMetaIdx - 1].trim());
      if (precededByBlankOrDivider && (metaLineCount >= 2 || (metaLineCount >= 1 && hadTrailingDivider))) {
        end = firstMetaIdx;
        strippedMetaBlock = true;
        while (end > 0) {
          const trimmed = lines[end - 1].trim();
          if (!trimmed || /^---+\s*$/.test(trimmed)) {
            end--;
          } else {
            break;
          }
        }
      }
    }

    let start = 0;
    while (start < end) {
      const trimmed = lines[start].trim();
      if (!trimmed || /^---+\s*$/.test(trimmed)) {
        start++;
      } else {
        break;
      }
    }

    return {
      cleaned: lines.slice(start, end).join('\n').trim(),
      strippedMetaBlock,
    };
  }

  private reconcileDetailMetadataHeaders(
    content: string,
    meta: TicketMeta,
    updates?: Partial<UpdateTicketInput>,
    syncAll: boolean = false
  ): string {
    const normalizedContent = content.replace(/^\uFEFF/, '');
    const sectionSplitMatch = normalizedContent.match(/\n(?=(?:##|###)\s+)/);
    const splitIdx =
      sectionSplitMatch && sectionSplitMatch.index !== undefined
        ? sectionSplitMatch.index
        : normalizedContent.length;
    let preamble = normalizedContent.slice(0, splitIdx);
    let bodySection = normalizedContent.slice(splitIdx);

    // Heal misplaced legacy inline metadata blocks inside ### Summary (e.g. from pre-9532806 or **Project**: preambles)
    const summaryBlockMatch = bodySection.match(
      /^(\n?[ \t]*(?:##|###)\s*(?:Summary|Rationale)[ \t]*\r?\n)([\s\S]*?)(?=\n[ \t]*(?:##|###|#)\s+|$)/i
    );
    if (summaryBlockMatch) {
      const { cleaned, strippedMetaBlock } = this.stripSummaryInlineMetadata(summaryBlockMatch[2]);
      if (strippedMetaBlock) {
        const trailingSection = bodySection.slice(summaryBlockMatch[0].length);
        const rebuiltSummary = cleaned || 'Summary to be defined.';
        bodySection = `${summaryBlockMatch[1]}${rebuiltSummary}\n${trailingSection ? `\n${trailingSection.replace(/^\n+/, '')}` : ''}`;

        const preambleHasMeta = /\*\*(?:Type|Category|Priority|Milestone|Complexity|(?:Estimated\s+)?Effort|Status)\*\*:/i.test(
          preamble
        );
        if (!preambleHasMeta && /^#\s+[^\n]+/m.test(preamble)) {
          const effectiveType = meta.type || meta.category;
          const statusLine = meta.status && meta.status !== 'Planned' ? `**Status**: ${meta.status}  \n` : '';
          const priorityLine = meta.priority ? `**Priority**: ${meta.priority}  \n` : '';
          const milestoneLine = meta.milestone ? `**Milestone**: ${meta.milestone}  \n` : '';
          const comp =
            meta.complexity && meta.complexity !== 'undefined' && meta.complexity !== 'null'
              ? meta.complexity
              : 'Medium';
          const eff =
            meta.estimatedEffort && meta.estimatedEffort !== 'undefined' && meta.estimatedEffort !== 'null'
              ? meta.estimatedEffort
              : '2.0 - 4.0 hours';
          const needsTrailingNewline = !preamble.endsWith('\n');
          const metaBlock = `**Type**: ${effectiveType}  \n${statusLine}${priorityLine}${milestoneLine}**Complexity**: ${comp}  \n**Estimated Effort**: ${eff}  ${needsTrailingNewline ? '\n' : ''}`;
          preamble = preamble.replace(/^(#\s+[^\n]+)/m, `$1\n${metaBlock}`);
        }
      }
    }

    const replaceAndDedupeLine = (
      text: string,
      lineRegex: RegExp,
      formatReplacement: (lead: string, label: string) => string
    ): { text: string; matched: boolean } => {
      let seen = false;
      const next = text.replace(lineRegex, (_full, lead = '', label = '') => {
        if (!seen) {
          seen = true;
          return formatReplacement(lead, label);
        }
        return '__ESEDRE_DEDUPE_REMOVE__';
      });
      return {
        text: next.replace(/\n?__ESEDRE_DEDUPE_REMOVE__[ \t]*\r?/g, ''),
        matched: seen,
      };
    };

    if (syncAll || updates?.title) {
      preamble = preamble.replace(
        /^#\s*(?:Ticket\s*#?\d+\s*:\s*|\d+\s*:\s*)?[^\n]+/im,
        `# Ticket #${meta.id}: ${meta.title}`
      );
    }

    if (syncAll || updates?.type || updates?.category) {
      const effectiveType = meta.type || meta.category;
      const preferTypeLabel = Boolean(syncAll || updates?.type || updates?.category);
      preamble = replaceAndDedupeLine(
        preamble,
        /^([ \t]*(?:[-*•]\s+)?)\*\*(Type|Category)\*\*:\s*[^\n\r]*/gim,
        (lead, label) => `${lead}**${preferTypeLabel ? 'Type' : label}**: ${effectiveType}${lead.trim() ? '' : '  '}`
      ).text;
    }

    if (syncAll || updates?.status) {
      preamble = replaceAndDedupeLine(
        preamble,
        /^([ \t]*(?:[-*•]\s+)?)\*\*(Status)\*\*:\s*[^\n\r]*/gim,
        (lead) => `${lead}**Status**: ${meta.status}${lead.trim() ? '' : '  '}`
      ).text;
    }

    if (syncAll || (updates && 'priority' in updates)) {
      if (meta.priority) {
        const res = replaceAndDedupeLine(
          preamble,
          /^([ \t]*(?:[-*•]\s+)?)\*\*(Priority)\*\*:\s*[^\n\r]*/gim,
          (lead) => `${lead}**Priority**: ${meta.priority}${lead.trim() ? '' : '  '}`
        );
        preamble = res.text;
        if (!res.matched && /\*\*(?:Type|Category)\*\*:\s*[^\n]+/i.test(preamble)) {
          preamble = preamble.replace(
            /^([ \t]*(?:[-*•]\s+)?\*\*(?:Type|Category)\*\*:\s*[^\n\r]*)/im,
            `$1\n**Priority**: ${meta.priority}  `
          );
        }
      } else {
        preamble = preamble.replace(/^[ \t]*(?:[-*•]\s+)?\*\*Priority\*\*:\s*[^\n\r]*\r?\n?/gim, '');
      }
    }

    if (syncAll || (updates && 'milestone' in updates)) {
      if (meta.milestone) {
        const res = replaceAndDedupeLine(
          preamble,
          /^([ \t]*(?:[-*•]\s+)?)\*\*(Milestone)\*\*:\s*[^\n\r]*/gim,
          (lead) => `${lead}**Milestone**: ${meta.milestone}${lead.trim() ? '' : '  '}`
        );
        preamble = res.text;
        if (!res.matched && /\*\*(?:Priority|Type|Category)\*\*:\s*[^\n]+/i.test(preamble)) {
          preamble = preamble.replace(
            /^([ \t]*(?:[-*•]\s+)?\*\*(?:Priority|Type|Category)\*\*:\s*[^\n\r]*)/im,
            `$1\n**Milestone**: ${meta.milestone}  `
          );
        }
      } else {
        preamble = preamble.replace(/^[ \t]*(?:[-*•]\s+)?\*\*Milestone\*\*:\s*[^\n\r]*\r?\n?/gim, '');
      }
    }

    if (syncAll || updates?.complexity) {
      if (meta.complexity && meta.complexity !== 'undefined' && meta.complexity !== 'null') {
        preamble = replaceAndDedupeLine(
          preamble,
          /^([ \t]*(?:[-*•]\s+)?)\*\*(Complexity)\*\*:\s*[^\n\r]*/gim,
          (lead) => `${lead}**Complexity**: ${meta.complexity}${lead.trim() ? '' : '  '}`
        ).text;
      }
    }

    if (syncAll || updates?.estimatedEffort) {
      if (meta.estimatedEffort && meta.estimatedEffort !== 'undefined' && meta.estimatedEffort !== 'null') {
        preamble = replaceAndDedupeLine(
          preamble,
          /^([ \t]*(?:[-*•]\s+)?)\*\*((?:Estimated\s+)?Effort)\*\*:\s*[^\n\r]*/gim,
          (lead, label) => `${lead}**${label || 'Estimated Effort'}**: ${meta.estimatedEffort}${lead.trim() ? '' : '  '}`
        ).text;
      }
    }

    return preamble + bodySection;
  }

  private stripSummaryPlaceholder(text?: string): string {
    if (!text) return '';
    const trimmed = text.trim();
    if (/^Summary to be defined\.?$/i.test(trimmed)) {
      return '';
    }
    return trimmed.replace(/^Summary to be defined\.?[ \t]*\r?\n+(?![ \t]*#)/i, '').trim();
  }

  private splitDetailPreamble(content: string): {
    headerBlock: string;
    preambleProse: string;
    sectionsBody: string;
  } {
    const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    let splitIdx = normalized.length;
    let sectionsBody = '';

    if (/^[ \t]*(?:##|###)\s+/.test(normalized)) {
      splitIdx = 0;
      sectionsBody = normalized;
    } else {
      const sectionSplitMatch = normalized.match(/\n(?=(?:##|###)\s+)/);
      if (sectionSplitMatch && sectionSplitMatch.index !== undefined) {
        splitIdx = sectionSplitMatch.index;
        sectionsBody = normalized.slice(splitIdx + 1);
      }
    }

    const preamble = normalized.slice(0, splitIdx);
    const lines = preamble ? preamble.split('\n') : [];
    const headerLines: string[] = [];
    let idx = 0;
    let seenTitle = false;

    while (idx < lines.length) {
      const line = lines[idx];
      const trimmed = line.trim();
      if (!seenTitle && headerLines.every((l) => !l.trim()) && /^#\s+[^\n]+$/.test(trimmed)) {
        seenTitle = true;
        headerLines.push(line);
        idx++;
        continue;
      }
      if (!trimmed || /^---+\s*$/.test(trimmed)) {
        headerLines.push(line);
        idx++;
        continue;
      }
      const isMetaLine = FilesystemStorageAdapter.PREAMBLE_META_LINE_RE.test(line);
      if (isMetaLine) {
        headerLines.push(line);
        idx++;
        continue;
      }
      break;
    }

    const preambleProse = this.stripSummaryPlaceholder(lines.slice(idx).join('\n'));
    return {
      headerBlock: headerLines.join('\n'),
      preambleProse,
      sectionsBody,
    };
  }

  private updateDetailSummarySection(rawContent: string, newSummary: string): string {
    const cleanSummary = normalizeDashesAndMojibake(newSummary).trim() || 'Summary to be defined.';
    if (/(?:##|###)\s*(?:Summary|Rationale)\s*\n/i.test(rawContent)) {
      return rawContent.replace(
        /((?:##|###)\s*(?:Summary|Rationale)\s*\n)([\s\S]*?)(?=\n(?:##|###|#)\s+|$)/i,
        (_match, heading) => `${heading}${cleanSummary}\n\n`
      ).replace(/\n{3,}(?=(?:##|###|#)\s+)/g, '\n\n');
    }
    const { headerBlock, sectionsBody } = this.splitDetailPreamble(rawContent);
    const prefix = headerBlock.trimEnd();
    return `${prefix ? `${prefix}\n\n` : ''}### Summary\n${cleanSummary}\n${sectionsBody ? `\n${sectionsBody.trimStart()}` : ''}`;
  }

  private extractExplicitSummarySectionBody(content: string): string {
    const match = content.match(
      /(?:^|\n)[ \t]*(?:##|###)\s*(?:Summary|Rationale)\s*\n([\s\S]*?)(?=\n[ \t]*(?:##|###|#)\s+|$)/i
    );
    if (!match) return '';
    return this.stripSummaryPlaceholder(match[1]);
  }

  private reconcileDetailSummarySection(
    processed: string,
    fallbackSummary?: string,
    explicitSummary?: string
  ): string {
    const cleanExplicitSummary = this.stripSummaryPlaceholder(explicitSummary);
    const cleanFallbackSummary = this.stripSummaryPlaceholder(fallbackSummary);

    if (/(?:##|###)\s*(?:Summary|Rationale)/i.test(processed)) {
      let next = processed.replace(
        /((?:##|###)\s*(?:Summary|Rationale)\s*\n)Summary to be defined\.?[ \t]*\r?\n+(?![ \t]*#)(?=\S)/i,
        '$1'
      );
      const existingSummaryBody = this.extractExplicitSummarySectionBody(next);
      if (!existingSummaryBody && (cleanExplicitSummary || cleanFallbackSummary)) {
        next = this.updateDetailSummarySection(next, cleanExplicitSummary || cleanFallbackSummary);
      }
      return next;
    }

    const { headerBlock, preambleProse, sectionsBody } = this.splitDetailPreamble(processed);
    const summaryText =
      cleanExplicitSummary ||
      preambleProse ||
      cleanFallbackSummary ||
      this.extractSummaryFromAliasSection(sectionsBody) ||
      'Summary to be defined.';
    const extraBody =
      cleanExplicitSummary && preambleProse && preambleProse !== cleanExplicitSummary
        ? `\n${preambleProse}\n`
        : '';
    return `${headerBlock.trimEnd()}\n\n### Summary\n${summaryText}\n${extraBody}${sectionsBody ? `\n${sectionsBody.trimStart()}` : ''}`;
  }

  private formatHeadlessDetailBody(
    trimmed: string,
    fallbackSummary?: string,
    explicitSummary?: string
  ): string {
    const cleanExplicitSummary = this.stripSummaryPlaceholder(explicitSummary);
    const cleanFallbackSummary = this.stripSummaryPlaceholder(fallbackSummary);
    const hasSummary = /(?:##|###)\s*(?:Summary|Rationale)/i.test(trimmed);
    const hasBreakdown = /(?:##|###)\s*(?:Feature|Task|Fix|Implementation)\s+Breakdown/i.test(trimmed);
    const hasAnySectionHeading = /(?:^|\n)[ \t]*(?:##|###)\s+/.test(trimmed);

    if (hasSummary) {
      let cleaned = trimmed.replace(
        /((?:##|###)\s*(?:Summary|Rationale)\s*\n)Summary to be defined\.?[ \t]*\r?\n+(?![ \t]*#)(?=\S)/i,
        '$1'
      );
      const existingSummaryBody = this.extractExplicitSummarySectionBody(cleaned);
      if (!existingSummaryBody && (cleanExplicitSummary || cleanFallbackSummary)) {
        cleaned = this.updateDetailSummarySection(cleaned, cleanExplicitSummary || cleanFallbackSummary);
      }
      if (!hasBreakdown && !/(?:^|\n)[ \t]*(?:##|###)\s+(?!Summary|Rationale)/i.test(cleaned)) {
        return `${cleaned.trim()}\n`;
      }
      return `${cleaned.trim()}\n`;
    }

    if (hasAnySectionHeading) {
      const { preambleProse, sectionsBody } = this.splitDetailPreamble(trimmed);
      const summaryText =
        cleanExplicitSummary ||
        preambleProse ||
        cleanFallbackSummary ||
        this.extractSummaryFromAliasSection(sectionsBody) ||
        'Summary to be defined.';
      return `### Summary\n${summaryText}\n\n${sectionsBody.trim()}\n`;
    }

    const summaryText = cleanExplicitSummary || cleanFallbackSummary || 'Summary to be defined.';
    if (!hasBreakdown && !trimmed.startsWith('#')) {
      return `### Summary\n${summaryText}\n\n### Feature Breakdown\n${trimmed}\n\n### Technical Details & Architecture\n- Architecture specifications to be documented.\n\n### Open Questions & Decisions\n- None recorded at initialization.\n`;
    }
    return `### Summary\n${summaryText}\n\n${trimmed}\n`;
  }

  private formatTicketDetailMarkdown(
    rawDetail: string,
    meta: TicketMeta,
    fallbackSummary?: string,
    explicitSummary?: string
  ): string {
    const trimmed = rawDetail.replace(/^\uFEFF/, '').trim();
    const effectiveType = meta.type || meta.category;
    const statusLine = meta.status && meta.status !== 'Planned' ? `**Status**: ${meta.status}  \n` : '';
    const priorityLine = meta.priority ? `**Priority**: ${meta.priority}  \n` : '';
    const milestoneLine = meta.milestone ? `**Milestone**: ${meta.milestone}  \n` : '';

    if (/^#\s+[^\n]+/m.test(trimmed)) {
      let processed = trimmed.replace(/^#\s+[^\n]+/m, `# Ticket #${meta.id}: ${meta.title}`);
      const preambleCheck = processed.split(/\n(?=(?:##|###)\s+)/)[0];
      const hasAnyMetaLine =
        /\*\*(?:Type|Category|Priority|Milestone|Complexity|(?:Estimated\s+)?Effort|Status)\*\*:/i.test(
          preambleCheck
        );
      if (!hasAnyMetaLine) {
        const eff = (meta.estimatedEffort && meta.estimatedEffort !== 'undefined' && meta.estimatedEffort !== 'null')
          ? meta.estimatedEffort
          : '2.0 - 4.0 hours';
        const comp = (meta.complexity && meta.complexity !== 'undefined' && meta.complexity !== 'null')
          ? meta.complexity
          : 'Medium';
        const metaBlock = `\n**Type**: ${effectiveType}  \n${statusLine}${priorityLine}${milestoneLine}**Complexity**: ${comp}  \n**Estimated Effort**: ${eff}  \n`;
        processed = processed.replace(/^(# Ticket[^\n]+\n)/m, `$1${metaBlock}`);
      } else if (!/\*\*(?:Type|Category)\*\*:/i.test(preambleCheck)) {
        processed = processed.replace(/^(# Ticket[^\n]+\n)/m, `$1**Type**: ${effectiveType}  \n`);
      }
      if (meta.status && meta.status !== 'Planned') {
        const updatedPreambleCheck = processed.split(/\n(?=(?:##|###)\s+)/)[0];
        if (!/\*\*Status\*\*:/i.test(updatedPreambleCheck) && /\*\*(?:Type|Category)\*\*:\s*[^\n]+/i.test(updatedPreambleCheck)) {
          processed = processed.replace(
            /^([ \t]*(?:[-*•]\s+)?\*\*(?:Type|Category)\*\*:\s*[^\n\r]*)/im,
            `$1\n**Status**: ${meta.status}  `
          );
        }
      }
      processed = this.reconcileDetailMetadataHeaders(processed, meta, undefined, true);
      processed = this.reconcileDetailSummarySection(processed, fallbackSummary, explicitSummary);
      if (false && !/(?:##|###)\s*(?:Summary|Rationale)/i.test(processed)) {
        const summaryBlock = `\n### Summary\n${fallbackSummary || 'Summary to be defined.'}\n`;
        processed = processed.replace(
          /^((?:# Ticket[^\n]+\n)(?:[ \t]*(?:[-*•]\s+)?\*\*[^\n]+\n|\s*\n)*)/m,
          `$1${summaryBlock}`
        );
      }
      return processed.endsWith('\n') ? processed : `${processed}\n`;
    }

    const hasSummary = /(?:##|###)\s*(?:Summary|Rationale)/i.test(trimmed);
    const hasBreakdown = /(?:##|###)\s*(?:Feature|Task|Fix|Implementation)\s+Breakdown/i.test(trimmed);

    let body = '';
    if (!hasSummary) {
      body += `### Summary\n${fallbackSummary || 'Summary to be defined.'}\n\n`;
    }
    if (!hasBreakdown && !trimmed.startsWith('#')) {
      body = this.formatHeadlessDetailBody(trimmed, fallbackSummary, explicitSummary);
    } else {
      body = this.formatHeadlessDetailBody(trimmed, fallbackSummary, explicitSummary);
    }

    const effectiveEffort = (meta.estimatedEffort && meta.estimatedEffort !== 'undefined' && meta.estimatedEffort !== 'null')
      ? meta.estimatedEffort
      : '2.0 - 4.0 hours';
    const effectiveComplexity = (meta.complexity && meta.complexity !== 'undefined' && meta.complexity !== 'null')
      ? meta.complexity
      : 'Medium';

    return `# Ticket #${meta.id}: ${meta.title}
**Type**: ${effectiveType}  
${statusLine}${priorityLine}${milestoneLine}**Complexity**: ${effectiveComplexity}  
**Estimated Effort**: ${effectiveEffort}  

${body.trim()}\n`;
  }

  private resolveCreateTicketTargetAndValidate(
    input: CreateTicketInput,
    locations: ResolvedProjectLocation[]
  ): { targetLoc: ResolvedProjectLocation; prelimLinkLocs: ResolvedProjectLocation[] } {
    if (locations.length === 0) {
      throw new Error('No projects registered in workspace. Please configure projects before creating tickets.');
    }

    const requestedIdentifier = input.projectCode || input.project || input.projectId || this.config.projectCode;
    let targetLoc: ResolvedProjectLocation | undefined;

    if (requestedIdentifier) {
      const lower = String(requestedIdentifier).trim().toLowerCase();
      targetLoc = locations.find(
        (l) =>
          l.project.code?.toLowerCase() === lower ||
          String(l.project.id) === lower ||
          l.project.name?.toLowerCase() === lower
      );
      if (!targetLoc) {
        throw new Error(`Project '${requestedIdentifier}' is invalid or not registered in this workspace.`);
      }
    } else if (locations.length === 1) {
      targetLoc = locations[0];
    } else {
      const availableCodes = locations.map((l) => l.project.code).join(', ');
      throw new Error(`Project is required to create a ticket (available: ${availableCodes}).`);
    }

    assertProjectCompatible(targetLoc.project, { operation: 'write' });

    const cleanTitle = normalizeDashesAndMojibake(input.title || '').trim().slice(0, 48).trim();
    if (!cleanTitle) {
      throw new Error('Ticket title is required and cannot be empty.');
    }
    const rawTypeInput = input.type || input.category;
    if (rawTypeInput) {
      validateTicketType(String(rawTypeInput));
    }
    if (input.status !== undefined && String(input.status).trim() !== '') {
      validateTicketStatus(String(input.status));
    }
    if (input.priority !== undefined && !isClearSentinel(input.priority)) {
      const cleanPriority = normalizePriority(input.priority);
      if (!cleanPriority) {
        throw new Error(`Invalid priority "${input.priority}". Allowed values: Critical, High, Medium, Low`);
      }
    }

    const prelimLinkLocs: ResolvedProjectLocation[] = [];
    if (Array.isArray(input.links) && input.links.length > 0) {
      assertProjectCompatible(targetLoc.project, { operation: 'write', feature: 'ticket-linking' });
      for (const linkSpec of input.links) {
        const rel = linkSpec.relation;
        if (!INVERSE_RELATIONS[rel]) {
          throw new Error(
            `Invalid link relation: "${rel}". Valid relations: ${Object.keys(INVERSE_RELATIONS).join(', ')}`
          );
        }
        const rawTarget = linkSpec.targetTicketId ?? linkSpec.targetId;
        if (rawTarget === undefined || rawTarget === null || String(rawTarget).trim() === '') {
          throw new Error('Link targetTicketId is required.');
        }
        const prelimTarget = this.resolveTicketIdentifier(rawTarget, targetLoc.project.code);
        if (!prelimTarget) {
          throw new Error(`Target ticket #${rawTarget} could not be located.`);
        }
        assertProjectCompatible(prelimTarget.loc.project, { operation: 'write', feature: 'ticket-linking' });
        prelimLinkLocs.push(prelimTarget.loc);
      }
    }

    return { targetLoc, prelimLinkLocs };
  }

  public async createTickets(inputs: CreateTicketInput[]): Promise<EsedreTicket[]> {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      return [];
    }
    if (inputs.length === 1) {
      return [await this.createTicket(inputs[0])];
    }

    const locations = this.resolveProjectLocations();
    const resolvedItems: Array<{ input: CreateTicketInput; targetLoc: ResolvedProjectLocation }> = [];
    const lockLocs: ResolvedProjectLocation[] = [];

    for (const item of inputs) {
      const { targetLoc, prelimLinkLocs } = this.resolveCreateTicketTargetAndValidate(item, locations);
      resolvedItems.push({ input: item, targetLoc });
      lockLocs.push(targetLoc, ...prelimLinkLocs);
    }

    return this.withLocationsLock(lockLocs, async () => {
      const createdTickets: EsedreTicket[] = [];
      for (const { input, targetLoc } of resolvedItems) {
        const created = await this.createTicketLocked(input, targetLoc);
        createdTickets.push(created);
      }
      return createdTickets;
    });
  }

  public async createTicket(input: CreateTicketInput): Promise<EsedreTicket> {
    const locations = this.resolveProjectLocations();
    const { targetLoc, prelimLinkLocs } = this.resolveCreateTicketTargetAndValidate(input, locations);

    return this.withLocationsLock([targetLoc, ...prelimLinkLocs], async () => {
      return this.createTicketLocked(input, targetLoc);
    });
  }

  private async createTicketLocked(
    input: CreateTicketInput,
    chosenTargetLoc: ResolvedProjectLocation
  ): Promise<EsedreTicket> {
      if (!fs.existsSync(chosenTargetLoc.ticketsDir)) {
        fs.mkdirSync(chosenTargetLoc.ticketsDir, { recursive: true });
      }

      const existing = fs
        .readdirSync(chosenTargetLoc.ticketsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !isNaN(parseInt(d.name, 10)))
        .map((d) => parseInt(d.name, 10));
      const nextId = existing.length > 0 ? Math.max(0, ...existing) + 1 : 1;
      const newTicketKey = `${chosenTargetLoc.project.code}-${nextId}`;

      const resolvedInitialLinks: Array<{
        relation: TicketLinkRelation;
        targetInfo: NonNullable<ReturnType<FilesystemStorageAdapter['resolveTicketIdentifier']>>;
      }> = [];
      if (Array.isArray(input.links) && input.links.length > 0) {
        const seenTargets = new Set<string>();
        for (const linkSpec of input.links) {
          const rel = linkSpec.relation;
          const rawTarget = linkSpec.targetTicketId ?? linkSpec.targetId;
          const targetInfo = this.resolveTicketIdentifier(rawTarget!, chosenTargetLoc.project.code);
          if (!targetInfo) {
            throw new Error(`Target ticket #${rawTarget} could not be located.`);
          }
          if (targetInfo.key.toLowerCase() === newTicketKey.toLowerCase()) {
            throw new Error(`Cannot link ticket ${newTicketKey} to itself.`);
          }
          const dedupeKey = targetInfo.key.toLowerCase();
          if (!seenTargets.has(dedupeKey)) {
            seenTargets.add(dedupeKey);
            resolvedInitialLinks.push({ relation: rel, targetInfo });
          }
        }
      }




    const rawTypeInput = input.type || input.category;
    const effectiveType: TicketType = rawTypeInput ? validateTicketType(String(rawTypeInput)) : 'Feature';
    const effectiveStatus: TicketStatus =
      input.status !== undefined && String(input.status).trim() !== ''
        ? validateTicketStatus(String(input.status))
        : 'Planned';
    const isCompleted = effectiveStatus === 'Completed';
    const isTerminal = isTerminalTicketStatus(effectiveStatus);
    const effectiveActivePlanning = isTerminal
      ? false
      : input.isActivePlanning !== undefined
        ? Boolean(input.isActivePlanning)
        : input.inDevelopment !== undefined
          ? Boolean(input.inDevelopment)
          : effectiveStatus === 'In Development';
    const cleanTitle = normalizeDashesAndMojibake(input.title || '').trim().slice(0, 48).trim();
    if (!cleanTitle) {
      throw new Error('Ticket title is required and cannot be empty.');
    }
    let cleanPriority: ReturnType<typeof normalizePriority>;
    if (input.priority !== undefined && !isClearSentinel(input.priority)) {
      cleanPriority = normalizePriority(input.priority);
      if (!cleanPriority) {
        throw new Error(`Invalid priority "${input.priority}". Allowed values: Critical, High, Medium, Low`);
      }
    }
    const ticketDir = path.join(chosenTargetLoc.ticketsDir, String(nextId));
    fs.mkdirSync(ticketDir, { recursive: true });

    const now = new Date().toISOString();
    void effectiveType;
    void cleanTitle;
    const cleanSummary = input.summary ? normalizeEscapedMultiline(input.summary) : undefined;
    const cleanDetailRaw = (input.detailMarkdown || input.detail) ? normalizeEscapedMultiline(String(input.detailMarkdown || input.detail)) : undefined;
    const cleanEffort = normalizeDashesAndMojibake(input.estimatedEffort || input.effort || '2.0 - 4.0 hours');
    const cleanComplexity = normalizeComplexity(input.complexity || 'Medium');
    void cleanPriority;
    let cleanMilestone = input.milestone ? normalizeDashesAndMojibake(String(input.milestone)).trim() : undefined;
    let inheritedFlag: string | undefined;
    let initialFlag: string | undefined;

    if (cleanMilestone) {
      const pMilestones = this.readProjectMilestones(chosenTargetLoc);
      const mMatch = pMilestones.find(
        (m) =>
          String(m.id).toLowerCase() === cleanMilestone?.toLowerCase() ||
          m.title.toLowerCase() === cleanMilestone?.toLowerCase()
      );
      if (mMatch?.featureFlag) {
        inheritedFlag = mMatch.featureFlag;
        initialFlag = mMatch.featureFlag;
      }
    }

    let cleanFeatureFlag = input.featureFlag && !isClearSentinel(input.featureFlag) ? normalizeDashesAndMojibake(input.featureFlag).trim() : undefined;
    if (!cleanFeatureFlag && initialFlag) {
      cleanFeatureFlag = initialFlag;
    }

    const cleanRelease =
      input.release !== undefined && !isClearSentinel(input.release)
        ? validateReleaseTag(input.release)
        : undefined;

    const cleanBranch =
      input.branch && !isClearSentinel(input.branch)
        ? normalizeDashesAndMojibake(String(input.branch)).trim()
        : undefined;
    const hasInitialGitRefs =
      (Array.isArray(input.commits) && input.commits.length > 0) ||
      (Array.isArray(input.prs) && input.prs.length > 0);
    const repoCtx = hasInitialGitRefs
      ? this.resolveEffectiveRepoContext(chosenTargetLoc)
      : { repoDir: undefined, repoUrl: undefined };
    const initialCommits: TicketCommitRef[] =
      Array.isArray(input.commits) && input.commits.length > 0
        ? mergeCommitRefs(
            [],
            input.commits
              .filter((c) => c !== undefined && c !== null && !isClearSentinel(c))
              .map((c) =>
                parseCommitRefInput(c, {
                  repoUrl: repoCtx.repoUrl,
                  repoDir: repoCtx.repoDir,
                  author: input.submittedBy || 'Developer',
                  branch: cleanBranch,
                  now,
                })
              )
          )
        : [];
    const initialPrs: TicketPullRequestRef[] =
      Array.isArray(input.prs) && input.prs.length > 0
        ? mergePullRequestRefs(
            [],
            input.prs
              .filter((p) => p !== undefined && p !== null && !isClearSentinel(p))
              .map((p) =>
                parsePullRequestRefInput(p, {
                  repoUrl: repoCtx.repoUrl,
                  repoDir: repoCtx.repoDir,
                  author: input.submittedBy || 'Developer',
                  now,
                })
              )
          )
        : [];

    const meta: TicketMeta = {
      id: nextId,
      title: cleanTitle,
      type: effectiveType,
      category: effectiveType,
      ...(cleanPriority ? { priority: cleanPriority } : {}),
      ...(cleanMilestone ? { milestone: cleanMilestone } : {}),
      ...(cleanRelease ? { release: cleanRelease } : {}),
      ...(cleanFeatureFlag ? { featureFlag: cleanFeatureFlag } : {}),
      ...(inheritedFlag ? { inheritedFeatureFlag: inheritedFlag } : {}),
      ...(cleanBranch ? { branch: cleanBranch } : {}),
      ...(initialCommits.length > 0 ? { commits: initialCommits } : {}),
      ...(initialPrs.length > 0 ? { prs: initialPrs } : {}),
      complexity: cleanComplexity,
      estimatedEffort: cleanEffort,
      submittedBy: input.submittedBy || 'Developer',
      timestamp: now,
      createdAt: now,
      updatedAt: now,
      ...(isCompleted ? { completedAt: now } : {}),
      revision: 1,
      isActivePlanning: effectiveActivePlanning,
      status: effectiveStatus,
      projectId: chosenTargetLoc.project.id,
      project: chosenTargetLoc.project.code,
      ...this.resolveTicketVersionStamps(chosenTargetLoc.project, null),
      ...(resolvedInitialLinks.length > 0
        ? {
            links: resolvedInitialLinks.map(({ relation, targetInfo }) => ({
              relation,
              targetKey: targetInfo.key,
              targetProject: targetInfo.project,
              targetId: targetInfo.id,
              createdAt: now,
              ...(input.submittedBy ? { createdBy: normalizeDashesAndMojibake(input.submittedBy) } : {}),
            })),
          }
        : {}),

    };

    const rawDetail = cleanDetailRaw?.trim();
    let detailMd: string;

    if (rawDetail) {
      detailMd = this.formatTicketDetailMarkdown(rawDetail, meta, cleanSummary, cleanSummary);
    } else {
      const effectiveType = meta.type || meta.category;
      const statusLine = meta.status && meta.status !== 'Planned' ? `**Status**: ${meta.status}  \n` : '';
      const priorityLine = meta.priority ? `**Priority**: ${meta.priority}  \n` : '';
      const milestoneLine = meta.milestone ? `**Milestone**: ${meta.milestone}  \n` : '';
      detailMd = `# Ticket #${nextId}: ${meta.title}
**Type**: ${effectiveType}  
${statusLine}${priorityLine}${milestoneLine}**Complexity**: ${meta.complexity}  
**Estimated Effort**: ${meta.estimatedEffort}  

### Summary
${cleanSummary || 'Summary to be defined.'}

### Feature Breakdown
1. **Initial Requirement**:
   - Details to be populated during planning.

### Technical Details & Architecture
- Architecture specifications to be documented.

### Open Questions & Decisions
- None recorded at initialization.
`;
    }

    writeSafeFile(path.join(ticketDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
    writeSafeFile(path.join(ticketDir, 'detail.md'), detailMd);

    const initialPlan = input.planMarkdown || input.plan;
    if (initialPlan) {
      writeSafeFile(path.join(ticketDir, 'implementation_plan.md'), normalizeEscapedMultiline(String(initialPlan)));
    }

    const rawInitialComment = input.comment ?? input.notes;
    const cleanInitialComment =
      rawInitialComment !== undefined && rawInitialComment !== null
        ? normalizeEscapedMultiline(String(rawInitialComment)).trim()
        : '';
    if (cleanInitialComment.length > 0) {
      const initialComment: TicketComment = {
        id: `${nextId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: now,
        author: normalizeDashesAndMojibake(input.submittedBy || 'Developer'),
        text: cleanInitialComment,
      };
      writeSafeFile(path.join(ticketDir, 'comments.json'), JSON.stringify([initialComment], null, 2) + '\n');
    }

    this.invalidateTicketCache(ticketDir);

    for (const { relation, targetInfo } of resolvedInitialLinks) {
      const targetMetaPath = path.join(targetInfo.ticketDir, 'meta.json');
      if (fs.existsSync(targetMetaPath)) {
        try {
          const targetMeta: TicketMeta = JSON.parse(fs.readFileSync(targetMetaPath, 'utf-8'));
          targetMeta.links = targetMeta.links || [];
          const inverseRel = INVERSE_RELATIONS[relation];
          const existingTargetLink = targetMeta.links.find(
            (l) => l.targetKey.toLowerCase() === newTicketKey.toLowerCase()
          );
          if (existingTargetLink) {
            existingTargetLink.relation = inverseRel;
            existingTargetLink.targetProject = chosenTargetLoc.project.code;
            existingTargetLink.targetId = nextId;
          } else {
            targetMeta.links.push({
              relation: inverseRel,
              targetKey: newTicketKey,
              targetProject: chosenTargetLoc.project.code,
              targetId: nextId,
              createdAt: now,
              ...(input.submittedBy ? { createdBy: normalizeDashesAndMojibake(input.submittedBy) } : {}),
            });
          }
          targetMeta.updatedAt = now;
          targetMeta.revision = (targetMeta.revision || 1) + 1;
          Object.assign(targetMeta, this.resolveTicketVersionStamps(targetInfo.loc.project, targetMeta));
          writeSafeFile(targetMetaPath, JSON.stringify(targetMeta, null, 2) + '\n');
          this.invalidateTicketCache(targetInfo.ticketDir);
          if (
            targetInfo.loc.sourceType === 'hub' &&
            targetInfo.loc.hubDir &&
            (!chosenTargetLoc.hubDir ||
              normalizeRealPath(targetInfo.loc.hubDir) !== normalizeRealPath(chosenTargetLoc.hubDir))
          ) {
            this.recordHubSyncMutation(targetInfo.loc, {
              action: 'link-ticket',
              project: targetInfo.project,
              ticketId: targetInfo.id,
              ticketKey: targetInfo.key,
              targetKey: newTicketKey,
            });
          }
        } catch {}
      }
    }

    const created = await this.getTicket(`${chosenTargetLoc.project.code}-${nextId}`);
    this.recordHubSyncMutation(chosenTargetLoc, {
      action: 'create-ticket',
      project: chosenTargetLoc.project.code,
      ticketId: nextId,
      ticketKey: newTicketKey,
      title: cleanTitle,
    });
    if (initialPlan) {
      this.recordHubSyncMutation(chosenTargetLoc, {
        action: 'save-plan',
        project: chosenTargetLoc.project.code,
        ticketId: nextId,
        ticketKey: newTicketKey,
      });
    }
    return created!;
  }

  private lookupBatchLastHash(
    normalizedHashes: Map<string, string>,
    rawId: number | string,
    canonicalKey: string,
    numericId: number,
    singleProjectBatch: boolean
  ): string | undefined {
    if (normalizedHashes.size === 0) return undefined;
    const byCanonical = normalizedHashes.get(canonicalKey.toLowerCase());
    if (byCanonical !== undefined) return byCanonical;
    const rawNorm = String(rawId).trim().replace(/^#/, '').toLowerCase();
    const byRaw = normalizedHashes.get(rawNorm);
    if (byRaw !== undefined) return byRaw;
    if (singleProjectBatch) {
      const byNum = normalizedHashes.get(String(numericId));
      if (byNum !== undefined) return byNum;
    }
    return undefined;
  }

  public async updateTickets(
    ids: Array<number | string>,
    updates: UpdateTicketInput,
    options?: UpdateTicketsOptions
  ): Promise<EsedreTicket[]> {
    if (!Array.isArray(ids) || ids.length === 0) {
      return [];
    }

    // Pre-validate shared field values before acquiring locks or writing to disk
    if (updates.status !== undefined) {
      validateTicketStatus(String(updates.status));
    }
    const rawUpdateType = updates.type !== undefined ? updates.type : updates.category;
    if (rawUpdateType !== undefined) {
      validateTicketType(String(rawUpdateType));
    }
    if (updates.title !== undefined) {
      const nextTitle = normalizeDashesAndMojibake(String(updates.title)).trim().slice(0, 48).trim();
      if (!nextTitle) {
        throw new Error('Ticket title cannot be empty.');
      }
    }
    if ('priority' in updates && updates.priority !== undefined && !isClearSentinel(updates.priority)) {
      const norm = normalizePriority(updates.priority);
      if (!norm) {
        throw new Error(`Invalid priority "${updates.priority}". Allowed values: Critical, High, Medium, Low, none`);
      }
    }
    if ('release' in updates && updates.release !== undefined && !isClearSentinel(updates.release)) {
      validateReleaseTag(updates.release);
    }

    const locations = this.resolveProjectLocations();
    const resolvedItems: Array<{
      rawId: number | string;
      canonicalKey: string;
      numericId: number;
      loc: ResolvedProjectLocation;
    }> = [];
    const seenKeys = new Set<string>();
    const projectCodes = new Set<string>();

    for (const rawId of ids) {
      const prelimLoc = this.findTicketLocation(rawId, locations);
      if (!prelimLoc) {
        throw new Error(`Ticket #${rawId} does not exist`);
      }
      assertProjectCompatible(prelimLoc.loc.project, { operation: 'write' });
      const canonicalKey = `${prelimLoc.loc.project.code}-${prelimLoc.id}`;
      const lowerKey = canonicalKey.toLowerCase();
      if (!seenKeys.has(lowerKey)) {
        seenKeys.add(lowerKey);
        projectCodes.add(prelimLoc.loc.project.code.toLowerCase());
        resolvedItems.push({
          rawId,
          canonicalKey,
          numericId: prelimLoc.id,
          loc: prelimLoc.loc,
        });
      }
    }

    const normalizedHashes = new Map<string, string>();
    if (options?.lastHashes) {
      for (const [k, v] of Object.entries(options.lastHashes)) {
        if (typeof v === 'string' && v.trim()) {
          normalizedHashes.set(String(k).trim().replace(/^#/, '').toLowerCase(), v);
        }
      }
    }
    const singleProjectBatch = projectCodes.size === 1;

    return this.withLocationsLock(
      resolvedItems.map((item) => item.loc),
      async () => {
        const now = new Date().toISOString();
        const existingList: EsedreTicket[] = [];
        for (const item of resolvedItems) {
          const existing = await this.getTicket(item.canonicalKey);
          if (!existing) {
            throw new Error(`Ticket #${item.canonicalKey} does not exist`);
          }
          const expectedHash = this.lookupBatchLastHash(
            normalizedHashes,
            item.rawId,
            item.canonicalKey,
            item.numericId,
            singleProjectBatch
          );
          if (expectedHash !== undefined) {
            const currentHash = existing.sha1 || computeTicketHash(existing);
            const matchesCurrent = verifyTicketHash(currentHash, expectedHash);
            const matchesPreClaim = Boolean(
              !matchesCurrent &&
                existing.lease?.preClaimSha1 &&
                existing.lease?.claimRevision === existing.meta.revision &&
                verifyTicketHash(existing.lease.preClaimSha1, expectedHash)
            );
            if (!matchesCurrent && !matchesPreClaim) {
              throw new EsedreConflictError(item.canonicalKey, currentHash, expectedHash);
            }
          }
          existingList.push(existing);
        }

        // Resolve shared Git commit / PR references once per distinct (project, author) context
        // before mutating any ticket on disk so ref errors abort atomically and HEAD cannot drift.
        const hasAddCommits =
          Array.isArray(updates.commits) &&
          updates.commits.length > 0 &&
          !(updates.commits.length === 1 && isClearSentinel(updates.commits[0]));
        const hasAddPrs =
          Array.isArray(updates.prs) &&
          updates.prs.length > 0 &&
          !(updates.prs.length === 1 && isClearSentinel(updates.prs[0]));

        const explicitCommitBranch =
          'branch' in updates && updates.branch !== undefined && !isClearSentinel(updates.branch)
            ? normalizeDashesAndMojibake(String(updates.branch)).trim() || undefined
            : undefined;
        const repoCtxByProj = new Map<string, { repoDir?: string; repoUrl?: string }>();
        const parsedCommitsCache = new Map<string, TicketCommitRef[]>();
        const parsedPrsCache = new Map<string, TicketPullRequestRef[]>();

        if (hasAddCommits || hasAddPrs) {
          for (let i = 0; i < resolvedItems.length; i++) {
            const item = resolvedItems[i];
            const existing = existingList[i];
            const projLower = item.loc.project.code.toLowerCase();
            if (!repoCtxByProj.has(projLower)) {
              repoCtxByProj.set(projLower, this.resolveEffectiveRepoContext(item.loc));
            }
            const repoCtx = repoCtxByProj.get(projLower)!;
            const effectiveAuthor = updates.author || existing.lease?.holder || undefined;
            const cacheKey = `${projLower}\0${effectiveAuthor || ''}`;

            if (hasAddCommits && !parsedCommitsCache.has(cacheKey)) {
              const parsed = (updates.commits as Array<string | Partial<TicketCommitRef>>)
                .filter((c) => c !== undefined && c !== null && !isClearSentinel(c))
                .map((c) =>
                  parseCommitRefInput(c, {
                    repoUrl: repoCtx.repoUrl,
                    repoDir: repoCtx.repoDir,
                    author: effectiveAuthor,
                    branch: explicitCommitBranch,
                    now,
                  })
                );
              parsedCommitsCache.set(cacheKey, parsed);
            }
            if (hasAddPrs && !parsedPrsCache.has(cacheKey)) {
              const parsed = (updates.prs as Array<string | number | Partial<TicketPullRequestRef>>)
                .filter((p) => p !== undefined && p !== null && !isClearSentinel(p))
                .map((p) =>
                  parsePullRequestRefInput(p, {
                    repoUrl: repoCtx.repoUrl,
                    repoDir: repoCtx.repoDir,
                    author: effectiveAuthor,
                    now,
                  })
                );
              parsedPrsCache.set(cacheKey, parsed);
            }
          }
        }

        const updatedTickets: EsedreTicket[] = [];
        for (let i = 0; i < resolvedItems.length; i++) {
          const item = resolvedItems[i];
          const existing = existingList[i];
          const projLower = item.loc.project.code.toLowerCase();
          const effectiveAuthor = updates.author || existing.lease?.holder || undefined;
          const cacheKey = `${projLower}\0${effectiveAuthor || ''}`;
          const updated = await this.updateTicketLocked(item.canonicalKey, updates, undefined, {
            existingOverride: existing,
            now,
            preResolvedCommits: parsedCommitsCache.get(cacheKey),
            preResolvedPrs: parsedPrsCache.get(cacheKey),
          });
          updatedTickets.push(updated);
        }
        return updatedTickets;
      }
    );
  }

  public async updateTicket(id: number | string, updates: UpdateTicketInput, lastHash?: string): Promise<EsedreTicket> {
    const prelimLoc = this.findTicketLocation(id);
    if (!prelimLoc) {
      throw new Error(`Ticket #${id} does not exist`);
    }
    assertProjectCompatible(prelimLoc.loc.project, { operation: 'write' });

    return this.withLocationsLock([prelimLoc.loc], async () => {
      return this.updateTicketLocked(id, updates, lastHash);
    });
  }

  private async updateTicketLocked(
    id: number | string,
    updates: UpdateTicketInput,
    lastHash?: string,
    options?: {
      existingOverride?: EsedreTicket;
      now?: string;
      preResolvedCommits?: TicketCommitRef[];
      preResolvedPrs?: TicketPullRequestRef[];
    }
  ): Promise<EsedreTicket> {
      const existing = options?.existingOverride ?? (await this.getTicket(id));
      if (!existing) {
        throw new Error(`Ticket #${id} does not exist`);
      }

      if (lastHash !== undefined) {
        const currentHash = existing.sha1 || computeTicketHash(existing);
        const matchesCurrent = verifyTicketHash(currentHash, lastHash);
        const matchesPreClaim = Boolean(
          !matchesCurrent &&
            existing.lease?.preClaimSha1 &&
            existing.lease?.claimRevision === existing.meta.revision &&
            verifyTicketHash(existing.lease.preClaimSha1, lastHash)
        );
        if (!matchesCurrent && !matchesPreClaim) {
          throw new EsedreConflictError(id, currentHash, lastHash);
        }
      }

      const locInfo = this.findTicketLocation(id);
      if (!locInfo) {
        throw new Error(`Ticket #${id} could not be located on disk`);
      }

    const metaPath = path.join(locInfo.ticketDir, 'meta.json');
    const now = options?.now || new Date().toISOString();
    if (updates.status !== undefined) {
      updates = { ...updates, status: validateTicketStatus(String(updates.status)) };
    }
    const rawUpdateType = updates.type !== undefined ? updates.type : updates.category;
    if (rawUpdateType !== undefined) {
      const validType = validateTicketType(String(rawUpdateType));
      updates = { ...updates, type: validType, category: validType };
    }
    if (updates.title !== undefined) {
      const nextTitle = normalizeDashesAndMojibake(String(updates.title)).trim().slice(0, 48).trim();
      if (!nextTitle) {
        throw new Error('Ticket title cannot be empty.');
      }
      updates = { ...updates, title: nextTitle };
    }
    const isNowCompleted = updates.status === 'Completed';
    const completedAt = isNowCompleted
      ? existing.meta.completedAt || now
      : (updates.status && updates.status !== 'Completed' ? undefined : existing.meta.completedAt);
    const revision = (existing.meta.revision || 1) + 1;

    const {
      priority: _p,
      featureFlag: _ff,
      milestone: _ms,
      release: _rel,
      branch: _br,
      defaultBranch: _dbr,
      commits: _cm,
      removeCommits: _rcm,
      prs: _prs,
      removePrs: _rprs,
      author: _au,
      summary: _s,
      detail: _d,
      detailMarkdown: _dm,
      plan: _pl,
      planMarkdown: _pm,
      ...metaFields
    } = updates;
    const sanitizedUpdates: Partial<TicketMeta> = { ...metaFields };
    if (
      (updates.status === 'Completed' || updates.status === 'Rejected') &&
      updates.isActivePlanning === undefined
    ) {
      sanitizedUpdates.isActivePlanning = false;
    }
    if (sanitizedUpdates.title) sanitizedUpdates.title = normalizeDashesAndMojibake(sanitizedUpdates.title);
    if (sanitizedUpdates.estimatedEffort) {
      sanitizedUpdates.estimatedEffort = normalizeDashesAndMojibake(sanitizedUpdates.estimatedEffort);
      const lower = sanitizedUpdates.estimatedEffort.trim().toLowerCase();
      if (lower === 'undefined' || lower === 'null' || lower === '') {
        delete sanitizedUpdates.estimatedEffort;
      }
    }
    if (sanitizedUpdates.complexity) {
      const lower = String(sanitizedUpdates.complexity).trim().toLowerCase();
      if (lower === 'undefined' || lower === 'null' || lower === '') {
        delete sanitizedUpdates.complexity;
      } else {
        sanitizedUpdates.complexity = normalizeComplexity(sanitizedUpdates.complexity);
      }
    }
    /*
      sanitizedUpdates.complexity = normalizeDashesAndMojibake(sanitizedUpdates.complexity);
      const lower = sanitizedUpdates.complexity.trim().toLowerCase();
      if (lower === 'undefined' || lower === 'null' || lower === '') {
        delete sanitizedUpdates.complexity;
      }
    }

    */
    let rawDiskMeta: Partial<TicketMeta> = {};
    if (fs.existsSync(metaPath)) {
      try {
        rawDiskMeta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      } catch {}
    }
    const isStampedOrUpgraded = Boolean(locInfo.loc.project.schemaVersion || rawDiskMeta.schemaVersion);
    const baseMeta: TicketMeta = isStampedOrUpgraded
      ? { ...existing.meta, ...rawDiskMeta }
      : ({ ...rawDiskMeta } as TicketMeta);

    const updatedMeta: TicketMeta = {
      ...baseMeta,
      ...sanitizedUpdates,
      id: locInfo.id,
      ...(isStampedOrUpgraded || rawDiskMeta.project !== undefined || updates.project !== undefined
        ? { project: locInfo.loc.project.code }
        : {}),
      ...this.resolveTicketVersionStamps(locInfo.loc.project, rawDiskMeta),
      updatedAt: now,
      ...(completedAt !== undefined ? { completedAt } : {}),
      revision,
    };
    if (completedAt === undefined) {
      delete updatedMeta.completedAt;
    }
    if (isStampedOrUpgraded || rawDiskMeta.estimatedEffort !== undefined || updates.estimatedEffort !== undefined) {
      if (!updatedMeta.estimatedEffort || updatedMeta.estimatedEffort === 'undefined' || updatedMeta.estimatedEffort === 'null') {
        updatedMeta.estimatedEffort = existing.meta.estimatedEffort || existing.detail?.estimatedEffort || '2.0 - 4.0 hours';
      }
    }
    if (isStampedOrUpgraded || rawDiskMeta.complexity !== undefined || updates.complexity !== undefined) {
      if (!updatedMeta.complexity || updatedMeta.complexity === 'undefined' || updatedMeta.complexity === 'null') {
        updatedMeta.complexity = normalizeComplexity(existing.meta.complexity || existing.detail?.complexity || 'Medium');
      }
    }
    /*
      ...existing.meta,
      ...sanitizedUpdates,
      id: locInfo.id,
      project: locInfo.loc.project.code,
      schemaVersion: existing.meta.schemaVersion || getProjectSchemaVersion(locInfo.loc.project),

      updatedAt: now,
      completedAt,
      revision,
    };
    if (!updatedMeta.estimatedEffort || updatedMeta.estimatedEffort === 'undefined' || updatedMeta.estimatedEffort === 'null') {
      updatedMeta.estimatedEffort = existing.meta.estimatedEffort || existing.detail?.estimatedEffort || '2.0 - 4.0 hours';
    }
    if (!updatedMeta.complexity || updatedMeta.complexity === 'undefined' || updatedMeta.complexity === 'null') {
      updatedMeta.complexity = existing.meta.complexity || existing.detail?.complexity || 'Medium';
    }

    */
    if ('priority' in updates || updates.priority !== undefined) {
      const rawPrio = updates.priority;
      if (isClearSentinel(rawPrio)) {
        delete updatedMeta.priority;
      } else {
        const norm = normalizePriority(rawPrio);
        if (norm) {
          updatedMeta.priority = norm;
        } else {
          throw new Error(`Invalid priority "${rawPrio}". Allowed values: Critical, High, Medium, Low, none`);
        }
      }
    }

    if ('milestone' in updates || updates.milestone !== undefined) {
      const rawMilestone = updates.milestone;
      if (isClearSentinel(rawMilestone)) {
        delete updatedMeta.milestone;
        if (updatedMeta.inheritedFeatureFlag && updatedMeta.featureFlag === updatedMeta.inheritedFeatureFlag) {
          delete updatedMeta.featureFlag;
        }
        delete updatedMeta.inheritedFeatureFlag;
      } else {
        updatedMeta.milestone = normalizeDashesAndMojibake(String(rawMilestone)).trim();
        const pMilestones = this.readProjectMilestones(locInfo.loc);
        const mMatch = pMilestones.find(
          (m) =>
            String(m.id).toLowerCase() === updatedMeta.milestone?.toLowerCase() ||
            m.title.toLowerCase() === updatedMeta.milestone?.toLowerCase()
        );
        if (mMatch?.featureFlag) {
          updatedMeta.inheritedFeatureFlag = mMatch.featureFlag;
          if (!updatedMeta.featureFlag) {
            updatedMeta.featureFlag = mMatch.featureFlag;
          }
        }
      }
    }

    if ('featureFlag' in updates || updates.featureFlag !== undefined) {
      const rawFlag = updates.featureFlag;
      if (isClearSentinel(rawFlag)) {
        delete updatedMeta.featureFlag;
        if (updatedMeta.inheritedFeatureFlag) {
          updatedMeta.featureFlag = updatedMeta.inheritedFeatureFlag;
        }
      } else {
        updatedMeta.featureFlag = normalizeDashesAndMojibake(String(rawFlag)).trim();
      }
    }

    if ('release' in updates && updates.release !== undefined) {
      if (isClearSentinel(updates.release)) {
        delete updatedMeta.release;
      } else {
        updatedMeta.release = validateReleaseTag(updates.release);
      }
    }

    if ('branch' in updates && updates.branch !== undefined) {
      if (isClearSentinel(updates.branch)) {
        delete updatedMeta.branch;
      } else {
        const cleanBr = normalizeDashesAndMojibake(String(updates.branch)).trim();
        if (cleanBr) {
          updatedMeta.branch = cleanBr;
        } else {
          delete updatedMeta.branch;
        }
      }
    } else if (!updatedMeta.branch) {
      const fallbackBranch =
        updates.defaultBranch ||
        (updates.status === 'Completed' ? existing.lease?.branch : undefined);
      if (fallbackBranch && !isClearSentinel(fallbackBranch)) {
        const cleanFallback = normalizeDashesAndMojibake(String(fallbackBranch)).trim();
        if (cleanFallback) {
          updatedMeta.branch = cleanFallback;
        }
      }
    }

    const needsRepoCtx =
      (Array.isArray(updates.commits) && updates.commits.length > 0 && !options?.preResolvedCommits) ||
      (Array.isArray(updates.prs) && updates.prs.length > 0 && !options?.preResolvedPrs);
    const repoCtx = needsRepoCtx
      ? this.resolveEffectiveRepoContext(locInfo.loc)
      : { repoDir: undefined, repoUrl: undefined };
    const effectiveAuthor = updates.author || existing.lease?.holder || undefined;

    if (('commits' in updates && updates.commits !== undefined) || (updates.removeCommits && updates.removeCommits.length > 0)) {
      let nextCommits: TicketCommitRef[] = Array.isArray(updatedMeta.commits)
        ? [...updatedMeta.commits]
        : [];
      if ('commits' in updates && updates.commits !== undefined) {
        if (
          updates.commits === null ||
          (Array.isArray(updates.commits) &&
            updates.commits.length === 1 &&
            isClearSentinel(updates.commits[0]))
        ) {
          nextCommits = [];
        } else if (Array.isArray(updates.commits) && updates.commits.length > 0) {
          const explicitCommitBranch =
            'branch' in updates && updates.branch !== undefined && !isClearSentinel(updates.branch)
              ? updatedMeta.branch
              : undefined;
          const parsedCommits =
            options?.preResolvedCommits ??
            updates.commits
              .filter((c) => c !== undefined && c !== null && !isClearSentinel(c))
              .map((c) =>
                parseCommitRefInput(c, {
                  repoUrl: repoCtx.repoUrl,
                  repoDir: repoCtx.repoDir,
                  author: effectiveAuthor,
                  branch: explicitCommitBranch,
                  now,
                })
              );
          nextCommits = mergeCommitRefs(nextCommits, parsedCommits);
        }
      }
      if (Array.isArray(updates.removeCommits) && updates.removeCommits.length > 0) {
        nextCommits = removeCommitRefs(nextCommits, updates.removeCommits);
      }
      if (nextCommits.length > 0) {
        updatedMeta.commits = nextCommits;
      } else {
        delete updatedMeta.commits;
      }
    }

    if (('prs' in updates && updates.prs !== undefined) || (updates.removePrs && updates.removePrs.length > 0)) {
      let nextPrs: TicketPullRequestRef[] = Array.isArray(updatedMeta.prs)
        ? [...updatedMeta.prs]
        : [];
      if ('prs' in updates && updates.prs !== undefined) {
        if (
          updates.prs === null ||
          (Array.isArray(updates.prs) &&
            updates.prs.length === 1 &&
            isClearSentinel(updates.prs[0]))
        ) {
          nextPrs = [];
        } else if (Array.isArray(updates.prs) && updates.prs.length > 0) {
          const parsedPrs =
            options?.preResolvedPrs ??
            updates.prs
              .filter((p) => p !== undefined && p !== null && !isClearSentinel(p))
              .map((p) =>
                parsePullRequestRefInput(p, {
                  repoUrl: repoCtx.repoUrl,
                  repoDir: repoCtx.repoDir,
                  author: effectiveAuthor,
                  now,
                })
              );
          nextPrs = mergePullRequestRefs(nextPrs, parsedPrs);
        }
      }
      if (Array.isArray(updates.removePrs) && updates.removePrs.length > 0) {
        nextPrs = removePullRequestRefs(nextPrs, updates.removePrs);
      }
      if (nextPrs.length > 0) {
        updatedMeta.prs = nextPrs;
      } else {
        delete updatedMeta.prs;
      }
    }

    delete updatedMeta.lease;
    writeSafeFile(metaPath, JSON.stringify(updatedMeta, null, 2) + '\n');

    if (updates.status === 'Completed' || updates.status === 'Rejected') {
      const leasePath = path.join(locInfo.ticketDir, 'lease.json');
      if (fs.existsSync(leasePath)) {
        try { fs.unlinkSync(leasePath); } catch {}
      }
    }

    const newType = updates.type || updates.category;
    if (newType) { updatedMeta.type = newType; updatedMeta.category = newType; }

    const rawDetailArg = updates.detailMarkdown !== undefined ? updates.detailMarkdown : updates.detail;
    if (rawDetailArg !== undefined) {
      const cleanDetail = normalizeEscapedMultiline(rawDetailArg);
      const cleanSummary = updates.summary !== undefined ? normalizeEscapedMultiline(updates.summary) : undefined;
      let content = this.formatTicketDetailMarkdown(cleanDetail, updatedMeta, existing.detail?.summary, cleanSummary);
      content = this.reconcileDetailMetadataHeaders(content, updatedMeta, updates, true);
      writeSafeFile(path.join(locInfo.ticketDir, 'detail.md'), content);
    } else if (
      existing.detail &&
      ('priority' in updates ||
        'milestone' in updates ||
        updates.summary !== undefined ||
        updates.status ||
        updates.title ||
        updates.type ||
        updates.category ||
        updates.complexity ||
        updates.estimatedEffort)
    ) {
      const content = this.reconcileDetailMetadataHeaders(
        updates.summary !== undefined
          ? this.updateDetailSummarySection(existing.detail.raw, normalizeEscapedMultiline(updates.summary))
          : existing.detail.raw,
        updatedMeta,
        updates,
        false
      );
      writeSafeFile(path.join(locInfo.ticketDir, 'detail.md'), content);
    }

    const updatedPlan = updates.planMarkdown !== undefined ? updates.planMarkdown : updates.plan;
    if (updatedPlan !== undefined) {
      const planPath = path.join(locInfo.ticketDir, 'implementation_plan.md');
      if (isClearSentinel(updatedPlan)) {
        if (fs.existsSync(planPath)) {
          try { fs.unlinkSync(planPath); } catch {}
        }
      } else {
        writeSafeFile(planPath, normalizeEscapedMultiline(String(updatedPlan)));
      }
    }

    this.invalidateTicketCache(locInfo.ticketDir);

    const updatedTicket = (await this.getTicket(`${locInfo.loc.project.code}-${locInfo.id}`))!;
    const syncAction: SyncMutationAction =
      updatedMeta.status === 'Completed' && existing.meta.status !== 'Completed'
        ? 'complete-ticket'
        : updatedMeta.status === 'Rejected' && existing.meta.status !== 'Rejected'
          ? 'reject-ticket'
          : 'update-ticket';
    const changedFields = Object.keys(updates).filter(
      (k) => (updates as any)[k] !== undefined && k !== 'plan' && k !== 'planMarkdown'
    );
    this.recordHubSyncMutation(locInfo.loc, {
      action: syncAction,
      project: locInfo.loc.project.code,
      ticketId: locInfo.id,
      ticketKey: `${locInfo.loc.project.code}-${locInfo.id}`,
      title: updatedMeta.title,
      changedFields,
    });
    if (updatedPlan !== undefined) {
      this.recordHubSyncMutation(locInfo.loc, {
        action: 'save-plan',
        project: locInfo.loc.project.code,
        ticketId: locInfo.id,
        ticketKey: `${locInfo.loc.project.code}-${locInfo.id}`,
      });
    }
    return updatedTicket;
  }

  public async getPlan(id: number | string): Promise<string | null> {
    const locInfo = this.findTicketLocation(id);
    if (!locInfo) return null;

    const planPath = path.join(locInfo.ticketDir, 'implementation_plan.md');
    if (!fs.existsSync(planPath)) return null;
    return normalizeDashesAndMojibake(fs.readFileSync(planPath, 'utf-8').replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
  }

  public async savePlan(id: number | string, planMarkdown: string, lastHash?: string): Promise<void> {
    if (planMarkdown === undefined || planMarkdown === null || typeof planMarkdown !== 'string') {
      throw new Error('Plan markdown content is required and must be a string');
    }

    const prelimLoc = this.findTicketLocation(id);
    if (!prelimLoc) {
      throw new Error(`Ticket #${id} does not exist`);
    }
    assertProjectCompatible(prelimLoc.loc.project, { operation: 'write' });

    return this.withLocationsLock([prelimLoc.loc], async () => {
      const ticket = await this.getTicket(id);
      if (!ticket) {
        throw new Error(`Ticket #${id} does not exist`);
      }

      if (lastHash !== undefined) {
        const currentHash = ticket.sha1 || computeTicketHash(ticket);
        const matchesCurrent = verifyTicketHash(currentHash, lastHash);
        const matchesPreClaim = Boolean(
          !matchesCurrent &&
            ticket.lease?.preClaimSha1 &&
            ticket.lease?.claimRevision === ticket.meta.revision &&
            verifyTicketHash(ticket.lease.preClaimSha1, lastHash)
        );
        if (!matchesCurrent && !matchesPreClaim) {
          throw new EsedreConflictError(id, currentHash, lastHash);
        }
      }

      const locInfo = this.findTicketLocation(id);
      if (!locInfo) {
        throw new Error(`Ticket #${id} could not be located on disk`);
      }

      const planPath = path.join(locInfo.ticketDir, 'implementation_plan.md');
      if (isClearSentinel(planMarkdown)) {
        if (fs.existsSync(planPath)) {
          try { fs.unlinkSync(planPath); } catch {}
        }
      } else {
        writeSafeFile(planPath, normalizeEscapedMultiline(planMarkdown));
      }

      const metaPath = path.join(locInfo.ticketDir, 'meta.json');
      if (fs.existsSync(metaPath)) {
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
          meta.updatedAt = new Date().toISOString();
          meta.revision = (meta.revision || 1) + 1;
          Object.assign(meta, this.resolveTicketVersionStamps(locInfo.loc.project, meta));
          writeSafeFile(metaPath, JSON.stringify(meta, null, 2) + '\n');
        } catch {}
      }
      this.invalidateTicketCache(locInfo.ticketDir);
      this.recordHubSyncMutation(locInfo.loc, {
        action: 'save-plan',
        project: locInfo.loc.project.code,
        ticketId: locInfo.id,
        ticketKey: `${locInfo.loc.project.code}-${locInfo.id}`,
      });
    });
  }

  public async addComment(id: number | string, comment: { author: string; text: string }): Promise<TicketComment> {
    const prelimLoc = this.findTicketLocation(id);
    if (!prelimLoc) {
      throw new Error(`Ticket #${id} does not exist`);
    }
    assertProjectCompatible(prelimLoc.loc.project, { operation: 'write' });

    return this.withLocationsLock([prelimLoc.loc], async () => {
      const ticket = await this.getTicket(id);
      if (!ticket) {
        throw new Error(`Ticket #${id} does not exist`);
      }

      const locInfo = this.findTicketLocation(id);
      if (!locInfo) {
        throw new Error(`Ticket #${id} could not be located on disk`);
      }

      const commentsPath = path.join(locInfo.ticketDir, 'comments.json');
      let comments: TicketComment[] = [];
      if (fs.existsSync(commentsPath)) {
        try {
          comments = JSON.parse(fs.readFileSync(commentsPath, 'utf-8'));
        } catch {}
      }

      const newComment: TicketComment = {
        id: `${locInfo.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: new Date().toISOString(),
        author: normalizeDashesAndMojibake(comment.author || 'User'),
        text: normalizeEscapedMultiline(comment.text).trim(),
      };

      comments.push(newComment);
      writeSafeFile(commentsPath, JSON.stringify(comments, null, 2) + '\n');
      this.invalidateTicketCache(locInfo.ticketDir);
      this.recordHubSyncMutation(locInfo.loc, {
        action: 'add-comment',
        project: locInfo.loc.project.code,
        ticketId: locInfo.id,
        ticketKey: `${locInfo.loc.project.code}-${locInfo.id}`,
      });
      return newComment;
    });
  }

  public async updateComment(
    id: number | string,
    commentId: string,
    text: string,
    options?: { author?: string }
  ): Promise<TicketComment> {
    const cleanCommentId = String(commentId || '').trim();
    if (!cleanCommentId) {
      throw new Error('Comment ID is required to update a comment.');
    }
    const cleanText = normalizeEscapedMultiline(String(text ?? '')).trim();
    if (!cleanText) {
      throw new Error('Comment text cannot be empty.');
    }

    const prelimLoc = this.findTicketLocation(id);
    if (!prelimLoc) {
      throw new Error(`Ticket #${id} does not exist`);
    }
    assertProjectCompatible(prelimLoc.loc.project, { operation: 'write' });

    return this.withLocationsLock([prelimLoc.loc], async () => {
      const locInfo = this.findTicketLocation(id);
      if (!locInfo) {
        throw new Error(`Ticket #${id} could not be located on disk`);
      }

      const commentsPath = path.join(locInfo.ticketDir, 'comments.json');
      let comments: TicketComment[] = [];
      if (fs.existsSync(commentsPath)) {
        try {
          comments = JSON.parse(fs.readFileSync(commentsPath, 'utf-8'));
        } catch {}
      }

      const idx = comments.findIndex((c) => String(c.id) === cleanCommentId);
      if (idx < 0) {
        throw new Error(
          `Comment "${cleanCommentId}" not found on Ticket ${locInfo.loc.project.code}-${locInfo.id}`
        );
      }

      const now = new Date().toISOString();
      const updatedComment: TicketComment = {
        ...comments[idx],
        ...(options?.author ? { author: normalizeDashesAndMojibake(options.author) } : {}),
        text: cleanText,
        editedAt: now,
      };
      comments[idx] = updatedComment;

      writeSafeFile(commentsPath, JSON.stringify(comments, null, 2) + '\n');
      this.invalidateTicketCache(locInfo.ticketDir);
      this.recordHubSyncMutation(locInfo.loc, {
        action: 'update-comment',
        project: locInfo.loc.project.code,
        ticketId: locInfo.id,
        ticketKey: `${locInfo.loc.project.code}-${locInfo.id}`,
      });
      return updatedComment;
    });
  }

  public async deleteComment(
    id: number | string,
    commentId: string
  ): Promise<{ deleted: boolean; commentId: string; removedComment?: TicketComment }> {
    const cleanCommentId = String(commentId || '').trim();
    if (!cleanCommentId) {
      throw new Error('Comment ID is required to delete a comment.');
    }

    const prelimLoc = this.findTicketLocation(id);
    if (!prelimLoc) {
      throw new Error(`Ticket #${id} does not exist`);
    }
    assertProjectCompatible(prelimLoc.loc.project, { operation: 'write' });

    return this.withLocationsLock([prelimLoc.loc], async () => {
      const locInfo = this.findTicketLocation(id);
      if (!locInfo) {
        throw new Error(`Ticket #${id} could not be located on disk`);
      }

      const commentsPath = path.join(locInfo.ticketDir, 'comments.json');
      let comments: TicketComment[] = [];
      if (fs.existsSync(commentsPath)) {
        try {
          comments = JSON.parse(fs.readFileSync(commentsPath, 'utf-8'));
        } catch {}
      }

      const idx = comments.findIndex((c) => String(c.id) === cleanCommentId);
      if (idx < 0) {
        throw new Error(
          `Comment "${cleanCommentId}" not found on Ticket ${locInfo.loc.project.code}-${locInfo.id}`
        );
      }

      const [removedComment] = comments.splice(idx, 1);
      writeSafeFile(commentsPath, JSON.stringify(comments, null, 2) + '\n');
      this.invalidateTicketCache(locInfo.ticketDir);
      this.recordHubSyncMutation(locInfo.loc, {
        action: 'delete-comment',
        project: locInfo.loc.project.code,
        ticketId: locInfo.id,
        ticketKey: `${locInfo.loc.project.code}-${locInfo.id}`,
      });
      return {
        deleted: true,
        commentId: cleanCommentId,
        removedComment,
      };
    });
  }

  public async getAnswers(id: number | string): Promise<Record<string, string>> {
    const locInfo = this.findTicketLocation(id);
    if (!locInfo) return {};

    const answersPath = path.join(locInfo.ticketDir, 'answers.json');
    if (!fs.existsSync(answersPath)) return {};
    try {
      return JSON.parse(fs.readFileSync(answersPath, 'utf-8'));
    } catch {
      return {};
    }
  }

  public async saveAnswer(id: number | string, questionIndex: number, answer: string): Promise<Record<string, string>> {
    const locInfo = this.findTicketLocation(id);
    if (!locInfo) {
      throw new Error(`Ticket #${id} could not be located on disk`);
    }

    return this.withLocationsLock([locInfo.loc], async () => {
      const answersPath = path.join(locInfo.ticketDir, 'answers.json');
      let currentAnswers: Record<string, string> = {};
      if (fs.existsSync(answersPath)) {
        try {
          currentAnswers = JSON.parse(fs.readFileSync(answersPath, 'utf-8'));
        } catch {}
      }

      currentAnswers[String(questionIndex)] = normalizeDashesAndMojibake(answer);
      writeSafeFile(answersPath, JSON.stringify(currentAnswers, null, 2) + '\n');
      this.invalidateTicketCache(locInfo.ticketDir);
      this.recordHubSyncMutation(locInfo.loc, {
        action: 'update-ticket',
        project: locInfo.loc.project.code,
        ticketId: locInfo.id,
        ticketKey: `${locInfo.loc.project.code}-${locInfo.id}`,
        changedFields: ['answers'],
      });
      return currentAnswers;
    });
  }

  public async saveDetail(
    id: number | string,
    detailMarkdown: string,
    metaUpdates?: Partial<TicketMeta>
  ): Promise<{ success: boolean; meta?: TicketMeta; detail?: string }> {
    const locInfo = this.findTicketLocation(id);
    if (!locInfo) {
      throw new Error(`Ticket #${id} could not be located on disk`);
    }

    return this.withLocationsLock([locInfo.loc], async () => {
      let updatedMeta: TicketMeta | undefined;
      if (metaUpdates && Object.keys(metaUpdates).length > 0) {
        const updatedTicket = await this.updateTicket(id, metaUpdates);
        updatedMeta = updatedTicket.meta;
      } else {
        const metaPath = path.join(locInfo.ticketDir, 'meta.json');
        if (fs.existsSync(metaPath)) {
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
            meta.updatedAt = new Date().toISOString();
            meta.revision = (meta.revision || 1) + 1;
            Object.assign(meta, this.resolveTicketVersionStamps(locInfo.loc.project, meta));
            writeSafeFile(metaPath, JSON.stringify(meta, null, 2) + '\n');
          } catch {}
        }
      }

      const detailPath = path.join(locInfo.ticketDir, 'detail.md');
      writeSafeFile(detailPath, normalizeDashesAndMojibake(detailMarkdown));
      this.invalidateTicketCache(locInfo.ticketDir);

      const finalTicket = await this.getTicket(`${locInfo.loc.project.code}-${locInfo.id}`);
      if (!metaUpdates || Object.keys(metaUpdates).length === 0) {
        this.recordHubSyncMutation(locInfo.loc, {
          action: 'update-ticket',
          project: locInfo.loc.project.code,
          ticketId: locInfo.id,
          ticketKey: `${locInfo.loc.project.code}-${locInfo.id}`,
          title: finalTicket?.meta.title,
        });
      }
      return {
        success: true,
        meta: finalTicket?.meta || updatedMeta,
        detail: detailMarkdown,
      };
    });
  }

  private readInlineCommentsFromDir(ticketDir: string): any[] {
    const canonicalPath = path.join(ticketDir, 'inline-comments.json');
    const legacyPath = path.join(ticketDir, 'inline_comments.json');
    const merged: any[] = [];
    const seenKeys = new Set<string>();

    for (const candidate of [canonicalPath, legacyPath]) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf-8'));
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!item || typeof item !== 'object') continue;
            const dedupeKey = item.id
              ? `id:${String(item.id)}`
              : `${item.timestamp || ''}|${item.selectedText || ''}|${item.comment || ''}`;
            if (!seenKeys.has(dedupeKey)) {
              seenKeys.add(dedupeKey);
              merged.push(item);
            }
          }
        }
      } catch {}
    }

    return merged;
  }

  public async getInlineComments(id: number | string): Promise<any[]> {
    const locInfo = this.findTicketLocation(id);
    if (!locInfo) return [];
    return this.readInlineCommentsFromDir(locInfo.ticketDir);
  }

  public async saveInlineComment(
    id: number | string,
    selectedText: string,
    comment: string,
    author?: string
  ): Promise<any[]> {
    const locInfo = this.findTicketLocation(id);
    if (!locInfo) {
      throw new Error(`Ticket #${id} could not be located on disk`);
    }

    return this.withLocationsLock([locInfo.loc], async () => {
      const inlinesPath = path.join(locInfo.ticketDir, 'inline-comments.json');
      const legacyInlinesPath = path.join(locInfo.ticketDir, 'inline_comments.json');
      const currentInlines = this.readInlineCommentsFromDir(locInfo.ticketDir);

      const newEntry = {
        id: `${locInfo.id}-ic-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        selectedText: normalizeDashesAndMojibake(selectedText),
        comment: normalizeEscapedMultiline(comment).trim(),
        author: normalizeDashesAndMojibake(author || 'Developer'),
        timestamp: new Date().toISOString(),
      };
      currentInlines.push(newEntry);
      writeSafeFile(inlinesPath, JSON.stringify(currentInlines, null, 2) + '\n');
      if (fs.existsSync(legacyInlinesPath)) {
        try {
          fs.unlinkSync(legacyInlinesPath);
        } catch {}
      }
      this.invalidateTicketCache(locInfo.ticketDir);
      this.recordHubSyncMutation(locInfo.loc, {
        action: 'add-comment',
        project: locInfo.loc.project.code,
        ticketId: locInfo.id,
        ticketKey: `${locInfo.loc.project.code}-${locInfo.id}`,
      });
      return currentInlines;
    });
  }

  public async saveAttachment(
    id: number | string,
    filename: string,
    buffer: Buffer
  ): Promise<{ filename: string; relativePath: string }> {
    const locInfo = this.findTicketLocation(id);
    if (!locInfo) {
      throw new Error(`Ticket #${id} could not be located on disk`);
    }

    const MAX_ATTACHMENT_SIZE_BYTES = 10 * 1024 * 1024;
    if (buffer.length > MAX_ATTACHMENT_SIZE_BYTES) {
      throw new Error(`Attachment exceeds maximum allowable size of 10MB (received ${(buffer.length / (1024 * 1024)).toFixed(1)}MB)`);
    }

    return this.withLocationsLock([locInfo.loc], async () => {
      const attachmentsDir = path.join(locInfo.ticketDir, 'attachments');
      if (!fs.existsSync(attachmentsDir)) {
        fs.mkdirSync(attachmentsDir, { recursive: true });
      }

      const MAX_TICKET_ATTACHMENTS = 30;
      const existingFiles = fs.readdirSync(attachmentsDir);
      if (existingFiles.length >= MAX_TICKET_ATTACHMENTS) {
        throw new Error(`Ticket #${id} has reached the maximum allowed limit of ${MAX_TICKET_ATTACHMENTS} attachments`);
      }

      let safeName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
      if (!safeName || safeName === '.' || safeName === '..' || safeName.replace(/_/g, '') === '') {
        safeName = `attachment_${Date.now()}`;
      }
      let targetFile = path.join(attachmentsDir, safeName);
      if (fs.existsSync(targetFile)) {
        const ext = path.extname(safeName);
        const nameWithoutExt = path.basename(safeName, ext);
        safeName = `${nameWithoutExt}_${Date.now()}${ext}`;
        targetFile = path.join(attachmentsDir, safeName);
      }
      writeSafeFile(targetFile, buffer);
      this.invalidateTicketCache(locInfo.ticketDir);
      this.recordHubSyncMutation(locInfo.loc, {
        action: 'update-ticket',
        project: locInfo.loc.project.code,
        ticketId: locInfo.id,
        ticketKey: `${locInfo.loc.project.code}-${locInfo.id}`,
        changedFields: ['attachment'],
      });
      return { filename: safeName, relativePath: `attachments/${safeName}` };
    });
  }

  public getAttachmentPath(id: number | string, filename: string): string | null {
    const locInfo = this.findTicketLocation(id);
    if (!locInfo) return null;
    const safeName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!safeName || safeName === '.' || safeName === '..') return null;
    const attachmentsDir = path.resolve(locInfo.ticketDir, 'attachments');
    const target = path.resolve(attachmentsDir, safeName);
    if (!target.startsWith(attachmentsDir)) return null;
    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      return target;
    }
    return null;
  }

  public resolveTicketIdentifier(
    id: number | string,
    defaultProject?: string
  ): { loc: ResolvedProjectLocation; ticketDir: string; id: number; key: string; project: string } | null {
    const str = String(id).trim().replace(/^#/, '');
    const effectiveProject =
      defaultProject && defaultProject.trim() && defaultProject.trim().toLowerCase() !== 'all'
        ? defaultProject.trim()
        : this.config.projectCode;
    if (!/^([a-zA-Z0-9]{1,8})[-_:](\d+)$/i.test(str) && effectiveProject && effectiveProject.toLowerCase() !== 'all') {
      const candidate = this.findTicketLocation(`${effectiveProject}-${str}`);
      if (candidate) {
        return {
          ...candidate,
          key: `${candidate.loc.project.code}-${candidate.id}`,
          project: candidate.loc.project.code,
        };
      }
      if (defaultProject && defaultProject.trim() && defaultProject.trim().toLowerCase() !== 'all') {
        return null;
      }
    }
    const loc = this.findTicketLocation(str);
    if (!loc) return null;
    return {
      ...loc,
      key: `${loc.loc.project.code}-${loc.id}`,
      project: loc.loc.project.code,
    };
  }

  private wouldCreateCycle(
    sourceKey: string,
    targetKey: string,
    relation: TicketLinkRelation
  ): boolean {
    if (relation !== 'blocks' && relation !== 'parent-of') {
      return false;
    }
    const sLower = sourceKey.toLowerCase();
    const visited = new Set<string>();
    const queue = [targetKey.toLowerCase()];

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current === sLower) {
        return true;
      }
      if (visited.has(current)) continue;
      visited.add(current);

      const loc = this.findTicketLocation(current);
      if (!loc) continue;
      const metaPath = path.join(loc.ticketDir, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      try {
        const meta: TicketMeta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        if (Array.isArray(meta.links)) {
          for (const l of meta.links) {
            if (l.relation === relation) {
              queue.push(l.targetKey.toLowerCase());
            }
          }
        }
      } catch {}
    }
    return false;
  }

  public enrichTicketLinks(
    ticket: EsedreTicket,
    preResolvedLocations?: ResolvedProjectLocation[]
  ): void {
    if (!ticket.meta.links || ticket.meta.links.length === 0) {
      ticket.links = [];
      ticket.isBlocked = false;
      return;
    }

    const locations = preResolvedLocations ?? this.resolveProjectLocations();
    const enriched: EnrichedTicketLink[] = [];
    let isBlocked = false;

    const applyTargetMeta = (
      enrichedLink: EnrichedTicketLink,
      relation: TicketLinkRelation,
      targetMeta: TicketMeta
    ): boolean => {
      enrichedLink.targetTitle = targetMeta.title;
      enrichedLink.targetType = targetMeta.type || targetMeta.category || 'Feature';
      enrichedLink.targetStatus = targetMeta.status || 'Planned';
      enrichedLink.isTargetCompleted = targetMeta.status === 'Completed';
      if (targetMeta.priority) {
        enrichedLink.targetPriority = normalizePriority(targetMeta.priority);
      }
      enrichedLink.isResolved = true;
      if (relation === 'blocked-by' && targetMeta.status !== 'Completed') {
        enrichedLink.isBlockedByUncompleted = true;
        return true;
      }
      return false;
    };

    for (const link of ticket.meta.links) {
      const enrichedLink: EnrichedTicketLink = { ...link, isResolved: false };

      let resolvedFromMemory = false;
      const prefixMatch = String(link.targetKey || '').trim().match(/^([a-zA-Z0-9]{1,8})[-_:](\d+)$/i);
      if (prefixMatch) {
        const directLoc = locations.find((l) => !l.isSharedDir && isProjectMatch(l.project.code, prefixMatch[1]));
        if (directLoc) {
          const directKey = path.resolve(directLoc.ticketsDir, String(parseInt(prefixMatch[2], 10)));
          const cachedTarget = this.ticketMemoryCache.get(directKey);
          if (cachedTarget) {
            if (applyTargetMeta(enrichedLink, link.relation, cachedTarget.ticket.meta)) {
              isBlocked = true;
            }
            resolvedFromMemory = true;
          }
        }
      }

      if (!resolvedFromMemory) {
        const targetLoc = this.findTicketLocation(link.targetKey, locations);
        if (targetLoc) {
          const cachedTarget = this.ticketMemoryCache.get(path.resolve(targetLoc.ticketDir));
          if (cachedTarget) {
            if (applyTargetMeta(enrichedLink, link.relation, cachedTarget.ticket.meta)) {
              isBlocked = true;
            }
          } else {
            const targetMetaPath = path.join(targetLoc.ticketDir, 'meta.json');
            if (fs.existsSync(targetMetaPath)) {
              try {
                const targetMeta: TicketMeta = JSON.parse(fs.readFileSync(targetMetaPath, 'utf-8'));
                if (applyTargetMeta(enrichedLink, link.relation, targetMeta)) {
                  isBlocked = true;
                }
              } catch {}
            }
          }
        }
      }
      enriched.push(enrichedLink);
    }

    ticket.links = enriched;
    ticket.isBlocked = isBlocked;
  }

  public async addTicketLinks(
    sourceId: number | string,
    relation: TicketLinkRelation,
    targetIds: Array<number | string>,
    options?: { author?: string; project?: string }
  ): Promise<{ source: EsedreTicket; targets: EsedreTicket[] }> {
    if (!INVERSE_RELATIONS[relation]) {
      throw new Error(
        `Invalid link relation: "${relation}". Valid relations: ${Object.keys(INVERSE_RELATIONS).join(', ')}`
      );
    }

    const sourceInfo = this.resolveTicketIdentifier(sourceId, options?.project || this.config.projectCode);
    if (!sourceInfo) {
      throw new Error(`Source ticket #${sourceId} could not be located.`);
    }

    assertProjectCompatible(sourceInfo.loc.project, { operation: 'write', feature: 'ticket-linking' });

    if (!Array.isArray(targetIds) || targetIds.length === 0) {
      throw new Error('At least one targetTicketId is required.');
    }

    const resolvedTargets: Array<NonNullable<ReturnType<FilesystemStorageAdapter['resolveTicketIdentifier']>>> = [];
    const seenKeys = new Set<string>();

    for (const rawTargetId of targetIds) {
      const targetInfo = this.resolveTicketIdentifier(
        rawTargetId,
        options?.project || sourceInfo.project || this.config.projectCode
      );
      if (!targetInfo) {
        throw new Error(`Target ticket #${rawTargetId} could not be located.`);
      }

      assertProjectCompatible(targetInfo.loc.project, { operation: 'write', feature: 'ticket-linking' });

      if (sourceInfo.key.toLowerCase() === targetInfo.key.toLowerCase()) {
        throw new Error(`Cannot link ticket ${sourceInfo.key} to itself.`);
      }

      if (this.wouldCreateCycle(sourceInfo.key, targetInfo.key, relation)) {
        throw new Error(
          `Circular dependency detected: linking ${sourceInfo.key} -> ${targetInfo.key} with "${relation}" forms a cycle.`
        );
      }

      const lowerKey = targetInfo.key.toLowerCase();
      if (!seenKeys.has(lowerKey)) {
        seenKeys.add(lowerKey);
        resolvedTargets.push(targetInfo);
      }
    }

    return this.withLocationsLock([sourceInfo.loc, ...resolvedTargets.map((t) => t.loc)], async () => {
      for (const targetInfo of resolvedTargets) {
        if (this.wouldCreateCycle(sourceInfo.key, targetInfo.key, relation)) {
          throw new Error(
            `Circular dependency detected: linking ${sourceInfo.key} -> ${targetInfo.key} with "${relation}" forms a cycle.`
          );
        }
      }

      const now = new Date().toISOString();
      const sourceMetaPath = path.join(sourceInfo.ticketDir, 'meta.json');
      const sourceMeta: TicketMeta = JSON.parse(fs.readFileSync(sourceMetaPath, 'utf-8'));
      sourceMeta.links = sourceMeta.links || [];

      for (const targetInfo of resolvedTargets) {
        const existingSourceLink = sourceMeta.links.find(
          (l) => l.targetKey.toLowerCase() === targetInfo.key.toLowerCase()
        );
        if (existingSourceLink) {
          existingSourceLink.relation = relation;
          existingSourceLink.targetProject = targetInfo.project;
          existingSourceLink.targetId = targetInfo.id;
        } else {
          sourceMeta.links.push({
            relation,
            targetKey: targetInfo.key,
            targetProject: targetInfo.project,
            targetId: targetInfo.id,
            createdAt: now,
            createdBy: options?.author ? normalizeDashesAndMojibake(options.author) : undefined,
          });
        }
      }

      sourceMeta.updatedAt = now;
      sourceMeta.revision = (sourceMeta.revision || 1) + 1;
      Object.assign(sourceMeta, this.resolveTicketVersionStamps(sourceInfo.loc.project, sourceMeta));
      writeSafeFile(sourceMetaPath, JSON.stringify(sourceMeta, null, 2) + '\n');
      this.invalidateTicketCache(sourceInfo.ticketDir);

      const updatedTargets: EsedreTicket[] = [];
      const inverseRel = INVERSE_RELATIONS[relation];
      for (const targetInfo of resolvedTargets) {
        const targetMetaPath = path.join(targetInfo.ticketDir, 'meta.json');
        if (fs.existsSync(targetMetaPath)) {
          try {
            const targetMeta: TicketMeta = JSON.parse(fs.readFileSync(targetMetaPath, 'utf-8'));
            targetMeta.links = targetMeta.links || [];
            const existingTargetLink = targetMeta.links.find(
              (l) => l.targetKey.toLowerCase() === sourceInfo.key.toLowerCase()
            );

            if (existingTargetLink) {
              existingTargetLink.relation = inverseRel;
              existingTargetLink.targetProject = sourceInfo.project;
              existingTargetLink.targetId = sourceInfo.id;
            } else {
              targetMeta.links.push({
                relation: inverseRel,
                targetKey: sourceInfo.key,
                targetProject: sourceInfo.project,
                targetId: sourceInfo.id,
                createdAt: now,
                createdBy: options?.author ? normalizeDashesAndMojibake(options.author) : undefined,
              });
            }

            targetMeta.updatedAt = now;
            targetMeta.revision = (targetMeta.revision || 1) + 1;
            Object.assign(targetMeta, this.resolveTicketVersionStamps(targetInfo.loc.project, targetMeta));
            writeSafeFile(targetMetaPath, JSON.stringify(targetMeta, null, 2) + '\n');
            this.invalidateTicketCache(targetInfo.ticketDir);
            const updatedTarget = await this.getTicket(targetInfo.key);
            if (updatedTarget) {
              updatedTargets.push(updatedTarget);
            }
            if (
              targetInfo.loc.sourceType === 'hub' &&
              targetInfo.loc.hubDir &&
              (!sourceInfo.loc.hubDir ||
                normalizeRealPath(targetInfo.loc.hubDir) !== normalizeRealPath(sourceInfo.loc.hubDir))
            ) {
              this.recordHubSyncMutation(targetInfo.loc, {
                action: 'link-ticket',
                project: targetInfo.project,
                ticketId: targetInfo.id,
                ticketKey: targetInfo.key,
                targetKey: sourceInfo.key,
              });
            }
          } catch {}
        }
      }

      const updatedSource = (await this.getTicket(sourceInfo.key))!;
      this.recordHubSyncMutation(sourceInfo.loc, {
        action: 'link-ticket',
        project: sourceInfo.project,
        ticketId: sourceInfo.id,
        ticketKey: sourceInfo.key,
        targetKey: resolvedTargets.map((t) => t.key).join(', '),
      });
      return { source: updatedSource, targets: updatedTargets };
    });
  }

  public async removeTicketLinks(
    sourceId: number | string,
    targetIds: Array<number | string>,
    options?: { relation?: TicketLinkRelation; project?: string }
  ): Promise<{ source: EsedreTicket; targets: EsedreTicket[] }> {
    const sourceInfo = this.resolveTicketIdentifier(sourceId, options?.project || this.config.projectCode);
    if (!sourceInfo) {
      throw new Error(`Source ticket #${sourceId} could not be located.`);
    }

    assertProjectCompatible(sourceInfo.loc.project, { operation: 'write', feature: 'ticket-linking' });

    if (!Array.isArray(targetIds) || targetIds.length === 0) {
      throw new Error('At least one targetTicketId is required.');
    }

    const resolvedTargets: Array<{
      targetKey: string;
      targetInfo: ReturnType<FilesystemStorageAdapter['resolveTicketIdentifier']>;
    }> = [];
    const seenKeys = new Set<string>();

    for (const rawTargetId of targetIds) {
      const targetInfo = this.resolveTicketIdentifier(
        rawTargetId,
        options?.project || sourceInfo.project || this.config.projectCode
      );
      if (targetInfo) {
        assertProjectCompatible(targetInfo.loc.project, { operation: 'write', feature: 'ticket-linking' });
      }
      const targetKey = targetInfo ? targetInfo.key : String(rawTargetId).trim();
      const lowerKey = targetKey.toLowerCase();
      if (!seenKeys.has(lowerKey)) {
        seenKeys.add(lowerKey);
        resolvedTargets.push({ targetKey, targetInfo });
      }
    }

    return this.withLocationsLock([sourceInfo.loc, ...resolvedTargets.map((t) => t.targetInfo?.loc)], async () => {
      const targetKeySet = new Set(resolvedTargets.map((t) => t.targetKey.toLowerCase()));
      const now = new Date().toISOString();
      const sourceMetaPath = path.join(sourceInfo.ticketDir, 'meta.json');
      if (fs.existsSync(sourceMetaPath)) {
        try {
          const sourceMeta: TicketMeta = JSON.parse(fs.readFileSync(sourceMetaPath, 'utf-8'));
          if (Array.isArray(sourceMeta.links)) {
            const originalLen = sourceMeta.links.length;
            sourceMeta.links = sourceMeta.links.filter(
              (l) =>
                !(
                  targetKeySet.has(l.targetKey.toLowerCase()) &&
                  (!options?.relation || l.relation === options.relation)
                )
            );
            if (sourceMeta.links.length !== originalLen) {
              sourceMeta.updatedAt = now;
              sourceMeta.revision = (sourceMeta.revision || 1) + 1;
              Object.assign(sourceMeta, this.resolveTicketVersionStamps(sourceInfo.loc.project, sourceMeta));
              writeSafeFile(sourceMetaPath, JSON.stringify(sourceMeta, null, 2) + '\n');
              this.invalidateTicketCache(sourceInfo.ticketDir);
            }
          }
        } catch {}
      }

      const updatedTargets: EsedreTicket[] = [];
      for (const { targetInfo } of resolvedTargets) {
        if (!targetInfo) continue;
        const targetMetaPath = path.join(targetInfo.ticketDir, 'meta.json');
        if (fs.existsSync(targetMetaPath)) {
          try {
            const targetMeta: TicketMeta = JSON.parse(fs.readFileSync(targetMetaPath, 'utf-8'));
            if (Array.isArray(targetMeta.links)) {
              const originalLen = targetMeta.links.length;
              targetMeta.links = targetMeta.links.filter(
                (l) =>
                  !(
                    l.targetKey.toLowerCase() === sourceInfo.key.toLowerCase() &&
                    (!options?.relation || l.relation === INVERSE_RELATIONS[options.relation])
                  )
              );
              if (targetMeta.links.length !== originalLen) {
                targetMeta.updatedAt = now;
                targetMeta.revision = (targetMeta.revision || 1) + 1;
                Object.assign(targetMeta, this.resolveTicketVersionStamps(targetInfo.loc.project, targetMeta));
                writeSafeFile(targetMetaPath, JSON.stringify(targetMeta, null, 2) + '\n');
                this.invalidateTicketCache(targetInfo.ticketDir);
                if (
                  targetInfo.loc.sourceType === 'hub' &&
                  targetInfo.loc.hubDir &&
                  (!sourceInfo.loc.hubDir ||
                    normalizeRealPath(targetInfo.loc.hubDir) !== normalizeRealPath(sourceInfo.loc.hubDir))
                ) {
                  this.recordHubSyncMutation(targetInfo.loc, {
                    action: 'unlink-ticket',
                    project: targetInfo.project,
                    ticketId: targetInfo.id,
                    ticketKey: targetInfo.key,
                    targetKey: sourceInfo.key,
                  });
                }
              }
            }
            const updatedTarget = await this.getTicket(targetInfo.key);
            if (updatedTarget) {
              updatedTargets.push(updatedTarget);
            }
          } catch {}
        }
      }

      const updatedSource = (await this.getTicket(sourceInfo.key))!;
      this.recordHubSyncMutation(sourceInfo.loc, {
        action: 'unlink-ticket',
        project: sourceInfo.project,
        ticketId: sourceInfo.id,
        ticketKey: sourceInfo.key,
        targetKey: resolvedTargets.map((t) => t.targetKey).join(', '),
      });
      return { source: updatedSource, targets: updatedTargets };
    });
  }

  public async addTicketLink(
    sourceId: number | string,
    relation: TicketLinkRelation,
    targetId: number | string,
    options?: { author?: string; project?: string }
  ): Promise<{ source: EsedreTicket; target?: EsedreTicket }> {
    const res = await this.addTicketLinks(sourceId, relation, [targetId], options);
    return { source: res.source, target: res.targets[0] };
  }

  public async removeTicketLink(
    sourceId: number | string,
    targetId: number | string,
    options?: { relation?: TicketLinkRelation; project?: string }
  ): Promise<{ source: EsedreTicket; target?: EsedreTicket }> {
    const res = await this.removeTicketLinks(sourceId, [targetId], options);
    return { source: res.source, target: res.targets[0] };
  }

  private readValidLeaseFromDir(ticketDir: string, projectCode: string, ticketId: number): TicketLease | null {
    const leasePath = path.join(ticketDir, 'lease.json');
    if (!fs.existsSync(leasePath)) return null;
    try {
      const parsed: TicketLease = JSON.parse(fs.readFileSync(leasePath, 'utf-8'));
      const expMs = Date.parse(parsed.expiresAt);
      if (!isNaN(expMs) && expMs <= Date.now()) {
        try { fs.unlinkSync(leasePath); } catch {}
        this.invalidateTicketCache(ticketDir);
        return null;
      }
      parsed.project = projectCode;
      parsed.ticketId = ticketId;
      parsed.ticketKey = `${projectCode}-${ticketId}`;
      return parsed;
    } catch {
      return null;
    }
  }

  public async claimTicket(input: ClaimLeaseInput): Promise<ClaimLeaseResult> {
    const resolved = this.resolveTicketIdentifier(input.ticketId, input.project || this.config.projectCode);
    if (!resolved) {
      throw new Error(`Ticket #${input.ticketId} could not be located.`);
    }

    assertProjectCompatible(resolved.loc.project, { operation: 'write', feature: 'ticket-leases' });

    return this.withLocationsLock([resolved.loc], async () => {
      let effectiveWorktree: string | undefined;
      const isRemoteHostname = Boolean(
        input.hostname?.trim() && input.hostname.trim().toLowerCase() !== os.hostname().toLowerCase(),
      );
      if (input.worktree?.trim()) {
        effectiveWorktree = path.resolve(input.worktree.trim());
      } else if (!isRemoteHostname) {
        const projectRepoRoot = this.getProjectRepoRoot(resolved.project);
        if (projectRepoRoot) {
          effectiveWorktree =
            isPathInside(process.cwd(), projectRepoRoot) && isWorkspaceOrGitDir(process.cwd())
              ? process.cwd()
              : projectRepoRoot;
        } else if (isWorkspaceOrGitDir(this.workspaceRoot)) {
          effectiveWorktree = this.workspaceRoot;
        }
      }

      const identity = resolveWorkerIdentity({
        holder: input.holder,
        agentType: input.agentType,
        hostname: input.hostname,
        sessionId: input.sessionId,
        branch: input.branch,
        worktree: effectiveWorktree,
        configDefaultAuthor: this.config.defaultAuthor,
      });

      const ttlMinutes =
        typeof input.ttlMinutes === 'number' && input.ttlMinutes > 0
          ? Math.min(Math.max(1, Math.round(input.ttlMinutes)), 24 * 60)
          : DEFAULT_LEASE_TTL_MINUTES;

      const existingLease = this.readValidLeaseFromDir(resolved.ticketDir, resolved.project, resolved.id);
      let renewed = false;
      let overridden = false;

      if (existingLease) {
        const isSameOwner = isMatchingLeaseOwner(existingLease, {
          holder: identity.holder,
          hostname: identity.hostname,
          sessionId: identity.sessionId,
        });
        if (!isSameOwner && !input.force) {
          throw new EsedreLeaseConflictError(resolved.key, existingLease);
        }
        if (isSameOwner) {
          renewed = true;
        } else {
          overridden = true;
        }
      }

      const now = new Date();
      const nowIso = now.toISOString();
      const expiresIso = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();

      const effectiveAgentType = identity.agentType || (renewed ? existingLease?.agentType : undefined);
      const lease: TicketLease = {
        ticketId: resolved.id,
        ticketKey: resolved.key,
        project: resolved.project,
        holder: normalizeDashesAndMojibake(identity.holder),
        ...(effectiveAgentType ? { agentType: normalizeDashesAndMojibake(effectiveAgentType) } : {}),
        ...(identity.hostname ? { hostname: normalizeDashesAndMojibake(identity.hostname) } : {}),
        ...(identity.sessionId ? { sessionId: normalizeDashesAndMojibake(identity.sessionId) } : {}),
        ...(identity.branch ? { branch: normalizeDashesAndMojibake(identity.branch) } : {}),
        ...(identity.worktree ? { worktree: identity.worktree } : {}),
        claimedAt: renewed && existingLease ? existingLease.claimedAt : nowIso,
        renewedAt: nowIso,
        expiresAt: expiresIso,
        ttlMinutes,
      };

      const leasePath = path.join(resolved.ticketDir, 'lease.json');
      writeSafeFile(leasePath, JSON.stringify(lease, null, 2) + '\n');
      this.invalidateTicketCache(resolved.ticketDir);

      let ticket = (await this.getTicket(resolved.key))!;
      const preClaimSha1 = ticket.sha1 || computeTicketHash(ticket);
      const targetStatus = input.statusOnClaim ?? (ticket.meta.status === 'Planned' ? 'In Development' : undefined);
      if (targetStatus && ticket.meta.status !== targetStatus) {
        ticket = await this.updateTicket(resolved.key, {
          status: targetStatus,
          isActivePlanning: targetStatus === 'In Development' ? true : ticket.meta.isActivePlanning,
        });
        if (preClaimSha1 && ticket.meta.revision) {
          lease.preClaimSha1 = preClaimSha1;
          lease.claimRevision = ticket.meta.revision;
          writeSafeFile(leasePath, JSON.stringify(lease, null, 2) + '\n');
          this.invalidateTicketCache(resolved.ticketDir);
          ticket = (await this.getTicket(resolved.key))!;
        }
      } else if (
        renewed &&
        existingLease?.preClaimSha1 &&
        existingLease?.claimRevision === ticket.meta.revision
      ) {
        lease.preClaimSha1 = existingLease.preClaimSha1;
        lease.claimRevision = existingLease.claimRevision;
        writeSafeFile(leasePath, JSON.stringify(lease, null, 2) + '\n');
        this.invalidateTicketCache(resolved.ticketDir);
        ticket = (await this.getTicket(resolved.key))!;
      }

      return {
        lease,
        ticket,
        renewed,
        ...(overridden ? { overridden: true } : {}),
      };
    });
  }

  public async claimTickets(input: BatchClaimLeaseInput): Promise<ClaimLeaseResult[]> {
    if (!Array.isArray(input.ticketIds) || input.ticketIds.length === 0) {
      return [];
    }

    const resolvedItems: Array<NonNullable<ReturnType<FilesystemStorageAdapter['resolveTicketIdentifier']>>> = [];
    const seenKeys = new Set<string>();
    for (const rawId of input.ticketIds) {
      const resolved = this.resolveTicketIdentifier(rawId, input.project || this.config.projectCode);
      if (!resolved) {
        throw new Error(`Ticket #${rawId} could not be located.`);
      }
      assertProjectCompatible(resolved.loc.project, { operation: 'write', feature: 'ticket-leases' });
      const lowerKey = resolved.key.toLowerCase();
      if (!seenKeys.has(lowerKey)) {
        seenKeys.add(lowerKey);
        resolvedItems.push(resolved);
      }
    }

    const ttlMinutes =
      typeof input.ttlMinutes === 'number' && input.ttlMinutes > 0
        ? Math.min(Math.max(1, Math.round(input.ttlMinutes)), 24 * 60)
        : DEFAULT_LEASE_TTL_MINUTES;

    const isRemoteHostname = Boolean(
      input.hostname?.trim() && input.hostname.trim().toLowerCase() !== os.hostname().toLowerCase(),
    );

    return this.withLocationsLock(
      resolvedItems.map((r) => r.loc),
      async () => {
        const identityByProject = new Map<string, ReturnType<typeof resolveWorkerIdentity>>();
        const prepared: Array<{
          resolved: (typeof resolvedItems)[number];
          identity: ReturnType<typeof resolveWorkerIdentity>;
          existingLease: TicketLease | null;
          renewed: boolean;
          overridden: boolean;
        }> = [];

        // Upfront conflict validation across all tickets before writing any lease or mutating status
        for (const resolved of resolvedItems) {
          const projKey = resolved.project.toLowerCase();
          let identity = identityByProject.get(projKey);
          if (!identity) {
            let effectiveWorktree: string | undefined;
            if (input.worktree?.trim()) {
              effectiveWorktree = path.resolve(input.worktree.trim());
            } else if (!isRemoteHostname) {
              const projectRepoRoot = this.getProjectRepoRoot(resolved.project);
              if (projectRepoRoot) {
                effectiveWorktree =
                  isPathInside(process.cwd(), projectRepoRoot) && isWorkspaceOrGitDir(process.cwd())
                    ? process.cwd()
                    : projectRepoRoot;
              } else if (isWorkspaceOrGitDir(this.workspaceRoot)) {
                effectiveWorktree = this.workspaceRoot;
              }
            }
            identity = resolveWorkerIdentity({
              holder: input.holder,
              agentType: input.agentType,
              hostname: input.hostname,
              sessionId: input.sessionId,
              branch: input.branch,
              worktree: effectiveWorktree,
              configDefaultAuthor: this.config.defaultAuthor,
            });
            identityByProject.set(projKey, identity);
          }

          const existingLease = this.readValidLeaseFromDir(resolved.ticketDir, resolved.project, resolved.id);
          let renewed = false;
          let overridden = false;
          if (existingLease) {
            const isSameOwner = isMatchingLeaseOwner(existingLease, {
              holder: identity.holder,
              hostname: identity.hostname,
              sessionId: identity.sessionId,
            });
            if (!isSameOwner && !input.force) {
              throw new EsedreLeaseConflictError(resolved.key, existingLease);
            }
            if (isSameOwner) {
              renewed = true;
            } else {
              overridden = true;
            }
          }

          prepared.push({ resolved, identity, existingLease, renewed, overridden });
        }

        const now = new Date();
        const nowIso = now.toISOString();
        const expiresIso = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();
        const results: ClaimLeaseResult[] = [];

        for (const item of prepared) {
          const { resolved, identity, existingLease, renewed, overridden } = item;
          const effectiveAgentType = identity.agentType || (renewed ? existingLease?.agentType : undefined);
          const lease: TicketLease = {
            ticketId: resolved.id,
            ticketKey: resolved.key,
            project: resolved.project,
            holder: normalizeDashesAndMojibake(identity.holder),
            ...(effectiveAgentType ? { agentType: normalizeDashesAndMojibake(effectiveAgentType) } : {}),
            ...(identity.hostname ? { hostname: normalizeDashesAndMojibake(identity.hostname) } : {}),
            ...(identity.sessionId ? { sessionId: normalizeDashesAndMojibake(identity.sessionId) } : {}),
            ...(identity.branch ? { branch: normalizeDashesAndMojibake(identity.branch) } : {}),
            ...(identity.worktree ? { worktree: identity.worktree } : {}),
            claimedAt: renewed && existingLease ? existingLease.claimedAt : nowIso,
            renewedAt: nowIso,
            expiresAt: expiresIso,
            ttlMinutes,
          };

          const leasePath = path.join(resolved.ticketDir, 'lease.json');
          writeSafeFile(leasePath, JSON.stringify(lease, null, 2) + '\n');
          this.invalidateTicketCache(resolved.ticketDir);

          let ticket = (await this.getTicket(resolved.key))!;
          const preClaimSha1 = ticket.sha1 || computeTicketHash(ticket);
          const targetStatus = input.statusOnClaim ?? (ticket.meta.status === 'Planned' ? 'In Development' : undefined);
          if (targetStatus && ticket.meta.status !== targetStatus) {
            ticket = await this.updateTicket(resolved.key, {
              status: targetStatus,
              isActivePlanning: targetStatus === 'In Development' ? true : ticket.meta.isActivePlanning,
            });
            if (preClaimSha1 && ticket.meta.revision) {
              lease.preClaimSha1 = preClaimSha1;
              lease.claimRevision = ticket.meta.revision;
              writeSafeFile(leasePath, JSON.stringify(lease, null, 2) + '\n');
              this.invalidateTicketCache(resolved.ticketDir);
              ticket = (await this.getTicket(resolved.key))!;
            }
          } else if (
            renewed &&
            existingLease?.preClaimSha1 &&
            existingLease?.claimRevision === ticket.meta.revision
          ) {
            lease.preClaimSha1 = existingLease.preClaimSha1;
            lease.claimRevision = existingLease.claimRevision;
            writeSafeFile(leasePath, JSON.stringify(lease, null, 2) + '\n');
            this.invalidateTicketCache(resolved.ticketDir);
            ticket = (await this.getTicket(resolved.key))!;
          }

          results.push({
            lease,
            ticket,
            renewed,
            ...(overridden ? { overridden: true } : {}),
          });
        }

        return results;
      }
    );
  }

  public async renewLease(input: RenewLeaseInput): Promise<TicketLease> {
    const resolved = this.resolveTicketIdentifier(input.ticketId, input.project || this.config.projectCode);
    if (!resolved) {
      throw new Error(`Ticket #${input.ticketId} could not be located.`);
    }

    return this.withLocationsLock([resolved.loc], async () => {
      const existingLease = this.readValidLeaseFromDir(resolved.ticketDir, resolved.project, resolved.id);
      if (!existingLease) {
        throw new Error(`Ticket ${resolved.key} does not have an active lease to renew.`);
      }

      const hasOwnershipClaim = Boolean(input.holder?.trim() || input.sessionId?.trim());
      if (hasOwnershipClaim && !input.force) {
        const callerHostname = input.hostname?.trim() || os.hostname() || 'local-host';
        const isSameOwner = isMatchingLeaseOwner(existingLease, {
          holder: input.holder,
          hostname: callerHostname,
          sessionId: input.sessionId,
        });
        if (!isSameOwner) {
          throw new EsedreLeaseConflictError(resolved.key, existingLease);
        }
      }

      const ttlMinutes =
        typeof input.ttlMinutes === 'number' && input.ttlMinutes > 0
          ? Math.min(Math.max(1, Math.round(input.ttlMinutes)), 24 * 60)
          : existingLease.ttlMinutes || DEFAULT_LEASE_TTL_MINUTES;

      const now = new Date();
      const updatedLease: TicketLease = {
        ...existingLease,
        ...(input.holder?.trim() ? { holder: normalizeDashesAndMojibake(input.holder.trim()) } : {}),
        renewedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString(),
        ttlMinutes,
      };

      const leasePath = path.join(resolved.ticketDir, 'lease.json');
      writeSafeFile(leasePath, JSON.stringify(updatedLease, null, 2) + '\n');
      this.invalidateTicketCache(resolved.ticketDir);
      return updatedLease;
    });
  }

  public async renewLeases(input: BatchRenewLeaseInput): Promise<TicketLease[]> {
    if (!Array.isArray(input.ticketIds) || input.ticketIds.length === 0) {
      return [];
    }

    const resolvedItems: Array<NonNullable<ReturnType<FilesystemStorageAdapter['resolveTicketIdentifier']>>> = [];
    const seenKeys = new Set<string>();
    for (const rawId of input.ticketIds) {
      const resolved = this.resolveTicketIdentifier(rawId, input.project || this.config.projectCode);
      if (!resolved) {
        throw new Error(`Ticket #${rawId} could not be located.`);
      }
      const lowerKey = resolved.key.toLowerCase();
      if (!seenKeys.has(lowerKey)) {
        seenKeys.add(lowerKey);
        resolvedItems.push(resolved);
      }
    }

    const hasOwnershipClaim = Boolean(input.holder?.trim() || input.sessionId?.trim());
    const callerHostname = input.hostname?.trim() || os.hostname() || 'local-host';

    return this.withLocationsLock(
      resolvedItems.map((r) => r.loc),
      async () => {
        const prepared: Array<{
          resolved: (typeof resolvedItems)[number];
          existingLease: TicketLease;
        }> = [];

        // Upfront existence and ownership validation across all tickets before writing
        for (const resolved of resolvedItems) {
          const existingLease = this.readValidLeaseFromDir(resolved.ticketDir, resolved.project, resolved.id);
          if (!existingLease) {
            throw new Error(`Ticket ${resolved.key} does not have an active lease to renew.`);
          }
          if (hasOwnershipClaim && !input.force) {
            const isSameOwner = isMatchingLeaseOwner(existingLease, {
              holder: input.holder,
              hostname: callerHostname,
              sessionId: input.sessionId,
            });
            if (!isSameOwner) {
              throw new EsedreLeaseConflictError(resolved.key, existingLease);
            }
          }
          prepared.push({ resolved, existingLease });
        }

        const now = new Date();
        const nowIso = now.toISOString();
        const updatedLeases: TicketLease[] = [];

        for (const { resolved, existingLease } of prepared) {
          const ttlMinutes =
            typeof input.ttlMinutes === 'number' && input.ttlMinutes > 0
              ? Math.min(Math.max(1, Math.round(input.ttlMinutes)), 24 * 60)
              : existingLease.ttlMinutes || DEFAULT_LEASE_TTL_MINUTES;

          const updatedLease: TicketLease = {
            ...existingLease,
            ...(input.holder?.trim() ? { holder: normalizeDashesAndMojibake(input.holder.trim()) } : {}),
            renewedAt: nowIso,
            expiresAt: new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString(),
            ttlMinutes,
          };

          const leasePath = path.join(resolved.ticketDir, 'lease.json');
          writeSafeFile(leasePath, JSON.stringify(updatedLease, null, 2) + '\n');
          this.invalidateTicketCache(resolved.ticketDir);
          updatedLeases.push(updatedLease);
        }

        return updatedLeases;
      }
    );
  }

  public async releaseTicket(
    input: ReleaseLeaseInput
  ): Promise<ReleaseLeaseResult> {
    const resolved = this.resolveTicketIdentifier(input.ticketId, input.project || this.config.projectCode);
    if (!resolved) {
      throw new Error(`Ticket #${input.ticketId} could not be located.`);
    }

    return this.withLocationsLock([resolved.loc], async () => {
      const existingLease = this.readValidLeaseFromDir(resolved.ticketDir, resolved.project, resolved.id);
      if (!existingLease) {
        return { released: false, ticketKey: resolved.key };
      }

      const hasOwnershipClaim = Boolean(input.holder?.trim() || input.sessionId?.trim());
      if (hasOwnershipClaim && !input.force) {
        const callerHostname = input.hostname?.trim() || os.hostname() || 'local-host';
        const isSameOwner = isMatchingLeaseOwner(existingLease, {
          holder: input.holder,
          hostname: callerHostname,
          sessionId: input.sessionId,
        });
        if (!isSameOwner) {
          throw new EsedreLeaseConflictError(resolved.key, existingLease);
        }
      }

      const leasePath = path.join(resolved.ticketDir, 'lease.json');
      if (fs.existsSync(leasePath)) {
        try { fs.unlinkSync(leasePath); } catch {}
      }
      this.invalidateTicketCache(resolved.ticketDir);

      return {
        released: true,
        ticketKey: resolved.key,
        previousLease: existingLease,
      };
    });
  }

  public async releaseTickets(input: BatchReleaseLeaseInput): Promise<ReleaseLeaseResult[]> {
    if (!Array.isArray(input.ticketIds) || input.ticketIds.length === 0) {
      return [];
    }

    const resolvedItems: Array<NonNullable<ReturnType<FilesystemStorageAdapter['resolveTicketIdentifier']>>> = [];
    const seenKeys = new Set<string>();
    for (const rawId of input.ticketIds) {
      const resolved = this.resolveTicketIdentifier(rawId, input.project || this.config.projectCode);
      if (!resolved) {
        throw new Error(`Ticket #${rawId} could not be located.`);
      }
      const lowerKey = resolved.key.toLowerCase();
      if (!seenKeys.has(lowerKey)) {
        seenKeys.add(lowerKey);
        resolvedItems.push(resolved);
      }
    }

    const hasOwnershipClaim = Boolean(input.holder?.trim() || input.sessionId?.trim());
    const callerHostname = input.hostname?.trim() || os.hostname() || 'local-host';

    return this.withLocationsLock(
      resolvedItems.map((r) => r.loc),
      async () => {
        const prepared: Array<{
          resolved: (typeof resolvedItems)[number];
          existingLease: TicketLease | null;
        }> = [];

        // Upfront ownership validation across all tickets before unlinking any lease
        for (const resolved of resolvedItems) {
          const existingLease = this.readValidLeaseFromDir(resolved.ticketDir, resolved.project, resolved.id);
          if (existingLease && hasOwnershipClaim && !input.force) {
            const isSameOwner = isMatchingLeaseOwner(existingLease, {
              holder: input.holder,
              hostname: callerHostname,
              sessionId: input.sessionId,
            });
            if (!isSameOwner) {
              throw new EsedreLeaseConflictError(resolved.key, existingLease);
            }
          }
          prepared.push({ resolved, existingLease });
        }

        const results: ReleaseLeaseResult[] = [];
        for (const { resolved, existingLease } of prepared) {
          if (!existingLease) {
            results.push({ released: false, ticketKey: resolved.key });
            continue;
          }
          const leasePath = path.join(resolved.ticketDir, 'lease.json');
          if (fs.existsSync(leasePath)) {
            try { fs.unlinkSync(leasePath); } catch {}
          }
          this.invalidateTicketCache(resolved.ticketDir);
          results.push({
            released: true,
            ticketKey: resolved.key,
            previousLease: existingLease,
          });
        }

        return results;
      }
    );
  }

  public async getTicketLease(id: number | string, projectCode?: string): Promise<TicketLease | null> {
    const resolved = this.resolveTicketIdentifier(id, projectCode || this.config.projectCode);
    if (!resolved) return null;
    return this.readValidLeaseFromDir(resolved.ticketDir, resolved.project, resolved.id);
  }

  public async listLeases(projectCode?: string): Promise<TicketLease[]> {
    const tickets = await this.listTickets({
      project: projectCode && projectCode.trim().toLowerCase() === 'all' ? undefined : projectCode,
      leased: true,
    });
    return tickets
      .map((t) => t.lease)
      .filter((l): l is TicketLease => Boolean(l));
  }

  private getEffectiveSyncConfig(): EsedreConfig {
    const globalCfg = readGlobalConfig();
    const rawDirs: string[] = [];
    const addDirs = (input?: string | string[], baseDir?: string) => {
      if (!input) return;
      const list = Array.isArray(input) ? input : [input];
      for (const item of list) {
        if (typeof item !== 'string' || !item.trim()) continue;
        const expanded = expandHome(item.trim());
        const resolved = baseDir ? path.resolve(baseDir, expanded) : path.resolve(expanded);
        if (!rawDirs.some((d) => d.toLowerCase() === resolved.toLowerCase())) {
          rawDirs.push(resolved);
        }
      }
    };
    addDirs(this.config.dataDir, this.workspaceRoot);
    addDirs(globalCfg?.dataDir);
    return {
      ...globalCfg,
      ...this.config,
      ...(rawDirs.length > 0 ? { dataDir: rawDirs } : {}),
      sync: {
        ...(globalCfg?.sync || {}),
        ...(this.config.sync || {}),
      },
    };
  }

  public async getSyncStatus(hubDir?: string): Promise<GitSyncStatusReport> {
    const resolvedHub = hubDir ? path.resolve(this.workspaceRoot, expandHome(hubDir)) : undefined;
    return getGitSyncStatusReport(this.getEffectiveSyncConfig(), resolvedHub);
  }

  public async syncDataHub(options: SyncDataHubCallOptions = {}): Promise<GitSyncResult[]> {
    const cfg = this.getEffectiveSyncConfig();
    if (options.hubDir) {
      const resolvedHub = path.resolve(this.workspaceRoot, expandHome(options.hubDir));
      const single = await globalGitSyncCoordinator.flushHub(resolvedHub, cfg, {
        pull: options.pull,
        push: options.push,
        commit: options.commit,
        force: options.force ?? true,
      });
      return [single];
    }
    return globalGitSyncCoordinator.flushAll(cfg, {
      pull: options.pull,
      push: options.push,
      commit: options.commit,
      force: options.force ?? true,
    });
  }

  private copyDirectoryRecursiveSync(srcDir: string, destDir: string): void {
    if (!fs.existsSync(srcDir)) return;
    fs.mkdirSync(destDir, { recursive: true });
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);
      if (entry.isDirectory()) {
        this.copyDirectoryRecursiveSync(srcPath, destPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }

  private rewriteMovedAttachmentRefs(text: string, oldKey: string, oldId: number, newKey: string): string {
    if (!text || !text.includes('attachment?')) return text;
    const encodedNew = encodeURIComponent(newKey);
    const candidates = [
      encodeURIComponent(oldKey),
      oldKey,
      String(oldId),
    ];
    let updated = text;
    for (const cand of candidates) {
      const escaped = cand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(/api/planning/attachment\\?ticketId=)${escaped}(?=&|\\)|\\s|"|'|$)`, 'gi');
      updated = updated.replace(re, `$1${encodedNew}`);
    }
    return updated;
  }

  public async moveTickets(input: MoveTicketsInput): Promise<MoveTicketsResult> {
    if (!Array.isArray(input.ticketIds) || input.ticketIds.length === 0) {
      throw new Error('At least one ticketId is required to move.');
    }
    const rawTargetProj = String(input.targetProject || '').trim();
    if (!rawTargetProj) {
      throw new Error('Target project is required to move tickets.');
    }

    const validMilestoneModes: MoveMilestoneMode[] = ['clone', 'select', 'keep', 'clear'];
    if (input.milestoneMode !== undefined && !validMilestoneModes.includes(input.milestoneMode)) {
      throw new Error(
        `Invalid milestoneMode "${input.milestoneMode}". Allowed values: clone, select, keep, clear`
      );
    }

    const locations = this.resolveProjectLocations();
    if (locations.length === 0) {
      throw new Error('No projects registered in workspace.');
    }

    const lowerTarget = rawTargetProj.toLowerCase();
    const targetLoc = locations.find(
      (l) =>
        isProjectMatch(l.project.code, rawTargetProj) ||
        String(l.project.id).toLowerCase() === lowerTarget ||
        l.project.name?.toLowerCase() === lowerTarget
    );
    if (!targetLoc) {
      throw new Error(`Project '${rawTargetProj}' is invalid or not registered in this workspace.`);
    }

    assertProjectCompatible(targetLoc.project, { operation: 'write' });

    const resolvedSources: Array<NonNullable<ReturnType<FilesystemStorageAdapter['resolveTicketIdentifier']>>> = [];
    const seenSourceKeys = new Set<string>();
    const prelimExternalLocs: ResolvedProjectLocation[] = [];

    for (const rawId of input.ticketIds) {
      const resolved = this.resolveTicketIdentifier(rawId, input.sourceProject || this.config.projectCode);
      if (!resolved) {
        throw new Error(`Ticket #${rawId} could not be located.`);
      }
      if (isProjectMatch(resolved.loc.project.code, targetLoc.project.code)) {
        throw new Error(`Ticket ${resolved.key} is already in project ${targetLoc.project.code}.`);
      }
      assertProjectCompatible(resolved.loc.project, { operation: 'write' });

      const keyLower = resolved.key.toLowerCase();
      if (!seenSourceKeys.has(keyLower)) {
        seenSourceKeys.add(keyLower);
        resolvedSources.push(resolved);

        const srcMetaPath = path.join(resolved.ticketDir, 'meta.json');
        if (fs.existsSync(srcMetaPath)) {
          try {
            const prelimMeta: TicketMeta = JSON.parse(fs.readFileSync(srcMetaPath, 'utf-8'));
            if (Array.isArray(prelimMeta.links)) {
              for (const lnk of prelimMeta.links) {
                const extLoc = this.findTicketLocation(lnk.targetKey, locations);
                if (extLoc) {
                  assertProjectCompatible(extLoc.loc.project, { operation: 'write' });
                  prelimExternalLocs.push(extLoc.loc);
                }
              }
            }
          } catch {}
        }
      }
    }

    if (input.lastHash !== undefined && resolvedSources.length > 1) {
      throw new Error('lastHash optimistic concurrency check is only supported when moving a single ticket.');
    }

    const lockLocs: ResolvedProjectLocation[] = [
      targetLoc,
      ...resolvedSources.map((s) => s.loc),
      ...prelimExternalLocs,
    ];

    return this.withLocationsLock(lockLocs, async () => {
      const freshLocations = this.resolveProjectLocations();
      const sourceSnapshots: Array<{
        info: NonNullable<ReturnType<FilesystemStorageAdapter['resolveTicketIdentifier']>>;
        ticket: EsedreTicket;
        rawMeta: TicketMeta;
      }> = [];

      const effectiveHolder = (input.holder?.trim() || input.author?.trim() || '').toLowerCase();

      for (const src of resolvedSources) {
        const existing = await this.getTicket(src.key);
        if (!existing) {
          throw new Error(`Ticket ${src.key} could not be located.`);
        }
        if (existing.meta.status === 'Rejected' && !input.force) {
          throw new Error(
            `Ticket ${src.key} is already Rejected. Pass force: true (--force) to move a Rejected ticket.`
          );
        }

        if (input.lastHash !== undefined) {
          const currentHash = existing.sha1 || computeTicketHash(existing);
          const matchesCurrent = verifyTicketHash(currentHash, input.lastHash);
          const matchesPreClaim = Boolean(
            !matchesCurrent &&
              existing.lease?.preClaimSha1 &&
              existing.lease?.claimRevision === existing.meta.revision &&
              verifyTicketHash(existing.lease.preClaimSha1, input.lastHash)
          );
          if (!matchesCurrent && !matchesPreClaim) {
            throw new EsedreConflictError(src.key, currentHash, input.lastHash);
          }
        }

        const activeLease = this.readValidLeaseFromDir(src.ticketDir, src.project, src.id);
        if (activeLease && !input.force) {
          if (!effectiveHolder || activeLease.holder.toLowerCase() !== effectiveHolder) {
            throw new EsedreLeaseConflictError(src.key, activeLease);
          }
        }

        const rawMetaPath = path.join(src.ticketDir, 'meta.json');
        const rawMeta: TicketMeta = JSON.parse(fs.readFileSync(rawMetaPath, 'utf-8'));
        sourceSnapshots.push({ info: src, ticket: existing, rawMeta });
      }

      if (!fs.existsSync(targetLoc.ticketsDir)) {
        fs.mkdirSync(targetLoc.ticketsDir, { recursive: true });
      }

      const existingTargetNums = fs
        .readdirSync(targetLoc.ticketsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !isNaN(parseInt(d.name, 10)))
        .map((d) => parseInt(d.name, 10));
      let nextTargetId = existingTargetNums.length > 0 ? Math.max(0, ...existingTargetNums) + 1 : 1;

      const batchKeyMap = new Map<
        string,
        { newId: number; newKey: string; newProject: string }
      >();
      for (const snap of sourceSnapshots) {
        const allocatedId = nextTargetId++;
        const allocatedKey = `${targetLoc.project.code}-${allocatedId}`;
        batchKeyMap.set(snap.info.key.toLowerCase(), {
          newId: allocatedId,
          newKey: allocatedKey,
          newProject: targetLoc.project.code,
        });
      }

      const linkOriginal = input.linkOriginal !== false;
      const effectiveAuthor = normalizeDashesAndMojibake(
        input.author?.trim() || input.holder?.trim() || this.config.defaultAuthor || 'Developer'
      );
      const now = new Date().toISOString();

      const targetMilestones = this.readProjectMilestones(targetLoc);
      const clonedMilestones: Milestone[] = [];
      const warnings: string[] = [];
      const affectedProjectsSet = new Set<string>([targetLoc.project.code]);

      const stagedMoves: Array<{
        fromKey: string;
        fromProject: string;
        fromId: number;
        toKey: string;
        toProject: string;
        toId: number;
        title: string;
        linkedOriginal: boolean;
        milestone?: string;
        clonedMilestone?: Milestone;
        migratedLinksCount: number;
        sourceLoc: ResolvedProjectLocation;
      }> = [];

      for (let idx = 0; idx < sourceSnapshots.length; idx++) {
        const { info: src, ticket: sourceTicket, rawMeta } = sourceSnapshots[idx];
        const allocated = batchKeyMap.get(src.key.toLowerCase())!;
        const { newId, newKey } = allocated;
        affectedProjectsSet.add(src.loc.project.code);

        // 1. Resolve Milestone & Feature Flag
        const rawSourceMs = rawMeta.milestone ? normalizeDashesAndMojibake(String(rawMeta.milestone)).trim() : undefined;
        const sourceMsExplicit = rawSourceMs
          ? this.parseExplicitMilestoneProjectPrefix(rawSourceMs, freshLocations)
          : null;
        const sourceMsObj = rawSourceMs
          ? this.resolveMilestone(rawSourceMs, sourceMsExplicit ? sourceMsExplicit.projectLoc : src.loc)
          : null;

        let effectiveMode: MoveMilestoneMode;
        if (input.milestone !== undefined && input.milestone !== null && String(input.milestone).trim() !== '') {
          if (isClearSentinel(input.milestone)) {
            effectiveMode = 'clear';
          } else if (input.milestoneMode === 'clone' || input.milestoneMode === 'keep') {
            effectiveMode = input.milestoneMode;
          } else {
            effectiveMode = 'select';
          }
        } else if (input.milestone !== undefined && isClearSentinel(input.milestone)) {
          effectiveMode = 'clear';
        } else if (input.milestoneMode) {
          effectiveMode = input.milestoneMode;
        } else {
          effectiveMode = 'clear';
          if (rawSourceMs) {
            warnings.push(
              `Ticket ${src.key} was unlinked from milestone "${sourceMsObj?.title || rawSourceMs}" in ${src.loc.project.code}; pass milestoneMode "clone" or "keep" (or --milestone) to assign a milestone in ${targetLoc.project.code}.`
            );
          }
        }

        let newMilestone: string | undefined;
        let clonedMsForTicket: Milestone | undefined;
        let targetMsObj: Milestone | null = null;

        if (effectiveMode === 'clear') {
          newMilestone = undefined;
        } else if (effectiveMode === 'select') {
          const rawSelected = normalizeDashesAndMojibake(String(input.milestone || '')).trim();
          if (!rawSelected || isClearSentinel(rawSelected)) {
            throw new Error('A target milestone name or ID is required when milestoneMode is "select".');
          }
          const matchedInTarget = targetMilestones.find(
            (m) =>
              String(m.id).toLowerCase() === rawSelected.toLowerCase() ||
              m.title.toLowerCase() === rawSelected.toLowerCase()
          );
          if (matchedInTarget) {
            targetMsObj = { ...matchedInTarget, project: targetLoc.project.code };
            newMilestone = matchedInTarget.title;
          } else {
            targetMsObj = this.resolveMilestone(rawSelected, targetLoc);
            newMilestone = rawSelected;
          }
        } else if (effectiveMode === 'keep') {
          if (rawSourceMs) {
            if (sourceMsObj) {
              targetMsObj = sourceMsObj;
              newMilestone = isProjectMatch(sourceMsObj.project, targetLoc.project.code)
                ? sourceMsObj.title
                : `${sourceMsObj.project}:${sourceMsObj.title}`;
            } else {
              newMilestone = rawSourceMs.includes(':')
                ? rawSourceMs
                : `${src.loc.project.code}:${rawSourceMs}`;
            }
          }
        } else if (effectiveMode === 'clone') {
          if (rawSourceMs) {
            const desiredTitle = normalizeDashesAndMojibake(
              sourceMsObj?.title || (sourceMsExplicit ? sourceMsExplicit.targetRef : rawSourceMs)
            ).trim();
            const existingInTarget = targetMilestones.find(
              (m) => m.title.toLowerCase() === desiredTitle.toLowerCase()
            );
            if (existingInTarget) {
              targetMsObj = { ...existingInTarget, project: targetLoc.project.code };
              newMilestone = existingInTarget.title;
            } else {
              assertProjectCompatible(targetLoc.project, { operation: 'write', feature: 'milestones' });
              const existingMsIds = targetMilestones
                .map((m) => (typeof m.id === 'number' ? m.id : parseInt(String(m.id), 10)))
                .filter((n) => !isNaN(n));
              const nextMsId = existingMsIds.length > 0 ? Math.max(...existingMsIds) + 1 : 1;
              const clonedMsTimes = resolvePreservedCreationTimestamps({
                createdAt: sourceMsObj?.createdAt,
                completedAt: sourceMsObj?.completedAt,
                fallbackNow: now,
              });
              const createdMs: Milestone = {
                id: nextMsId,
                project: targetLoc.project.code,
                title: desiredTitle,
                ...(sourceMsObj?.description ? { description: sourceMsObj.description } : {}),
                status: sourceMsObj?.status || 'Planned',
                ...(sourceMsObj?.featureFlag ? { featureFlag: sourceMsObj.featureFlag } : {}),
                ...(sourceMsObj?.targetDate ? { targetDate: sourceMsObj.targetDate } : {}),
                ...(sourceMsObj?.completedAt ? { completedAt: sourceMsObj.completedAt } : {}),
                createdAt: clonedMsTimes.createdAt,
                updatedAt: now,
              };
              targetMilestones.push(createdMs);
              this.writeProjectMilestones(targetLoc, targetMilestones);
              clonedMilestones.push(createdMs);
              clonedMsForTicket = createdMs;
              targetMsObj = createdMs;
              newMilestone = createdMs.title;
              this.recordHubSyncMutation(targetLoc, {
                action: 'create-milestone',
                project: targetLoc.project.code,
                milestoneId: createdMs.id,
                title: createdMs.title,
              });
            }
          }
        }

        const wasSourceFlagInherited = Boolean(
          sourceTicket.meta.inheritedFeatureFlag &&
            (!rawMeta.featureFlag || rawMeta.featureFlag === sourceTicket.meta.inheritedFeatureFlag)
        );
        const explicitFeatureFlag =
          !wasSourceFlagInherited && rawMeta.featureFlag ? rawMeta.featureFlag : undefined;
        const targetInheritedFlag = targetMsObj?.featureFlag || undefined;
        const effectiveTargetFlag = explicitFeatureFlag || targetInheritedFlag;

        // 2. Migrate Intra-Batch & External Third-Party Links
        const origLinks: TicketLink[] = Array.isArray(rawMeta.links) ? rawMeta.links : [];
        const targetLinks: TicketLink[] = [];
        let migratedLinksCount = 0;

        for (const lnk of origLinks) {
          const lowerLinkTarget = lnk.targetKey.toLowerCase();
          const batchMapped = batchKeyMap.get(lowerLinkTarget);
          if (batchMapped) {
            targetLinks.push({
              ...lnk,
              targetKey: batchMapped.newKey,
              targetProject: batchMapped.newProject,
              targetId: batchMapped.newId,
            });
            migratedLinksCount++;
          } else {
            targetLinks.push({ ...lnk });
            migratedLinksCount++;

            const extLoc = this.findTicketLocation(lnk.targetKey, freshLocations);
            if (extLoc) {
              const extMetaPath = path.join(extLoc.ticketDir, 'meta.json');
              if (fs.existsSync(extMetaPath)) {
                try {
                  const extMeta: TicketMeta = JSON.parse(fs.readFileSync(extMetaPath, 'utf-8'));
                  if (Array.isArray(extMeta.links)) {
                    let extChanged = false;
                    for (const extLnk of extMeta.links) {
                      if (extLnk.targetKey.toLowerCase() === src.key.toLowerCase()) {
                        extLnk.targetKey = newKey;
                        extLnk.targetProject = targetLoc.project.code;
                        extLnk.targetId = newId;
                        extChanged = true;
                      }
                    }
                    if (extChanged) {
                      extMeta.updatedAt = now;
                      extMeta.revision = (extMeta.revision || 1) + 1;
                      Object.assign(extMeta, this.resolveTicketVersionStamps(extLoc.loc.project, extMeta));
                      writeSafeFile(extMetaPath, JSON.stringify(extMeta, null, 2) + '\n');
                      this.invalidateTicketCache(extLoc.ticketDir);
                      affectedProjectsSet.add(extLoc.loc.project.code);
                      if (
                        extLoc.loc.sourceType === 'hub' &&
                        extLoc.loc.hubDir &&
                        (!targetLoc.hubDir ||
                          normalizeRealPath(extLoc.loc.hubDir) !== normalizeRealPath(targetLoc.hubDir))
                      ) {
                        this.recordHubSyncMutation(extLoc.loc, {
                          action: 'link-ticket',
                          project: extLoc.loc.project.code,
                          ticketId: extLoc.id,
                          ticketKey: `${extLoc.loc.project.code}-${extLoc.id}`,
                          targetKey: newKey,
                        });
                      }
                    }
                  }
                } catch {}
              }
            }
          }
        }

        if (
          linkOriginal &&
          !targetLinks.some((l) => l.targetKey.toLowerCase() === src.key.toLowerCase())
        ) {
          targetLinks.push({
            relation: 'relates-to',
            targetKey: src.key,
            targetProject: src.loc.project.code,
            targetId: src.id,
            createdAt: now,
            createdBy: effectiveAuthor,
          });
        }

        // 3. Create Cloned Target Ticket
        const targetTicketDir = path.join(targetLoc.ticketsDir, String(newId));
        fs.mkdirSync(targetTicketDir, { recursive: true });

        const effectiveType: TicketType =
          sourceTicket.meta.type || sourceTicket.meta.category || 'Feature';
        const cleanTitle = normalizeDashesAndMojibake(sourceTicket.meta.title || rawMeta.title || '')
          .trim()
          .slice(0, 48)
          .trim();
        const targetStatus =
          sourceTicket.meta.status === 'Rejected'
            ? 'Planned'
            : sourceTicket.meta.status || 'Planned';
        const cleanComplexity = normalizeComplexity(
          sourceTicket.meta.complexity || rawMeta.complexity || 'Medium'
        );
        const cleanEffort = normalizeDashesAndMojibake(
          sourceTicket.meta.estimatedEffort || rawMeta.estimatedEffort || '2.0 - 4.0 hours'
        );

        const targetCompletedAt =
          targetStatus === 'Completed'
            ? pickNonEmptyTimestamp(rawMeta.completedAt) ||
              pickNonEmptyTimestamp(sourceTicket.meta.completedAt) ||
              now
            : undefined;
        const preservedTimes = resolvePreservedCreationTimestamps({
          createdAt:
            pickNonEmptyTimestamp(rawMeta.createdAt) ||
            pickNonEmptyTimestamp(sourceTicket.meta.createdAt),
          timestamp:
            pickNonEmptyTimestamp(rawMeta.timestamp) ||
            pickNonEmptyTimestamp(sourceTicket.meta.timestamp),
          completedAt: targetCompletedAt,
          fallbackNow: now,
        });

        const targetMeta: TicketMeta = {
          id: newId,
          title: cleanTitle,
          type: effectiveType,
          category: effectiveType,
          ...(sourceTicket.meta.priority ? { priority: sourceTicket.meta.priority } : {}),
          ...(newMilestone ? { milestone: newMilestone } : {}),
          ...(input.keepRelease && sourceTicket.meta.release ? { release: sourceTicket.meta.release } : {}),
          ...(effectiveTargetFlag ? { featureFlag: effectiveTargetFlag } : {}),
          ...(targetInheritedFlag ? { inheritedFeatureFlag: targetInheritedFlag } : {}),
          complexity: cleanComplexity,
          estimatedEffort: cleanEffort,
          submittedBy: rawMeta.submittedBy || sourceTicket.meta.submittedBy || effectiveAuthor,
          timestamp: preservedTimes.timestamp,
          createdAt: preservedTimes.createdAt,
          updatedAt: now,
          ...(targetCompletedAt ? { completedAt: targetCompletedAt } : {}),
          revision: 1,
          isActivePlanning:
            targetStatus === 'In Development' ? Boolean(sourceTicket.meta.isActivePlanning) : false,
          status: targetStatus,
          projectId: targetLoc.project.id,
          project: targetLoc.project.code,
          ...this.resolveTicketVersionStamps(targetLoc.project, null),
          ...(sourceTicket.meta.branch ? { branch: sourceTicket.meta.branch } : {}),
          ...(Array.isArray(sourceTicket.meta.commits) && sourceTicket.meta.commits.length > 0
            ? { commits: sourceTicket.meta.commits.map((c) => ({ ...c })) }
            : {}),
          ...(Array.isArray(sourceTicket.meta.prs) && sourceTicket.meta.prs.length > 0
            ? { prs: sourceTicket.meta.prs.map((p) => ({ ...p })) }
            : {}),
          ...(targetLinks.length > 0 ? { links: targetLinks } : {}),
        };

        const srcDetailPath = path.join(src.ticketDir, 'detail.md');
        let targetDetailMd: string;
        if (fs.existsSync(srcDetailPath)) {
          const rawSrcDetail = fs
            .readFileSync(srcDetailPath, 'utf-8')
            .replace(/\r\n/g, '\n')
            .replace(/\r/g, '\n');
          const rewritten = this.rewriteMovedAttachmentRefs(rawSrcDetail, src.key, src.id, newKey);
          const withHeader = /^#\s+[^\n]+/m.test(rewritten)
            ? rewritten.replace(/^#\s+[^\n]+/m, `# Ticket #${newId}: ${cleanTitle}`)
            : `# Ticket #${newId}: ${cleanTitle}\n\n${rewritten}`;
          targetDetailMd = this.reconcileDetailMetadataHeaders(
            withHeader,
            targetMeta,
            {
              title: targetMeta.title,
              type: targetMeta.type,
              status: targetMeta.status,
              priority: targetMeta.priority ?? null,
              milestone: targetMeta.milestone ?? null,
              complexity: targetMeta.complexity,
              estimatedEffort: targetMeta.estimatedEffort,
            },
            true
          );
          if (!targetDetailMd.endsWith('\n')) targetDetailMd += '\n';
        } else {
          targetDetailMd = this.formatTicketDetailMarkdown(
            sourceTicket.detail?.summary || '',
            targetMeta,
            sourceTicket.detail?.summary
          );
        }

        writeSafeFile(path.join(targetTicketDir, 'meta.json'), JSON.stringify(targetMeta, null, 2) + '\n');
        writeSafeFile(path.join(targetTicketDir, 'detail.md'), targetDetailMd);

        const srcPlanPath = path.join(src.ticketDir, 'implementation_plan.md');
        if (fs.existsSync(srcPlanPath)) {
          const rawPlan = fs.readFileSync(srcPlanPath, 'utf-8');
          writeSafeFile(
            path.join(targetTicketDir, 'implementation_plan.md'),
            this.rewriteMovedAttachmentRefs(rawPlan, src.key, src.id, newKey)
          );
        }

        const srcAnswersPath = path.join(src.ticketDir, 'answers.json');
        if (fs.existsSync(srcAnswersPath)) {
          writeSafeFile(path.join(targetTicketDir, 'answers.json'), fs.readFileSync(srcAnswersPath, 'utf-8'));
        }

        const existingInlines = this.readInlineCommentsFromDir(src.ticketDir);
        if (existingInlines.length > 0) {
          writeSafeFile(
            path.join(targetTicketDir, 'inline-comments.json'),
            JSON.stringify(existingInlines, null, 2) + '\n'
          );
        }

        const srcAttachmentsDir = path.join(src.ticketDir, 'attachments');
        if (fs.existsSync(srcAttachmentsDir)) {
          this.copyDirectoryRecursiveSync(srcAttachmentsDir, path.join(targetTicketDir, 'attachments'));
        }

        const existingComments: TicketComment[] = Array.isArray(sourceTicket.comments)
          ? sourceTicket.comments.map((c) => ({
              ...c,
              text: this.rewriteMovedAttachmentRefs(c.text, src.key, src.id, newKey),
            }))
          : [];
        if (linkOriginal) {
          existingComments.push({
            id: `${Date.now()}-${idx}-moved-in`,
            timestamp: now,
            author: effectiveAuthor,
            text: `Moved from ${src.key}.`,
          });
        }
        if (existingComments.length > 0) {
          writeSafeFile(
            path.join(targetTicketDir, 'comments.json'),
            JSON.stringify(existingComments, null, 2) + '\n'
          );
        }

        this.invalidateTicketCache(targetTicketDir);

        // 4. Close Original Source Ticket as Rejected & Unlink Milestone / Lease
        const srcLeasePath = path.join(src.ticketDir, 'lease.json');
        if (fs.existsSync(srcLeasePath)) {
          try {
            fs.unlinkSync(srcLeasePath);
          } catch {}
        }

        const updatedSourceMeta: TicketMeta = {
          ...rawMeta,
          id: src.id,
          project: src.loc.project.code,
          status: 'Rejected',
          isActivePlanning: false,
          updatedAt: now,
          revision: (rawMeta.revision || sourceTicket.meta.revision || 1) + 1,
          ...this.resolveTicketVersionStamps(src.loc.project, rawMeta),
        };
        delete updatedSourceMeta.completedAt;
        delete updatedSourceMeta.milestone;
        if (wasSourceFlagInherited) {
          delete updatedSourceMeta.featureFlag;
        }
        delete updatedSourceMeta.inheritedFeatureFlag;
        delete updatedSourceMeta.lease;

        if (linkOriginal) {
          updatedSourceMeta.links = [
            {
              relation: 'relates-to',
              targetKey: newKey,
              targetProject: targetLoc.project.code,
              targetId: newId,
              createdAt: now,
              createdBy: effectiveAuthor,
            },
          ];
        } else {
          delete updatedSourceMeta.links;
        }

        writeSafeFile(
          path.join(src.ticketDir, 'meta.json'),
          JSON.stringify(updatedSourceMeta, null, 2) + '\n'
        );

        if (fs.existsSync(srcDetailPath)) {
          const curSrcDetail = fs.readFileSync(srcDetailPath, 'utf-8');
          const reconciledSrcDetail = this.reconcileDetailMetadataHeaders(
            curSrcDetail,
            updatedSourceMeta,
            { status: 'Rejected', milestone: null }
          );
          if (reconciledSrcDetail !== curSrcDetail) {
            writeSafeFile(srcDetailPath, reconciledSrcDetail);
          }
        }

        const srcCommentsPath = path.join(src.ticketDir, 'comments.json');
        let srcComments: TicketComment[] = [];
        if (fs.existsSync(srcCommentsPath)) {
          try {
            srcComments = JSON.parse(fs.readFileSync(srcCommentsPath, 'utf-8'));
          } catch {}
        }
        srcComments.push({
          id: `${Date.now()}-${idx}-moved-out`,
          timestamp: now,
          author: effectiveAuthor,
          text: linkOriginal ? `Moved to ${newKey}.` : 'Closed after moving ticket.',
        });
        writeSafeFile(srcCommentsPath, JSON.stringify(srcComments, null, 2) + '\n');

        this.invalidateTicketCache(src.ticketDir);

        stagedMoves.push({
          fromKey: src.key,
          fromProject: src.loc.project.code,
          fromId: src.id,
          toKey: newKey,
          toProject: targetLoc.project.code,
          toId: newId,
          title: cleanTitle,
          linkedOriginal: linkOriginal,
          ...(newMilestone ? { milestone: newMilestone } : {}),
          ...(clonedMsForTicket ? { clonedMilestone: clonedMsForTicket } : {}),
          migratedLinksCount,
          sourceLoc: src.loc,
        });
      }

      const moved: MovedTicketEntry[] = [];
      for (const item of stagedMoves) {
        const freshSource = (await this.getTicket(item.fromKey))!;
        const freshTarget = (await this.getTicket(item.toKey))!;
        moved.push({
          fromKey: item.fromKey,
          fromProject: item.fromProject,
          fromId: item.fromId,
          toKey: item.toKey,
          toProject: item.toProject,
          toId: item.toId,
          title: item.title,
          linkedOriginal: item.linkedOriginal,
          ...(item.milestone ? { milestone: item.milestone } : {}),
          ...(item.clonedMilestone ? { clonedMilestone: item.clonedMilestone } : {}),
          migratedLinksCount: item.migratedLinksCount,
          sourceTicket: freshSource,
          targetTicket: freshTarget,
        });

        this.recordHubSyncMutation(item.sourceLoc, {
          action: 'move-ticket',
          project: item.fromProject,
          ticketId: item.fromId,
          ticketKey: item.fromKey,
          title: item.title,
          changedFields: ['moved-source'],
          ...(item.linkedOriginal ? { targetKey: item.toKey } : {}),
        });
        this.recordHubSyncMutation(targetLoc, {
          action: 'move-ticket',
          project: item.toProject,
          ticketId: item.toId,
          ticketKey: item.toKey,
          title: item.title,
          changedFields: ['moved-target'],
          ...(item.linkedOriginal ? { targetKey: item.fromKey } : {}),
        });
      }

      return {
        success: true,
        targetProject: targetLoc.project.code,
        moved,
        clonedMilestones,
        affectedProjects: Array.from(affectedProjectsSet),
        warnings,
      };
    });
  }
}
