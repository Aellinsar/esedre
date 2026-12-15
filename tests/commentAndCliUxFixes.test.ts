import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { FilesystemStorageAdapter } from '../src/storage/filesystem.js';
import { HttpStorageAdapter } from '../src/storage/http.js';
import { SecurityFilter } from '../src/securityFilter.js';
import { EsedreMcpServer } from '../src/mcp/server.js';
import { createApiHandler } from '../src/server/apiServer.js';
import { normalizeEscapedMultiline } from '../src/utils/formatter.js';
import { EsedreAuthorizationError } from '../src/config.js';

describe('Comment Lifecycle, Escaped Newline Fix, CLI UX & Legacy Inline Comments (Esedre-129 & Esedre-130)', () => {
  let tempRoot: string;
  let hubDir: string;
  let globalDir: string;
  let prevGlobalEnv: string | undefined;
  let storage: FilesystemStorageAdapter;

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-129-130-'));
    hubDir = path.join(tempRoot, 'hub');
    globalDir = path.join(tempRoot, 'global');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.mkdirSync(globalDir, { recursive: true });
    prevGlobalEnv = process.env.ESEDRE_GLOBAL_DIR;
    process.env.ESEDRE_GLOBAL_DIR = globalDir;

    storage = new FilesystemStorageAdapter(tempRoot, {
      dataDir: hubDir,
      projectCode: 'Core',
      allowedProjects: ['*'],
    });

    await storage.registerProject({ code: 'Core', name: 'Core Engine', hub: hubDir });
    await storage.registerProject({ code: 'Secret', name: 'Secret Ops', hub: hubDir });
  });

  afterEach(() => {
    storage.closeWatchers();
    if (prevGlobalEnv === undefined) {
      delete process.env.ESEDRE_GLOBAL_DIR;
    } else {
      process.env.ESEDRE_GLOBAL_DIR = prevGlobalEnv;
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  });

  it('normalizes double-escaped \\n in single-line MCP/storage text while preserving backtick code spans and Windows paths', async () => {
    // 1. Plain single-line string with double-escaped \n
    const normalizedPlain = normalizeEscapedMultiline(
      'Verified fix:\\n1. First check\\n2. Second check\\n\\nAll tests pass.'
    );
    expect(normalizedPlain).toBe(
      'Verified fix:\n1. First check\n2. Second check\n\nAll tests pass.'
    );

    // 2. Preserves literal \n inside inline backtick code spans
    const withCodeSpan = normalizeEscapedMultiline(
      "Checked `str.replace(/\\r\\n/g, '\\n')` helper.\\n- Verified output"
    );
    expect(withCodeSpan).toBe(
      "Checked `str.replace(/\\r\\n/g, '\\n')` helper.\n- Verified output"
    );

    // 3. Preserves Windows backslash paths while still splitting structural markdown boundaries
    const withWinPath = normalizeEscapedMultiline(
      'Updated file at C:\\new_folder\\notes\\index.ts.\\n- Verified .\\new_script.ps1'
    );
    expect(withWinPath).toBe(
      'Updated file at C:\\new_folder\\notes\\index.ts.\n- Verified .\\new_script.ps1'
    );

    // 4. Leaves strings that ALREADY contain real \n completely untouched
    const realMultiline = 'Line 1\nLiteral \\n in prose on line 2';
    expect(normalizeEscapedMultiline(realMultiline)).toBe(realMultiline);

    // 5. End-to-end via MCP esedre_add_comment
    await storage.createTicket({ title: 'Newline Comment Ticket', projectCode: 'Core' });
    const mcp = new EsedreMcpServer(new SecurityFilter(storage, { projectCode: 'Core', allowedProjects: ['Core'] }), {
      workspaceRoot: tempRoot,
      projectCode: 'Core',
    });

    const addResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'esedre_add_comment',
        arguments: {
          ticketId: 'Core-1',
          text: 'Summary line:\\n- Bullet A\\n- Bullet B',
          author: 'Antigravity',
        },
      },
    });
    expect(addResp?.error).toBeUndefined();
    const added = JSON.parse(addResp!.result.content[0].text);
    expect(added.text).toBe('Summary line:\n- Bullet A\n- Bullet B');
  });

  it('supports updateComment and deleteComment across FilesystemStorageAdapter, SecurityFilter, HttpStorageAdapter, and MCP', async () => {
    await storage.createTicket({ title: 'Comment Lifecycle', projectCode: 'Core' });
    await storage.createTicket({ title: 'Classified Ticket', projectCode: 'Secret' });
    const secretCmt = await storage.addComment('Secret-1', { author: 'Ops', text: 'Top secret' });

    const c1 = await storage.addComment('Core-1', { author: 'Dev', text: 'Initial draft comment' });
    const c2 = await storage.addComment('Core-1', { author: 'Dev', text: 'Temporary comment to delete' });

    // SecurityFilter blocks unauthorized updateComment & deleteComment
    const scoped = new SecurityFilter(storage, { projectCode: 'Core', allowedProjects: ['Core'] });
    await expect(
      scoped.updateComment('Secret-1', secretCmt.id, 'Tamper')
    ).rejects.toBeInstanceOf(EsedreAuthorizationError);
    await expect(
      scoped.deleteComment('Secret-1', secretCmt.id)
    ).rejects.toBeInstanceOf(EsedreAuthorizationError);

    // MCP esedre_update_comment & esedre_delete_comment
    const mcp = new EsedreMcpServer(scoped, { workspaceRoot: tempRoot, projectCode: 'Core' });
    const updResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'esedre_update_comment',
        arguments: {
          ticketId: 'Core-1',
          commentId: c1.id,
          text: 'Edited line 1\\nEdited line 2',
        },
      },
    });
    expect(updResp?.error).toBeUndefined();
    const updPayload = JSON.parse(updResp!.result.content[0].text);
    expect(updPayload.success).toBe(true);
    expect(updPayload.text).toBe('Edited line 1\nEdited line 2');
    expect(updPayload.editedAt).toBeDefined();

    const delResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'esedre_delete_comment',
        arguments: {
          ticketId: 'Core-1',
          commentId: c2.id,
        },
      },
    });
    expect(delResp?.error).toBeUndefined();
    const delPayload = JSON.parse(delResp!.result.content[0].text);
    expect(delPayload.deleted).toBe(true);

    // Verify over HttpStorageAdapter + REST API
    const handler = createApiHandler(storage, tempRoot);
    const server = http.createServer(async (req, res) => {
      await handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;

    try {
      const httpClient = new HttpStorageAdapter({
        host: `http://127.0.0.1:${port}`,
        workspaceRoot: tempRoot,
        config: { projectCode: 'Core', allowedProjects: ['Core'] },
      });
      const c3 = await httpClient.addComment('Core-1', { author: 'Remote', text: 'Via HTTP' });
      const editedHttp = await httpClient.updateComment('Core-1', c3.id, 'Updated via HTTP');
      expect(editedHttp.text).toBe('Updated via HTTP');
      expect(editedHttp.editedAt).toBeDefined();

      const deletedHttp = await httpClient.deleteComment('Core-1', c3.id);
      expect(deletedHttp.deleted).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const finalTicket = await storage.getTicket('Core-1');
    expect(finalTicket!.comments).toHaveLength(1);
    expect(finalTicket!.comments![0].id).toBe(c1.id);
    expect(finalTicket!.comments![0].text).toBe('Edited line 1\nEdited line 2');
  });

  it('reads legacy inline_comments.json (underscore) and migrates cleanly to inline-comments.json on save and move', async () => {
    await storage.createTicket({ title: 'Legacy Inlines Ticket', projectCode: 'Core' });
    const ticketDir = path.join(hubDir, 'projects', 'Core', 'tickets', '1');
    const legacyPath = path.join(ticketDir, 'inline_comments.json');
    fs.writeFileSync(
      legacyPath,
      JSON.stringify(
        [
          {
            id: 'legacy-ic-1',
            timestamp: '2026-01-01T00:00:00.000Z',
            author: 'Matt',
            selectedText: 'initial spec',
            comment: 'Pre-extraction underscore inline comment',
          },
        ],
        null,
        2
      ) + '\n',
      'utf-8'
    );
    storage.invalidateTicketCache(ticketDir);

    const readTicket = await storage.getTicket('Core-1');
    expect(readTicket!.inlineComments).toHaveLength(1);
    expect(readTicket!.inlineComments![0].comment).toBe('Pre-extraction underscore inline comment');

    const viaGetter = await storage.getInlineComments('Core-1');
    expect(viaGetter).toHaveLength(1);

    // Saving a new inline comment merges the legacy entry into canonical inline-comments.json and removes inline_comments.json
    const saved = await storage.saveInlineComment('Core-1', 'new quote', 'Second inline note', 'Matt');
    expect(saved).toHaveLength(2);
    expect(fs.existsSync(legacyPath)).toBe(false);
    expect(fs.existsSync(path.join(ticketDir, 'inline-comments.json'))).toBe(true);
  });

  it('deduplicates CLI Access Denied prefix, supports ese comment edit|delete, ese update --comment/--link, and compacts CLI update/link --json', async () => {
    fs.writeFileSync(
      path.join(tempRoot, 'esedre.json'),
      JSON.stringify({ dataDir: hubDir, projectCode: 'Core', allowedProjects: ['Core'] }),
      'utf-8'
    );

    await storage.createTicket({
      title: 'Primary CLI Ticket',
      projectCode: 'Core',
      plan: '# Long Plan\n\n' + 'Step detail line\n'.repeat(50),
    });
    await storage.createTicket({
      title: 'Target Link Ticket',
      projectCode: 'Core',
      plan: '# Secondary Plan\n\n' + 'More plan lines\n'.repeat(50),
    });
    await storage.createTicket({
      title: 'Unauthorized Secret Ticket',
      projectCode: 'Secret',
    });

    const cliBundle = path.resolve('dist', 'esedre.mjs');
    const run = (args: string[]) =>
      execFileSync(process.execPath, [cliBundle, ...args], {
        cwd: tempRoot,
        encoding: 'utf-8',
        env: { ...process.env, ESEDRE_GLOBAL_DIR: globalDir, NO_COLOR: '1' },
      }).trim();

    // 1. Access Denied stderr has single prefix (never "Access Denied: Access Denied:")
    const deniedProc = spawnSync(process.execPath, [cliBundle, 'get', 'Secret-1'], {
      cwd: tempRoot,
      encoding: 'utf-8',
      env: { ...process.env, ESEDRE_GLOBAL_DIR: globalDir, NO_COLOR: '1' },
    });
    expect(deniedProc.status).toBe(1);
    expect(deniedProc.stderr).toContain("Access Denied: Project 'Secret'");
    expect(deniedProc.stderr).not.toContain('Access Denied: Access Denied:');

    // 2. ese update with --comment and --link in one call + compact --json default
    const updJson = JSON.parse(
      run([
        'update',
        'Core-1',
        '--status',
        'In Development',
        '--comment',
        'Started work and linked Core-2',
        '--link',
        'blocks:Core-2',
        '--json',
      ])
    );
    expect(updJson.meta.status).toBe('In Development');
    expect(updJson.hasPlan).toBe(true);
    expect(updJson.planMarkdown).toBeUndefined();
    expect(updJson.links).toHaveLength(1);
    expect(updJson.links[0].relation).toBe('blocks');
    expect(updJson.links[0].targetKey).toBe('Core-2');
    expect(updJson.comments).toHaveLength(1);
    const createdCommentId = updJson.comments[0].id;

    // --include-content expands planMarkdown on ese update --json
    const updExpanded = JSON.parse(
      run(['update', 'Core-1', '--priority', 'High', '--include-content', '--json'])
    );
    expect(updExpanded.planMarkdown).toContain('# Long Plan');

    // 3. ese comment edit & ese comment delete
    const editedCmt = JSON.parse(
      run(['comment', 'edit', 'Core-1', createdCommentId, 'Edited CLI comment text', '--json'])
    );
    expect(editedCmt.text).toBe('Edited CLI comment text');
    expect(editedCmt.editedAt).toBeDefined();

    const deletedCmt = JSON.parse(run(['comment', 'delete', 'Core-1', createdCommentId, '--json']));
    expect(deletedCmt.deleted).toBe(true);

    // 4. ese link --json and ese unlink --json emit compact ticket objects by default
    const unlinkJson = JSON.parse(run(['unlink', 'Core-1', 'Core-2', '--json']));
    expect(unlinkJson.source.hasPlan).toBe(true);
    expect(unlinkJson.source.planMarkdown).toBeUndefined();
    expect(unlinkJson.target.planMarkdown).toBeUndefined();

    const linkJson = JSON.parse(run(['link', 'Core-1', 'relates-to', 'Core-2', '--json']));
    expect(linkJson.source.links).toHaveLength(1);
    expect(linkJson.source.planMarkdown).toBeUndefined();
    expect(linkJson.target.planMarkdown).toBeUndefined();

    // 5. ese create --status Completed --comment "..." lands atomically at revision 1
    const retroCreated = JSON.parse(
      run([
        'create',
        '--title',
        'Retro CLI Ticket',
        '--project',
        'Core',
        '--status',
        'Completed',
        '--comment',
        'Retro verification note',
        '--json',
      ])
    );
    expect(retroCreated.meta.status).toBe('Completed');
    expect(retroCreated.meta.completedAt).toBeDefined();
    expect(retroCreated.meta.revision).toBe(1);
    expect(retroCreated.comments).toHaveLength(1);
    expect(retroCreated.comments[0].text).toBe('Retro verification note');
  });
});
