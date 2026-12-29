import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { FilesystemStorageAdapter } from '../src/storage/filesystem.js';
import { SecurityFilter } from '../src/securityFilter.js';
import { HttpStorageAdapter } from '../src/storage/http.js';
import { startApiServer } from '../src/server/apiServer.js';
import { EsedreMcpServer } from '../src/mcp/server.js';
import { computeTicketHash, generateProjectSnapshot } from '../src/snapshot.js';
import { formatSyncCommitMessage } from '../src/sync/commitMessage.js';
import { EsedreAuthorizationError } from '../src/config.js';
import {
  validateReleaseTag,
  normalizeReleaseComparisonKey,
  compareReleaseVersions,
  matchesReleaseFilter,
} from '../src/utils/releases.js';

const cliPath = path.resolve(process.cwd(), 'dist', 'esedre.mjs');

async function callRpc(server: EsedreMcpServer, req: any): Promise<any> {
  return (server as any).handleRequest(req);
}

describe('Ticket Release Marking & Unreleased Rollups (Esedre-154)', () => {
  let tmpRoot: string;
  let hubDir: string;
  let sleepDir: string;
  let secretDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-releases-test-'));
    hubDir = path.join(tmpRoot, 'hub');
    sleepDir = path.join(tmpRoot, 'sleep-repo');
    secretDir = path.join(tmpRoot, 'secret-repo');

    fs.mkdirSync(path.join(hubDir, 'projects', 'Sleep', 'tickets'), { recursive: true });
    fs.mkdirSync(path.join(hubDir, 'projects', 'Secret', 'tickets'), { recursive: true });
    fs.mkdirSync(path.join(sleepDir, '.esedre'), { recursive: true });
    fs.mkdirSync(path.join(secretDir, '.esedre'), { recursive: true });

    fs.writeFileSync(
      path.join(hubDir, 'projects', 'Sleep', 'project.json'),
      JSON.stringify({ id: 1, code: 'Sleep', name: 'Lab 151 Sleep' }, null, 2) + '\n'
    );
    fs.writeFileSync(
      path.join(hubDir, 'projects', 'Secret', 'project.json'),
      JSON.stringify({ id: 2, code: 'Secret', name: 'Secret Project' }, null, 2) + '\n'
    );
    fs.writeFileSync(
      path.join(sleepDir, '.esedre', 'esedre.json'),
      JSON.stringify({ projectCode: 'Sleep', allowedProjects: ['Sleep'], dataDir: hubDir }, null, 2) + '\n'
    );
    fs.writeFileSync(
      path.join(secretDir, '.esedre', 'esedre.json'),
      JSON.stringify({ projectCode: 'Secret', allowedProjects: ['Secret'], dataDir: hubDir }, null, 2) + '\n'
    );
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('Version Normalization, Ordering & Filter Helpers', () => {
    it('treats leading v variants as interchangeable and orders SemVer numerically', () => {
      expect(validateReleaseTag('  v8.3.0  ')).toBe('v8.3.0');
      expect(validateReleaseTag('8.3.0')).toBe('8.3.0');
      expect(() => validateReleaseTag('unreleased')).toThrow(/reserved/i);
      expect(() => validateReleaseTag('none')).toThrow(/clear sentinel/i);
      expect(() => validateReleaseTag('v8.3.0\nbad')).toThrow(/control characters/i);

      expect(normalizeReleaseComparisonKey('v8.3.0')).toBe('8.3.0');
      expect(normalizeReleaseComparisonKey('V8.3.0')).toBe('8.3.0');
      expect(normalizeReleaseComparisonKey('8.3.0')).toBe('8.3.0');

      expect(compareReleaseVersions('v8.10.0', 'v8.2.0')).toBeGreaterThan(0);
      expect(compareReleaseVersions('v8.3.0', 'v8.3.0-rc.1')).toBeGreaterThan(0);
      expect(compareReleaseVersions('v8.3.0', '8.3.0')).toBe(0);

      expect(matchesReleaseFilter(undefined, 'Completed', 'unreleased')).toBe(true);
      expect(matchesReleaseFilter(undefined, 'Planned', 'unreleased')).toBe(false);
      expect(matchesReleaseFilter(undefined, 'Planned', 'unreleased', true)).toBe(true);
      expect(matchesReleaseFilter('v8.3.0', 'Completed', 'unreleased')).toBe(false);
      expect(matchesReleaseFilter(undefined, 'Planned', 'none')).toBe(true);
      expect(matchesReleaseFilter('v8.3.0', 'Completed', '8.3.0')).toBe(true);
      expect(matchesReleaseFilter('8.3.0', 'Completed', 'v8.3.0')).toBe(true);
      expect(matchesReleaseFilter('v8.3.0', 'Completed', 'released')).toBe(true);
    });

    it('formats cut-release sync commit messages cleanly without conventional prefixes or em dashes', () => {
      const formatted = formatSyncCommitMessage([
        {
          hubDir,
          action: 'cut-release',
          project: 'Sleep',
          releaseVersion: 'v8.3.0',
          count: 4,
          timestamp: new Date().toISOString(),
        },
      ]);
      expect(formatted.subject).toBe('[#Sleep] Cut release v8.3.0 (4 tickets)');
      expect(formatted.subject).not.toMatch(/[\u2014\u2013]/);

      const inferred = formatSyncCommitMessage([], ['projects/Sleep/releases.json']);
      expect(inferred.subject).toBe('[#Sleep] Update project releases');
    });
  });

  describe('Storage, Snapshot, Hash Stability & Move Semantics', () => {
    it('persists release strictly in meta.json, preserves unstamped SHA-1 hashes, and coalesces mixed spellings', async () => {
      const storage = new FilesystemStorageAdapter(sleepDir, {
        projectCode: 'Sleep',
        dataDir: hubDir,
      });

      const ms = await storage.createMilestone({
        projectCode: 'Sleep',
        title: 'User Experience Enhancement',
        featureFlag: 'ux_v2',
      });

      const t1 = await storage.createTicket({
        projectCode: 'Sleep',
        title: 'Precompute Evolved Carry Limit',
        type: 'Bug',
        status: 'Completed',
        milestone: ms.title,
        summary: 'Precomputes evolved carry limit on SpeciesCard.',
      });
      const detailPath = path.join(hubDir, 'projects', 'Sleep', 'tickets', String(t1.meta.id), 'detail.md');
      const detailBefore = fs.readFileSync(detailPath, 'utf-8');
      const hashBefore = computeTicketHash(t1);
      expect(hashBefore).toBe(t1.sha1);

      // Stamping release keeps milestone & inherited feature flag intact and does not churn detail.md
      const t1Stamped = await storage.updateTicket(`Sleep-${t1.meta.id}`, { release: 'v8.3.0' });
      expect(t1Stamped.meta.release).toBe('v8.3.0');
      expect(t1Stamped.meta.milestone).toBe(ms.title);
      expect(t1Stamped.meta.inheritedFeatureFlag).toBe('ux_v2');
      expect(fs.readFileSync(detailPath, 'utf-8')).toBe(detailBefore);

      // Create another ticket with bare "8.3.0" and another unreleased completed ticket + planned ticket
      const t2 = await storage.createTicket({
        projectCode: 'Sleep',
        title: 'Team Score Breakdown Tooltip',
        type: 'Feature',
        status: 'Completed',
        release: '8.3.0',
        summary: 'Adds breakdown tooltip for weekly team score.',
      });
      const t3 = await storage.createTicket({
        projectCode: 'Sleep',
        title: 'Fix Sleep Session Timezone Drift',
        type: 'Bug',
        status: 'Completed',
        branch: 'release/upcoming',
        summary: 'Corrects DST rollover offset in session parser.',
      });
      await storage.createTicket({
        projectCode: 'Sleep',
        title: 'Upcoming Planned Feature',
        type: 'Feature',
        status: 'Planned',
      });

      // Interchangeable filter queries
      const v83 = await storage.listTickets({ project: 'Sleep', release: '8.3.0' });
      expect(v83.map((t) => t.meta.id).sort()).toEqual([t1.meta.id, t2.meta.id]);

      const unreleased = await storage.listTickets({ project: 'Sleep', release: 'unreleased' });
      expect(unreleased.map((t) => t.meta.id)).toEqual([t3.meta.id]);

      // Search index includes meta.release
      const searched = await storage.listTickets({ project: 'Sleep', search: 'v8.3.0' });
      expect(searched.map((t) => t.meta.id)).toEqual([t1.meta.id]);

      // Coalesced release rollup merges v8.3.0 + 8.3.0 into one bucket
      const rollup = await storage.listReleases('Sleep');
      expect(rollup.unreleasedCompletedCount).toBe(1);
      expect(rollup.releases).toHaveLength(1);
      expect(rollup.releases[0].version).toBe('v8.3.0');
      expect(rollup.releases[0].totalTickets).toBe(2);
      expect(rollup.releases[0].completedTickets).toBe(2);
      expect(rollup.releases[0].countsByType).toEqual({ Bug: 1, Feature: 1 });

      // Snapshot projects release on terminal tickets + unreleasedCompletedCount + releases[]
      const snapshot = await generateProjectSnapshot(storage, 'Sleep', sleepDir);
      expect(snapshot.unreleasedCompletedCount).toBe(1);
      expect(snapshot.releases).toHaveLength(1);
      expect(snapshot.releases?.[0].version).toBe('v8.3.0');
      const snapT1 = snapshot.tickets.find((e) => e.id === t1.meta.id);
      expect(snapT1?.release).toBe('v8.3.0');

      // Clearing release via "none"
      const cleared = await storage.updateTicket(`Sleep-${t2.meta.id}`, { release: 'none' });
      expect(cleared.meta.release).toBeUndefined();

      // moveTickets clears release by default unless keepRelease: true
      const moveClear = await storage.moveTickets({
        ticketIds: [`Sleep-${t1.meta.id}`],
        targetProject: 'Secret',
      });
      expect(moveClear.moved[0].targetTicket.meta.release).toBeUndefined();

      const t4 = await storage.createTicket({
        projectCode: 'Sleep',
        title: 'Keep Release On Move',
        release: 'v8.4.0',
      });
      const moveKeep = await storage.moveTickets({
        ticketIds: [`Sleep-${t4.meta.id}`],
        targetProject: 'Secret',
        keepRelease: true,
      });
      expect(moveKeep.moved[0].targetTicket.meta.release).toBe('v8.4.0');
    });

    it('supports dryRun and live cutRelease with releases.json persistence and SecurityFilter isolation', async () => {
      const raw = new FilesystemStorageAdapter(sleepDir, {
        projectCode: 'Sleep',
        dataDir: hubDir,
      });
      await raw.createTicket({
        projectCode: 'Sleep',
        title: 'Completed Feature One',
        type: 'Feature',
        status: 'Completed',
        branch: 'release/upcoming',
        summary: 'Feature one summary for release notes.',
      });
      await raw.createTicket({
        projectCode: 'Sleep',
        title: 'Completed Bug Fix Two',
        type: 'Bug',
        status: 'Completed',
        branch: 'release/upcoming',
        summary: 'Bug fix two summary for release notes.',
      });
      await raw.createTicket({
        projectCode: 'Sleep',
        title: 'Still In Progress',
        type: 'Feature',
        status: 'In Development',
      });
      await raw.createTicket({
        projectCode: 'Secret',
        title: 'Classified Completed Work',
        type: 'Feature',
        status: 'Completed',
        summary: 'Must never leak into Sleep.',
      });

      const scoped = new SecurityFilter(raw, {
        projectCode: 'Sleep',
        allowedProjects: ['Sleep'],
        dataDir: hubDir,
      });

      // Allow-list enforcement
      await expect(scoped.listReleases('Secret')).rejects.toThrow(EsedreAuthorizationError);
      await expect(scoped.getReleaseNotes({ project: 'Secret', release: 'unreleased' })).rejects.toThrow(
        EsedreAuthorizationError
      );
      await expect(scoped.cutRelease({ project: 'Secret', version: 'v1.0.0' })).rejects.toThrow(
        EsedreAuthorizationError
      );

      // 'all' rollup strictly excludes unauthorized Secret project
      const allScopedRollup = await scoped.listReleases('all');
      expect(allScopedRollup.unreleasedCompletedCount).toBe(2);
      const allScopedNotes = await scoped.getReleaseNotes({ project: 'all', release: 'unreleased', format: 'md' });
      expect(allScopedNotes.totalTickets).toBe(2);
      expect(allScopedNotes.markdown).not.toContain('Classified');

      // Dry-run cutRelease previews without mutating disk
      const preview = await scoped.cutRelease({
        project: 'Sleep',
        version: 'v8.3.0',
        notes: 'Winter balance & UX update.',
        dryRun: true,
      });
      expect(preview.dryRun).toBe(true);
      expect(preview.count).toBe(2);
      expect(preview.stampedTicketKeys).toEqual(['Sleep-1', 'Sleep-2']);
      expect(fs.existsSync(path.join(hubDir, 'projects', 'Sleep', 'releases.json'))).toBe(false);

      // Live cutRelease stamps both completed tickets and writes releases.json
      const cut = await scoped.cutRelease({
        project: 'Sleep',
        version: 'v8.3.0',
        tag: 'v8.3.0',
        branch: 'release/upcoming',
        notes: 'Winter balance & UX update.',
      });
      expect(cut.dryRun).toBe(false);
      expect(cut.count).toBe(2);
      expect(cut.stampedTicketKeys).toEqual(['Sleep-1', 'Sleep-2']);
      expect(cut.release?.status).toBe('Released');
      expect(cut.report.groups.map((g) => g.label)).toEqual(['Features', 'Bug Fixes']);
      expect(cut.report.groups[0].tickets[0].summary).toBe('Feature one summary for release notes.');
      expect(fs.existsSync(path.join(hubDir, 'projects', 'Sleep', 'releases.json'))).toBe(true);

      // Unreleased completed queue is now 0, and In Development ticket remains unstamped
      const afterRollup = await scoped.listReleases('Sleep');
      expect(afterRollup.unreleasedCompletedCount).toBe(0);
      expect(afterRollup.releases[0].status).toBe('Released');
      expect((await scoped.getTicket('Sleep-3'))?.meta.release).toBeUndefined();
    });
  });

  describe('MCP Tools (esedre_release_notes & esedre_cut_release) & HTTP API', () => {
    it('supports esedre_release_notes (list + grouped notes) and esedre_cut_release with single snapshot refresh', async () => {
      const cfg = { projectCode: 'Sleep', allowedProjects: ['Sleep'], dataDir: hubDir };
      const raw = new FilesystemStorageAdapter(sleepDir, cfg);
      const filtered = new SecurityFilter(raw, cfg);
      const mcp = new EsedreMcpServer(filtered, { workspaceRoot: sleepDir, projectCode: 'Sleep', config: cfg });

      await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            project: 'Sleep',
            tickets: [
              { title: 'Add Berry Chart', type: 'Feature', status: 'Completed', summary: 'New berry strength chart.' },
              { title: 'Fix Carry Limit', type: 'Bug', status: 'Completed', summary: 'Fixed evolved carry limit calc.' },
            ],
          },
        },
      });

      // 1. Read-only esedre_release_notes without release -> lists releases + unreleasedCompletedCount
      const listRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'esedre_release_notes', arguments: { project: 'Sleep' } },
      });
      expect(listRes.error).toBeUndefined();
      const listBody = JSON.parse(listRes.result.content[0].text);
      expect(listBody.unreleasedCompletedCount).toBe(2);
      expect(listBody.releases).toEqual([]);

      // 2. Read-only esedre_release_notes({ release: 'unreleased', format: 'md' })
      const notesRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'esedre_release_notes', arguments: { project: 'Sleep', release: 'unreleased', format: 'md' } },
      });
      expect(notesRes.error).toBeUndefined();
      const notesBody = JSON.parse(notesRes.result.content[0].text);
      expect(notesBody.totalTickets).toBe(2);
      expect(notesBody.groups).toHaveLength(2);
      expect(notesBody.markdown).toContain('## Features (1)');
      expect(notesBody.markdown).toContain('## Bug Fixes (1)');
      expect(notesBody.markdown).toContain('Fixed evolved carry limit calc.');

      // 3. Mutating esedre_cut_release stamps atomically with single snapshot refresh
      const refreshSpy = vi.spyOn(mcp as any, 'refreshProjectSnapshots');
      const cutRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'esedre_cut_release',
          arguments: { project: 'Sleep', version: 'v8.3.0', notes: 'Shipped v8.3.0' },
        },
      });
      expect(cutRes.error).toBeUndefined();
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      const cutBody = JSON.parse(cutRes.result.content[0].text);
      expect(cutBody.count).toBe(2);
      expect(cutBody.snapshotRefreshed).toBe(true);
      expect(cutBody.refreshedProjects).toEqual(['Sleep']);

      // 4. Querying via interchangeable "8.3.0" matches "v8.3.0"
      const v83NotesRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'esedre_release_notes', arguments: { project: 'Sleep', release: '8.3.0' } },
      });
      const v83Notes = JSON.parse(v83NotesRes.result.content[0].text);
      expect(v83Notes.release).toBe('v8.3.0');
      expect(v83Notes.totalTickets).toBe(2);

      // 5. esedre_list_tickets({ release: '8.3.0' }) includes completed tickets automatically
      const listByRelRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'esedre_list_tickets', arguments: { project: 'Sleep', release: '8.3.0' } },
      });
      const listByRel = JSON.parse(listByRelRes.result.content[0].text);
      expect(listByRel).toHaveLength(2);
      expect(listByRel[0].release).toBe('v8.3.0');
    });

    it('exposes release list, notes, and cut endpoints over HttpStorageAdapter', async () => {
      const serverRaw = new FilesystemStorageAdapter(hubDir, { dataDir: hubDir });
      const server = startApiServer(0, serverRaw, hubDir);
      await new Promise<void>((resolve) => {
        if (server.listening) return resolve();
        server.once('listening', () => resolve());
      });
      try {
        const port = (server.address() as AddressInfo).port;
        const httpAdapter = new HttpStorageAdapter({
          host: `http://127.0.0.1:${port}`,
          workspaceRoot: sleepDir,
          config: { projectCode: 'Sleep', allowedProjects: ['Sleep'] },
        });

        await httpAdapter.createTicket({
          projectCode: 'Sleep',
          title: 'HTTP Unreleased Fix',
          type: 'Bug',
          status: 'Completed',
          summary: 'Verified over HTTP adapter.',
        });

        const unreleased = await httpAdapter.listTickets({ project: 'Sleep', release: 'unreleased' });
        expect(unreleased).toHaveLength(1);

        const beforeList = await httpAdapter.listReleases('Sleep');
        expect(beforeList.unreleasedCompletedCount).toBe(1);

        const cut = await httpAdapter.cutRelease({ project: 'Sleep', version: 'v8.3.0' });
        expect(cut.count).toBe(1);
        expect(cut.stampedTicketKeys).toEqual(['Sleep-1']);

        const notes = await httpAdapter.getReleaseNotes({ project: 'Sleep', release: '8.3.0', format: 'md' });
        expect(notes.totalTickets).toBe(1);
        expect(notes.markdown).toContain('HTTP Unreleased Fix');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('CLI Commands (ese list -R, ese release list/notes/cut, and ese release <id> alias)', () => {
    it('supports ese release subcommands without breaking ese release <ticketId> lease alias', () => {
      if (!fs.existsSync(cliPath)) return;

      const env = { ...process.env, ESEDRE_GLOBAL_DIR: path.join(tmpRoot, 'global') };
      fs.mkdirSync(env.ESEDRE_GLOBAL_DIR, { recursive: true });

      execFileSync(
        process.execPath,
        [cliPath, 'create', '--title', 'CLI Release Ticket', '--type', 'Feature', '--status', 'Completed', '--summary', 'Shipped via CLI.', '--json'],
        { cwd: sleepDir, env, encoding: 'utf-8' }
      );
      execFileSync(
        process.execPath,
        [cliPath, 'create', '--title', 'CLI Leased Ticket', '--type', 'Bug', '--json'],
        { cwd: sleepDir, env, encoding: 'utf-8' }
      );

      // ese list -R unreleased
      const listOut = execFileSync(
        process.execPath,
        [cliPath, 'list', '-R', 'unreleased', '--json'],
        { cwd: sleepDir, env, encoding: 'utf-8' }
      );
      const unreleasedList = JSON.parse(listOut);
      expect(unreleasedList).toHaveLength(1);
      expect(unreleasedList[0].ticketKey).toBe('Sleep-1');

      // ese release notes unreleased --format md
      const notesOut = execFileSync(
        process.execPath,
        [cliPath, 'release', 'notes', 'unreleased', '--format', 'md'],
        { cwd: sleepDir, env, encoding: 'utf-8' }
      );
      expect(notesOut).toContain('## Features (1)');
      expect(notesOut).toContain('Shipped via CLI.');

      // ese release cut v8.3.0 --json
      const cutOut = execFileSync(
        process.execPath,
        [cliPath, 'release', 'cut', 'v8.3.0', '--json'],
        { cwd: sleepDir, env, encoding: 'utf-8' }
      );
      const cutPayload = JSON.parse(cutOut);
      expect(cutPayload.count).toBe(1);
      expect(cutPayload.stampedTicketKeys).toEqual(['Sleep-1']);

      // ese release list --json
      const relListOut = execFileSync(
        process.execPath,
        [cliPath, 'release', 'list', '--json'],
        { cwd: sleepDir, env, encoding: 'utf-8' }
      );
      const relList = JSON.parse(relListOut);
      expect(relList.unreleasedCompletedCount).toBe(0);
      expect(relList.releases[0].version).toBe('v8.3.0');

      // Backward compatibility: ese claim 2 + ese release 2 --status Completed -R v8.4.0
      execFileSync(
        process.execPath,
        [cliPath, 'claim', '2', '--by', 'cli-worker', '--json'],
        { cwd: sleepDir, env, encoding: 'utf-8' }
      );
      const leaseReleaseOut = execFileSync(
        process.execPath,
        [cliPath, 'release', '2', '--by', 'cli-worker', '--status', 'Completed', '-R', 'v8.4.0', '--json'],
        { cwd: sleepDir, env, encoding: 'utf-8' }
      );
      const leaseRelease = JSON.parse(leaseReleaseOut);
      expect(leaseRelease.released).toBe(true);
      expect(leaseRelease.status).toBe('Completed');

      const getOut = execFileSync(
        process.execPath,
        [cliPath, 'get', '2', '--json'],
        { cwd: sleepDir, env, encoding: 'utf-8' }
      );
      expect(JSON.parse(getOut).meta.release).toBe('v8.4.0');
    });
  });
});
