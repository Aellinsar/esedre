import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FilesystemStorageAdapter } from '../src/storage/filesystem.js';
import { SecurityFilter } from '../src/securityFilter.js';
import { EsedreMcpServer } from '../src/mcp/server.js';
import { CURRENT_ESEDRE_VERSION } from '../src/types.js';

describe('EsedreMcpServer (JSON-RPC 2.0)', () => {
  let tempDir: string;
  let adapter: FilesystemStorageAdapter;
  let server: EsedreMcpServer;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-mcp-test-'));
    const ticketsDir = path.join(tempDir, 'src', 'data', 'planning', 'tickets');
    fs.mkdirSync(ticketsDir, { recursive: true });

    const projects = [
      { id: 1, code: 'Core', name: 'Core Application', description: 'Main App' },
      { id: 2, code: 'Web', name: 'Web Client', description: 'Web Client' },
      { id: 3, code: 'Docs', name: 'Documentation', description: 'Docs' },
    ];
    fs.writeFileSync(
      path.join(tempDir, 'src', 'data', 'planning', 'projects.json'),
      JSON.stringify(projects, null, 2)
    );

    adapter = new FilesystemStorageAdapter(tempDir);
    server = new EsedreMcpServer(adapter);
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  const callRpc = async (serverInstance: EsedreMcpServer, req: any) => {
    return await (serverInstance as any).handleRequest(req);
  };

  it('handles MCP initialize handshake', async () => {
    const res = await callRpc(server, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });

    expect(res.id).toBe(1);
    expect(res.result.protocolVersion).toBe('2024-11-05');
    expect(res.result.serverInfo.name).toBe('esedre');
    expect(res.result.serverInfo.version).toBe(CURRENT_ESEDRE_VERSION);
    expect(res.result.capabilities.tools).toBeDefined();
    expect(res.result.capabilities.resources).toBeDefined();
  });

  it('handles ping', async () => {
    const res = await callRpc(server, {
      jsonrpc: '2.0',
      id: 2,
      method: 'ping',
    });

    expect(res.id).toBe(2);
    expect(res.result).toEqual({});
  });

  it('lists registered tools with correct schemas and excludes esedre_list_projects', async () => {
    const res = await callRpc(server, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    });

    expect(res.result.tools).toBeInstanceOf(Array);
    const toolNames = res.result.tools.map((t: any) => t.name);
    expect(toolNames).toContain('esedre_list_tickets');
    expect(toolNames).toContain('esedre_get_ticket');
    expect(toolNames).toContain('esedre_create_ticket');
    expect(toolNames).toContain('esedre_update_ticket');
    expect(toolNames).toContain('esedre_get_plan');
    expect(toolNames).toContain('esedre_save_plan');
    expect(toolNames).toContain('esedre_add_comment');
    expect(toolNames).toContain('esedre_snapshot');
    expect(toolNames).not.toContain('esedre_list_projects'); // Eliminated tool
  });

  it('executes esedre_create_ticket and esedre_get_ticket via tools/call', async () => {
    // 1. Create a ticket
    const createRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'esedre_create_ticket',
        arguments: {
          title: 'MCP Integration Ticket',
          category: 'Feature',
          project: 'Core',
          summary: 'Testing MCP server via JSON-RPC',
        },
      },
    });

    expect(createRes.result).toBeDefined();
    const createdTicket = JSON.parse(createRes.result.content[0].text);
    expect(createdTicket.meta.id).toBe(1);
    expect(createdTicket.meta.title).toBe('MCP Integration Ticket');
    expect(createdTicket.sha1).toBeDefined();

    // 2. Get the ticket
    const getRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'esedre_get_ticket',
        arguments: { ticketId: 1 },
      },
    });

    expect(getRes.result).toBeDefined();
    const fetched = JSON.parse(getRes.result.content[0].text);
    expect(fetched.meta.id).toBe(1);
    expect(fetched.meta.title).toBe('MCP Integration Ticket');
  });

  it('saves and retrieves implementation plans via tools/call', async () => {
    await adapter.createTicket({ title: 'Plan Target', category: 'Feature', projectCode: 'Core' });

    // Save plan
    const saveRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'esedre_save_plan',
        arguments: {
          ticketId: 1,
          planMarkdown: '## Proposed Implementation\n- Step 1\n- Step 2',
        },
      },
    });

    expect(saveRes.result).toBeDefined();

    // Get plan
    const getPlanRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'esedre_get_plan',
        arguments: { ticketId: 1 },
      },
    });

    const planData = JSON.parse(getPlanRes.result.content[0].text);
    expect(planData.planMarkdown).toContain('## Proposed Implementation');
  });

  it('exposes and reads URI resources (esedre://tickets/{id} and fallback esedre://)', async () => {
    await adapter.createTicket({ title: 'Resource Target', category: 'Feature', projectCode: 'Core' });

    // List resources
    const listRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 8,
      method: 'resources/list',
    });

    expect(listRes.result.resources).toHaveLength(1);
    expect(listRes.result.resources[0].uri).toBe('esedre://tickets/1');

    // Read resource via esedre://
    const readRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 9,
      method: 'resources/read',
      params: { uri: 'esedre://tickets/1' },
    });

    expect(readRes.result.contents[0].uri).toBe('esedre://tickets/1');
    expect(readRes.result.contents[0].mimeType).toBe('text/markdown');
    expect(readRes.result.contents[0].text).toContain('# Ticket #1: Resource Target');

    // Read resource via legacy esedre:// fallback
    const legacyReadRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 10,
      method: 'resources/read',
      params: { uri: 'esedre://tickets/1' },
    });

    expect(legacyReadRes.result.contents[0].uri).toBe('esedre://tickets/1');
    expect(legacyReadRes.result.contents[0].text).toContain('# Ticket #1: Resource Target');
  });

  it('updates ticket specification detail via esedre_update_ticket (Ticket #49)', async () => {
    await adapter.createTicket({ title: 'MCP Update Target', category: 'Feature', projectCode: 'Core' });

    const updateRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'esedre_update_ticket',
        arguments: {
          ticketId: 1,
          detailMarkdown: '### Summary\nMCP updated ticket detail summary.\n\n### Feature Breakdown\n1. Detail from MCP',
        },
      },
    });

    expect(updateRes.result).toBeDefined();
    const updatedTicket = JSON.parse(updateRes.result.content[0].text);
    expect(updatedTicket.meta.id).toBe(1);
    expect(updatedTicket.detail?.summary).toBe('MCP updated ticket detail summary.');
    expect(updatedTicket.detail?.breakdown).toContain('Detail from MCP');
  });

  it('preserves existing estimatedEffort without writing literal undefined when effort argument is omitted in esedre_update_ticket (Ticket #82)', async () => {
    await adapter.createTicket({
      title: 'Effort Preservation Target',
      category: 'Feature',
      projectCode: 'Core',
      estimatedEffort: '2.0 - 3.5 hours',
    });

    const updateRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 82,
      method: 'tools/call',
      params: {
        name: 'esedre_update_ticket',
        arguments: {
          ticketId: 1,
          detail: [
            '# Ticket #1: Effort Preservation Target',
            '**Category**: Feature  ',
            '**Complexity**: Medium  ',
            '**Estimated Effort**: 2.0 - 3.5 hours  ',
            '',
            '### Summary',
            'Updated detail without separate effort argument.',
            '',
            '### Feature Breakdown',
            '1. Preserves effort cleanly',
          ].join('\n'),
          includeRaw: true,
        },
      },
    });

    expect(updateRes.result).toBeDefined();
    const updatedTicket = JSON.parse(updateRes.result.content[0].text);
    expect(updatedTicket.meta.id).toBe(1);
    expect(updatedTicket.meta.estimatedEffort).toBe('2.0 - 3.5 hours');
    expect(updatedTicket.detail?.estimatedEffort).toBe('2.0 - 3.5 hours');
    expect(updatedTicket.detail?.raw).not.toContain('undefined');
    expect(updatedTicket.detail?.raw).toContain('**Estimated Effort**: 2.0 - 3.5 hours');
  });

  it('preserves explicit multi-paragraph ### Summary inside detail over summary param and writes **Type**: label in esedre_create_ticket (Ticket #116)', async () => {
    const detailedSummary = [
      'Paragraph one of the multi-paragraph summary inside detail markdown.',
      '',
      'Paragraph two detailing the exact reproduction steps and architectural context.',
    ].join('\n');

    const createRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 116,
      method: 'tools/call',
      params: {
        name: 'esedre_create_ticket',
        arguments: {
          title: 'MCP Summary Precedence & Type Label',
          type: 'Bug',
          project: 'Core',
          summary: 'Shorter one-line summary argument.',
          detail: [
            '### Summary',
            detailedSummary,
            '',
            '### Fix Breakdown',
            '1. First fix item',
          ].join('\n'),
          includeRaw: true,
        },
      },
    });

    expect(createRes.error).toBeUndefined();
    const createdTicket = JSON.parse(createRes.result.content[0].text);
    expect(createdTicket.detail?.summary).toBe(detailedSummary);
    expect(createdTicket.detail?.raw).toMatch(/^# Ticket #1: MCP Summary Precedence & Type Label\n\*\*Type\*\*: Bug/m);
    expect(createdTicket.detail?.raw).not.toMatch(/^\*\*Category\*\*:/m);
    expect(createdTicket.detail?.raw).toContain(detailedSummary);
    expect(createdTicket.detail?.raw).not.toContain('Shorter one-line summary argument.');
  });

  it('returns hasPlan, summary, and hydrates planMarkdown when includePlan is true in esedre_list_tickets (Ticket #58)', async () => {
    // 1. Create two tickets: one with a plan, one without
    await adapter.createTicket({
      title: 'Ticket With Plan',
      category: 'Feature',
      projectCode: 'Core',
      summary: 'Summary for ticket with plan',
    });
    await adapter.createTicket({
      title: 'Ticket Without Plan',
      category: 'Bug',
      projectCode: 'Core',
      summary: 'Summary for ticket without plan',
    });
    await adapter.savePlan(1, '## Architectural Plan\n- Milestone 1\n- Milestone 2');

    // 2. Query without includePlan
    const defaultListRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'esedre_list_tickets',
        arguments: { project: 'Core' },
      },
    });

    expect(defaultListRes.result).toBeDefined();
    const defaultTickets = JSON.parse(defaultListRes.result.content[0].text);
    expect(defaultTickets).toHaveLength(2);
    const withPlan = defaultTickets.find((t: any) => t.id === 1);
    const withoutPlan = defaultTickets.find((t: any) => t.id === 2);

    expect(withPlan.hasPlan).toBe(true);
    expect(withPlan.summary).toBe('Summary for ticket with plan');
    expect(withPlan.planMarkdown).toBeUndefined();

    expect(withoutPlan.hasPlan).toBe(false);
    expect(withoutPlan.summary).toBe('Summary for ticket without plan');
    expect(withoutPlan.planMarkdown).toBeUndefined();

    // 3. Query with includePlan: true
    const hydratedListRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'esedre_list_tickets',
        arguments: { project: 'Core', includePlan: true },
      },
    });

    expect(hydratedListRes.result).toBeDefined();
    const hydratedTickets = JSON.parse(hydratedListRes.result.content[0].text);
    const hydratedWithPlan = hydratedTickets.find((t: any) => t.id === 1);
    const hydratedWithoutPlan = hydratedTickets.find((t: any) => t.id === 2);

    expect(hydratedWithPlan.hasPlan).toBe(true);
    expect(hydratedWithPlan.planMarkdown).toContain('## Architectural Plan');

    expect(hydratedWithoutPlan.hasPlan).toBe(false);
    expect(hydratedWithoutPlan.planMarkdown).toBeNull();
  });

  describe('Automatic snapshot refresh on mutations', () => {
    let workspaceDir: string;
    let wsAdapter: FilesystemStorageAdapter;
    let wsServer: EsedreMcpServer;

    beforeEach(() => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-mcp-snapshot-'));
      const ticketsDir = path.join(workspaceDir, 'src', 'data', 'planning', 'tickets');
      fs.mkdirSync(ticketsDir, { recursive: true });

      const projects = [
        { id: 1, code: 'Conquest', name: 'Conquest Game', description: 'Game App' },
      ];
      fs.writeFileSync(
        path.join(workspaceDir, 'src', 'data', 'planning', 'projects.json'),
        JSON.stringify(projects, null, 2)
      );

      const esedreDir = path.join(workspaceDir, '.esedre');
      fs.mkdirSync(esedreDir, { recursive: true });
      fs.writeFileSync(
        path.join(esedreDir, 'esedre.json'),
        JSON.stringify({ projectCode: 'Conquest' }, null, 2)
      );

      wsAdapter = new FilesystemStorageAdapter(workspaceDir);
      wsServer = new EsedreMcpServer(wsAdapter, {
        workspaceRoot: workspaceDir,
        projectCode: 'Conquest',
        config: { projectCode: 'Conquest' },
      });
    });

    afterEach(() => {
      if (fs.existsSync(workspaceDir)) {
        fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });

    it('automatically generates .esedre/snapshot.json on esedre_create_ticket', async () => {
      const snapshotPath = path.join(workspaceDir, '.esedre', 'snapshot.json');
      expect(fs.existsSync(snapshotPath)).toBe(false);

      const res = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Implement battle arena',
            project: 'Conquest',
            summary: 'Battle arena mechanics',
          },
        },
      });

      expect(res.error).toBeUndefined();
      expect(res.result).toBeDefined();

      expect(fs.existsSync(snapshotPath)).toBe(true);
      const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
      expect(snapshot.projectCode).toBe('Conquest');
      expect(snapshot.totalTickets).toBe(1);
      expect(snapshot.tickets[0].title).toBe('Implement battle arena');
      expect(snapshot.tickets[0].hasPlan).toBe(false);
    });

    it('automatically updates snapshot.json on esedre_save_plan and esedre_update_ticket', async () => {
      const snapshotPath = path.join(workspaceDir, '.esedre', 'snapshot.json');

      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Implement save system',
            project: 'Conquest',
          },
        },
      });

      const planRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 103,
        method: 'tools/call',
        params: {
          name: 'esedre_save_plan',
          arguments: {
            ticketId: 1,
            planMarkdown: '## Architecture\n- Use SQLite serialization',
          },
        },
      });
      expect(planRes.error).toBeUndefined();

      let snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
      expect(snapshot.tickets[0].hasPlan).toBe(true);
      expect(snapshot.tickets[0].planMarkdown).toBeUndefined();

      const updateRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 104,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId: 1,
            status: 'In Development',
            priority: 'High',
          },
        },
      });
      expect(updateRes.error).toBeUndefined();

      snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
      expect(snapshot.tickets[0].status).toBe('In Development');
      expect(snapshot.tickets[0].priority).toBe('High');
    });

    it('automatically updates snapshot.json on lease claim and release', async () => {
      const snapshotPath = path.join(workspaceDir, '.esedre', 'snapshot.json');

      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 105,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Multiplayer lobby',
            project: 'Conquest',
          },
        },
      });

      const claimRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 106,
        method: 'tools/call',
        params: {
          name: 'esedre_claim_ticket',
          arguments: {
            ticketId: 1,
            holder: 'agent-151',
            ttlMinutes: 30,
          },
        },
      });
      expect(claimRes.error).toBeUndefined();

      let snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
      expect(snapshot.activeLeases).toBeDefined();
      expect(snapshot.activeLeases.length).toBe(1);
      expect(snapshot.activeLeases[0].holder).toBe('agent-151');
      expect(snapshot.tickets[0].lease?.holder).toBe('agent-151');

      const releaseRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 107,
        method: 'tools/call',
        params: {
          name: 'esedre_release_ticket',
          arguments: {
            ticketId: 1,
            holder: 'agent-151',
          },
        },
      });
      expect(releaseRes.error).toBeUndefined();

      snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
      expect(snapshot.activeLeases).toBeUndefined();
      expect(snapshot.tickets[0].lease).toBeUndefined();
    });

    it('automatically updates snapshot.json on link_ticket and unlink_ticket', async () => {
      const snapshotPath = path.join(workspaceDir, '.esedre', 'snapshot.json');

      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 108,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Base Ticket',
            project: 'Conquest',
          },
        },
      });

      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 109,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Dependent Ticket',
            project: 'Conquest',
          },
        },
      });

      const linkRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 110,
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
      expect(linkRes.error).toBeUndefined();

      let snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
      const t1 = snapshot.tickets.find((t: any) => t.id === 1);
      const t2 = snapshot.tickets.find((t: any) => t.id === 2);
      expect(t1.links.length).toBe(1);
      expect(t1.links[0].relation).toBe('blocks');
      expect(t2.links.length).toBe(1);
      expect(t2.links[0].relation).toBe('blocked-by');
      expect(t2.isBlocked).toBe(true);

      const unlinkRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 111,
        method: 'tools/call',
        params: {
          name: 'esedre_unlink_ticket',
          arguments: {
            sourceTicketId: 1,
            targetTicketId: 2,
          },
        },
      });
      expect(unlinkRes.error).toBeUndefined();

      snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
      const t1After = snapshot.tickets.find((t: any) => t.id === 1);
      const t2After = snapshot.tickets.find((t: any) => t.id === 2);
      expect(t1After.links.length).toBe(0);
      expect(t2After.links.length).toBe(0);
      expect(t2After.isBlocked).toBe(false);
    });

    it('safely handles snapshot errors without breaking tool response', async () => {
      const esedreDir = path.join(workspaceDir, '.esedre');
      const snapshotPath = path.join(esedreDir, 'snapshot.json');
      // Create snapshot.json as a directory so file writing fails
      fs.mkdirSync(snapshotPath, { recursive: true });

      const res = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 112,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Resilient ticket',
            project: 'Conquest',
          },
        },
      });

      expect(res.error).toBeUndefined();
      expect(res.result).toBeDefined();
      const errPayload = JSON.parse(res.result.content[0].text);
      expect(errPayload.meta.title).toBe('Resilient ticket');
      expect(errPayload.snapshotRefreshed).toBe(false);
    });

    it('exposes esedre_snapshot MCP tool with compact host-path-redacted summary, includePlans, project=all, allow-list enforcement, and snapshotRefreshed flags (Ticket #119)', async () => {
      const snapshotPath = path.join(workspaceDir, '.esedre', 'snapshot.json');

      const createRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1190,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Snapshot Tool Ticket',
            project: 'Conquest',
          },
        },
      });
      const createdPayload = JSON.parse(createRes.result.content[0].text);
      expect(createdPayload.snapshotRefreshed).toBe(true);

      const planRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1191,
        method: 'tools/call',
        params: {
          name: 'esedre_save_plan',
          arguments: {
            ticketId: 1,
            planMarkdown: '## Plan\n1. Verify MCP snapshot tool',
          },
        },
      });
      const planPayload = JSON.parse(planRes.result.content[0].text);
      expect(planPayload.snapshotRefreshed).toBe(true);

      const updateRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1192,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId: 1,
            summary: 'Updated summary with snapshotRefreshed flag',
          },
        },
      });
      const updatePayload = JSON.parse(updateRes.result.content[0].text);
      expect(updatePayload.snapshotRefreshed).toBe(true);

      // Remove snapshot.json to simulate a fresh clone or branch switch
      fs.unlinkSync(snapshotPath);
      expect(fs.existsSync(snapshotPath)).toBe(false);

      // Regenerate via esedre_snapshot (default: includePlans = false)
      const snapRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1193,
        method: 'tools/call',
        params: {
          name: 'esedre_snapshot',
          arguments: {},
        },
      });
      expect(snapRes.error).toBeUndefined();
      const snapText = snapRes.result.content[0].text;
      // Host Path Redaction Invariant: must never leak raw workspaceDir in MCP tool response
      expect(snapText).not.toContain(workspaceDir);
      const snapPayload = JSON.parse(snapText);
      expect(snapPayload.success).toBe(true);
      expect(snapPayload.projectCode).toBe('Conquest');
      expect(snapPayload.path).toBe('.esedre/snapshot.json');
      expect(snapPayload.writtenToDisk).toBe(true);
      expect(snapPayload.refreshedCount).toBe(1);
      expect(snapPayload.totalTickets).toBe(1);
      expect(snapPayload.lastTicketId).toBe(1);
      expect(snapPayload.includePlans).toBe(false);
      expect(snapPayload.tickets).toBeUndefined();

      expect(fs.existsSync(snapshotPath)).toBe(true);
      const onDiskDefault = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
      expect(onDiskDefault.tickets[0].hasPlan).toBe(true);
      expect(onDiskDefault.tickets[0].planMarkdown).toBeUndefined();

      // Regenerate via esedre_snapshot with includePlans: true
      const snapWithPlansRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1194,
        method: 'tools/call',
        params: {
          name: 'esedre_snapshot',
          arguments: {
            project: 'Conquest',
            includePlans: true,
          },
        },
      });
      expect(snapWithPlansRes.error).toBeUndefined();
      const snapWithPlansPayload = JSON.parse(snapWithPlansRes.result.content[0].text);
      expect(snapWithPlansPayload.includePlans).toBe(true);
      expect(snapWithPlansPayload.tickets).toBeUndefined();
      const onDiskWithPlans = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
      expect(onDiskWithPlans.tickets[0].planMarkdown).toContain('## Plan');

      // Support project: "all" across authorized projects
      const snapAllRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1195,
        method: 'tools/call',
        params: {
          name: 'esedre_snapshot',
          arguments: { project: 'all' },
        },
      });
      expect(snapAllRes.error).toBeUndefined();
      const snapAllPayload = JSON.parse(snapAllRes.result.content[0].text);
      expect(snapAllPayload.success).toBe(true);
      expect(snapAllPayload.projectCode).toBe('all');
      expect(snapAllPayload.refreshedCount).toBe(1);
      expect(Array.isArray(snapAllPayload.projects)).toBe(true);
      expect(snapAllPayload.projects[0].projectCode).toBe('Conquest');

      // Enforce SecurityFilter allow-list (-32603) on unauthorized project
      const scopedStorage = new SecurityFilter(wsAdapter, {
        projectCode: 'Conquest',
        allowedProjects: ['Conquest'],
      });
      const scopedMcp = new EsedreMcpServer(scopedStorage, {
        workspaceRoot: workspaceDir,
        projectCode: 'Conquest',
        config: { projectCode: 'Conquest', allowedProjects: ['Conquest'] },
      });
      const deniedRes = await callRpc(scopedMcp, {
        jsonrpc: '2.0',
        id: 1196,
        method: 'tools/call',
        params: {
          name: 'esedre_snapshot',
          arguments: { project: 'SecretOps' },
        },
      });
      expect(deniedRes.error).toBeDefined();
      expect(deniedRes.error.code).toBe(-32603);
      expect(deniedRes.error.message).toMatch(/Access Denied|not authorized/i);
    });

    it('returns compact confirmation payload for link_ticket and unlink_ticket', async () => {
      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 198,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: { title: 'Ticket A', project: 'Conquest' },
        },
      });
      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 199,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: { title: 'Ticket B', project: 'Conquest' },
        },
      });

      const linkRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 200,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: {
            sourceTicketId: 1,
            relation: 'blocks',
            targetTicketId: 2,
            project: 'Conquest',
          },
        },
      });

      expect(linkRes.error).toBeUndefined();
      const linkPayload = JSON.parse(linkRes.result.content[0].text);
      expect(linkPayload.success).toBe(true);
      expect(linkPayload.sourceKey).toBe('Conquest-1');
      expect(linkPayload.relation).toBe('blocks');
      expect(linkPayload.targetKey).toBe('Conquest-2');
      expect(typeof linkPayload.sourceRevision).toBe('number');
      expect(Array.isArray(linkPayload.links)).toBe(true);
      expect(linkPayload.links.length).toBe(1);
      // Ensure massive hydrated source/target objects are omitted
      expect((linkPayload as any).source).toBeUndefined();
      expect((linkPayload as any).target).toBeUndefined();

      const unlinkRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: {
          name: 'esedre_unlink_ticket',
          arguments: {
            sourceTicketId: 1,
            targetTicketId: 2,
            project: 'Conquest',
          },
        },
      });

      expect(unlinkRes.error).toBeUndefined();
      const unlinkPayload = JSON.parse(unlinkRes.result.content[0].text);
      expect(unlinkPayload.success).toBe(true);
      expect(unlinkPayload.sourceKey).toBe('Conquest-1');
      expect(unlinkPayload.targetKey).toBe('Conquest-2');
      expect(typeof unlinkPayload.sourceRevision).toBe('number');
      expect(Array.isArray(unlinkPayload.links)).toBe(true);
      expect(unlinkPayload.links.length).toBe(0);
      expect((unlinkPayload as any).source).toBeUndefined();
      expect((unlinkPayload as any).target).toBeUndefined();
    });

    it('omits detail and detail.raw by default in create_ticket and omits detail.raw in update_ticket unless requested', async () => {
      // 1. Create ticket with includeDetails: true (without includeRaw) -> parsed detail present, raw omitted
      const createCleanRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 202,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Clean detail ticket',
            project: 'Conquest',
            summary: 'Clean summary',
            detail: '### Summary\nClean summary\n\n### Technical Details\n- Clean item',
            includeDetails: true,
          },
        },
      });

      expect(createCleanRes.error).toBeUndefined();
      const cleanCreated = JSON.parse(createCleanRes.result.content[0].text);
      expect(cleanCreated.detail).toBeDefined();
      expect(cleanCreated.detail.summary).toBe('Clean summary');
      expect(cleanCreated.detail.technicalDetails).toContain('Clean item');
      expect(cleanCreated.detail.raw).toBeUndefined();

      // 2. Create ticket with includeRaw: true
      const createRawRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 203,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Raw detail ticket',
            project: 'Conquest',
            summary: 'Raw summary',
            detail: '### Summary\nRaw summary\n\n### Technical Details\n- Raw item',
            includeRaw: true,
          },
        },
      });

      expect(createRawRes.error).toBeUndefined();
      const rawCreated = JSON.parse(createRawRes.result.content[0].text);
      expect(rawCreated.detail).toBeDefined();
      expect(rawCreated.detail.raw).toBeDefined();
      expect(rawCreated.detail.raw).toContain('Raw item');

      // 3. Update ticket without includeRaw
      const updateCleanRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 204,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId: cleanCreated.meta.id,
            project: 'Conquest',
            detail: '### Summary\nUpdated clean summary\n\n### Technical Details\n- Updated item',
          },
        },
      });

      expect(updateCleanRes.error).toBeUndefined();
      const cleanUpdated = JSON.parse(updateCleanRes.result.content[0].text);
      expect(cleanUpdated.detail.summary).toBe('Updated clean summary');
      expect(cleanUpdated.detail.raw).toBeUndefined();

      // 4. Update ticket with includeRaw: true
      const updateRawRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 205,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId: cleanCreated.meta.id,
            project: 'Conquest',
            detail: '### Summary\nUpdated raw summary\n\n### Technical Details\n- Updated raw item',
            includeRaw: true,
          },
        },
      });

      expect(updateRawRes.error).toBeUndefined();
      const rawUpdated = JSON.parse(updateRawRes.result.content[0].text);
      expect(rawUpdated.detail.raw).toBeDefined();
      expect(rawUpdated.detail.raw).toContain('Updated raw item');
    });

    it('serializes concurrent parallel tool batches without deadlock or race conditions', async () => {
      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 298,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: { title: 'Batch Ticket A', project: 'Conquest' },
        },
      });
      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 299,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: { title: 'Batch Ticket B', project: 'Conquest' },
        },
      });

      // Concurrently invoke link_ticket and save_plan on the same ticket
      const [linkRes, planRes] = await Promise.all([
        callRpc(wsServer, {
          jsonrpc: '2.0',
          id: 300,
          method: 'tools/call',
          params: {
            name: 'esedre_link_ticket',
            arguments: {
              sourceTicketId: 1,
              relation: 'relates-to',
              targetTicketId: 2,
              project: 'Conquest',
            },
          },
        }),
        callRpc(wsServer, {
          jsonrpc: '2.0',
          id: 301,
          method: 'tools/call',
          params: {
            name: 'esedre_save_plan',
            arguments: {
              ticketId: 1,
              project: 'Conquest',
              planMarkdown: '## Parallel Plan Execution\n- Verified serial batching\n- No lock contention',
            },
          },
        }),
      ]);

      expect(linkRes.error).toBeUndefined();
      expect(planRes.error).toBeUndefined();

      const linkData = JSON.parse(linkRes.result.content[0].text);
      const planData = JSON.parse(planRes.result.content[0].text);
      expect(linkData.success).toBe(true);
      expect(planData.success).toBe(true);

      // Verify both mutations persisted cleanly
      const t1 = await wsAdapter.getTicket('Conquest-1');
      expect(t1?.links?.some((l: any) => l.targetId === 2)).toBe(true);
      const plan = await wsAdapter.getPlan('Conquest-1');
      expect(plan).toContain('Verified serial batching');

      // Verify snapshot was generated cleanly without file corruption
      const snapshotPath = path.join(workspaceDir, '.esedre', 'snapshot.json');
      const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
      const snapTicket = snapshot.tickets.find((t: any) => t.id === 1);
      expect(snapTicket).toBeDefined();
      expect(snapTicket!.links.length).toBeGreaterThanOrEqual(1);
    });

    it('creates and updates ticket with implementation plan atomically via esedre_create_ticket and esedre_update_ticket (Ticket #80)', async () => {
      const snapshotPath = path.join(workspaceDir, '.esedre', 'snapshot.json');

      // 1. Create ticket with planMarkdown in one single call
      const createRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 400,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Ticket with Atomic MCP Plan',
            project: 'Conquest',
            summary: 'Single-call creation and planning',
            planMarkdown: '## MCP Architecture Plan\n- Milestone 1\n- Milestone 2',
          },
        },
      });

      expect(createRes.error).toBeUndefined();
      const created = JSON.parse(createRes.result.content[0].text);
      const ticketId = created.meta.id;

      // Verify plan is immediately available via esedre_get_plan
      const getPlanRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 401,
        method: 'tools/call',
        params: {
          name: 'esedre_get_plan',
          arguments: { ticketId, project: 'Conquest' },
        },
      });

      expect(getPlanRes.error).toBeUndefined();
      const planPayload = JSON.parse(getPlanRes.result.content[0].text);
      expect(planPayload.planMarkdown).toContain('## MCP Architecture Plan');
      expect(planPayload.planMarkdown).toContain('Milestone 1');

      // Verify snapshot has hasPlan: true
      const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
      const snapTicket = snapshot.tickets.find((t: any) => t.id === ticketId);
      expect(snapTicket).toBeDefined();
      expect(snapTicket.hasPlan).toBe(true);
      expect(snapTicket.planMarkdown).toBeUndefined();

      // 2. Update ticket and plan simultaneously in one call
      const updateRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 402,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId,
            project: 'Conquest',
            status: 'In Development',
            planMarkdown: '## Updated MCP Architecture Plan\n- Milestone 1 Completed\n- Milestone 2 In Progress',
          },
        },
      });

      expect(updateRes.error).toBeUndefined();
      const updated = JSON.parse(updateRes.result.content[0].text);
      expect(updated.meta.status).toBe('In Development');

      // Verify updated plan via esedre_get_plan
      const getUpdatedPlanRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 403,
        method: 'tools/call',
        params: {
          name: 'esedre_get_plan',
          arguments: { ticketId, project: 'Conquest' },
        },
      });

      expect(getUpdatedPlanRes.error).toBeUndefined();
      const updatedPlanPayload = JSON.parse(getUpdatedPlanRes.result.content[0].text);
      expect(updatedPlanPayload.planMarkdown).toContain('Milestone 1 Completed');

      // Verify snapshot updated
      const updatedSnapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
      const updatedSnapTicket = updatedSnapshot.tickets.find((t: any) => t.id === ticketId);
      expect(updatedSnapTicket.status).toBe('In Development');
      expect(updatedSnapTicket.planMarkdown).toBeUndefined();
    });

    it('validates plan parameters and supports plan alias in esedre_save_plan (Ticket #81)', async () => {
      // 1. Create a ticket
      const createRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 500,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Ticket for Plan Alias Testing',
            project: 'Conquest',
          },
        },
      });
      const ticketId = JSON.parse(createRes.result.content[0].text).meta.id;

      // 2. Call esedre_save_plan with 'plan' instead of 'planMarkdown'
      const saveWithAliasRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 501,
        method: 'tools/call',
        params: {
          name: 'esedre_save_plan',
          arguments: {
            ticketId,
            project: 'Conquest',
            plan: '## Alias Plan Content\n- Point A\n- Point B',
          },
        },
      });

      expect(saveWithAliasRes.error).toBeUndefined();
      const saveAliasResult = JSON.parse(saveWithAliasRes.result.content[0].text);
      expect(saveAliasResult.success).toBe(true);

      // Verify the plan was saved via get_plan
      const getPlanRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 502,
        method: 'tools/call',
        params: {
          name: 'esedre_get_plan',
          arguments: { ticketId, project: 'Conquest' },
        },
      });
      const planData = JSON.parse(getPlanRes.result.content[0].text);
      expect(planData.planMarkdown).toContain('## Alias Plan Content');

      // 3. Call esedre_save_plan with neither planMarkdown nor plan
      const saveMissingRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 503,
        method: 'tools/call',
        params: {
          name: 'esedre_save_plan',
          arguments: {
            ticketId,
            project: 'Conquest',
          },
        },
      });
      expect(saveMissingRes.error).toBeDefined();
      expect(saveMissingRes.error.message).toContain("Plan markdown content is required (pass 'planMarkdown' or 'plan')");

      // 4. Call esedre_save_plan without ticketId
      const saveMissingIdRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 504,
        method: 'tools/call',
        params: {
          name: 'esedre_save_plan',
          arguments: {
            planMarkdown: '## Some content',
          },
        },
      });
      expect(saveMissingIdRes.error).toBeDefined();
      expect(saveMissingIdRes.error.message).toContain('Ticket ID is required');
    });

    it('deduplicates meta.links, meta.lease, and projectDescriptor.colors and supports lossless-aware includeRaw on esedre_get_ticket (Ticket #91)', async () => {
      // 1. Create two standard-template tickets and link them
      const create1Res = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 600,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Standard Template Ticket',
            project: 'Conquest',
            summary: 'Standard summary text.',
            detail: [
              '### Summary',
              'Standard summary text.',
              '',
              '### Feature Breakdown',
              '- **First Item**: First breakdown item.',
              '- **Second Item**: Second breakdown item.',
              '',
              '### Technical Details',
              '- **Architecture**: Clean modular design.',
            ].join('\n'),
          },
        },
      });
      const created1 = JSON.parse(create1Res.result.content[0].text);
      expect(created1.projectDescriptor?.colors).toBeUndefined();

      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 601,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Linked Target Ticket',
            project: 'Conquest',
          },
        },
      });

      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 602,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: {
            sourceTicketId: 1,
            relation: 'relates-to',
            targetTicketId: 2,
            project: 'Conquest',
          },
        },
      });

      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 603,
        method: 'tools/call',
        params: {
          name: 'esedre_claim_ticket',
          arguments: {
            ticketId: 1,
            project: 'Conquest',
            holder: 'agent-91',
          },
        },
      });

      // 2. Get standard ticket without includeRaw -> omits detail.raw, meta.links, meta.lease, projectDescriptor.colors
      const getStandardRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 604,
        method: 'tools/call',
        params: {
          name: 'esedre_get_ticket',
          arguments: { ticketId: 1, project: 'Conquest' },
        },
      });
      expect(getStandardRes.error).toBeUndefined();
      const standardFetched = JSON.parse(getStandardRes.result.content[0].text);
      expect(standardFetched.detail.summary).toBe('Standard summary text.');
      expect(standardFetched.detail.breakdown).toHaveLength(2);
      expect(standardFetched.detail.technicalDetails).toHaveLength(1);
      expect(standardFetched.detail.raw).toBeUndefined();
      // Top-level enriched links and lease are present, while duplicate meta.links and meta.lease are omitted
      expect(standardFetched.links).toHaveLength(1);
      expect(standardFetched.links[0].targetKey).toBe('Conquest-2');
      expect(standardFetched.links[0].targetTitle).toBe('Linked Target Ticket');
      expect(standardFetched.meta.links).toBeUndefined();
      expect(standardFetched.lease?.holder).toBe('agent-91');
      expect(standardFetched.meta.lease).toBeUndefined();
      expect(standardFetched.projectDescriptor?.colors).toBeUndefined();

      // Verify underlying storage adapter cache still retains meta.links intact
      const directFromStorage = await wsAdapter.getTicket('Conquest-1');
      expect(directFromStorage?.meta.links).toHaveLength(1);

      // 3. Get standard ticket with includeRaw: true -> includes detail.raw
      const getStandardRawRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 605,
        method: 'tools/call',
        params: {
          name: 'esedre_get_ticket',
          arguments: { ticketId: 1, project: 'Conquest', includeRaw: true },
        },
      });
      const standardWithRaw = JSON.parse(getStandardRawRes.result.content[0].text);
      expect(standardWithRaw.detail.raw).toBeDefined();
      expect(standardWithRaw.detail.raw).toContain('### Feature Breakdown');

      // 4. Update ticket with custom non-standard Markdown headings (like Esedre-84)
      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 606,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId: 2,
            project: 'Conquest',
            detail: [
              '# Ticket #2: Custom Freeform Spec',
              '**Category**: Bug  ',
              '**Complexity**: Medium  ',
              '**Estimated Effort**: 2.0 - 4.0 hours  ',
              '',
              '### Summary',
              'Summary for custom heading ticket.',
              '',
              '## Overview',
              'Custom overview prose not captured by standard breakdown arrays.',
              '',
              '## Root Cause & Defects',
              '1. Custom root cause item.',
            ].join('\n'),
          },
        },
      });

      // 5. Get custom ticket without includeRaw -> omits detail.raw by default while preserving secondary Overview and Root Cause in parsed arrays
      const getCustomRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 607,
        method: 'tools/call',
        params: {
          name: 'esedre_get_ticket',
          arguments: { ticketId: 2, project: 'Conquest' },
        },
      });
      const customFetched = JSON.parse(getCustomRes.result.content[0].text);
      expect(customFetched.detail.summary).toBe('Summary for custom heading ticket.');
      expect(customFetched.detail.breakdown).toEqual([
        '**Overview**: Custom overview prose not captured by standard breakdown arrays.',
      ]);
      expect(customFetched.detail.technicalDetails).toEqual(['Custom root cause item.']);
      expect(customFetched.detail.raw).toBeUndefined();
      expect(customFetched.detail.hasUnparsedMarkdown).toBeUndefined();
      expect(customFetched.meta.links).toBeUndefined();
      expect(customFetched.links).toHaveLength(1);

      // 6. Get custom ticket with explicit includeRaw: true and includeRaw: false
      const getCustomRawRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 6071,
        method: 'tools/call',
        params: {
          name: 'esedre_get_ticket',
          arguments: { ticketId: 2, project: 'Conquest', includeRaw: true },
        },
      });
      const customWithRaw = JSON.parse(getCustomRawRes.result.content[0].text);
      expect(customWithRaw.detail.raw).toContain('## Overview');
      expect(customWithRaw.detail.raw).toContain('## Root Cause & Defects');

      const getCustomNoRawRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 608,
        method: 'tools/call',
        params: {
          name: 'esedre_get_ticket',
          arguments: { ticketId: 2, project: 'Conquest', includeRaw: false },
        },
      });
      const customNoRaw = JSON.parse(getCustomNoRawRes.result.content[0].text);
      expect(customNoRaw.detail.raw).toBeUndefined();

      // 7. Update ticket summary via esedre_update_ticket summary argument (Ticket #94)
      const updateSummaryRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 609,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId: 1,
            project: 'Conquest',
            summary: 'Updated directly via esedre_update_ticket summary param.',
          },
        },
      });
      expect(updateSummaryRes.error).toBeUndefined();
      const updatedSummaryPayload = JSON.parse(updateSummaryRes.result.content[0].text);
      {
        const listDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-lifecycle-list-'));
        try {
          fs.mkdirSync(path.join(listDir, '.esedre', 'tickets'), { recursive: true });
          fs.writeFileSync(
            path.join(listDir, '.esedre', 'esedre.json'),
            JSON.stringify({ projectCode: 'Life', allowedProjects: ['Life'] }, null, 2) + '\n',
            'utf-8'
          );
          const lifeAdapter = new FilesystemStorageAdapter(listDir, { projectCode: 'Life' });
          const lifeMcp = new EsedreMcpServer(lifeAdapter, {
            projectCode: 'Life',
            workspaceRoot: listDir,
          });

          await lifeAdapter.createTicket({
            title: 'Planned Ticket',
            project: 'Life',
            summary: 'Summary for planned ticket',
          });
          const tInDev = await lifeAdapter.createTicket({
            title: 'In Dev Ticket',
            project: 'Life',
            summary: 'Summary for in-dev ticket',
          });
          await lifeAdapter.updateTicket(tInDev.meta.id, { status: 'In Development' });

          const tDone = await lifeAdapter.createTicket({
            title: 'Completed Ticket',
            project: 'Life',
            summary: 'Historical summary for completed ticket',
          });
          await lifeAdapter.updateTicket(tDone.meta.id, { status: 'Completed' });

          const tRejected = await lifeAdapter.createTicket({
            title: 'Rejected Ticket',
            project: 'Life',
            summary: 'Historical summary for rejected ticket',
          });
          await lifeAdapter.updateTicket(tRejected.meta.id, { status: 'Rejected' });

          // Unfiltered list: active tickets have summary/effort/complexity; terminal tickets are compact
          const allListRes = await callRpc(lifeMcp, {
            jsonrpc: '2.0',
            id: 700,
            method: 'tools/call',
            params: {
              name: 'esedre_list_tickets',
              arguments: { project: 'Life' },
            },
          });
          const allList = JSON.parse(allListRes.result.content[0].text);
          expect(allList).toHaveLength(4);
          const plannedRow = allList.find((x: any) => x.title === 'Planned Ticket');
          const inDevRow = allList.find((x: any) => x.title === 'In Dev Ticket');
          const doneRow = allList.find((x: any) => x.title === 'Completed Ticket');
          const rejectedRow = allList.find((x: any) => x.title === 'Rejected Ticket');

          expect(plannedRow.summary).toBe('Summary for planned ticket');
          expect(inDevRow.summary).toBe('Summary for in-dev ticket');
          expect(doneRow.summary).toBeUndefined();
          expect(doneRow.complexity).toBeUndefined();
          expect(doneRow.effort).toBeUndefined();
          expect(doneRow.links).toBeUndefined();
          expect(doneRow.completedAt).toBeDefined();
          expect(rejectedRow.summary).toBeUndefined();

          // Status shorthand: status: 'active' returns Planned + In Development
          const activeListRes = await callRpc(lifeMcp, {
            jsonrpc: '2.0',
            id: 701,
            method: 'tools/call',
            params: {
              name: 'esedre_list_tickets',
              arguments: { project: 'Life', status: 'active' },
            },
          });
          const activeList = JSON.parse(activeListRes.result.content[0].text);
          expect(activeList.map((x: any) => x.title)).toEqual(['Planned Ticket', 'In Dev Ticket']);

          // Status shorthand: status: 'closed' returns Completed + Rejected WITH full summary
          const closedListRes = await callRpc(lifeMcp, {
            jsonrpc: '2.0',
            id: 702,
            method: 'tools/call',
            params: {
              name: 'esedre_list_tickets',
              arguments: { project: 'Life', status: 'closed' },
            },
          });
          const closedList = JSON.parse(closedListRes.result.content[0].text);
          expect(closedList.map((x: any) => x.title)).toEqual(['Completed Ticket', 'Rejected Ticket']);
          expect(closedList[0].summary).toBe('Historical summary for completed ticket');
          expect(closedList[1].summary).toBe('Historical summary for rejected ticket');
        } finally {
          fs.rmSync(listDir, { recursive: true, force: true });
        }
      }
      expect(updatedSummaryPayload.detail.summary).toBe(
        'Updated directly via esedre_update_ticket summary param.'
      );

      // 8. Batch link/unlink, atomic create with links, and SHA-1 hashes in link/save_plan/add_comment (Tickets #95, #96, #98)
      const batchCreateRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 610,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            project: 'Conquest',
            title: 'Atomic Linked Ticket',
            summary: 'Created and linked in a single call.',
            links: [
              { relation: 'relates-to', targetTicketId: 1 },
              { relation: 'blocks', targetTicketId: 2 },
            ],
          },
        },
      });
      expect(batchCreateRes.error).toBeUndefined();
      const batchCreated = JSON.parse(batchCreateRes.result.content[0].text);
      expect(batchCreated.meta.id).toBe(3);
      expect(batchCreated.meta.revision).toBe(1);
      expect(batchCreated.links).toHaveLength(2);

      // Unlink both targets in a single batch call and verify sourceSha1 + targets array
      const batchUnlinkRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 611,
        method: 'tools/call',
        params: {
          name: 'esedre_unlink_ticket',
          arguments: {
            project: 'Conquest',
            sourceTicketId: 3,
            targetTicketIds: [1, 2],
          },
        },
      });
      expect(batchUnlinkRes.error).toBeUndefined();
      const unlinkPayload = JSON.parse(batchUnlinkRes.result.content[0].text);
      expect(unlinkPayload.sourceRevision).toBe(2);
      expect(unlinkPayload.sourceSha1).toMatch(/^[0-9a-f]{40}$/);
      expect(unlinkPayload.sha1).toBe(unlinkPayload.sourceSha1);
      expect(unlinkPayload.targets).toHaveLength(2);

      // Link both targets in a single batch call and chain esedre_update_ticket using sourceSha1 as lastHash
      const batchLinkRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 612,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: {
            project: 'Conquest',
            sourceTicketId: 3,
            relation: 'relates-to',
            targetTicketIds: [1, 2],
          },
        },
      });
      expect(batchLinkRes.error).toBeUndefined();
      const linkPayload = JSON.parse(batchLinkRes.result.content[0].text);
      expect(linkPayload.sourceRevision).toBe(3);
      expect(linkPayload.sourceSha1).toMatch(/^[0-9a-f]{40}$/);
      expect(linkPayload.targetSha1).toMatch(/^[0-9a-f]{40}$/);
      expect(linkPayload.targetKeys).toEqual(['Conquest-1', 'Conquest-2']);
      expect(linkPayload.targets).toHaveLength(2);

      const chainedUpdateRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 613,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            project: 'Conquest',
            ticketId: 3,
            status: 'In Progress',
            lastHash: linkPayload.sourceSha1,
          },
        },
      });
      expect(chainedUpdateRes.error).toBeUndefined();
      const chainedUpdated = JSON.parse(chainedUpdateRes.result.content[0].text);
      expect(chainedUpdated.meta.status).toBe('In Development');
      expect(chainedUpdated.meta.revision).toBe(4);

      // Verify full 40-char currentHash is returned on stale lastHash conflict
      const staleConflictRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 614,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            project: 'Conquest',
            ticketId: 3,
            status: 'Completed',
            lastHash: linkPayload.sourceSha1,
          },
        },
      });
      expect(staleConflictRes.error).toBeDefined();
      expect(staleConflictRes.error.message).toContain(`current: ${chainedUpdated.sha1}`);

      // Verify esedre_save_plan and esedre_add_comment return sha1 and revision
      const savePlanRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 615,
        method: 'tools/call',
        params: {
          name: 'esedre_save_plan',
          arguments: {
            project: 'Conquest',
            ticketId: 3,
            planMarkdown: '# Plan\nStep 1',
            lastHash: chainedUpdated.sha1,
          },
        },
      });
      expect(savePlanRes.error).toBeUndefined();
      const savePlanPayload = JSON.parse(savePlanRes.result.content[0].text);
      expect(savePlanPayload.sha1).toMatch(/^[0-9a-f]{40}$/);
      expect(savePlanPayload.revision).toBe(5);

      const addCommentRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 616,
        method: 'tools/call',
        params: {
          name: 'esedre_add_comment',
          arguments: {
            project: 'Conquest',
            ticketId: 3,
            author: 'agent',
            text: 'Chained comment test',
          },
        },
      });
      expect(addCommentRes.error).toBeUndefined();
      const addCommentPayload = JSON.parse(addCommentRes.result.content[0].text);
      expect(addCommentPayload.sha1).toMatch(/^[0-9a-f]{40}$/);
      expect(addCommentPayload.sha1).toBe(savePlanPayload.sha1);
      expect(addCommentPayload.ticketRevision).toBe(5);

      // 9. Standalone in-repo workspace (.esedre/tickets) auto-regenerates .esedre/snapshot.json on MCP writes (Ticket #95)
      const standaloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-standalone-snap-'));
      try {
        fs.mkdirSync(path.join(standaloneDir, '.esedre', 'tickets'), { recursive: true });
        fs.writeFileSync(
          path.join(standaloneDir, '.esedre', 'esedre.json'),
          JSON.stringify({ projectCode: 'Solo', allowedProjects: ['Solo'] }, null, 2) + '\n',
          'utf-8'
        );
        const soloAdapter = new FilesystemStorageAdapter(standaloneDir, { projectCode: 'Solo' });
        const soloMcp = new EsedreMcpServer(soloAdapter, {
          projectCode: 'Solo',
          workspaceRoot: standaloneDir,
        });
        const soloCreateRes = await callRpc(soloMcp, {
          jsonrpc: '2.0',
          id: 617,
          method: 'tools/call',
          params: {
            name: 'esedre_create_ticket',
            arguments: {
              title: 'Standalone Snapshot Sync Test',
              summary: 'Verifies .esedre/snapshot.json auto-generates for standalone in-repo layout.',
            },
          },
        });
        expect(soloCreateRes.error).toBeUndefined();
        const soloSnapPath = path.join(standaloneDir, '.esedre', 'snapshot.json');
        expect(fs.existsSync(soloSnapPath)).toBe(true);
        const soloSnap = JSON.parse(fs.readFileSync(soloSnapPath, 'utf-8'));
        expect(soloSnap.tickets).toHaveLength(1);
        expect(soloSnap.tickets[0].title).toBe('Standalone Snapshot Sync Test');
      } finally {
        fs.rmSync(standaloneDir, { recursive: true, force: true });
      }
      if (Boolean(0)) {
        {
        const listDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-lifecycle-list-'));
        try {
          fs.mkdirSync(path.join(listDir, '.esedre', 'tickets'), { recursive: true });
          fs.writeFileSync(
            path.join(listDir, '.esedre', 'esedre.json'),
            JSON.stringify({ projectCode: 'Life', allowedProjects: ['Life'] }, null, 2) + '\n',
            'utf-8'
          );
          const lifeAdapter = new FilesystemStorageAdapter(listDir, { projectCode: 'Life' });
          const lifeMcp = new EsedreMcpServer(lifeAdapter, {
            projectCode: 'Life',
            workspaceRoot: listDir,
          });

          await lifeAdapter.createTicket({
            title: 'Planned Ticket',
            project: 'Life',
            summary: 'Summary for planned ticket',
          });
          const tInDev = await lifeAdapter.createTicket({
            title: 'In Dev Ticket',
            project: 'Life',
            summary: 'Summary for in-dev ticket',
          });
          await lifeAdapter.updateTicket(tInDev.meta.id, { status: 'In Development' });

          const tDone = await lifeAdapter.createTicket({
            title: 'Completed Ticket',
            project: 'Life',
            summary: 'Historical summary for completed ticket',
          });
          await lifeAdapter.updateTicket(tDone.meta.id, { status: 'Completed' });

          const tRejected = await lifeAdapter.createTicket({
            title: 'Rejected Ticket',
            project: 'Life',
            summary: 'Historical summary for rejected ticket',
          });
          await lifeAdapter.updateTicket(tRejected.meta.id, { status: 'Rejected' });

          // Unfiltered list: active tickets have summary/effort/complexity; terminal tickets are compact
          const allListRes = await callRpc(lifeMcp, {
            jsonrpc: '2.0',
            id: 700,
            method: 'tools/call',
            params: {
              name: 'esedre_list_tickets',
              arguments: { project: 'Life' },
            },
          });
          const allList = JSON.parse(allListRes.result.content[0].text);
          expect(allList).toHaveLength(4);
          const plannedRow = allList.find((x: any) => x.title === 'Planned Ticket');
          const inDevRow = allList.find((x: any) => x.title === 'In Dev Ticket');
          const doneRow = allList.find((x: any) => x.title === 'Completed Ticket');
          const rejectedRow = allList.find((x: any) => x.title === 'Rejected Ticket');

          expect(plannedRow.summary).toBe('Summary for planned ticket');
          expect(inDevRow.summary).toBe('Summary for in-dev ticket');
          expect(doneRow.summary).toBeUndefined();
          expect(doneRow.complexity).toBeUndefined();
          expect(doneRow.effort).toBeUndefined();
          expect(doneRow.links).toBeUndefined();
          expect(doneRow.completedAt).toBeDefined();
          expect(rejectedRow.summary).toBeUndefined();

          // Status shorthand: status: 'active' returns Planned + In Development
          const activeListRes = await callRpc(lifeMcp, {
            jsonrpc: '2.0',
            id: 701,
            method: 'tools/call',
            params: {
              name: 'esedre_list_tickets',
              arguments: { project: 'Life', status: 'active' },
            },
          });
          const activeList = JSON.parse(activeListRes.result.content[0].text);
          expect(activeList.map((x: any) => x.title)).toEqual(['Planned Ticket', 'In Dev Ticket']);

          // Status shorthand: status: 'closed' returns Completed + Rejected WITH full summary
          const closedListRes = await callRpc(lifeMcp, {
            jsonrpc: '2.0',
            id: 702,
            method: 'tools/call',
            params: {
              name: 'esedre_list_tickets',
              arguments: { project: 'Life', status: 'closed' },
            },
          });
          const closedList = JSON.parse(closedListRes.result.content[0].text);
          expect(closedList.map((x: any) => x.title)).toEqual(['Completed Ticket', 'Rejected Ticket']);
          expect(closedList[0].summary).toBe('Historical summary for completed ticket');
          expect(closedList[1].summary).toBe('Historical summary for rejected ticket');
        } finally {
          fs.rmSync(listDir, { recursive: true, force: true });
        }
      }
      expect(updatedSummaryPayload.detail.summary).toBe(
          'Updated directly via esedre_update_ticket summary param.'
        );
      }
      {
        const listDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-lifecycle-list-'));
        try {
          fs.mkdirSync(path.join(listDir, '.esedre', 'tickets'), { recursive: true });
          fs.writeFileSync(
            path.join(listDir, '.esedre', 'esedre.json'),
            JSON.stringify({ projectCode: 'Life', allowedProjects: ['Life'] }, null, 2) + '\n',
            'utf-8'
          );
          const lifeAdapter = new FilesystemStorageAdapter(listDir, { projectCode: 'Life' });
          const lifeMcp = new EsedreMcpServer(lifeAdapter, {
            projectCode: 'Life',
            workspaceRoot: listDir,
          });

          await lifeAdapter.createTicket({
            title: 'Planned Ticket',
            project: 'Life',
            summary: 'Summary for planned ticket',
          });
          const tInDev = await lifeAdapter.createTicket({
            title: 'In Dev Ticket',
            project: 'Life',
            summary: 'Summary for in-dev ticket',
          });
          await lifeAdapter.updateTicket(tInDev.meta.id, { status: 'In Development' });

          const tDone = await lifeAdapter.createTicket({
            title: 'Completed Ticket',
            project: 'Life',
            summary: 'Historical summary for completed ticket',
          });
          await lifeAdapter.updateTicket(tDone.meta.id, { status: 'Completed' });

          const tRejected = await lifeAdapter.createTicket({
            title: 'Rejected Ticket',
            project: 'Life',
            summary: 'Historical summary for rejected ticket',
          });
          await lifeAdapter.updateTicket(tRejected.meta.id, { status: 'Rejected' });

          // Unfiltered list: active tickets have summary/effort/complexity; terminal tickets are compact
          const allListRes = await callRpc(lifeMcp, {
            jsonrpc: '2.0',
            id: 700,
            method: 'tools/call',
            params: {
              name: 'esedre_list_tickets',
              arguments: { project: 'Life' },
            },
          });
          const allList = JSON.parse(allListRes.result.content[0].text);
          expect(allList).toHaveLength(4);
          const plannedRow = allList.find((x: any) => x.title === 'Planned Ticket');
          const inDevRow = allList.find((x: any) => x.title === 'In Dev Ticket');
          const doneRow = allList.find((x: any) => x.title === 'Completed Ticket');
          const rejectedRow = allList.find((x: any) => x.title === 'Rejected Ticket');

          expect(plannedRow.summary).toBe('Summary for planned ticket');
          expect(inDevRow.summary).toBe('Summary for in-dev ticket');
          expect(doneRow.summary).toBeUndefined();
          expect(doneRow.complexity).toBeUndefined();
          expect(doneRow.effort).toBeUndefined();
          expect(doneRow.links).toBeUndefined();
          expect(doneRow.completedAt).toBeDefined();
          expect(rejectedRow.summary).toBeUndefined();

          // Status shorthand: status: 'active' returns Planned + In Development
          const activeListRes = await callRpc(lifeMcp, {
            jsonrpc: '2.0',
            id: 701,
            method: 'tools/call',
            params: {
              name: 'esedre_list_tickets',
              arguments: { project: 'Life', status: 'active' },
            },
          });
          const activeList = JSON.parse(activeListRes.result.content[0].text);
          expect(activeList.map((x: any) => x.title)).toEqual(['Planned Ticket', 'In Dev Ticket']);

          // Status shorthand: status: 'closed' returns Completed + Rejected WITH full summary
          const closedListRes = await callRpc(lifeMcp, {
            jsonrpc: '2.0',
            id: 702,
            method: 'tools/call',
            params: {
              name: 'esedre_list_tickets',
              arguments: { project: 'Life', status: 'closed' },
            },
          });
          const closedList = JSON.parse(closedListRes.result.content[0].text);
          expect(closedList.map((x: any) => x.title)).toEqual(['Completed Ticket', 'Rejected Ticket']);
          expect(closedList[0].summary).toBe('Historical summary for completed ticket');
          expect(closedList[1].summary).toBe('Historical summary for rejected ticket');
        } finally {
          fs.rmSync(listDir, { recursive: true, force: true });
        }
      }
      expect(updatedSummaryPayload.detail.summary).toBe(
        'Updated directly via esedre_update_ticket summary param.'
      );

      // 8. Create and update Idea/Bug tickets with fallback headings (## Problem, ## Proposed Solution, ## Root Cause) via MCP (Ticket #102)
      const createIdeaRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 610,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Idea Ticket With Custom Headings',
            project: 'Conquest',
            type: 'Idea',
            detail: [
              '## Problem',
              'Agents passing ## Problem and ## Proposed Solution previously received empty breakdown arrays.',
              '',
              '## Proposed Solution',
              '- Support fallback heading aliases in detail parser',
              '- Populate snapshot summary from ## Problem when summary param is omitted',
              '',
              '## Technical Approach',
              '- Parse canonical, alias, and custom ## sections deterministically',
            ].join('\n'),
            includeDetails: true,
          },
        },
      });
      expect(createIdeaRes.error).toBeUndefined();
      const createdIdea = JSON.parse(createIdeaRes.result.content[0].text);
      expect(createdIdea.detail.summary).toBe(
        'Agents passing ## Problem and ## Proposed Solution previously received empty breakdown arrays.'
      );
      expect(createdIdea.detail.breakdown).toEqual([
        'Support fallback heading aliases in detail parser',
        'Populate snapshot summary from ## Problem when summary param is omitted',
      ]);
      expect(createdIdea.detail.technicalDetails).toEqual([
        'Parse canonical, alias, and custom ## sections deterministically',
      ]);

      const snapshotAfterIdea = JSON.parse(
        fs.readFileSync(path.join(workspaceDir, '.esedre', 'snapshot.json'), 'utf-8')
      );
      const ideaSnapEntry = snapshotAfterIdea.tickets.find((t: any) => t.id === createdIdea.meta.id);
      expect(ideaSnapEntry?.summary).toBe(
        'Agents passing ## Problem and ## Proposed Solution previously received empty breakdown arrays.'
      );
    });

    it('supports content alias on esedre_add_comment and esedre_save_plan and preserves OCC lastHash across esedre_claim_ticket transitions (Ticket #112)', async () => {
      const createRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 800,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Symmetry and Claim OCC Ticket',
            project: 'Conquest',
            summary: 'Initial summary before claim',
          },
        },
      });
      expect(createRes.error).toBeUndefined();
      const created = JSON.parse(createRes.result.content[0].text);
      const ticketId = created.meta.id;
      const preClaimSha1 = created.sha1;
      expect(preClaimSha1).toBeTruthy();

      // 1. Claim the Planned ticket -> auto-transitions to In Development and increments sha1
      const claimRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 801,
        method: 'tools/call',
        params: {
          name: 'esedre_claim_ticket',
          arguments: {
            ticketId,
            project: 'Conquest',
            holder: 'Agent-112',
          },
        },
      });
      expect(claimRes.error).toBeUndefined();
      const claimPayload = JSON.parse(claimRes.result.content[0].text);
      expect(claimPayload.ticket.status).toBe('In Development');
      expect(claimPayload.sha1).toBe(claimPayload.ticket.sha1);
      expect(claimPayload.revision).toBe(claimPayload.ticket.revision);
      expect(claimPayload.sha1).not.toBe(preClaimSha1);
      expect(claimPayload.lease.preClaimSha1).toBeUndefined();
      expect(claimPayload.lease.claimRevision).toBeUndefined();

      // 2. Subsequent esedre_update_ticket passing the pre-claim sha1 succeeds because only claim transition occurred
      const updateWithPreClaimHashRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 802,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId,
            project: 'Conquest',
            summary: 'Updated using pre-claim sha1 without false conflict',
            lastHash: preClaimSha1,
          },
        },
      });
      expect(updateWithPreClaimHashRes.error).toBeUndefined();
      const updatedAfterPreClaim = JSON.parse(updateWithPreClaimHashRes.result.content[0].text);
      expect(updatedAfterPreClaim.detail.summary).toBe(
        'Updated using pre-claim sha1 without false conflict'
      );

      // 3. Once another revision has occurred, the old pre-claim sha1 is properly rejected
      const staleHashRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 803,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId,
            project: 'Conquest',
            summary: 'Should conflict on stale hash',
            lastHash: preClaimSha1,
          },
        },
      });
      expect(staleHashRes.error).toBeDefined();
      expect(staleHashRes.error.code).toBe(-32000);

      // 4. esedre_save_plan accepts 'content' symmetrically
      const savePlanContentRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 804,
        method: 'tools/call',
        params: {
          name: 'esedre_save_plan',
          arguments: {
            ticketId,
            project: 'Conquest',
            content: '### Plan via content alias\n1. Step one',
            lastHash: updatedAfterPreClaim.sha1,
          },
        },
      });
      expect(savePlanContentRes.error).toBeUndefined();
      const savedPlan = JSON.parse(savePlanContentRes.result.content[0].text);
      expect(savedPlan.success).toBe(true);

      // 5. esedre_add_comment accepts 'content' and 'comment' symmetrically with 'text'
      const addCommentContentRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 805,
        method: 'tools/call',
        params: {
          name: 'esedre_add_comment',
          arguments: {
            ticketId,
            project: 'Conquest',
            content: 'Comment posted using content parameter alias.',
            author: 'Agent-112',
          },
        },
      });
      expect(addCommentContentRes.error).toBeUndefined();
      const commentPayload = JSON.parse(addCommentContentRes.result.content[0].text);
      expect(commentPayload.text).toBe('Comment posted using content parameter alias.');
    });

    it('omits unconditional planMarkdown and unchanged detail/comments bloat across esedre_get_ticket, esedre_create_ticket, and esedre_update_ticket (Ticket #121)', async () => {
      // 0. Inspect tools/list schemas for includePlan / includeContent / includeDetails
      const toolsListRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1210,
        method: 'tools/list',
      });
      const tools = toolsListRes.result.tools;
      const getSchema = tools.find((t: any) => t.name === 'esedre_get_ticket');
      const createSchema = tools.find((t: any) => t.name === 'esedre_create_ticket');
      const updateSchema = tools.find((t: any) => t.name === 'esedre_update_ticket');
      expect(getSchema.inputSchema.properties.includePlan).toBeDefined();
      expect(getSchema.description).toContain('esedre_get_plan');
      expect(createSchema.inputSchema.properties.includePlan).toBeDefined();
      expect(createSchema.inputSchema.properties.includeDetails).toBeDefined();
      expect(createSchema.inputSchema.properties.includeContent).toBeDefined();
      expect(updateSchema.inputSchema.properties.includePlan).toBeDefined();
      expect(updateSchema.inputSchema.properties.includeDetails).toBeDefined();
      expect(updateSchema.inputSchema.properties.includeContent).toBeDefined();

      // 1. Create ticket WITH a large planMarkdown -> omits detail, comments, and planMarkdown echo by default while setting hasPlan: true (Esedre-146)
      const largePlan = '## Detailed Implementation Plan\n' + '- Step item with architectural notes\n'.repeat(120);
      const createRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1211,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Compact MCP Payload Ticket',
            project: 'Conquest',
            detail: '### Summary\nInitial summary text.\n\n### Feature Breakdown\n1. Deliverable one',
            planMarkdown: largePlan,
          },
        },
      });
      expect(createRes.error).toBeUndefined();
      const created = JSON.parse(createRes.result.content[0].text);
      expect(created.hasPlan).toBe(true);
      expect(created.planMarkdown).toBeUndefined();
      expect(created.detail).toBeUndefined();
      expect(created.comments).toBeUndefined();

      // 1a. Create ticket with includeContent: true -> echoes full detail, comments, and planMarkdown (Esedre-146)
      const createFullRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 12111,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Expanded MCP Payload Ticket',
            project: 'Conquest',
            detail: '### Summary\nExpanded summary text.\n\n### Feature Breakdown\n1. Deliverable one',
            planMarkdown: '# Plan\n- Step 1',
            comment: 'Initial note',
            includeContent: true,
          },
        },
      });
      expect(createFullRes.error).toBeUndefined();
      const createdFull = JSON.parse(createFullRes.result.content[0].text);
      expect(createdFull.hasPlan).toBe(true);
      expect(createdFull.planMarkdown).toContain('# Plan');
      expect(createdFull.detail?.summary).toBe('Expanded summary text.');
      expect(createdFull.comments).toHaveLength(1);

      // 1b. Create ticket without plan -> hasPlan: false, planMarkdown omitted; with includePlan: true -> planMarkdown: null
      const noPlanCreateRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1212,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'No Plan Ticket',
            project: 'Conquest',
          },
        },
      });
      const createdNoPlan = JSON.parse(noPlanCreateRes.result.content[0].text);
      expect(createdNoPlan.hasPlan).toBe(false);
      expect(createdNoPlan.planMarkdown).toBeUndefined();

      // Append a comment on ticket #1 so we can verify comment omission on metadata-only updates
      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1213,
        method: 'tools/call',
        params: {
          name: 'esedre_add_comment',
          arguments: {
            ticketId: created.meta.id,
            project: 'Conquest',
            text: 'Verification comment history entry.',
            author: 'Agent-121',
          },
        },
      });

      // 2. esedre_get_ticket omits planMarkdown by default (includePlan = false) and hydrates when includePlan: true
      const getDefaultRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1214,
        method: 'tools/call',
        params: {
          name: 'esedre_get_ticket',
          arguments: { ticketId: created.meta.id, project: 'Conquest' },
        },
      });
      expect(getDefaultRes.error).toBeUndefined();
      const fetchedDefault = JSON.parse(getDefaultRes.result.content[0].text);
      expect(fetchedDefault.hasPlan).toBe(true);
      expect(fetchedDefault.planMarkdown).toBeUndefined();
      expect(fetchedDefault.detail?.summary).toBe('Initial summary text.');
      expect(fetchedDefault.comments).toHaveLength(1);

      const getWithPlanRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1215,
        method: 'tools/call',
        params: {
          name: 'esedre_get_ticket',
          arguments: { ticketId: created.meta.id, project: 'Conquest', includePlan: true },
        },
      });
      const fetchedWithPlan = JSON.parse(getWithPlanRes.result.content[0].text);
      expect(fetchedWithPlan.hasPlan).toBe(true);
      expect(fetchedWithPlan.planMarkdown).toBe(largePlan.trimEnd() + '\n');

      const getNoPlanHydratedRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1216,
        method: 'tools/call',
        params: {
          name: 'esedre_get_ticket',
          arguments: { ticketId: createdNoPlan.meta.id, project: 'Conquest', includePlan: true },
        },
      });
      const fetchedNoPlanHydrated = JSON.parse(getNoPlanHydratedRes.result.content[0].text);
      expect(fetchedNoPlanHydrated.hasPlan).toBe(false);
      expect(fetchedNoPlanHydrated.planMarkdown).toBeNull();

      // 3. Status-only esedre_update_ticket omits planMarkdown, unchanged detail, and comments array by default
      const statusOnlyUpdateRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1217,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId: created.meta.id,
            project: 'Conquest',
            status: 'Completed',
            lastHash: fetchedDefault.sha1,
          },
        },
      });
      expect(statusOnlyUpdateRes.error).toBeUndefined();
      const statusUpdated = JSON.parse(statusOnlyUpdateRes.result.content[0].text);
      expect(statusUpdated.meta.status).toBe('Completed');
      expect(statusUpdated.meta.completedAt).toBeDefined();
      expect(statusUpdated.hasPlan).toBe(true);
      expect(statusUpdated.planMarkdown).toBeUndefined();
      expect(statusUpdated.detail).toBeUndefined();
      expect(statusUpdated.comments).toBeUndefined();
      expect(statusUpdated.commentsCount).toBe(1);
      expect(statusUpdated.sha1).toMatch(/^[0-9a-f]{40}$/);

      // 4. Detail-mutating esedre_update_ticket includes updated parsed detail while still omitting planMarkdown and comments
      const detailUpdateRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1218,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId: created.meta.id,
            project: 'Conquest',
            summary: 'Refined summary after completion.',
            lastHash: statusUpdated.sha1,
          },
        },
      });
      expect(detailUpdateRes.error).toBeUndefined();
      const detailUpdated = JSON.parse(detailUpdateRes.result.content[0].text);
      expect(detailUpdated.detail?.summary).toBe('Refined summary after completion.');
      expect(detailUpdated.planMarkdown).toBeUndefined();
      expect(detailUpdated.comments).toBeUndefined();

      // 5. esedre_update_ticket with includeContent: true returns full detail, comments, and planMarkdown
      const fullContentUpdateRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1219,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId: created.meta.id,
            project: 'Conquest',
            priority: 'High',
            includeContent: true,
            lastHash: detailUpdated.sha1,
          },
        },
      });
      expect(fullContentUpdateRes.error).toBeUndefined();
      const fullUpdated = JSON.parse(fullContentUpdateRes.result.content[0].text);
      expect(fullUpdated.meta.priority).toBe('High');
      expect(fullUpdated.detail?.summary).toBe('Refined summary after completion.');
      expect(fullUpdated.comments).toHaveLength(1);
      expect(fullUpdated.planMarkdown).toContain('## Detailed Implementation Plan');
    });

    it('supports retro-ticketing status and initial comment/notes in esedre_create_ticket and includeCompleted pushdown in esedre_list_tickets (Tickets #137, #138)', async () => {
      const createCompletedRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1380,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            title: 'Retro Completed via MCP',
            project: 'Conquest',
            type: 'Bug',
            status: 'Completed',
            summary: 'Fixed MissingNo sprite palette fallback.',
            notes: 'Retro-filed after commit verification.',
            author: 'Agent',
          },
        },
      });

      expect(createCompletedRes.error).toBeUndefined();
      const created = JSON.parse(createCompletedRes.result.content[0].text);
      expect(created.meta.status).toBe('Completed');
      expect(created.meta.completedAt).toBeDefined();
      expect(created.meta.revision).toBe(1);
      expect(created.meta.isActivePlanning).toBe(false);
      expect(created.detail).toBeUndefined();
      expect(created.comments).toBeUndefined();
      expect(created.commentsCount).toBe(1);

      const getRetroRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 13801,
        method: 'tools/call',
        params: { name: 'esedre_get_ticket', arguments: { ticketId: created.meta.id, project: 'Conquest' } },
      });
      const fetchedRetro = JSON.parse(getRetroRes.result.content[0].text);
      expect(fetchedRetro.comments).toHaveLength(1);
      expect(fetchedRetro.comments[0].text).toBe('Retro-filed after commit verification.');

      const listWithCompleted = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1381,
        method: 'tools/call',
        params: {
          name: 'esedre_list_tickets',
          arguments: { project: 'all', includeCompleted: true, search: 'MissingNo' },
        },
      });
      const hitsWithCompleted = JSON.parse(listWithCompleted.result.content[0].text);
      expect(hitsWithCompleted).toHaveLength(1);
      expect(hitsWithCompleted[0].id).toBe(created.meta.id);

      const listWithoutCompleted = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1382,
        method: 'tools/call',
        params: {
          name: 'esedre_list_tickets',
          arguments: { project: 'all', includeCompleted: false, search: 'MissingNo' },
        },
      });
      const hitsWithoutCompleted = JSON.parse(listWithoutCompleted.result.content[0].text);
      expect(hitsWithoutCompleted).toHaveLength(0);
    });

    it('includes totalTickets, completedTickets, and progressPercent in esedre_list_milestones without dumping tickets[] (Ticket #139)', async () => {
      const m1Res = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1390,
        method: 'tools/call',
        params: {
          name: 'esedre_create_milestone',
          arguments: { project: 'Conquest', title: 'Wave 1 Delivery', status: 'Active' },
        },
      });
      const m1 = JSON.parse(m1Res.result.content[0].text);

      const m2Res = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1391,
        method: 'tools/call',
        params: {
          name: 'esedre_create_milestone',
          arguments: { project: 'Conquest', title: 'Empty Future Wave', status: 'Planned' },
        },
      });
      const m2 = JSON.parse(m2Res.result.content[0].text);

      await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1392,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            project: 'Conquest',
            milestone: m1.title,
            tickets: [
              { title: 'Wave 1 Completed Task', status: 'Completed' },
              { title: 'Wave 1 Open Task', status: 'Planned' },
            ],
          },
        },
      });

      const listRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1393,
        method: 'tools/call',
        params: {
          name: 'esedre_list_milestones',
          arguments: { project: 'Conquest' },
        },
      });
      expect(listRes.error).toBeUndefined();
      const milestones = JSON.parse(listRes.result.content[0].text);
      const found1 = milestones.find((m: any) => m.id === m1.id);
      const found2 = milestones.find((m: any) => m.id === m2.id);

      expect(found1).toBeDefined();
      expect(found1.totalTickets).toBe(2);
      expect(found1.completedTickets).toBe(1);
      expect(found1.progressPercent).toBe(50);
      expect(found1.tickets).toBeUndefined();

      expect(found2).toBeDefined();
      expect(found2.totalTickets).toBe(0);
      expect(found2.completedTickets).toBe(0);
      expect(found2.progressPercent).toBe(0);
      expect(found2.tickets).toBeUndefined();
    });

    it('creates sibling tickets atomically in deterministic order via esedre_create_ticket tickets[] with single snapshot refresh (Ticket #141)', async () => {
      const batchRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1410,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            project: 'Conquest',
            type: 'Feature',
            priority: 'High',
            author: 'BatchAgent',
            tickets: [
              { title: 'Batch Sibling One', summary: 'First sibling' },
              { title: 'Batch Sibling Two', priority: 'Low', status: 'Completed', notes: 'Already done' },
              { title: 'Batch Sibling Three', type: 'Bug' },
            ],
          },
        },
      });

      expect(batchRes.error).toBeUndefined();
      const payload = JSON.parse(batchRes.result.content[0].text);
      expect(payload.count).toBe(3);
      expect(payload.tickets).toHaveLength(3);
      expect(payload.snapshotRefreshed).toBe(true);
      expect(payload.refreshedProjects).toContain('Conquest');

      const [t1, t2, t3] = payload.tickets;
      expect(t1.meta.title).toBe('Batch Sibling One');
      expect(t2.meta.title).toBe('Batch Sibling Two');
      expect(t3.meta.title).toBe('Batch Sibling Three');
      expect(t2.meta.id).toBe(t1.meta.id + 1);
      expect(t3.meta.id).toBe(t2.meta.id + 1);

      // Inherited defaults and per-item overrides
      expect(t1.meta.priority).toBe('High');
      expect(t1.meta.submittedBy).toBe('BatchAgent');
      expect(t2.meta.priority).toBe('Low');
      expect(t2.meta.status).toBe('Completed');
      expect(t2.meta.completedAt).toBeDefined();
      expect(t1.detail).toBeUndefined();
      expect(t2.detail).toBeUndefined();
      expect(t2.comments).toBeUndefined();
      expect(t2.commentsCount).toBe(1);
      expect(t3.meta.type).toBe('Bug');

      // Verify persisted comment on disk via esedre_get_ticket
      const getT2Res = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 14101,
        method: 'tools/call',
        params: { name: 'esedre_get_ticket', arguments: { ticketId: t2.meta.id, project: 'Conquest' } },
      });
      const fetchedT2 = JSON.parse(getT2Res.result.content[0].text);
      expect(fetchedT2.comments).toHaveLength(1);
      expect(fetchedT2.comments[0].text).toBe('Already done');

      // Verify includeContent: true echoes detail and comments in batch mode (Esedre-146)
      const batchExpandedRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 14102,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            project: 'Conquest',
            includeContent: true,
            tickets: [
              { title: 'Batch Expanded Item', summary: 'Echoed summary', notes: 'Echoed note' },
            ],
          },
        },
      });
      expect(batchExpandedRes.error).toBeUndefined();
      const batchExpanded = JSON.parse(batchExpandedRes.result.content[0].text);
      expect(batchExpanded.tickets[0].detail?.summary).toBe('Echoed summary');
      expect(batchExpanded.tickets[0].comments).toHaveLength(1);

      // Atomic validation failure: second item has empty title -> zero tickets written
      const beforeListRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 14110,
        method: 'tools/call',
        params: { name: 'esedre_list_tickets', arguments: { project: 'Conquest' } },
      });
      const beforeList = JSON.parse(beforeListRes.result.content[0].text);
      const badBatchRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1411,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            project: 'Conquest',
            tickets: [
              { title: 'Should Not Be Written' },
              { title: '   ' },
            ],
          },
        },
      });
      expect(badBatchRes.error).toBeDefined();
      const afterListRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 14112,
        method: 'tools/call',
        params: { name: 'esedre_list_tickets', arguments: { project: 'Conquest' } },
      });
      const afterList = JSON.parse(afterListRes.result.content[0].text);
      expect(afterList).toHaveLength(beforeList.length);
    });

    it('exposes accurate search and detail schema descriptions and round-trips detail.raw idempotently (Ticket #143)', async () => {
      // 1. Verify MCP tool schema descriptions match real search scope and detail.raw round-trip behavior
      const toolsRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1430,
        method: 'tools/list',
      });
      expect(toolsRes.error).toBeUndefined();
      const tools: any[] = toolsRes.result.tools;
      const listTool = tools.find((t) => t.name === 'esedre_list_tickets');
      const updateTool = tools.find((t) => t.name === 'esedre_update_ticket');

      const searchDesc: string = listTool.inputSchema.properties.search.description;
      expect(searchDesc).toContain('summary');
      expect(searchDesc).toContain('breakdown');
      expect(searchDesc).toContain('technical details');
      expect(searchDesc).toContain('commits');

      const detailDesc: string = updateTool.inputSchema.properties.detail.description;
      const detailMdDesc: string = updateTool.inputSchema.properties.detailMarkdown.description;
      expect(detailDesc).toContain('detail.raw');
      expect(detailDesc).toContain('idempotently');
      expect(detailMdDesc).toContain('detail.raw');

      // 2. Verify search matches breakdown body text not present in title, ID, or summary
      const createdRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1431,
        method: 'tools/call',
        params: {
          name: 'esedre_create_ticket',
          arguments: {
            project: 'Conquest',
            title: 'Autonomous Loop Spec',
            priority: 'High',
            complexity: 'High',
            effort: '4.0 - 6.0 hours',
            summary: 'High level daemon overview.',
            detail: '### Summary\nHigh level daemon overview.\n\n### Feature Breakdown\n- Integrate unique-token-gamma decision loop\n',
          },
        },
      });
      expect(createdRes.error).toBeUndefined();
      const created = JSON.parse(createdRes.result.content[0].text);
      const ticketKey = `Conquest-${created.meta.id}`;

      const searchRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1432,
        method: 'tools/call',
        params: {
          name: 'esedre_list_tickets',
          arguments: {
            project: 'Conquest',
            includeCompleted: false,
            search: 'unique-token-gamma',
          },
        },
      });
      expect(searchRes.error).toBeUndefined();
      const matched = JSON.parse(searchRes.result.content[0].text);
      expect(matched.some((t: any) => t.id === created.meta.id)).toBe(true);

      // 3. Round-trip detail.raw from esedre_get_ticket({ includeRaw: true }) directly back into esedre_update_ticket({ detail })
      const getRawRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1433,
        method: 'tools/call',
        params: {
          name: 'esedre_get_ticket',
          arguments: {
            ticketId: ticketKey,
            includeRaw: true,
          },
        },
      });
      expect(getRawRes.error).toBeUndefined();
      const fetched = JSON.parse(getRawRes.result.content[0].text);
      const originalRaw: string = fetched.detail.raw;
      expect(originalRaw).toContain(`# Ticket #${created.meta.id}: Autonomous Loop Spec`);
      expect(originalRaw).toContain('**Type**: Feature');
      expect(originalRaw).toContain('**Priority**: High');

      const editedRaw = `${originalRaw.trimEnd()}\n- Added round-trip bullet\n`;
      const updateRawRes = await callRpc(wsServer, {
        jsonrpc: '2.0',
        id: 1434,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId: ticketKey,
            detail: editedRaw,
            includeRaw: true,
          },
        },
      });
      expect(updateRawRes.error).toBeUndefined();
      const updated = JSON.parse(updateRawRes.result.content[0].text);
      const roundTrippedRaw: string = updated.detail.raw;

      expect(roundTrippedRaw).toContain('- Added round-trip bullet');
      expect((roundTrippedRaw.match(/^# Ticket #/gm) || [])).toHaveLength(1);
      expect((roundTrippedRaw.match(/^\*\*Type\*\*:/gm) || [])).toHaveLength(1);
      expect((roundTrippedRaw.match(/^\*\*Priority\*\*:/gm) || [])).toHaveLength(1);
      expect((roundTrippedRaw.match(/^\*\*Complexity\*\*:/gm) || [])).toHaveLength(1);
      expect((roundTrippedRaw.match(/^\*\*Estimated Effort\*\*:/gm) || [])).toHaveLength(1);
    });
  });
});



