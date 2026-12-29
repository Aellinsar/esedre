import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FilesystemStorageAdapter } from '../src/storage/filesystem.js';
import { SecurityFilter } from '../src/securityFilter.js';
import { EsedreMcpServer } from '../src/mcp/server.js';

describe('Esedre MCP Server Security & Project Isolation', () => {
  let tempDir: string;
  let server: EsedreMcpServer;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-mcp-sec-test-'));
    const ticketsDir = path.join(tempDir, 'src', 'data', 'planning', 'tickets');
    fs.mkdirSync(ticketsDir, { recursive: true });

    // Seed projects
    const projects = [
      { id: 1, code: 'Core', name: 'Core Application', description: 'Main App' },
      { id: 2, code: 'Web', name: 'Web Client', description: 'Web Client' },
      { id: 3, code: 'Docs', name: 'Documentation', description: 'Docs' },
    ];
    fs.writeFileSync(
      path.join(tempDir, 'src', 'data', 'planning', 'projects.json'),
      JSON.stringify(projects, null, 2)
    );

    // Seed tickets
    const seedTicket = (id: number, title: string, projectId: number, projectCode: string) => {
      const dir = path.join(ticketsDir, String(id));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'meta.json'),
        JSON.stringify({
          id,
          title,
          category: 'Feature',
          projectId,
          project: projectCode,
          status: 'Planned',
        }, null, 2)
      );
      fs.writeFileSync(path.join(dir, 'detail.md'), `# Ticket #${id}: ${title}\n\n### Summary\nTest summary.`);
    };

    seedTicket(1, 'Core Feature', 1, 'Core');
    seedTicket(2, 'Web Feature', 2, 'Web');
    seedTicket(3, 'Docs Feature', 3, 'Docs');

    const raw = new FilesystemStorageAdapter(tempDir);
    const filtered = new SecurityFilter(raw, {
      projectCode: 'Profe',
      allowedProjects: ['Core', 'Docs'],
    });
    server = new EsedreMcpServer(filtered);
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  const callRpc = async (serverInstance: EsedreMcpServer, req: any) => {
    return await (serverInstance as any).handleRequest(req);
  };

  it('MCP resources/list excludes tickets from unauthorized projects', async () => {
    const res = await callRpc(server, {
      jsonrpc: '2.0',
      id: 1,
      method: 'resources/list',
    });

    expect(res.result.resources).toBeInstanceOf(Array);
    const uris = res.result.resources.map((r: any) => r.uri);
    expect(uris).toContain('esedre://tickets/1');
    expect(uris).toContain('esedre://tickets/3');
    expect(uris).not.toContain('esedre://tickets/2'); // Web ticket must be hidden
  });

  it('MCP resources/read rejects unauthorized ticket with JSON-RPC error', async () => {
    // 1. Authorized read succeeds
    const okRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/read',
      params: { uri: 'esedre://tickets/1' },
    });
    expect(okRes.result).toBeDefined();
    expect(okRes.result.contents[0].text).toContain('# Ticket #1: Core Feature');

    // 2. Unauthorized read is rejected with JSON-RPC error
    const deniedRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: 'esedre://tickets/2' },
    });
    expect(deniedRes.error).toBeDefined();
    expect(deniedRes.error.message).toMatch(/Access Denied/i);
  });

  it('esedre_list_tickets excludes unauthorized projects by default', async () => {
    const res = await callRpc(server, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'esedre_list_tickets',
        arguments: {},
      },
    });

    const tickets = JSON.parse(res.result.content[0].text);
    const ids = tickets.map((t: any) => t.id);
    expect(ids).toContain(1);
    expect(ids).toContain(3);
    expect(ids).not.toContain(2); // Web must not appear
  });

  it('esedre_list_tickets explicitly querying unauthorized project returns JSON-RPC error', async () => {
    const res = await callRpc(server, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'esedre_list_tickets',
        arguments: { project: 'Web' }, 
      },
    });

    expect(res.error).toBeDefined();
    expect(res.error.message).toMatch(/Access Denied.*Web/i);
  });


  it('esedre_get_ticket rejects probing unauthorized ticket IDs', async () => {
    const res = await callRpc(server, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'esedre_get_ticket',
        arguments: { ticketId: 2 },
      },
    });

    expect(res.error).toBeDefined();
    expect(res.error.message).toMatch(/Access Denied.*Web/i);
  });


  it('esedre_create_ticket rejects creating ticket in unauthorized project', async () => {
    const res = await callRpc(server, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'esedre_create_ticket',
        arguments: {
          title: 'Illegitimate Web Feature',
          category: 'Feature',
          project: 'Web',
        },
      },
    });

    expect(res.error).toBeDefined();
    expect(res.error.message).toMatch(/Access Denied.*Web/i);
  });

  it('esedre_create_ticket batch mode rejects atomically when any item targets an unauthorized project', async () => {
    const beforeRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 70,
      method: 'tools/call',
      params: { name: 'esedre_list_tickets', arguments: { project: 'Core' } },
    });
    const beforeTickets = JSON.parse(beforeRes.result.content[0].text);
    const res = await callRpc(server, {
      jsonrpc: '2.0',
      id: 71,
      method: 'tools/call',
      params: {
        name: 'esedre_create_ticket',
        arguments: {
          tickets: [
            { title: 'Authorized Core Item', project: 'Core' },
            { title: 'Unauthorized Web Item', project: 'Web' },
          ],
        },
      },
    });

    expect(res.error).toBeDefined();
    expect(res.error.message).toMatch(/Access Denied.*Web/i);
    const afterRes = await callRpc(server, {
      jsonrpc: '2.0',
      id: 72,
      method: 'tools/call',
      params: { name: 'esedre_list_tickets', arguments: { project: 'Core' } },
    });
    const afterTickets = JSON.parse(afterRes.result.content[0].text);
    expect(afterTickets).toHaveLength(beforeTickets.length);
  });


  it('esedre_update_ticket rejects modifying tickets belonging to unauthorized projects', async () => {
    const res = await callRpc(server, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'esedre_update_ticket',
        arguments: {
          ticketId: 2,
          status: 'Completed',
        },
      },
    });

    expect(res.error).toBeDefined();
    expect(res.error.message).toMatch(/Access Denied.*Web/i);
  });


  it('esedre_save_plan rejects modifying plan of unauthorized tickets', async () => {
    const res = await callRpc(server, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'esedre_save_plan',
        arguments: {
          ticketId: 2,
          planMarkdown: '# Subversive Plan',
        },
      },
    });

    expect(res.error).toBeDefined();
    expect(res.error.message).toMatch(/Access Denied.*Web/i);
  });


  it('esedre_add_comment rejects adding notes to unauthorized tickets', async () => {
    const res = await callRpc(server, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'esedre_add_comment',
        arguments: {
          ticketId: 2,
          text: 'Infiltrator was here.',
        },
      },
    });

    expect(res.error).toBeDefined();
    expect(res.error.message).toMatch(/Access Denied.*Web/i);
  });


  it('does NOT expose esedre_list_projects in tool definitions', async () => {
    const res = await callRpc(server, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/list',
    });

    const toolNames = res.result.tools.map((t: any) => t.name);
    expect(toolNames).not.toContain('esedre_list_projects');
  });

  describe('Scoped refreshedProjects & Multi-Project Snapshot Isolation (#Esedre-132)', () => {
    let hubRoot: string;
    let wsLab: string;
    let wsSleep: string;
    let wsConquest: string;
    let wsSecret: string;

    beforeEach(async () => {
      hubRoot = path.join(tempDir, 'multi-hub');
      wsLab = path.join(tempDir, 'ws-lab151');
      wsSleep = path.join(tempDir, 'ws-sleep');
      wsConquest = path.join(tempDir, 'ws-conquest');
      wsSecret = path.join(tempDir, 'ws-secret');

      for (const [code, wsDir] of [
        ['Lab151', wsLab],
        ['Sleep', wsSleep],
        ['Conquest', wsConquest],
        ['Secret', wsSecret],
      ] as const) {
        const projHubDir = path.join(hubRoot, 'projects', code, 'tickets');
        fs.mkdirSync(projHubDir, { recursive: true });
        fs.writeFileSync(
          path.join(hubRoot, 'projects', code, 'project.json'),
          JSON.stringify({ code, name: `${code} Project`, description: `${code} Desc` }, null, 2)
        );
        fs.mkdirSync(path.join(wsDir, '.esedre'), { recursive: true });
        fs.writeFileSync(
          path.join(wsDir, '.esedre', 'esedre.json'),
          JSON.stringify({ projectCode: code, dataDir: hubRoot, allowedProjects: [code] }, null, 2)
        );
      }

      const rawHub = new FilesystemStorageAdapter(wsLab, {
        projectCode: 'Lab151',
        dataDir: hubRoot,
        projects: {
          Lab151: wsLab,
          Sleep: wsSleep,
          Conquest: wsConquest,
          Secret: wsSecret,
        },
        allowedProjects: ['*'],
      });

      await rawHub.createTicket({ title: 'Lab Engine Task', type: 'Feature', projectCode: 'Lab151' });
      await rawHub.createTicket({ title: 'Sleep Client Task', type: 'Feature', projectCode: 'Sleep' });
      await rawHub.createTicket({ title: 'Conquest Task', type: 'Feature', projectCode: 'Conquest' });
      await rawHub.createTicket({ title: 'Classified Roadmap Task', type: 'Feature', projectCode: 'Secret' });
    });

    it('returns canonical refreshedProjects across authorized cross-repo links and status updates, and supports esedre_snapshot projects[] filter', async () => {
      const cfg = {
        projectCode: 'Lab151',
        dataDir: hubRoot,
        projects: {
          Lab151: wsLab,
          Sleep: wsSleep,
          Conquest: wsConquest,
        },
        allowedProjects: ['Lab151', 'Sleep', 'Conquest'],
      };
      const raw = new FilesystemStorageAdapter(wsLab, cfg);
      const filtered = new SecurityFilter(raw, cfg);
      const multiServer = new EsedreMcpServer(filtered, { workspaceRoot: wsLab, config: cfg, projectCode: 'Lab151' });

      // 1. Cross-repo esedre_link_ticket refreshes both Lab151 and Sleep (not Conquest)
      const linkRes = await callRpc(multiServer, {
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: {
            sourceId: 'Lab151-1',
            relation: 'blocks',
            targetId: 'Sleep-1',
          },
        },
      });

      expect(linkRes.error).toBeUndefined();
      const linkBody = JSON.parse(linkRes.result.content[0].text);
      expect(linkBody.snapshotRefreshed).toBe(true);
      expect(linkBody.refreshedProjects).toEqual(['Lab151', 'Sleep']);
      expect(JSON.stringify(linkBody)).not.toContain(wsLab);
      expect(JSON.stringify(linkBody)).not.toContain(wsSleep);
      expect(fs.existsSync(path.join(wsLab, '.esedre', 'snapshot.json'))).toBe(true);
      expect(fs.existsSync(path.join(wsSleep, '.esedre', 'snapshot.json'))).toBe(true);
      expect(fs.existsSync(path.join(wsConquest, '.esedre', 'snapshot.json'))).toBe(false);

      const sleepSnapBefore = JSON.parse(fs.readFileSync(path.join(wsSleep, '.esedre', 'snapshot.json'), 'utf-8'));
      expect(sleepSnapBefore.tickets[0].isBlocked).toBe(true);

      // 2. Completing blocker Lab151-1 automatically refreshes linked Sleep snapshot (isBlocked -> false)
      const updateRes = await callRpc(multiServer, {
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId: 'Lab151-1',
            status: 'Completed',
          },
        },
      });
      expect(updateRes.error).toBeUndefined();
      const updateBody = JSON.parse(updateRes.result.content[0].text);
      expect(updateBody.snapshotRefreshed).toBe(true);
      expect(updateBody.refreshedProjects).toEqual(['Lab151', 'Sleep']);

      const sleepSnapAfter = JSON.parse(fs.readFileSync(path.join(wsSleep, '.esedre', 'snapshot.json'), 'utf-8'));
      expect(Boolean(sleepSnapAfter.tickets[0].isBlocked)).toBe(false);

      // 3. esedre_snapshot({ projects: ['sleep', 'lab151'] }) normalizes casing and skips Conquest
      fs.unlinkSync(path.join(wsLab, '.esedre', 'snapshot.json'));
      fs.unlinkSync(path.join(wsSleep, '.esedre', 'snapshot.json'));

      const snapRes = await callRpc(multiServer, {
        jsonrpc: '2.0',
        id: 103,
        method: 'tools/call',
        params: {
          name: 'esedre_snapshot',
          arguments: {
            projects: ['sleep', 'lab151'],
          },
        },
      });
      expect(snapRes.error).toBeUndefined();
      const snapBody = JSON.parse(snapRes.result.content[0].text);
      expect(snapBody.success).toBe(true);
      expect(snapBody.refreshedProjects).toEqual(['Sleep', 'Lab151']);
      expect(fs.existsSync(path.join(wsSleep, '.esedre', 'snapshot.json'))).toBe(true);
      expect(fs.existsSync(path.join(wsLab, '.esedre', 'snapshot.json'))).toBe(true);
      expect(fs.existsSync(path.join(wsConquest, '.esedre', 'snapshot.json'))).toBe(false);
    });

    it('strictly redacts restricted cross-project links from refreshedProjects and stderr, and atomically rejects unauthorized esedre_snapshot({ projects })', async () => {
      // Pre-seed a cross-project link between Lab151-1 and Secret-1 as an umbrella admin
      const adminCfg = {
        projectCode: 'Lab151',
        dataDir: hubRoot,
        projects: {
          Lab151: wsLab,
          Secret: wsSecret,
        },
        allowedProjects: ['*'],
      };
      const rawAdmin = new FilesystemStorageAdapter(wsLab, adminCfg);
      await rawAdmin.addTicketLink('Lab151-1', 'blocks', 'Secret-1');

      // Now mount a leaf-scoped MCP server restricted strictly to ['Lab151']
      const leafCfg = {
        projectCode: 'Lab151',
        dataDir: hubRoot,
        projects: {
          Lab151: wsLab,
          Secret: wsSecret,
        },
        allowedProjects: ['Lab151'],
      };
      const rawLeaf = new FilesystemStorageAdapter(wsLab, leafCfg);
      const filteredLeaf = new SecurityFilter(rawLeaf, leafCfg);
      const leafServer = new EsedreMcpServer(filteredLeaf, {
        workspaceRoot: wsLab,
        config: leafCfg,
        projectCode: 'Lab151',
      });

      const stderrChunks: string[] = [];
      const origStderrWrite = process.stderr.write.bind(process.stderr);
      (process.stderr as any).write = (chunk: any, ...rest: any[]) => {
        stderrChunks.push(String(chunk));
        return origStderrWrite(chunk, ...rest);
      };

      try {
        const updateRes = await callRpc(leafServer, {
          jsonrpc: '2.0',
          id: 201,
          method: 'tools/call',
          params: {
            name: 'esedre_update_ticket',
            arguments: {
              ticketId: 'Lab151-1',
              status: 'Completed',
            },
          },
        });

        expect(updateRes.error).toBeUndefined();
        const rawJson = JSON.stringify(updateRes);
        const body = JSON.parse(updateRes.result.content[0].text);
        expect(body.snapshotRefreshed).toBe(true);
        expect(body.refreshedProjects).toEqual(['Lab151']);
        expect(body.refreshedProjects).not.toContain('Secret');
        expect(body.links?.[0]?.targetTitle).toBe('[Restricted Project]');
        expect(rawJson).not.toContain('Classified Roadmap Task');
        expect(rawJson).not.toContain(wsSecret);
        expect(stderrChunks.join('')).not.toContain('Secret');
        expect(fs.existsSync(path.join(wsSecret, '.esedre', 'snapshot.json'))).toBe(false);
      } finally {
        (process.stderr as any).write = origStderrWrite;
      }

      // Remove Lab151 snapshot to verify atomic up-front rejection (zero partial writes)
      const labSnapPath = path.join(wsLab, '.esedre', 'snapshot.json');
      if (fs.existsSync(labSnapPath)) {
        fs.unlinkSync(labSnapPath);
      }

      const secretSnapRes = await callRpc(leafServer, {
        jsonrpc: '2.0',
        id: 202,
        method: 'tools/call',
        params: {
          name: 'esedre_snapshot',
          arguments: {
            projects: ['Lab151', 'Secret'],
          },
        },
      });
      expect(secretSnapRes.error).toBeDefined();
      expect(secretSnapRes.error.code).toBe(-32603);
      expect(secretSnapRes.error.message).toMatch(/Access Denied/i);
      expect(fs.existsSync(labSnapPath)).toBe(false);

      const ghostSnapRes = await callRpc(leafServer, {
        jsonrpc: '2.0',
        id: 203,
        method: 'tools/call',
        params: {
          name: 'esedre_snapshot',
          arguments: {
            projects: ['Lab151', 'Ghost99'],
          },
        },
      });
      expect(ghostSnapRes.error).toBeDefined();
      expect(ghostSnapRes.error.code).toBe(-32603);
      expect(ghostSnapRes.error.message).toMatch(/Access Denied/i);
      expect(fs.existsSync(labSnapPath)).toBe(false);

      // Esedre-155: Reject cross-project link/unlink/create/update targeting restricted Secret project atomically
      const secretMetaBefore = fs.readFileSync(
        path.join(hubRoot, 'projects', 'Secret', 'tickets', '1', 'meta.json'),
        'utf-8'
      );
      const linkSecretRes = await callRpc(leafServer, {
        jsonrpc: '2.0',
        id: 204,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: { sourceTicketId: 'Lab151-1', relation: 'relates-to', targetTicketId: 'Secret-1' },
        },
      });
      expect(linkSecretRes.error?.code).toBe(-32603);
      expect(linkSecretRes.error?.message).toMatch(/Access Denied/i);

      // Non-existent ticket in restricted project returns identical Access Denied (no existence oracle)
      const linkSecretMissingRes = await callRpc(leafServer, {
        jsonrpc: '2.0',
        id: 205,
        method: 'tools/call',
        params: {
          name: 'esedre_link_ticket',
          arguments: { sourceTicketId: 'Lab151-1', relation: 'relates-to', targetTicketId: 'Secret-9999' },
        },
      });
      expect(linkSecretMissingRes.error?.code).toBe(-32603);
      expect(linkSecretMissingRes.error?.message).toMatch(/Access Denied/i);

      // esedre_update_ticket with status + unauthorized link target rejects atomically without mutating status
      const updateWithSecretLinkRes = await callRpc(leafServer, {
        jsonrpc: '2.0',
        id: 206,
        method: 'tools/call',
        params: {
          name: 'esedre_update_ticket',
          arguments: {
            ticketId: 'Lab151-1',
            status: 'Planned',
            links: [{ relation: 'relates-to', targetTicketId: 'Secret-1' }],
          },
        },
      });
      expect(updateWithSecretLinkRes.error?.code).toBe(-32603);
      expect(updateWithSecretLinkRes.error?.message).toMatch(/Access Denied/i);
      const labAfterFailedUpdate = await filteredLeaf.getTicket('Lab151-1');
      expect(labAfterFailedUpdate?.meta.status).toBe('Completed');

      const secretMetaAfter = fs.readFileSync(
        path.join(hubRoot, 'projects', 'Secret', 'tickets', '1', 'meta.json'),
        'utf-8'
      );
      expect(secretMetaAfter).toBe(secretMetaBefore);
    });
  });
});
