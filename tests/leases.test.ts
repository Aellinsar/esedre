import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { FilesystemStorageAdapter } from '../src/storage/filesystem.js';
import { SecurityFilter } from '../src/securityFilter.js';
import { EsedreMcpServer } from '../src/mcp/server.js';
import { EsedreLeaseConflictError } from '../src/types.js';
import { checkAgentRuleSizes, AGENT_RULE_MAX_BYTES, configureWorkspace } from '../src/upgrade.js';
import { generateProjectSnapshot } from '../src/snapshot.js';
import { initLogger, logInfo, logWarn, getLogBuffer, clearLogBuffer } from '../src/utils/logger.js';
import { isPathInside, isMatchingLeaseOwner } from '../src/utils/identity.js';

describe('Ticket Leases (Esedre-69) & Rule Size Warnings (Esedre-68)', () => {
  let tempDir: string;
  let storage: FilesystemStorageAdapter;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-leases-test-'));
    storage = new FilesystemStorageAdapter(tempDir, {
      projectCode: 'Esedre',
      projectName: 'Esedre Engine',
      allowedProjects: ['Esedre'],
    });
    await storage.registerProject({ code: 'Esedre', name: 'Esedre Engine' });
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it('claims, renews, lists, and releases a ticket lease cleanly', async () => {
    const ticket = await storage.createTicket({
      title: 'Implement standalone leases',
      projectCode: 'Esedre',
      type: 'Feature',
    });

    // Claim lease
    const claimRes = await storage.claimTicket({
      ticketId: ticket.meta.id,
      holder: 'laptop-agent',
      agentType: 'antigravity',
      hostname: 'matt-laptop',
      branch: 'ticket/Esedre-69-leases',
      ttlMinutes: 45,
    });

    expect(claimRes.renewed).toBe(false);
    expect(claimRes.lease.ticketKey).toBe(`Esedre-${ticket.meta.id}`);
    expect(claimRes.lease.holder).toBe('laptop-agent');
    expect(claimRes.lease.ttlMinutes).toBe(45);
    expect(claimRes.ticket.meta.status).toBe('In Development');

    // Re-claiming by same holder renews idempotently
    const secondClaim = await storage.claimTicket({
      ticketId: ticket.meta.id,
      holder: 'laptop-agent',
      ttlMinutes: 90,
    });
    expect(secondClaim.renewed).toBe(true);
    expect(secondClaim.lease.ttlMinutes).toBe(90);

    // Competing holder without force throws EsedreLeaseConflictError
    await expect(
      storage.claimTicket({
        ticketId: ticket.meta.id,
        holder: 'desktop-agent',
      })
    ).rejects.toThrow(EsedreLeaseConflictError);

    // Competing holder with force overrides
    const overrideRes = await storage.claimTicket({
      ticketId: ticket.meta.id,
      holder: 'desktop-agent',
      force: true,
    });
    expect(overrideRes.overridden).toBe(true);
    expect(overrideRes.lease.holder).toBe('desktop-agent');

    // List leases
    const leases = await storage.listLeases('Esedre');
    expect(leases).toHaveLength(1);
    expect(leases[0].holder).toBe('desktop-agent');

    // Snapshot includes activeLeases
    const snap = await generateProjectSnapshot(storage, 'Esedre', tempDir);
    expect(snap.activeLeases).toBeDefined();
    expect(snap.activeLeases).toHaveLength(1);
    expect(snap.activeLeases![0].holder).toBe('desktop-agent');

    // Release lease
    const rel = await storage.releaseTicket({
      ticketId: ticket.meta.id,
      holder: 'desktop-agent',
    });
    expect(rel.released).toBe(true);

    const afterLeases = await storage.listLeases('Esedre');
    expect(afterLeases).toHaveLength(0);
  });

  it('auto-expires stale leases based on expiresAt and auto-releases on ticket completion', async () => {
    const ticket = await storage.createTicket({
      title: 'Test TTL expiration',
      projectCode: 'Esedre',
    });

    await storage.claimTicket({
      ticketId: ticket.meta.id,
      holder: 'worker-1',
      ttlMinutes: 10,
    });

    // Manually backdate expiresAt in lease.json to simulate TTL expiry
    const leasePath = path.join(tempDir, '.esedre', 'tickets', String(ticket.meta.id), 'lease.json');
    const rawLease = JSON.parse(fs.readFileSync(leasePath, 'utf-8'));
    rawLease.expiresAt = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(leasePath, JSON.stringify(rawLease, null, 2) + '\n', 'utf-8');
    storage.invalidateTicketCache();

    // Another worker can now claim without force because previous lease expired
    const newClaim = await storage.claimTicket({
      ticketId: ticket.meta.id,
      holder: 'worker-2',
    });
    expect(newClaim.lease.holder).toBe('worker-2');

    // Completing the ticket automatically clears the lease and isActivePlanning
    const completedTicket = await storage.updateTicket(ticket.meta.id, { status: 'Completed' });
    expect(completedTicket.meta.isActivePlanning).toBe(false);
    expect(completedTicket.meta.completedAt).toBeDefined();
    const afterComplete = await storage.getTicketLease(ticket.meta.id);
    expect(afterComplete).toBeNull();
  });

  it('exposes MCP lease tools and enforces SecurityFilter isolation', async () => {
    const ticket = await storage.createTicket({
      title: 'MCP lease test',
      projectCode: 'Esedre',
    });

    const secured = new SecurityFilter(storage, {
      projectCode: 'Esedre',
      allowedProjects: ['Esedre'],
    });
    const mcp = new EsedreMcpServer(secured);

    const claimResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'esedre_claim_ticket',
        arguments: {
          ticketId: `Esedre-${ticket.meta.id}`,
          holder: 'mcp-worker-1',
          ttlMinutes: 30,
        },
      },
    });
    expect(claimResp?.error).toBeUndefined();
    const claimPayload = JSON.parse(claimResp!.result.content[0].text);
    expect(claimPayload.success).toBe(true);
    expect(claimPayload.lease.holder).toBe('mcp-worker-1');

    // Conflict via MCP returns -32001
    const conflictResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'esedre_claim_ticket',
        arguments: {
          ticketId: `Esedre-${ticket.meta.id}`,
          holder: 'mcp-worker-2',
        },
      },
    });
    expect(conflictResp?.error?.code).toBe(-32001);

    // Unauthorized project fails SecurityFilter check
    await expect(
      secured.claimTicket({
        ticketId: 1,
        project: 'SecretProj',
        holder: 'mcp-worker-1',
      })
    ).rejects.toThrow(/Access Denied/);

    // Releasing with finalStatus: "Completed" atomically clears isActivePlanning and stamps completedAt (Esedre-89)
    const beforeRelease = await secured.getTicket(`Esedre-${ticket.meta.id}`);
    expect(beforeRelease?.meta.isActivePlanning).toBe(true);

    const releaseResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'esedre_release_ticket',
        arguments: {
          ticketId: `Esedre-${ticket.meta.id}`,
          holder: 'mcp-worker-1',
          finalStatus: 'Completed',
          notes: 'Verified atomic completion and isActivePlanning reset.',
        },
      },
    });
    expect(releaseResp?.error).toBeUndefined();
    const releasePayload = JSON.parse(releaseResp!.result.content[0].text);
    expect(releasePayload.success).toBe(true);
    expect(releasePayload.released).toBe(true);
    expect(releasePayload.status).toBe('Completed');
    expect(releasePayload.isActivePlanning).toBe(false);
    expect(releasePayload.completedAt).toBeDefined();

    const afterRelease = await secured.getTicket(`Esedre-${ticket.meta.id}`);
    expect(afterRelease?.meta.status).toBe('Completed');
    expect(afterRelease?.meta.isActivePlanning).toBe(false);
    expect(afterRelease?.meta.completedAt).toBeDefined();
    expect(afterRelease?.comments).toHaveLength(1);

    // Releasing with finalStatus: "Rejected" also clears isActivePlanning (Esedre-89)
    const rejectTicket = await storage.createTicket({
      title: 'Rejected lease test',
      projectCode: 'Esedre',
    });
    await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'esedre_claim_ticket',
        arguments: {
          ticketId: `Esedre-${rejectTicket.meta.id}`,
          holder: 'mcp-worker-1',
        },
      },
    });
    const claimedReject = await secured.getTicket(`Esedre-${rejectTicket.meta.id}`);
    expect(claimedReject?.meta.isActivePlanning).toBe(true);

    const rejectReleaseResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'esedre_release_ticket',
        arguments: {
          ticketId: `Esedre-${rejectTicket.meta.id}`,
          holder: 'mcp-worker-1',
          finalStatus: 'Rejected',
        },
      },
    });
    expect(rejectReleaseResp?.error).toBeUndefined();
    const afterReject = await secured.getTicket(`Esedre-${rejectTicket.meta.id}`);
    expect(afterReject?.meta.status).toBe('Rejected');
    expect(afterReject?.meta.isActivePlanning).toBe(false);
  });

  it('detects oversized AGENTS.md files (> 24,000 bytes) and writes dual MCP configs (Esedre-68)', () => {
    const oversizedContent = '# Oversized Rules\n' + 'a'.repeat(AGENT_RULE_MAX_BYTES + 500);
    fs.writeFileSync(path.join(tempDir, 'AGENTS.md'), oversizedContent, 'utf-8');

    const warnings = checkAgentRuleSizes(tempDir);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].file).toBe('AGENTS.md');
    expect(warnings[0].bytes).toBeGreaterThan(AGENT_RULE_MAX_BYTES);

    const cfgRes = configureWorkspace(tempDir, {
      projectCode: 'Esedre',
      allowedProjects: ['Esedre'],
      setupMcp: true,
    });
    expect(cfgRes.ruleSizeWarnings).toHaveLength(1);
    expect(fs.existsSync(path.join(tempDir, '.agents', 'mcp_config.json'))).toBe(true);
    expect(fs.existsSync(path.join(tempDir, '.agents', 'mcp.json'))).toBe(true);
  });

  it('records structured logs in memory ring buffer when logger is used', () => {
    clearLogBuffer();
    initLogger({ debug: false });
    logInfo('LeaseSubsys', 'Claimed ticket Esedre-69', { holder: 'agent-1' });
    logWarn('LeaseSubsys', 'Lease nearing expiration');
    const buf = getLogBuffer();
    expect(buf.length).toBeGreaterThanOrEqual(2);
    expect(buf[0].subsystem).toBe('LeaseSubsys');
  });

  it('resolves project repository root for MCP lease worktree and supports explicit worktree (Esedre-90)', async () => {
    // 1. isPathInside helper verification
    const baseDir = path.join(tempDir, 'repo-base');
    fs.mkdirSync(baseDir, { recursive: true });
    expect(isPathInside(baseDir, baseDir)).toBe(true);
    expect(isPathInside(path.join(baseDir, 'src', 'components'), baseDir)).toBe(true);
    expect(isPathInside(path.join(tempDir, 'external-dir'), baseDir)).toBe(false);

    // 2. Setup project with registered repository root in config.projects
    const sleepRepoDir = path.join(tempDir, 'lab151-sleep');
    fs.mkdirSync(sleepRepoDir, { recursive: true });

    const multiStorage = new FilesystemStorageAdapter(tempDir, {
      projectCode: 'Esedre',
      allowedProjects: ['Esedre', 'Sleep'],
      projects: {
        Sleep: sleepRepoDir,
      },
    });
    await multiStorage.registerProject({ code: 'Esedre', name: 'Esedre Engine' });
    await multiStorage.registerProject({ code: 'Sleep', name: 'Sleep Lab' });

    const sleepTicket = await multiStorage.createTicket({
      title: 'Sleep Tracker Feature',
      projectCode: 'Sleep',
    });

    const mcp = new EsedreMcpServer(multiStorage, {
      workspaceRoot: tempDir,
      projectCode: 'Esedre',
      config: {
        allowedProjects: ['Esedre', 'Sleep'],
        projects: {
          Sleep: sleepRepoDir,
        },
      },
    });

    // 3. Claiming via MCP without worktree when process.cwd() is outside project tree
    // should default lease.worktree to sleepRepoDir
    const claimResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {
        name: 'esedre_claim_ticket',
        arguments: {
          ticketId: `Sleep-${sleepTicket.meta.id}`,
          holder: 'antigravity-main',
          agentType: 'antigravity',
        },
      },
    });

    expect(claimResp?.error).toBeUndefined();
    const claimPayload = JSON.parse(claimResp!.result.content[0].text);
    expect(claimPayload.success).toBe(true);
    expect(claimPayload.lease.worktree).toBeUndefined();
    expect(claimPayload.lease.ticketKey).toBe(`Sleep-${sleepTicket.meta.id}`);

    const storedClaimLease = await multiStorage.getTicketLease(`Sleep-${sleepTicket.meta.id}`);
    expect(storedClaimLease?.worktree).toBe(path.resolve(sleepRepoDir));

    // 4. Passing an explicit secondary worktree should be honored in storage while omitted from MCP response
    const secondaryWorktree = path.join(tempDir, 'lab151-sleep-feature-branch');
    fs.mkdirSync(secondaryWorktree, { recursive: true });
    try {
      execSync('git init', { cwd: secondaryWorktree, stdio: 'ignore' });
      execSync('git checkout -b fix/sleep-branch-test', { cwd: secondaryWorktree, stdio: 'ignore' });
    } catch {}

    const explicitResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: {
        name: 'esedre_claim_ticket',
        arguments: {
          ticketId: `Sleep-${sleepTicket.meta.id}`,
          holder: 'antigravity-main',
          force: true,
          worktree: secondaryWorktree,
        },
      },
    });

    expect(explicitResp?.error).toBeUndefined();
    const explicitPayload = JSON.parse(explicitResp!.result.content[0].text);
    expect(explicitPayload.success).toBe(true);
    expect(explicitPayload.lease.worktree).toBeUndefined();
    expect(explicitPayload.lease.branch).toBe('fix/sleep-branch-test');

    const storedExplicitLease = await multiStorage.getTicketLease(`Sleep-${sleepTicket.meta.id}`);
    expect(storedExplicitLease?.worktree).toBe(path.resolve(secondaryWorktree));

    // 5. Calling storage.claimTicket directly without worktree also defaults to resolved repo root
    const directClaim = await multiStorage.claimTicket({
      ticketId: `Sleep-${sleepTicket.meta.id}`,
      holder: 'direct-worker',
      force: true,
    });
    expect(directClaim.lease.worktree).toBe(path.resolve(sleepRepoDir));
  });

  it('recognizes same-host sessionId relay ownership across claim, renew, and release (Esedre-142)', async () => {
    // 1. Direct helper checks
    expect(
      isMatchingLeaseOwner(
        { holder: 'agy-relay-69d7d780', hostname: 'Eris-2003UB313', sessionId: '69d7d780-f7da-4f7b-be46-3512406d1db2' },
        { holder: 'antigravity-sleep-266', hostname: 'eris-2003ub313', sessionId: '69d7d780-f7da-4f7b-be46-3512406d1db2' }
      )
    ).toBe(true);
    expect(
      isMatchingLeaseOwner(
        { holder: 'agy-relay-69d7d780', hostname: 'Eris-2003UB313', sessionId: '69d7d780-f7da-4f7b-be46-3512406d1db2' },
        { holder: 'antigravity-sleep-266', hostname: 'Other-Host', sessionId: '69d7d780-f7da-4f7b-be46-3512406d1db2' }
      )
    ).toBe(false);
    expect(
      isMatchingLeaseOwner(
        { holder: 'agy-relay-69d7d780', hostname: 'Eris-2003UB313', sessionId: '69d7d780-f7da-4f7b-be46-3512406d1db2' },
        { holder: 'antigravity-sleep-266', hostname: 'Eris-2003UB313', sessionId: 'different-session-id' }
      )
    ).toBe(false);
    expect(
      isMatchingLeaseOwner(
        { holder: 'agy-relay-69d7d780', hostname: 'Eris-2003UB313', sessionId: '   ' },
        { holder: 'antigravity-sleep-266', hostname: 'Eris-2003UB313', sessionId: '   ' }
      )
    ).toBe(false);
    expect(
      isMatchingLeaseOwner(
        { holder: 'agy-relay-69d7d780', sessionId: '69d7d780-f7da-4f7b-be46-3512406d1db2' },
        { holder: 'antigravity-sleep-266', hostname: 'Eris-2003UB313', sessionId: '69d7d780-f7da-4f7b-be46-3512406d1db2' }
      )
    ).toBe(false);

    const relaySessionId = '69d7d780-f7da-4f7b-be46-3512406d1db2';
    const hostA = 'Eris-2003UB313';
    const hostB = 'Quaoar-2002LM60';

    // 2. Storage claim handover: parent pre-claims, relayed child adopts holder without force
    const ticket1 = await storage.createTicket({
      title: 'Relay claim adoption test',
      projectCode: 'Esedre',
    });
    const parentClaim = await storage.claimTicket({
      ticketId: ticket1.meta.id,
      holder: 'agy-relay-69d7d780',
      agentType: 'antigravity',
      hostname: hostA,
      sessionId: relaySessionId,
      ttlMinutes: 90,
    });
    expect(parentClaim.renewed).toBe(false);
    expect(parentClaim.lease.holder).toBe('agy-relay-69d7d780');

    // Negative: mismatched sessionId on same host still conflicts
    await expect(
      storage.claimTicket({
        ticketId: ticket1.meta.id,
        holder: 'other-agent',
        hostname: hostA,
        sessionId: '00000000-0000-0000-0000-000000000000',
      })
    ).rejects.toThrow(EsedreLeaseConflictError);

    // Negative: matching sessionId on different host still conflicts
    await expect(
      storage.claimTicket({
        ticketId: ticket1.meta.id,
        holder: 'antigravity-sleep-266',
        hostname: hostB,
        sessionId: relaySessionId,
      })
    ).rejects.toThrow(EsedreLeaseConflictError);

    // Negative: missing sessionId with different holder on same host still conflicts
    await expect(
      storage.claimTicket({
        ticketId: ticket1.meta.id,
        holder: 'antigravity-sleep-266',
        hostname: hostA,
      })
    ).rejects.toThrow(EsedreLeaseConflictError);

    // Positive: matching sessionId on same host (case-insensitive) adopts holder seamlessly
    const childAdopt = await storage.claimTicket({
      ticketId: ticket1.meta.id,
      holder: 'antigravity-sleep-266',
      agentType: 'antigravity',
      hostname: hostA.toLowerCase(),
      sessionId: relaySessionId,
      ttlMinutes: 120,
    });
    expect(childAdopt.renewed).toBe(true);
    expect(childAdopt.overridden).toBeUndefined();
    expect(childAdopt.lease.holder).toBe('antigravity-sleep-266');
    expect(childAdopt.lease.sessionId).toBe(relaySessionId);
    expect(childAdopt.lease.claimedAt).toBe(parentClaim.lease.claimedAt);
    expect(childAdopt.lease.ttlMinutes).toBe(120);
    expect(childAdopt.lease.preClaimSha1).toBe(parentClaim.lease.preClaimSha1);

    // 3. Direct renew and release handover via matching same-host sessionId (plus negative tests)
    const ticket2 = await storage.createTicket({
      title: 'Relay renew and release test',
      projectCode: 'Esedre',
    });
    await storage.claimTicket({
      ticketId: ticket2.meta.id,
      holder: 'agy-relay-69d7d780',
      hostname: hostA,
      sessionId: relaySessionId,
      ttlMinutes: 60,
    });

    // Negative renew: mismatched sessionId or mismatched hostname
    await expect(
      storage.renewLease({
        ticketId: ticket2.meta.id,
        holder: 'antigravity-sleep-266',
        hostname: hostA,
        sessionId: 'wrong-session',
      })
    ).rejects.toThrow(EsedreLeaseConflictError);
    await expect(
      storage.renewLease({
        ticketId: ticket2.meta.id,
        holder: 'antigravity-sleep-266',
        hostname: hostB,
        sessionId: relaySessionId,
      })
    ).rejects.toThrow(EsedreLeaseConflictError);
    await expect(
      storage.renewLease({
        ticketId: ticket2.meta.id,
        hostname: hostA,
        sessionId: 'wrong-session',
      })
    ).rejects.toThrow(EsedreLeaseConflictError);

    // Positive renew: adopts new holder and extends TTL
    const renewedRelay = await storage.renewLease({
      ticketId: ticket2.meta.id,
      holder: 'antigravity-sleep-266',
      hostname: hostA,
      sessionId: relaySessionId,
      ttlMinutes: 105,
    });
    expect(renewedRelay.holder).toBe('antigravity-sleep-266');
    expect(renewedRelay.ttlMinutes).toBe(105);

    // Negative release: mismatched sessionId or mismatched hostname
    await expect(
      storage.releaseTicket({
        ticketId: ticket2.meta.id,
        holder: 'another-holder',
        hostname: hostA,
        sessionId: 'wrong-session',
      })
    ).rejects.toThrow(EsedreLeaseConflictError);
    await expect(
      storage.releaseTicket({
        ticketId: ticket2.meta.id,
        holder: 'another-holder',
        hostname: hostB,
        sessionId: relaySessionId,
      })
    ).rejects.toThrow(EsedreLeaseConflictError);

    // Positive release: matching same-host sessionId releases cleanly with different holder
    const releasedRelay = await storage.releaseTicket({
      ticketId: ticket2.meta.id,
      holder: 'antigravity-finalizer',
      hostname: hostA,
      sessionId: relaySessionId,
    });
    expect(releasedRelay.released).toBe(true);
    expect(await storage.getTicketLease(ticket2.meta.id)).toBeNull();
  });

  it('supports same-host sessionId relay handover across MCP claim, renew, and release (Esedre-142)', async () => {
    const relaySessionId = '69d7d780-f7da-4f7b-be46-3512406d1db2';
    const ticket = await storage.createTicket({
      title: 'MCP relay session handover',
      projectCode: 'Esedre',
    });
    const mcp = new EsedreMcpServer(storage);

    // Parent pre-claims via MCP
    const preClaimResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 100,
      method: 'tools/call',
      params: {
        name: 'esedre_claim_ticket',
        arguments: {
          ticketId: `Esedre-${ticket.meta.id}`,
          holder: 'agy-relay-69d7d780',
          agentType: 'antigravity',
          sessionId: relaySessionId,
          ttlMinutes: 90,
        },
      },
    });
    expect(preClaimResp?.error).toBeUndefined();

    // Unrelated session still gets -32001 conflict on claim, renew, release
    for (const [reqId, toolName] of [
      [101, 'esedre_claim_ticket'],
      [102, 'esedre_renew_lease'],
      [103, 'esedre_release_ticket'],
    ] as const) {
      const conflict = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: reqId,
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: {
            ticketId: `Esedre-${ticket.meta.id}`,
            holder: 'unrelated-worker',
            sessionId: 'different-session-id',
          },
        },
      });
      expect(conflict?.error?.code).toBe(-32001);
    }

    // Relayed child adopts lease via esedre_claim_ticket without force
    const adoptResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 104,
      method: 'tools/call',
      params: {
        name: 'esedre_claim_ticket',
        arguments: {
          ticketId: `Esedre-${ticket.meta.id}`,
          holder: 'antigravity-sleep-266',
          agentType: 'antigravity',
          sessionId: relaySessionId,
          ttlMinutes: 120,
        },
      },
    });
    expect(adoptResp?.error).toBeUndefined();
    const adoptPayload = JSON.parse(adoptResp!.result.content[0].text);
    expect(adoptPayload.success).toBe(true);
    expect(adoptPayload.renewed).toBe(true);
    expect(adoptPayload.overridden).toBe(false);
    expect(adoptPayload.lease.holder).toBe('antigravity-sleep-266');
    expect(adoptPayload.lease.ttlMinutes).toBe(120);

    // Relayed child renews via esedre_renew_lease with another holder label + matching sessionId
    const renewResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 105,
      method: 'tools/call',
      params: {
        name: 'esedre_renew_lease',
        arguments: {
          ticketId: `Esedre-${ticket.meta.id}`,
          holder: 'antigravity-sleep-266-worker',
          sessionId: relaySessionId,
          ttlMinutes: 150,
        },
      },
    });
    expect(renewResp?.error).toBeUndefined();
    const renewPayload = JSON.parse(renewResp!.result.content[0].text);
    expect(renewPayload.success).toBe(true);
    expect(renewPayload.lease.holder).toBe('antigravity-sleep-266-worker');
    expect(renewPayload.lease.ttlMinutes).toBe(150);

    // Relayed child releases via esedre_release_ticket with different holder + matching sessionId
    const releaseResp = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 106,
      method: 'tools/call',
      params: {
        name: 'esedre_release_ticket',
        arguments: {
          ticketId: `Esedre-${ticket.meta.id}`,
          holder: 'antigravity-sleep-266-final',
          sessionId: relaySessionId,
          finalStatus: 'Completed',
        },
      },
    });
    expect(releaseResp?.error).toBeUndefined();
    const releasePayload = JSON.parse(releaseResp!.result.content[0].text);
    expect(releasePayload.success).toBe(true);
    expect(releasePayload.released).toBe(true);
    expect(releasePayload.status).toBe('Completed');
  });
});
