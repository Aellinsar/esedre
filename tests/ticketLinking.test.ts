import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FilesystemStorageAdapter } from '../src/storage/filesystem.js';
import { SecurityFilter } from '../src/securityFilter.js';
import { generateProjectSnapshot } from '../src/snapshot.js';
import { EsedreMcpServer } from '../src/mcp/server.js';
import { EsedreAuthorizationError } from '../src/config.js';

describe('Cross-Project Ticket Linking & Dependencies', () => {
  let tmpDir: string;
  let hubDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-link-test-'));
    hubDir = path.join(tmpDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });

    // Create project Core in hub
    const coreDir = path.join(hubDir, 'projects', 'Core');
    fs.mkdirSync(path.join(coreDir, 'tickets'), { recursive: true });
    fs.writeFileSync(
      path.join(coreDir, 'project.json'),
      JSON.stringify({ code: 'Core', name: 'Core Engine' }, null, 2) + '\n'
    );

    // Create project Web in hub
    const webDir = path.join(hubDir, 'projects', 'Web');
    fs.mkdirSync(path.join(webDir, 'tickets'), { recursive: true });
    fs.writeFileSync(
      path.join(webDir, 'project.json'),
      JSON.stringify({ code: 'Web', name: 'Web Client' }, null, 2) + '\n'
    );
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  describe('Storage Adapter Linking CRUD', () => {
    it('creates bi-directional link with inverse relation within the same project', async () => {
      const storage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir, projectCode: 'Core' });

      // Create two tickets in Core
      const t1 = await storage.createTicket({
        title: 'Database Schema Migration',
        type: 'Platform',
        projectCode: 'Core',
      });
      const t2 = await storage.createTicket({
        title: 'User Profile API Endpoint',
        type: 'Feature',
        projectCode: 'Core',
      });

      expect(t1.meta.id).toBe(1);
      expect(t2.meta.id).toBe(2);

      // Link: Core-1 blocks Core-2
      const result = await storage.addTicketLink('Core-1', 'blocks', 'Core-2', { author: 'Developer' });

      expect(result.source.meta.id).toBe(1);
      expect(result.source.links).toHaveLength(1);
      expect(result.source.links![0].relation).toBe('blocks');
      expect(result.source.links![0].targetKey).toBe('Core-2');
      expect(result.source.links![0].targetProject).toBe('Core');
      expect(result.source.links![0].targetId).toBe(2);
      expect(result.source.links![0].targetTitle).toBe('User Profile API Endpoint');
      expect(result.source.isBlocked).toBe(false);

      // Verify reciprocal link on target (Core-2)
      const fetched2 = await storage.getTicket('Core-2');
      expect(fetched2).not.toBeNull();
      expect(fetched2!.links).toHaveLength(1);
      expect(fetched2!.links![0].relation).toBe('blocked-by');
      expect(fetched2!.links![0].targetKey).toBe('Core-1');
      expect(fetched2!.links![0].targetProject).toBe('Core');
      expect(fetched2!.links![0].targetId).toBe(1);
      expect(fetched2!.links![0].targetTitle).toBe('Database Schema Migration');
      expect(fetched2!.links![0].isTargetCompleted).toBe(false);
      // Core-2 is blocked because Core-1 is not completed
      expect(fetched2!.isBlocked).toBe(true);

      // Complete Core-1
      await storage.updateTicket('Core-1', { status: 'Completed' });

      // Core-2 should no longer be blocked
      const fetched2AfterComplete = await storage.getTicket('Core-2');
      expect(fetched2AfterComplete!.links![0].isTargetCompleted).toBe(true);
      expect(fetched2AfterComplete!.isBlocked).toBe(false);
    });

    it('supports parent-of / child-of hierarchy and duplicates relations', async () => {
      const storage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir, projectCode: 'Core' });

      const epic = await storage.createTicket({ title: 'Authentication Redesign', type: 'Feature', projectCode: 'Core' });
      const subtask = await storage.createTicket({ title: 'OAuth2 Provider', type: 'Feature', projectCode: 'Core' });
      const dup = await storage.createTicket({ title: 'Duplicate OAuth Provider', type: 'Feature', projectCode: 'Core' });

      // Epic parent-of Subtask
      await storage.addTicketLink('Core-1', 'parent-of', 'Core-2');

      const fetchedEpic = await storage.getTicket('Core-1');
      const fetchedSubtask = await storage.getTicket('Core-2');

      expect(fetchedEpic!.links![0].relation).toBe('parent-of');
      expect(fetchedEpic!.links![0].targetKey).toBe('Core-2');
      expect(fetchedSubtask!.links![0].relation).toBe('child-of');
      expect(fetchedSubtask!.links![0].targetKey).toBe('Core-1');

      // Dup duplicates Subtask
      await storage.addTicketLink('Core-3', 'duplicates', 'Core-2');

      const fetchedDup = await storage.getTicket('Core-3');
      const fetchedSubtaskAfterDup = await storage.getTicket('Core-2');

      expect(fetchedDup!.links![0].relation).toBe('duplicates');
      expect(fetchedDup!.links![0].targetKey).toBe('Core-2');
      const dupLinkOnSubtask = fetchedSubtaskAfterDup!.links!.find((l) => l.targetKey === 'Core-3');
      expect(dupLinkOnSubtask).toBeDefined();
      expect(dupLinkOnSubtask!.relation).toBe('duplicated-by');
    });

    it('removes link bi-directionally', async () => {
      const storage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir, projectCode: 'Core' });

      await storage.createTicket({ title: 'Task A', type: 'Feature', projectCode: 'Core' });
      await storage.createTicket({ title: 'Task B', type: 'Feature', projectCode: 'Core' });

      await storage.addTicketLink('Core-1', 'relates-to', 'Core-2');
      expect((await storage.getTicket('Core-1'))!.links).toHaveLength(1);
      expect((await storage.getTicket('Core-2'))!.links).toHaveLength(1);

      // Unlink
      await storage.removeTicketLink('Core-1', 'Core-2');

      expect((await storage.getTicket('Core-1'))!.links).toHaveLength(0);
      expect((await storage.getTicket('Core-2'))!.links).toHaveLength(0);
    });
  });

  describe('Cycle Detection & Self-Link Prevention', () => {
    it('prevents direct self-linking', async () => {
      const storage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir, projectCode: 'Core' });
      await storage.createTicket({ title: 'Task A', type: 'Feature', projectCode: 'Core' });

      await expect(storage.addTicketLink('Core-1', 'blocks', 'Core-1')).rejects.toThrow(
        /Cannot link ticket Core-1 to itself/
      );
    });

    it('detects 2-node direct cycle for blocks relation', async () => {
      const storage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir, projectCode: 'Core' });
      await storage.createTicket({ title: 'Task A', type: 'Feature', projectCode: 'Core' });
      await storage.createTicket({ title: 'Task B', type: 'Feature', projectCode: 'Core' });

      // Core-1 blocks Core-2
      await storage.addTicketLink('Core-1', 'blocks', 'Core-2');

      // Attempt Core-2 blocks Core-1
      await expect(storage.addTicketLink('Core-2', 'blocks', 'Core-1')).rejects.toThrow(
        /Circular dependency detected/
      );
    });

    it('detects 3-node transitive cycle for blocks and parent-of relations', async () => {
      const storage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir, projectCode: 'Core' });
      await storage.createTicket({ title: 'Task 1', type: 'Feature', projectCode: 'Core' });
      await storage.createTicket({ title: 'Task 2', type: 'Feature', projectCode: 'Core' });
      await storage.createTicket({ title: 'Task 3', type: 'Feature', projectCode: 'Core' });

      // 1 blocks 2
      await storage.addTicketLink('Core-1', 'blocks', 'Core-2');
      // 2 blocks 3
      await storage.addTicketLink('Core-2', 'blocks', 'Core-3');

      // Attempt 3 blocks 1 -> cycle!
      await expect(storage.addTicketLink('Core-3', 'blocks', 'Core-1')).rejects.toThrow(
        /Circular dependency detected/
      );

      // Attempt 3 parent-of 2 -> cycle!
      await storage.addTicketLink('Core-1', 'parent-of', 'Core-2');
      await expect(storage.addTicketLink('Core-2', 'parent-of', 'Core-1')).rejects.toThrow(
        /Circular dependency detected/
      );
    });
  });

  describe('Cross-Project Linking & Security Allow-List Isolation', () => {
    it('establishes cross-project link between Core and Web', async () => {
      const storage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir });

      const coreTicket = await storage.createTicket({
        title: 'Backend Auth Protocol',
        type: 'Platform',
        projectCode: 'Core',
      });
      const webTicket = await storage.createTicket({
        title: 'Web Login Screen',
        type: 'Feature',
        projectCode: 'Web',
      });

      expect(coreTicket.meta.id).toBe(1);
      expect(webTicket.meta.id).toBe(1);

      // Core-1 blocks Web-1
      const result = await storage.addTicketLink('Core-1', 'blocks', 'Web-1');

      expect(result.source.links![0].targetKey).toBe('Web-1');
      expect(result.source.links![0].targetProject).toBe('Web');
      expect(result.source.links![0].targetTitle).toBe('Web Login Screen');

      const fetchedWeb = await storage.getTicket('Web-1');
      expect(fetchedWeb!.links![0].targetKey).toBe('Core-1');
      expect(fetchedWeb!.links![0].targetProject).toBe('Core');
      expect(fetchedWeb!.links![0].relation).toBe('blocked-by');
      expect(fetchedWeb!.isBlocked).toBe(true);
    });

    it('redacts target metadata when target project is outside allowedProjects', async () => {
      const rawStorage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir });

      await rawStorage.createTicket({ title: 'Core Secret Engine', type: 'Platform', projectCode: 'Core' });
      await rawStorage.createTicket({ title: 'Web App', type: 'Feature', projectCode: 'Web' });

      // Link Core-1 relates-to Web-1
      await rawStorage.addTicketLink('Core-1', 'relates-to', 'Web-1');

      // SecurityFilter configured strictly for Web (cannot inspect Core metadata)
      const webOnlySecurity = new SecurityFilter(rawStorage, {
        projectCode: 'Web',
        allowedProjects: ['Web'],
      });

      const webTicket = await webOnlySecurity.getTicket('Web-1');
      expect(webTicket).not.toBeNull();
      expect(webTicket!.links).toHaveLength(1);
      // Link exists with targetKey and targetProject, but title is redacted
      expect(webTicket!.links![0].targetKey).toBe('Core-1');
      expect(webTicket!.links![0].targetProject).toBe('Core');
      expect(webTicket!.links![0].targetTitle).toBe('[Restricted Project]');
      expect(webTicket!.links![0].targetStatus).toBeUndefined();

      // Attempting to mutate unauthorized source project throws EsedreAuthorizationError
      await expect(
        webOnlySecurity.addTicketLink('Core-1', 'relates-to', 'Web-1')
      ).rejects.toThrow(EsedreAuthorizationError);

      // Esedre-155: Attempting to link or unlink an unauthorized target project throws EsedreAuthorizationError
      // without mutating restricted project meta.json or leaking ticket existence
      const coreMetaBefore = fs.readFileSync(
        path.join(hubDir, 'projects', 'Core', 'tickets', '1', 'meta.json'),
        'utf-8'
      );
      await expect(
        webOnlySecurity.addTicketLink('Web-1', 'blocks', 'Core-1')
      ).rejects.toThrow(EsedreAuthorizationError);
      await expect(
        webOnlySecurity.addTicketLink('Web-1', 'relates-to', 'Core-9999')
      ).rejects.toThrow(EsedreAuthorizationError);
      await expect(
        webOnlySecurity.addTicketLinks('Web-1', 'relates-to', ['Core-1'])
      ).rejects.toThrow(EsedreAuthorizationError);
      await expect(
        webOnlySecurity.removeTicketLink('Web-1', 'Core-1')
      ).rejects.toThrow(EsedreAuthorizationError);
      await expect(
        webOnlySecurity.removeTicketLinks('Web-1', ['Core-1'])
      ).rejects.toThrow(EsedreAuthorizationError);
      await expect(
        webOnlySecurity.createTicket({
          title: 'Web Ticket With Unauthorized Link',
          projectCode: 'Web',
          links: [{ relation: 'relates-to', targetTicketId: 'Core-1' }],
        })
      ).rejects.toThrow(EsedreAuthorizationError);
      const coreMetaAfter = fs.readFileSync(
        path.join(hubDir, 'projects', 'Core', 'tickets', '1', 'meta.json'),
        'utf-8'
      );
      expect(coreMetaAfter).toBe(coreMetaBefore);
    });
  });

  describe('Query Filters & Snapshot Invalidation', () => {
    it('filters tickets by isBlocked and linkedTo', async () => {
      const storage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir, projectCode: 'Core' });

      await storage.createTicket({ title: 'Ticket 1', type: 'Feature', projectCode: 'Core' });
      await storage.createTicket({ title: 'Ticket 2', type: 'Feature', projectCode: 'Core' });
      await storage.createTicket({ title: 'Ticket 3', type: 'Feature', projectCode: 'Core' });

      // Core-1 blocks Core-2
      await storage.addTicketLink('Core-1', 'blocks', 'Core-2');

      // Filter by isBlocked
      const blockedTickets = await storage.listTickets({ project: 'Core', isBlocked: true });
      expect(blockedTickets).toHaveLength(1);
      expect(blockedTickets[0].meta.id).toBe(2);

      const unblockedTickets = await storage.listTickets({ project: 'Core', isBlocked: false });
      expect(unblockedTickets).toHaveLength(2);
      expect(unblockedTickets.map((t) => t.meta.id).sort()).toEqual([1, 3]);

      // Filter by linkedTo
      const linkedTo1 = await storage.listTickets({ linkedTo: 'Core-1' });
      expect(linkedTo1).toHaveLength(1);
      expect(linkedTo1[0].meta.id).toBe(2);
    });

    it('generates snapshot projection containing links and isBlocked status', async () => {
      const storage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir, projectCode: 'Core' });

      await storage.createTicket({ title: 'Base Task', type: 'Feature', projectCode: 'Core' });
      await storage.createTicket({ title: 'Dependent Task', type: 'Feature', projectCode: 'Core' });

      await storage.addTicketLink('Core-1', 'blocks', 'Core-2');

      const snapshot = await generateProjectSnapshot(storage, 'Core', tmpDir);

      expect(snapshot.projectCode).toBe('Core');
      expect(snapshot.tickets).toHaveLength(2);

      const snap1 = snapshot.tickets.find((t) => t.id === 1);
      const snap2 = snapshot.tickets.find((t) => t.id === 2);

      expect(snap1?.links).toHaveLength(1);
      expect(snap1?.links![0].relation).toBe('blocks');
      expect(snap1?.isBlocked).toBe(false);

      expect(snap2?.links).toHaveLength(1);
      expect(snap2?.links![0].relation).toBe('blocked-by');
      expect(snap2?.isBlocked).toBe(true);
    });

    it('updates links targetKey and targetProject on project code rename', async () => {
      const storage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir, projectCode: 'Core' });

      await storage.createTicket({ title: 'Core Task', type: 'Feature', projectCode: 'Core' });
      await storage.createTicket({ title: 'Web Task', type: 'Feature', projectCode: 'Web' });

      await storage.addTicketLink('Core-1', 'relates-to', 'Web-1');

      // Rename project Web -> Frontend
      const renRes = await storage.renameProjectCode({
        oldCode: 'Web',
        newCode: 'Frontend',
        newName: 'Frontend App',
      });
      expect(renRes.success).toBe(true);

      // Check Core-1 link targetKey has updated to Frontend-1
      const fetchedCore = await storage.getTicket('Core-1');
      expect(fetchedCore).not.toBeNull();
      expect(fetchedCore!.links![0].targetKey).toBe('Frontend-1');
      expect(fetchedCore!.links![0].targetProject).toBe('Frontend');
    });
  });

  describe('MCP Protocol Integration for Ticket Linking', () => {
    it('executes esedre_link_ticket and esedre_unlink_ticket via JSON-RPC', async () => {
      const storage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir, projectCode: 'Core' });
      const server = new EsedreMcpServer(storage);

      const callRpc = async (req: any) => {
        return await (server as any).handleRequest(req);
      };

      await storage.createTicket({ title: 'MCP Task Alpha', type: 'Feature', projectCode: 'Core' });
      await storage.createTicket({ title: 'MCP Task Beta', type: 'Feature', projectCode: 'Core' });

      // Call esedre_link_ticket
      const linkRes = await callRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: {
            sourceTicketId: 'Core-1',
            relation: 'blocks',
            targetTicketId: 'Core-2',
            author: 'MCP-Agent',
          },
        },
      });

      expect(linkRes.error).toBeUndefined();
      const linkOutput = JSON.parse(linkRes.result.content[0].text);
      expect(linkOutput.success).toBe(true);
      expect(linkOutput.sourceKey).toBe('Core-1');
      expect(linkOutput.relation).toBe('blocks');
      expect(linkOutput.targetKey).toBe('Core-2');
      expect(linkOutput.links).toHaveLength(1);

      // Call esedre_list_tickets with isBlocked filter
      const listRes = await callRpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'esedre_list_tickets',
          arguments: {
            project: 'Core',
            isBlocked: true,
          },
        },
      });

      const listOutput = JSON.parse(listRes.result.content[0].text);
      expect(listOutput).toHaveLength(1);
      expect(listOutput[0].id).toBe(2);
      expect(listOutput[0].isBlocked).toBe(true);

      // Call esedre_unlink_ticket
      const unlinkRes = await callRpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'esedre_unlink_ticket',
          arguments: {
            sourceTicketId: 'Core-1',
            targetTicketId: 'Core-2',
          },
        },
      });

      expect(unlinkRes.error).toBeUndefined();
      const unlinkOutput = JSON.parse(unlinkRes.result.content[0].text);
      expect(unlinkOutput.success).toBe(true);
      expect(unlinkOutput.sourceKey).toBe('Core-1');
      expect(unlinkOutput.targetKey).toBe('Core-2');
      expect(unlinkOutput.links).toHaveLength(0);

      const fetched1 = await storage.getTicket('Core-1');
      expect(fetched1!.links).toHaveLength(0);
    });

    it('supports id/targetId/sourceId aliases and returns explicit parameter error messages in link and unlink', async () => {
      const storage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir, projectCode: 'Core' });
      const server = new EsedreMcpServer(storage);

      const callRpc = async (req: any) => {
        return await (server as any).handleRequest(req);
      };

      await storage.createTicket({ title: 'Task One', type: 'Feature', projectCode: 'Core' });
      await storage.createTicket({ title: 'Task Two', type: 'Feature', projectCode: 'Core' });

      // 1. Calling link with no arguments returns explicit error naming both
      const noArgsRes = await callRpc({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: {},
        },
      });
      expect(noArgsRes.error).toBeDefined();
      expect(noArgsRes.error.message).toContain('sourceTicketId and targetTicketId are required');

      // 2. Calling link with only targetId returns sourceTicketId is required
      const missingSourceRes = await callRpc({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: { targetId: 'Core-2', relation: 'blocks' },
        },
      });
      expect(missingSourceRes.error).toBeDefined();
      expect(missingSourceRes.error.message).toContain('sourceTicketId is required');

      // 3. Calling link with only id returns targetTicketId is required
      const missingTargetRes = await callRpc({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: { id: 'Core-1', relation: 'blocks' },
        },
      });
      expect(missingTargetRes.error).toBeDefined();
      expect(missingTargetRes.error.message).toContain('targetTicketId is required');

      // 4. Calling link with id and targetId but missing relation
      const missingRelRes = await callRpc({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: { id: 'Core-1', targetId: 'Core-2' },
        },
      });
      expect(missingRelRes.error).toBeDefined();
      expect(missingRelRes.error.message).toContain('relation is required');

      // 5. Calling link with id and targetId succeeds
      const aliasLinkRes = await callRpc({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: {
            id: 'Core-1',
            relation: 'relates-to',
            targetId: 'Core-2',
          },
        },
      });
      expect(aliasLinkRes.error).toBeUndefined();
      const linkOutput = JSON.parse(aliasLinkRes.result.content[0].text);
      expect(linkOutput.success).toBe(true);
      expect(linkOutput.sourceKey).toBe('Core-1');
      expect(linkOutput.targetKey).toBe('Core-2');

      // 6. Calling unlink with no arguments returns explicit error naming both
      const noArgsUnlinkRes = await callRpc({
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: {
          name: 'esedre_unlink_ticket',
          arguments: {},
        },
      });
      expect(noArgsUnlinkRes.error).toBeDefined();
      expect(noArgsUnlinkRes.error.message).toContain('sourceTicketId and targetTicketId are required');

      // 7. Calling unlink with only targetId
      const unlinkMissingSourceRes = await callRpc({
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: {
          name: 'esedre_unlink_ticket',
          arguments: { targetId: 'Core-2' },
        },
      });
      expect(unlinkMissingSourceRes.error).toBeDefined();
      expect(unlinkMissingSourceRes.error.message).toContain('sourceTicketId is required');

      // 8. Calling unlink with only sourceId
      const unlinkMissingTargetRes = await callRpc({
        jsonrpc: '2.0',
        id: 17,
        method: 'tools/call',
        params: {
          name: 'esedre_unlink_ticket',
          arguments: { sourceId: 'Core-1' },
        },
      });
      expect(unlinkMissingTargetRes.error).toBeDefined();
      expect(unlinkMissingTargetRes.error.message).toContain('targetTicketId is required');

      // 9. Calling unlink with id and targetId aliases succeeds
      const aliasUnlinkRes = await callRpc({
        jsonrpc: '2.0',
        id: 18,
        method: 'tools/call',
        params: {
          name: 'esedre_unlink_ticket',
          arguments: {
            id: 'Core-1',
            targetId: 'Core-2',
          },
        },
      });
      expect(aliasUnlinkRes.error).toBeUndefined();
      const unlinkOutput = JSON.parse(aliasUnlinkRes.result.content[0].text);
      expect(unlinkOutput.success).toBe(true);

      // 10. Calling get_ticket and save_plan with id alias succeeds
      const getTicketRes = await callRpc({
        jsonrpc: '2.0',
        id: 19,
        method: 'tools/call',
        params: {
          name: 'esedre_get_ticket',
          arguments: { id: 'Core-1' },
        },
      });
      expect(getTicketRes.error).toBeUndefined();
      const ticketOutput = JSON.parse(getTicketRes.result.content[0].text);
      expect(ticketOutput.meta.id).toBe(1);
    });

    it('resolves unqualified numeric ticket IDs via project parameter when multiple projects have the same ticket numbers', async () => {
      // Unscoped adapter (no default projectCode), wrapped in SecurityFilter
      const rawStorage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir });
      const securedStorage = new SecurityFilter(rawStorage, { allowedProjects: ['Core', 'Web'] });
      const server = new EsedreMcpServer(securedStorage);

      const callRpc = async (req: any) => {
        return await (server as any).handleRequest(req);
      };

      // Both Core and Web have tickets #1 and #2
      await securedStorage.createTicket({ title: 'Core One', type: 'Feature', projectCode: 'Core' });
      await securedStorage.createTicket({ title: 'Core Two', type: 'Feature', projectCode: 'Core' });
      await securedStorage.createTicket({ title: 'Web One', type: 'Feature', projectCode: 'Web' });
      await securedStorage.createTicket({ title: 'Web Two', type: 'Feature', projectCode: 'Web' });

      // 1. Link numeric 1 -> 2 with project: 'Core' via MCP (goes through SecurityFilter.addTicketLink)
      const linkRes = await callRpc({
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: {
            sourceTicketId: 1,
            relation: 'blocks',
            targetTicketId: 2,
            project: 'Core',
          },
        },
      });
      expect(linkRes.error).toBeUndefined();
      const linkOut = JSON.parse(linkRes.result.content[0].text);
      expect(linkOut.success).toBe(true);
      expect(linkOut.sourceKey).toBe('Core-1');
      expect(linkOut.targetKey).toBe('Core-2');

      // 2. Get ticket #1 with project: 'Web' using numeric id
      const getRes = await callRpc({
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: {
          name: 'esedre_get_ticket',
          arguments: {
            id: 1,
            project: 'Web',
          },
        },
      });
      expect(getRes.error).toBeUndefined();
      const getOut = JSON.parse(getRes.result.content[0].text);
      expect(getOut.meta.title).toBe('Web One');

      // 3. Unlink numeric 1 -> 2 with project: 'Core' directly via SecurityFilter.removeTicketLink
      const unlinkDirect = await securedStorage.removeTicketLink(1, 2, { project: 'Core' });
      expect(unlinkDirect.source.links).toHaveLength(0);

      // 4. Link numeric 1 -> 2 directly via SecurityFilter.addTicketLink (and #-prefixed strings)
      const linkDirect = await securedStorage.addTicketLink('#1', 'relates-to', '#2', { project: 'Web' });
      expect(linkDirect.source.meta.project).toBe('Web');
      expect(linkDirect.source.links).toHaveLength(1);
      expect(linkDirect.source.links?.[0].targetKey).toBe('Web-2');

      // 5. MCP server configured with default projectCode resolves numeric IDs even when args.project is omitted
      const scopedMcp = new EsedreMcpServer(securedStorage, { projectCode: 'Core' });
      const scopedLinkRes = await (scopedMcp as any).handleRequest({
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: {
            sourceTicketId: 1,
            relation: 'blocks',
            targetTicketId: 2,
          },
        },
      });
      expect(scopedLinkRes.error).toBeUndefined();
      const scopedOut = JSON.parse(scopedLinkRes.result.content[0].text);
      expect(scopedOut.sourceKey).toBe('Core-1');
      expect(scopedOut.targetKey).toBe('Core-2');
    });

    it('supports batch linking/unlinking and atomic creation with initial links (Ticket #96 & #98)', async () => {
      const storage = new FilesystemStorageAdapter(tmpDir, { dataDir: hubDir, projectCode: 'Core' });
      await storage.createTicket({ title: 'Core One', project: 'Core' });
      await storage.createTicket({ title: 'Core Two', project: 'Core' });
      await storage.createTicket({ title: 'Core Three', project: 'Core' });

      // Atomic creation with multiple initial links stays at revision 1
      const created = await storage.createTicket({
        title: 'Core Four Atomic',
        project: 'Core',
        links: [
          { relation: 'relates-to', targetTicketId: 1 },
          { relation: 'blocks', targetTicketId: 'Core-2' },
          { relation: 'parent-of', targetTicketId: 3 },
        ],
      });
      expect(created.meta.revision).toBe(1);
      expect(created.links).toHaveLength(3);
      expect(created.links?.map((l) => `${l.relation}:${l.targetKey}`)).toEqual([
        'relates-to:Core-1',
        'blocks:Core-2',
        'parent-of:Core-3',
      ]);

      // Reciprocal links were written on targets 1, 2, 3
      const t1 = await storage.getTicket('Core-1');
      const t2 = await storage.getTicket('Core-2');
      const t3 = await storage.getTicket('Core-3');
      expect(t1?.links?.[0]).toMatchObject({ relation: 'relates-to', targetKey: 'Core-4' });
      expect(t2?.links?.[0]).toMatchObject({ relation: 'blocked-by', targetKey: 'Core-4' });
      expect(t3?.links?.[0]).toMatchObject({ relation: 'child-of', targetKey: 'Core-4' });

      // Batch unlink removes all 3 links in a single source revision bump (1 -> 2)
      const batchUnlink = await storage.removeTicketLinks(4, [1, 2, 3], { project: 'Core' });
      expect(batchUnlink.source.meta.revision).toBe(2);
      expect(batchUnlink.source.links ?? []).toHaveLength(0);
      expect(batchUnlink.targets).toHaveLength(3);

      // Batch link adds multiple links in a single source revision bump (2 -> 3)
      const batchLink = await storage.addTicketLinks(4, 'relates-to', [1, 2, 3], { project: 'Core' });
      expect(batchLink.source.meta.revision).toBe(3);
      expect(batchLink.source.links).toHaveLength(3);
      expect(batchLink.targets).toHaveLength(3);

      // Upfront validation rejects the entire batch if any target is invalid (e.g. self-link)
      await expect(
        storage.addTicketLinks(1, 'blocks', [2, 1], { project: 'Core' })
      ).rejects.toThrow(/Cannot link ticket .* to itself/i);
      const t1AfterReject = await storage.getTicket('Core-1');
      expect(t1AfterReject?.links?.some((l) => l.targetKey === 'Core-2')).toBe(false);

      // CLI E2E: ese create --link, variadic ese unlink / ese link, and automatic .esedre/snapshot.json sync (Ticket #95 & #96)
      const cliPath = path.resolve(process.cwd(), 'dist', 'esedre.mjs');
      const wsDir = path.join(tmpDir, 'ws-core');
      fs.mkdirSync(path.join(wsDir, '.esedre'), { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, '.esedre', 'esedre.json'),
        JSON.stringify({ projectCode: 'Core', dataDir: hubDir, allowedProjects: ['Core'] }, null, 2) + '\n',
        'utf-8'
      );

      const createOut = execFileSync(
        process.execPath,
        [
          cliPath,
          'create',
          '--title',
          'CLI Atomic Linked Five',
          '--link',
          'relates-to:1',
          '--link',
          'blocks:2',
          '--json',
        ],
        { cwd: wsDir, encoding: 'utf-8' }
      );
      const createdCli = JSON.parse(createOut);
      expect(createdCli.meta.id).toBe(5);
      expect(createdCli.meta.revision).toBe(1);
      expect(createdCli.links).toHaveLength(2);

      // Verify .esedre/snapshot.json was auto-generated by CLI create
      const snapPath = path.join(wsDir, '.esedre', 'snapshot.json');
      expect(fs.existsSync(snapPath)).toBe(true);
      const snapAfterCreate = JSON.parse(fs.readFileSync(snapPath, 'utf-8'));
      const snapT5 = snapAfterCreate.tickets.find((t: any) => t.id === 5);
      expect(snapT5).toBeDefined();
      expect(snapT5.links).toHaveLength(2);

      // Variadic CLI unlink: ese unlink 5 1 2
      execFileSync(process.execPath, [cliPath, 'unlink', '5', '1', '2', '--json'], {
        cwd: wsDir,
        encoding: 'utf-8',
      });
      const snapAfterUnlink = JSON.parse(fs.readFileSync(snapPath, 'utf-8'));
      expect(snapAfterUnlink.tickets.find((t: any) => t.id === 5).links ?? []).toHaveLength(0);

      // Variadic CLI link: ese link 5 relates-to 1 2
      execFileSync(process.execPath, [cliPath, 'link', '5', 'relates-to', '1', '2', '--json'], {
        cwd: wsDir,
        encoding: 'utf-8',
      });
      const snapAfterLink = JSON.parse(fs.readFileSync(snapPath, 'utf-8'));
      expect(snapAfterLink.tickets.find((t: any) => t.id === 5).links).toHaveLength(2);
    });
  });
});


