import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  EsedreTicket,
  TicketType,
  TicketCategory,
  TicketStatus,
  TicketPriority,
  Milestone,
  MilestoneStatus,
  ProjectReleaseStatus,
  CURRENT_ESEDRE_VERSION,
  TicketLink,
  TicketCommitRef,
  TicketPullRequestRef,
  TicketLease,
  isTerminalTicketStatus,
} from './types.js';
import { StorageAdapter } from './storage/adapter.js';
import { coalesceReleaseRollups } from './utils/releases.js';

export interface GenerateSnapshotOptions {
  includePlans?: boolean;
  skipDiskWrite?: boolean;
}

export interface MilestoneWithProgress extends Milestone {
  totalTickets: number;
  completedTickets: number;
  progressPercent: number;
}

/**
 * Computes totalTickets, completedTickets, and progressPercent for each milestone
 * across a ticket list in a single pass. Matches same-project unqualified refs
 * ("1", "v1.0") and cross-project qualified refs ("Core:1", "Core:v1.0") case-insensitively
 * without allowing unqualified IDs to collide across projects.
 */
export function attachMilestoneProgress(
  milestones: Milestone[],
  tickets: EsedreTicket[]
): MilestoneWithProgress[] {
  if (milestones.length === 0) return [];

  const totals = new Array<number>(milestones.length).fill(0);
  const completed = new Array<number>(milestones.length).fill(0);
  const qualifiedKeyToIdx = new Map<string, number>();
  const scopedKeyToIdx = new Map<string, number>();

  for (let i = 0; i < milestones.length; i++) {
    const m = milestones[i];
    const mProj = (m.project || '').trim().toLowerCase();
    const mId = String(m.id).trim().toLowerCase();
    const mTitle = (m.title || '').trim().toLowerCase();
    if (mProj) {
      qualifiedKeyToIdx.set(`${mProj}:${mId}`, i);
      if (mTitle) qualifiedKeyToIdx.set(`${mProj}:${mTitle}`, i);
      scopedKeyToIdx.set(`${mProj}\0${mId}`, i);
      if (mTitle) scopedKeyToIdx.set(`${mProj}\0${mTitle}`, i);
    }
  }

  for (const t of tickets) {
    const rawMs = t.meta?.milestone;
    if (!rawMs || typeof rawMs !== 'string') continue;
    const msLower = rawMs.trim().toLowerCase();
    if (!msLower) continue;

    let idx = qualifiedKeyToIdx.get(msLower);
    if (idx === undefined) {
      const tProj = (t.projectDescriptor?.code || t.meta.project || '').trim().toLowerCase();
      if (tProj) {
        idx = scopedKeyToIdx.get(`${tProj}\0${msLower}`);
      }
    }
    if (idx === undefined) continue;

    totals[idx]++;
    if (t.meta.status === 'Completed' || (t.meta.status as string) === 'Complete') {
      completed[idx]++;
    }
  }

  return milestones.map((m, i) => {
    const totalTickets = totals[i];
    const completedTickets = completed[i];
    const progressPercent = totalTickets > 0 ? Math.round((completedTickets / totalTickets) * 100) : 0;
    return {
      ...m,
      totalTickets,
      completedTickets,
      progressPercent,
    };
  });
}

export function getConflictingWorkspaceProjectCode(
  outputDir: string,
  targetProjectCode: string
): string | null {
  if (!outputDir || !targetProjectCode) return null;
  const normalizedTarget = targetProjectCode.trim().toLowerCase();
  const candidates = [
    path.join(outputDir, '.esedre', 'esedre.json'),
    path.join(outputDir, 'esedre.json'),
  ];
  for (const cfgPath of candidates) {
    if (!fs.existsSync(cfgPath)) continue;
    try {
      const raw = fs.readFileSync(cfgPath, 'utf-8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.projectCode === 'string' && parsed.projectCode.trim()) {
        const configured = parsed.projectCode.trim();
        if (configured.toLowerCase() !== normalizedTarget) {
          return configured;
        }
        return null;
      }
    } catch {}
  }
  return null;
}

export interface TicketSnapshotEntry {
  id: number;
  ticketKey: string;
  title: string;
  type: TicketType;
  category: TicketCategory;
  priority?: TicketPriority;
  status: TicketStatus;
  complexity?: string;
  estimatedEffort?: string;
  project: string;
  summary?: string;
  milestone?: string;
  release?: string;
  featureFlag?: string;
  inheritedFeatureFlag?: string;
  branch?: string;
  commits?: TicketCommitRef[];
  prs?: TicketPullRequestRef[];
  links?: TicketLink[];
  isBlocked?: boolean;
  lease?: TicketLease | null;
  hasPlan: boolean;
  planMarkdown?: string;

  // Revision and temporal metadata for design staleness awareness
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string;
  revision: number;
  daysSinceUpdate?: number;

  sha1: string;
}

export interface MilestoneSnapshotEntry {
  id: number | string;
  project: string;
  title: string;
  description?: string;
  status: MilestoneStatus;
  featureFlag?: string;
  targetDate?: string;
  totalTickets: number;
  completedTickets: number;
  progressPercent: number;
}

export interface ReleaseSnapshotEntry {
  version: string;
  status?: ProjectReleaseStatus;
  releasedAt?: string;
  totalTickets: number;
  completedTickets: number;
}

export interface ProjectSnapshot {
  version: string;
  projectCode: string;
  generatedAt: string;
  totalTickets: number;
  lastTicketId: number;
  unreleasedCompletedCount?: number;
  tickets: TicketSnapshotEntry[];
  milestones?: MilestoneSnapshotEntry[];
  releases?: ReleaseSnapshotEntry[];
  activeLeases?: TicketLease[];
}

export function computeTicketHash(ticket: {
  meta: {
    id: number;
    title: string;
    category: string;
    status: string;
    priority?: string;
    complexity?: string;
    estimatedEffort?: string;
    project?: string;
    projectId?: number;
    revision?: number;
    completedAt?: string;
  };
  detail?: { raw?: string; summary?: string };
  planMarkdown?: string;
}): string {
  const hash = crypto.createHash('sha1');
  const metaRelease = (ticket.meta as any).release;
  const metaBranch = (ticket.meta as any).branch;
  const metaCommits = (ticket.meta as any).commits;
  const metaPrs = (ticket.meta as any).prs;
  const payload = JSON.stringify({
    id: ticket.meta.id,
    title: (ticket.meta.title || '').trim(),
    category: ticket.meta.category,
    status: ticket.meta.status,
    priority: ticket.meta.priority || '',
    complexity: ticket.meta.complexity || '',
    effort: ticket.meta.estimatedEffort || '',
    project: ticket.meta.project || '',
    milestone: (ticket.meta as any).milestone || '',
    ...(metaRelease ? { release: metaRelease } : {}),
    featureFlag: (ticket.meta as any).featureFlag || '',
    ...(metaBranch ? { branch: metaBranch } : {}),
    ...(Array.isArray(metaCommits) && metaCommits.length > 0 ? { commits: metaCommits } : {}),
    ...(Array.isArray(metaPrs) && metaPrs.length > 0 ? { prs: metaPrs } : {}),
    links: (ticket.meta as any).links || [],
    revision: ticket.meta.revision || 1,
    completedAt: ticket.meta.completedAt || '',
    detailRaw: (ticket.detail?.raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim(),
    planMarkdown: (ticket.planMarkdown || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim(),
  });
  hash.update(payload, 'utf-8');
  return hash.digest('hex');
}

export function verifyTicketHash(currentHash: string, lastHash?: string): boolean {
  if (!lastHash) return true;
  const cleanLast = lastHash.trim().toLowerCase();
  const cleanCurrent = currentHash.trim().toLowerCase();
  if (cleanCurrent === cleanLast) return true;
  if (cleanLast.length >= 7 && cleanCurrent.startsWith(cleanLast)) return true;
  return false;
}

export async function generateProjectSnapshot(
  storage: StorageAdapter,
  projectCode: string,
  outputDir: string,
  options?: GenerateSnapshotOptions
): Promise<ProjectSnapshot> {
  const includePlans = Boolean(options?.includePlans);
  const tickets = await storage.listTickets({ project: projectCode });
  const entries: TicketSnapshotEntry[] = [];
  const now = Date.now();

  for (const t of tickets) {
    const lookupKey = t.projectDescriptor?.code ? `${t.projectDescriptor.code}-${t.meta.id}` : t.meta.id;
    const isAlreadyHydrated = Boolean(t.sha1 && Array.isArray(t.comments));
    const fullTicket = isAlreadyHydrated ? t : await storage.getTicket(lookupKey);
    const plan = isAlreadyHydrated
      ? t.planMarkdown ?? null
      : (t.planMarkdown !== undefined ? t.planMarkdown : await storage.getPlan(lookupKey));
    const ticketObj: EsedreTicket = fullTicket || t;
    ticketObj.planMarkdown = plan || undefined;

    const pCode = ticketObj.projectDescriptor?.code || ticketObj.meta.project || projectCode;
    const ticketKey = `${pCode}-${ticketObj.meta.id}`;

    const createdAt = ticketObj.meta.createdAt || ticketObj.meta.timestamp;
    const updatedAt = ticketObj.meta.updatedAt || ticketObj.meta.timestamp || createdAt;
    const completedAt =
      ticketObj.meta.completedAt ||
      (ticketObj.meta.status === 'Completed' || (ticketObj.meta.status as string) === 'Complete'
        ? ticketObj.meta.timestamp
        : undefined);
    const revision = ticketObj.meta.revision || 1;

    let daysSinceUpdate = 0;
    if (updatedAt) {
      const updateTime = new Date(updatedAt).getTime();
      if (!isNaN(updateTime)) {
        daysSinceUpdate = Math.max(0, Math.floor((now - updateTime) / (1000 * 60 * 60 * 24)));
      }
    }

    const sha1 = computeTicketHash(ticketObj);
    const sanitizedLease = ticketObj.lease
      ? (() => {
          const {
            worktree: _worktree,
            preClaimSha1: _preClaimSha1,
            claimRevision: _claimRevision,
            ...cleanLease
          } = ticketObj.lease;
          return cleanLease;
        })()
      : undefined;

    const hasPlan = Boolean(plan && plan.trim().length > 0);
    const normalizedPlan =
      includePlans && hasPlan && plan ? plan.replace(/\r\n/g, '\n').replace(/\r/g, '\n') : undefined;
    const ticketType = (ticketObj.meta.type || ticketObj.meta.category || 'Feature') as TicketType;

    if (isTerminalTicketStatus(ticketObj.meta.status)) {
      entries.push({
        id: ticketObj.meta.id,
        ticketKey,
        title: ticketObj.meta.title,
        type: ticketType,
        category: ticketType,
        ...(ticketObj.meta.priority ? { priority: ticketObj.meta.priority } : {}),
        status: ticketObj.meta.status,
        project: pCode,
        ...(ticketObj.meta.milestone ? { milestone: ticketObj.meta.milestone } : {}),
        ...(ticketObj.meta.release ? { release: ticketObj.meta.release } : {}),
        ...(ticketObj.meta.featureFlag ? { featureFlag: ticketObj.meta.featureFlag } : {}),
        ...(ticketObj.meta.inheritedFeatureFlag
          ? { inheritedFeatureFlag: ticketObj.meta.inheritedFeatureFlag }
          : {}),
        ...(ticketObj.meta.branch ? { branch: ticketObj.meta.branch } : {}),
        ...(Array.isArray(ticketObj.meta.commits) && ticketObj.meta.commits.length > 0
          ? { commits: ticketObj.meta.commits }
          : {}),
        ...(Array.isArray(ticketObj.meta.prs) && ticketObj.meta.prs.length > 0
          ? { prs: ticketObj.meta.prs }
          : {}),
        ...(sanitizedLease ? { lease: sanitizedLease } : {}),
        hasPlan,
        ...(normalizedPlan ? { planMarkdown: normalizedPlan } : {}),
        ...(completedAt ? { completedAt } : {}),
        revision,
        sha1,
      });
    } else {
      entries.push({
        id: ticketObj.meta.id,
        ticketKey,
        title: ticketObj.meta.title,
        type: ticketType,
        category: ticketType,
        priority: ticketObj.meta.priority,
        status: ticketObj.meta.status,
        complexity: ticketObj.meta.complexity,
        estimatedEffort: ticketObj.meta.estimatedEffort,
        project: pCode,
        summary: ticketObj.detail?.summary,
        milestone: ticketObj.meta.milestone,
        ...(ticketObj.meta.release ? { release: ticketObj.meta.release } : {}),
        featureFlag: ticketObj.meta.featureFlag,
        inheritedFeatureFlag: ticketObj.meta.inheritedFeatureFlag,
        ...(ticketObj.meta.branch ? { branch: ticketObj.meta.branch } : {}),
        ...(Array.isArray(ticketObj.meta.commits) && ticketObj.meta.commits.length > 0
          ? { commits: ticketObj.meta.commits }
          : {}),
        ...(Array.isArray(ticketObj.meta.prs) && ticketObj.meta.prs.length > 0
          ? { prs: ticketObj.meta.prs }
          : {}),
        links: ticketObj.meta.links || [],
        isBlocked: ticketObj.isBlocked || false,
        ...(sanitizedLease ? { lease: sanitizedLease } : {}),
        hasPlan,
        ...(normalizedPlan ? { planMarkdown: normalizedPlan } : {}),
        createdAt,
        updatedAt,
        completedAt,
        revision,
        daysSinceUpdate,
        sha1,
      });
    }
  }

  let milestoneSnapshots: MilestoneSnapshotEntry[] | undefined;
  try {
    const rawMilestones = await storage.listMilestones(projectCode);
    milestoneSnapshots = rawMilestones.map((m) => {
      const mIdLower = String(m.id).toLowerCase();
      const mTitleLower = m.title.toLowerCase();
      const mProjLower = m.project.toLowerCase();
      const mTickets = entries.filter((t) => {
        if (!t.milestone) return false;
        const msLower = t.milestone.trim().toLowerCase();
        return (
          msLower === mIdLower ||
          msLower === mTitleLower ||
          msLower === `${mProjLower}:${mIdLower}` ||
          msLower === `${mProjLower}:${mTitleLower}`
        );
      });
      const completed = mTickets.filter(
        (t) => t.status === 'Completed' || (t.status as string) === 'Complete'
      ).length;
      const total = mTickets.length;
      const progressPercent = total > 0 ? Math.round((completed / total) * 100) : 0;
      return {
        id: m.id,
        project: m.project,
        title: m.title,
        description: m.description,
        status: m.status,
        featureFlag: m.featureFlag,
        targetDate: m.targetDate,
        totalTickets: total,
        completedTickets: completed,
        progressPercent,
      };
    });
  } catch {}

  let releaseSnapshots: ReleaseSnapshotEntry[] | undefined;
  let unreleasedCompletedCount = 0;
  try {
    const releaseReport = storage.listReleases
      ? await storage.listReleases(projectCode)
      : coalesceReleaseRollups(projectCode, tickets);
    unreleasedCompletedCount = releaseReport.unreleasedCompletedCount;
    if (releaseReport.releases.length > 0) {
      releaseSnapshots = releaseReport.releases.map((r) => ({
        version: r.version,
        ...(r.status ? { status: r.status } : {}),
        ...(r.releasedAt ? { releasedAt: r.releasedAt } : {}),
        totalTickets: r.totalTickets,
        completedTickets: r.completedTickets,
      }));
    }
  } catch {
    unreleasedCompletedCount = entries.filter(
      (e) =>
        (e.status === 'Completed' || (e.status as string) === 'Complete') &&
        !(e.release && e.release.trim())
    ).length;
  }

  const activeLeases = entries
    .map((e) => e.lease)
    .filter((l): l is TicketLease => Boolean(l));

  const lastTicketId = entries.reduce((max, e) => Math.max(max, e.id), 0);

  const snapshot: ProjectSnapshot = {
    version: CURRENT_ESEDRE_VERSION,
    projectCode,
    generatedAt: new Date().toISOString(),
    totalTickets: entries.length,
    lastTicketId,
    ...(unreleasedCompletedCount > 0 ? { unreleasedCompletedCount } : {}),
    tickets: entries,
    ...(milestoneSnapshots && milestoneSnapshots.length > 0 ? { milestones: milestoneSnapshots } : {}),
    ...(releaseSnapshots && releaseSnapshots.length > 0 ? { releases: releaseSnapshots } : {}),
    ...(activeLeases.length > 0 ? { activeLeases } : {}),
  };

  if (!options?.skipDiskWrite && !getConflictingWorkspaceProjectCode(outputDir, projectCode)) {
    const esedreDir = path.join(outputDir, '.esedre');
    if (!fs.existsSync(esedreDir)) {
      fs.mkdirSync(esedreDir, { recursive: true });
    }

    const snapshotPath = path.join(esedreDir, 'snapshot.json');
    const tempSnapshotPath = `${snapshotPath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.writeFileSync(tempSnapshotPath, JSON.stringify(snapshot, null, 2) + '\n', 'utf-8');
      fs.renameSync(tempSnapshotPath, snapshotPath);
    } catch {
      fs.writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2) + '\n', 'utf-8');
      if (fs.existsSync(tempSnapshotPath)) {
        try { fs.unlinkSync(tempSnapshotPath); } catch {}
      }
    }
  }

  return snapshot;
}
