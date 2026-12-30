import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { FilesystemStorageAdapter } from '../src/storage/filesystem.js';
import { HttpStorageAdapter } from '../src/storage/http.js';
import { SecurityFilter } from '../src/securityFilter.js';
import { EsedreMcpServer } from '../src/mcp/server.js';
import { evaluateAntigravityPreToolHook } from '../src/mcp/antigravityHook.js';
import { createApiHandler } from '../src/server/apiServer.js';
import { formatSyncCommitMessage } from '../src/sync/commitMessage.js';
import { parseCliArgs } from '../src/utils/cliArgs.js';
import { EsedreAuthorizationError } from '../src/config.js';
import { EsedreConflictError, EsedreLeaseConflictError } from '../src/types.js';

describe('Move Tickets Between Projects (Esedre-123)', () => {
  let tempRoot: string;
  let hubDir: string;
  let globalDir: string;
  let prevGlobalEnv: string | undefined;
  let storage: FilesystemStorageAdapter;

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-move-ticket-'));
    hubDir = path.join(tempRoot, 'hub');
    globalDir = path.join(tempRoot, 'global');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.mkdirSync(globalDir, { recursive: true });
    prevGlobalEnv = process.env.ESEDRE_GLOBAL_DIR;
    process.env.ESEDRE_GLOBAL_DIR = globalDir;

    storage = new FilesystemStorageAdapter(tempRoot, {
      dataDir: hubDir,
      projectCode: 'Lab151',
      allowedProjects: ['*'],
    });

    await storage.registerProject({ code: 'Lab151', name: 'Lab 151 Portfolio', hub: hubDir });
    await storage.registerProject({ code: 'Sleep', name: 'Pokemon Sleep Lab', hub: hubDir });
    await storage.registerProject({ code: 'Core', name: 'Core Engine', hub: hubDir });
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

  it('clones all artifacts (detail, plan, comments, answers, inline-comments, attachments) and marks original Rejected with relates-to link', async () => {
    const existingSleep = await storage.createTicket({
      title: 'Existing Sleep Ticket',
      projectCode: 'Sleep',
      type: 'Feature',
    });
    expect(existingSleep.meta.id).toBe(1);

    const created = await storage.createTicket({
      title: 'Migrate meal prep solver',
      projectCode: 'Lab151',
      type: 'Feature',
      priority: 'High',
      complexity: 'High',
      estimatedEffort: '4.0 - 6.0 hours',
      featureFlag: 'ENABLE_SOLVER_V2',
      detail: `### Summary
Solver core with screenshot ![chart](/api/planning/attachment?ticketId=Lab151-1&file=chart.png).

### Feature Breakdown
1. Build ingredient matrix

### Open Questions & Decisions
- Should flex slots allow berries?`,
      plan: '# Implementation Plan\n\n1. Step one with /api/planning/attachment?ticketId=Lab151-1&file=chart.png\n',
    });

    await storage.addComment('Lab151-1', {
      author: 'Matt',
      text: 'Attached repro screenshot /api/planning/attachment?ticketId=Lab151-1&file=chart.png',
    });
    await storage.saveAnswer('Lab151-1', 0, 'Yes, allow berry flex slots.');
    await storage.saveInlineComment('Lab151-1', 'ingredient matrix', 'Keep sparse representation', 'Matt');
    await storage.saveAttachment('Lab151-1', 'chart.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const res = await storage.moveTickets({
      ticketIds: ['Lab151-1'],
      targetProject: 'Sleep',
      linkOriginal: true,
      author: 'Matt',
    });

    expect(res.success).toBe(true);
    expect(res.targetProject).toBe('Sleep');
    expect(res.moved).toHaveLength(1);

    const moved = res.moved[0];
    expect(moved.fromKey).toBe('Lab151-1');
    expect(moved.toKey).toBe('Sleep-2');
    expect(moved.toId).toBe(2);
    expect(moved.linkedOriginal).toBe(true);

    // Original ticket remains on disk, marked Rejected, linked via relates-to
    const origAfter = await storage.getTicket('Lab151-1');
    expect(origAfter).not.toBeNull();
    expect(origAfter!.meta.status).toBe('Rejected');
    expect(origAfter!.meta.isActivePlanning).toBe(false);
    expect(origAfter!.links?.map((l) => `${l.relation}:${l.targetKey}`)).toEqual([
      'relates-to:Sleep-2',
    ]);
    expect(origAfter!.comments?.at(-1)?.text).toBe('Moved to Sleep-2.');
    // Historical artifacts remain preserved on disk for the Rejected original
    expect(await storage.getPlan('Lab151-1')).toContain('# Implementation Plan');

    // Target ticket has cloned metadata, rewritten header & attachment URLs, plan, answers, inline comments, and binary attachment
    const targetAfter = await storage.getTicket('Sleep-2');
    expect(targetAfter).not.toBeNull();
    expect(targetAfter!.meta.id).toBe(2);
    expect(targetAfter!.meta.project).toBe('Sleep');
    expect(targetAfter!.meta.status).toBe('Planned');
    expect(targetAfter!.meta.priority).toBe('High');
    expect(targetAfter!.meta.featureFlag).toBe('ENABLE_SOLVER_V2');
    expect(targetAfter!.detail?.raw).toContain('# Ticket #2: Migrate meal prep solver');
    expect(targetAfter!.detail?.raw).toContain('ticketId=Sleep-2&file=chart.png');
    expect(targetAfter!.planMarkdown).toContain('ticketId=Sleep-2&file=chart.png');
    expect(targetAfter!.answers).toEqual({ '0': 'Yes, allow berry flex slots.' });
    expect(targetAfter!.inlineComments).toHaveLength(1);
    expect(targetAfter!.inlineComments?.[0].selectedText).toBe('ingredient matrix');
    expect(targetAfter!.comments).toHaveLength(2);
    expect(targetAfter!.comments?.[0].text).toContain('ticketId=Sleep-2&file=chart.png');
    expect(targetAfter!.comments?.[1].text).toBe('Moved from Lab151-1.');
    expect(targetAfter!.links?.map((l) => `${l.relation}:${l.targetKey}`)).toEqual([
      'relates-to:Lab151-1',
    ]);

    const copiedAttachmentPath = storage.getAttachmentPath('Sleep-2', 'chart.png');
    expect(copiedAttachmentPath).not.toBeNull();
    expect(fs.existsSync(copiedAttachmentPath!)).toBe(true);
    expect(fs.readFileSync(copiedAttachmentPath!)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it('supports linkOriginal: false (--no-link) leaving zero cross-project links or target mentions on original', async () => {
    await storage.createTicket({
      title: 'Isolated ticket move',
      projectCode: 'Lab151',
      type: 'Tools',
    });

    const res = await storage.moveTickets({
      ticketIds: ['Lab151-1'],
      targetProject: 'Sleep',
      linkOriginal: false,
      author: 'Matt',
    });

    expect(res.moved[0].linkedOriginal).toBe(false);
    expect(res.moved[0].toKey).toBe('Sleep-1');

    const orig = await storage.getTicket('Lab151-1');
    expect(orig!.meta.status).toBe('Rejected');
    expect(orig!.links || []).toHaveLength(0);
    expect(orig!.meta.links).toBeUndefined();
    expect(orig!.comments?.map((c) => c.text)).toEqual(['Closed after moving ticket.']);
    expect(JSON.stringify(orig)).not.toContain('Sleep');

    const target = await storage.getTicket('Sleep-1');
    expect(target!.links || []).toHaveLength(0);
    expect(target!.comments || []).toHaveLength(0);
    expect(JSON.stringify(target!.meta)).not.toContain('Lab151');
  });

  it('migrates third-party blocker links so downstream tickets are never stuck blocked by Rejected originals, and rewrites intra-batch links', async () => {
    await storage.createTicket({ title: 'Upstream Blocker', projectCode: 'Lab151' });
    await storage.createTicket({ title: 'Downstream Consumer', projectCode: 'Core' });
    await storage.addTicketLink('Lab151-1', 'blocks', 'Core-1');

    const beforeMove = await storage.getTicket('Core-1');
    expect(beforeMove!.isBlocked).toBe(true);

    await storage.moveTickets({
      ticketIds: ['Lab151-1'],
      targetProject: 'Sleep',
      linkOriginal: true,
    });

    // Rejected original no longer blocks Core-1
    const orig = await storage.getTicket('Lab151-1');
    expect(orig!.meta.status).toBe('Rejected');
    expect(orig!.links?.map((l) => `${l.relation}:${l.targetKey}`)).toEqual(['relates-to:Sleep-1']);

    // Core-1 now points to Sleep-1 and remains blocked until Sleep-1 completes
    const coreDuring = await storage.getTicket('Core-1');
    expect(coreDuring!.isBlocked).toBe(true);
    expect(coreDuring!.links?.map((l) => `${l.relation}:${l.targetKey}`)).toEqual([
      'blocked-by:Sleep-1',
    ]);

    // Completing Sleep-1 unblocks Core-1 cleanly
    await storage.updateTicket('Sleep-1', { status: 'Completed' });
    const coreAfterComplete = await storage.getTicket('Core-1');
    expect(coreAfterComplete!.isBlocked).toBe(false);

    // Intra-batch move of 2 linked tickets rewrites links between them to new Sleep IDs
    await storage.createTicket({ title: 'Batch Parent', projectCode: 'Lab151' }); // Lab151-2
    await storage.createTicket({ title: 'Batch Child', projectCode: 'Lab151' }); // Lab151-3
    await storage.addTicketLink('Lab151-2', 'parent-of', 'Lab151-3');

    const batchRes = await storage.moveTickets({
      ticketIds: ['Lab151-2', 'Lab151-3'],
      targetProject: 'Sleep',
      linkOriginal: false,
    });
    expect(batchRes.moved.map((m) => m.toKey)).toEqual(['Sleep-2', 'Sleep-3']);

    const newParent = await storage.getTicket('Sleep-2');
    const newChild = await storage.getTicket('Sleep-3');
    expect(newParent!.links?.map((l) => `${l.relation}:${l.targetKey}`)).toEqual([
      'parent-of:Sleep-3',
    ]);
    expect(newChild!.links?.map((l) => `${l.relation}:${l.targetKey}`)).toEqual([
      'child-of:Sleep-2',
    ]);
  });

  it('auto-unlinks Rejected originals from source milestones and supports clone (idempotent), select, keep, and clear modes', async () => {
    await storage.createMilestone({
      projectCode: 'Lab151',
      title: 'Q2 Launch',
      description: 'Spring milestone',
      status: 'Active',
      featureFlag: 'UMBRELLA_Q2',
      targetDate: '2027-05-01',
    });
    await storage.createMilestone({
      projectCode: 'Sleep',
      title: 'Existing Sleep Sprint',
      status: 'Active',
      featureFlag: 'SLEEP_SPRINT_FLAG',
    });

    // Ticket 1 & 2 for testing idempotent batch clone
    await storage.createTicket({
      title: 'Clone MS Ticket A',
      projectCode: 'Lab151',
      milestone: 'Q2 Launch',
    });
    await storage.createTicket({
      title: 'Clone MS Ticket B',
      projectCode: 'Lab151',
      milestone: 'Q2 Launch',
      featureFlag: 'CUSTOM_TICKET_FLAG',
    });
    // Ticket 3 for select
    await storage.createTicket({
      title: 'Select MS Ticket',
      projectCode: 'Lab151',
      milestone: 'Q2 Launch',
    });
    // Ticket 4 for keep
    await storage.createTicket({
      title: 'Keep MS Ticket',
      projectCode: 'Lab151',
      milestone: 'Q2 Launch',
    });
    // Ticket 5 for default clear + warning
    await storage.createTicket({
      title: 'Default Clear MS Ticket',
      projectCode: 'Lab151',
      milestone: 'Q2 Launch',
    });

    // 1. Clone mode across 2 tickets only creates ONE milestone in Sleep
    const cloneRes = await storage.moveTickets({
      ticketIds: ['Lab151-1', 'Lab151-2'],
      targetProject: 'Sleep',
      milestoneMode: 'clone',
    });
    expect(cloneRes.clonedMilestones).toHaveLength(1);
    expect(cloneRes.clonedMilestones[0].project).toBe('Sleep');
    expect(cloneRes.clonedMilestones[0].title).toBe('Q2 Launch');
    expect(cloneRes.clonedMilestones[0].featureFlag).toBe('UMBRELLA_Q2');

    // Original Lab151-1 & Lab151-2 are unlinked from milestone and inherited flag cleared
    const orig1 = await storage.getTicket('Lab151-1');
    expect(orig1!.meta.status).toBe('Rejected');
    expect(orig1!.meta.milestone).toBeUndefined();
    expect(orig1!.meta.inheritedFeatureFlag).toBeUndefined();
    expect(orig1!.meta.featureFlag).toBeUndefined();
    expect(orig1!.detail?.raw).not.toContain('**Milestone**:');

    const orig2 = await storage.getTicket('Lab151-2');
    expect(orig2!.meta.milestone).toBeUndefined();
    // Explicit non-inherited featureFlag is preserved on original
    expect(orig2!.meta.featureFlag).toBe('CUSTOM_TICKET_FLAG');

    const sleep1 = await storage.getTicket('Sleep-1');
    expect(sleep1!.meta.milestone).toBe('Q2 Launch');
    expect(sleep1!.meta.inheritedFeatureFlag).toBe('UMBRELLA_Q2');
    expect(sleep1!.meta.featureFlag).toBe('UMBRELLA_Q2');

    const sleep2 = await storage.getTicket('Sleep-2');
    expect(sleep2!.meta.milestone).toBe('Q2 Launch');
    expect(sleep2!.meta.featureFlag).toBe('CUSTOM_TICKET_FLAG');

    // 2. Select mode assigns existing Sleep milestone and inherits its umbrella flag
    await storage.moveTickets({
      ticketIds: ['Lab151-3'],
      targetProject: 'Sleep',
      milestoneMode: 'select',
      milestone: 'Existing Sleep Sprint',
    });
    const sleep3 = await storage.getTicket('Sleep-3');
    expect(sleep3!.meta.milestone).toBe('Existing Sleep Sprint');
    expect(sleep3!.meta.inheritedFeatureFlag).toBe('SLEEP_SPRINT_FLAG');

    // 3. Keep mode preserves cross-project Lab151:Q2 Launch
    await storage.moveTickets({
      ticketIds: ['Lab151-4'],
      targetProject: 'Sleep',
      milestoneMode: 'keep',
    });
    const sleep4 = await storage.getTicket('Sleep-4');
    expect(sleep4!.meta.milestone).toBe('Lab151:Q2 Launch');
    expect(sleep4!.meta.inheritedFeatureFlag).toBe('UMBRELLA_Q2');

    // 4. Omitted milestoneMode defaults to clear and emits warning
    const clearRes = await storage.moveTickets({
      ticketIds: ['Lab151-5'],
      targetProject: 'Sleep',
    });
    expect(clearRes.warnings).toHaveLength(1);
    expect(clearRes.warnings[0]).toContain('unlinked from milestone "Q2 Launch"');
    const sleep5 = await storage.getTicket('Sleep-5');
    expect(sleep5!.meta.milestone).toBeUndefined();
  });

  it('enforces OCC lastHash, active lease ownership, and Rejected re-move guards unless force is true', async () => {
    const t = await storage.createTicket({ title: 'Leased Ticket', projectCode: 'Lab151' });

    // Stale OCC hash throws EsedreConflictError
    await expect(
      storage.moveTickets({
        ticketIds: ['Lab151-1'],
        targetProject: 'Sleep',
        lastHash: '0000000000000000000000000000000000000000',
      })
    ).rejects.toBeInstanceOf(EsedreConflictError);

    // Active lease held by worker-A blocks worker-B
    await storage.claimTicket({
      ticketId: 'Lab151-1',
      holder: 'worker-A',
    });

    await expect(
      storage.moveTickets({
        ticketIds: ['Lab151-1'],
        targetProject: 'Sleep',
        holder: 'worker-B',
      })
    ).rejects.toBeInstanceOf(EsedreLeaseConflictError);

    // Same holder (worker-A) succeeds and releases lease on Rejected original; preClaimSha1 OCC continuity works
    const moveRes = await storage.moveTickets({
      ticketIds: ['Lab151-1'],
      targetProject: 'Sleep',
      holder: 'worker-A',
      lastHash: t.sha1,
    });
    expect(moveRes.moved[0].toKey).toBe('Sleep-1');
    expect(await storage.getTicketLease('Lab151-1')).toBeNull();
    // Target stays In Development (since claim transitioned it), without copying ephemeral lease
    const movedTarget = await storage.getTicket('Sleep-1');
    expect(movedTarget!.meta.status).toBe('In Development');
    expect(await storage.getTicketLease('Sleep-1')).toBeNull();

    // Attempting to re-move already Rejected Lab151-1 fails without force, succeeds as Planned with force
    await expect(
      storage.moveTickets({
        ticketIds: ['Lab151-1'],
        targetProject: 'Core',
      })
    ).rejects.toThrow(/already Rejected/);

    const forcedReMove = await storage.moveTickets({
      ticketIds: ['Lab151-1'],
      targetProject: 'Core',
      force: true,
    });
    expect(forcedReMove.moved[0].toKey).toBe('Core-1');
    const core1 = await storage.getTicket('Core-1');
    expect(core1!.meta.status).toBe('Planned');
  });

  it('enforces SecurityFilter and Antigravity PreToolUse hook isolation on both source and destination projects', async () => {
    await storage.createTicket({ title: 'Lab Ticket', projectCode: 'Lab151' });
    await storage.createTicket({ title: 'Core Secret', projectCode: 'Core' });

    const scopedLabOnly = new SecurityFilter(storage, {
      projectCode: 'Lab151',
      allowedProjects: ['Lab151'],
    });

    // Source authorized, target unauthorized -> denied
    await expect(
      scopedLabOnly.moveTickets({
        ticketIds: ['Lab151-1'],
        targetProject: 'Sleep',
      })
    ).rejects.toBeInstanceOf(EsedreAuthorizationError);

    // Target authorized, source unauthorized -> denied
    await expect(
      scopedLabOnly.moveTickets({
        ticketIds: ['Core-1'],
        targetProject: 'Lab151',
      })
    ).rejects.toBeInstanceOf(EsedreAuthorizationError);

    // Both authorized -> allowed, and external unauthorized links are redacted
    await storage.addTicketLink('Lab151-1', 'relates-to', 'Core-1');
    const scopedPair = new SecurityFilter(storage, {
      projectCode: 'Lab151',
      allowedProjects: ['Lab151', 'Sleep'],
    });
    const ok = await scopedPair.moveTickets({
      ticketIds: ['Lab151-1'],
      targetProject: 'Sleep',
    });
    expect(ok.moved[0].toKey).toBe('Sleep-1');
    const coreLink = ok.moved[0].targetTicket.links?.find((l) => l.targetKey === 'Core-1');
    expect(coreLink?.targetTitle).toBe('[Restricted Project]');

    // Antigravity PreToolUse hook checks targetProject and ticketIds[]
    const wsDir = path.join(tempRoot, 'scoped-ws');
    fs.mkdirSync(path.join(wsDir, '.esedre'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, '.esedre', 'esedre.json'),
      JSON.stringify({ projectCode: 'Lab151', allowedProjects: ['Lab151'] }),
      'utf-8'
    );

    const denyTarget = evaluateAntigravityPreToolHook(
      {
        workspacePaths: [wsDir],
        toolCall: {
          name: 'esedre_move_ticket',
          args: { ticketId: 'Lab151-1', targetProject: 'Sleep' },
        },
      },
      { persistContext: false, globalDir }
    );
    expect(denyTarget.decision).toBe('deny');

    const denyBatchSource = evaluateAntigravityPreToolHook(
      {
        workspacePaths: [wsDir],
        toolCall: {
          name: 'esedre_move_ticket',
          args: { ticketIds: ['Core-1'], targetProject: 'Lab151' },
        },
      },
      { persistContext: false, globalDir }
    );
    expect(denyBatchSource.decision).toBe('deny');
  });

  it('works end-to-end over HttpStorageAdapter + REST API and MCP esedre_move_ticket with dual snapshot refresh', async () => {
    const labRepo = path.join(tempRoot, 'repo-lab');
    const sleepRepo = path.join(tempRoot, 'repo-sleep');
    fs.mkdirSync(path.join(labRepo, '.esedre'), { recursive: true });
    fs.mkdirSync(path.join(sleepRepo, '.esedre'), { recursive: true });
    fs.writeFileSync(
      path.join(labRepo, '.esedre', 'esedre.json'),
      JSON.stringify({ projectCode: 'Lab151', allowedProjects: ['Lab151', 'Sleep'] }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(sleepRepo, '.esedre', 'esedre.json'),
      JSON.stringify({ projectCode: 'Sleep', allowedProjects: ['Sleep'] }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(globalDir, 'config.json'),
      JSON.stringify({
        dataDir: [hubDir],
        projects: { Lab151: labRepo, Sleep: sleepRepo },
      }),
      'utf-8'
    );

    await storage.createTicket({ title: 'HTTP Move Ticket', projectCode: 'Lab151' });
    await storage.createTicket({ title: 'MCP Move Ticket', projectCode: 'Lab151' });

    const handler = createApiHandler(storage, tempRoot);
    const server = http.createServer(async (req, res) => {
      await handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;

    try {
      const httpClient = new HttpStorageAdapter({
        host: `http://127.0.0.1:${port}`,
        workspaceRoot: labRepo,
        config: { projectCode: 'Lab151', allowedProjects: ['Lab151', 'Sleep'] },
      });

      const httpRes = await httpClient.moveTickets({
        ticketIds: [1],
        targetProject: 'Sleep',
        linkOriginal: true,
      });
      expect(httpRes.moved[0].fromKey).toBe('Lab151-1');
      expect(httpRes.moved[0].toKey).toBe('Sleep-1');

      const restrictedHttpClient = new HttpStorageAdapter({
        host: `http://127.0.0.1:${port}`,
        workspaceRoot: labRepo,
        config: { projectCode: 'Lab151', allowedProjects: ['Lab151'] },
      });
      await expect(
        restrictedHttpClient.moveTickets({
          ticketIds: [2],
          targetProject: 'Sleep',
        })
      ).rejects.toBeInstanceOf(EsedreAuthorizationError);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // MCP esedre_move_ticket refreshes BOTH Lab151 and Sleep workspace snapshots
    const mcp = new EsedreMcpServer(
      new SecurityFilter(storage, { projectCode: 'Lab151', allowedProjects: ['Lab151', 'Sleep'] }),
      {
        workspaceRoot: labRepo,
        projectCode: 'Lab151',
        config: { projectCode: 'Lab151', allowedProjects: ['Lab151', 'Sleep'] },
      }
    );

    const toolsResp = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const toolNames = toolsResp!.result.tools.map((t: any) => t.name);
    expect(toolNames).toContain('esedre_move_ticket');

    const moveResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'esedre_move_ticket',
        arguments: {
          ticketId: 'Lab151-2',
          targetProject: 'Sleep',
          linkOriginal: true,
        },
      },
    });
    expect(moveResp?.error).toBeUndefined();
    const payload = JSON.parse(moveResp!.result.content[0].text);
    expect(payload.success).toBe(true);
    expect(payload.moved[0].toKey).toBe('Sleep-2');
    expect(payload.snapshotRefreshed).toBe(true);

    const labSnap = JSON.parse(fs.readFileSync(path.join(labRepo, '.esedre', 'snapshot.json'), 'utf-8'));
    const sleepSnap = JSON.parse(fs.readFileSync(path.join(sleepRepo, '.esedre', 'snapshot.json'), 'utf-8'));
    expect(labSnap.tickets.find((t: any) => t.id === 2)?.status).toBe('Rejected');
    expect(sleepSnap.tickets.find((t: any) => t.id === 2)?.title).toBe('MCP Move Ticket');
    expect(sleepSnap.tickets.find((t: any) => t.id === 2)?.status).toBe('Planned');
  });

  it('parses CLI move flags without regressing create --link, formats clean sync commits, and executes CLI move', async () => {
    const moveWithLink = parseCliArgs(['move', 'Lab151-1', 'Sleep', '--link']);
    expect(moveWithLink.error).toBeUndefined();
    expect(moveWithLink.command).toBe('move');
    expect(moveWithLink.positionals).toEqual(['Lab151-1', 'Sleep']);
    expect(moveWithLink.flags['link']).toBe(true);

    const moveNoLink = parseCliArgs(['move', 'Lab151-1', '--to', 'Sleep', '--no-link', '--clone-milestone']);
    expect(moveNoLink.error).toBeUndefined();
    expect(moveNoLink.flags['link']).toBe(false);
    expect(moveNoLink.flags['linkOriginal']).toBe(false);
    expect(moveNoLink.flags['clone-milestone']).toBe(true);

    // Ensure `ese create --link relates-to:Core-1` still parses string value
    const createWithLink = parseCliArgs(['create', '--title', 'Test', '--link', 'relates-to:Core-1']);
    expect(createWithLink.error).toBeUndefined();
    expect(createWithLink.multiFlags['link']).toEqual(['relates-to:Core-1']);

    // Verify sync commit formatting has zero conventional prefixes and zero em dashes
    const commitMsg = formatSyncCommitMessage([
      {
        hubDir,
        action: 'move-ticket',
        project: 'Lab151',
        ticketId: 1,
        ticketKey: 'Lab151-1',
        title: 'Migrate solver',
        changedFields: ['moved-source'],
        targetKey: 'Sleep-1',
        timestamp: new Date().toISOString(),
      },
      {
        hubDir,
        action: 'move-ticket',
        project: 'Sleep',
        ticketId: 1,
        ticketKey: 'Sleep-1',
        title: 'Migrate solver',
        changedFields: ['moved-target'],
        targetKey: 'Lab151-1',
        timestamp: new Date().toISOString(),
      },
    ]);
    expect(commitMsg.message).toContain('[#Lab151-1] Move ticket to #Sleep-1');
    expect(commitMsg.message).toContain('[#Sleep-1] Move ticket from #Lab151-1: Migrate solver');
    expect(commitMsg.message).not.toContain('\u2014');

    // Execute CLI `ese move` against temporary hub
    fs.writeFileSync(
      path.join(tempRoot, 'esedre.json'),
      JSON.stringify({ dataDir: hubDir, projectCode: 'Lab151', allowedProjects: ['*'] }),
      'utf-8'
    );
    await storage.createTicket({ title: 'CLI Positional Move', projectCode: 'Lab151' });

    const cliBundle = path.resolve('dist', 'esedre.mjs');
    const rawOut = execFileSync(
      process.execPath,
      [cliBundle, 'move', 'Lab151-1', 'Sleep', '--no-link', '--json'],
      {
        cwd: tempRoot,
        encoding: 'utf-8',
        env: { ...process.env, ESEDRE_GLOBAL_DIR: globalDir },
      }
    );
    const parsedOut = JSON.parse(rawOut);
    expect(parsedOut.success).toBe(true);
    expect(parsedOut.moved[0].fromKey).toBe('Lab151-1');
    expect(parsedOut.moved[0].toKey).toBe('Sleep-1');
    expect(parsedOut.moved[0].linkedOriginal).toBe(false);
  });

  it('preserves original createdAt (falling back to legacy timestamp and keeping createdAt <= completedAt) on moved tickets and cloned milestones (Esedre-160)', async () => {
    // 1. Modern uncompleted ticket with explicit historical createdAt
    await storage.createTicket({
      title: 'Historical Planned Ticket',
      projectCode: 'Lab151',
      type: 'Feature',
    });
    const plannedMetaPath = path.join(hubDir, 'projects', 'Lab151', 'tickets', '1', 'meta.json');
    const plannedMeta = JSON.parse(fs.readFileSync(plannedMetaPath, 'utf-8'));
    plannedMeta.timestamp = '2026-08-15T10:00:00.000Z';
    plannedMeta.createdAt = '2026-08-15T10:00:00.000Z';
    plannedMeta.updatedAt = '2026-09-01T12:00:00.000Z';
    fs.writeFileSync(plannedMetaPath, JSON.stringify(plannedMeta, null, 2) + '\n', 'utf-8');

    // 2. Legacy completed ticket with timestamp + completedAt but NO createdAt (e.g. Sleep-96..98, 104)
    await storage.createTicket({
      title: 'Legacy Completed Ticket',
      projectCode: 'Lab151',
      type: 'Feature',
      status: 'Completed',
    });
    const legacyMetaPath = path.join(hubDir, 'projects', 'Lab151', 'tickets', '2', 'meta.json');
    const legacyMeta = JSON.parse(fs.readFileSync(legacyMetaPath, 'utf-8'));
    legacyMeta.timestamp = '2026-09-08T00:00:00.000Z';
    delete legacyMeta.createdAt;
    legacyMeta.completedAt = '2026-11-29T16:00:25.032Z';
    fs.writeFileSync(legacyMetaPath, JSON.stringify(legacyMeta, null, 2) + '\n', 'utf-8');

    // 3. Previously affected completed ticket with inverted createdAt > completedAt, while timestamp <= completedAt
    await storage.createTicket({
      title: 'Previously Inverted Ticket',
      projectCode: 'Lab151',
      type: 'Tools',
      status: 'Completed',
    });
    const invertedMetaPath = path.join(hubDir, 'projects', 'Lab151', 'tickets', '3', 'meta.json');
    const invertedMeta = JSON.parse(fs.readFileSync(invertedMetaPath, 'utf-8'));
    invertedMeta.timestamp = '2026-09-08T00:00:00.000Z';
    invertedMeta.createdAt = '2026-12-30T17:20:47.847Z';
    invertedMeta.completedAt = '2026-11-26T02:49:05.467Z';
    fs.writeFileSync(invertedMetaPath, JSON.stringify(invertedMeta, null, 2) + '\n', 'utf-8');

    // 4. Completed ticket with only completedAt (missing both createdAt and timestamp) + completed milestone
    await storage.createMilestone({
      projectCode: 'Lab151',
      title: 'Shipped Legacy Milestone',
      status: 'Completed',
    });
    const msPath = path.join(hubDir, 'projects', 'Lab151', 'milestones.json');
    const msList = JSON.parse(fs.readFileSync(msPath, 'utf-8'));
    msList[0].createdAt = '2026-09-01T00:00:00.000Z';
    msList[0].completedAt = '2026-10-15T18:30:00.000Z';
    fs.writeFileSync(msPath, JSON.stringify(msList, null, 2) + '\n', 'utf-8');

    await storage.createTicket({
      title: 'Completed Without Creation Date',
      projectCode: 'Lab151',
      type: 'Bug',
      status: 'Completed',
      milestone: 'Shipped Legacy Milestone',
    });
    const noCreateMetaPath = path.join(hubDir, 'projects', 'Lab151', 'tickets', '4', 'meta.json');
    const noCreateMeta = JSON.parse(fs.readFileSync(noCreateMetaPath, 'utf-8'));
    delete noCreateMeta.timestamp;
    delete noCreateMeta.createdAt;
    noCreateMeta.completedAt = '2026-10-10T09:15:00.000Z';
    fs.writeFileSync(noCreateMetaPath, JSON.stringify(noCreateMeta, null, 2) + '\n', 'utf-8');

    // Clear cache by instantiating a fresh adapter so disk edits are read directly
    storage.closeWatchers();
    storage = new FilesystemStorageAdapter(tempRoot, {
      dataDir: hubDir,
      projectCode: 'Lab151',
      allowedProjects: ['*'],
    });

    const beforeMoveIso = new Date().toISOString();
    const moveRes = await storage.moveTickets({
      ticketIds: ['Lab151-1', 'Lab151-2', 'Lab151-3', 'Lab151-4'],
      targetProject: 'Sleep',
      milestoneMode: 'clone',
      linkOriginal: true,
    });

    expect(moveRes.moved).toHaveLength(4);

    // 1. Modern planned ticket preserves original createdAt & timestamp, updates updatedAt
    const movedPlanned = await storage.getTicket('Sleep-1');
    expect(movedPlanned!.meta.createdAt).toBe('2026-08-15T10:00:00.000Z');
    expect(movedPlanned!.meta.timestamp).toBe('2026-08-15T10:00:00.000Z');
    expect(Date.parse(movedPlanned!.meta.updatedAt!)).toBeGreaterThanOrEqual(Date.parse(beforeMoveIso) - 1000);

    // 2. Legacy completed ticket inherits createdAt from timestamp and maintains createdAt <= completedAt
    const movedLegacy = await storage.getTicket('Sleep-2');
    expect(movedLegacy!.meta.timestamp).toBe('2026-09-08T00:00:00.000Z');
    expect(movedLegacy!.meta.createdAt).toBe('2026-09-08T00:00:00.000Z');
    expect(movedLegacy!.meta.completedAt).toBe('2026-11-29T16:00:25.032Z');
    expect(Date.parse(movedLegacy!.meta.createdAt!)).toBeLessThanOrEqual(
      Date.parse(movedLegacy!.meta.completedAt!)
    );

    // 3. Previously inverted ticket heals createdAt back to legacy timestamp <= completedAt
    const movedInverted = await storage.getTicket('Sleep-3');
    expect(movedInverted!.meta.timestamp).toBe('2026-09-08T00:00:00.000Z');
    expect(movedInverted!.meta.createdAt).toBe('2026-09-08T00:00:00.000Z');
    expect(movedInverted!.meta.completedAt).toBe('2026-11-26T02:49:05.467Z');
    expect(Date.parse(movedInverted!.meta.createdAt!)).toBeLessThanOrEqual(
      Date.parse(movedInverted!.meta.completedAt!)
    );

    // 4. Ticket missing both createdAt and timestamp clamps createdAt to completedAt (never > completedAt)
    const movedNoCreate = await storage.getTicket('Sleep-4');
    expect(movedNoCreate!.meta.createdAt).toBe('2026-10-10T09:15:00.000Z');
    expect(movedNoCreate!.meta.timestamp).toBe('2026-10-10T09:15:00.000Z');
    expect(movedNoCreate!.meta.completedAt).toBe('2026-10-10T09:15:00.000Z');

    // Cloned completed milestone preserves original createdAt <= completedAt
    expect(moveRes.clonedMilestones).toHaveLength(1);
    expect(moveRes.clonedMilestones[0].createdAt).toBe('2026-09-01T00:00:00.000Z');
    expect(moveRes.clonedMilestones[0].completedAt).toBe('2026-10-15T18:30:00.000Z');
    expect(Date.parse(moveRes.clonedMilestones[0].createdAt!)).toBeLessThanOrEqual(
      Date.parse(moveRes.clonedMilestones[0].completedAt!)
    );
  });
});
