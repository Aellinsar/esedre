import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { StorageAdapter, CreateTicketInput } from '../storage/adapter.js';
import { EsedreTicket, TicketDetail, TicketLease, TicketType, TicketCategory, TicketStatus, TicketPriority, ProjectDescriptor, EsedreConflictError, EsedreLeaseConflictError, CURRENT_ESEDRE_VERSION, isTerminalTicketStatus } from '../types.js';
import { EsedreVersionError } from '../migrations/index.js';
import { resolveWorkerIdentity, isPathInside, isWorkspaceOrGitDir } from '../utils/identity.js';
import { attachMilestoneProgress, generateProjectSnapshot, getConflictingWorkspaceProjectCode, ProjectSnapshot } from '../snapshot.js';
import { findEsedreConfig, readGlobalConfig, expandHome, EsedreConfig, resolveRemoteHost, isSelfContainedLocalWorkspace, isProjectAuthorized } from '../config.js';
import { SecurityFilter } from '../securityFilter.js';
import { HttpStorageAdapter } from '../storage/http.js';
import { FilesystemStorageAdapter } from '../storage/filesystem.js';
import { readActiveMcpContext } from './antigravityHook.js';

export interface EsedreMcpServerOptions {
  workspaceRoot?: string;
  projectCode?: string;
  config?: EsedreConfig | null;
  useGlobalContextBridge?: boolean;
  isHotDelegate?: boolean;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string | null;
  method: string;
  params?: any;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: any;
  error?: {
    code: number;
    message: string;
    data?: any;
  };
}

export class EsedreMcpServer {
  private baseStorage: StorageAdapter;
  private rawStorage: StorageAdapter;
  private storage: StorageAdapter;
  private options: EsedreMcpServerOptions;
  private activeWorkspaceRoot?: string;
  private activeWorkspacePaths?: string[];
  private activeProjectCode?: string;
  private activeConfig?: EsedreConfig | null;
  private requestQueue: Promise<void> = Promise.resolve();
  private snapshotLocks = new Map<string, Promise<void>>();
  private bundlePath?: string;
  private loadedBundleMtimeMs = 0;
  private hotDelegate: { mtimeMs: number; server: any } | null = null;
  private fsAdapterCache = new Map<string, FilesystemStorageAdapter>();
  private prewarmTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(storage: StorageAdapter, options: EsedreMcpServerOptions = {}) {
    this.baseStorage = storage;
    this.rawStorage = (storage as any).getTargetStorage ? (storage as any).getTargetStorage() : storage;
    this.storage = storage;
    this.options = options;
    this.activeWorkspaceRoot = options.workspaceRoot;
    this.activeProjectCode = options.projectCode || options.config?.projectCode;
    this.activeConfig = options.config;
    if (!options.isHotDelegate && process.argv[1] && process.argv[1].endsWith('esedre.mjs')) {
      try {
        const resolved = path.resolve(process.argv[1]);
        if (fs.existsSync(resolved)) {
          this.bundlePath = resolved;
          this.loadedBundleMtimeMs = fs.statSync(resolved).mtimeMs;
        }
      } catch {}
    }
  }

  private applyRequestContext(): void {
    this.storage = this.baseStorage;
    this.activeWorkspaceRoot = this.options.workspaceRoot;
    this.activeWorkspacePaths = undefined;
    this.activeProjectCode = this.options.projectCode || this.options.config?.projectCode;
    this.activeConfig = this.options.config;

    if (this.options.useGlobalContextBridge) {
      const ctx = readActiveMcpContext();
      if (ctx) {
        this.activeWorkspaceRoot = ctx.workspaceRoot || this.activeWorkspaceRoot;
        this.activeWorkspacePaths = ctx.workspacePaths;
        this.activeProjectCode = ctx.projectCode || this.activeProjectCode;
        const effectiveRoot = this.activeWorkspaceRoot || process.cwd();
        const ctxDiscovered =
          ctx.workspaceRoot && fs.existsSync(ctx.workspaceRoot)
            ? findEsedreConfig(ctx.workspaceRoot, { fallbackToGlobal: true })
            : null;
        this.activeConfig = {
          ...(this.options.config || {}),
          ...(ctxDiscovered?.config || {}),
          ...(ctx.projectCode ? { projectCode: ctx.projectCode } : {}),
          ...(ctx.allowedProjects ? { allowedProjects: ctx.allowedProjects } : {}),
        };
        const remoteHost = resolveRemoteHost(
          {
            workspaceRoot: effectiveRoot,
            configPath: ctxDiscovered?.configPath || null,
            config: this.activeConfig,
          },
          { projectCode: this.activeProjectCode }
        );
        let targetRaw = this.rawStorage;
        if (remoteHost) {
          targetRaw = new HttpStorageAdapter({
            host: remoteHost,
            workspaceRoot: effectiveRoot,
            config: this.activeConfig,
          });
        } else if (
          this.rawStorage instanceof HttpStorageAdapter ||
          isSelfContainedLocalWorkspace(
            effectiveRoot,
            ctxDiscovered?.localConfig || null
          )
        ) {
          const cacheKey = `${path.resolve(effectiveRoot).toLowerCase()}::${this.activeConfig?.projectCode || ''}::${JSON.stringify(this.activeConfig?.dataDir || '')}::${JSON.stringify(this.activeConfig?.projects || {})}`;
          let cachedFs = this.fsAdapterCache.get(cacheKey);
          if (!cachedFs) {
            cachedFs = new FilesystemStorageAdapter(effectiveRoot, this.activeConfig);
            this.fsAdapterCache.set(cacheKey, cachedFs);
          } else {
            cachedFs.ensureFreshConfig();
          }
          targetRaw = cachedFs;
        }
        this.storage = new SecurityFilter(targetRaw, this.activeConfig);
      }
    }
  }

  private sanitizeMcpLease(
    lease?: TicketLease | null
  ): Omit<TicketLease, 'worktree' | 'preClaimSha1' | 'claimRevision'> | undefined {
    if (!lease) return undefined;
    const {
      worktree: _worktree,
      preClaimSha1: _preClaimSha1,
      claimRevision: _claimRevision,
      ...clean
    } = lease;
    return clean;
  }

  public start(): void {
    const rl = readline.createInterface({
      input: process.stdin,
      terminal: false,
    });

    // Write diagnostic info strictly to stderr to prevent stdio stream corruption
    process.stderr.write('[Esedre MCP Server] Initialized. Awaiting JSON-RPC messages on stdin...\n');

    if (typeof this.rawStorage.prewarmCache === 'function') {
      this.prewarmTimer = setTimeout(() => {
        this.prewarmTimer = null;
        try {
          Promise.resolve(this.rawStorage.prewarmCache?.({ chunkSize: 20 })).catch(() => {});
        } catch {}
      }, 100);
      if (typeof this.prewarmTimer.unref === 'function') {
        this.prewarmTimer.unref();
      }
    }

    let writeQueue: Promise<void> = Promise.resolve();

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      writeQueue = writeQueue.then(async () => {
        try {
          const req: JsonRpcRequest = JSON.parse(trimmed);
          const res = await this.handleRequest(req);
          if (res && req.id !== undefined && req.id !== null) {
            process.stdout.write(JSON.stringify(res) + '\n');
          }
        } catch (err: any) {
          process.stderr.write(`[Esedre MCP Error] Failed to parse or process line: ${err.message}\n`);
          const errorRes: JsonRpcResponse = {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: ' + err.message },
          };
          process.stdout.write(JSON.stringify(errorRes) + '\n');
        }
      }).catch((err: any) => {
        process.stderr.write(`[Esedre MCP Error] Unexpected queue error: ${err.message}\n`);
      });
    });

    rl.on('close', () => {
      if (this.prewarmTimer) {
        clearTimeout(this.prewarmTimer);
        this.prewarmTimer = null;
      }
      if (typeof this.rawStorage.closeWatchers === 'function') {
        try { this.rawStorage.closeWatchers(); } catch {}
      }
      for (const adapter of this.fsAdapterCache.values()) {
        try { adapter.closeWatchers(); } catch {}
      }
      process.stderr.write('[Esedre MCP Server] Stdio closed. Exiting.\n');
      process.exit(0);
    });
  }

  public async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const run = async (): Promise<JsonRpcResponse | null> => {
      if (!this.options.isHotDelegate && this.bundlePath) {
        try {
          if (fs.existsSync(this.bundlePath)) {
            const currentMtimeMs = fs.statSync(this.bundlePath).mtimeMs;
            if (currentMtimeMs > this.loadedBundleMtimeMs) {
              if (!this.hotDelegate || this.hotDelegate.mtimeMs < currentMtimeMs) {
                const hotUrl = `${pathToFileURL(this.bundlePath).href}?hotReload=${Math.floor(currentMtimeMs)}`;
                const mod = await import(hotUrl);
                if (typeof mod.createHotMcpDelegate === 'function') {
                  this.hotDelegate = {
                    mtimeMs: currentMtimeMs,
                    server: mod.createHotMcpDelegate(this.options),
                  };
                  process.stderr.write(`[Esedre MCP] Hot-reloaded updated bundle from disk\n`);
                }
              }
              if (this.hotDelegate?.server) {
                return await this.hotDelegate.server.handleRequest(req);
              }
            }
          }
        } catch {}
      }
      return this.dispatchRequest(req);
    };
    const resPromise = this.requestQueue.then(run, run);
    this.requestQueue = resPromise.then(() => {}, () => {});
    return resPromise;
  }

  private async dispatchRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = req.id ?? null;
    this.applyRequestContext();

    switch (req.method) {
      case 'initialize': {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: 'esedre',
              version: CURRENT_ESEDRE_VERSION,
            },
          },
        };
      }

      case 'notifications/initialized': {
        return null;
      }

      case 'ping': {
        return {
          jsonrpc: '2.0',
          id,
          result: {},
        };
      }

      case 'tools/list': {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: this.getToolDefinitions(),
          },
        };
      }

      case 'tools/call': {
        const toolName = req.params?.name;
        const args = req.params?.arguments || {};
        try {
          const content = await this.executeTool(toolName, args);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: typeof content === 'string' ? content : JSON.stringify(content, null, 2),
                },
              ],
            },
          };
        } catch (err: any) {
          if (err instanceof EsedreConflictError || err.name === 'EsedreConflictError') {
            return {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32000,
                message: err.message,
                data: {
                  ticketId: err.ticketId,
                  currentHash: err.currentHash,
                  lastHash: err.lastHash,
                },
              },
            };
          }
          if (err instanceof EsedreLeaseConflictError || err.name === 'EsedreLeaseConflictError') {
            return {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32001,
                message: err.message,
                data: {
                  ticketKey: err.ticketKey,
                  activeLease: this.sanitizeMcpLease(err.activeLease),
                },
              },
            };
          }
          if (err instanceof EsedreVersionError || err.name === 'EsedreVersionError') {
            return {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32002,
                message: err.message,
                data: {
                  projectCode: err.projectCode,
                  currentSchemaVersion: err.currentSchemaVersion,
                  requiredSchemaVersion: err.requiredSchemaVersion,
                  reason: err.reason,
                  featureName: err.featureName,
                },
              },
            };
          }
          if (err && typeof err.code === 'number' && err.code === -32602) {
            return {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32602,
                message: `Error executing ${toolName}: ${err.message}`,
              },
            };
          }
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32603,
              message: `Error executing ${toolName}: ${err.message}`,
            },
          };
        }
      }

      case 'resources/list': {
        const tickets = await this.storage.listTickets();
        const resources = tickets.map((t) => ({
          uri: `esedre://tickets/${t.meta.id}`,
          name: `Ticket #${t.meta.id}: ${t.meta.title}`,
          description: `[${t.projectDescriptor?.code || t.meta.project || 'UNASSIGNED'}] ${t.meta.type || (t.meta as any).category} : ${t.meta.status}`,
          mimeType: 'text/markdown',
        }));

        return {
          jsonrpc: '2.0',
          id,
          result: { resources },
        };
      }

      case 'resources/read': {
        const uri = req.params?.uri as string;
        if (!uri) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Resource URI is required' },
          };
        }

        try {
          const match = uri.match(/^esedre:\/\/tickets\/([a-zA-Z0-9_-]+)$/);
          if (match) {
            const ticketId = match[1];
            const ticket = await this.storage.getTicket(ticketId);
            if (!ticket) {
              return {
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: `Ticket #${ticketId} not found` },
              };
            }

            const markdown = ticket.detail?.raw || `# Ticket #${ticket.meta.id}: ${ticket.meta.title}\n\nStatus: ${ticket.meta.status}`;
            return {
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  {
                    uri,
                    mimeType: 'text/markdown',
                    text: markdown,
                  },
                ],
              },
            };
          }
        } catch (err: any) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: err.message },
          };
        }

        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unsupported URI scheme: ${uri}` },
        };
      }

      default: {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32601,
            message: `Method not found: ${req.method}`,
          },
        };
      }
    }
  }

  private parseTicketId(val: any, paramName = 'Ticket ID', project?: string): string | number {
    if (val === undefined || val === null || val === '') {
      throw new Error(`${paramName} is required`);
    }
    const rawProject =
      typeof project === 'string' && project.trim()
        ? project.trim()
        : this.activeProjectCode || this.options.projectCode || this.activeConfig?.projectCode || this.options.config?.projectCode;
    const cleanProject =
      typeof rawProject === 'string' && rawProject.trim() && rawProject.trim().toLowerCase() !== 'all'
        ? rawProject.trim()
        : undefined;
    if (typeof val === 'number') {
      return cleanProject ? `${cleanProject}-${val}` : val;
    }
    const str = String(val).trim();
    if (!str || str === 'undefined' || str === 'null') {
      throw new Error(`${paramName} is required`);
    }
    const withoutHash = str.replace(/^#/, '');
    if (/^\d+$/.test(withoutHash)) {
      const num = parseInt(withoutHash, 10);
      return cleanProject ? `${cleanProject}-${num}` : num;
    }
    return withoutHash;
  }

  private async resolveTargetDirsForProject(projectCode: string): Promise<string[]> {
    const targetDirs: string[] = [];
    const normalizedCode = projectCode.trim().toLowerCase();

    // 1. Resolve active workspace root
    let activeWorkspaceRoot = this.activeWorkspaceRoot || this.options.workspaceRoot;
    let activeConfig = this.activeConfig || this.options.config;

    if (!activeWorkspaceRoot && this.storage.getWorkspaceRoot) {
      activeWorkspaceRoot = this.storage.getWorkspaceRoot();
    }

    if (!activeWorkspaceRoot) {
      try {
        const discovered = findEsedreConfig(process.cwd(), { fallbackToGlobal: true });
        activeWorkspaceRoot = discovered.workspaceRoot;
        activeConfig = activeConfig || discovered.config;
      } catch {}
    }

    if (!activeWorkspaceRoot) {
      activeWorkspaceRoot = process.cwd();
    }

    // Determine if active workspace corresponds to this projectCode
    let matchesActive = false;
    const configuredProjectCode = this.activeProjectCode || this.options.projectCode || activeConfig?.projectCode;

    if (configuredProjectCode) {
      if (configuredProjectCode.trim().toLowerCase() === normalizedCode) {
        matchesActive = true;
      }
    } else if (!getConflictingWorkspaceProjectCode(activeWorkspaceRoot, projectCode)) {
      // No explicit projectCode configured for this workspace.
      // Check if an existing snapshot in this workspace is for this project
      const activeSnapshotPath = path.join(activeWorkspaceRoot, '.esedre', 'snapshot.json');
      if (fs.existsSync(activeSnapshotPath)) {
        try {
          const raw = JSON.parse(fs.readFileSync(activeSnapshotPath, 'utf-8'));
          if (raw.projectCode && raw.projectCode.trim().toLowerCase() === normalizedCode) {
            matchesActive = true;
          }
        } catch {}
      } else {
        // If no snapshot exists yet, check if workspace has .esedre or is an initialized project repo
        const hasEsedreDir = fs.existsSync(path.join(activeWorkspaceRoot, '.esedre'));
        if (hasEsedreDir) {
          try {
            const projects = await this.storage.getProjects();
            if (projects.length === 1 && projects[0].code.trim().toLowerCase() === normalizedCode) {
              matchesActive = true;
            }
          } catch {}
        }
      }
    }

    // 1a. Active workspace root match
    if (matchesActive) {
      targetDirs.push(activeWorkspaceRoot);
    }

    // 1b. Check all workspace paths in multi-root active MCP context
    if (Array.isArray(this.activeWorkspacePaths)) {
      for (const wsPath of this.activeWorkspacePaths) {
        if (!wsPath || typeof wsPath !== 'string' || !fs.existsSync(wsPath)) continue;
        try {
          const disc = findEsedreConfig(wsPath, { fallbackToGlobal: false });
          const wsConfiguredCode = disc.config?.projectCode?.trim();
          if (wsConfiguredCode) {
            if (wsConfiguredCode.toLowerCase() === normalizedCode) {
              targetDirs.push(path.resolve(wsPath));
            }
            continue;
          }
          const snapPath = path.join(wsPath, '.esedre', 'snapshot.json');
          if (fs.existsSync(snapPath)) {
            const rawSnap = JSON.parse(fs.readFileSync(snapPath, 'utf-8'));
            if (rawSnap?.projectCode && String(rawSnap.projectCode).trim().toLowerCase() === normalizedCode) {
              targetDirs.push(path.resolve(wsPath));
            }
          }
        } catch {}
      }
    }

    // 1c. Check rawStorage resolved project locations for in-repo / federated roots
    if ((this.rawStorage as any)?.resolveProjectLocations) {
      try {
        const locs = (this.rawStorage as any).resolveProjectLocations();
        if (Array.isArray(locs)) {
          for (const loc of locs) {
            if (loc?.project?.code?.trim().toLowerCase() === normalizedCode) {
              if (loc.projectDir && fs.existsSync(loc.projectDir)) {
                targetDirs.push(path.resolve(loc.projectDir));
              } else if (loc.sourceType === 'in-repo' || loc.sourceType === 'federated') {
                const parentDir = path.dirname(loc.ticketsDir);
                const repoRoot = path.basename(parentDir) === '.esedre' ? path.dirname(parentDir) : parentDir;
                if (repoRoot && fs.existsSync(repoRoot)) {
                  targetDirs.push(path.resolve(repoRoot));
                }
              }
            }
          }
        }
      } catch {}
    } else {
      if (matchesActive) targetDirs.push(activeWorkspaceRoot);
    }

    // 2. Check storage-resolved project repo root and activeConfig.projects
    if (this.storage.getProjectRepoRoot) {
      try {
        const repoRoot = this.storage.getProjectRepoRoot(projectCode);
        if (repoRoot && fs.existsSync(repoRoot)) {
          targetDirs.push(path.resolve(repoRoot));
        }
      } catch {}
    }

    if (activeConfig?.projects) {
      for (const [codeKey, repoPath] of Object.entries(activeConfig.projects)) {
        if (codeKey.trim().toLowerCase() === normalizedCode && typeof repoPath === 'string') {
          const resolvedPath = path.resolve(activeWorkspaceRoot, expandHome(repoPath));
          if (fs.existsSync(resolvedPath)) {
            targetDirs.push(resolvedPath);
          }
        }
      }
    }

    // 3. Check globally registered project repos in ~/.esedre/config.json
    try {
      const globalConfig = readGlobalConfig();
      if (globalConfig?.projects) {
        for (const [codeKey, repoPath] of Object.entries(globalConfig.projects)) {
          if (codeKey.trim().toLowerCase() === normalizedCode && typeof repoPath === 'string') {
            const resolvedPath = path.resolve(expandHome(repoPath));
            if (fs.existsSync(resolvedPath)) {
              targetDirs.push(resolvedPath);
            }
          }
        }
      }
    } catch {}

    // Deduplicate normalized directories
    const uniqueDirs: string[] = [];
    const seen = new Set<string>();
    for (const dir of targetDirs) {
      const normalizedDir = path.resolve(dir).toLowerCase();
      if (!seen.has(normalizedDir)) {
        seen.add(normalizedDir);
        uniqueDirs.push(path.resolve(dir));
      }
    }

    return uniqueDirs;
  }

  private async resolveProjectRepoRoot(projectCode: string): Promise<string | undefined> {
    if (!projectCode) return undefined;
    if (this.storage.getProjectRepoRoot) {
      try {
        const root = this.storage.getProjectRepoRoot(projectCode);
        if (root && fs.existsSync(root)) {
          return root;
        }
      } catch {}
    }
    const dirs = await this.resolveTargetDirsForProject(projectCode);
    if (dirs.length > 0 && fs.existsSync(dirs[0])) {
      return dirs[0];
    }
    return undefined;
  }

  private getEffectiveAllowedProjects(): string[] | undefined {
    const storageCfg = (this.storage as any)?.getConfig?.();
    if (storageCfg && Array.isArray(storageCfg.allowedProjects)) {
      return storageCfg.allowedProjects;
    }
    return this.activeConfig?.allowedProjects ?? this.options.config?.allowedProjects;
  }

  private async refreshProjectSnapshots(
    projectCodes: (string | undefined | null)[],
    options?: { includePlans?: boolean }
  ): Promise<{ snapshotRefreshed: boolean; refreshedCount: number; refreshedProjects: string[] }> {
    const rawCodes = projectCodes.filter((c): c is string => Boolean(c && typeof c === 'string' && c.trim().length > 0));
    if (rawCodes.length === 0) {
      return { snapshotRefreshed: false, refreshedCount: 0, refreshedProjects: [] };
    }

    const activeAllowed = this.getEffectiveAllowedProjects();
    let visibleProjects: ProjectDescriptor[] = [];
    try {
      visibleProjects = await this.storage.getProjects();
    } catch {
      visibleProjects = [];
    }
    const authorizedMap = new Map<string, string>();
    for (const p of visibleProjects) {
      if (p?.code) {
        authorizedMap.set(p.code.trim().toLowerCase(), p.code.trim());
      }
    }

    // Deduplicate project codes (case-insensitive) and filter strictly to authorized scope
    const uniqueCodes: string[] = [];
    const seenCodes = new Set<string>();
    for (const code of rawCodes) {
      const trimmed = code.trim();
      const lower = trimmed.toLowerCase();
      if (seenCodes.has(lower)) continue;
      if (!isProjectAuthorized(trimmed, activeAllowed)) {
        continue;
      }
      const canonical =
        authorizedMap.get(lower) || (visibleProjects.length === 0 ? trimmed : undefined);
      if (!canonical) {
        continue;
      }
      seenCodes.add(lower);
      uniqueCodes.push(canonical);
    }

    if (uniqueCodes.length === 0) {
      return { snapshotRefreshed: false, refreshedCount: 0, refreshedProjects: [] };
    }

    let refreshedCount = 0;
    const refreshedProjects: string[] = [];

    for (const code of uniqueCodes) {
      try {
        const targetDirs = await this.resolveTargetDirsForProject(code);
        let wroteForProject = false;
        for (const targetDir of targetDirs) {
          if (getConflictingWorkspaceProjectCode(targetDir, code)) {
            continue;
          }
          const lockKey = path.resolve(targetDir).toLowerCase();
          const currentLock = this.snapshotLocks.get(lockKey) || Promise.resolve();
          let wroteTarget = false;
          const nextLock = currentLock.then(async () => {
            try {
              await generateProjectSnapshot(this.storage, code, targetDir, {
                includePlans: options?.includePlans,
              });
              wroteTarget = true;
              process.stderr.write(`[Esedre MCP] Refreshed snapshot for project '${code}'\n`);
            } catch (err: any) {
              const safeReason = String(err?.message || err?.code || 'write error').replace(
                /,\s*(?:open|stat|mkdir|rename|unlink|scandir)\s+'[^']*'(?:\s*->\s*'[^']*')?/gi,
                ''
              );
              process.stderr.write(`[Esedre MCP] Failed to refresh snapshot for project '${code}': ${safeReason}\n`);
            }
          }).catch(() => {});
          this.snapshotLocks.set(lockKey, nextLock);
          await nextLock;
          if (wroteTarget) {
            refreshedCount++;
            wroteForProject = true;
          }
        }
        if (wroteForProject) {
          refreshedProjects.push(code);
        }
      } catch (err: any) {
        process.stderr.write(`[Esedre MCP] Error resolving target directories for project '${code}': ${err.message}\n`);
      }
    }

    return {
      snapshotRefreshed: refreshedCount > 0,
      refreshedCount,
      refreshedProjects,
    };
  }

  private async executeSingleProjectSnapshot(
    projectCode: string,
    includePlans: boolean
  ): Promise<{
    success: boolean;
    version: string;
    projectCode: string;
    path: string | null;
    writtenToDisk: boolean;
    refreshedCount: number;
    totalTickets: number;
    lastTicketId: number;
    activeLeasesCount: number;
    milestonesCount: number;
    includePlans: boolean;
    generatedAt: string;
  }> {
    // Enforce SecurityFilter allow-list check first (throws EsedreAuthorizationError when unauthorized)
    await this.storage.listTickets({ project: projectCode });

    const visibleProjects = await this.storage.getProjects();
    const matched = visibleProjects.find((p) => p.code.toLowerCase() === projectCode.toLowerCase());
    if (visibleProjects.length > 0 && !matched) {
      throw new Error(`Project '${projectCode}' not found`);
    }
    const canonicalCode = matched?.code || projectCode;

    const rawTargetDirs = await this.resolveTargetDirsForProject(canonicalCode);
    const validTargetDirs = rawTargetDirs.filter((d) => !getConflictingWorkspaceProjectCode(d, canonicalCode));

    if (validTargetDirs.length === 0) {
      const fallbackDir = this.activeWorkspaceRoot || this.options.workspaceRoot || process.cwd();
      const memSnapshot = await generateProjectSnapshot(this.storage, canonicalCode, fallbackDir, {
        includePlans,
        skipDiskWrite: true,
      });
      return {
        success: true,
        version: memSnapshot.version,
        projectCode: memSnapshot.projectCode,
        path: null,
        writtenToDisk: false,
        refreshedCount: 0,
        totalTickets: memSnapshot.totalTickets,
        lastTicketId: memSnapshot.lastTicketId,
        activeLeasesCount: memSnapshot.activeLeases?.length ?? 0,
        milestonesCount: memSnapshot.milestones?.length ?? 0,
        includePlans,
        generatedAt: memSnapshot.generatedAt,
      };
    }

    let firstSnapshot: ProjectSnapshot | undefined;
    let refreshedCount = 0;
    let lastErrorReason = '';

    for (const targetDir of validTargetDirs) {
      const lockKey = path.resolve(targetDir).toLowerCase();
      const currentLock = this.snapshotLocks.get(lockKey) || Promise.resolve();
      let snapOut: ProjectSnapshot | undefined;
      let errReason = '';
      const nextLock = currentLock
        .then(async () => {
          try {
            snapOut = await generateProjectSnapshot(this.storage, canonicalCode, targetDir, { includePlans });
            process.stderr.write(`[Esedre MCP] Refreshed snapshot for project '${canonicalCode}'\n`);
          } catch (err: any) {
            errReason = String(err?.message || err?.code || 'write error').replace(
              /,\s*(?:open|stat|mkdir|rename|unlink|scandir)\s+'[^']*'(?:\s*->\s*'[^']*')?/gi,
              ''
            );
            process.stderr.write(`[Esedre MCP] Failed to refresh snapshot for project '${canonicalCode}': ${errReason}\n`);
          }
        })
        .catch(() => {});
      this.snapshotLocks.set(lockKey, nextLock);
      await nextLock;
      if (snapOut) {
        if (!firstSnapshot) firstSnapshot = snapOut;
        refreshedCount++;
      } else if (errReason) {
        lastErrorReason = errReason;
      }
    }

    if (!firstSnapshot) {
      throw new Error(`Failed to write snapshot for project '${canonicalCode}': ${lastErrorReason || 'write error'}`);
    }

    return {
      success: true,
      version: firstSnapshot.version,
      projectCode: firstSnapshot.projectCode,
      path: '.esedre/snapshot.json',
      writtenToDisk: true,
      refreshedCount,
      totalTickets: firstSnapshot.totalTickets,
      lastTicketId: firstSnapshot.lastTicketId,
      activeLeasesCount: firstSnapshot.activeLeases?.length ?? 0,
      milestonesCount: firstSnapshot.milestones?.length ?? 0,
      includePlans,
      generatedAt: firstSnapshot.generatedAt,
    };
  }

  private async ensureProjectSnapshotsIfMissing(projectCodes: (string | undefined | null)[]): Promise<void> {
    const fallbackProject =
      this.activeProjectCode ||
      this.options.projectCode ||
      this.activeConfig?.projectCode ||
      this.options.config?.projectCode;
    const rawCodes = [
      ...projectCodes,
      ...(fallbackProject && fallbackProject.toLowerCase() !== 'all' ? [fallbackProject] : []),
    ].filter((c): c is string =>
      Boolean(c && typeof c === 'string' && c.trim().length > 0 && c.trim().toLowerCase() !== 'all')
    );

    if (rawCodes.length === 0) return;

    const activeAllowed = this.getEffectiveAllowedProjects();
    const uniqueCodes: string[] = [];
    const seenCodes = new Set<string>();
    for (const code of rawCodes) {
      const trimmed = code.trim();
      const lower = trimmed.toLowerCase();
      if (!seenCodes.has(lower) && isProjectAuthorized(trimmed, activeAllowed)) {
        seenCodes.add(lower);
        uniqueCodes.push(trimmed);
      }
    }

    for (const code of uniqueCodes) {
      try {
        const targetDirs = await this.resolveTargetDirsForProject(code);
        for (const targetDir of targetDirs) {
          const esedreDir = path.join(targetDir, '.esedre');
          const snapshotPath = path.join(esedreDir, 'snapshot.json');
          if (fs.existsSync(snapshotPath)) continue;

          const hasEsedreFootprint =
            fs.existsSync(path.join(esedreDir, 'esedre.json')) ||
            fs.existsSync(path.join(targetDir, 'esedre.json')) ||
            fs.existsSync(esedreDir);
          if (!hasEsedreFootprint) continue;

          const lockKey = path.resolve(targetDir).toLowerCase();
          const currentLock = this.snapshotLocks.get(lockKey) || Promise.resolve();
          const nextLock = currentLock
            .then(async () => {
              if (fs.existsSync(snapshotPath)) return;
              try {
                await generateProjectSnapshot(this.storage, code, targetDir);
                process.stderr.write(`[Esedre MCP] Hydrated missing snapshot for project '${code}'\n`);
              } catch {}
            })
            .catch(() => {});
          this.snapshotLocks.set(lockKey, nextLock);
          await nextLock;
        }
      } catch {}
    }
  }

  private getToolDefinitions(): any[] {
    return [
      {
        name: 'esedre_list_tickets',
        description: 'List roadmap tickets with optional project code, status, type, category, or search query. Includes Completed and Rejected tickets by default (even with search); pass includeCompleted: false or status: "active" to filter to open work.',
        inputSchema: {
          type: 'object',
          properties: {
            project: { type: 'string', description: 'Project code (e.g. CORE, WEB, DOCS) or "all" across authorized projects' },
            status: { type: 'string', enum: ['Planned', 'In Development', 'Completed', 'Rejected', 'active', 'open', 'closed'], description: 'Ticket status ("active"/"open" matches Planned + In Development; "closed" matches Completed + Rejected)' },
            type: { type: 'string', enum: ['Feature', 'Platform', 'Tools', 'Idea', 'Bug'], description: 'Ticket type' },
            category: { type: 'string', enum: ['Feature', 'Platform', 'Tools', 'Idea', 'Bug'], description: 'Ticket category (legacy alias for type)' },
            priority: { type: 'string', enum: ['Critical', 'High', 'Medium', 'Low', 'none'], description: 'Ticket priority filter' },
            milestone: { type: 'string', description: 'Filter tickets by milestone name or ID ("none" for unassigned)' },
            release: { type: 'string', description: 'Filter tickets by release version tag (e.g. "v8.3.0" or "8.3.0", interchangeable), "unreleased" (Completed tickets without a release), "none" (any status without a release), or "released" / "any"' },
            featureFlag: { type: 'string', description: 'Filter tickets by feature flag ("none" for unflagged)' },
            search: { type: 'string', description: 'Case-insensitive substring search across title, ID/key, summary, breakdown, technical details, release, feature flags, branch, commits, and PRs' },
            isBlocked: { type: 'boolean', description: 'Filter tickets blocked by uncompleted tickets' },
            linkedTo: { type: 'string', description: 'Filter tickets linked to a specific ticket ID or key' },
            leased: { type: 'boolean', description: 'Filter tickets by active lease presence (true = leased, false = unleased)' },
            leasedBy: { type: 'string', description: 'Filter tickets leased by a specific holder identity' },
            includePlan: { type: 'boolean', description: 'When true, includes implementation plan markdown (planMarkdown) for each ticket' },
            compact: { type: 'boolean', description: 'When true, returns compact index records omitting summaries and hydrated link arrays (default: false for active tickets, true for terminal tickets)' },
            includeCompleted: { type: 'boolean', description: 'When false, omits Completed and Rejected tickets (default: true, including when search is specified)' },
          },
        },
      },
      {
        name: 'esedre_get_ticket',
        description: 'Retrieve full details for a ticket including metadata, summary, feature breakdown, open decisions, comments, links, lease, hasPlan, and sha1. Omits planMarkdown by default (pass includePlan: true or call esedre_get_plan to read the implementation plan).',
        inputSchema: {
          type: 'object',
          properties: {
            ticketId: { type: ['number', 'integer', 'string'], description: 'Numeric ticket ID (e.g. 12, 101) or compound key (e.g. Core-12)' },
            id: { type: ['number', 'integer', 'string'], description: 'Alias for ticketId: numeric ticket ID or compound key' },
            project: { type: 'string', description: 'Optional project code when numeric ticketId is used' },
            includePlan: { type: 'boolean', description: 'When true, includes implementation plan markdown (planMarkdown) inline (default: false; use includePlan: true or esedre_get_plan when reading plans).' },
            includeRaw: { type: 'boolean', description: 'When true, includes raw unparsed markdown in ticket.detail.raw (default: false). When omitted or false, detail.hasUnparsedMarkdown is set to true if code blocks or tables were omitted from parsed arrays.' },
          },
        },
      },
      {
        name: 'esedre_get_plan',
        description: 'Retrieve the active implementation plan markdown for a ticket.',
        inputSchema: {
          type: 'object',
          properties: {
            ticketId: { type: ['number', 'integer', 'string'], description: 'Numeric ticket ID or compound key' },
            id: { type: ['number', 'integer', 'string'], description: 'Alias for ticketId: numeric ticket ID or compound key' },
            project: { type: 'string', description: 'Optional project code when numeric ticketId is used' },
          },
        },
      },
      {
        name: 'esedre_save_plan',
        description: 'Save or update the implementation plan markdown for a ticket.',
        inputSchema: {
          type: 'object',
          properties: {
            ticketId: { type: ['number', 'integer', 'string'], description: 'Numeric ticket ID or compound key' },
            id: { type: ['number', 'integer', 'string'], description: 'Alias for ticketId: numeric ticket ID or compound key' },
            project: { type: 'string', description: 'Optional project code when numeric ticketId is used' },
            planMarkdown: { type: 'string', description: 'Implementation plan markdown content' },
            plan: { type: 'string', description: 'Alias for planMarkdown: Implementation plan markdown content' },
            content: { type: 'string', description: 'Alias for planMarkdown: Implementation plan markdown content' },
            text: { type: 'string', description: 'Alias for planMarkdown: Implementation plan markdown content' },
            lastHash: { type: 'string', description: 'Optimistic concurrency control: last known sha1 hash of the ticket' },
          },
        },
      },
      {
        name: 'esedre_create_ticket',
        description: 'Create one or more roadmap tickets in Esedre with optional implementation plans. Pass title for a single ticket, or pass tickets[] for atomic batch creation with deterministic sequential ID ordering and a single snapshot refresh.',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Ticket title (max 48 characters). Required for single-ticket creation when tickets[] is not provided.' },
            tickets: {
              type: 'array',
              description: 'Optional batch array of ticket objects to create atomically in input order with deterministic sequential IDs and a single snapshot refresh. Top-level project, milestone, featureFlag, type, priority, complexity, effort, status, branch, and author act as defaults for items that omit them.',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string', description: 'Ticket title (max 48 characters)' },
                  project: { type: 'string', description: 'Target project code (defaults to top-level project)' },
                  type: { type: 'string', enum: ['Feature', 'Platform', 'Tools', 'Idea', 'Bug'] },
                  category: { type: 'string', enum: ['Feature', 'Platform', 'Tools', 'Idea', 'Bug'] },
                  priority: { type: 'string', enum: ['Critical', 'High', 'Medium', 'Low'] },
                  complexity: { type: 'string' },
                  effort: { type: 'string' },
                  summary: { type: 'string' },
                  detail: { type: 'string' },
                  detailMarkdown: { type: 'string' },
                  plan: { type: 'string' },
                  planMarkdown: { type: 'string' },
                  milestone: { type: 'string' },
                  release: { type: 'string' },
                  featureFlag: { type: 'string' },
                  status: { type: 'string', enum: ['Planned', 'In Development', 'Completed', 'Rejected'] },
                  inDevelopment: { type: 'boolean' },
                  comment: { type: 'string' },
                  notes: { type: 'string' },
                  branch: { type: 'string' },
                  commit: { type: ['string', 'object'] },
                  commits: { type: 'array', items: { type: ['string', 'object'] } },
                  pr: { type: ['number', 'integer', 'string', 'object'] },
                  prs: { type: 'array', items: { type: ['number', 'integer', 'string', 'object'] } },
                  author: { type: 'string' },
                  links: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        relation: {
                          type: 'string',
                          enum: ['relates-to', 'blocks', 'blocked-by', 'parent-of', 'child-of', 'duplicates', 'duplicated-by'],
                        },
                        targetTicketId: { type: ['number', 'integer', 'string'] },
                        targetId: { type: ['number', 'integer', 'string'] },
                      },
                      required: ['relation'],
                    },
                  },
                },
                required: ['title'],
              },
            },
            project: { type: 'string', description: 'Target project code (e.g. CORE, WEB, DOCS)' },
            type: { type: 'string', enum: ['Feature', 'Platform', 'Tools', 'Idea', 'Bug'], description: 'Ticket type' },
            category: { type: 'string', enum: ['Feature', 'Platform', 'Tools', 'Idea', 'Bug'], description: 'Ticket category' },
            priority: { type: 'string', enum: ['Critical', 'High', 'Medium', 'Low'], description: 'Ticket priority' },
            complexity: { type: 'string', description: 'Complexity (e.g. Low, Medium, High)' },
            effort: { type: 'string', description: 'Estimated effort (e.g. 2.0 - 4.0 hours)' },
            summary: { type: 'string', description: 'Initial feature summary (if detail also includes an explicit ### Summary section, the ### Summary section in detail takes precedence)' },
            detail: { type: 'string', description: 'Initial specification, feature breakdown, or technical detail markdown' },
            plan: { type: 'string', description: 'Initial implementation plan markdown content' },
            planMarkdown: { type: 'string', description: 'Initial implementation plan markdown content (alias for plan)' },
            milestone: { type: 'string', description: 'Assign ticket to milestone' },
            release: { type: 'string', description: 'Optional target or shipped release version tag (e.g. "v8.3.0" or "8.3.0")' },
            featureFlag: { type: 'string', description: 'Optional feature flag name' },
            status: {
              type: 'string',
              enum: ['Planned', 'In Development', 'Completed', 'Rejected'],
              description: 'Initial ticket status (default: "Planned"; pass "Completed" when retro-ticketing already-implemented work to stamp completedAt at revision 1)',
            },
            inDevelopment: { type: 'boolean', description: 'Optional active development flag at creation' },
            comment: { type: 'string', description: 'Optional initial comment or verification note saved atomically at creation (revision 1)' },
            notes: { type: 'string', description: 'Alias for comment: optional initial note saved atomically at creation (revision 1)' },
            branch: { type: 'string', description: 'Optional Git branch name associated with this ticket' },
            commit: {
              type: ['string', 'object'],
              description: 'Optional Git commit SHA (e.g. "c2c8014"), "HEAD", "owner/repo@sha", or full commit URL to attach',
            },
            commits: {
              type: 'array',
              items: { type: ['string', 'object'] },
              description: 'Optional list of Git commits (SHAs, "HEAD", or commit URLs) to attach at creation',
            },
            pr: {
              type: ['number', 'integer', 'string', 'object'],
              description: 'Optional pull request / merge request number (e.g. 42 or "#42"), "owner/repo#42", or PR URL to attach',
            },
            prs: {
              type: 'array',
              items: { type: ['number', 'integer', 'string', 'object'] },
              description: 'Optional list of pull requests / merge requests to attach at creation',
            },
            author: { type: 'string', description: 'Submitting author name' },
            links: {
              type: 'array',
              description: 'Optional initial ticket links to establish atomically at creation (revision 1)',
              items: {
                type: 'object',
                properties: {
                  relation: {
                    type: 'string',
                    enum: ['relates-to', 'blocks', 'blocked-by', 'parent-of', 'child-of', 'duplicates', 'duplicated-by'],
                  },
                  targetTicketId: { type: ['number', 'integer', 'string'] },
                  targetId: { type: ['number', 'integer', 'string'] },
                },
                required: ['relation'],
              },
            },
            includeDetails: { type: 'boolean', description: 'When true, echoes parsed detail and comments in the response (default: false)' },
            includePlan: { type: 'boolean', description: 'When true, echoes implementation plan markdown (planMarkdown) in the response (default: false; hasPlan is always returned)' },
            includeContent: { type: 'boolean', description: 'When true, echoes full detail, comments, and planMarkdown in the response (default: false)' },
            includeRaw: { type: 'boolean', description: 'When true, includes raw unparsed markdown in ticket.detail.raw (default: false)' },
          },
        },
      },
      {
        name: 'esedre_update_ticket',
        description: 'Update one or more existing tickets (status, type, priority, milestone, Git provenance, comment, links, or single-ticket title/summary/detail/plan). Pass ticketId for a single ticket, or pass ticketIds[] to apply shared metadata/provenance updates atomically across multiple tickets with a single snapshot refresh and compact confirmation response.',
        inputSchema: {
          type: 'object',
          properties: {
            ticketId: { type: ['number', 'integer', 'string'], description: 'Numeric ticket ID or compound key (for single-ticket update)' },
            id: { type: ['number', 'integer', 'string'], description: 'Alias for ticketId: numeric ticket ID or compound key' },
            ticketIds: {
              type: 'array',
              items: { type: ['number', 'integer', 'string'] },
              description: 'Batch array of numeric ticket IDs or compound keys to update atomically with shared fields (branch, commit/commits, pr/prs, milestone, status, priority, featureFlag, comment/notes, links) and a single snapshot refresh',
            },
            ids: {
              type: 'array',
              items: { type: ['number', 'integer', 'string'] },
              description: 'Alias for ticketIds: batch array of ticket IDs or compound keys',
            },
            project: { type: 'string', description: 'Optional project code when numeric ticketId or ticketIds are used' },
            status: { type: 'string', enum: ['Planned', 'In Development', 'Completed', 'Rejected'] },
            type: { type: 'string', enum: ['Feature', 'Platform', 'Tools', 'Idea', 'Bug'] },
            category: { type: 'string', enum: ['Feature', 'Platform', 'Tools', 'Idea', 'Bug'] },
            priority: { type: 'string', enum: ['Critical', 'High', 'Medium', 'Low', 'none'], description: 'Ticket priority (pass none or null to clear)' },
            title: { type: 'string', description: 'New title (max 48 characters)' },
            complexity: { type: 'string', description: 'Complexity (e.g. Low, Medium, High)' },
            effort: { type: 'string', description: 'Estimated effort (e.g. 2.0 - 4.0 hours)' },
            inDevelopment: { type: 'boolean', description: 'Active development toggle' },
            featureFlag: { type: 'string', description: 'Feature flag name' },
            milestone: { type: 'string', description: 'Update ticket milestone ("none" to clear)' },
            release: { type: ['string', 'null'], description: 'Update ticket release version tag (e.g. "v8.3.0" or "8.3.0"; pass "none" or null to clear)' },
            branch: { type: ['string', 'null'], description: 'Durable Git branch name where the ticket was worked ("none" or null to clear)' },
            commit: {
              type: ['string', 'object'],
              description: 'Attach a Git commit SHA (e.g. "c2c8014"), "HEAD" (resolves active repo HEAD), "owner/repo@sha", or full commit URL',
            },
            commits: {
              type: ['array', 'null'],
              items: { type: ['string', 'object'] },
              description: 'Attach multiple Git commits (or pass null / ["none"] to clear all attached commits)',
            },
            unlinkCommit: {
              type: ['string', 'array'],
              description: 'Remove an attached commit by SHA prefix, URL, or "all"',
            },
            pr: {
              type: ['number', 'integer', 'string', 'object'],
              description: 'Attach a pull request / merge request by number (e.g. 42 or "#42"), "owner/repo#42", or full PR URL',
            },
            pullRequest: {
              type: ['number', 'integer', 'string', 'object'],
              description: 'Alias for pr: attach a pull request / merge request',
            },
            prs: {
              type: ['array', 'null'],
              items: { type: ['number', 'integer', 'string', 'object'] },
              description: 'Attach multiple pull requests (or pass null / ["none"] to clear all attached PRs)',
            },
            unlinkPr: {
              type: ['number', 'integer', 'string', 'array'],
              description: 'Remove an attached pull request by number (e.g. 42 or "#42"), URL, or "all"',
            },
            summary: { type: 'string', description: 'Updated concise feature or bug summary (if detail/detailMarkdown also includes an explicit ### Summary section, the ### Summary section in detail takes precedence)' },
            detail: { type: 'string', description: 'Updated specification markdown for ticket detail (accepts full detail.raw or headless sections; leading # Ticket metadata headers are reconciled idempotently)' },
            detailMarkdown: { type: 'string', description: 'Alias for detail: updated specification markdown for ticket detail (accepts full detail.raw or headless sections; leading # Ticket metadata headers are reconciled idempotently)' },
            plan: { type: 'string', description: 'Updated implementation plan markdown content' },
            planMarkdown: { type: 'string', description: 'Updated implementation plan markdown content (alias for plan)' },
            comment: { type: 'string', description: 'Optional comment or verification note to append in the same call' },
            notes: { type: 'string', description: 'Alias for comment: optional note to append in the same call' },
            author: { type: 'string', description: 'Optional author name when appending comment or creating links' },
            links: {
              type: 'array',
              description: 'Optional bi-directional links to add during the update',
              items: {
                type: 'object',
                properties: {
                  relation: {
                    type: 'string',
                    enum: ['relates-to', 'blocks', 'blocked-by', 'parent-of', 'child-of', 'duplicates', 'duplicated-by'],
                  },
                  targetTicketId: { type: ['number', 'integer', 'string'] },
                  targetId: { type: ['number', 'integer', 'string'] },
                },
                required: ['relation'],
              },
            },
            includePlan: { type: 'boolean', description: 'When true, includes implementation plan markdown (planMarkdown) in the response (default: false; hasPlan is always returned)' },
            includeDetails: { type: 'boolean', description: 'When true, includes parsed detail and comments even when detail was not modified in this update (default: false)' },
            includeContent: { type: 'boolean', description: 'When true, includes both parsed detail/comments and planMarkdown in the response (default: false)' },
            includeRaw: { type: 'boolean', description: 'When true, includes raw unparsed markdown in ticket.detail.raw (default: false)' },
            lastHash: { type: 'string', description: 'Optimistic concurrency control: last known sha1 hash of the ticket (single-ticket mode only)' },
            lastHashes: {
              type: 'object',
              additionalProperties: { type: 'string' },
              description: 'Optional per-ticket OCC sha1 map keyed by ticket key or ID (e.g. { "Core-12": "abc1234" }) for atomic batch updates via ticketIds[]',
            },
          },
        },
      },
      {
        name: 'esedre_add_comment',
        description: 'Append a developer or LLM agent comment to a ticket.',
        inputSchema: {
          type: 'object',
          properties: {
            ticketId: { type: ['number', 'integer', 'string'], description: 'Numeric ticket ID or compound key' },
            id: { type: ['number', 'integer', 'string'], description: 'Alias for ticketId: numeric ticket ID or compound key' },
            project: { type: 'string', description: 'Optional project code when numeric ticketId is used' },
            text: { type: 'string', description: 'Comment message' },
            content: { type: 'string', description: 'Alias for text: Comment message' },
            comment: { type: 'string', description: 'Alias for text: Comment message' },
            message: { type: 'string', description: 'Alias for text: Comment message' },
            file: { type: 'string', description: 'Path to local file containing comment message markdown' },
            author: { type: 'string', description: 'Author name (e.g. Antigravity, Developer)' },
          },
        },
      },
      {
        name: 'esedre_update_comment',
        description: 'Edit an existing comment on a ticket by commentId, updating its text and stamping editedAt.',
        inputSchema: {
          type: 'object',
          properties: {
            ticketId: { type: ['number', 'integer', 'string'], description: 'Numeric ticket ID or compound key' },
            id: { type: ['number', 'integer', 'string'], description: 'Alias for ticketId: numeric ticket ID or compound key' },
            project: { type: 'string', description: 'Optional project code when numeric ticketId is used' },
            commentId: { type: 'string', description: 'ID of the comment to edit (from ticket.comments[].id)' },
            text: { type: 'string', description: 'Updated comment markdown text' },
            content: { type: 'string', description: 'Alias for text: Updated comment markdown text' },
            comment: { type: 'string', description: 'Alias for text: Updated comment markdown text' },
            message: { type: 'string', description: 'Alias for text: Updated comment markdown text' },
            file: { type: 'string', description: 'Optional path to local file containing updated comment markdown' },
            author: { type: 'string', description: 'Optional updated author attribution' },
          },
          required: ['commentId'],
        },
      },
      {
        name: 'esedre_delete_comment',
        description: 'Delete an existing comment from a ticket by commentId.',
        inputSchema: {
          type: 'object',
          properties: {
            ticketId: { type: ['number', 'integer', 'string'], description: 'Numeric ticket ID or compound key' },
            id: { type: ['number', 'integer', 'string'], description: 'Alias for ticketId: numeric ticket ID or compound key' },
            project: { type: 'string', description: 'Optional project code when numeric ticketId is used' },
            commentId: { type: 'string', description: 'ID of the comment to delete (from ticket.comments[].id)' },
          },
          required: ['commentId'],
        },
      },
      {
        name: 'esedre_list_milestones',
        description: 'List roadmap milestones and deliverables progress (totalTickets, completedTickets, progressPercent) with optional project filter.',
        inputSchema: {
          type: 'object',
          properties: {
            project: { type: 'string', description: 'Project code (e.g. Core, Web, Esedre)' },
          },
        },
      },
      {
        name: 'esedre_get_milestone',
        description: 'Retrieve milestone details and member ticket summaries by ID or title. Defaults to summary member tickets; pass compact: true to omit multi-paragraph summaries and verbose links[] arrays (matching esedre_list_tickets), or pass includeDetails, includeComments, includePlan, or includeRaw to expand.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: ['number', 'integer', 'string'], description: 'Milestone ID or title' },
            milestoneId: { type: ['number', 'integer', 'string'], description: 'Alias for id: Milestone ID or title' },
            project: { type: 'string', description: 'Project code' },
            compact: { type: 'boolean', description: 'When true, returns compact member ticket index records omitting multi-paragraph summaries and verbose links[] arrays (default: false)' },
            includeDetails: { type: 'boolean', description: 'When true, includes parsed specification detail (breakdown, technicalDetails, openQuestions) for each member ticket without duplicating top-level summary/metadata fields (default: false)' },
            includeComments: { type: 'boolean', description: 'When true, includes the comments array for each member ticket (default: false; emits commentsCount when comments exist)' },
            includePlan: { type: 'boolean', description: 'When true, includes implementation plan markdown (planMarkdown) for each member ticket (default: false)' },
            includeRaw: { type: 'boolean', description: 'When true, includes raw markdown (detail.raw) for each member ticket (default: false)' },
          },
        },
      },
      {
        name: 'esedre_create_milestone',
        description: 'Create a new milestone with optional umbrella feature flag.',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Milestone title' },
            project: { type: 'string', description: 'Target project code' },
            description: { type: 'string', description: 'Milestone goal and description' },
            featureFlag: { type: 'string', description: 'Optional umbrella feature flag inherited by member tickets' },
            targetDate: { type: 'string', description: 'Optional target completion date' },
            status: { type: 'string', enum: ['Planned', 'Active', 'Completed', 'Closed'], description: 'Milestone status' },
          },
          required: ['title'],
        },
      },
      {
        name: 'esedre_update_milestone',
        description: 'Update milestone state, umbrella feature flag, status, or target date.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: ['number', 'integer', 'string'], description: 'Milestone ID or title' },
            milestoneId: { type: ['number', 'integer', 'string'], description: 'Alias for id: Milestone ID or title' },
            project: { type: 'string', description: 'Project code' },
            title: { type: 'string', description: 'New milestone title' },
            description: { type: 'string', description: 'Milestone goal and description' },
            featureFlag: { type: 'string', description: 'Umbrella feature flag ("none" to clear)' },
            targetDate: { type: 'string', description: 'Target date ("none" to clear)' },
            status: { type: 'string', enum: ['Planned', 'Active', 'Completed', 'Closed'], description: 'Milestone status' },
          },
        },
      },
      {
        name: 'esedre_link_ticket',
        description: 'Establish a bi-directional link between two tickets (within or across projects) with cycle detection. Returns a compact confirmation payload.',
        inputSchema: {
          type: 'object',
          properties: {
            sourceTicketId: { type: ['number', 'integer', 'string'], description: 'Source ticket ID or compound key' },
            id: { type: ['number', 'integer', 'string'], description: 'Alias for sourceTicketId: source ticket ID or compound key' },
            sourceId: { type: ['number', 'integer', 'string'], description: 'Alias for sourceTicketId: source ticket ID or compound key' },
            ticketId: { type: ['number', 'integer', 'string'], description: 'Alias for sourceTicketId: source ticket ID or compound key' },
            relation: {
              type: 'string',
              enum: ['relates-to', 'blocks', 'blocked-by', 'parent-of', 'child-of', 'duplicates', 'duplicated-by'],
              description: 'Link relation type',
            },
            targetTicketId: { type: ['number', 'integer', 'string'], description: 'Target ticket ID or compound key' },
            targetId: { type: ['number', 'integer', 'string'], description: 'Alias for targetTicketId: target ticket ID or compound key' },
            targetTicketIds: {
              type: 'array',
              items: { type: ['number', 'integer', 'string'] },
              description: 'Batch target ticket IDs or compound keys to link in a single atomic operation',
            },
            author: { type: 'string', description: 'Author creating the link' },
            project: { type: 'string', description: 'Project code context for unqualified ticket IDs' },
          },
        },
      },
      {
        name: 'esedre_unlink_ticket',
        description: 'Remove a link between two tickets and its reciprocal link. Returns a compact confirmation payload.',
        inputSchema: {
          type: 'object',
          properties: {
            sourceTicketId: { type: ['number', 'integer', 'string'], description: 'Source ticket ID or compound key' },
            id: { type: ['number', 'integer', 'string'], description: 'Alias for sourceTicketId: source ticket ID or compound key' },
            sourceId: { type: ['number', 'integer', 'string'], description: 'Alias for sourceTicketId: source ticket ID or compound key' },
            ticketId: { type: ['number', 'integer', 'string'], description: 'Alias for sourceTicketId: source ticket ID or compound key' },
            targetTicketId: { type: ['number', 'integer', 'string'], description: 'Target ticket ID or compound key' },
            targetId: { type: ['number', 'integer', 'string'], description: 'Alias for targetTicketId: target ticket ID or compound key' },
            targetTicketIds: {
              type: 'array',
              items: { type: ['number', 'integer', 'string'] },
              description: 'Batch target ticket IDs or compound keys to unlink in a single atomic operation',
            },
            project: { type: 'string', description: 'Project code context for unqualified ticket IDs' },
          },
        },
      },
      {
        name: 'esedre_claim_ticket',
        description: 'Claim an advisory TTL-backed lease on one or more tickets to coordinate multi-agent and multi-machine work and prevent duplicate effort. Pass ticketId for a single ticket, or pass ticketIds[] to claim multiple tickets atomically with a single snapshot refresh. Automatically transitions Planned tickets to In Development, returns the updated sha1 and revision, and preserves OCC lastHash continuity across the claim transition.',
        inputSchema: {
          type: 'object',
          properties: {
            ticketId: { type: ['number', 'integer', 'string'], description: 'Ticket ID or prefixed key (e.g. 69 or "Esedre-69") for single-ticket claim' },
            id: { type: ['number', 'integer', 'string'], description: 'Alias for ticketId: ticket ID or prefixed key' },
            ticketIds: {
              type: 'array',
              items: { type: ['number', 'integer', 'string'] },
              description: 'Batch array of ticket IDs or prefixed keys to claim atomically with a single snapshot refresh',
            },
            ids: {
              type: 'array',
              items: { type: ['number', 'integer', 'string'] },
              description: 'Alias for ticketIds: batch array of ticket IDs or prefixed keys',
            },
            holder: { type: 'string', description: 'Agent or developer identity claiming the ticket (e.g. "agy-subagent-1" or "desktop-worker")' },
            workerId: { type: 'string', description: 'Alias for holder: agent or worker identity claiming the ticket' },
            agentType: { type: 'string', description: 'Optional agent runtime identifier (e.g. "antigravity", "claude-code", "codex")' },
            system: { type: 'string', description: 'Alias for agentType: system or runtime identifier' },
            sessionId: { type: 'string', description: 'Optional conversation or session identifier' },
            branch: { type: 'string', description: 'Optional Git branch associated with the lease' },
            ttlMinutes: { type: 'number', description: 'Lease time-to-live in minutes (default: 60)' },
            force: { type: 'boolean', description: 'Override an existing active lease held by another worker' },
            worktree: { type: 'string', description: 'Optional project repository root or Git worktree path (defaults to resolved project repository)' },
            workspace: { type: 'string', description: 'Alias for worktree: project repository root or Git worktree path' },
            project: { type: 'string', description: 'Optional project code when numeric ticketId or ticketIds are used' },
          },
        },
      },
      {
        name: 'esedre_renew_lease',
        description: 'Renew (heartbeat) one or more active ticket leases to extend their expiration timestamp. Pass ticketId for a single ticket, or pass ticketIds[] to renew multiple leases atomically with a single snapshot refresh. Recognizes matching holder or matching non-empty sessionId on the same hostname for relay handover.',
        inputSchema: {
          type: 'object',
          properties: {
            ticketId: { type: ['number', 'integer', 'string'], description: 'Ticket ID or prefixed key for single-ticket renewal' },
            id: { type: ['number', 'integer', 'string'], description: 'Alias for ticketId: ticket ID or prefixed key' },
            ticketIds: {
              type: 'array',
              items: { type: ['number', 'integer', 'string'] },
              description: 'Batch array of ticket IDs or prefixed keys to renew atomically with a single snapshot refresh',
            },
            ids: {
              type: 'array',
              items: { type: ['number', 'integer', 'string'] },
              description: 'Alias for ticketIds: batch array of ticket IDs or prefixed keys',
            },
            holder: { type: 'string', description: 'Holder identity verifying lease ownership (or adopting holder on matching same-host sessionId)' },
            workerId: { type: 'string', description: 'Alias for holder: worker identity verifying lease ownership' },
            sessionId: { type: 'string', description: 'Optional conversation or session identifier for same-host relay lease ownership matching' },
            system: { type: 'string', description: 'Optional system or agent runtime identifier' },
            ttlMinutes: { type: 'number', description: 'New TTL in minutes from now (default: 60)' },
            force: { type: 'boolean', description: 'Force renewal even if held by another identity' },
            project: { type: 'string', description: 'Optional project code when numeric ticketId or ticketIds are used' },
          },
        },
      },
      {
        name: 'esedre_release_ticket',
        description: 'Release active leases on one or more tickets when work is paused, handed off, or completed. Pass ticketId for a single ticket, or pass ticketIds[] to release multiple leases atomically with shared finalStatus, release, Git provenance, and notes in a single snapshot refresh. Recognizes matching holder or matching non-empty sessionId on the same hostname for relay handover.',
        inputSchema: {
          type: 'object',
          properties: {
            ticketId: { type: ['number', 'integer', 'string'], description: 'Ticket ID or prefixed key for single-ticket release' },
            id: { type: ['number', 'integer', 'string'], description: 'Alias for ticketId: ticket ID or prefixed key' },
            ticketIds: {
              type: 'array',
              items: { type: ['number', 'integer', 'string'] },
              description: 'Batch array of ticket IDs or prefixed keys to release atomically with a single snapshot refresh',
            },
            ids: {
              type: 'array',
              items: { type: ['number', 'integer', 'string'] },
              description: 'Alias for ticketIds: batch array of ticket IDs or prefixed keys',
            },
            holder: { type: 'string', description: 'Holder identity verifying lease ownership' },
            workerId: { type: 'string', description: 'Alias for holder: worker identity verifying lease ownership' },
            sessionId: { type: 'string', description: 'Optional conversation or session identifier for same-host relay lease ownership matching' },
            system: { type: 'string', description: 'Optional system or agent runtime identifier' },
            finalStatus: { type: 'string', enum: ['Planned', 'In Development', 'Completed', 'Rejected'], description: 'Optional status to transition the ticket(s) to upon release (automatically clears isActivePlanning when Completed or Rejected and retains the lease branch on meta.branch when Completed)' },
            status: { type: 'string', enum: ['Planned', 'In Development', 'Completed', 'Rejected'], description: 'Alias for finalStatus: optional status to transition the ticket(s) to upon release' },
            release: { type: ['string', 'null'], description: 'Optional release version tag to stamp upon release (e.g. "v8.3.0" or "8.3.0"; "none" to clear)' },
            branch: { type: ['string', 'null'], description: 'Optional durable Git branch override upon release ("none" to clear; defaults to retaining the active lease branch when finalStatus is Completed)' },
            commit: {
              type: ['string', 'object'],
              description: 'Optional Git commit SHA, "HEAD", or commit URL to attach upon release',
            },
            commits: {
              type: 'array',
              items: { type: ['string', 'object'] },
              description: 'Optional list of Git commits to attach upon release',
            },
            pr: {
              type: ['number', 'integer', 'string', 'object'],
              description: 'Optional pull request number (e.g. 42 or "#42") or PR URL to attach upon release',
            },
            prs: {
              type: 'array',
              items: { type: ['number', 'integer', 'string', 'object'] },
              description: 'Optional list of pull requests to attach upon release',
            },
            notes: { type: 'string', description: 'Optional verification or handoff comment to append upon release' },
            force: { type: 'boolean', description: 'Force release even if held by another identity' },
            project: { type: 'string', description: 'Optional project code when numeric ticketId or ticketIds are used' },
          },
        },
      },
      {
        name: 'esedre_list_leases',
        description: 'List all currently active (non-expired) ticket leases across authorized projects.',
        inputSchema: {
          type: 'object',
          properties: {
            project: { type: 'string', description: 'Optional project code filter (or "all")' },
          },
        },
      },
      {
        name: 'esedre_move_ticket',
        description: 'Move one or more tickets to another project (clone and close original). Clones specification, implementation plan, comments, answers, inline comments, and attachments into targetProject with sequential IDs, migrates third-party/blocker links, and closes the original ticket as Rejected (auto-unlinking it from its source milestone). Defaults linkOriginal to true (relates-to link) and milestoneMode to clear (returning warnings[] if a milestone was unlinked unless milestoneMode is set).',
        inputSchema: {
          type: 'object',
          properties: {
            ticketId: { type: ['number', 'integer', 'string'], description: 'Single ticket ID or prefixed key (e.g. "Lab151-18" or 18) to move' },
            id: { type: ['number', 'integer', 'string'], description: 'Alias for ticketId: ticket ID or prefixed key' },
            ticketIds: {
              type: 'array',
              items: { type: ['number', 'integer', 'string'] },
              description: 'Batch array of ticket IDs or prefixed keys to move together (preserving intra-batch links)',
            },
            targetProject: { type: 'string', description: 'Destination project code (e.g. "Sleep", "Esedre")' },
            to: { type: 'string', description: 'Alias for targetProject: destination project code' },
            project: { type: 'string', description: 'Optional source project code when passing bare numeric ticket IDs' },
            sourceProject: { type: 'string', description: 'Alias for project: optional source project code' },
            linkOriginal: {
              type: 'boolean',
              description: 'When true (default), links the Rejected original and new ticket with relates-to and provenance comments. Set false for zero cross-project linkage.',
            },
            link: { type: 'boolean', description: 'Alias for linkOriginal' },
            milestoneMode: {
              type: 'string',
              enum: ['clone', 'select', 'keep', 'clear'],
              description: 'How to handle source ticket milestones in targetProject: "clone" (create/reuse matching milestone in targetProject), "select" (assign to milestone parameter), "keep" (preserve cross-project <Source>:<Milestone>), or "clear" (unassign, default).',
            },
            milestone: {
              type: ['string', 'null'],
              description: 'Target milestone title or ID when milestoneMode is "select" (or pass "none"/null to clear)',
            },
            keepRelease: {
              type: 'boolean',
              description: 'When true, preserves source ticket meta.release on the moved ticket (default: false; clears release since versions are project-scoped)',
            },
            author: { type: 'string', description: 'Optional author name for move provenance comments and links' },
            holder: { type: 'string', description: 'Optional active lease holder identity verifying ownership of leased source tickets' },
            workerId: { type: 'string', description: 'Alias for holder' },
            force: { type: 'boolean', description: 'Bypass active lease ownership checks or allow re-moving an already Rejected ticket' },
            lastHash: { type: 'string', description: 'Optional optimistic concurrency sha1 hash when moving a single ticket' },
          },
          required: ['targetProject'],
        },
      },
      {
        name: 'esedre_snapshot',
        description: 'Regenerate or refresh the local .esedre/snapshot.json read-only projection on disk for zero-latency agent context. Returns a compact confirmation summary with isolation-scoped refreshedProjects[] without dumping the full ticket array.',
        inputSchema: {
          type: 'object',
          properties: {
            project: { type: 'string', description: 'Optional project code (defaults to active workspace projectCode, comma-separated codes e.g. "Lab151,Sleep", or "all" across authorized projects)' },
            projects: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional list of authorized project codes (e.g. ["Lab151", "Sleep"]) to refresh in a single call',
            },
            includePlans: { type: 'boolean', description: 'When true, embeds implementation plan markdown (planMarkdown) in snapshot entries (default: false)' },
            includePlan: { type: 'boolean', description: 'Alias for includePlans: embeds implementation plan markdown in snapshot entries' },
          },
        },
      },
      {
        name: 'esedre_release_notes',
        description: 'Read-only release rollup and grouped release-notes compiler. Omit release (or pass "all") to list distinct project releases with counts by type plus unreleasedCompletedCount. Pass release: "unreleased" or a version tag (e.g. "v8.3.0" or "8.3.0", interchangeable) to compile a grouped changelog (Features, Enhancements & Ideas, Platform, Tools, Bug Fixes) with hydrated summaries and Git provenance in one call.',
        inputSchema: {
          type: 'object',
          properties: {
            project: { type: 'string', description: 'Project code (defaults to active workspace projectCode, or "all" across authorized projects)' },
            release: { type: 'string', description: 'Release version tag (e.g. "v8.3.0" or "8.3.0"), "unreleased" (Completed tickets not yet stamped into a release), or omit/"all" to list project releases and unreleased count' },
            format: { type: 'string', enum: ['json', 'md'], description: 'Output format: "json" (structured groups, default) or "md" (includes rendered changelog markdown)' },
            includeCommits: { type: 'boolean', description: 'When true (default), includes attached Git commits and PRs on each ticket item' },
          },
        },
      },
      {
        name: 'esedre_cut_release',
        description: 'Atomically cut a release by stamping all currently unreleased Completed tickets (or an explicit ticketIds[] / branch subset) with a version tag, recording release metadata in releases.json, refreshing .esedre/snapshot.json once, and returning the grouped release-notes receipt. Pass dryRun: true to preview candidate tickets without writing to disk.',
        inputSchema: {
          type: 'object',
          properties: {
            version: { type: 'string', description: 'Release version tag to stamp (e.g. "v8.3.0" or "8.3.0", preserved as entered)' },
            project: { type: 'string', description: 'Target project code (defaults to active workspace projectCode)' },
            ticketIds: {
              type: 'array',
              items: { type: ['number', 'integer', 'string'] },
              description: 'Optional explicit subset of ticket IDs or compound keys to stamp instead of all unreleased Completed tickets',
            },
            branch: { type: 'string', description: 'Optional Git branch filter (only stamps unreleased Completed tickets on this branch) and release branch metadata' },
            tag: { type: 'string', description: 'Optional Git tag name associated with this release (e.g. "v8.3.0")' },
            notes: { type: 'string', description: 'Optional release header notes or highlights recorded in releases.json' },
            dryRun: { type: 'boolean', description: 'When true, previews candidate tickets and grouped notes without mutating disk (default: false)' },
            author: { type: 'string', description: 'Author or agent cutting the release' },
          },
          required: ['version'],
        },
      },
    ];
  }

  private blockContainsRichMarkdown(block: string): boolean {
    if (!block) return false;
    for (const line of block.split('\n')) {
      const trimmed = line.trim();
      if (/^(?:```|~~~)/.test(trimmed) || /^\|.+\|$/.test(trimmed)) {
        return true;
      }
    }
    return false;
  }

  private hasOmittedRichMarkdown(detail: TicketDetail): boolean {
    if (!detail || typeof detail.raw !== 'string') return false;
    const raw = detail.raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (!raw) return false;

    // Fast path: if the entire raw markdown contains no code fences or table rows, nothing was omitted
    if (!this.blockContainsRichMarkdown(raw)) {
      return false;
    }

    const normalizedSummary = (detail.summary || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    const lines = raw.split('\n');
    const preambleLines: string[] = [];
    const sections: Array<{ title: string; body: string }> = [];
    let currentTitle: string | null = null;
    let currentLines: string[] = [];
    let inCodeBlock = false;

    for (const line of lines) {
      const trimmed = line.trim();
      if (/^(?:```|~~~)/.test(trimmed)) {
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
      } else {
        preambleLines.push(line);
      }
    }
    if (currentTitle !== null) {
      sections.push({ title: currentTitle, body: currentLines.join('\n') });
    }

    const preambleBody = preambleLines
      .filter((l, idx) => {
        const t = l.trim();
        if (!t || /^---+\s*$/.test(t)) return false;
        if (idx === 0 && /^#\s+/.test(t)) return false;
        if (/^[ \t]*(?:[-*•]\s+)?\*\*(?:Type|Category|Priority|Milestone|Complexity|(?:Estimated\s+)?Effort|Status|Feature\s+Flag|Submitted\s+By)\*\*:/i.test(l)) {
          return false;
        }
        return true;
      })
      .join('\n')
      .trim();

    if (preambleBody && preambleBody !== normalizedSummary && this.blockContainsRichMarkdown(preambleBody)) {
      return true;
    }

    let matchedSummarySection = false;
    for (const sec of sections) {
      const trimmedBody = sec.body.trim();
      if (!matchedSummarySection && normalizedSummary && trimmedBody === normalizedSummary) {
        matchedSummarySection = true;
        continue;
      }
      if (this.blockContainsRichMarkdown(trimmedBody)) {
        return true;
      }
    }

    return false;
  }

  private formatMcpTicketResponse(
    ticket: EsedreTicket,
    options: {
      includeRaw?: boolean;
      includePlan?: boolean;
      includeDetails?: boolean;
      includeContent?: boolean;
      detailModified?: boolean;
      mode: 'get' | 'create' | 'update';
    }
  ): Record<string, any> {
    const includeContent = Boolean(options.includeContent);
    const includePlan = Boolean(options.includePlan || includeContent);
    const includeRaw = Boolean(options.includeRaw);
    const includeDetails =
      options.mode === 'get' ||
      Boolean(options.detailModified || options.includeDetails || includeContent || includeRaw);
    const includeComments =
      options.mode === 'get' ||
      Boolean(options.includeDetails || includeContent);

    const hasPlan = Boolean(ticket.planMarkdown && ticket.planMarkdown.trim().length > 0);
    const { links: _metaLinks, lease: _metaLease, ...cleanMeta } = ticket.meta;
    const {
      planMarkdown: _rawPlanMarkdown,
      detail: rawDetail,
      comments: rawComments,
      answers: rawAnswers,
      inlineComments: rawInlineComments,
      projectDescriptor: rawProjectDescriptor,
      lease: rawLease,
      ...restTicket
    } = ticket;

    const responseTicket: Record<string, any> = {
      ...restTicket,
      meta: cleanMeta,
      hasPlan,
      ...(includePlan ? { planMarkdown: ticket.planMarkdown || null } : {}),
    };

    if (rawLease !== undefined) {
      responseTicket.lease = rawLease ? (this.sanitizeMcpLease(rawLease) as TicketLease) : null;
    }

    if (rawProjectDescriptor) {
      const { colors: _colors, ...cleanDescriptor } = rawProjectDescriptor;
      responseTicket.projectDescriptor = cleanDescriptor;
    }

    if (includeDetails && rawDetail) {
      if (!includeRaw) {
        const hasUnparsed = this.hasOmittedRichMarkdown(rawDetail);
        const { raw: _raw, ...cleanDetail } = rawDetail;
        responseTicket.detail = {
          ...(cleanDetail as TicketDetail),
          ...(hasUnparsed ? { hasUnparsedMarkdown: true } : {}),
        };
      } else {
        const { hasUnparsedMarkdown: _unparsed, ...fullDetail } = rawDetail;
        responseTicket.detail = { ...(fullDetail as TicketDetail) };
      }
    }

    if (includeComments) {
      responseTicket.comments = rawComments || [];
      if (rawAnswers !== undefined) responseTicket.answers = rawAnswers;
      if (rawInlineComments !== undefined) responseTicket.inlineComments = rawInlineComments;
    } else if (Array.isArray(rawComments) && rawComments.length > 0) {
      responseTicket.commentsCount = rawComments.length;
    }

    return responseTicket;
  }

  private formatCompactBatchUpdateItem(
    ticket: EsedreTicket,
    mutated: {
      priority: boolean;
      milestone: boolean;
      release: boolean;
      featureFlag: boolean;
      branch: boolean;
      commits: boolean;
      prs: boolean;
      comment: boolean;
      links: boolean;
    }
  ): Record<string, any> {
    const projectCode = ticket.projectDescriptor?.code || ticket.meta.project || 'UNASSIGNED';
    const ticketKey = `${projectCode}-${ticket.meta.id}`;
    return {
      ticketKey,
      id: ticket.meta.id,
      project: projectCode,
      title: ticket.meta.title,
      status: ticket.meta.status,
      revision: ticket.meta.revision,
      sha1: ticket.sha1 || ticket.meta.sha1,
      ...(mutated.priority ? { priority: ticket.meta.priority ?? null } : {}),
      ...(mutated.milestone ? { milestone: ticket.meta.milestone ?? null } : {}),
      ...(mutated.release ? { release: ticket.meta.release ?? null } : {}),
      ...(mutated.featureFlag ? { featureFlag: ticket.meta.featureFlag ?? null } : {}),
      ...(mutated.branch ? { branch: ticket.meta.branch ?? null } : {}),
      ...(mutated.commits
        ? { commitsCount: Array.isArray(ticket.meta.commits) ? ticket.meta.commits.length : 0 }
        : {}),
      ...(mutated.prs
        ? { prsCount: Array.isArray(ticket.meta.prs) ? ticket.meta.prs.length : 0 }
        : {}),
      ...(mutated.comment
        ? { commentsCount: Array.isArray(ticket.comments) ? ticket.comments.length : 0 }
        : {}),
      ...(mutated.links
        ? { linksCount: Array.isArray(ticket.links) ? ticket.links.length : 0 }
        : {}),
    };
  }

  private async formatMcpMilestoneTicket(
    t: EsedreTicket,
    options: {
      compact?: boolean;
      includeDetails?: boolean;
      includeComments?: boolean;
      includePlan?: boolean;
      includeRaw?: boolean;
    }
  ): Promise<any> {
    const isCompact = Boolean(options.compact);
    const includeDetails = Boolean(options.includeDetails);
    const includeComments = Boolean(options.includeComments);
    const includePlan = Boolean(options.includePlan);
    const includeRaw = options.includeRaw !== undefined ? Boolean(options.includeRaw) : false;

    let planMarkdown: string | null | undefined = t.planMarkdown;
    if (includePlan && planMarkdown === undefined) {
      const lookupKey = t.projectDescriptor?.code ? `${t.projectDescriptor.code}-${t.meta.id}` : t.meta.id;
      planMarkdown = (await this.storage.getPlan(lookupKey)) ?? null;
    }

    const hasPlan = Boolean(
      (t.planMarkdown && t.planMarkdown.trim().length > 0) ||
      (planMarkdown && planMarkdown.trim().length > 0)
    );

    const projectCode = t.projectDescriptor?.code || t.meta.project || 'UNASSIGNED';
    const ticketKey = `${projectCode}-${t.meta.id}`;
    const ticketType = t.meta.type || (t.meta as any).category || 'Feature';
    const sha1 = t.sha1 || t.meta.sha1;
    const sanitizedLease = t.lease ? (this.sanitizeMcpLease(t.lease) as TicketLease) : undefined;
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
        hasUnparsedMarkdown: _unparsed,
        ...specDetail
      } = t.detail;
      if (includeRaw) {
        detailField = {
          ...specDetail,
          ...(rawMarkdown !== undefined ? { raw: rawMarkdown } : {}),
        };
      } else {
        const hasUnparsed = this.hasOmittedRichMarkdown(t.detail);
        detailField = {
          ...specDetail,
          ...(hasUnparsed ? { hasUnparsedMarkdown: true } : {}),
        };
      }
    } else if (includeRaw && t.detail?.raw !== undefined) {
      detailField = { raw: t.detail.raw };
    }

    if (isTerminalTicketStatus(t.meta.status) && !includeDetails) {
      return {
        id: t.meta.id,
        ticketKey,
        title: t.meta.title,
        type: ticketType,
        category: ticketType,
        status: t.meta.status,
        ...(t.meta.priority ? { priority: t.meta.priority } : {}),
        ...(t.meta.milestone ? { milestone: t.meta.milestone } : {}),
        ...(t.meta.release ? { release: t.meta.release } : {}),
        ...(t.meta.featureFlag ? { featureFlag: t.meta.featureFlag } : {}),
        ...(t.meta.inheritedFeatureFlag ? { inheritedFeatureFlag: t.meta.inheritedFeatureFlag } : {}),
        ...(t.meta.branch ? { branch: t.meta.branch } : {}),
        ...(Array.isArray(t.meta.commits) && t.meta.commits.length > 0 ? { commits: t.meta.commits } : {}),
        ...(Array.isArray(t.meta.prs) && t.meta.prs.length > 0 ? { prs: t.meta.prs } : {}),
        project: projectCode,
        ...(t.meta.revision !== undefined ? { revision: t.meta.revision } : {}),
        hasPlan,
        ...(includePlan ? { planMarkdown: planMarkdown || null } : {}),
        ...(detailField ? { detail: detailField } : {}),
        ...(includeComments
          ? { comments: t.comments || [] }
          : commentsCount > 0
            ? { commentsCount }
            : {}),
        ...(t.meta.completedAt ? { completedAt: t.meta.completedAt } : {}),
        ...(isCompact
          ? sanitizedLease
            ? { leasedBy: sanitizedLease.holder }
            : {}
          : sanitizedLease
            ? { lease: sanitizedLease }
            : {}),
        sha1,
      };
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
        ...(includePlan ? { planMarkdown: planMarkdown || null } : {}),
        ...(detailField ? { detail: detailField } : {}),
        ...(includeComments
          ? { comments: t.comments || [] }
          : commentsCount > 0
            ? { commentsCount }
            : {}),
        ...(t.meta.completedAt ? { completedAt: t.meta.completedAt } : {}),
        ...(t.isBlocked ? { isBlocked: true } : {}),
        ...(t.links && t.links.length > 0 ? { linkCount: t.links.length } : {}),
        ...(sanitizedLease ? { leasedBy: sanitizedLease.holder } : {}),
        sha1,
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
      ...(t.meta.featureFlag ? { featureFlag: t.meta.featureFlag } : {}),
      ...(t.meta.inheritedFeatureFlag ? { inheritedFeatureFlag: t.meta.inheritedFeatureFlag } : {}),
      ...(t.meta.branch ? { branch: t.meta.branch } : {}),
      ...(Array.isArray(t.meta.commits) && t.meta.commits.length > 0 ? { commits: t.meta.commits } : {}),
      ...(Array.isArray(t.meta.prs) && t.meta.prs.length > 0 ? { prs: t.meta.prs } : {}),
      project: projectCode,
      ...(t.meta.revision !== undefined ? { revision: t.meta.revision } : {}),
      ...(t.detail?.summary ? { summary: t.detail.summary } : {}),
      hasPlan,
      ...(includePlan ? { planMarkdown: planMarkdown || null } : {}),
      ...(detailField ? { detail: detailField } : {}),
      ...(includeComments
        ? { comments: t.comments || [] }
        : commentsCount > 0
          ? { commentsCount }
          : {}),
      ...(t.meta.completedAt ? { completedAt: t.meta.completedAt } : {}),
      ...(sanitizedLease ? { lease: sanitizedLease } : {}),
      sha1,
      isBlocked: Boolean(t.isBlocked),
      ...(t.links && t.links.length > 0 ? { links: t.links } : {}),
    };
  }

  private async handleLinkTicket(args: any): Promise<any> {
    const sourceRaw = args.sourceTicketId ?? args.id ?? args.sourceId ?? args.ticketId;
    const rawTargetsList: any[] = [];
    if (Array.isArray(args.targetTicketIds)) {
      rawTargetsList.push(...args.targetTicketIds);
    }
    const singleTargetRaw = args.targetTicketId ?? args.targetId;
    if (Array.isArray(singleTargetRaw)) {
      rawTargetsList.push(...singleTargetRaw);
    } else if (singleTargetRaw !== undefined && singleTargetRaw !== null && singleTargetRaw !== '') {
      rawTargetsList.push(singleTargetRaw);
    }
    if (!sourceRaw && rawTargetsList.length === 0) {
      throw new Error('sourceTicketId and targetTicketId are required');
    }
    if (!sourceRaw) {
      throw new Error('sourceTicketId is required');
    }
    if (rawTargetsList.length === 0) {
      throw new Error('targetTicketId is required');
    }
    if (!args.relation) {
      throw new Error('relation is required');
    }
    const sourceId = this.parseTicketId(sourceRaw, 'sourceTicketId', args.project);
    const targetIds = rawTargetsList.map((t) => this.parseTicketId(t, 'targetTicketId', args.project));
    const relation = String(args.relation).toLowerCase().replace(/_/g, '-') as any;

    let sourceTicket: EsedreTicket;
    let targetTickets: (EsedreTicket | null)[];
    if (this.storage.addTicketLinks) {
      const batchRes = await this.storage.addTicketLinks(sourceId, relation, targetIds, {
        author: args.author || 'Agent',
        project: args.project,
      });
      sourceTicket = batchRes.source;
      targetTickets = batchRes.targets;
    } else {
      targetTickets = [];
      let latestSource!: EsedreTicket;
      for (const tId of targetIds) {
        const singleRes = await this.storage.addTicketLink(sourceId, relation, tId, {
          author: args.author || 'Agent',
          project: args.project,
        });
        latestSource = singleRes.source;
        targetTickets.push(singleRes.target ?? null);
      }
      sourceTicket = latestSource;
    }

    const p1 = sourceTicket?.projectDescriptor?.code || sourceTicket?.meta?.project;
    const targetProjs = targetTickets.map((t) => t?.projectDescriptor?.code || t?.meta?.project);
    const snapStatus = await this.refreshProjectSnapshots([p1, ...targetProjs]);

    const sourceProject = sourceTicket?.projectDescriptor?.code || sourceTicket?.meta?.project;
    const sourceKey = sourceProject ? `${sourceProject}-${sourceTicket.meta.id}` : `#${sourceTicket.meta.id}`;
    const sourceSha1 = sourceTicket?.sha1 || sourceTicket?.meta?.sha1;

    const targetSummaries = targetIds.map((tId, idx) => {
      const tObj = targetTickets[idx];
      const tProj = tObj?.projectDescriptor?.code || tObj?.meta?.project;
      const tKey = tObj ? (tProj ? `${tProj}-${tObj.meta.id}` : `#${tObj.meta.id}`) : String(tId);
      return {
        targetKey: tKey,
        targetRevision: tObj?.meta?.revision,
        targetSha1: tObj?.sha1 || tObj?.meta?.sha1,
      };
    });

    return {
      success: true,
      sourceKey,
      relation,
      targetKey: targetSummaries[0]?.targetKey,
      targetKeys: targetSummaries.map((t) => t.targetKey),
      sourceRevision: sourceTicket?.meta?.revision || 1,
      sourceSha1,
      sha1: sourceSha1,
      targetRevision: targetSummaries[0]?.targetRevision,
      targetSha1: targetSummaries[0]?.targetSha1,
      targets: targetSummaries,
      links: sourceTicket?.meta?.links || [],
      snapshotRefreshed: snapStatus.snapshotRefreshed,
      refreshedProjects: snapStatus.refreshedProjects,
    };
  }

  private async handleUnlinkTicket(args: any): Promise<any> {
    const sourceRaw = args.sourceTicketId ?? args.id ?? args.sourceId ?? args.ticketId;
    const rawTargetsList: any[] = [];
    if (Array.isArray(args.targetTicketIds)) {
      rawTargetsList.push(...args.targetTicketIds);
    }
    const singleTargetRaw = args.targetTicketId ?? args.targetId;
    if (Array.isArray(singleTargetRaw)) {
      rawTargetsList.push(...singleTargetRaw);
    } else if (singleTargetRaw !== undefined && singleTargetRaw !== null && singleTargetRaw !== '') {
      rawTargetsList.push(singleTargetRaw);
    }
    if (!sourceRaw && rawTargetsList.length === 0) {
      throw new Error('sourceTicketId and targetTicketId are required');
    }
    if (!sourceRaw) {
      throw new Error('sourceTicketId is required');
    }
    if (rawTargetsList.length === 0) {
      throw new Error('targetTicketId is required');
    }
    const sourceId = this.parseTicketId(sourceRaw, 'sourceTicketId', args.project);
    const targetIds = rawTargetsList.map((t) => this.parseTicketId(t, 'targetTicketId', args.project));

    let sourceTicket: EsedreTicket;
    let targetTickets: (EsedreTicket | null)[];
    if (this.storage.removeTicketLinks) {
      const batchRes = await this.storage.removeTicketLinks(sourceId, targetIds, {
        project: args.project,
      });
      sourceTicket = batchRes.source;
      targetTickets = batchRes.targets;
    } else {
      targetTickets = [];
      let latestSource!: EsedreTicket;
      for (const tId of targetIds) {
        const singleRes = await this.storage.removeTicketLink(sourceId, tId, {
          project: args.project,
        });
        latestSource = singleRes.source;
        targetTickets.push(singleRes.target ?? null);
      }
      sourceTicket = latestSource;
    }

    const p1 = sourceTicket?.projectDescriptor?.code || sourceTicket?.meta?.project;
    const targetProjs = targetTickets.map((t) => t?.projectDescriptor?.code || t?.meta?.project);
    const snapStatus = await this.refreshProjectSnapshots([p1, ...targetProjs]);

    const sourceProject = sourceTicket?.projectDescriptor?.code || sourceTicket?.meta?.project;
    const sourceKey = sourceProject ? `${sourceProject}-${sourceTicket.meta.id}` : `#${sourceTicket.meta.id}`;
    const sourceSha1 = sourceTicket?.sha1 || sourceTicket?.meta?.sha1;

    const targetSummaries = targetIds.map((tId, idx) => {
      const tObj = targetTickets[idx];
      const tProj = tObj?.projectDescriptor?.code || tObj?.meta?.project;
      const tKey = tObj ? (tProj ? `${tProj}-${tObj.meta.id}` : `#${tObj.meta.id}`) : String(tId);
      return {
        targetKey: tKey,
        targetRevision: tObj?.meta?.revision,
        targetSha1: tObj?.sha1 || tObj?.meta?.sha1,
      };
    });

    return {
      success: true,
      sourceKey,
      targetKey: targetSummaries[0]?.targetKey,
      targetKeys: targetSummaries.map((t) => t.targetKey),
      sourceRevision: sourceTicket?.meta?.revision || 1,
      sourceSha1,
      sha1: sourceSha1,
      targetRevision: targetSummaries[0]?.targetRevision,
      targetSha1: targetSummaries[0]?.targetSha1,
      targets: targetSummaries,
      links: sourceTicket?.meta?.links || [],
      snapshotRefreshed: snapStatus.snapshotRefreshed,
      refreshedProjects: snapStatus.refreshedProjects,
    };
  }

  private async executeTool(name: string, args: any): Promise<any> {
    const canonical = name.replace(/^esedre_/, '');
    switch (canonical) {
      case 'list_tickets': {
        const type = (args.type || args.category) as TicketType | undefined;
        const includePlan = Boolean(args.includePlan);
        const isCompact = Boolean(args.compact);
        const includeCompleted =
          args.includeCompleted !== undefined ? Boolean(args.includeCompleted) : true;
        const rawStatusFilter = typeof args.status === 'string' ? args.status.trim().toLowerCase() : '';
        const isExplicitClosedQuery =
          rawStatusFilter === 'completed' ||
          rawStatusFilter === 'complete' ||
          rawStatusFilter === 'rejected' ||
          rawStatusFilter === 'closed';
        const rawReleaseFilter = typeof args.release === 'string' ? args.release.trim().toLowerCase() : '';
        const isReleaseQueryIncludingCompleted =
          Boolean(rawReleaseFilter) && rawReleaseFilter !== 'none' && rawReleaseFilter !== 'unassigned';
        const effectiveExplicitClosedQuery =
          isExplicitClosedQuery ||
          (isReleaseQueryIncludingCompleted && rawStatusFilter !== 'active' && rawStatusFilter !== 'open');
        const tickets = await this.storage.listTickets({
          project: args.project,
          status: args.status,
          type,
          category: type,
          priority: args.priority,
          milestone: args.milestone,
          release: args.release,
          featureFlag: args.featureFlag,
          search: args.search,
          isBlocked: args.isBlocked !== undefined ? Boolean(args.isBlocked) : undefined,
          linkedTo: args.linkedTo,
          leased: args.leased !== undefined ? Boolean(args.leased) : undefined,
          leasedBy: args.leasedBy,
          ...(!effectiveExplicitClosedQuery ? { includeCompleted } : {}),
        });
        const visibleTickets =
          includeCompleted === false && !effectiveExplicitClosedQuery
            ? tickets.filter((t) => !isTerminalTicketStatus(t.meta.status))
            : tickets;
        const results = await Promise.all(
          visibleTickets.map(async (t) => {
            let planMarkdown: string | null | undefined = t.planMarkdown;
            if (includePlan && planMarkdown === undefined) {
              const lookupKey = t.projectDescriptor?.code ? `${t.projectDescriptor.code}-${t.meta.id}` : t.meta.id;
              planMarkdown = (await this.storage.getPlan(lookupKey)) ?? null;
            }

            const hasPlan = Boolean(
              (t.planMarkdown && t.planMarkdown.trim().length > 0) ||
              (planMarkdown && planMarkdown.trim().length > 0)
            );

            const projectCode = t.projectDescriptor?.code || t.meta.project || 'UNASSIGNED';
            const ticketKey = `${projectCode}-${t.meta.id}`;
            const isTerminal = isTerminalTicketStatus(t.meta.status);
            if (isTerminal && (isCompact || (!isExplicitClosedQuery && args.compact !== false))) {
              return {
                id: t.meta.id,
                ticketKey,
                title: t.meta.title,
                type: t.meta.type || (t.meta as any).category,
                category: t.meta.type || (t.meta as any).category,
                status: t.meta.status,
                ...(t.meta.priority ? { priority: t.meta.priority } : {}),
                ...(t.meta.milestone ? { milestone: t.meta.milestone } : {}),
                ...(t.meta.release ? { release: t.meta.release } : {}),
                ...(t.meta.featureFlag ? { featureFlag: t.meta.featureFlag } : {}),
                ...(t.meta.inheritedFeatureFlag
                  ? { inheritedFeatureFlag: t.meta.inheritedFeatureFlag }
                  : {}),
                ...(t.meta.branch ? { branch: t.meta.branch } : {}),
                ...(Array.isArray(t.meta.commits) && t.meta.commits.length > 0
                  ? { commits: t.meta.commits }
                  : {}),
                ...(Array.isArray(t.meta.prs) && t.meta.prs.length > 0 ? { prs: t.meta.prs } : {}),
                project: projectCode,
                hasPlan,
                ...(includePlan ? { planMarkdown: planMarkdown || null } : {}),
                ...(t.meta.completedAt ? { completedAt: t.meta.completedAt } : {}),
                sha1: t.sha1 || t.meta.sha1,
              };
            }

            if (isCompact) {
              return {
                id: t.meta.id,
                ticketKey,
                title: t.meta.title,
                type: t.meta.type || (t.meta as any).category,
                category: t.meta.type || (t.meta as any).category,
                status: t.meta.status,
                ...(t.meta.priority ? { priority: t.meta.priority } : {}),
                ...(t.meta.complexity ? { complexity: t.meta.complexity } : {}),
                ...(t.meta.estimatedEffort ? { effort: t.meta.estimatedEffort } : {}),
                ...(t.meta.milestone ? { milestone: t.meta.milestone } : {}),
                ...(t.meta.release ? { release: t.meta.release } : {}),
                ...(t.meta.featureFlag ? { featureFlag: t.meta.featureFlag } : {}),
                ...(t.meta.inheritedFeatureFlag
                  ? { inheritedFeatureFlag: t.meta.inheritedFeatureFlag }
                  : {}),
                ...(t.meta.branch ? { branch: t.meta.branch } : {}),
                ...(Array.isArray(t.meta.commits) && t.meta.commits.length > 0
                  ? { commits: t.meta.commits }
                  : {}),
                ...(Array.isArray(t.meta.prs) && t.meta.prs.length > 0 ? { prs: t.meta.prs } : {}),
                project: projectCode,
                hasPlan,
                ...(includePlan ? { planMarkdown: planMarkdown || null } : {}),
                sha1: t.sha1 || t.meta.sha1,
                ...(t.isBlocked ? { isBlocked: true } : {}),
                ...(t.links && t.links.length > 0 ? { linkCount: t.links.length } : {}),
                ...(t.lease ? { leasedBy: t.lease.holder } : {}),
              };
            }

            return {
              id: t.meta.id,
              ticketKey,
              title: t.meta.title,
              type: t.meta.type || (t.meta as any).category,
              category: t.meta.type || (t.meta as any).category,
              status: t.meta.status,
              priority: t.meta.priority,
              complexity: t.meta.complexity,
              effort: t.meta.estimatedEffort,
              milestone: t.meta.milestone,
              ...(t.meta.release ? { release: t.meta.release } : {}),
              featureFlag: t.meta.featureFlag,
              inheritedFeatureFlag: t.meta.inheritedFeatureFlag,
              ...(t.meta.branch ? { branch: t.meta.branch } : {}),
              ...(Array.isArray(t.meta.commits) && t.meta.commits.length > 0
                ? { commits: t.meta.commits }
                : {}),
              ...(Array.isArray(t.meta.prs) && t.meta.prs.length > 0 ? { prs: t.meta.prs } : {}),
              project: projectCode,
              summary: t.detail?.summary,
              hasPlan,
              ...(includePlan ? { planMarkdown: planMarkdown || null } : {}),
              sha1: t.sha1 || t.meta.sha1,
              isBlocked: t.isBlocked,
              links: t.links,
            };
          })
        );
        await this.ensureProjectSnapshotsIfMissing([
          args.project,
          ...tickets.map((t) => t.projectDescriptor?.code || t.meta.project),
        ]);
        return results;
      }

      case 'get_ticket': {
        const id = this.parseTicketId(args.ticketId ?? args.id, 'Ticket ID', args.project);
        const ticket = await this.storage.getTicket(id);
        if (!ticket) throw new Error(`Ticket #${id} not found`);
        await this.ensureProjectSnapshotsIfMissing([
          ticket.projectDescriptor?.code || ticket.meta.project || args.project,
        ]);
        return this.formatMcpTicketResponse(ticket, {
          includeRaw: args.includeRaw,
          includePlan: args.includePlan,
          mode: 'get',
        });
      }

      case 'get_plan': {
        const id = this.parseTicketId(args.ticketId ?? args.id, 'Ticket ID', args.project);
        const plan = await this.storage.getPlan(id);
        await this.ensureProjectSnapshotsIfMissing([args.project]);
        return { ticketId: id, planMarkdown: plan || null };
      }

      case 'save_plan': {
        const id = this.parseTicketId(args.ticketId ?? args.id, 'Ticket ID', args.project);
        const planContent = args.planMarkdown ?? args.plan ?? args.content ?? args.text;
        if (typeof planContent !== 'string') {
          throw new Error("Plan markdown content is required (pass 'planMarkdown' or 'plan'); 'content' is also accepted");
        }
        await this.storage.savePlan(id, planContent, args.lastHash);
        const ticket = await this.storage.getTicket(id);
        const pCode = ticket?.projectDescriptor?.code || ticket?.meta.project;
        const snapStatus = await this.refreshProjectSnapshots([pCode]);
        return {
          success: true,
          message: `Implementation plan saved for Ticket #${id}`,
          revision: ticket?.meta?.revision,
          sha1: ticket?.sha1 || ticket?.meta?.sha1,
          snapshotRefreshed: snapStatus.snapshotRefreshed,
          refreshedProjects: snapStatus.refreshedProjects,
        };
      }

      case 'create_ticket':
      case 'create_tickets': {
        const buildCreateInput = (item: any, defaults?: any): CreateTicketInput => {
          const initialLinks = Array.isArray(item.links)
            ? item.links.map((l: any) => ({
                relation: String(l.relation || 'relates-to').toLowerCase().replace(/_/g, '-') as any,
                targetTicketId: l.targetTicketId ?? l.targetId,
                targetId: l.targetId ?? l.targetTicketId,
              }))
            : undefined;
          const createCommits = [
            ...(Array.isArray(item.commits) ? item.commits : item.commits !== undefined && item.commits !== null ? [item.commits] : []),
            ...(Array.isArray(item.commit) ? item.commit : item.commit !== undefined && item.commit !== null ? [item.commit] : []),
          ];
          const createPrs = [
            ...(Array.isArray(item.prs) ? item.prs : item.prs !== undefined && item.prs !== null ? [item.prs] : []),
            ...(Array.isArray(item.pr) ? item.pr : item.pr !== undefined && item.pr !== null ? [item.pr] : []),
            ...(Array.isArray(item.pullRequest)
              ? item.pullRequest
              : item.pullRequest !== undefined && item.pullRequest !== null
                ? [item.pullRequest]
                : []),
          ];
          const type = (item.type || item.category || defaults?.type || defaults?.category || 'Feature') as TicketType;
          const resolvedStatus = item.status !== undefined ? item.status : defaults?.status;
          const resolvedInDev = item.inDevelopment !== undefined ? item.inDevelopment : defaults?.inDevelopment;
          const resolvedBranch = item.branch !== undefined ? item.branch : defaults?.branch;
          return {
            title: item.title,
            type,
            category: type,
            priority: item.priority ?? defaults?.priority,
            projectCode: item.project ?? item.projectCode ?? defaults?.project ?? defaults?.projectCode,
            complexity: item.complexity ?? defaults?.complexity,
            estimatedEffort: item.effort ?? item.estimatedEffort ?? defaults?.effort ?? defaults?.estimatedEffort,
            summary: item.summary,
            detail: item.detail || item.detailMarkdown,
            detailMarkdown: item.detailMarkdown || item.detail,
            plan: item.plan || item.planMarkdown,
            planMarkdown: item.planMarkdown || item.plan,
            milestone: item.milestone ?? defaults?.milestone,
            release: item.release !== undefined ? item.release : defaults?.release,
            featureFlag: item.featureFlag ?? defaults?.featureFlag,
            ...(resolvedStatus !== undefined ? { status: resolvedStatus } : {}),
            ...(resolvedInDev !== undefined ? { inDevelopment: Boolean(resolvedInDev) } : {}),
            ...(resolvedBranch !== undefined ? { branch: resolvedBranch } : {}),
            ...(createCommits.length > 0 ? { commits: createCommits } : {}),
            ...(createPrs.length > 0 ? { prs: createPrs } : {}),
            ...(item.comment !== undefined ? { comment: item.comment } : {}),
            ...(item.notes !== undefined ? { notes: item.notes } : {}),
            submittedBy: item.author || defaults?.author || 'Agent',
            links: initialLinks,
          };
        };

        if (Array.isArray(args.tickets)) {
          if (args.tickets.length === 0) {
            throw new Error('tickets array must contain at least one ticket');
          }
          const batchInputs = args.tickets.map((item: any) => buildCreateInput(item || {}, args));
          let createdList: EsedreTicket[];
          if (this.storage.createTickets) {
            createdList = await this.storage.createTickets(batchInputs);
          } else {
            createdList = [];
            for (const input of batchInputs) {
              createdList.push(await this.storage.createTicket(input));
            }
          }
          const affectedProjects: Array<string | undefined | null> = [];
          for (const created of createdList) {
            affectedProjects.push(created.projectDescriptor?.code || created.meta.project || args.project);
            for (const lnk of created.meta.links || []) {
              affectedProjects.push(lnk.targetProject);
            }
          }
          const snapStatus = await this.refreshProjectSnapshots(affectedProjects);

          return {
            count: createdList.length,
            tickets: createdList.map((created) =>
              this.formatMcpTicketResponse(created, {
                includeRaw: args.includeRaw,
                includePlan: args.includePlan,
                includeDetails: args.includeDetails,
                includeContent: args.includeContent,
                mode: 'create',
              })
            ),
            snapshotRefreshed: snapStatus.snapshotRefreshed,
            refreshedProjects: snapStatus.refreshedProjects,
          };
        }

        const created = await this.storage.createTicket(buildCreateInput(args));
        const pCode = created.projectDescriptor?.code || created.meta.project || args.project;
        const linkedProjects = (created.meta.links || []).map((l) => l.targetProject);
        const snapStatus = await this.refreshProjectSnapshots([pCode, ...linkedProjects]);

        return {
          ...this.formatMcpTicketResponse(created, {
            includeRaw: args.includeRaw,
            includePlan: args.includePlan,
            includeDetails: args.includeDetails,
            includeContent: args.includeContent,
            mode: 'create',
          }),
          snapshotRefreshed: snapStatus.snapshotRefreshed,
          refreshedProjects: snapStatus.refreshedProjects,
        };
      }

      case 'update_ticket': {
        const hasSingleSelector =
          (args.ticketId !== undefined && args.ticketId !== null && String(args.ticketId).trim() !== '') ||
          (args.id !== undefined && args.id !== null && String(args.id).trim() !== '');
        const rawBatchIds = args.ticketIds !== undefined ? args.ticketIds : args.ids;
        const hasBatchSelector = rawBatchIds !== undefined;

        if (hasSingleSelector && hasBatchSelector) {
          const err: any = new Error('Provide either ticketId/id or ticketIds/ids, not both.');
          err.code = -32602;
          throw err;
        }

        const updates: any = {};
        const type = (args.type || args.category) as TicketType | undefined;
        if (type) {
          updates.type = type;
          updates.category = type;
        }
        if (args.status) updates.status = args.status as TicketStatus;
        if (args.priority !== undefined) updates.priority = args.priority;
        if (args.title !== undefined) updates.title = args.title;
        if (args.complexity) updates.complexity = args.complexity;
        if (args.effort) updates.estimatedEffort = args.effort;
        if (args.inDevelopment !== undefined) updates.isActivePlanning = Boolean(args.inDevelopment);
        if (args.featureFlag !== undefined) updates.featureFlag = args.featureFlag;
        if (args.milestone !== undefined) updates.milestone = args.milestone;
        if (args.release !== undefined) updates.release = args.release;
        if (args.summary !== undefined) updates.summary = args.summary;
        if (args.detail !== undefined) updates.detail = args.detail;
        if (args.detailMarkdown !== undefined) updates.detailMarkdown = args.detailMarkdown;
        if (args.plan !== undefined || args.planMarkdown !== undefined) {
          updates.plan = args.plan ?? args.planMarkdown;
          updates.planMarkdown = args.planMarkdown ?? args.plan;
        }
        if (args.branch !== undefined) {
          updates.branch = args.branch;
        }
        if (args.commits === null) {
          updates.commits = null;
        } else {
          const updateCommits = [
            ...(Array.isArray(args.commits) ? args.commits : args.commits !== undefined ? [args.commits] : []),
            ...(Array.isArray(args.commit) ? args.commit : args.commit !== undefined ? [args.commit] : []),
          ];
          if (updateCommits.length > 0) updates.commits = updateCommits;
        }
        const rawUnlinkCommits = [
          ...(Array.isArray(args.removeCommits) ? args.removeCommits : []),
          ...(Array.isArray(args.unlinkCommit)
            ? args.unlinkCommit
            : args.unlinkCommit !== undefined
              ? [args.unlinkCommit]
              : []),
        ];
        if (rawUnlinkCommits.length > 0) {
          updates.removeCommits = rawUnlinkCommits.map((v) => String(v));
        }

        if (args.prs === null) {
          updates.prs = null;
        } else {
          const updatePrs = [
            ...(Array.isArray(args.prs) ? args.prs : args.prs !== undefined ? [args.prs] : []),
            ...(Array.isArray(args.pr) ? args.pr : args.pr !== undefined ? [args.pr] : []),
            ...(Array.isArray(args.pullRequest)
              ? args.pullRequest
              : args.pullRequest !== undefined
                ? [args.pullRequest]
                : []),
          ];
          if (updatePrs.length > 0) updates.prs = updatePrs;
        }
        const rawUnlinkPrs = [
          ...(Array.isArray(args.removePrs) ? args.removePrs : []),
          ...(Array.isArray(args.unlinkPr)
            ? args.unlinkPr
            : args.unlinkPr !== undefined
              ? [args.unlinkPr]
              : []),
        ];
        if (rawUnlinkPrs.length > 0) {
          updates.removePrs = rawUnlinkPrs;
        }
        if (args.author && (updates.commits !== undefined || updates.prs !== undefined)) {
          updates.author = args.author;
        }

        const inlineCommentText = args.comment ?? args.notes;
        const requestedLinks = Array.isArray(args.links) ? args.links : [];
        if (requestedLinks.length > 0 && typeof (this.storage as any).assertInlineLinksAuthorized === 'function') {
          await (this.storage as any).assertInlineLinksAuthorized(requestedLinks, args.project);
        }

        if (hasBatchSelector) {
          if (!Array.isArray(rawBatchIds) || rawBatchIds.length === 0) {
            const err: any = new Error('ticketIds must be a non-empty array of ticket IDs or compound keys');
            err.code = -32602;
            throw err;
          }
          const parsedIds: Array<string | number> = [];
          const seenParsed = new Set<string>();
          for (const raw of rawBatchIds) {
            const parsed = this.parseTicketId(raw, 'Ticket ID', args.project);
            const norm = String(parsed).trim().toLowerCase();
            if (!seenParsed.has(norm)) {
              seenParsed.add(norm);
              parsedIds.push(parsed);
            }
          }

          if (parsedIds.length > 1) {
            if (args.lastHash !== undefined) {
              const err: any = new Error(
                'lastHash optimistic concurrency check is only supported when updating a single ticket. Use lastHashes (keyed by ticket key or ID) for batch updates.'
              );
              err.code = -32602;
              throw err;
            }
            const forbiddenProseFields: string[] = [];
            if (args.title !== undefined) forbiddenProseFields.push('title');
            if (args.summary !== undefined) forbiddenProseFields.push('summary');
            if (args.detail !== undefined || args.detailMarkdown !== undefined) forbiddenProseFields.push('detail');
            if (args.plan !== undefined || args.planMarkdown !== undefined) forbiddenProseFields.push('plan');
            if (forbiddenProseFields.length > 0) {
              const err: any = new Error(
                `Per-ticket content fields (${forbiddenProseFields.join(', ')}) cannot be applied to multiple tickets in a single batch update.`
              );
              err.code = -32602;
              throw err;
            }
          }

          if (
            args.lastHashes !== undefined &&
            (typeof args.lastHashes !== 'object' || args.lastHashes === null || Array.isArray(args.lastHashes))
          ) {
            const err: any = new Error('lastHashes must be an object mapping ticket keys or IDs to sha1 hashes');
            err.code = -32602;
            throw err;
          }

          if (Object.keys(updates).length === 0 && !inlineCommentText && requestedLinks.length === 0) {
            throw new Error('No update fields specified for ticket update');
          }

          const effectiveLastHashes: Record<string, string> | undefined =
            args.lastHashes !== undefined
              ? (args.lastHashes as Record<string, string>)
              : parsedIds.length === 1 && args.lastHash !== undefined
                ? { [String(parsedIds[0])]: String(args.lastHash) }
                : undefined;

          const affectedProjSet = new Set<string>();
          let mutatedAny = false;
          let refreshed = false;

          try {
            let updatedList: EsedreTicket[];
            if (Object.keys(updates).length > 0) {
              if (this.storage.updateTickets) {
                updatedList = await this.storage.updateTickets(
                  parsedIds,
                  updates,
                  effectiveLastHashes ? { lastHashes: effectiveLastHashes } : undefined
                );
              } else {
                updatedList = [];
                for (const pid of parsedIds) {
                  const h = effectiveLastHashes?.[String(pid)];
                  updatedList.push(await this.storage.updateTicket(pid, updates, h));
                }
              }
              mutatedAny = true;
            } else {
              updatedList = [];
              for (const pid of parsedIds) {
                const existing = await this.storage.getTicket(pid);
                if (!existing) {
                  throw new Error(`Ticket #${pid} not found`);
                }
                updatedList.push(existing);
              }
            }

            const canonicalKeys: string[] = [];
            for (const ticket of updatedList) {
              const baseProj = ticket.projectDescriptor?.code || ticket.meta.project || args.project;
              if (baseProj) affectedProjSet.add(baseProj);
              canonicalKeys.push(baseProj ? `${baseProj}-${ticket.meta.id}` : String(ticket.meta.id));
              if (args.status) {
                for (const lnk of ticket.meta.links || []) {
                  if (lnk.targetProject) affectedProjSet.add(lnk.targetProject);
                }
              }
            }

            if (inlineCommentText && String(inlineCommentText).trim()) {
              for (const key of canonicalKeys) {
                await this.storage.addComment(key, {
                  author: args.author || 'Agent',
                  text: String(inlineCommentText),
                });
                mutatedAny = true;
              }
            }

            if (requestedLinks.length > 0) {
              for (let i = 0; i < canonicalKeys.length; i++) {
                const key = canonicalKeys[i];
                const baseProj =
                  updatedList[i].projectDescriptor?.code || updatedList[i].meta.project || args.project;
                for (const linkSpec of requestedLinks) {
                  const rel = String(linkSpec.relation || 'relates-to').toLowerCase().replace(/_/g, '-') as any;
                  const targetRaw = linkSpec.targetTicketId ?? linkSpec.targetId;
                  if (targetRaw !== undefined && targetRaw !== null && String(targetRaw).trim() !== '') {
                    const linkRes = await this.storage.addTicketLink(key, rel, targetRaw, {
                      author: args.author || 'Agent',
                      project: baseProj,
                    });
                    mutatedAny = true;
                    const tProj = linkRes.target?.projectDescriptor?.code || linkRes.target?.meta.project;
                    if (tProj) affectedProjSet.add(tProj);
                  }
                }
              }
            }

            if ((inlineCommentText && String(inlineCommentText).trim()) || requestedLinks.length > 0) {
              updatedList = await Promise.all(
                canonicalKeys.map(async (key, idx) => (await this.storage.getTicket(key)) || updatedList[idx])
              );
            }

            const snapStatus = await this.refreshProjectSnapshots(Array.from(affectedProjSet));
            refreshed = true;

            const expandItems = Boolean(
              args.includeDetails || args.includeContent || args.includePlan || args.includeRaw
            );
            const detailModified =
              args.summary !== undefined ||
              args.detail !== undefined ||
              args.detailMarkdown !== undefined;
            const mutatedFlags = {
              priority: args.priority !== undefined,
              milestone: args.milestone !== undefined,
              release: args.release !== undefined,
              featureFlag: args.featureFlag !== undefined,
              branch: args.branch !== undefined,
              commits:
                updates.commits !== undefined ||
                (Array.isArray(updates.removeCommits) && updates.removeCommits.length > 0),
              prs:
                updates.prs !== undefined ||
                (Array.isArray(updates.removePrs) && updates.removePrs.length > 0),
              comment: Boolean(inlineCommentText && String(inlineCommentText).trim()),
              links: requestedLinks.length > 0,
            };

            return {
              count: updatedList.length,
              updated: updatedList.map((ticket) =>
                expandItems
                  ? this.formatMcpTicketResponse(ticket, {
                      includeRaw: args.includeRaw,
                      includePlan: args.includePlan,
                      includeDetails: args.includeDetails,
                      includeContent: args.includeContent,
                      detailModified,
                      mode: 'update',
                    })
                  : this.formatCompactBatchUpdateItem(ticket, mutatedFlags)
              ),
              affectedProjects: Array.from(affectedProjSet),
              snapshotRefreshed: snapStatus.snapshotRefreshed,
              refreshedProjects: snapStatus.refreshedProjects,
            };
          } finally {
            if (mutatedAny && !refreshed && affectedProjSet.size > 0) {
              try {
                await this.refreshProjectSnapshots(Array.from(affectedProjSet));
              } catch {}
            }
          }
        }

        const id = this.parseTicketId(args.ticketId ?? args.id, 'Ticket ID', args.project);

        if (Object.keys(updates).length === 0 && !inlineCommentText && requestedLinks.length === 0) {
          throw new Error('No update fields specified for ticket update');
        }
        let updated: EsedreTicket | null = null;
        if (Object.keys(updates).length > 0) {
          updated = await this.storage.updateTicket(id, updates, args.lastHash);
        } else {
          updated = await this.storage.getTicket(id);
          if (!updated) {
            throw new Error(`Ticket #${id} not found`);
          }
        }

        const affectedProjSet = new Set<string>();
        const baseProj = updated.projectDescriptor?.code || updated.meta.project || args.project;
        if (baseProj) affectedProjSet.add(baseProj);
        if (args.status) {
          for (const lnk of updated.meta.links || []) {
            if (lnk.targetProject) affectedProjSet.add(lnk.targetProject);
          }
        }

        if (inlineCommentText && String(inlineCommentText).trim()) {
          await this.storage.addComment(id, {
            author: args.author || 'Agent',
            text: String(inlineCommentText),
          });
        }

        for (const linkSpec of requestedLinks) {
          const rel = String(linkSpec.relation || 'relates-to').toLowerCase().replace(/_/g, '-') as any;
          const targetRaw = linkSpec.targetTicketId ?? linkSpec.targetId;
          if (targetRaw !== undefined && targetRaw !== null && String(targetRaw).trim() !== '') {
            const linkRes = await this.storage.addTicketLink(id, rel, targetRaw, {
              author: args.author || 'Agent',
              project: baseProj,
            });
            const tProj = linkRes.target?.projectDescriptor?.code || linkRes.target?.meta.project;
            if (tProj) affectedProjSet.add(tProj);
          }
        }

        if (inlineCommentText || requestedLinks.length > 0) {
          updated = (await this.storage.getTicket(id)) || updated;
        }

        const snapStatus = await this.refreshProjectSnapshots(Array.from(affectedProjSet));
        const detailModified =
          args.summary !== undefined ||
          args.detail !== undefined ||
          args.detailMarkdown !== undefined;

        return {
          ...this.formatMcpTicketResponse(updated, {
            includeRaw: args.includeRaw,
            includePlan: args.includePlan,
            includeDetails: args.includeDetails,
            includeContent: args.includeContent,
            detailModified,
            mode: 'update',
          }),
          snapshotRefreshed: snapStatus.snapshotRefreshed,
          refreshedProjects: snapStatus.refreshedProjects,
        };
      }

      case 'add_comment': {
        const id = this.parseTicketId(args.ticketId ?? args.id, 'Ticket ID', args.project);
        let text = args.text ?? args.content ?? args.comment ?? args.message ?? args.body;
        if (!text && args.file) {
          const baseDir = this.activeWorkspaceRoot || this.options.workspaceRoot || process.cwd();
          const expandedFile = expandHome(String(args.file).trim()); const resolvedPath = path.resolve(baseDir, process.platform === 'win32' ? expandedFile : expandedFile.replace(/\\/g, '/'));
          if (!fs.existsSync(resolvedPath)) {
            throw new Error(`File not found: ${args.file}`);
          }
          if (!fs.statSync(resolvedPath).isFile()) {
            throw new Error(`Path is not a file: ${args.file}`);
          }
          const fileContent = fs.readFileSync(resolvedPath, 'utf-8');
          if (!fileContent.trim()) {
            throw new Error(`Comment file is empty: ${args.file}`);
          }
          text = fileContent;
        }
        if (!text || !text.trim()) {
          throw new Error('Comment text or file is required');
        }
        const comment = await this.storage.addComment(id, {
          text,
          author: args.author || 'Agent',
        });
        const ticket = await this.storage.getTicket(id);
        const pCode = ticket?.projectDescriptor?.code || ticket?.meta.project;
        const snapStatus = await this.refreshProjectSnapshots([pCode]);
        return {
          ...comment,
          ticketRevision: ticket?.meta?.revision,
          sha1: ticket?.sha1 || ticket?.meta?.sha1,
          snapshotRefreshed: snapStatus.snapshotRefreshed,
          refreshedProjects: snapStatus.refreshedProjects,
        };
      }

      case 'update_comment': {
        const id = this.parseTicketId(args.ticketId ?? args.id, 'Ticket ID', args.project);
        const rawCommentId = String(args.commentId ?? '').trim();
        if (!rawCommentId) {
          const err: any = new Error('Missing required parameter: commentId');
          err.code = -32602;
          throw err;
        }
        let text = args.text ?? args.content ?? args.comment ?? args.message ?? args.body;
        if (!text && args.file) {
          const baseDir = this.activeWorkspaceRoot || this.options.workspaceRoot || process.cwd();
          const expandedFile = expandHome(String(args.file).trim());
          const resolvedPath = path.resolve(
            baseDir,
            process.platform === 'win32' ? expandedFile : expandedFile.replace(/\\/g, '/')
          );
          if (!fs.existsSync(resolvedPath)) {
            throw new Error(`File not found: ${args.file}`);
          }
          if (!fs.statSync(resolvedPath).isFile()) {
            throw new Error(`Path is not a file: ${args.file}`);
          }
          const fileContent = fs.readFileSync(resolvedPath, 'utf-8');
          if (!fileContent.trim()) {
            throw new Error(`Comment file is empty: ${args.file}`);
          }
          text = fileContent;
        }
        if (!text || !String(text).trim()) {
          const err: any = new Error('Comment text or file is required');
          err.code = -32602;
          throw err;
        }
        const updatedComment = await this.storage.updateComment(
          id,
          rawCommentId,
          String(text),
          args.author ? { author: String(args.author) } : undefined
        );
        const ticket = await this.storage.getTicket(id);
        const pCode = ticket?.projectDescriptor?.code || ticket?.meta.project || args.project;
        const snapStatus = await this.refreshProjectSnapshots([pCode]);
        return {
          success: true,
          ...updatedComment,
          ticketRevision: ticket?.meta?.revision,
          sha1: ticket?.sha1 || ticket?.meta?.sha1,
          snapshotRefreshed: snapStatus.snapshotRefreshed,
          refreshedProjects: snapStatus.refreshedProjects,
        };
      }

      case 'delete_comment': {
        const id = this.parseTicketId(args.ticketId ?? args.id, 'Ticket ID', args.project);
        const rawCommentId = String(args.commentId ?? '').trim();
        if (!rawCommentId) {
          const err: any = new Error('Missing required parameter: commentId');
          err.code = -32602;
          throw err;
        }
        const deletedRes = await this.storage.deleteComment(id, rawCommentId);
        const ticket = await this.storage.getTicket(id);
        const pCode = ticket?.projectDescriptor?.code || ticket?.meta.project || args.project;
        const snapStatus = await this.refreshProjectSnapshots([pCode]);
        return {
          success: true,
          ...deletedRes,
          ticketRevision: ticket?.meta?.revision,
          sha1: ticket?.sha1 || ticket?.meta?.sha1,
          snapshotRefreshed: snapStatus.snapshotRefreshed,
          refreshedProjects: snapStatus.refreshedProjects,
        };
      }

      case 'list_milestones': {
        const milestones = await this.storage.listMilestones(args.project);
        const enrichedMilestones =
          milestones.length > 0
            ? attachMilestoneProgress(
                milestones,
                await this.storage.listTickets({ project: 'all' })
              )
            : [];
        await this.ensureProjectSnapshotsIfMissing([
          args.project,
          ...milestones.map((m) => m.project),
        ]);
        return enrichedMilestones;
      }

      case 'get_milestone': {
        const rawMilestoneId = args.id ?? args.milestoneId ?? args.ticketId;
        if (rawMilestoneId === undefined || rawMilestoneId === null || String(rawMilestoneId).trim() === '') {
          throw new Error('Milestone ID is required');
        }
        const m = await this.storage.getMilestone(rawMilestoneId, args.project);
        if (!m) throw new Error(`Milestone '${rawMilestoneId}' not found`);
        const rawTickets = await this.storage.listTickets({
          project: 'all',
          milestone: `${m.project}:${m.id}`,
        });
        await this.ensureProjectSnapshotsIfMissing([m.project]);
        const tickets = await Promise.all(
          rawTickets.map((t) =>
            this.formatMcpMilestoneTicket(t, {
              compact: args.compact,
              includeDetails: args.includeDetails,
              includeComments: args.includeComments,
              includePlan: args.includePlan,
              includeRaw: args.includeRaw,
            })
          )
        );
        const completedTickets = rawTickets.filter(
          (t) => t.meta.status === 'Completed' || (t.meta.status as string) === 'Complete'
        ).length;
        const totalTickets = rawTickets.length;
        const progressPercent = totalTickets > 0 ? Math.round((completedTickets / totalTickets) * 100) : 0;
        return {
          ...m,
          totalTickets,
          completedTickets,
          progressPercent,
          tickets,
        };
      }

      case 'create_milestone': {
        const created = await this.storage.createMilestone({
          title: args.title,
          projectCode: args.project,
          description: args.description,
          featureFlag: args.featureFlag,
          targetDate: args.targetDate,
          status: args.status,
        });
        const pCode = created.project || args.project;
        const snapStatus = await this.refreshProjectSnapshots([pCode]);
        return {
          ...created,
          snapshotRefreshed: snapStatus.snapshotRefreshed,
          refreshedProjects: snapStatus.refreshedProjects,
        };
      }

      case 'update_milestone': {
        const rawMilestoneId = args.id ?? args.milestoneId ?? args.ticketId;
        if (rawMilestoneId === undefined || rawMilestoneId === null || String(rawMilestoneId).trim() === '') {
          throw new Error('Milestone ID is required');
        }
        const updated = await this.storage.updateMilestone(rawMilestoneId, {
          title: args.title,
          description: args.description,
          featureFlag: args.featureFlag,
          targetDate: args.targetDate,
          status: args.status,
        }, args.project);
        const pCode = updated.project || args.project;
        const snapStatus = await this.refreshProjectSnapshots([pCode]);
        return {
          ...updated,
          snapshotRefreshed: snapStatus.snapshotRefreshed,
          refreshedProjects: snapStatus.refreshedProjects,
        };
      }

      case 'link_ticket': {
        return this.handleLinkTicket(args);
      }

      case 'unlink_ticket': {
        return this.handleUnlinkTicket(args);
      }

      case 'move_ticket': {
        const rawTargetProject = String(args.targetProject ?? args.to ?? '').trim();
        if (!rawTargetProject) {
          const err: any = new Error('Missing required parameter: targetProject');
          err.code = -32602;
          throw err;
        }
        const sourceProject = (args.sourceProject ?? args.project)?.trim();
        const rawIds: Array<number | string> =
          Array.isArray(args.ticketIds) && args.ticketIds.length > 0
            ? args.ticketIds
            : args.ticketId !== undefined && args.ticketId !== null
              ? [args.ticketId]
              : args.id !== undefined && args.id !== null
                ? [args.id]
                : [];
        if (rawIds.length === 0) {
          const err: any = new Error('Missing required parameter: ticketId or ticketIds');
          err.code = -32602;
          throw err;
        }
        const parsedTicketIds = rawIds.map((raw) =>
          this.parseTicketId(raw, 'Ticket ID', sourceProject)
        );
        const holder = args.holder || args.workerId;
        const author = args.author || holder || 'mcp-agent';
        const linkOriginal =
          args.linkOriginal !== undefined
            ? Boolean(args.linkOriginal)
            : args.link !== undefined
              ? Boolean(args.link)
              : true;

        const res = await this.storage.moveTickets({
          ticketIds: parsedTicketIds,
          targetProject: rawTargetProject,
          sourceProject,
          linkOriginal,
          milestoneMode: args.milestoneMode,
          milestone: args.milestone,
          keepRelease: Boolean(args.keepRelease),
          author,
          holder,
          force: Boolean(args.force),
          lastHash: args.lastHash,
        });

        const snapStatus = await this.refreshProjectSnapshots(res.affectedProjects);
        return {
          success: true,
          targetProject: res.targetProject,
          moved: res.moved.map((m) => ({
            fromKey: m.fromKey,
            fromProject: m.fromProject,
            fromId: m.fromId,
            toKey: m.toKey,
            toProject: m.toProject,
            toId: m.toId,
            title: m.title,
            linkedOriginal: m.linkedOriginal,
            milestone: m.milestone ?? null,
            ...(m.clonedMilestone
              ? { clonedMilestoneId: m.clonedMilestone.id, clonedMilestoneTitle: m.clonedMilestone.title }
              : {}),
            migratedLinksCount: m.migratedLinksCount,
            sourceSha1: m.sourceTicket.sha1,
            targetSha1: m.targetTicket.sha1,
            targetRevision: m.targetTicket.meta.revision,
          })),
          clonedMilestones: res.clonedMilestones,
          affectedProjects: res.affectedProjects,
          warnings: res.warnings,
          snapshotRefreshed: snapStatus.snapshotRefreshed,
          refreshedProjects: snapStatus.refreshedProjects,
        };
      }

      case 'claim_ticket': {
        const hasSingleSelector =
          (args.ticketId !== undefined && args.ticketId !== null && String(args.ticketId).trim() !== '') ||
          (args.id !== undefined && args.id !== null && String(args.id).trim() !== '');
        const rawBatchIds = args.ticketIds !== undefined ? args.ticketIds : args.ids;
        const hasBatchSelector = rawBatchIds !== undefined;

        if (hasSingleSelector && hasBatchSelector) {
          const err: any = new Error('Provide either ticketId/id or ticketIds/ids, not both.');
          err.code = -32602;
          throw err;
        }

        if (hasBatchSelector) {
          if (!Array.isArray(rawBatchIds) || rawBatchIds.length === 0) {
            const err: any = new Error('ticketIds must be a non-empty array of ticket IDs or prefixed keys');
            err.code = -32602;
            throw err;
          }
          const parsedIds: Array<string | number> = [];
          const seenParsed = new Set<string>();
          for (const raw of rawBatchIds) {
            const parsed = this.parseTicketId(raw, 'Ticket ID', args.project);
            const norm = String(parsed).trim().toLowerCase();
            if (!seenParsed.has(norm)) {
              seenParsed.add(norm);
              parsedIds.push(parsed);
            }
          }

          let projectCode = args.project?.trim();
          if (!projectCode) {
            const rawFirstStr = String(rawBatchIds[0] ?? '').trim().replace(/^#/, '');
            const prefixMatch = rawFirstStr.match(/^([a-zA-Z0-9]{1,8})[-_:]/);
            if (prefixMatch) {
              projectCode = prefixMatch[1];
            }
          }
          if (!projectCode) {
            projectCode = this.activeProjectCode || this.options.projectCode || this.activeConfig?.projectCode || this.options.config?.projectCode;
          }

          let targetWorktree = (args.worktree || args.workspace)?.trim();
          if (!targetWorktree && projectCode) {
            const projectRepoRoot = await this.resolveProjectRepoRoot(projectCode);
            if (projectRepoRoot) {
              targetWorktree =
                isPathInside(process.cwd(), projectRepoRoot) && isWorkspaceOrGitDir(process.cwd())
                  ? process.cwd()
                  : projectRepoRoot;
            }
          }
          if (!targetWorktree) {
            const wsRoot = this.activeWorkspaceRoot || this.options.workspaceRoot;
            if (wsRoot && isWorkspaceOrGitDir(wsRoot)) {
              targetWorktree = wsRoot;
            }
          }

          const identity = resolveWorkerIdentity({
            holder: args.holder || args.workerId,
            agentType: args.agentType || args.system || 'mcp-agent',
            sessionId: args.sessionId,
            branch: args.branch,
            worktree: targetWorktree,
          });

          const results = this.storage.claimTickets
            ? await this.storage.claimTickets({
                ticketIds: parsedIds,
                holder: identity.holder,
                agentType: identity.agentType,
                hostname: identity.hostname,
                sessionId: identity.sessionId,
                branch: identity.branch,
                worktree: identity.worktree,
                ttlMinutes: args.ttlMinutes,
                force: Boolean(args.force),
                project: args.project,
              })
            : await Promise.all(
                parsedIds.map((pid) =>
                  this.storage.claimTicket({
                    ticketId: pid,
                    holder: identity.holder,
                    agentType: identity.agentType,
                    hostname: identity.hostname,
                    sessionId: identity.sessionId,
                    branch: identity.branch,
                    worktree: identity.worktree,
                    ttlMinutes: args.ttlMinutes,
                    force: Boolean(args.force),
                    project: args.project,
                  })
                )
              );

          const affectedProjSet = new Set<string>();
          for (const res of results) {
            const pCode =
              res.ticket?.projectDescriptor?.code ||
              res.ticket?.meta?.project ||
              res.lease?.project ||
              args.project ||
              projectCode;
            if (pCode) affectedProjSet.add(pCode);
          }
          const snapStatus = await this.refreshProjectSnapshots(Array.from(affectedProjSet));
          return {
            success: true,
            count: results.length,
            claimed: results.map((res) => ({
              ticketKey: res.lease.ticketKey,
              renewed: res.renewed,
              overridden: res.overridden || false,
              revision: res.ticket.meta.revision,
              sha1: res.ticket.sha1,
              lease: this.sanitizeMcpLease(res.lease),
              ticket: {
                id: res.ticket.meta.id,
                project: res.ticket.meta.project,
                title: res.ticket.meta.title,
                status: res.ticket.meta.status,
                revision: res.ticket.meta.revision,
                sha1: res.ticket.sha1,
              },
            })),
            affectedProjects: Array.from(affectedProjSet),
            snapshotRefreshed: snapStatus.snapshotRefreshed,
            refreshedProjects: snapStatus.refreshedProjects,
          };
        }

        const rawTicketArg = args.ticketId ?? args.id;
        const parsedTicketId = this.parseTicketId(rawTicketArg, 'Ticket ID', args.project);

        let projectCode = args.project?.trim();
        if (!projectCode) {
          const rawIdStr = String(rawTicketArg ?? '').trim().replace(/^#/, '');
          const prefixMatch = rawIdStr.match(/^([a-zA-Z0-9]{1,8})[-_:]/);
          if (prefixMatch) {
            projectCode = prefixMatch[1];
          }
        }
        if (!projectCode) {
          try {
            const ticket = await this.storage.getTicket(parsedTicketId);
            if (ticket?.meta?.project) {
              projectCode = ticket.meta.project;
            }
          } catch {}
        }
        if (!projectCode) {
          projectCode = this.activeProjectCode || this.options.projectCode || this.activeConfig?.projectCode || this.options.config?.projectCode;
        }

        let targetWorktree = (args.worktree || args.workspace)?.trim();
        if (!targetWorktree && projectCode) {
          const projectRepoRoot = await this.resolveProjectRepoRoot(projectCode);
          if (projectRepoRoot) {
            targetWorktree =
              isPathInside(process.cwd(), projectRepoRoot) && isWorkspaceOrGitDir(process.cwd())
                ? process.cwd()
                : projectRepoRoot;
          }
        }
        if (!targetWorktree) {
          const wsRoot = this.activeWorkspaceRoot || this.options.workspaceRoot;
          if (wsRoot && isWorkspaceOrGitDir(wsRoot)) {
            targetWorktree = wsRoot;
          }
        }
        const identity = resolveWorkerIdentity({
          holder: args.holder || args.workerId,
          agentType: args.agentType || args.system || 'mcp-agent',
          sessionId: args.sessionId,
          branch: args.branch,
          worktree: targetWorktree,
        });
        const res = await this.storage.claimTicket({
          ticketId: parsedTicketId,
          holder: identity.holder,
          agentType: identity.agentType,
          hostname: identity.hostname,
          sessionId: identity.sessionId,
          branch: identity.branch,
          worktree: identity.worktree,
          ttlMinutes: args.ttlMinutes,
          force: Boolean(args.force),
          project: args.project,
        });
        const pCode = res.ticket?.projectDescriptor?.code || res.ticket?.meta?.project || res.lease?.project || args.project || projectCode;
        const snapStatus = await this.refreshProjectSnapshots([pCode]);
        return {
          success: true,
          renewed: res.renewed,
          overridden: res.overridden || false,
          revision: res.ticket.meta.revision,
          sha1: res.ticket.sha1,
          snapshotRefreshed: snapStatus.snapshotRefreshed,
          refreshedProjects: snapStatus.refreshedProjects,
          lease: this.sanitizeMcpLease(res.lease),
          ticket: {
            id: res.ticket.meta.id,
            project: res.ticket.meta.project,
            title: res.ticket.meta.title,
            status: res.ticket.meta.status,
            revision: res.ticket.meta.revision,
            sha1: res.ticket.sha1,
          },
        };
      }

      case 'renew_lease': {
        const hasSingleSelector =
          (args.ticketId !== undefined && args.ticketId !== null && String(args.ticketId).trim() !== '') ||
          (args.id !== undefined && args.id !== null && String(args.id).trim() !== '');
        const rawBatchIds = args.ticketIds !== undefined ? args.ticketIds : args.ids;
        const hasBatchSelector = rawBatchIds !== undefined;

        if (hasSingleSelector && hasBatchSelector) {
          const err: any = new Error('Provide either ticketId/id or ticketIds/ids, not both.');
          err.code = -32602;
          throw err;
        }

        const explicitHolder = args.holder || args.workerId;
        const identity = resolveWorkerIdentity({
          holder: explicitHolder,
          sessionId: args.sessionId,
        });

        if (hasBatchSelector) {
          if (!Array.isArray(rawBatchIds) || rawBatchIds.length === 0) {
            const err: any = new Error('ticketIds must be a non-empty array of ticket IDs or prefixed keys');
            err.code = -32602;
            throw err;
          }
          const parsedIds: Array<string | number> = [];
          const seenParsed = new Set<string>();
          for (const raw of rawBatchIds) {
            const parsed = this.parseTicketId(raw, 'Ticket ID', args.project);
            const norm = String(parsed).trim().toLowerCase();
            if (!seenParsed.has(norm)) {
              seenParsed.add(norm);
              parsedIds.push(parsed);
            }
          }

          const leases = this.storage.renewLeases
            ? await this.storage.renewLeases({
                ticketIds: parsedIds,
                holder: explicitHolder,
                hostname: identity.hostname,
                sessionId: identity.sessionId,
                ttlMinutes: args.ttlMinutes,
                force: Boolean(args.force),
                project: args.project,
              })
            : await Promise.all(
                parsedIds.map((pid) =>
                  this.storage.renewLease({
                    ticketId: pid,
                    holder: explicitHolder,
                    hostname: identity.hostname,
                    sessionId: identity.sessionId,
                    ttlMinutes: args.ttlMinutes,
                    force: Boolean(args.force),
                    project: args.project,
                  })
                )
              );

          const affectedProjSet = new Set<string>();
          for (const l of leases) {
            const pCode = l?.project || args.project;
            if (pCode) affectedProjSet.add(pCode);
          }
          const snapStatus = await this.refreshProjectSnapshots(Array.from(affectedProjSet));
          return {
            success: true,
            count: leases.length,
            leases: leases.map((l) => this.sanitizeMcpLease(l)),
            affectedProjects: Array.from(affectedProjSet),
            snapshotRefreshed: snapStatus.snapshotRefreshed,
            refreshedProjects: snapStatus.refreshedProjects,
          };
        }

        const lease = await this.storage.renewLease({
          ticketId: this.parseTicketId(args.ticketId ?? args.id, 'Ticket ID', args.project),
          holder: explicitHolder,
          hostname: identity.hostname,
          sessionId: identity.sessionId,
          ttlMinutes: args.ttlMinutes,
          force: Boolean(args.force),
          project: args.project,
        });
        const pCode = lease?.project || args.project;
        const snapStatus = await this.refreshProjectSnapshots([pCode]);
        return {
          success: true,
          snapshotRefreshed: snapStatus.snapshotRefreshed,
          refreshedProjects: snapStatus.refreshedProjects,
          lease: this.sanitizeMcpLease(lease),
        };
      }

      case 'release_ticket': {
        const hasSingleSelector =
          (args.ticketId !== undefined && args.ticketId !== null && String(args.ticketId).trim() !== '') ||
          (args.id !== undefined && args.id !== null && String(args.id).trim() !== '');
        const rawBatchIds = args.ticketIds !== undefined ? args.ticketIds : args.ids;
        const hasBatchSelector = rawBatchIds !== undefined;

        if (hasSingleSelector && hasBatchSelector) {
          const err: any = new Error('Provide either ticketId/id or ticketIds/ids, not both.');
          err.code = -32602;
          throw err;
        }

        const holder = args.holder || args.workerId;
        const identity = resolveWorkerIdentity({
          holder,
          sessionId: args.sessionId,
        });

        const finalStatus = (args.finalStatus || args.status) as TicketStatus | undefined;
        const releaseCommits =
          args.commits === null
            ? null
            : [
                ...(Array.isArray(args.commits) ? args.commits : args.commits !== undefined ? [args.commits] : []),
                ...(Array.isArray(args.commit) ? args.commit : args.commit !== undefined ? [args.commit] : []),
              ];
        const releaseRemoveCommits = [
          ...(Array.isArray(args.removeCommits) ? args.removeCommits : []),
          ...(Array.isArray(args.unlinkCommit)
            ? args.unlinkCommit
            : args.unlinkCommit !== undefined
              ? [args.unlinkCommit]
              : []),
        ];
        const releasePrs =
          args.prs === null
            ? null
            : [
                ...(Array.isArray(args.prs) ? args.prs : args.prs !== undefined ? [args.prs] : []),
                ...(Array.isArray(args.pr) ? args.pr : args.pr !== undefined ? [args.pr] : []),
                ...(Array.isArray(args.pullRequest)
                  ? args.pullRequest
                  : args.pullRequest !== undefined
                    ? [args.pullRequest]
                    : []),
              ];
        const releaseRemovePrs = [
          ...(Array.isArray(args.removePrs) ? args.removePrs : []),
          ...(Array.isArray(args.unlinkPr)
            ? args.unlinkPr
            : args.unlinkPr !== undefined
              ? [args.unlinkPr]
              : []),
        ];
        const hasReleaseProvenance =
          args.release !== undefined ||
          args.branch !== undefined ||
          releaseCommits === null ||
          (Array.isArray(releaseCommits) && releaseCommits.length > 0) ||
          releaseRemoveCommits.length > 0 ||
          releasePrs === null ||
          (Array.isArray(releasePrs) && releasePrs.length > 0) ||
          releaseRemovePrs.length > 0;

        if (hasBatchSelector) {
          if (!Array.isArray(rawBatchIds) || rawBatchIds.length === 0) {
            const err: any = new Error('ticketIds must be a non-empty array of ticket IDs or prefixed keys');
            err.code = -32602;
            throw err;
          }
          const parsedIds: Array<string | number> = [];
          const seenParsed = new Set<string>();
          for (const raw of rawBatchIds) {
            const parsed = this.parseTicketId(raw, 'Ticket ID', args.project);
            const norm = String(parsed).trim().toLowerCase();
            if (!seenParsed.has(norm)) {
              seenParsed.add(norm);
              parsedIds.push(parsed);
            }
          }

          const affectedProjSet = new Set<string>();
          let mutatedAny = false;
          let refreshed = false;

          try {
            const releaseResults = this.storage.releaseTickets
              ? await this.storage.releaseTickets({
                  ticketIds: parsedIds,
                  holder,
                  hostname: identity.hostname,
                  sessionId: identity.sessionId,
                  force: Boolean(args.force),
                  project: args.project,
                })
              : await Promise.all(
                  parsedIds.map((pid) =>
                    this.storage.releaseTicket({
                      ticketId: pid,
                      holder,
                      hostname: identity.hostname,
                      sessionId: identity.sessionId,
                      force: Boolean(args.force),
                      project: args.project,
                    })
                  )
                );
            mutatedAny = releaseResults.some((r) => r.released);

            for (const r of releaseResults) {
              let pCode = args.project;
              if (!pCode && r.ticketKey) {
                const match = String(r.ticketKey).match(/^([a-zA-Z0-9]+)-/);
                if (match) pCode = match[1];
              }
              if (!pCode && r.previousLease?.project) {
                pCode = r.previousLease.project;
              }
              if (pCode) affectedProjSet.add(pCode);
            }

            const updatedByKey = new Map<string, EsedreTicket>();
            if (finalStatus || hasReleaseProvenance) {
              const isTerminalStatus = finalStatus === 'Completed' || finalStatus === 'Rejected';
              const baseUpdates: any = {
                ...(finalStatus ? { status: finalStatus } : {}),
                ...(isTerminalStatus ? { isActivePlanning: false } : {}),
                ...(args.release !== undefined ? { release: args.release } : {}),
                ...(args.branch !== undefined ? { branch: args.branch } : {}),
                ...(releaseCommits === null || (Array.isArray(releaseCommits) && releaseCommits.length > 0)
                  ? { commits: releaseCommits }
                  : {}),
                ...(releaseRemoveCommits.length > 0
                  ? { removeCommits: releaseRemoveCommits.map((v) => String(v)) }
                  : {}),
                ...(releasePrs === null || (Array.isArray(releasePrs) && releasePrs.length > 0)
                  ? { prs: releasePrs }
                  : {}),
                ...(releaseRemovePrs.length > 0 ? { removePrs: releaseRemovePrs } : {}),
              };
              const groups = new Map<string, { keys: string[]; defaultBranch?: string; author: string }>();
              for (const r of releaseResults) {
                const defBranch =
                  finalStatus === 'Completed' && args.branch === undefined ? r.previousLease?.branch : undefined;
                const effectiveAuthor = holder || r.previousLease?.holder || 'mcp-agent';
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
                if (this.storage.updateTickets && grp.keys.length > 1) {
                  const updatedList = await this.storage.updateTickets(grp.keys, groupUpdates);
                  mutatedAny = true;
                  for (const t of updatedList) {
                    const pCode = t.projectDescriptor?.code || t.meta.project;
                    if (pCode) affectedProjSet.add(pCode);
                    const key = `${pCode}-${t.meta.id}`.toLowerCase();
                    updatedByKey.set(key, t);
                    if (finalStatus && t.meta.links) {
                      for (const lnk of t.meta.links) {
                        if (lnk.targetProject) affectedProjSet.add(lnk.targetProject);
                      }
                    }
                  }
                } else {
                  for (const key of grp.keys) {
                    const t = await this.storage.updateTicket(key, groupUpdates);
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

            if (args.notes) {
              for (const r of releaseResults) {
                await this.storage.addComment(r.ticketKey, {
                  author: holder || r.previousLease?.holder || 'mcp-agent',
                  text: args.notes,
                });
                mutatedAny = true;
              }
            }

            const snapStatus = await this.refreshProjectSnapshots(Array.from(affectedProjSet));
            refreshed = true;

            return {
              success: true,
              count: releaseResults.length,
              released: releaseResults.map((r) => {
                const updatedTicket = updatedByKey.get(r.ticketKey.toLowerCase());
                return {
                  ...r,
                  ...(r.previousLease ? { previousLease: this.sanitizeMcpLease(r.previousLease) } : {}),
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
              }),
              affectedProjects: Array.from(affectedProjSet),
              snapshotRefreshed: snapStatus.snapshotRefreshed,
              refreshedProjects: snapStatus.refreshedProjects,
            };
          } finally {
            if (mutatedAny && !refreshed && affectedProjSet.size > 0) {
              try {
                await this.refreshProjectSnapshots(Array.from(affectedProjSet));
              } catch {}
            }
          }
        }

        const parsedId = this.parseTicketId(args.ticketId ?? args.id, 'Ticket ID', args.project);
        const res = await this.storage.releaseTicket({
          ticketId: parsedId,
          holder,
          hostname: identity.hostname,
          sessionId: identity.sessionId,
          force: Boolean(args.force),
          project: args.project,
        });

        let updatedTicket: EsedreTicket | undefined;
        if (finalStatus || hasReleaseProvenance) {
          const isTerminalStatus = finalStatus === 'Completed' || finalStatus === 'Rejected';
          updatedTicket = await this.storage.updateTicket(res.ticketKey || parsedId, {
            ...(finalStatus ? { status: finalStatus } : {}),
            ...(isTerminalStatus ? { isActivePlanning: false } : {}),
            ...(finalStatus === 'Completed' && res.previousLease?.branch
              ? { defaultBranch: res.previousLease.branch }
              : {}),
            ...(args.release !== undefined ? { release: args.release } : {}),
            ...(args.branch !== undefined ? { branch: args.branch } : {}),
            ...(releaseCommits === null || (Array.isArray(releaseCommits) && releaseCommits.length > 0)
              ? { commits: releaseCommits }
              : {}),
            ...(releaseRemoveCommits.length > 0
              ? { removeCommits: releaseRemoveCommits.map((v) => String(v)) }
              : {}),
            ...(releasePrs === null || (Array.isArray(releasePrs) && releasePrs.length > 0)
              ? { prs: releasePrs }
              : {}),
            ...(releaseRemovePrs.length > 0 ? { removePrs: releaseRemovePrs } : {}),
            author: holder || res.previousLease?.holder || 'mcp-agent',
          });
        }
        if (args.notes) {
          await this.storage.addComment(res.ticketKey || parsedId, {
            author: holder || res.previousLease?.holder || 'mcp-agent',
            text: args.notes,
          });
        }
        let pCode = args.project;
        if (!pCode && res.ticketKey) {
          const match = String(res.ticketKey).match(/^([a-zA-Z0-9]+)-/);
          if (match) pCode = match[1];
        }
        if (!pCode && res.previousLease?.project) {
          pCode = res.previousLease.project;
        }
        if (!pCode) {
          const ticket = updatedTicket || (await this.storage.getTicket(parsedId));
          pCode = ticket?.projectDescriptor?.code || ticket?.meta.project;
        }
        const releaseLinkedProjects =
          finalStatus && updatedTicket?.meta?.links
            ? updatedTicket.meta.links.map((l) => l.targetProject)
            : [];
        const snapStatus = await this.refreshProjectSnapshots([pCode, ...releaseLinkedProjects]);
        return {
          success: true,
          ...res,
          snapshotRefreshed: snapStatus.snapshotRefreshed,
          refreshedProjects: snapStatus.refreshedProjects,
          ...(res.previousLease ? { previousLease: this.sanitizeMcpLease(res.previousLease) } : {}),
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
      }

      case 'list_leases': {
        const leases = await this.storage.listLeases(args.project);
        return {
          total: leases.length,
          leases: leases.map((l) => this.sanitizeMcpLease(l)),
        };
      }

      case 'release_notes': {
        const rawRelease = typeof args.release === 'string' ? args.release.trim() : '';
        if (!rawRelease || rawRelease.toLowerCase() === 'all') {
          if (!this.storage.listReleases) {
            throw new Error('Release rollups are not supported by the active storage adapter.');
          }
          const report = await this.storage.listReleases(args.project);
          await this.ensureProjectSnapshotsIfMissing([
            args.project,
            ...report.releases.map((r) => r.project),
          ]);
          return report;
        }
        if (!this.storage.getReleaseNotes) {
          throw new Error('Release notes compilation is not supported by the active storage adapter.');
        }
        const report = await this.storage.getReleaseNotes({
          project: args.project,
          release: rawRelease,
          format: args.format === 'md' ? 'md' : 'json',
          includeCommits: args.includeCommits !== undefined ? Boolean(args.includeCommits) : true,
        });
        await this.ensureProjectSnapshotsIfMissing([args.project, report.project]);
        return report;
      }

      case 'cut_release': {
        if (!args.version || typeof args.version !== 'string' || !args.version.trim()) {
          const err: any = new Error('Missing required parameter: version');
          err.code = -32602;
          throw err;
        }
        if (!this.storage.cutRelease) {
          throw new Error('Release cutting is not supported by the active storage adapter.');
        }
        const targetProject =
          args.project ||
          this.activeProjectCode ||
          this.options.projectCode ||
          this.activeConfig?.projectCode ||
          this.options.config?.projectCode;
        const result = await this.storage.cutRelease({
          version: args.version,
          project: targetProject,
          ticketIds: Array.isArray(args.ticketIds) ? args.ticketIds : undefined,
          branch: args.branch,
          tag: args.tag,
          notes: args.notes,
          dryRun: Boolean(args.dryRun),
          author: args.author || 'mcp-agent',
        });
        if (result.dryRun) {
          return {
            ...result,
            snapshotRefreshed: false,
            refreshedProjects: [],
          };
        }
        const snapStatus = await this.refreshProjectSnapshots([result.project]);
        return {
          ...result,
          snapshotRefreshed: snapStatus.snapshotRefreshed,
          refreshedProjects: snapStatus.refreshedProjects,
        };
      }

      case 'refresh':
      case 'refresh_snapshot':
      case 'snapshot': {
        const includePlans = Boolean(args.includePlans ?? args.includePlan);
        const rawProjectArg =
          (typeof args.project === 'string' && args.project.trim() ? args.project.trim() : undefined) ||
          (typeof args.projectCode === 'string' && args.projectCode.trim() ? args.projectCode.trim() : undefined);

        const explicitProjectsList: string[] = [];
        const hasProjectsArray = Array.isArray(args.projects);
        if (hasProjectsArray) {
          for (const item of args.projects) {
            if (item !== undefined && item !== null) {
              for (const part of String(item).split(',')) {
                const trimmed = part.trim();
                if (trimmed) explicitProjectsList.push(trimmed);
              }
            }
          }
        }
        if (rawProjectArg) {
          for (const part of rawProjectArg.split(',')) {
            const trimmed = part.trim();
            if (trimmed) explicitProjectsList.push(trimmed);
          }
        }

        const dedupedRequested: string[] = [];
        const seenReq = new Set<string>();
        for (const c of explicitProjectsList) {
          const lower = c.toLowerCase();
          if (!seenReq.has(lower)) {
            seenReq.add(lower);
            dedupedRequested.push(c);
          }
        }

        const isAllRequested = dedupedRequested.some((c) => c.toLowerCase() === 'all');

        if (isAllRequested) {
          const authorizedProjects = await this.storage.getProjects();
          const projectSummaries: Array<Record<string, any>> = [];
          const refreshedProjects: string[] = [];
          let totalRefreshedCount = 0;

          for (const proj of authorizedProjects) {
            const snapRes = await this.executeSingleProjectSnapshot(proj.code, includePlans);
            totalRefreshedCount += snapRes.refreshedCount;
            if (snapRes.writtenToDisk) {
              refreshedProjects.push(snapRes.projectCode);
            }
            projectSummaries.push(snapRes);
          }

          return {
            success: true,
            version: CURRENT_ESEDRE_VERSION,
            projectCode: 'all',
            writtenToDisk: totalRefreshedCount > 0,
            refreshedCount: totalRefreshedCount,
            refreshedProjects,
            includePlans,
            projects: projectSummaries,
            generatedAt: new Date().toISOString(),
          };
        }

        if (hasProjectsArray && dedupedRequested.length === 0) {
          throw new Error('At least one project code is required when passing projects[]');
        }

        if (hasProjectsArray || dedupedRequested.length > 1) {
          // Atomic pre-flight authorization & existence verification before writing any snapshot
          const visibleProjects = await this.storage.getProjects();
          const canonicalTargets: string[] = [];
          for (const reqCode of dedupedRequested) {
            // SecurityFilter throws EsedreAuthorizationError (-32603) here if unauthorized,
            // identically whether the project exists on disk or not (zero probing side channel).
            await this.storage.listTickets({ project: reqCode });
            const matched = visibleProjects.find((p) => p.code.toLowerCase() === reqCode.toLowerCase());
            if (visibleProjects.length > 0 && !matched) {
              throw new Error(`Project '${reqCode}' not found`);
            }
            canonicalTargets.push(matched?.code || reqCode);
          }

          const projectSummaries: Array<Record<string, any>> = [];
          const refreshedProjects: string[] = [];
          let totalRefreshedCount = 0;

          for (const code of canonicalTargets) {
            const snapRes = await this.executeSingleProjectSnapshot(code, includePlans);
            totalRefreshedCount += snapRes.refreshedCount;
            if (snapRes.writtenToDisk) {
              refreshedProjects.push(snapRes.projectCode);
            }
            projectSummaries.push(snapRes);
          }

          return {
            success: true,
            version: CURRENT_ESEDRE_VERSION,
            projectCode: canonicalTargets.length === 1 ? canonicalTargets[0] : canonicalTargets.join(','),
            writtenToDisk: totalRefreshedCount > 0,
            refreshedCount: totalRefreshedCount,
            refreshedProjects,
            includePlans,
            projects: projectSummaries,
            generatedAt: new Date().toISOString(),
          };
        }

        let targetProject =
          dedupedRequested[0] ||
          this.activeProjectCode ||
          this.options.projectCode ||
          this.activeConfig?.projectCode ||
          this.options.config?.projectCode;

        if (!targetProject || targetProject.trim().toLowerCase() === 'all') {
          const authorizedProjects = await this.storage.getProjects();
          if (authorizedProjects.length === 1) {
            targetProject = authorizedProjects[0].code;
          } else {
            throw new Error('Project code is required (pass project or configure projectCode in esedre.json)');
          }
        }

        const singleRes = await this.executeSingleProjectSnapshot(targetProject.trim(), includePlans);
        return {
          ...singleRes,
          refreshedProjects: singleRes.writtenToDisk ? [singleRes.projectCode] : [],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }
}

