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
import { EsedreLeaseConflictError } from '../src/types.js';

const cliPath = path.resolve(process.cwd(), 'dist', 'esedre.mjs');

async function callRpc(server: EsedreMcpServer, req: any): Promise<any> {
  return (server as any).handleRequest(req);
}

describe('Batch Lease Claim, Renew & Release (Esedre-162)', () => {
  let tmpRoot: string;
  let hubDir: string;
  let alphaDir: string;
  let betaDir: string;
  let fakeGlobalDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-batch-leases-'));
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

  describe('Storage & SecurityFilter Atomicity', () => {
    it('claims, renews, and releases multiple tickets atomically with upfront conflict checks', async () => {
      const storage = new FilesystemStorageAdapter(alphaDir, {
        projectCode: 'Alpha',
        allowedProjects: ['Alpha', 'Beta'],
        dataDir: hubDir,
      });

      const t1 = await storage.createTicket({ projectCode: 'Alpha', title: 'Sprint Task 1' });
      const t2 = await storage.createTicket({ projectCode: 'Alpha', title: 'Sprint Task 2' });
      const t3 = await storage.createTicket({ projectCode: 'Beta', title: 'Beta Sprint Task 3' });

      // Pre-claim t2 by another worker to verify atomic upfront conflict rejection
      await storage.claimTicket({
        ticketId: `Alpha-${t2.meta.id}`,
        holder: 'other-worker',
        branch: 'feat/other',
      });

      await expect(
        storage.claimTickets({
          ticketIds: [`Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`, `Beta-${t3.meta.id}`],
          holder: 'sprint-worker',
          branch: 'release/upcoming',
        })
      ).rejects.toThrow(EsedreLeaseConflictError);

      // Neither t1 nor t3 should have been leased or transitioned on failed batch claim
      expect(await storage.getTicketLease(`Alpha-${t1.meta.id}`)).toBeNull();
      expect(await storage.getTicketLease(`Beta-${t3.meta.id}`)).toBeNull();
      expect((await storage.getTicket(`Alpha-${t1.meta.id}`))?.meta.status).toBe('Planned');
      expect((await storage.getTicket(`Beta-${t3.meta.id}`))?.meta.status).toBe('Planned');

      // Release t2 and batch claim all 3 (with a duplicate to verify deduplication)
      await storage.releaseTicket({ ticketId: `Alpha-${t2.meta.id}`, holder: 'other-worker' });

      const claimed = await storage.claimTickets({
        ticketIds: [`Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`, `Beta-${t3.meta.id}`, `alpha-${t1.meta.id}`],
        holder: 'sprint-worker',
        sessionId: 'sess-batch-1',
        branch: 'release/upcoming',
        ttlMinutes: 45,
      });

      expect(claimed).toHaveLength(3);
      expect(claimed.map((c) => c.lease.ticketKey)).toEqual([
        `Alpha-${t1.meta.id}`,
        `Alpha-${t2.meta.id}`,
        `Beta-${t3.meta.id}`,
      ]);
      for (const item of claimed) {
        expect(item.lease.holder).toBe('sprint-worker');
        expect(item.lease.ttlMinutes).toBe(45);
        expect(item.ticket.meta.status).toBe('In Development');
      }

      // Batch renew fails atomically if wrong holder without force
      await expect(
        storage.renewLeases({
          ticketIds: [`Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`],
          holder: 'wrong-worker',
          ttlMinutes: 90,
        })
      ).rejects.toThrow(EsedreLeaseConflictError);

      // Batch renew succeeds for same-host matching sessionId relay handover
      const renewed = await storage.renewLeases({
        ticketIds: [`Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`, `Beta-${t3.meta.id}`],
        holder: 'sprint-worker-relay',
        sessionId: 'sess-batch-1',
        ttlMinutes: 90,
      });
      expect(renewed).toHaveLength(3);
      expect(renewed.every((l) => l.ttlMinutes === 90 && l.holder === 'sprint-worker-relay')).toBe(true);

      // Batch release fails atomically if wrong holder without force (no leases unlinked)
      await expect(
        storage.releaseTickets({
          ticketIds: [`Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`],
          holder: 'wrong-worker',
        })
      ).rejects.toThrow(EsedreLeaseConflictError);
      expect(await storage.getTicketLease(`Alpha-${t1.meta.id}`)).not.toBeNull();

      // Batch release succeeds for matching sessionId
      const released = await storage.releaseTickets({
        ticketIds: [`Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`, `Beta-${t3.meta.id}`],
        holder: 'sprint-worker-relay',
        sessionId: 'sess-batch-1',
      });
      expect(released).toHaveLength(3);
      expect(released.every((r) => r.released)).toBe(true);
      expect(await storage.listLeases('all')).toHaveLength(0);
    });

    it('enforces allowedProjects upfront in SecurityFilter without partial mutations', async () => {
      const raw = new FilesystemStorageAdapter(alphaDir, {
        projectCode: 'Alpha',
        allowedProjects: ['*'],
        dataDir: hubDir,
      });
      const alphaTicket = await raw.createTicket({ projectCode: 'Alpha', title: 'Allowed Alpha' });
      const secretTicket = await raw.createTicket({ projectCode: 'Secret', title: 'Restricted Secret' });

      const filtered = new SecurityFilter(raw, {
        projectCode: 'Alpha',
        allowedProjects: ['Alpha'],
        dataDir: hubDir,
      });

      await expect(
        filtered.claimTickets({
          ticketIds: [`Alpha-${alphaTicket.meta.id}`, `Secret-${secretTicket.meta.id}`],
          holder: 'agent-1',
        })
      ).rejects.toThrow(EsedreAuthorizationError);

      // Alpha ticket must remain unleased because authorization failed upfront
      expect(await raw.getTicketLease(`Alpha-${alphaTicket.meta.id}`)).toBeNull();
    });
  });

  describe('MCP Batch Lease Tools & Single Snapshot Refresh', () => {
    it('exposes ticketIds and ids in tools/list schemas for all three lease tools', async () => {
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

      const listRes = await callRpc(mcp, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
      const tools: any[] = listRes.result.tools;
      for (const name of ['esedre_claim_ticket', 'esedre_renew_lease', 'esedre_release_ticket']) {
        const tool = tools.find((t) => t.name === name);
        expect(tool).toBeDefined();
        expect(tool.inputSchema.properties.ticketIds).toBeDefined();
        expect(tool.inputSchema.properties.ids).toBeDefined();
      }
    });

    it('claims, renews, and releases batches with exactly one snapshot refresh per call and redacts worktree', async () => {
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

      const t1 = await filtered.createTicket({ projectCode: 'Alpha', title: 'MCP Lease 1' });
      const t2 = await filtered.createTicket({ projectCode: 'Alpha', title: 'MCP Lease 2' });
      const t3 = await filtered.createTicket({ projectCode: 'Alpha', title: 'MCP Lease 3' });

      const refreshSpy = vi.spyOn(mcp as any, 'refreshProjectSnapshots');

      // 1. Batch Claim
      const claimRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'esedre_claim_ticket',
          arguments: {
            ticketIds: [`Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`, `Alpha-${t3.meta.id}`],
            holder: 'sprint-coordinator',
            branch: 'release/upcoming',
            ttlMinutes: 60,
          },
        },
      });
      expect(claimRes.error).toBeUndefined();
      const claimPayload = JSON.parse(claimRes.result.content[0].text);
      expect(claimPayload.success).toBe(true);
      expect(claimPayload.count).toBe(3);
      expect(claimPayload.claimed).toHaveLength(3);
      expect(claimPayload.snapshotRefreshed).toBe(true);
      expect(claimPayload.refreshedProjects).toContain('Alpha');
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      for (const item of claimPayload.claimed) {
        expect(item.ticket.status).toBe('In Development');
        expect(item.lease.worktree).toBeUndefined();
      }

      // 2. Batch Renew (using ids alias)
      refreshSpy.mockClear();
      const renewRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'esedre_renew_lease',
          arguments: {
            ids: [`Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`, `Alpha-${t3.meta.id}`],
            holder: 'sprint-coordinator',
            ttlMinutes: 120,
          },
        },
      });
      expect(renewRes.error).toBeUndefined();
      const renewPayload = JSON.parse(renewRes.result.content[0].text);
      expect(renewPayload.success).toBe(true);
      expect(renewPayload.count).toBe(3);
      expect(renewPayload.leases).toHaveLength(3);
      expect(renewPayload.leases.every((l: any) => l.ttlMinutes === 120 && l.worktree === undefined)).toBe(true);
      expect(refreshSpy).toHaveBeenCalledTimes(1);

      // 3. Batch Release with finalStatus, release tag, and notes
      refreshSpy.mockClear();
      const releaseRes = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'esedre_release_ticket',
          arguments: {
            ticketIds: [`Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`, `Alpha-${t3.meta.id}`],
            holder: 'sprint-coordinator',
            finalStatus: 'Completed',
            release: 'v9.0.1',
            notes: 'Sprint v9.0.1 verified and completed.',
          },
        },
      });
      expect(releaseRes.error).toBeUndefined();
      const releasePayload = JSON.parse(releaseRes.result.content[0].text);
      expect(releasePayload.success).toBe(true);
      expect(releasePayload.count).toBe(3);
      expect(releasePayload.released).toHaveLength(3);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      for (const item of releasePayload.released) {
        expect(item.released).toBe(true);
        expect(item.status).toBe('Completed');
        expect(item.isActivePlanning).toBe(false);
        expect(item.release).toBe('v9.0.1');
        expect(item.branch).toBe('release/upcoming');
        expect(item.previousLease?.worktree).toBeUndefined();
      }

      // Verify notes were appended and leases are gone
      expect(await filtered.listLeases('Alpha')).toHaveLength(0);
      const after1 = await filtered.getTicket(`Alpha-${t1.meta.id}`);
      expect(after1?.comments.some((c) => c.text.includes('Sprint v9.0.1 verified'))).toBe(true);

      // 4. Validation errors (-32602)
      const bothErr = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'esedre_claim_ticket',
          arguments: { ticketId: 1, ticketIds: [1, 2] },
        },
      });
      expect(bothErr.error?.code).toBe(-32602);

      const emptyErr = await callRpc(mcp, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'esedre_release_ticket',
          arguments: { ticketIds: [] },
        },
      });
      expect(emptyErr.error?.code).toBe(-32602);
    });
  });

  describe('REST API & HttpStorageAdapter Batch Leases', () => {
    it('supports batch claimTickets, renewLeases, and releaseTickets over HTTP', async () => {
      const serverStorage = new FilesystemStorageAdapter(alphaDir, {
        projectCode: 'Alpha',
        allowedProjects: ['Alpha', 'Beta'],
        dataDir: hubDir,
      });
      const t1 = await serverStorage.createTicket({ projectCode: 'Alpha', title: 'HTTP Lease 1' });
      const t2 = await serverStorage.createTicket({ projectCode: 'Alpha', title: 'HTTP Lease 2' });

      const api = startApiServer(0, serverStorage, hubDir);
      await new Promise<void>((resolve) => {
        if (api.listening) return resolve();
        api.once('listening', () => resolve());
      });
      try {
        const addr = api.address() as AddressInfo;
        const http = new HttpStorageAdapter({
          host: `http://127.0.0.1:${addr.port}`,
          workspaceRoot: alphaDir,
          config: { projectCode: 'Alpha', allowedProjects: ['Alpha'] },
        });

        const claimed = await http.claimTickets({
          ticketIds: [`Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`],
          holder: 'remote-worker',
          branch: 'release/upcoming',
          ttlMinutes: 30,
        });
        expect(claimed).toHaveLength(2);
        expect(claimed.every((c) => c.ticket.meta.status === 'In Development')).toBe(true);

        const renewed = await http.renewLeases({
          ticketIds: [`Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`],
          holder: 'remote-worker',
          ttlMinutes: 75,
        });
        expect(renewed).toHaveLength(2);
        expect(renewed.every((l) => l.ttlMinutes === 75)).toBe(true);

        const released = await http.releaseTickets({
          ticketIds: [`Alpha-${t1.meta.id}`, `Alpha-${t2.meta.id}`],
          holder: 'remote-worker',
        });
        expect(released).toHaveLength(2);
        expect(released.every((r) => r.released)).toBe(true);
      } finally {
        await new Promise<void>((resolve) => api.close(() => resolve()));
      }
    });
  });

  describe('CLI Batch Lease Commands', () => {
    it('supports multi-positional ese lease claim, ese renew, and ese release with --json', () => {
      const env = {
        ...process.env,
        ESEDRE_GLOBAL_DIR: fakeGlobalDir,
      };
      const runCli = (args: string[]) =>
        JSON.parse(
          execFileSync(process.execPath, [cliPath, ...args], {
            cwd: alphaDir,
            env,
            encoding: 'utf-8',
          })
        );

      const c1 = runCli(['create', '--title', 'CLI Batch Lease 1', '--json']);
      const c2 = runCli(['create', '--title', 'CLI Batch Lease 2', '--json']);
      const k1 = `Alpha-${c1.meta.id}`;
      const k2 = `Alpha-${c2.meta.id}`;

      const claimOut = runCli([
        'lease',
        'claim',
        k1,
        k2,
        '--by',
        'cli-batch-worker',
        '--branch',
        'release/upcoming',
        '--json',
      ]);
      expect(claimOut.success).toBe(true);
      expect(claimOut.count).toBe(2);
      expect(claimOut.claimed.map((c: any) => c.ticketKey)).toEqual([k1, k2]);

      const renewOut = runCli(['renew', k1, k2, '--by', 'cli-batch-worker', '--ttl', '95', '--json']);
      expect(renewOut.success).toBe(true);
      expect(renewOut.count).toBe(2);
      expect(renewOut.leases.every((l: any) => l.ttlMinutes === 95)).toBe(true);

      const releaseOut = runCli([
        'release',
        k1,
        k2,
        '--by',
        'cli-batch-worker',
        '--status',
        'Completed',
        '--release',
        'v9.0.2',
        '--notes',
        'Batch released via CLI',
        '--json',
      ]);
      expect(releaseOut.success).toBe(true);
      expect(releaseOut.count).toBe(2);
      expect(releaseOut.released.every((r: any) => r.released && r.status === 'Completed' && r.release === 'v9.0.2')).toBe(true);
      expect(releaseOut.released.every((r: any) => r.branch === 'release/upcoming')).toBe(true);

      // Snapshot on disk reflects completed state and zero active leases
      const snap = JSON.parse(fs.readFileSync(path.join(alphaDir, '.esedre', 'snapshot.json'), 'utf-8'));
      expect(snap.activeLeases || []).toHaveLength(0);
      expect(snap.tickets.find((t: any) => t.ticketKey === k1)?.status).toBe('Completed');
      expect(snap.tickets.find((t: any) => t.ticketKey === k2)?.status).toBe('Completed');
    });
  });
});
