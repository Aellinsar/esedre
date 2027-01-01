import {
  EsedreTicket,
  TicketMeta,
  ProjectDescriptor,
  TicketComment,
  UpdateProjectInput,
  RenameProjectCodeInput,
  RenameProjectCodeResult,
  Milestone,
  CreateMilestoneInput,
  UpdateMilestoneInput,
  ReleaseListReport,
  ReleaseNotesReport,
  GetReleaseNotesOptions,
  CutReleaseInput,
  CutReleaseResult,
  TicketLinkRelation,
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
  GitSyncStatusReport,
  GitSyncResult,
} from './types.js';
import {
  StorageAdapter,
  CreateTicketInput,
  UpdateTicketInput,
  UpdateTicketsOptions,
  ListTicketsFilter,
  RegisterProjectInput,
  DuplicateProjectWarning,
  SyncDataHubCallOptions,
  MoveTicketsInput,
  MoveTicketsResult,
} from './storage/adapter.js';
import { EsedreConfig, isProjectAuthorized, EsedreAuthorizationError } from './config.js';
import { isPathInside } from './utils/identity.js';
import { isCompletedStatus, renderReleaseNotesMarkdown } from './utils/releases.js';

export class SecurityFilter implements StorageAdapter {
  constructor(
    private readonly target: StorageAdapter,
    private readonly config: EsedreConfig = {}
  ) {}

  public getTargetStorage(): StorageAdapter {
    return this.target;
  }

  public getConfig(): EsedreConfig {
    return this.config;
  }

  public getDuplicateProjectWarnings(): DuplicateProjectWarning[] {
    return this.target.getDuplicateProjectWarnings ? this.target.getDuplicateProjectWarnings() : [];
  }

  public getProjectRepoRoot(projectCode: string): string | undefined {
    if (!isProjectAuthorized(projectCode, this.config.allowedProjects)) {
      return undefined;
    }
    return this.target.getProjectRepoRoot ? this.target.getProjectRepoRoot(projectCode) : undefined;
  }

  public getWorkspaceRoot(): string | undefined {
    return this.target.getWorkspaceRoot ? this.target.getWorkspaceRoot() : undefined;
  }

  public async prewarmCache(options?: { chunkSize?: number }): Promise<void> {
    if (this.target.prewarmCache) {
      await this.target.prewarmCache(options);
    } else {
      await this.target.listTickets({});
    }
  }

  public getCacheGeneration(): number {
    return this.target.getCacheGeneration ? this.target.getCacheGeneration() : 0;
  }

  public closeWatchers(): void {
    if (this.target.closeWatchers) {
      this.target.closeWatchers();
    }
  }

  public async getProjects(): Promise<ProjectDescriptor[]> {
    const projs = await this.target.getProjects();
    if (!this.config.allowedProjects || this.config.allowedProjects.length === 0) {
      return projs;
    }
    return projs.filter((p) => isProjectAuthorized(p.code, this.config.allowedProjects));
  }

  public async registerProject(input: RegisterProjectInput): Promise<ProjectDescriptor> {
    const proj = await this.target.registerProject(input);
    if (this.config.allowedProjects && !this.config.allowedProjects.includes('*')) {
      const upper = proj.code.toUpperCase();
      if (!this.config.allowedProjects.some((p) => p.toUpperCase() === upper)) {
        this.config.allowedProjects.push(proj.code);
      }
    }
    return proj;
  }

  public async updateProject(input: UpdateProjectInput): Promise<ProjectDescriptor> {
    if (!isProjectAuthorized(input.code, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(input.code);
    }
    return this.target.updateProject(input);
  }

  public async renameProjectCode(input: RenameProjectCodeInput): Promise<RenameProjectCodeResult> {
    if (!isProjectAuthorized(input.oldCode, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(input.oldCode);
    }
    const result = await this.target.renameProjectCode(input);
    if (this.config.allowedProjects && !this.config.allowedProjects.includes('*')) {
      const oldUpper = input.oldCode.toUpperCase();
      const idx = this.config.allowedProjects.findIndex((p) => p.toUpperCase() === oldUpper);
      if (idx >= 0) {
        this.config.allowedProjects[idx] = result.newCode;
      }
    }
    return result;
  }

  private redactLease(lease?: TicketLease | null): TicketLease | undefined {
    if (!lease) return undefined;
    if (!lease.worktree) return { ...lease };
    const wsRoot = this.getWorkspaceRoot();
    if (wsRoot && isPathInside(lease.worktree, wsRoot)) {
      return { ...lease };
    }
    const { worktree: _worktree, ...clean } = lease;
    return clean;
  }

  private redactLinks(ticket: EsedreTicket): EsedreTicket {
    let clonedTicket: EsedreTicket = ticket;
    if (ticket.lease || ticket.meta?.lease) {
      const redactedTopLease = this.redactLease(ticket.lease);
      const redactedMetaLease = this.redactLease(ticket.meta?.lease);
      clonedTicket = {
        ...ticket,
        ...(redactedTopLease ? { lease: redactedTopLease } : {}),
        meta: {
          ...ticket.meta,
          ...(redactedMetaLease ? { lease: redactedMetaLease } : {}),
        },
      };
    }

    if (!clonedTicket.links || clonedTicket.links.length === 0) return clonedTicket;
    if (!this.config.allowedProjects || this.config.allowedProjects.includes('*')) {
      return clonedTicket;
    }
    const redactedLinks = clonedTicket.links.map((link) => {
      if (link.targetProject && !isProjectAuthorized(link.targetProject, this.config.allowedProjects)) {
        const copy = { ...link, targetTitle: '[Restricted Project]', isResolved: false };
        delete copy.targetType;
        delete copy.targetStatus;
        delete copy.targetPriority;
        delete copy.isBlockedByUncompleted;
        return copy;
      }
      return link;
    });
    return {
      ...clonedTicket,
      links: redactedLinks,
    };
  }

  public async listTickets(filter?: ListTicketsFilter): Promise<EsedreTicket[]> {
    if (
      filter?.project &&
      filter.project.trim().toLowerCase() !== 'all' &&
      !isProjectAuthorized(filter.project, this.config.allowedProjects)
    ) {
      throw new EsedreAuthorizationError(filter.project);
    }
    const pushdownFilter: ListTicketsFilter | undefined =
      this.config.allowedProjects &&
      this.config.allowedProjects.length > 0 &&
      !this.config.allowedProjects.includes('*')
        ? { ...(filter || {}), allowedProjects: this.config.allowedProjects }
        : filter;
    const tickets = await this.target.listTickets(pushdownFilter);
    if (!this.config.allowedProjects || this.config.allowedProjects.length === 0) {
      return tickets.map((t) => this.redactLinks(t));
    }
    return tickets
      .filter((t) => {
        const code = t.projectDescriptor?.code || t.meta.project;
        if (!code) return true;
        return isProjectAuthorized(code, this.config.allowedProjects);
      })
      .map((t) => this.redactLinks(t));
  }

  private async resolveTicketLookup(
    id: number | string,
    project?: string
  ): Promise<{ lookupId: number | string; ticket: EsedreTicket | null }> {
    const cleanId = String(id).trim().replace(/^#/, '');
    const explicitMatch = cleanId.match(/^([a-zA-Z0-9]{1,8})-\d+$/);
    const explicitProj =
      project && project.trim() && project.trim().toLowerCase() !== 'all'
        ? project.trim()
        : explicitMatch?.[1];
    if (explicitProj && !isProjectAuthorized(explicitProj, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(explicitProj);
    }

    if (project && project.trim() && project.trim().toLowerCase() !== 'all') {
      const qualified = this.qualifyTicketId(id, project);
      const ticket = await this.target.getTicket(qualified);
      return { lookupId: qualified, ticket };
    }
    try {
      const ticket = await this.target.getTicket(id);
      if (ticket) {
        return { lookupId: id, ticket };
      }
    } catch (err: any) {
      if (this.config.projectCode && /Ambiguous ticket/i.test(String(err?.message || ''))) {
        const qualified = this.qualifyTicketId(id);
        const ticket = await this.target.getTicket(qualified);
        return { lookupId: qualified, ticket };
      }
      throw err;
    }

    const qualified = this.qualifyTicketId(id);
    if (qualified !== id) {
      const ticket = await this.target.getTicket(qualified);
      if (ticket) {
        return { lookupId: qualified, ticket };
      }
    }
    return { lookupId: id, ticket: null };
  }

  public async getTicket(id: number | string): Promise<EsedreTicket | null> {
    const { ticket } = await this.resolveTicketLookup(id);
    if (!ticket) return null;
    const code = ticket.projectDescriptor?.code || ticket.meta.project;
    if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(code);
    }
    return this.redactLinks(ticket);
  }

  private async assertTicketIdentifierAuthorized(
    id: number | string,
    fallbackProject?: string
  ): Promise<number | string> {
    if (!this.config.allowedProjects || this.config.allowedProjects.length === 0 || this.config.allowedProjects.includes('*')) {
      return this.qualifyTicketId(id, fallbackProject);
    }
    const { lookupId, ticket } = await this.resolveTicketLookup(id, fallbackProject);
    if (ticket) {
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
    }
    return lookupId;
  }

  public async assertInlineLinksAuthorized(
    links: Array<{ targetTicketId?: number | string; targetId?: number | string; targetKey?: string; targetProject?: string }> | undefined,
    fallbackProject?: string
  ): Promise<void> {
    if (!Array.isArray(links) || links.length === 0) return;
    if (!this.config.allowedProjects || this.config.allowedProjects.length === 0 || this.config.allowedProjects.includes('*')) {
      return;
    }
    for (const link of links) {
      if (!link || typeof link !== 'object') continue;
      if (link.targetProject && !isProjectAuthorized(link.targetProject, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(link.targetProject);
      }
      const rawTarget = link.targetTicketId ?? link.targetId ?? link.targetKey;
      if (rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim() !== '') {
        await this.assertTicketIdentifierAuthorized(rawTarget, fallbackProject);
      }
    }
  }

  public async createTicket(input: CreateTicketInput): Promise<EsedreTicket> {
    const targetCode = input.projectCode || input.project || this.config.projectCode;
    if (targetCode && !isProjectAuthorized(targetCode, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(targetCode);
    }
    await this.assertInlineLinksAuthorized(input.links, targetCode);
    const created = await this.target.createTicket({
      ...input,
      ...(targetCode ? { projectCode: targetCode } : {}),
    });
    return this.redactLinks(created);
  }

  public async createTickets(inputs: CreateTicketInput[]): Promise<EsedreTicket[]> {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      return [];
    }
    const prepared: CreateTicketInput[] = [];
    for (const item of inputs) {
      const targetCode = item.projectCode || item.project || this.config.projectCode;
      if (targetCode && !isProjectAuthorized(targetCode, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(targetCode);
      }
      await this.assertInlineLinksAuthorized(item.links, targetCode);
      prepared.push({
        ...item,
        ...(targetCode ? { projectCode: targetCode } : {}),
      });
    }
    if (this.target.createTickets) {
      const createdList = await this.target.createTickets(prepared);
      return createdList.map((t) => this.redactLinks(t));
    }
    const results: EsedreTicket[] = [];
    for (const item of prepared) {
      const created = await this.target.createTicket(item);
      results.push(this.redactLinks(created));
    }
    return results;
  }

  public async updateTicket(id: number | string, updates: UpdateTicketInput, lastHash?: string): Promise<EsedreTicket> {
    const { lookupId, ticket: existing } = await this.resolveTicketLookup(id, updates.project);
    const existingCode = existing?.projectDescriptor?.code || existing?.meta.project;
    if (existingCode && !isProjectAuthorized(existingCode, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(existingCode);
    }
    if (updates.project && !isProjectAuthorized(updates.project, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(updates.project);
    }
    await this.assertInlineLinksAuthorized(updates.links, updates.project || existingCode);
    const updated = await this.target.updateTicket(lookupId, updates, lastHash);
    return this.redactLinks(updated);
  }

  public async updateTickets(
    ids: Array<number | string>,
    updates: UpdateTicketInput,
    options?: UpdateTicketsOptions
  ): Promise<EsedreTicket[]> {
    if (!Array.isArray(ids) || ids.length === 0) {
      return [];
    }
    if (updates.project && !isProjectAuthorized(updates.project, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(updates.project);
    }
    await this.assertInlineLinksAuthorized(updates.links, updates.project);
    const normalizedHashLookup = new Map<string, string>();
    if (options?.lastHashes) {
      for (const [k, v] of Object.entries(options.lastHashes)) {
        if (typeof v === 'string' && v.trim()) {
          normalizedHashLookup.set(String(k).trim().replace(/^#/, '').toLowerCase(), v);
        }
      }
    }
    const resolvedIds: Array<number | string> = [];
    const forwardedLastHashes: Record<string, string> = {};
    for (const id of ids) {
      const { lookupId, ticket: existing } = await this.resolveTicketLookup(id, updates.project);
      if (existing) {
        const code = existing.projectDescriptor?.code || existing.meta.project;
        if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
          throw new EsedreAuthorizationError(code);
        }
      }
      resolvedIds.push(lookupId);
      if (normalizedHashLookup.size > 0) {
        const rawNorm = String(id).trim().replace(/^#/, '').toLowerCase();
        const lookupNorm = String(lookupId).trim().replace(/^#/, '').toLowerCase();
        const canonicalKey =
          existing && (existing.projectDescriptor?.code || existing.meta.project)
            ? `${existing.projectDescriptor?.code || existing.meta.project}-${existing.meta.id}`
            : String(lookupId);
        const matched =
          normalizedHashLookup.get(canonicalKey.toLowerCase()) ??
          normalizedHashLookup.get(lookupNorm) ??
          normalizedHashLookup.get(rawNorm);
        if (matched !== undefined) {
          forwardedLastHashes[canonicalKey] = matched;
        }
      }
    }
    const forwardedOptions: UpdateTicketsOptions | undefined =
      Object.keys(forwardedLastHashes).length > 0
        ? { lastHashes: forwardedLastHashes }
        : options?.lastHashes
          ? { lastHashes: options.lastHashes }
          : undefined;
    if (this.target.updateTickets) {
      const updatedList = await this.target.updateTickets(resolvedIds, updates, forwardedOptions);
      return updatedList.map((t) => this.redactLinks(t));
    }
    const results: EsedreTicket[] = [];
    for (const lookupId of resolvedIds) {
      const hash = forwardedLastHashes[String(lookupId)] ?? normalizedHashLookup.get(String(lookupId).trim().replace(/^#/, '').toLowerCase());
      const updated = await this.target.updateTicket(lookupId, updates, hash);
      results.push(this.redactLinks(updated));
    }
    return results;
  }

  public async getPlan(id: number | string): Promise<string | null> {
    const { lookupId, ticket } = await this.resolveTicketLookup(id);
    if (ticket) {
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
    }
    return this.target.getPlan(lookupId);
  }

  public async savePlan(id: number | string, planMarkdown: string, lastHash?: string): Promise<void> {
    const { lookupId, ticket } = await this.resolveTicketLookup(id);
    if (ticket) {
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
    }
    return this.target.savePlan(lookupId, planMarkdown, lastHash);
  }

  public async addComment(id: number | string, comment: { author: string; text: string }): Promise<TicketComment> {
    const { lookupId, ticket } = await this.resolveTicketLookup(id);
    if (ticket) {
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
    }
    return this.target.addComment(lookupId, comment);
  }

  public async updateComment(
    id: number | string,
    commentId: string,
    text: string,
    options?: { author?: string }
  ): Promise<TicketComment> {
    const { lookupId, ticket } = await this.resolveTicketLookup(id);
    if (ticket) {
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
    }
    return this.target.updateComment(lookupId, commentId, text, options);
  }

  public async deleteComment(
    id: number | string,
    commentId: string
  ): Promise<{ deleted: boolean; commentId: string; removedComment?: TicketComment }> {
    const { lookupId, ticket } = await this.resolveTicketLookup(id);
    if (ticket) {
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
    }
    return this.target.deleteComment(lookupId, commentId);
  }

  public async listMilestones(projectCode?: string): Promise<Milestone[]> {
    if (
      projectCode &&
      projectCode.trim().toLowerCase() !== 'all' &&
      !isProjectAuthorized(projectCode, this.config.allowedProjects)
    ) {
      throw new EsedreAuthorizationError(projectCode);
    }
    const all = await this.target.listMilestones(projectCode);
    if (!this.config.allowedProjects || this.config.allowedProjects.length === 0) {
      return all;
    }
    if (this.config.allowedProjects.includes('*')) {
      return all;
    }
    return all.filter((m) => isProjectAuthorized(m.project, this.config.allowedProjects));
  }

  public async getMilestone(id: number | string, projectCode?: string): Promise<Milestone | null> {
    if (
      projectCode &&
      projectCode.trim().toLowerCase() !== 'all' &&
      !isProjectAuthorized(projectCode, this.config.allowedProjects)
    ) {
      throw new EsedreAuthorizationError(projectCode);
    }
    const effectiveProject =
      projectCode && projectCode.trim().toLowerCase() === 'all'
        ? 'all'
        : projectCode || this.config.projectCode;
    const milestone = await this.target.getMilestone(id, effectiveProject);
    if (!milestone) return null;
    if (milestone.project && !isProjectAuthorized(milestone.project, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(milestone.project);
    }
    return milestone;
  }

  public async createMilestone(input: CreateMilestoneInput): Promise<Milestone> {
    const targetCode = input.projectCode || this.config.projectCode;
    if (targetCode && !isProjectAuthorized(targetCode, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(targetCode);
    }
    return this.target.createMilestone({
      ...input,
      ...(targetCode ? { projectCode: targetCode } : {}),
    });
  }

  public async updateMilestone(id: number | string, input: UpdateMilestoneInput, projectCode?: string): Promise<Milestone> {
    const effectiveProject = projectCode || this.config.projectCode;
    const existing = await this.target.getMilestone(id, effectiveProject);
    if (existing) {
      if (existing.project && !isProjectAuthorized(existing.project, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(existing.project);
      }
    }
    return this.target.updateMilestone(id, input, effectiveProject);
  }

  public async deleteMilestone(id: number | string, projectCode?: string): Promise<boolean> {
    const effectiveProject = projectCode || this.config.projectCode;
    const existing = await this.target.getMilestone(id, effectiveProject);
    if (existing) {
      if (existing.project && !isProjectAuthorized(existing.project, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(existing.project);
      }
    }
    return this.target.deleteMilestone(id, effectiveProject);
  }

  public async listReleases(projectCode?: string): Promise<ReleaseListReport> {
    if (
      projectCode &&
      projectCode.trim().toLowerCase() !== 'all' &&
      !isProjectAuthorized(projectCode, this.config.allowedProjects)
    ) {
      throw new EsedreAuthorizationError(projectCode);
    }
    if (!this.target.listReleases) {
      throw new Error('Release rollups are not supported by the active storage adapter.');
    }
    const effectiveProject =
      projectCode && projectCode.trim().toLowerCase() === 'all'
        ? 'all'
        : projectCode || this.config.projectCode;
    const report = await this.target.listReleases(effectiveProject);
    if (!this.config.allowedProjects || this.config.allowedProjects.length === 0 || this.config.allowedProjects.includes('*')) {
      return report;
    }
    const filteredReleases = report.releases.filter((r) =>
      isProjectAuthorized(r.project, this.config.allowedProjects)
    );
    let scopedUnreleasedCount = report.unreleasedCompletedCount;
    if (!effectiveProject || effectiveProject.toLowerCase() === 'all') {
      const authorizedTickets = await this.listTickets({ project: 'all', includeCompleted: true });
      scopedUnreleasedCount = authorizedTickets.filter(
        (t) => isCompletedStatus(t.meta.status) && !(t.meta.release && t.meta.release.trim())
      ).length;
    }
    return {
      ...report,
      unreleasedCompletedCount: scopedUnreleasedCount,
      releases: filteredReleases,
    };
  }

  public async getReleaseNotes(options: GetReleaseNotesOptions = {}): Promise<ReleaseNotesReport> {
    const requestedProject = options.project;
    if (
      requestedProject &&
      requestedProject.trim().toLowerCase() !== 'all' &&
      !isProjectAuthorized(requestedProject, this.config.allowedProjects)
    ) {
      throw new EsedreAuthorizationError(requestedProject);
    }
    if (!this.target.getReleaseNotes) {
      throw new Error('Release notes compilation is not supported by the active storage adapter.');
    }
    const effectiveProject =
      requestedProject && requestedProject.trim().toLowerCase() === 'all'
        ? 'all'
        : requestedProject || this.config.projectCode;
    const report = await this.target.getReleaseNotes({
      ...options,
      ...(effectiveProject ? { project: effectiveProject } : {}),
    });
    if (!this.config.allowedProjects || this.config.allowedProjects.length === 0 || this.config.allowedProjects.includes('*')) {
      return report;
    }
    const filteredGroups = report.groups
      .map((g) => ({
        ...g,
        tickets: g.tickets.filter((t) => isProjectAuthorized(t.project, this.config.allowedProjects)),
      }))
      .filter((g) => g.tickets.length > 0);
    const countsByType: ReleaseNotesReport['countsByType'] = {};
    let totalTickets = 0;
    for (const g of filteredGroups) {
      countsByType[g.type] = g.tickets.length;
      totalTickets += g.tickets.length;
    }
    const filteredReport: ReleaseNotesReport = {
      ...report,
      totalTickets,
      countsByType,
      groups: filteredGroups,
    };
    if (options.format === 'md' || report.markdown !== undefined) {
      filteredReport.markdown = renderReleaseNotesMarkdown(filteredReport);
    }
    return filteredReport;
  }

  public async cutRelease(input: CutReleaseInput): Promise<CutReleaseResult> {
    const targetProject = input.project || this.config.projectCode;
    if (targetProject && !isProjectAuthorized(targetProject, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(targetProject);
    }
    if (Array.isArray(input.ticketIds)) {
      for (const tid of input.ticketIds) {
        await this.assertTicketIdentifierAuthorized(tid, targetProject);
      }
    }
    if (!this.target.cutRelease) {
      throw new Error('Release cutting is not supported by the active storage adapter.');
    }
    return this.target.cutRelease({
      ...input,
      ...(targetProject ? { project: targetProject } : {}),
    });
  }

  private qualifyTicketId(id: number | string, project?: string): number | string {
    const effectiveProject = project || this.config.projectCode;
    const clean = String(id).trim().replace(/^#/, '');
    if (
      effectiveProject &&
      effectiveProject.trim() &&
      effectiveProject.trim().toLowerCase() !== 'all' &&
      /^\d+$/.test(clean)
    ) {
      return `${effectiveProject.trim()}-${clean}`;
    }
    return id;
  }

  public async addTicketLink(
    sourceId: number | string,
    relation: TicketLinkRelation,
    targetId: number | string,
    options?: { author?: string; project?: string }
  ): Promise<{ source: EsedreTicket; target?: EsedreTicket }> {
    const lookupSourceId = await this.assertTicketIdentifierAuthorized(sourceId, options?.project);
    const lookupTargetId = await this.assertTicketIdentifierAuthorized(targetId, options?.project);
    const result = await this.target.addTicketLink(lookupSourceId, relation, lookupTargetId, options);
    return {
      source: this.redactLinks(result.source),
      target: result.target ? this.redactLinks(result.target) : undefined,
    };
  }

  public async removeTicketLink(
    sourceId: number | string,
    targetId: number | string,
    options?: { relation?: TicketLinkRelation; project?: string }
  ): Promise<{ source: EsedreTicket; target?: EsedreTicket }> {
    const lookupSourceId = await this.assertTicketIdentifierAuthorized(sourceId, options?.project);
    const lookupTargetId = await this.assertTicketIdentifierAuthorized(targetId, options?.project);
    const result = await this.target.removeTicketLink(lookupSourceId, lookupTargetId, options);
    return {
      source: this.redactLinks(result.source),
      target: result.target ? this.redactLinks(result.target) : undefined,
    };
  }

  public async addTicketLinks(
    sourceId: number | string,
    relation: TicketLinkRelation,
    targetIds: Array<number | string>,
    options?: { author?: string; project?: string }
  ): Promise<{ source: EsedreTicket; targets: EsedreTicket[] }> {
    const lookupSourceId = await this.assertTicketIdentifierAuthorized(sourceId, options?.project);
    const lookupTargetIds: Array<number | string> = [];
    for (const targetId of targetIds) {
      lookupTargetIds.push(await this.assertTicketIdentifierAuthorized(targetId, options?.project));
    }
    if (this.target.addTicketLinks) {
      const result = await this.target.addTicketLinks(lookupSourceId, relation, lookupTargetIds, options);
      return {
        source: this.redactLinks(result.source),
        targets: result.targets.map((t) => this.redactLinks(t)),
      };
    }
    let lastSource: EsedreTicket | undefined;
    const targets: EsedreTicket[] = [];
    for (const tid of lookupTargetIds) {
      const res = await this.target.addTicketLink(lookupSourceId, relation, tid, options);
      lastSource = res.source;
      if (res.target) targets.push(this.redactLinks(res.target));
    }
    return {
      source: this.redactLinks(lastSource || (await this.target.getTicket(lookupSourceId))!),
      targets,
    };
  }

  public async removeTicketLinks(
    sourceId: number | string,
    targetIds: Array<number | string>,
    options?: { relation?: TicketLinkRelation; project?: string }
  ): Promise<{ source: EsedreTicket; targets: EsedreTicket[] }> {
    const lookupSourceId = await this.assertTicketIdentifierAuthorized(sourceId, options?.project);
    const lookupTargetIds: Array<number | string> = [];
    for (const targetId of targetIds) {
      lookupTargetIds.push(await this.assertTicketIdentifierAuthorized(targetId, options?.project));
    }
    if (this.target.removeTicketLinks) {
      const result = await this.target.removeTicketLinks(lookupSourceId, lookupTargetIds, options);
      return {
        source: this.redactLinks(result.source),
        targets: result.targets.map((t) => this.redactLinks(t)),
      };
    }
    let lastSource: EsedreTicket | undefined;
    const targets: EsedreTicket[] = [];
    for (const tid of lookupTargetIds) {
      const res = await this.target.removeTicketLink(lookupSourceId, tid, options);
      lastSource = res.source;
      if (res.target) targets.push(this.redactLinks(res.target));
    }
    return {
      source: this.redactLinks(lastSource || (await this.target.getTicket(lookupSourceId))!),
      targets,
    };
  }

  public async getAnswers(id: number | string): Promise<Record<string, string>> {
    const { lookupId, ticket } = await this.resolveTicketLookup(id);
    if (ticket) {
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
    }
    return this.target.getAnswers(lookupId);
  }

  public async saveAnswer(id: number | string, questionIndex: number, answer: string): Promise<Record<string, string>> {
    const { lookupId, ticket } = await this.resolveTicketLookup(id);
    if (ticket) {
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
    }
    return this.target.saveAnswer(lookupId, questionIndex, answer);
  }

  public async saveDetail(
    id: number | string,
    detailMarkdown: string,
    metaUpdates?: Partial<TicketMeta>
  ): Promise<{ success: boolean; meta?: TicketMeta; detail?: string }> {
    const { lookupId, ticket } = await this.resolveTicketLookup(id);
    if (ticket) {
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
    }
    return this.target.saveDetail(lookupId, detailMarkdown, metaUpdates);
  }

  public async getInlineComments(id: number | string): Promise<any[]> {
    const { lookupId, ticket } = await this.resolveTicketLookup(id);
    if (ticket) {
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
    }
    return this.target.getInlineComments ? this.target.getInlineComments(lookupId) : [];
  }

  public async saveInlineComment(
    id: number | string,
    selectedText: string,
    comment: string,
    author?: string
  ): Promise<any[]> {
    const { lookupId, ticket } = await this.resolveTicketLookup(id);
    if (ticket) {
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
    }
    return this.target.saveInlineComment ? this.target.saveInlineComment(lookupId, selectedText, comment, author) : [];
  }

  public async saveAttachment(
    id: number | string,
    filename: string,
    buffer: Buffer
  ): Promise<{ filename: string; relativePath: string }> {
    const { lookupId, ticket } = await this.resolveTicketLookup(id);
    if (ticket) {
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
    }
    if (!this.target.saveAttachment) {
      throw new Error('Attachments are not supported by target storage adapter.');
    }
    return this.target.saveAttachment(lookupId, filename, buffer);
  }

  public getAttachmentPath(id: number | string, filename: string): string | null {
    if ((this.target as any).findTicketLocation) {
      const locInfo =
        (this.target as any).findTicketLocation(id) ||
        (this.target as any).findTicketLocation(this.qualifyTicketId(id));
      if (locInfo) {
        const code = locInfo.loc?.project?.code;
        if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
          throw new EsedreAuthorizationError(code);
        }
      }
    }
    return this.target.getAttachmentPath ? this.target.getAttachmentPath(id, filename) : null;
  }

  public async claimTicket(input: ClaimLeaseInput): Promise<ClaimLeaseResult> {
    if (input.project && !isProjectAuthorized(input.project, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(input.project);
    }
    const { lookupId, ticket } = await this.resolveTicketLookup(input.ticketId, input.project);
    if (!ticket) {
      throw new Error(`Ticket #${input.ticketId} not found`);
    }
    const code = ticket.projectDescriptor?.code || ticket.meta.project;
    if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(code);
    }
    try {
      const res = await this.target.claimTicket({
        ...input,
        ticketId: lookupId,
        project: input.project || code || this.config.projectCode,
      });
      return {
        ...res,
        lease: this.redactLease(res.lease)!,
        ticket: this.redactLinks(res.ticket),
      };
    } catch (err: any) {
      if (err instanceof EsedreLeaseConflictError) {
        throw new EsedreLeaseConflictError(err.ticketKey, this.redactLease(err.activeLease)!);
      }
      throw err;
    }
  }

  public async claimTickets(input: BatchClaimLeaseInput): Promise<ClaimLeaseResult[]> {
    if (!Array.isArray(input.ticketIds) || input.ticketIds.length === 0) {
      return [];
    }
    if (input.project && !isProjectAuthorized(input.project, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(input.project);
    }
    const resolvedIds: Array<number | string> = [];
    const seen = new Set<string>();
    for (const rawId of input.ticketIds) {
      const { lookupId, ticket } = await this.resolveTicketLookup(rawId, input.project);
      if (!ticket) {
        throw new Error(`Ticket #${rawId} not found`);
      }
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
      const norm = String(lookupId).trim().toLowerCase();
      if (!seen.has(norm)) {
        seen.add(norm);
        resolvedIds.push(lookupId);
      }
    }
    try {
      if (this.target.claimTickets) {
        const results = await this.target.claimTickets({
          ...input,
          ticketIds: resolvedIds,
          project: input.project || this.config.projectCode,
        });
        return results.map((res) => ({
          ...res,
          lease: this.redactLease(res.lease)!,
          ticket: this.redactLinks(res.ticket),
        }));
      }
      const results: ClaimLeaseResult[] = [];
      for (const lookupId of resolvedIds) {
        const res = await this.target.claimTicket({
          ...input,
          ticketId: lookupId,
          project: input.project || this.config.projectCode,
        });
        results.push({
          ...res,
          lease: this.redactLease(res.lease)!,
          ticket: this.redactLinks(res.ticket),
        });
      }
      return results;
    } catch (err: any) {
      if (err instanceof EsedreLeaseConflictError) {
        throw new EsedreLeaseConflictError(err.ticketKey, this.redactLease(err.activeLease)!);
      }
      throw err;
    }
  }

  public async renewLease(input: RenewLeaseInput): Promise<TicketLease> {
    if (input.project && !isProjectAuthorized(input.project, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(input.project);
    }
    const { lookupId, ticket } = await this.resolveTicketLookup(input.ticketId, input.project);
    if (!ticket) {
      throw new Error(`Ticket #${input.ticketId} not found`);
    }
    const code = ticket.projectDescriptor?.code || ticket.meta.project;
    if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(code);
    }
    const lease = await this.target.renewLease({
      ...input,
      ticketId: lookupId,
      project: input.project || code || this.config.projectCode,
    });
    return this.redactLease(lease)!;
  }

  public async renewLeases(input: BatchRenewLeaseInput): Promise<TicketLease[]> {
    if (!Array.isArray(input.ticketIds) || input.ticketIds.length === 0) {
      return [];
    }
    if (input.project && !isProjectAuthorized(input.project, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(input.project);
    }
    const resolvedIds: Array<number | string> = [];
    const seen = new Set<string>();
    for (const rawId of input.ticketIds) {
      const { lookupId, ticket } = await this.resolveTicketLookup(rawId, input.project);
      if (!ticket) {
        throw new Error(`Ticket #${rawId} not found`);
      }
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
      const norm = String(lookupId).trim().toLowerCase();
      if (!seen.has(norm)) {
        seen.add(norm);
        resolvedIds.push(lookupId);
      }
    }
    try {
      if (this.target.renewLeases) {
        const leases = await this.target.renewLeases({
          ...input,
          ticketIds: resolvedIds,
          project: input.project || this.config.projectCode,
        });
        return leases.map((l) => this.redactLease(l)!);
      }
      const leases: TicketLease[] = [];
      for (const lookupId of resolvedIds) {
        const lease = await this.target.renewLease({
          ...input,
          ticketId: lookupId,
          project: input.project || this.config.projectCode,
        });
        leases.push(this.redactLease(lease)!);
      }
      return leases;
    } catch (err: any) {
      if (err instanceof EsedreLeaseConflictError) {
        throw new EsedreLeaseConflictError(err.ticketKey, this.redactLease(err.activeLease)!);
      }
      throw err;
    }
  }

  public async releaseTicket(
    input: ReleaseLeaseInput
  ): Promise<ReleaseLeaseResult> {
    if (input.project && !isProjectAuthorized(input.project, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(input.project);
    }
    const { lookupId, ticket } = await this.resolveTicketLookup(input.ticketId, input.project);
    if (!ticket) {
      throw new Error(`Ticket #${input.ticketId} not found`);
    }
    const code = ticket.projectDescriptor?.code || ticket.meta.project;
    if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(code);
    }
    const res = await this.target.releaseTicket({
      ...input,
      ticketId: lookupId,
      project: input.project || code || this.config.projectCode,
    });
    return {
      ...res,
      ...(res.previousLease ? { previousLease: this.redactLease(res.previousLease) } : {}),
    };
  }

  public async releaseTickets(input: BatchReleaseLeaseInput): Promise<ReleaseLeaseResult[]> {
    if (!Array.isArray(input.ticketIds) || input.ticketIds.length === 0) {
      return [];
    }
    if (input.project && !isProjectAuthorized(input.project, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(input.project);
    }
    const resolvedIds: Array<number | string> = [];
    const seen = new Set<string>();
    for (const rawId of input.ticketIds) {
      const { lookupId, ticket } = await this.resolveTicketLookup(rawId, input.project);
      if (!ticket) {
        throw new Error(`Ticket #${rawId} not found`);
      }
      const code = ticket.projectDescriptor?.code || ticket.meta.project;
      if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(code);
      }
      const norm = String(lookupId).trim().toLowerCase();
      if (!seen.has(norm)) {
        seen.add(norm);
        resolvedIds.push(lookupId);
      }
    }
    try {
      if (this.target.releaseTickets) {
        const results = await this.target.releaseTickets({
          ...input,
          ticketIds: resolvedIds,
          project: input.project || this.config.projectCode,
        });
        return results.map((res) => ({
          ...res,
          ...(res.previousLease ? { previousLease: this.redactLease(res.previousLease) } : {}),
        }));
      }
      const results: ReleaseLeaseResult[] = [];
      for (const lookupId of resolvedIds) {
        const res = await this.target.releaseTicket({
          ...input,
          ticketId: lookupId,
          project: input.project || this.config.projectCode,
        });
        results.push({
          ...res,
          ...(res.previousLease ? { previousLease: this.redactLease(res.previousLease) } : {}),
        });
      }
      return results;
    } catch (err: any) {
      if (err instanceof EsedreLeaseConflictError) {
        throw new EsedreLeaseConflictError(err.ticketKey, this.redactLease(err.activeLease)!);
      }
      throw err;
    }
  }

  public async getTicketLease(id: number | string, projectCode?: string): Promise<TicketLease | null> {
    if (projectCode && !isProjectAuthorized(projectCode, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(projectCode);
    }
    const { lookupId, ticket } = await this.resolveTicketLookup(id, projectCode);
    if (!ticket) return null;
    const code = ticket.projectDescriptor?.code || ticket.meta.project;
    if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(code);
    }
    const lease = await this.target.getTicketLease(lookupId, projectCode || code || this.config.projectCode);
    return this.redactLease(lease) || null;
  }

  public async listLeases(projectCode?: string): Promise<TicketLease[]> {
    if (
      projectCode &&
      projectCode.trim().toLowerCase() !== 'all' &&
      !isProjectAuthorized(projectCode, this.config.allowedProjects)
    ) {
      throw new EsedreAuthorizationError(projectCode);
    }
    const allLeases = await this.target.listLeases(projectCode);
    return allLeases
      .filter((l) => isProjectAuthorized(l.project, this.config.allowedProjects))
      .map((l) => this.redactLease(l)!);
  }

  public async getSyncStatus(hubDir?: string): Promise<GitSyncStatusReport> {
    if (!this.target.getSyncStatus) {
      throw new Error('Sync status is not supported by the active storage adapter.');
    }
    return this.target.getSyncStatus(hubDir);
  }

  public async syncDataHub(options?: SyncDataHubCallOptions): Promise<GitSyncResult[]> {
    if (!this.target.syncDataHub) {
      throw new Error('Data hub sync is not supported by the active storage adapter.');
    }
    return this.target.syncDataHub(options);
  }

  public async moveTickets(input: MoveTicketsInput): Promise<MoveTicketsResult> {
    if (!input.targetProject || !input.targetProject.trim()) {
      throw new Error('Target project is required to move tickets.');
    }
    if (!isProjectAuthorized(input.targetProject.trim(), this.config.allowedProjects)) {
      throw new EsedreAuthorizationError(input.targetProject.trim());
    }
    if (
      input.sourceProject &&
      input.sourceProject.trim() &&
      !isProjectAuthorized(input.sourceProject.trim(), this.config.allowedProjects)
    ) {
      throw new EsedreAuthorizationError(input.sourceProject.trim());
    }
    if (!Array.isArray(input.ticketIds) || input.ticketIds.length === 0) {
      throw new Error('At least one ticketId is required to move.');
    }

    const qualifiedIds: Array<number | string> = [];
    for (const rawId of input.ticketIds) {
      const strId = String(rawId).trim().replace(/^#/, '');
      const prefixMatch = strId.match(/^([a-zA-Z0-9]{1,8})[-_:](\d+)$/);
      if (prefixMatch && !isProjectAuthorized(prefixMatch[1], this.config.allowedProjects)) {
        throw new EsedreAuthorizationError(prefixMatch[1]);
      }
      const { lookupId, ticket } = await this.resolveTicketLookup(rawId, input.sourceProject);
      if (ticket) {
        const code = ticket.projectDescriptor?.code || ticket.meta.project;
        if (code && !isProjectAuthorized(code, this.config.allowedProjects)) {
          throw new EsedreAuthorizationError(code);
        }
      }
      qualifiedIds.push(lookupId);
    }

    try {
      const res = await this.target.moveTickets({
        ...input,
        ticketIds: qualifiedIds,
        sourceProject: input.sourceProject || this.config.projectCode,
      });
      return {
        ...res,
        moved: res.moved.map((entry) => ({
          ...entry,
          sourceTicket: this.redactLinks(entry.sourceTicket),
          targetTicket: this.redactLinks(entry.targetTicket),
        })),
        affectedProjects: res.affectedProjects.filter((p) =>
          isProjectAuthorized(p, this.config.allowedProjects)
        ),
      };
    } catch (err: any) {
      if (err instanceof EsedreLeaseConflictError) {
        throw new EsedreLeaseConflictError(err.ticketKey, this.redactLease(err.activeLease)!);
      }
      throw err;
    }
  }
}
