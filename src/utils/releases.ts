import {
  EsedreTicket,
  ProjectRelease,
  ReleaseListReport,
  ReleaseNotesGroup,
  ReleaseNotesReport,
  ReleaseNotesTicketItem,
  ReleaseRollupEntry,
  TicketType,
} from '../types.js';
import { isClearSentinel, normalizeDashesAndMojibake } from './formatter.js';

const RESERVED_RELEASE_SENTINELS = new Set([
  'unreleased',
  'released',
  'any',
  'all',
  'unassigned',
]);

const RELEASE_GROUP_ORDER: Array<{ type: TicketType; label: string }> = [
  { type: 'Feature', label: 'Features' },
  { type: 'Idea', label: 'Enhancements & Ideas' },
  { type: 'Platform', label: 'Platform' },
  { type: 'Tools', label: 'Tools' },
  { type: 'Bug', label: 'Bug Fixes' },
];

export function normalizeReleaseComparisonKey(tag?: string | null): string {
  if (!tag || typeof tag !== 'string') return '';
  return tag.trim().toLowerCase().replace(/^v(?=\d)/i, '');
}

export function validateReleaseTag(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Release version must be a non-empty string (e.g. "v8.3.0" or "8.3.0").');
  }
  const cleaned = normalizeDashesAndMojibake(raw).trim();
  if (!cleaned || isClearSentinel(cleaned)) {
    throw new Error('Release version cannot be empty or a clear sentinel ("none", "clear", "null").');
  }
  if (/[\x00-\x1f\x7f\r\n]/.test(cleaned)) {
    throw new Error('Release version cannot contain control characters or newlines.');
  }
  if (cleaned.length > 64) {
    throw new Error('Release version must be 64 characters or fewer.');
  }
  if (RESERVED_RELEASE_SENTINELS.has(cleaned.toLowerCase())) {
    throw new Error(
      `Release version "${cleaned}" is a reserved filter keyword (${Array.from(RESERVED_RELEASE_SENTINELS).join(', ')}).`
    );
  }
  return cleaned;
}

export function isReleaseFilterSentinel(val?: string | null): boolean {
  if (!val || typeof val !== 'string') return false;
  const lower = val.trim().toLowerCase();
  return (
    lower === 'unreleased' ||
    lower === 'none' ||
    lower === 'unassigned' ||
    lower === 'released' ||
    lower === 'any'
  );
}

export function isCompletedStatus(status?: string | null): boolean {
  if (!status || typeof status !== 'string') return false;
  const s = status.trim().toLowerCase();
  return s === 'completed' || s === 'complete';
}

export function matchesReleaseFilter(
  ticketRelease: string | undefined | null,
  ticketStatus: string | undefined | null,
  filterRelease?: string | null,
  hasExplicitStatusFilter = false
): boolean {
  if (!filterRelease || typeof filterRelease !== 'string' || !filterRelease.trim()) {
    return true;
  }
  const f = filterRelease.trim().toLowerCase();
  const hasRelease = Boolean(ticketRelease && typeof ticketRelease === 'string' && ticketRelease.trim());

  if (f === 'unreleased') {
    if (hasRelease) return false;
    return hasExplicitStatusFilter ? true : isCompletedStatus(ticketStatus);
  }
  if (f === 'none' || f === 'unassigned') {
    return !hasRelease;
  }
  if (f === 'released' || f === 'any') {
    return hasRelease;
  }
  if (!hasRelease) return false;
  return normalizeReleaseComparisonKey(ticketRelease) === normalizeReleaseComparisonKey(filterRelease);
}

function parseVersionTokens(version: string): { core: Array<number | string>; prerelease: string | null } {
  const norm = normalizeReleaseComparisonKey(version);
  const dashIdx = norm.indexOf('-');
  const coreStr = dashIdx >= 0 ? norm.slice(0, dashIdx) : norm;
  const prerelease = dashIdx >= 0 ? norm.slice(dashIdx + 1) : null;
  const core = coreStr.split('.').map((seg) => (/^\d+$/.test(seg) ? parseInt(seg, 10) : seg));
  return { core, prerelease };
}

/**
 * Compares two release version strings in ascending order:
 * returns > 0 when a > b, < 0 when a < b, 0 when equal.
 * Supports numeric SemVer/CalVer segments (v8.10.0 > v8.2.0) and prerelease ordering.
 */
export function compareReleaseVersions(a: string, b: string): number {
  const pa = parseVersionTokens(a);
  const pb = parseVersionTokens(b);
  const maxLen = Math.max(pa.core.length, pb.core.length);

  for (let i = 0; i < maxLen; i++) {
    const segA = pa.core[i];
    const segB = pb.core[i];
    if (segA === undefined && segB === undefined) break;
    if (segA === undefined) return typeof segB === 'number' && segB === 0 ? 0 : -1;
    if (segB === undefined) return typeof segA === 'number' && segA === 0 ? 0 : 1;

    if (typeof segA === 'number' && typeof segB === 'number') {
      if (segA !== segB) return segA - segB;
    } else {
      const cmp = String(segA).localeCompare(String(segB));
      if (cmp !== 0) return cmp;
    }
  }

  // Final release sorts higher than prerelease of same core version
  if (pa.prerelease === null && pb.prerelease !== null) return 1;
  if (pa.prerelease !== null && pb.prerelease === null) return -1;
  if (pa.prerelease !== null && pb.prerelease !== null) {
    const preA = pa.prerelease.split('.');
    const preB = pb.prerelease.split('.');
    const preLen = Math.max(preA.length, preB.length);
    for (let i = 0; i < preLen; i++) {
      const sA = preA[i];
      const sB = preB[i];
      if (sA === undefined) return -1;
      if (sB === undefined) return 1;
      const nA = /^\d+$/.test(sA) ? parseInt(sA, 10) : NaN;
      const nB = /^\d+$/.test(sB) ? parseInt(sB, 10) : NaN;
      if (!isNaN(nA) && !isNaN(nB)) {
        if (nA !== nB) return nA - nB;
      } else {
        const cmp = sA.localeCompare(sB);
        if (cmp !== 0) return cmp;
      }
    }
  }

  return 0;
}

export function coalesceReleaseRollups(
  projectScope: string,
  tickets: EsedreTicket[],
  manifests: ProjectRelease[] = []
): ReleaseListReport {
  let unreleasedCompletedCount = 0;
  const buckets = new Map<
    string,
    {
      project: string;
      manifest?: ProjectRelease;
      spellings: Map<string, number>;
      totalTickets: number;
      completedTickets: number;
      countsByType: Partial<Record<TicketType, number>>;
    }
  >();

  const multiProject = projectScope.trim().toLowerCase() === 'all';

  for (const m of manifests) {
    const normVer = normalizeReleaseComparisonKey(m.version);
    if (!normVer) continue;
    const key = multiProject ? `${(m.project || '').toLowerCase()}\0${normVer}` : normVer;
    if (!buckets.has(key)) {
      buckets.set(key, {
        project: m.project || projectScope,
        manifest: m,
        spellings: new Map([[m.version, 0]]),
        totalTickets: 0,
        completedTickets: 0,
        countsByType: {},
      });
    } else {
      buckets.get(key)!.manifest = m;
    }
  }

  for (const t of tickets) {
    const rawRelease = t.meta.release?.trim();
    const isCompleted = isCompletedStatus(t.meta.status);
    if (!rawRelease) {
      if (isCompleted) {
        unreleasedCompletedCount++;
      }
      continue;
    }
    const normVer = normalizeReleaseComparisonKey(rawRelease);
    if (!normVer) continue;
    const tProj = t.projectDescriptor?.code || t.meta.project || projectScope;
    const key = multiProject ? `${tProj.toLowerCase()}\0${normVer}` : normVer;

    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        project: tProj,
        spellings: new Map(),
        totalTickets: 0,
        completedTickets: 0,
        countsByType: {},
      };
      buckets.set(key, bucket);
    }

    bucket.spellings.set(rawRelease, (bucket.spellings.get(rawRelease) || 0) + 1);
    bucket.totalTickets++;
    if (isCompleted) {
      bucket.completedTickets++;
    }
    const ticketType = (t.meta.type || t.meta.category || 'Feature') as TicketType;
    bucket.countsByType[ticketType] = (bucket.countsByType[ticketType] || 0) + 1;
  }

  const releases: ReleaseRollupEntry[] = [];
  for (const bucket of buckets.values()) {
    let displayVersion = bucket.manifest?.version;
    if (!displayVersion) {
      let bestSpelling = '';
      let bestCount = -1;
      for (const [spelling, count] of bucket.spellings.entries()) {
        if (
          count > bestCount ||
          (count === bestCount && /^v\d/i.test(spelling) && !/^v\d/i.test(bestSpelling))
        ) {
          bestSpelling = spelling;
          bestCount = count;
        }
      }
      displayVersion = bestSpelling;
    }

    releases.push({
      version: displayVersion,
      project: bucket.project,
      ...(bucket.manifest?.status ? { status: bucket.manifest.status } : {}),
      ...(bucket.manifest?.releasedAt ? { releasedAt: bucket.manifest.releasedAt } : {}),
      ...(bucket.manifest?.tag ? { tag: bucket.manifest.tag } : {}),
      ...(bucket.manifest?.branch ? { branch: bucket.manifest.branch } : {}),
      ...(bucket.manifest?.notes ? { notes: bucket.manifest.notes } : {}),
      totalTickets: bucket.totalTickets,
      completedTickets: bucket.completedTickets,
      countsByType: bucket.countsByType,
    });
  }

  releases.sort((a, b) => {
    const verCmp = compareReleaseVersions(b.version, a.version);
    if (verCmp !== 0) return verCmp;
    const dateA = a.releasedAt ? Date.parse(a.releasedAt) : 0;
    const dateB = b.releasedAt ? Date.parse(b.releasedAt) : 0;
    if (dateA !== dateB) return dateB - dateA;
    return a.project.localeCompare(b.project);
  });

  return {
    project: projectScope,
    unreleasedCompletedCount,
    releases,
  };
}

export function renderReleaseNotesMarkdown(report: ReleaseNotesReport): string {
  const lines: string[] = [];
  const headingLabel = report.isUnreleased ? 'Unreleased' : report.release;
  const dateSuffix = report.releasedAt ? ` (${report.releasedAt.slice(0, 10)})` : '';
  lines.push(`# ${report.project} ${headingLabel}${dateSuffix}`);

  if (report.notes) {
    lines.push('');
    lines.push(normalizeDashesAndMojibake(report.notes.trim()));
  }

  if (report.groups.length === 0) {
    lines.push('');
    lines.push(
      report.isUnreleased
        ? 'No unreleased completed tickets found.'
        : `No tickets found for release ${report.release}.`
    );
    return lines.join('\n') + '\n';
  }

  for (const group of report.groups) {
    lines.push('');
    lines.push(`## ${group.label} (${group.tickets.length})`);
    for (const t of group.tickets) {
      const summaryPart = t.summary ? `: ${normalizeDashesAndMojibake(t.summary).replace(/\s+/g, ' ').trim()}` : '';
      lines.push(`- **${t.ticketKey}** ${normalizeDashesAndMojibake(t.title)}${summaryPart}`);
    }
  }

  return lines.join('\n') + '\n';
}

export function buildReleaseNotesReport(
  projectScope: string,
  targetRelease: string,
  tickets: EsedreTicket[],
  manifest?: ProjectRelease,
  options?: { format?: 'json' | 'md'; includeCommits?: boolean }
): ReleaseNotesReport {
  const isUnreleased = targetRelease.trim().toLowerCase() === 'unreleased';
  const includeCommits = options?.includeCommits !== false;
  const countsByType: Partial<Record<TicketType, number>> = {};
  const byType = new Map<TicketType, ReleaseNotesTicketItem[]>();

  const sortedTickets = [...tickets].sort((a, b) => a.meta.id - b.meta.id);
  for (const t of sortedTickets) {
    const tType = (t.meta.type || t.meta.category || 'Feature') as TicketType;
    const pCode = t.projectDescriptor?.code || t.meta.project || projectScope;
    const item: ReleaseNotesTicketItem = {
      id: t.meta.id,
      ticketKey: `${pCode}-${t.meta.id}`,
      title: normalizeDashesAndMojibake(t.meta.title),
      type: tType,
      ...(t.meta.priority ? { priority: t.meta.priority } : {}),
      status: t.meta.status,
      project: pCode,
      ...(t.meta.release ? { release: t.meta.release } : {}),
      ...(t.meta.milestone ? { milestone: t.meta.milestone } : {}),
      ...(t.detail?.summary ? { summary: normalizeDashesAndMojibake(t.detail.summary) } : {}),
      ...(t.meta.branch ? { branch: t.meta.branch } : {}),
      ...(includeCommits && Array.isArray(t.meta.commits) && t.meta.commits.length > 0
        ? { commits: t.meta.commits }
        : {}),
      ...(includeCommits && Array.isArray(t.meta.prs) && t.meta.prs.length > 0
        ? { prs: t.meta.prs }
        : {}),
      ...(t.meta.completedAt ? { completedAt: t.meta.completedAt } : {}),
    };

    countsByType[tType] = (countsByType[tType] || 0) + 1;
    if (!byType.has(tType)) {
      byType.set(tType, []);
    }
    byType.get(tType)!.push(item);
  }

  const groups: ReleaseNotesGroup[] = [];
  for (const { type, label } of RELEASE_GROUP_ORDER) {
    const list = byType.get(type);
    if (list && list.length > 0) {
      groups.push({ type, label, tickets: list });
    }
  }

  const displayRelease = isUnreleased ? 'unreleased' : manifest?.version || targetRelease;
  const report: ReleaseNotesReport = {
    project: projectScope,
    release: displayRelease,
    isUnreleased,
    ...(manifest?.status ? { status: manifest.status } : {}),
    ...(manifest?.releasedAt ? { releasedAt: manifest.releasedAt } : {}),
    ...(manifest?.tag ? { tag: manifest.tag } : {}),
    ...(manifest?.branch ? { branch: manifest.branch } : {}),
    ...(manifest?.notes ? { notes: manifest.notes } : {}),
    totalTickets: sortedTickets.length,
    countsByType,
    groups,
  };

  if (options?.format === 'md') {
    report.markdown = renderReleaseNotesMarkdown(report);
  }

  return report;
}
