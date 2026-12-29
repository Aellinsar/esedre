import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { FilesystemStorageAdapter } from '../src/storage/filesystem.js';
import { SecurityFilter } from '../src/securityFilter.js';
import { EsedreMcpServer } from '../src/mcp/server.js';
import { HttpStorageAdapter } from '../src/storage/http.js';
import { startApiServer } from '../src/server/apiServer.js';
import { EsedreAuthorizationError } from '../src/config.js';
import { EsedreConflictError } from '../src/types.js';

const cliPath = path.resolve(process.cwd(), 'dist', 'esedre.mjs');

async function callRpc(server: EsedreMcpServer, req: any): Promise<any> {
  return (server as any).handleRequest(req);
}

describe('Batch Ticket Updates (Esedre-152) & Milestone compact / ticketKey Parity (Esedre-153)', () => {
  let tmpRoot: string;
  let hubDir: string;
  let alphaDir: string;
  let betaDir: string;
  let fakeGlobalDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-batch-update-'));
    hubDir = path.join(tmpRoot, 'hub');
    alphaDir = path.join(tmpRoot, 'alpha-repo');
    betaDir = path.join(tmpRoot, 'beta-repo');
    fakeGlobalDir = path.join(tmpRoot, 'global-esedre');

    fs.mkdirSync(path.join(hubDir, 'projects', 'Alpha', 'tickets'), { recursive: true });
    fs.mkdirSync(path.join(hubDir, 'projects', 'Beta', 'tickets'), { recursive: true });
    fs.mkdirSync(path.join(hubDir, 'projects', 'Secret', 'tickets'), { recursive: true });
    fs.mkdirSync(path.join(alphaDir, '.esedre'), { recursive: true });
    fs.mkdirSync(path.join(betaDir, '.esedre'), { recursive: true });
    fs.mkdirSync(fakeGlobalDir, { recursive: true });

    fs.writeFileSync(
      path.join(hubDir, 'projects', 'Alpha', 'project.json'),
      JSON.stringify({ id: 1, code: 'Alpha', name: 'Alpha App', repoUrl: 'https://github.com/example/alpha' }, null, 2) + '\n'
    );
    fs.writeFileSync(
      path.join(hubDir, 'projects', 'Beta', 'project.json'),
      JSON.stringify({ id: 2, code: 'Beta', name: 'Beta Lib', repoUrl: 'https://github.com/example/beta' }, null, 2) + '\n'
    );
    fs.writeFileSync(
      path.join(hubDir, 'projects', 'Secret', 'project.json'),
      JSON.stringify({ id: 3, code: 'Secret', name: 'Secret Project' }, null, 2) + '\n'
    );

    fs.writeFileSync(
      path.join(alphaDir, '.esedre', 'esedre.json'),
      JSON.stringify({ projectCode: 'Alpha', allowedProjects: ['Alpha', 'Beta'], dataDir: hubDir }, null, 2) + '\n'
    );
    fs.writeFileSync(
      path.join(betaDir, '.esedre', 'esedre.json'),
      JSON.stringify({ projectCode: 'Beta', allowedProjects: ['Beta'], dataDir: hubDir }, null, 2) + '\n'
    );
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('Esedre-152: MCP esedre_update_ticket Batch Mode', () => {
    it('updates multiple tickets atomically with HEAD commit, refreshes snapshot once, and returns compact payload', async () => {
      // Initialize a real local git repository in alphaDir so HEAD resolves cleanly
      execFileSync('git', ['init', '-b', 'main'], { cwd: alphaDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: alphaDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test Dev'], { cwd: alphaDir, stdio: 'ignore' });
      fs.writeFileSync(path.join(alphaDir, 'app.ts'), 'export const ok = true;\n');
      execFileSync('git', ['add', 'app.ts'], { cwd: alphaDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', '[#Alpha-1] [#Alpha-2] Shared release commit'], {
        cwd: alphaDir,
        stdio: 'ignore',
      });
      const expectedHead = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: alphaDir,
        encoding: 'utf-8',
      }).trim();

      const raw = new FilesystemStorageAdapter(alphaDir, {
        projectCode: 'Alpha',
        allowedProjects: ['Alpha', 'Beta'],
        dataDir: hubDir,
      });
      const filtered = new SecurityFilter(raw, {
        projectCode: 'Alpha',
        allowedProjects: ['Alpha', 'Beta'],
        dataDir: hubDir,
      });
      const mcp = new EsedreMcpServer(filtered, {
        workspaceRoot: alphaDir,
        projectCode: 'Alpha',
        config: { projectCode: 'Alpha', allowedProjects: ['Alpha', 'Beta'], dataDir: hubDir },
      });

      const t1 = await filtered.createTicket({ projectCode: 'Alpha', title: 'Alpha Task 1', summary: 'Long summary 1' });
      const t2 = await filtered.createTicket({ projectCode: 'Alpha', title: 'Alpha Task 2', summary: 'Long summary 2' });
      const t3 = await filtered.createTicket({ projectCode: 'Alpha', title: 'Alpha Task 3', summary: 'Long summary 3' });

      const refreshSpy = vi.spyOn(mcp as any, 'refreshProjectSnapshots');

      const res = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketIds: [`Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`, `Alpha-${t3.meta.id}`, `alpha-${t2.meta.id}`],
            status: 'Completed',
            branch: 'main',
            commit: 'HEAD',
            comment: 'Verified in shared commit.',
          },
        },
      });

      expect(res.error).toBeUndefined();
      // Single snapshot refresh pass for the entire 3-ticket batch (deduped from 4 inputs)
      expect(refreshSpy).toHaveBeenCalledTimes(1);

      const payload = JSON.parse(res.result.content[0].text);
      expect(payload.count).toBe(3);
      expect(payload.affectedProjects).toEqual(['Alpha']);
      expect(payload.snapshotRefreshed).toBe(true);
      expect(payload.refreshedProjects).toEqual(['Alpha']);
      expect(payload.updated).toHaveLength(3);

      for (let i = 0; i < 3; i++) {
        const item = payload.updated[i];
        expect(item.ticketKey).toBe(`Alpha-${i + 1}`);
        expect(item.status).toBe('Completed');
        expect(item.branch).toBe('main');
        expect(item.commitsCount).toBe(1);
        expect(item.commentsCount).toBe(1);
        expect(item.sha1).toBeTruthy();
        expect(item.revision).toBeGreaterThanOrEqual(2);
        // Compact by default: omits heavy nested objects
        expect(item.meta).toBeUndefined();
        expect(item.detail).toBeUndefined();
        expect(item.projectDescriptor).toBeUndefined();
      }

      // Verify persisted HEAD commit on disk across all 3 tickets
      for (const id of [1, 2, 3]) {
        const persisted = await filtered.getTicket(`Alpha-${id}`);
        expect(persisted?.meta.status).toBe('Completed');
        expect(persisted?.meta.branch).toBe('main');
        expect(persisted?.meta.commits?.[0]?.sha).toBe(expectedHead);
        expect(persisted?.comments?.some((c) => c.text === 'Verified in shared commit.')).toBe(true);
      }
    });

    it('supports multi-project compound keys and refreshes all affected projects once', async () => {
      const raw = new FilesystemStorageAdapter(alphaDir, {
        projectCode: 'Alpha',
        allowedProjects: ['Alpha', 'Beta'],
        dataDir: hubDir,
        projects: { Alpha: alphaDir, Beta: betaDir },
      });
      const filtered = new SecurityFilter(raw, {
        projectCode: 'Alpha',
        allowedProjects: ['Alpha', 'Beta'],
        dataDir: hubDir,
      });
      const mcp = new EsedreMcpServer(filtered, {
        workspaceRoot: alphaDir,
        projectCode: 'Alpha',
        config: {
          projectCode: 'Alpha',
          allowedProjects: ['Alpha', 'Beta'],
          dataDir: hubDir,
          projects: { Alpha: alphaDir, Beta: betaDir },
        },
      });

      const a1 = await filtered.createTicket({ projectCode: 'Alpha', title: 'Alpha Multi 1' });
      const b1 = await filtered.createTicket({ projectCode: 'Beta', title: 'Beta Multi 1' });

      const refreshSpy = vi.spyOn(mcp as any, 'refreshProjectSnapshots');

      const res = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ids: [`Alpha-${a1.meta.id}`, `Beta-${b1.meta.id}`],
            priority: 'High',
            branch: 'release/v2',
          },
        },
      });

      expect(res.error).toBeUndefined();
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(res.result.content[0].text);
      expect(payload.count).toBe(2);
      expect(payload.affectedProjects).toEqual(['Alpha', 'Beta']);
      expect(payload.refreshedProjects).toContain('Alpha');
      expect(payload.refreshedProjects).toContain('Beta');
      expect(payload.updated.map((u: any) => u.ticketKey)).toEqual(['Alpha-1', 'Beta-1']);
      expect(payload.updated.every((u: any) => u.priority === 'High' && u.branch === 'release/v2')).toBe(true);
    });

    it('enforces OCC lastHash / lastHashes, prose guardrails, selector exclusivity, and allow-list atomicity', async () => {
      const raw = new FilesystemStorageAdapter(alphaDir, {
        projectCode: 'Alpha',
        allowedProjects: ['Alpha', 'Beta'],
        dataDir: hubDir,
      });
      const filtered = new SecurityFilter(raw, {
        projectCode: 'Alpha',
        allowedProjects: ['Alpha', 'Beta'],
        dataDir: hubDir,
      });
      const mcp = new EsedreMcpServer(filtered, {
        workspaceRoot: alphaDir,
        projectCode: 'Alpha',
        config: { projectCode: 'Alpha', allowedProjects: ['Alpha', 'Beta'], dataDir: hubDir },
      });

      const a1 = await filtered.createTicket({ projectCode: 'Alpha', title: 'Guard 1' });
      const a2 = await filtered.createTicket({ projectCode: 'Alpha', title: 'Guard 2' });
      await raw.createTicket({ projectCode: 'Secret', title: 'Secret Ticket' });

      // 1. Rejects simultaneous ticketId + ticketIds
      const bothRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: { ticketId: 'Alpha-1', ticketIds: ['Alpha-1', 'Alpha-2'], priority: 'High' },
        },
      });
      expect(bothRes.error?.code).toBe(-32602);

      // 2. Rejects empty ticketIds
      const emptyRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: { ticketIds: [], priority: 'High' },
        },
      });
      expect(emptyRes.error?.code).toBe(-32602);

      // 3. Rejects single lastHash on >1 tickets
      const singleHashRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: { ticketIds: ['Alpha-1', 'Alpha-2'], priority: 'High', lastHash: a1.sha1 },
        },
      });
      expect(singleHashRes.error?.code).toBe(-32602);

      // 4. Rejects per-ticket prose fields on >1 tickets
      const proseRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: { ticketIds: ['Alpha-1', 'Alpha-2'], title: 'Clobbered Title' },
        },
      });
      expect(proseRes.error?.code).toBe(-32602);

      // 5. lastHashes mismatch aborts atomically with ZERO partial writes
      const conflictRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketIds: ['Alpha-1', 'Alpha-2'],
            priority: 'Critical',
            lastHashes: { 'Alpha-1': a1.sha1!, 'Alpha-2': '0000000000000000000000000000000000000000' },
          },
        },
      });
      expect(conflictRes.error).toBeDefined();
      expect((await filtered.getTicket('Alpha-1'))?.meta.priority).toBeUndefined();
      expect((await filtered.getTicket('Alpha-2'))?.meta.priority).toBeUndefined();

      // 6. Unauthorized project in cross-project batch aborts upfront with ZERO partial writes
      const authRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketIds: ['Alpha-1', 'Secret-1'],
            priority: 'Low',
          },
        },
      });
      expect(authRes.error).toBeDefined();
      expect((await filtered.getTicket('Alpha-1'))?.meta.priority).toBeUndefined();

      // 7. Valid lastHashes succeeds atomically
      const okOccRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketIds: ['Alpha-1', 'Alpha-2'],
            priority: 'High',
            lastHashes: { 'alpha-1': a1.sha1!, 'Alpha-2': a2.sha1! },
          },
        },
      });
      expect(okOccRes.error).toBeUndefined();
      expect((await filtered.getTicket('Alpha-1'))?.meta.priority).toBe('High');
      expect((await filtered.getTicket('Alpha-2'))?.meta.priority).toBe('High');
    });
  });

  describe('Esedre-152: HTTP Remote Storage & API Server Batch Update', () => {
    it('executes updateTickets over HTTP with single POST /api/planning/update-meta and OCC support', async () => {
      const serverStorage = new FilesystemStorageAdapter(tmpRoot, {
        allowedProjects: ['*'],
        dataDir: hubDir,
      });
      const t1 = await serverStorage.createTicket({ projectCode: 'Alpha', title: 'HTTP Batch 1' });
      const t2 = await serverStorage.createTicket({ projectCode: 'Alpha', title: 'HTTP Batch 2' });
      await serverStorage.createTicket({ projectCode: 'Secret', title: 'HTTP Secret' });

      const api = startApiServer(0, serverStorage, hubDir);
      await new Promise<void>((resolve) => {
        if (api.listening) return resolve();
        api.once('listening', () => resolve());
      });
      const addr = api.address() as AddressInfo;
      try {
        const remote = new HttpStorageAdapter({
          host: `http://127.0.0.1:${addr.port}`,
          workspaceRoot: alphaDir,
          config: { projectCode: 'Alpha', allowedProjects: ['Alpha'] },
        });

        // OCC mismatch over HTTP throws EsedreConflictError without partial writes
        await expect(
          remote.updateTickets(
            ['Alpha-1', 'Alpha-2'],
            { priority: 'High' },
            { lastHashes: { 'Alpha-1': t1.sha1!, 'Alpha-2': 'deadbeef1234' } }
          )
        ).rejects.toThrow(EsedreConflictError);
        expect((await serverStorage.getTicket('Alpha-1'))?.meta.priority).toBeUndefined();

        // Unauthorized project over HTTP throws EsedreAuthorizationError without partial writes
        await expect(
          remote.updateTickets(['Alpha-1', 'Secret-1'], { priority: 'Low' })
        ).rejects.toThrow(EsedreAuthorizationError);
        expect((await serverStorage.getTicket('Alpha-1'))?.meta.priority).toBeUndefined();

        // Valid batch update over HTTP succeeds
        const updated = await remote.updateTickets(
          [t1.meta.id, t2.meta.id],
          { status: 'Completed', branch: 'main' },
          { lastHashes: { 'Alpha-1': t1.sha1!, 'Alpha-2': t2.sha1! } }
        );
        expect(updated).toHaveLength(2);
        expect(updated.every((u) => u.meta.status === 'Completed' && u.meta.branch === 'main')).toBe(true);
      } finally {
        await new Promise<void>((resolve) => api.close(() => resolve()));
      }
    });
  });

  describe('Esedre-153: Milestone compact: true & ticketKey Parity', () => {
    it('supports compact: true on esedre_get_milestone and emits ticketKey on esedre_list_tickets and esedre_get_milestone', async () => {
      const storage = new FilesystemStorageAdapter(alphaDir, {
        projectCode: 'Alpha',
        allowedProjects: ['Alpha'],
        dataDir: hubDir,
      });
      const mcp = new EsedreMcpServer(storage, {
        workspaceRoot: alphaDir,
        projectCode: 'Alpha',
        config: { projectCode: 'Alpha', allowedProjects: ['Alpha'], dataDir: hubDir },
      });

      const ms = await storage.createMilestone({
        projectCode: 'Alpha',
        title: 'Release Wave 8',
        status: 'Active',
      });

      const t1 = await storage.createTicket({
        projectCode: 'Alpha',
        title: 'Share Link Infrastructure',
        milestone: String(ms.id),
        priority: 'High',
        summary: 'Paragraph one of a verbose summary.\n\nParagraph two with extra details about share links.',
      });
      const t2 = await storage.createTicket({
        projectCode: 'Alpha',
        title: 'Share Link Consumer',
        milestone: String(ms.id),
        summary: 'Another multi-paragraph summary about share link consumers.',
      });
      await storage.addTicketLink(`Alpha-${t1.meta.id}`, 'blocks', `Alpha-${t2.meta.id}`);
      await storage.addComment(`Alpha-${t2.meta.id}`, { author: 'Agent', text: 'Reviewed.' });
      await storage.claimTicket({ ticketId: `Alpha-${t1.meta.id}`, holder: 'worker-1' });

      const tDone = await storage.createTicket({
        projectCode: 'Alpha',
        title: 'Old Share Prototype',
        milestone: String(ms.id),
        status: 'Completed',
        summary: 'Finished prototype.',
      });

      // 1. esedre_get_milestone with compact: true omits summary and verbose links[] while emitting ticketKey & counts
      const compactMsRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: {
          name: 'esedre_get_milestone',
          arguments: { id: ms.id, project: 'Alpha', compact: true },
        },
      });
      expect(compactMsRes.error).toBeUndefined();
      const compactMs = JSON.parse(compactMsRes.result.content[0].text);
      expect(compactMs.tickets).toHaveLength(3);

      const m1 = compactMs.tickets.find((x: any) => x.id === t1.meta.id);
      const m2 = compactMs.tickets.find((x: any) => x.id === t2.meta.id);
      const mDone = compactMs.tickets.find((x: any) => x.id === tDone.meta.id);

      expect(m1.ticketKey).toBe(`Alpha-${t1.meta.id}`);
      expect(m1.summary).toBeUndefined();
      expect(m1.links).toBeUndefined();
      expect(m1.linkCount).toBe(1);
      expect(m1.leasedBy).toBe('worker-1');
      expect(m1.lease).toBeUndefined();

      expect(m2.ticketKey).toBe(`Alpha-${t2.meta.id}`);
      expect(m2.summary).toBeUndefined();
      expect(m2.links).toBeUndefined();
      expect(m2.linkCount).toBe(1);
      expect(m2.isBlocked).toBe(true);
      expect(m2.commentsCount).toBe(1);

      expect(mDone.ticketKey).toBe(`Alpha-${tDone.meta.id}`);
      expect(mDone.summary).toBeUndefined();

      // 2. esedre_get_milestone default still keeps summary/links[] AND includes ticketKey
      const defaultMsRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 202,
        method: 'tools/call',
        params: {
          name: 'esedre_get_milestone',
          arguments: { id: ms.id, project: 'Alpha' },
        },
      });
      const defaultMs = JSON.parse(defaultMsRes.result.content[0].text);
      const d2 = defaultMs.tickets.find((x: any) => x.id === t2.meta.id);
      expect(d2.ticketKey).toBe(`Alpha-${t2.meta.id}`);
      expect(d2.summary).toContain('multi-paragraph');
      expect(Array.isArray(d2.links)).toBe(true);

      // 3. esedre_list_tickets emits ticketKey across default, compact, and terminal search hits
      const searchDefaultRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 203,
        method: 'tools/call',
        params: {
          name: 'esedre_list_tickets',
          arguments: { project: 'Alpha', search: 'share' },
        },
      });
      const searchDefault = JSON.parse(searchDefaultRes.result.content[0].text);
      expect(searchDefault).toHaveLength(3);
      expect(searchDefault.map((x: any) => x.ticketKey)).toEqual(['Alpha-1', 'Alpha-2', 'Alpha-3']);

      const searchCompactActiveRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 204,
        method: 'tools/call',
        params: {
          name: 'esedre_list_tickets',
          arguments: { project: 'Alpha', search: 'share', compact: true, includeCompleted: false },
        },
      });
      const searchCompactActive = JSON.parse(searchCompactActiveRes.result.content[0].text);
      expect(searchCompactActive).toHaveLength(2);
      expect(searchCompactActive.map((x: any) => x.ticketKey)).toEqual(['Alpha-1', 'Alpha-2']);
      expect(searchCompactActive.every((x: any) => x.summary === undefined && x.links === undefined)).toBe(true);
    });
  });

  describe('CLI Parity: Variadic ese update, ese list ticketKey, and ese milestone get --compact', () => {
    it('supports variadic ese update <id...>, emits ticketKey in ese list --json, and supports ese milestone get --compact', async () => {
      if (!fs.existsSync(cliPath)) {
        return;
      }

      const storage = new FilesystemStorageAdapter(alphaDir, {
        projectCode: 'Alpha',
        allowedProjects: ['Alpha', 'Beta'],
        dataDir: hubDir,
      });
      const ms = await storage.createMilestone({ projectCode: 'Alpha', title: 'CLI Wave', status: 'Active' });
      const t1 = await storage.createTicket({
        projectCode: 'Alpha',
        title: 'CLI Batch 1',
        milestone: String(ms.id),
        summary: 'Verbose CLI summary 1',
      });
      const t2 = await storage.createTicket({
        projectCode: 'Alpha',
        title: 'CLI Batch 2',
        milestone: String(ms.id),
        summary: 'Verbose CLI summary 2',
      });
      await storage.addTicketLink(`Alpha-${t1.meta.id}`, 'blocks', `Alpha-${t2.meta.id}`);

      const env = { ...process.env, ESEDRE_GLOBAL_DIR: fakeGlobalDir, NODE_ENV: 'test' };

      // 1. Variadic ese update
      const updateOut = execFileSync(
        process.execPath,
        [cliPath, 'update', `Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`, '--priority', 'High', '--branch', 'main', '--json'],
        { cwd: alphaDir, env, encoding: 'utf-8' }
      );
      const updateJson = JSON.parse(updateOut);
      expect(updateJson.count).toBe(2);
      expect(updateJson.updated.map((u: any) => u.ticketKey)).toEqual(['Alpha-1', 'Alpha-2']);
      expect(updateJson.updated.every((u: any) => u.priority === 'High' && u.branch === 'main')).toBe(true);

      // 2. ese list --json emits ticketKey
      const listOut = execFileSync(
        process.execPath,
        [cliPath, 'list', '--project', 'Alpha', '--compact', '--json'],
        { cwd: alphaDir, env, encoding: 'utf-8' }
      );
      const listJson = JSON.parse(listOut);
      expect(listJson.map((x: any) => x.ticketKey)).toEqual(['Alpha-1', 'Alpha-2']);

      // 3. ese milestone get --compact --json omits summary and links[] and emits ticketKey
      const msOut = execFileSync(
        process.execPath,
        [cliPath, 'milestone', 'get', String(ms.id), '--project', 'Alpha', '--compact', '--json'],
        { cwd: alphaDir, env, encoding: 'utf-8' }
      );
      const msJson = JSON.parse(msOut);
      expect(msJson.tickets).toHaveLength(2);
      expect(msJson.tickets.map((x: any) => x.ticketKey)).toEqual(['Alpha-1', 'Alpha-2']);
      expect(msJson.tickets.every((x: any) => x.summary === undefined && x.links === undefined && x.linkCount === 1)).toBe(true);
    });
  });
});
