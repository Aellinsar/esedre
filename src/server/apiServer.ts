import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { StorageAdapter } from '../storage/adapter.js';
import { SecurityFilter } from '../securityFilter.js';
import { generateProjectSnapshot } from '../snapshot.js';
import {
  EsedreConfig,
  validateProjectCode,
  validateProjectName,
  readGlobalConfig,
  resolveConfiguredCorsOrigins,
  updateGlobalGitSyncConfig,
} from '../config.js';
import { CURRENT_ESEDRE_VERSION, EsedreTicket, GitSyncStatusReport, ProjectSyncMode } from '../types.js';
import { CURRENT_DATA_VERSION } from '../migrations/index.js';
import { globalGitSyncCoordinator, getGitSyncStatusReport, normalizeRealPath } from '../sync/gitSync.js';
import { evaluateApiRequestSecurity } from './originSecurity.js';

async function buildEnrichedSyncStatusReport(
  reqStorage: StorageAdapter,
  hub?: string
): Promise<GitSyncStatusReport> {
  const baseReport = reqStorage.getSyncStatus
    ? await reqStorage.getSyncStatus(hub)
    : await getGitSyncStatusReport(readGlobalConfig(), hub);

  let projects: any[] = [];
  try {
    projects = await reqStorage.getProjects();
  } catch {}

  const projectModes: ProjectSyncMode[] = projects.map((p) => {
    const codeLower = String(p.code || '').toLowerCase();
    const matchedHub = baseReport.hubs.find((h) => {
      if (Array.isArray(h.projects) && h.projects.some((c) => c.toLowerCase() === codeLower)) {
        return true;
      }
      try {
        const pDir = path.join(h.hubDir, 'projects', p.code);
        if (fs.existsSync(pDir)) return true;
      } catch {}
      return false;
    });

    if (matchedHub) {
      return {
        code: p.code,
        name: p.name || p.code,
        storageMode: 'hub',
        hubDir: matchedHub.hubDir,
        autoSyncEligible: true,
      };
    }

    return {
      code: p.code,
      name: p.name || p.code,
      storageMode: 'in-repo',
      autoSyncEligible: false,
    };
  });

  return {
    ...baseReport,
    projectModes,
  };
}

async function resolveAuthorizedSyncHubDir(
  reqStorage: StorageAdapter,
  rawHub?: string
): Promise<string | undefined> {
  if (!rawHub || typeof rawHub !== 'string' || !rawHub.trim()) return undefined;
  const trimmed = rawHub.trim();
  const baseReport = reqStorage.getSyncStatus
    ? await reqStorage.getSyncStatus()
    : await getGitSyncStatusReport(readGlobalConfig());
  const configuredHubs = baseReport.hubs.map((h) => h.hubDir);
  const resolvedCandidate = normalizeRealPath(trimmed);
  const matched = configuredHubs.find(
    (h) =>
      normalizeRealPath(h) === resolvedCandidate ||
      path.basename(h).toLowerCase() === trimmed.toLowerCase()
  );
  if (!matched) {
    const err: any = new Error(
      `Access Denied: Hub '${trimmed}' is not a configured Esedre data hub on this server.`
    );
    err.name = 'EsedreAuthorizationError';
    throw err;
  }
  return matched;
}

const SERVER_STARTED_AT = new Date().toISOString();

const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024; // 10MB payload ceiling

function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = '';
    let bytesRead = 0;
    req.on('data', (chunk) => {
      bytesRead += chunk.length;
      if (bytesRead > MAX_JSON_BODY_BYTES) {
        req.destroy(new Error('Payload Too Large: JSON body exceeds 10MB limit'));
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const responseCorsHeaders = new WeakMap<http.ServerResponse, Record<string, string>>();

function readWorkspaceConfigSafe(workspaceRoot: string): EsedreConfig | null {
  if (!workspaceRoot) return null;
  const cfgPath = path.join(workspaceRoot, '.esedre', 'esedre.json');
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const raw = fs.readFileSync(cfgPath, 'utf-8').replace(/^\uFEFF/, '');
    return JSON.parse(raw) as EsedreConfig;
  } catch {
    return null;
  }
}

function sendJson(res: http.ServerResponse, status: number, data: any, extraHeaders?: Record<string, string>) {
  const corsHeaders = responseCorsHeaders.get(res) || {};
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-esedre-allowed-projects, If-None-Match',
    'Access-Control-Expose-Headers': 'ETag',
    ...corsHeaders,
    ...(extraHeaders || {}),
  });
  res.end(JSON.stringify(data));
}

interface CacheEntry {
  data: any;
  revision: string;
  timestamp: number;
  storageGeneration: number;
  apiGeneration: number;
}
const cachedAllData = new Map<string, CacheEntry>();
let apiCacheGeneration = 0;
const CACHE_TTL_MS = 5000;
const MAX_CACHE_ENTRIES = 30;

export function invalidateApiCache(): void {
  apiCacheGeneration++;
  cachedAllData.clear();
}

globalGitSyncCoordinator.onHubWorkingTreeUpdated(() => {
  invalidateApiCache();
});

async function buildPlanningAllPayload(
  reqStorage: StorageAdapter,
  baseCacheKey: string,
  isSummary: boolean
): Promise<CacheEntry> {
  const fullCacheKey = `${baseCacheKey}:${isSummary ? 'summary' : 'full'}`;
  const now = Date.now();
  const currentStorageGen = reqStorage.getCacheGeneration ? reqStorage.getCacheGeneration() : 0;
  const cached = cachedAllData.get(fullCacheKey);
  if (
    cached &&
    now - cached.timestamp < CACHE_TTL_MS &&
    cached.storageGeneration === currentStorageGen &&
    cached.apiGeneration === apiCacheGeneration
  ) {
    return cached;
  }

  const apiGenBefore = apiCacheGeneration;
  const storageGenBefore = currentStorageGen;

  const tickets = await reqStorage.listTickets({});
  const projects = await reqStorage.getProjects();

  const metasMap: Record<string, any> = {};
  const detailsMap: Record<string, string> = {};
  const plansMap: Record<string, string> = {};
  const commentsMap: Record<string, any[]> = {};
  const answersMap: Record<string, Record<string, string>> = {};
  const inlineCommentsMap: Record<string, any[]> = {};

  const revHash = crypto.createHash('sha1');
  revHash.update(isSummary ? 'mode:summary\n' : 'mode:full\n');
  for (const p of projects) {
    revHash.update(
      `proj:${p.id}:${p.code}:${p.name}:${p.description || ''}:${p.colors?.badge || ''}:${p.guidelinesRef || ''}:${p.repoUrl || ''}\n`
    );
  }

  for (let idx = 0; idx < tickets.length; idx++) {
    if (idx > 0 && idx % 50 === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    const t = tickets[idx];
    const numKey = String(t.meta.id);
    const code = t.projectDescriptor?.code || t.meta.project || 'Profe';
    const prefixedKey = `${code}-${t.meta.id}`;

    const summaryText = t.detail?.summary || '';
    const breakdownList = t.detail?.breakdown || [];
    const techList = t.detail?.technicalDetails || [];
    const openQuestionsList = t.detail?.openQuestions || [];
    const commitSearchTokens = (t.meta.commits || []).map(
      (c) => `${c.sha} ${c.shortSha || ''} ${c.message || ''} ${c.repo || ''}`
    );
    const prSearchTokens = (t.meta.prs || []).map(
      (p) => `${p.id} ${p.number !== undefined ? p.number : ''} ${p.title || ''} ${p.repo || ''}`
    );
    const searchText = [
      t.meta.title || '',
      summaryText,
      t.meta.release || '',
      t.meta.branch || '',
      ...commitSearchTokens,
      ...prSearchTokens,
      ...breakdownList,
      ...techList,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    let lastUpdatedMs = 0;
    for (const ts of [t.meta.updatedAt, t.meta.timestamp, t.meta.createdAt]) {
      if (ts) {
        const parsed = Date.parse(ts);
        if (!isNaN(parsed) && parsed > lastUpdatedMs) lastUpdatedMs = parsed;
      }
    }
    if (t.comments) {
      for (const c of t.comments) {
        if (c.timestamp) {
          const parsed = Date.parse(c.timestamp);
          if (!isNaN(parsed) && parsed > lastUpdatedMs) lastUpdatedMs = parsed;
        }
      }
    }
    if (t.inlineComments) {
      for (const ic of t.inlineComments) {
        if (ic.timestamp) {
          const parsed = Date.parse(ic.timestamp);
          if (!isNaN(parsed) && parsed > lastUpdatedMs) lastUpdatedMs = parsed;
        }
      }
    }

    const linksList = t.links || t.meta.links || [];
    const activeLease = t.lease || t.meta.lease || null;
    const hasPlan = Boolean(t.planMarkdown && t.planMarkdown.trim().length > 0);
    const commentCount = (t.comments?.length || 0) + (t.inlineComments?.length || 0);

    const metaWithLinks = {
      ...t.meta,
      links: linksList,
      isBlocked: t.isBlocked,
      lease: activeLease,
      sha1: t.sha1,
      summary: summaryText,
      hasPlan,
      commentCount,
      openQuestionCount: openQuestionsList.length,
      searchText,
      lastUpdatedMs: lastUpdatedMs || t.meta.id,
    };

    const linkSig = linksList
      .map((l: any) => `${l.relation}:${l.targetKey || l.targetId}:${l.targetStatus || ''}:${l.isBlockedByUncompleted ? 1 : 0}`)
      .join(',');
    revHash.update(
      `t:${prefixedKey}:${t.sha1 || ''}:${t.isBlocked ? 1 : 0}:${activeLease?.expiresAt || ''}:${t.meta.inheritedFeatureFlag || ''}:${t.meta.release || ''}:${linkSig}\n`
    );

    metasMap[prefixedKey] = metaWithLinks;
    if (!isSummary) {
      if (!metasMap[numKey] || code.toUpperCase() === 'PROF') {
        metasMap[numKey] = metaWithLinks;
      }
      commentsMap[prefixedKey] = t.comments || [];
      if (!commentsMap[numKey] || code.toUpperCase() === 'PROF') {
        commentsMap[numKey] = t.comments || [];
      }

      if (t.detail?.raw) {
        detailsMap[prefixedKey] = t.detail.raw;
        if (!detailsMap[numKey] || code.toUpperCase() === 'PROF') {
          detailsMap[numKey] = t.detail.raw;
        }
      }
      if (t.planMarkdown) {
        plansMap[prefixedKey] = t.planMarkdown;
        if (!plansMap[numKey] || code.toUpperCase() === 'PROF') {
          plansMap[numKey] = t.planMarkdown;
        }
      }
      if (t.answers && Object.keys(t.answers).length > 0) {
        answersMap[prefixedKey] = t.answers;
        if (!answersMap[numKey] || code.toUpperCase() === 'PROF') {
          answersMap[numKey] = t.answers;
        }
      }
      if (t.inlineComments && t.inlineComments.length > 0) {
        inlineCommentsMap[prefixedKey] = t.inlineComments;
        if (!inlineCommentsMap[numKey] || code.toUpperCase() === 'PROF') {
          inlineCommentsMap[numKey] = t.inlineComments;
        }
      }
    }
  }

  const revision = revHash.digest('hex');
  const responsePayload = {
    success: true,
    summaryMode: isSummary,
    revision,
    projects,
    metas: metasMap,
    details: detailsMap,
    plans: plansMap,
    comments: commentsMap,
    answers: answersMap,
    inlineComments: inlineCommentsMap,
    planHistory: {},
    ticketHistory: {},
  };

  const storageGenAfter = reqStorage.getCacheGeneration ? reqStorage.getCacheGeneration() : 0;
  const entry: CacheEntry = {
    data: responsePayload,
    revision,
    timestamp: Date.now(),
    storageGeneration: storageGenAfter,
    apiGeneration: apiCacheGeneration,
  };

  // Only commit to cache if no mutation invalidated state while building the payload
  if (apiCacheGeneration === apiGenBefore && storageGenAfter === storageGenBefore) {
    if (cachedAllData.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cachedAllData.keys().next().value;
      if (oldestKey) cachedAllData.delete(oldestKey);
    }
    cachedAllData.set(fullCacheKey, entry);
  }

  return entry;
}

function getRequestStorage(baseStorage: StorageAdapter, req: http.IncomingMessage, url: URL): { storage: StorageAdapter; cacheKey: string } {
  const headerAllowed = req.headers['x-esedre-allowed-projects'];
  const queryAllowed = url.searchParams.get('allowedProjects');
  const rawAllowed = (typeof headerAllowed === 'string' ? headerAllowed : Array.isArray(headerAllowed) ? headerAllowed[0] : null) || queryAllowed;

  if (rawAllowed && typeof rawAllowed === 'string') {
    const list = rawAllowed.split(',').map((s) => s.trim()).filter(Boolean);
    if (list.length > 0 && !list.includes('*')) {
      const sortedKey = [...list].sort().join(',');
      return {
        storage: new SecurityFilter(baseStorage, { allowedProjects: list }),
        cacheKey: sortedKey,
      };
    }
  }
  return { storage: baseStorage, cacheKey: '*' };
}

export function createApiHandler(storage: StorageAdapter, workspaceRoot: string) {
  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> => {
    const rawUrl = req.url || '/';
    const parsedPath = rawUrl.split('?')[0];

    if (!parsedPath.startsWith('/api') && !parsedPath.startsWith('/esedre/api')) {
      return false;
    }

    const configuredOrigins = resolveConfiguredCorsOrigins(readWorkspaceConfigSafe(workspaceRoot));
    const security = evaluateApiRequestSecurity(req, configuredOrigins);
    if (!security.allowed) {
      sendJson(res, security.status, { error: security.error });
      return true;
    }

    responseCorsHeaders.set(res, security.corsHeaders);

    // Handle CORS preflight for API paths
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-esedre-allowed-projects, If-None-Match',
        ...security.corsHeaders,
      });
      res.end();
      return true;
    }

    const url = new URL(rawUrl, 'http://127.0.0.1');
    let pathname = url.pathname;
    if (pathname.startsWith('/esedre/api')) {
      pathname = pathname.slice('/esedre'.length);
    }

    const { storage: reqStorage, cacheKey } = getRequestStorage(storage, req, url);

    try {
      if (req.method === 'GET') {
        if (pathname === '/api/ping') {
          sendJson(res, 200, {
            status: 'ok',
            esedre: true,
            pid: process.pid,
            version: CURRENT_ESEDRE_VERSION,
            schemaVersion: CURRENT_DATA_VERSION,
            startedAt: SERVER_STARTED_AT,
            uptimeSeconds: Math.floor(process.uptime()),
          });
          return true;
        }

        if (pathname === '/api/planning/projects') {
          const projects = await reqStorage.getProjects();
          sendJson(res, 200, projects);
          return true;
        }

        if (pathname === '/api/planning/tickets') {
          const project = url.searchParams.get('project') || undefined;
          const status = (url.searchParams.get('status') as any) || undefined;
          const type = ((url.searchParams.get('type') || url.searchParams.get('category')) as any) || undefined;
          const category = type;
          const priority = (url.searchParams.get('priority') as any) || undefined;
          const milestone = url.searchParams.get('milestone') || undefined;
          const release = url.searchParams.get('release') || undefined;
          const featureFlag = url.searchParams.get('featureFlag') || undefined;
          const isBlockedRaw = url.searchParams.get('isBlocked');
          const isBlocked =
            isBlockedRaw === 'true' || isBlockedRaw === '1'
              ? true
              : isBlockedRaw === 'false' || isBlockedRaw === '0'
                ? false
                : undefined;
          const linkedTo = url.searchParams.get('linkedTo') || undefined;
          const leasedRaw = url.searchParams.get('leased');
          const leased =
            leasedRaw === 'true' || leasedRaw === '1'
              ? true
              : leasedRaw === 'false' || leasedRaw === '0'
                ? false
                : undefined;
          const leasedBy = url.searchParams.get('leasedBy') || undefined;
          const includeCompletedRaw = url.searchParams.get('includeCompleted');
          const includeCompleted =
            includeCompletedRaw === 'true' || includeCompletedRaw === '1'
              ? true
              : includeCompletedRaw === 'false' || includeCompletedRaw === '0'
                ? false
                : undefined;
          const search = url.searchParams.get('search') || undefined;

          const tickets = await reqStorage.listTickets({
            project: project && project.trim().toLowerCase() === 'all' ? undefined : project,
            status,
            type,
            category,
            priority,
            milestone,
            release,
            featureFlag,
            isBlocked,
            linkedTo,
            leased,
            leasedBy,
            includeCompleted,
            search,
          });
          sendJson(res, 200, tickets);
          return true;
        }

        if (pathname.startsWith('/api/planning/ticket/')) {
          const rawIdStr = pathname.slice('/api/planning/ticket/'.length);
          let idStr = rawIdStr;
          try {
            idStr = decodeURIComponent(rawIdStr);
          } catch {}
          if (!idStr || !/^([a-zA-Z0-9_-]{1,24}-)?\d+$/.test(idStr)) {
            sendJson(res, 400, { error: 'Invalid ticket ID' });
            return true;
          }
          const ticket = await reqStorage.getTicket(idStr);
          if (!ticket) {
            sendJson(res, 400, { error: 'Ticket not found' });
            return true;
          }
          sendJson(res, 200, ticket);
          return true;
        }

        if (pathname === '/api/planning/all') {
          const summaryParam = url.searchParams.get('summary');
          const modeParam = url.searchParams.get('mode');
          const isSummary = summaryParam === '1' || summaryParam === 'true' || modeParam === 'summary';
          const sinceRevision = url.searchParams.get('sinceRevision')?.trim();
          const rawIfNoneMatch = req.headers['if-none-match'];
          const ifNoneMatch =
            typeof rawIfNoneMatch === 'string'
              ? rawIfNoneMatch.replace(/^W\/|^"|"$/g, '').trim()
              : '';

          const entry = await buildPlanningAllPayload(reqStorage, cacheKey, isSummary);

          if (sinceRevision && sinceRevision === entry.revision) {
            sendJson(
              res,
              200,
              {
                success: true,
                unchanged: true,
                revision: entry.revision,
                summaryMode: isSummary,
              },
              { ETag: `"${entry.revision}"` }
            );
            return true;
          }

          if (!sinceRevision && ifNoneMatch && ifNoneMatch === entry.revision) {
            res.writeHead(304, {
              'Access-Control-Expose-Headers': 'ETag',
              ETag: `"${entry.revision}"`,
              ...security.corsHeaders,
            });
            res.end();
            return true;
          }

          sendJson(res, 200, entry.data, { ETag: `"${entry.revision}"` });
          return true;
        }

        if (pathname === '/api/planning/metas') {
          const tickets = await reqStorage.listTickets({});
          const metasMap: Record<string, any> = {};
          for (const t of tickets) {
            metasMap[String(t.meta.id)] = t.meta;
          }
          sendJson(res, 200, metasMap);
          return true;
        }

        if (pathname === '/api/planning/details') {
          const tickets = await reqStorage.listTickets({});
          const detailsMap: Record<string, string> = {};
          for (const t of tickets) {
            if (t.detail?.raw) {
              detailsMap[String(t.meta.id)] = t.detail.raw;
            }
          }
          sendJson(res, 200, detailsMap);
          return true;
        }

        if (pathname === '/api/planning/plans') {
          const tickets = await reqStorage.listTickets({});
          const plansMap: Record<string, string> = {};
          for (const t of tickets) {
            if (t.planMarkdown) {
              plansMap[String(t.meta.id)] = t.planMarkdown;
            }
          }
          sendJson(res, 200, plansMap);
          return true;
        }

        if (pathname === '/api/planning/comments') {
          const tickets = await reqStorage.listTickets({});
          const commentsMap: Record<string, any[]> = {};
          for (const t of tickets) {
            commentsMap[String(t.meta.id)] = t.comments || [];
          }
          sendJson(res, 200, commentsMap);
          return true;
        }

        if (pathname === '/api/planning/history') {
          sendJson(res, 200, {});
          return true;
        }

        if (pathname === '/api/planning/inline-comments') {
          const ticketParam = url.searchParams.get('ticketId') || url.searchParams.get('id');
          if (ticketParam) {
            const inlines = reqStorage.getInlineComments ? await reqStorage.getInlineComments(ticketParam) : [];
            sendJson(res, 200, inlines);
            return true;
          }
          const tickets = await reqStorage.listTickets({});
          const inlinesMap: Record<string, any[]> = {};
          for (const t of tickets) {
            if (t.inlineComments && t.inlineComments.length > 0) {
              inlinesMap[String(t.meta.id)] = t.inlineComments;
              const code = t.projectDescriptor?.code || t.meta.project;
              if (code) {
                inlinesMap[`${code}-${t.meta.id}`] = t.inlineComments;
              }
            }
          }
          sendJson(res, 200, inlinesMap);
          return true;
        }

        if (pathname === '/api/planning/answers') {
          const ticketParam = url.searchParams.get('ticketId') || url.searchParams.get('id');
          if (ticketParam) {
            const answers = await reqStorage.getAnswers(ticketParam);
            sendJson(res, 200, answers);
            return true;
          }
          const tickets = await reqStorage.listTickets({});
          const answersMap: Record<string, Record<string, string>> = {};
          for (const t of tickets) {
            if (t.answers && Object.keys(t.answers).length > 0) {
              answersMap[String(t.meta.id)] = t.answers;
              const code = t.projectDescriptor?.code || t.meta.project;
              if (code) {
                answersMap[`${code}-${t.meta.id}`] = t.answers;
              }
            }
          }
          sendJson(res, 200, answersMap);
          return true;
        }

        if (pathname === '/api/planning/attachment') {
          const ticketId = url.searchParams.get('ticketId') || url.searchParams.get('id');
          const file = url.searchParams.get('file');
          if (!ticketId || !file) {
            sendJson(res, 400, { error: 'ticketId and file parameters are required.' });
            return true;
          }
          const ticket = await reqStorage.getTicket(ticketId);
          if (!ticket) {
            sendJson(res, 404, { error: 'Ticket not found.' });
            return true;
          }
          const filePath = reqStorage.getAttachmentPath ? reqStorage.getAttachmentPath(ticketId, file) : null;
          if (!filePath || !fs.existsSync(filePath)) {
            sendJson(res, 404, { error: 'Attachment not found.' });
            return true;
          }
          const stat = fs.statSync(filePath);
          if (!stat.isFile()) {
            sendJson(res, 404, { error: 'Attachment not found.' });
            return true;
          }
          const ext = path.extname(filePath).toLowerCase();
          const mimeTypes: Record<string, string> = {
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.gif': 'image/gif',
            '.webp': 'image/webp',
            '.svg': 'image/svg+xml',
            '.mp4': 'video/mp4',
            '.webm': 'video/webm',
            '.mov': 'video/quicktime',
          };
          const contentType = mimeTypes[ext] || 'application/octet-stream';
          res.writeHead(200, {
            'Content-Type': contentType,
            'Content-Length': stat.size,
            'Cache-Control': 'public, max-age=86400',
            ...security.corsHeaders,
          });
          fs.createReadStream(filePath).pipe(res);
          return true;
        }

        if (pathname === '/api/planning/plan-history') {
          sendJson(res, 200, {});
          return true;
        }

        if (pathname === '/api/planning/snapshot') {
          const projectCode = url.searchParams.get('project');
          if (!projectCode) {
            sendJson(res, 400, { error: 'Project query parameter is required for snapshot generation (no default fallback).' });
            return true;
          }
          const targetDir = reqStorage.getProjectRepoRoot?.(projectCode) || workspaceRoot;
          const snapshot = await generateProjectSnapshot(reqStorage, projectCode, targetDir);
          sendJson(res, 200, snapshot);
          return true;
        }

        if (pathname === '/api/planning/milestones') {
          const project = url.searchParams.get('project') || undefined;
          const milestones = await reqStorage.listMilestones(project);
          sendJson(res, 200, { milestones });
          return true;
        }

        if (pathname === '/api/planning/releases') {
          if (!reqStorage.listReleases) {
            sendJson(res, 501, { error: 'Release rollups are not supported by the active storage adapter.' });
            return true;
          }
          const project = url.searchParams.get('project') || undefined;
          const report = await reqStorage.listReleases(project);
          sendJson(res, 200, report);
          return true;
        }

        if (pathname === '/api/planning/releases/notes') {
          if (!reqStorage.getReleaseNotes) {
            sendJson(res, 501, { error: 'Release notes compilation is not supported by the active storage adapter.' });
            return true;
          }
          const project = url.searchParams.get('project') || undefined;
          const release = url.searchParams.get('release') || undefined;
          const formatRaw = url.searchParams.get('format');
          const format = formatRaw === 'md' || formatRaw === 'markdown' ? 'md' : 'json';
          const includeCommitsRaw = url.searchParams.get('includeCommits');
          const includeCommits =
            includeCommitsRaw === 'false' || includeCommitsRaw === '0' ? false : true;
          const report = await reqStorage.getReleaseNotes({
            project,
            release,
            format,
            includeCommits,
          });
          sendJson(res, 200, report);
          return true;
        }

        if (pathname.startsWith('/api/planning/milestone/')) {
          const rawIdStr = pathname.slice('/api/planning/milestone/'.length);
          let idStr = rawIdStr;
          try {
            idStr = decodeURIComponent(rawIdStr);
          } catch {}
          const project = url.searchParams.get('project') || undefined;
          const milestone = await reqStorage.getMilestone(idStr, project);
          if (!milestone) {
            sendJson(res, 404, { error: 'Milestone not found', notFound: true });
            return true;
          }
          sendJson(res, 200, { milestone });
          return true;
        }

        if (pathname === '/api/planning/leases') {
          const project = url.searchParams.get('project') || undefined;
          const leases = await reqStorage.listLeases(project);
          sendJson(res, 200, { leases });
          return true;
        }

        if (pathname === '/api/planning/sync/status') {
          const rawHub = url.searchParams.get('hub') || undefined;
          const hub = await resolveAuthorizedSyncHubDir(reqStorage, rawHub);
          const statusReport = await buildEnrichedSyncStatusReport(reqStorage, hub);
          sendJson(res, 200, statusReport);
          return true;
        }
      }

      if ((req.method === 'POST' || req.method === 'PUT') && pathname === '/api/planning/sync/config') {
        const body = await readJsonBody(req);
        try {
          const updatedConfig = updateGlobalGitSyncConfig(body);
          if ( (reqStorage as any).refreshConfig ) {
            try { (reqStorage as any).refreshConfig(); } catch {}
          }
          globalGitSyncCoordinator.startDaemonBackgroundLoop(() => readGlobalConfig());
          invalidateApiCache();
          const statusReport = await buildEnrichedSyncStatusReport(reqStorage);
          sendJson(res, 200, {
            success: true,
            config: updatedConfig,
            status: statusReport,
          });
        } catch (validationErr: any) {
          sendJson(res, 400, { error: validationErr.message || 'Invalid Git sync configuration.' });
        }
        return true;
      }

      if (req.method === 'POST') {
        const body = await readJsonBody(req);

        if (pathname === '/api/planning/tickets') {
          invalidateApiCache();
          const batchInputs = Array.isArray(body)
            ? body
            : Array.isArray(body?.tickets)
              ? body.tickets
              : null;
          if (batchInputs) {
            if (batchInputs.length === 0) {
              sendJson(res, 400, { error: 'tickets array must contain at least one ticket.' });
              return true;
            }
            let createdList: EsedreTicket[];
            if (reqStorage.createTickets) {
              createdList = await reqStorage.createTickets(batchInputs);
            } else {
              createdList = [];
              for (const item of batchInputs) {
                createdList.push(await reqStorage.createTicket(item));
              }
            }
            sendJson(res, 201, { count: createdList.length, tickets: createdList });
            return true;
          }
          const created = await reqStorage.createTicket(body);
          sendJson(res, 201, { ticketId: String(created.meta.id), meta: created.meta, ticket: created });
          return true;
        }

        if (pathname === '/api/planning/create-project') {
          const { code, name, description, repoUrl, colors, hub } = body;
          if (!code || !name) {
            sendJson(res, 400, { error: 'Both code and name are required to register a project.' });
            return true;
          }
          const codeVal = validateProjectCode(code);
          if (!codeVal.valid) {
            sendJson(res, 400, { error: codeVal.error });
            return true;
          }
          const nameVal = validateProjectName(name);
          if (!nameVal.valid) {
            sendJson(res, 400, { error: nameVal.error });
            return true;
          }
          invalidateApiCache();
          const project = await reqStorage.registerProject({
            code,
            name,
            description,
            repoUrl,
            colors,
            hub,
          });
          sendJson(res, 201, project);
          return true;
        }

        if (pathname === '/api/planning/update-project') {
          const { code, name, description, repoUrl, colors, techStack, groundingRules, guidelinesRef } = body;
          if (!code) {
            sendJson(res, 400, { error: 'Project code is required.' });
            return true;
          }
          if (name !== undefined) {
            const nameVal = validateProjectName(name);
            if (!nameVal.valid) {
              sendJson(res, 400, { error: nameVal.error });
              return true;
            }
          }
          invalidateApiCache();
          const updated = await reqStorage.updateProject({
            code,
            name,
            description,
            repoUrl,
            colors,
            techStack,
            groundingRules,
            guidelinesRef,
          });
          sendJson(res, 200, updated);
          return true;
        }

        if (pathname === '/api/planning/rename-project') {
          const { oldCode, newCode, newName } = body;
          if (!oldCode || !newCode) {
            sendJson(res, 400, { error: 'Both oldCode and newCode are required to rename a project.' });
            return true;
          }
          const codeVal = validateProjectCode(newCode);
          if (!codeVal.valid) {
            sendJson(res, 400, { error: codeVal.error });
            return true;
          }
          if (newName !== undefined) {
            const nameVal = validateProjectName(newName);
            if (!nameVal.valid) {
              sendJson(res, 400, { error: nameVal.error });
              return true;
            }
          }
          invalidateApiCache();
          const result = await reqStorage.renameProjectCode({
            oldCode,
            newCode,
            newName,
          });
          sendJson(res, 200, result);
          return true;
        }

        if (pathname === '/api/planning/plans') {
          const { ticketId, planMarkdown, lastHash } = body;
          if (!ticketId) {
            sendJson(res, 400, { error: 'ticketId is required.' });
            return true;
          }
          const planContent = planMarkdown ?? body.plan ?? body.content ?? body.text;
          if (typeof planContent !== 'string') {
            sendJson(res, 400, { error: 'planMarkdown, plan, or content is required.' });
            return true;
          }
          invalidateApiCache();
          await reqStorage.savePlan(ticketId, planContent, lastHash);
          sendJson(res, 200, { success: true });
          return true;
        }

        if (pathname === '/api/planning/comments') {
          const { ticketId, text, author } = body;
          if (!ticketId) {
            sendJson(res, 400, { error: 'ticketId is required.' });
            return true;
          }
          const commentText = text ?? body.content ?? body.comment ?? body.message ?? body.body;
          invalidateApiCache();
          const createdComment = await reqStorage.addComment(ticketId, { author: author || 'Developer', text: commentText });
          const ticket = await reqStorage.getTicket(ticketId);
          sendJson(res, 200, { comment: createdComment, comments: ticket?.comments || [] });
          return true;
        }

        if (pathname === '/api/planning/update-comment') {
          const { ticketId, commentId, text, author } = body || {};
          if (!ticketId || !commentId || text === undefined) {
            sendJson(res, 400, { error: 'ticketId, commentId, and text are required.' });
            return true;
          }
          invalidateApiCache();
          const updatedComment = await reqStorage.updateComment(
            ticketId,
            String(commentId),
            String(text),
            author ? { author: String(author) } : undefined
          );
          const ticket = await reqStorage.getTicket(ticketId);
          sendJson(res, 200, {
            success: true,
            comment: updatedComment,
            comments: ticket?.comments || [],
          });
          return true;
        }

        if (pathname === '/api/planning/delete-comment') {
          const { ticketId, commentId } = body || {};
          if (!ticketId || !commentId) {
            sendJson(res, 400, { error: 'ticketId and commentId are required.' });
            return true;
          }
          invalidateApiCache();
          const deletedRes = await reqStorage.deleteComment(ticketId, String(commentId));
          const ticket = await reqStorage.getTicket(ticketId);
          sendJson(res, 200, {
            success: true,
            ...deletedRes,
            comments: ticket?.comments || [],
          });
          return true;
        }

        if (pathname === '/api/planning/update-meta') {
          const { ticketId, ticketIds, updates, lastHash, lastHashes, force } = body || {};
          if (Array.isArray(ticketIds)) {
            if (ticketIds.length === 0) {
              sendJson(res, 400, { error: 'ticketIds must contain at least one ticket ID.' });
              return true;
            }
            if (lastHash !== undefined && !force && ticketIds.length > 1) {
              sendJson(res, 400, {
                error:
                  'lastHash optimistic concurrency check is only supported when updating a single ticket. Use lastHashes for batch updates.',
              });
              return true;
            }
            invalidateApiCache();
            let effectiveLastHashes =
              !force && lastHashes && typeof lastHashes === 'object' && !Array.isArray(lastHashes)
                ? (lastHashes as Record<string, string>)
                : undefined;
            if (!force && lastHash !== undefined && ticketIds.length === 1 && !effectiveLastHashes) {
              effectiveLastHashes = { [String(ticketIds[0])]: String(lastHash) };
            }
            let updatedList: EsedreTicket[];
            if (reqStorage.updateTickets) {
              updatedList = await reqStorage.updateTickets(
                ticketIds,
                updates,
                effectiveLastHashes ? { lastHashes: effectiveLastHashes } : undefined
              );
            } else {
              updatedList = [];
              for (const tid of ticketIds) {
                const h = effectiveLastHashes ? effectiveLastHashes[String(tid)] : undefined;
                updatedList.push(await reqStorage.updateTicket(tid, updates, h));
              }
            }
            sendJson(res, 200, { count: updatedList.length, tickets: updatedList });
            return true;
          }
          if (!ticketId) {
            sendJson(res, 400, { error: 'ticketId is required (or provide ticketIds).' });
            return true;
          }
          invalidateApiCache();
          const updated = await reqStorage.updateTicket(ticketId, updates, force ? undefined : lastHash);
          sendJson(res, 200, { meta: updated.meta, ticket: updated });
          return true;
        }

        if (pathname === '/api/planning/toggle-flag') {
          const { ticketId, flagged } = body;
          if (!ticketId) {
            sendJson(res, 400, { error: 'ticketId is required.' });
            return true;
          }
          invalidateApiCache();
          const updated = await reqStorage.updateTicket(ticketId, {
            featureFlag: flagged ? 'chat_enhanced' : '',
          });
          sendJson(res, 200, { meta: updated.meta });
          return true;
        }

        if (pathname === '/api/planning/details') {
          const { ticketId, detailMarkdown, metaUpdates } = body;
          if (!ticketId) {
            sendJson(res, 400, { error: 'ticketId is required.' });
            return true;
          }
          invalidateApiCache();
          const result = await reqStorage.saveDetail(ticketId, detailMarkdown || '', metaUpdates);
          sendJson(res, 200, result);
          return true;
        }

        if (pathname === '/api/planning/answers') {
          const { ticketId, questionIndex, answer } = body;
          if (ticketId === undefined || questionIndex === undefined || answer === undefined) {
            sendJson(res, 400, { error: 'ticketId, questionIndex, and answer are required.' });
            return true;
          }
          invalidateApiCache();
          const updated = await reqStorage.saveAnswer(ticketId, Number(questionIndex), String(answer));
          sendJson(res, 200, updated);
          return true;
        }

        if (pathname === '/api/planning/save-inline-comment' || pathname === '/api/planning/inline-comments') {
          const { ticketId, selectedText, comment, author } = body;
          if (!ticketId || !selectedText || !comment) {
            sendJson(res, 400, { error: 'ticketId, selectedText, and comment are required.' });
            return true;
          }
          invalidateApiCache();
          const inlineComments = reqStorage.saveInlineComment
            ? await reqStorage.saveInlineComment(ticketId, selectedText, comment, author)
            : [];
          sendJson(res, 200, { inlineComments });
          return true;
        }

        if (pathname === '/api/planning/upload-attachment') {
          const { ticketId, filename, base64Data } = body;
          if (!ticketId || !filename || !base64Data) {
            sendJson(res, 400, { error: 'ticketId, filename, and base64Data are required.' });
            return true;
          }
          const base64Content = base64Data.replace(/^data:[^;]+;base64,/, '');
          const buffer = Buffer.from(base64Content, 'base64');
          if (!reqStorage.saveAttachment) {
            sendJson(res, 500, { error: 'Attachments are not supported by the storage engine.' });
            return true;
          }
          invalidateApiCache();
          const saved = await reqStorage.saveAttachment(ticketId, filename, buffer);
          sendJson(res, 200, {
            success: true,
            filename: saved.filename,
            url: `/api/planning/attachment?ticketId=${encodeURIComponent(ticketId)}&file=${encodeURIComponent(saved.filename)}`,
          });
          return true;
        }

        if (pathname === '/api/planning/milestones') {
          invalidateApiCache();
          const created = await reqStorage.createMilestone(body);
          sendJson(res, 201, { milestone: created });
          return true;
        }

        if (pathname === '/api/planning/update-milestone') {
          invalidateApiCache();
          const { id, projectCode, ...updates } = body;
          const updated = await reqStorage.updateMilestone(id, updates, projectCode);
          sendJson(res, 200, { milestone: updated });
          return true;
        }

        if (pathname === '/api/planning/delete-milestone') {
          invalidateApiCache();
          const { id, projectCode } = body;
          const success = await reqStorage.deleteMilestone(id, projectCode);
          sendJson(res, 200, { success });
          return true;
        }

        if (pathname === '/api/planning/releases/cut') {
          if (!reqStorage.cutRelease) {
            sendJson(res, 501, { error: 'Release cutting is not supported by the active storage adapter.' });
            return true;
          }
          const { version, project, ticketIds, branch, tag, notes, dryRun, author } = body || {};
          if (!version || typeof version !== 'string' || !version.trim()) {
            sendJson(res, 400, { error: 'version is required to cut a release.' });
            return true;
          }
          if (!dryRun) {
            invalidateApiCache();
          }
          const result = await reqStorage.cutRelease({
            version,
            project,
            ticketIds: Array.isArray(ticketIds) ? ticketIds : undefined,
            branch,
            tag,
            notes,
            dryRun: Boolean(dryRun),
            author,
          });
          sendJson(res, 200, result);
          return true;
        }

        if (pathname === '/api/planning/tickets/move') {
          invalidateApiCache();
          const {
            ticketId,
            ticketIds,
            targetProject,
            to,
            sourceProject,
            project,
            linkOriginal,
            link,
            milestoneMode,
            milestone,
            keepRelease,
            author,
            holder,
            force,
            lastHash,
          } = body || {};
          const effectiveIds =
            Array.isArray(ticketIds) && ticketIds.length > 0
              ? ticketIds
              : ticketId !== undefined && ticketId !== null && String(ticketId).trim() !== ''
                ? [ticketId]
                : [];
          const effectiveTarget = String(targetProject || to || '').trim();
          if (effectiveIds.length === 0 || !effectiveTarget) {
            sendJson(res, 400, { error: 'ticketId (or ticketIds) and targetProject are required.' });
            return true;
          }
          const result = await reqStorage.moveTickets({
            ticketIds: effectiveIds,
            targetProject: effectiveTarget,
            sourceProject: sourceProject || project,
            linkOriginal:
              linkOriginal !== undefined
                ? Boolean(linkOriginal)
                : link !== undefined
                  ? Boolean(link)
                  : true,
            milestoneMode,
            milestone,
            keepRelease: Boolean(keepRelease),
            author,
            holder,
            force: Boolean(force),
            lastHash,
          });
          sendJson(res, 200, result);
          return true;
        }

        if (pathname === '/api/planning/link') {
          invalidateApiCache();
          const { sourceId, relation, targetId, targetIds, author, project } = body;
          if (!sourceId || !relation || (!targetId && (!Array.isArray(targetIds) || targetIds.length === 0))) {
            sendJson(res, 400, { error: 'sourceId, relation, and targetId (or targetIds) are required.' });
            return true;
          }
          if (Array.isArray(targetIds) && targetIds.length > 0 && reqStorage.addTicketLinks) {
            const batchResult = await reqStorage.addTicketLinks(sourceId, relation, targetIds, { author, project });
            sendJson(res, 200, {
              success: true,
              source: batchResult.source,
              target: batchResult.targets[0],
              targets: batchResult.targets,
            });
            return true;
          }
          const singleTarget = targetId ?? (Array.isArray(targetIds) ? targetIds[0] : undefined);
          const result = await reqStorage.addTicketLink(sourceId, relation, singleTarget, { author, project });
          sendJson(res, 200, {
            success: true,
            source: result.source,
            target: result.target,
            targets: result.target ? [result.target] : [],
          });
          return true;
        }

        if (pathname === '/api/planning/unlink') {
          invalidateApiCache();
          const { sourceId, targetId, targetIds, relation, project } = body;
          if (!sourceId || (!targetId && (!Array.isArray(targetIds) || targetIds.length === 0))) {
            sendJson(res, 400, { error: 'sourceId and targetId (or targetIds) are required.' });
            return true;
          }
          if (Array.isArray(targetIds) && targetIds.length > 0 && reqStorage.removeTicketLinks) {
            const batchResult = await reqStorage.removeTicketLinks(sourceId, targetIds, { relation, project });
            sendJson(res, 200, {
              success: true,
              source: batchResult.source,
              target: batchResult.targets[0],
              targets: batchResult.targets,
            });
            return true;
          }
          const singleTarget = targetId ?? (Array.isArray(targetIds) ? targetIds[0] : undefined);
          const result = await reqStorage.removeTicketLink(sourceId, singleTarget, { relation, project });
          sendJson(res, 200, {
            success: true,
            source: result.source,
            target: result.target,
            targets: result.target ? [result.target] : [],
          });
          return true;
        }

        if (pathname === '/api/planning/leases/claim') {
          invalidateApiCache();
          const { ticketId, ticketIds, ids, holder, agentType, hostname, sessionId, branch, worktree, ttlMinutes, force, project } = body || {};
          const rawBatchIds = ticketIds !== undefined ? ticketIds : ids;
          const hasSingle = ticketId !== undefined && ticketId !== null && String(ticketId).trim() !== '';
          const hasBatch = rawBatchIds !== undefined;
          if (hasSingle && hasBatch) {
            sendJson(res, 400, { error: 'Provide either ticketId or ticketIds, not both.' });
            return true;
          }
          if (hasBatch) {
            if (!Array.isArray(rawBatchIds) || rawBatchIds.length === 0) {
              sendJson(res, 400, { error: 'ticketIds must be a non-empty array of ticket IDs.' });
              return true;
            }
            const results = reqStorage.claimTickets
              ? await reqStorage.claimTickets({
                  ticketIds: rawBatchIds,
                  holder,
                  agentType,
                  hostname,
                  sessionId,
                  branch,
                  worktree,
                  ttlMinutes,
                  force: Boolean(force),
                  project,
                })
              : await Promise.all(
                  rawBatchIds.map((id: any) =>
                    reqStorage.claimTicket({
                      ticketId: id,
                      holder,
                      agentType,
                      hostname,
                      sessionId,
                      branch,
                      worktree,
                      ttlMinutes,
                      force: Boolean(force),
                      project,
                    })
                  )
                );
            sendJson(res, 200, { success: true, count: results.length, results });
            return true;
          }
          if (!hasSingle) {
            sendJson(res, 400, { error: 'ticketId is required.' });
            return true;
          }
          const result = await reqStorage.claimTicket({
            ticketId,
            holder,
            agentType,
            hostname,
            sessionId,
            branch,
            worktree,
            ttlMinutes,
            force: Boolean(force),
            project,
          });
          sendJson(res, 200, { success: true, ...result });
          return true;
        }

        if (pathname === '/api/planning/leases/renew') {
          invalidateApiCache();
          const { ticketId, ticketIds, ids, holder, hostname, sessionId, ttlMinutes, force, project } = body || {};
          const rawBatchIds = ticketIds !== undefined ? ticketIds : ids;
          const hasSingle = ticketId !== undefined && ticketId !== null && String(ticketId).trim() !== '';
          const hasBatch = rawBatchIds !== undefined;
          if (hasSingle && hasBatch) {
            sendJson(res, 400, { error: 'Provide either ticketId or ticketIds, not both.' });
            return true;
          }
          if (hasBatch) {
            if (!Array.isArray(rawBatchIds) || rawBatchIds.length === 0) {
              sendJson(res, 400, { error: 'ticketIds must be a non-empty array of ticket IDs.' });
              return true;
            }
            const leases = reqStorage.renewLeases
              ? await reqStorage.renewLeases({
                  ticketIds: rawBatchIds,
                  holder,
                  hostname,
                  sessionId,
                  ttlMinutes,
                  force: Boolean(force),
                  project,
                })
              : await Promise.all(
                  rawBatchIds.map((id: any) =>
                    reqStorage.renewLease({
                      ticketId: id,
                      holder,
                      hostname,
                      sessionId,
                      ttlMinutes,
                      force: Boolean(force),
                      project,
                    })
                  )
                );
            sendJson(res, 200, { success: true, count: leases.length, leases });
            return true;
          }
          if (!hasSingle) {
            sendJson(res, 400, { error: 'ticketId is required.' });
            return true;
          }
          const lease = await reqStorage.renewLease({
            ticketId,
            holder,
            hostname,
            sessionId,
            ttlMinutes,
            force: Boolean(force),
            project,
          });
          sendJson(res, 200, { success: true, lease });
          return true;
        }

        if (pathname === '/api/planning/leases/release') {
          invalidateApiCache();
          const {
            ticketId,
            ticketIds,
            ids,
            holder,
            hostname,
            sessionId,
            force,
            project,
            finalStatus,
            status,
            notes,
            release,
            branch,
            commit,
            commits,
            unlinkCommit,
            removeCommits,
            pr,
            prs,
            pullRequest,
            unlinkPr,
            removePrs,
          } = body || {};
          const rawBatchIds = ticketIds !== undefined ? ticketIds : ids;
          const hasSingle = ticketId !== undefined && ticketId !== null && String(ticketId).trim() !== '';
          const hasBatch = rawBatchIds !== undefined;
          if (hasSingle && hasBatch) {
            sendJson(res, 400, { error: 'Provide either ticketId or ticketIds, not both.' });
            return true;
          }

          const targetStatus = (finalStatus || status) as any;
          const commitsList =
            commits === null
              ? null
              : [
                  ...(Array.isArray(commits) ? commits : commits !== undefined ? [commits] : []),
                  ...(Array.isArray(commit) ? commit : commit !== undefined ? [commit] : []),
                ];
          const removeCommitsList = [
            ...(Array.isArray(removeCommits) ? removeCommits : []),
            ...(Array.isArray(unlinkCommit) ? unlinkCommit : unlinkCommit !== undefined ? [unlinkCommit] : []),
          ];
          const prsList =
            prs === null
              ? null
              : [
                  ...(Array.isArray(prs) ? prs : prs !== undefined ? [prs] : []),
                  ...(Array.isArray(pr) ? pr : pr !== undefined ? [pr] : []),
                  ...(Array.isArray(pullRequest)
                    ? pullRequest
                    : pullRequest !== undefined
                      ? [pullRequest]
                      : []),
                ];
          const removePrsList = [
            ...(Array.isArray(removePrs) ? removePrs : []),
            ...(Array.isArray(unlinkPr) ? unlinkPr : unlinkPr !== undefined ? [unlinkPr] : []),
          ];

          const hasProvenanceUpdates =
            release !== undefined ||
            branch !== undefined ||
            commitsList === null ||
            (Array.isArray(commitsList) && commitsList.length > 0) ||
            removeCommitsList.length > 0 ||
            prsList === null ||
            (Array.isArray(prsList) && prsList.length > 0) ||
            removePrsList.length > 0;

          if (hasBatch) {
            if (!Array.isArray(rawBatchIds) || rawBatchIds.length === 0) {
              sendJson(res, 400, { error: 'ticketIds must be a non-empty array of ticket IDs.' });
              return true;
            }
            const releaseResults = reqStorage.releaseTickets
              ? await reqStorage.releaseTickets({
                  ticketIds: rawBatchIds,
                  holder,
                  hostname,
                  sessionId,
                  force: Boolean(force),
                  project,
                })
              : await Promise.all(
                  rawBatchIds.map((id: any) =>
                    reqStorage.releaseTicket({
                      ticketId: id,
                      holder,
                      hostname,
                      sessionId,
                      force: Boolean(force),
                      project,
                    })
                  )
                );

            const updatedByKey = new Map<string, any>();
            if (targetStatus || hasProvenanceUpdates) {
              const isTerminalStatus = targetStatus === 'Completed' || targetStatus === 'Rejected';
              const baseUpdates: any = {
                ...(targetStatus ? { status: targetStatus } : {}),
                ...(isTerminalStatus ? { isActivePlanning: false } : {}),
                ...(release !== undefined ? { release } : {}),
                ...(branch !== undefined ? { branch } : {}),
                ...(commitsList === null || (Array.isArray(commitsList) && commitsList.length > 0)
                  ? { commits: commitsList }
                  : {}),
                ...(removeCommitsList.length > 0 ? { removeCommits: removeCommitsList } : {}),
                ...(prsList === null || (Array.isArray(prsList) && prsList.length > 0)
                  ? { prs: prsList }
                  : {}),
                ...(removePrsList.length > 0 ? { removePrs: removePrsList } : {}),
              };
              // Group by effective (defaultBranch, author) so updateTickets can batch shared updates cleanly
              const groups = new Map<string, { keys: string[]; defaultBranch?: string; author?: string }>();
              for (const r of releaseResults) {
                const defBranch = targetStatus === 'Completed' && branch === undefined ? r.previousLease?.branch : undefined;
                const effectiveAuthor = holder || r.previousLease?.holder || undefined;
                const groupKey = `${defBranch || ''}||${effectiveAuthor || ''}`;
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
                  ...(grp.author ? { author: grp.author } : {}),
                };
                if (reqStorage.updateTickets && grp.keys.length > 1) {
                  const updatedList = await reqStorage.updateTickets(grp.keys, groupUpdates);
                  for (const t of updatedList) {
                    const k = `${t.projectDescriptor?.code || t.meta.project}-${t.meta.id}`.toLowerCase();
                    updatedByKey.set(k, t);
                  }
                } else {
                  for (const key of grp.keys) {
                    const t = await reqStorage.updateTicket(key, groupUpdates);
                    updatedByKey.set(key.toLowerCase(), t);
                  }
                }
              }
            }

            if (notes) {
              for (const r of releaseResults) {
                await reqStorage.addComment(r.ticketKey, {
                  author: holder || r.previousLease?.holder || 'Developer',
                  text: notes,
                });
              }
            }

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
                      ticket: updatedTicket,
                    }
                  : {}),
              };
            });
            sendJson(res, 200, { success: true, count: items.length, results: items });
            return true;
          }

          if (!hasSingle) {
            sendJson(res, 400, { error: 'ticketId is required.' });
            return true;
          }
          const result = await reqStorage.releaseTicket({
            ticketId,
            holder,
            hostname,
            sessionId,
            force: Boolean(force),
            project,
          });

          let updatedTicket;
          if (targetStatus || hasProvenanceUpdates) {
            const isTerminalStatus = targetStatus === 'Completed' || targetStatus === 'Rejected';
            updatedTicket = await reqStorage.updateTicket(result.ticketKey || ticketId, {
              ...(targetStatus ? { status: targetStatus } : {}),
              ...(isTerminalStatus ? { isActivePlanning: false } : {}),
              ...(targetStatus === 'Completed' && result.previousLease?.branch
                ? { defaultBranch: result.previousLease.branch }
                : {}),
              ...(release !== undefined ? { release } : {}),
              ...(branch !== undefined ? { branch } : {}),
              ...(commitsList === null || (Array.isArray(commitsList) && commitsList.length > 0)
                ? { commits: commitsList }
                : {}),
              ...(removeCommitsList.length > 0 ? { removeCommits: removeCommitsList } : {}),
              ...(prsList === null || (Array.isArray(prsList) && prsList.length > 0)
                ? { prs: prsList }
                : {}),
              ...(removePrsList.length > 0 ? { removePrs: removePrsList } : {}),
              ...(holder || result.previousLease?.holder
                ? { author: holder || result.previousLease?.holder }
                : {}),
            });
          }
          if (notes) {
            await reqStorage.addComment(result.ticketKey || ticketId, {
              author: holder || result.previousLease?.holder || 'Developer',
              text: notes,
            });
          }
          sendJson(res, 200, {
            success: true,
            ...result,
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
                  ticket: updatedTicket,
                }
              : {}),
          });
          return true;
        }

        if (pathname === '/api/planning/sync') {
          if (body?.notifyOnly && body?.event && typeof body.event.hubDir === 'string') {
            const authorizedHub = await resolveAuthorizedSyncHubDir(reqStorage, body.event.hubDir);
            globalGitSyncCoordinator.enqueueMutation(
              { ...body.event, hubDir: authorizedHub || body.event.hubDir },
              readGlobalConfig()
            );
            sendJson(res, 200, { success: true, queued: true });
            return true;
          }
          const authorizedHubDir = await resolveAuthorizedSyncHubDir(
            reqStorage,
            typeof body?.hubDir === 'string' ? body.hubDir : undefined
          );
          const syncOptions = {
            hubDir: authorizedHubDir,
            pull: body?.pull !== undefined ? Boolean(body.pull) : undefined,
            push: body?.push !== undefined ? Boolean(body.push) : undefined,
            commit: body?.commit !== undefined ? Boolean(body.commit) : undefined,
            force: body?.force !== undefined ? Boolean(body.force) : true,
          };
          const results = reqStorage.syncDataHub
            ? await reqStorage.syncDataHub(syncOptions)
            : syncOptions.hubDir
              ? [await globalGitSyncCoordinator.flushHub(syncOptions.hubDir, readGlobalConfig(), syncOptions)]
              : await globalGitSyncCoordinator.flushAll(readGlobalConfig(), syncOptions);
          invalidateApiCache();
          const statusReport = await buildEnrichedSyncStatusReport(reqStorage, syncOptions.hubDir);
          sendJson(res, 200, { success: true, results, status: statusReport });
          return true;
        }
      }

      sendJson(res, 404, { error: `Endpoint not found: ${pathname}` });
      return true;
    } catch (err: any) {
      if (err.name === 'EsedreAuthorizationError' || err.message?.includes('outside this workspace\'s authorized scope') || err.message?.includes('Access Denied')) {
        sendJson(res, 403, { error: err.message, projectCode: err.projectCode });
        return true;
      }
      if (err.name === 'EsedreConflictError') {
        sendJson(res, 409, {
          error: err.message,
          code: 'CONFLICT',
          ticketId: err.ticketId,
          currentHash: err.currentHash,
          lastHash: err.lastHash,
        });
        return true;
      }
      if (err.name === 'EsedreLeaseConflictError') {
        sendJson(res, 409, { error: err.message, ticketKey: err.ticketKey, activeLease: err.activeLease });
        return true;
      }
      if (err.name === 'EsedreVersionError') {
        sendJson(res, 409, {
          error: err.message,
          projectCode: err.projectCode,
          currentSchemaVersion: err.currentSchemaVersion,
          requiredSchemaVersion: err.requiredSchemaVersion,
          reason: err.reason,
          featureName: err.featureName,
        });
        return true;
      }
      console.error('[Esedre API Error]:', err);
      sendJson(res, 500, { error: err.message });
      return true;
    }
  };
}

export function startApiServer(
  port: number,
  storage: StorageAdapter,
  workspaceRoot: string,
  options?: { fallbackToEphemeral?: boolean }
): http.Server {
  const handler = createApiHandler(storage, workspaceRoot);

  const server = http.createServer(async (req, res) => {
    const handled = await handler(req, res);
    if (!handled && !res.headersSent) {
      sendJson(res, 404, { error: `Endpoint not found: ${req.url}` });
    }
  });

  let prewarmTimer: ReturnType<typeof setTimeout> | null = null;
  let initializedListeners = false;
  let retriedEphemeral = false;

  server.on('listening', () => {
    if (initializedListeners) return;
    initializedListeners = true;
    globalGitSyncCoordinator.startDaemonBackgroundLoop(() => readGlobalConfig());

    // Asynchronously pre-warm storage and summary/full API caches on startup
    prewarmTimer = setTimeout(async () => {
      prewarmTimer = null;
      if (!server.listening) return;
      try {
        if (storage.prewarmCache) {
          await storage.prewarmCache({ chunkSize: 8 });
        } else {
          await storage.listTickets({});
        }
        if (!server.listening) return;
        await buildPlanningAllPayload(storage, '*', true);
      } catch {
        // Ignore errors if workspace directory is torn down during server startup/teardown
      }
    }, 250);
    if (typeof prewarmTimer.unref === 'function') {
      prewarmTimer.unref();
    }
  });

  server.on('close', () => {
    globalGitSyncCoordinator.stopDaemonBackgroundLoop();
    if (prewarmTimer) {
      clearTimeout(prewarmTimer);
      prewarmTimer = null;
    }
    if (storage.closeWatchers) {
      storage.closeWatchers();
    }
  });

  server.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE' && options?.fallbackToEphemeral && port !== 0 && !retriedEphemeral) {
      retriedEphemeral = true;
      server.listen(0, '127.0.0.1');
      return;
    }
    if (err.code === 'EADDRINUSE') {
      console.error(`\x1b[31mError: Internal API port ${port} is already in use.\x1b[0m`);
    } else {
      console.error(`\x1b[31mAPI Server Error: ${err.message}\x1b[0m`);
    }
  });

  const initialPort = port >= 0 && port <= 65535 ? port : 0;
  server.listen(initialPort, '127.0.0.1');

  return server;
}
