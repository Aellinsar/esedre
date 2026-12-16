import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import {
  normalizeRepoWebUrl,
  parseCommitRefInput,
  parsePullRequestRefInput,
  mergeCommitRefs,
  removeCommitRefs,
  removePullRequestRefs,
  clearGitRemoteCache,
} from '../src/utils/gitRefs.js';
import { FilesystemStorageAdapter } from '../src/storage/filesystem.js';
import { HttpStorageAdapter } from '../src/storage/http.js';
import { createApiHandler, invalidateApiCache } from '../src/server/apiServer.js';
import { computeTicketHash, generateProjectSnapshot } from '../src/snapshot.js';
import { EsedreMcpServer } from '../src/mcp/server.js';
import { parseCliArgs } from '../src/utils/cliArgs.js';
import { formatTicketDetail } from '../src/utils/formatter.js';

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

describe('Git Commit, Pull Request & Branch Provenance (#Esedre-131)', () => {
  let tmpRoot: string;

  beforeEach(() => {
    clearGitRemoteCache();
    invalidateApiCache();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'esedre-git-refs-'));
  });

  afterEach(() => {
    clearGitRemoteCache();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });

  it('normalizes SSH/HTTPS remotes without leaking credentials and builds forge-specific URLs', () => {
    expect(normalizeRepoWebUrl('git@github.com:Aellinsar/esedre.git')).toBe(
      'https://github.com/Aellinsar/esedre'
    );
    expect(normalizeRepoWebUrl('ssh://git@gitlab.com:2222/group/sub/service.git')).toBe(
      'https://gitlab.com/group/sub/service'
    );
    expect(
      normalizeRepoWebUrl('https://oauth2:ghp_SuperSecretToken123@github.com/Aellinsar/esedre.git/')
    ).toBe('https://github.com/Aellinsar/esedre');
    expect(normalizeRepoWebUrl('C:\\Users\\Dev\\repo')).toBeUndefined();
    expect(normalizeRepoWebUrl('none')).toBeUndefined();

    // GitHub shorthand
    const ghCommit = parseCommitRefInput('C2C8014', {
      repoUrl: 'https://github.com/Aellinsar/esedre',
      author: 'Dev',
    });
    expect(ghCommit.sha).toBe('c2c8014');
    expect(ghCommit.shortSha).toBe('c2c8014');
    expect(ghCommit.repo).toBe('Aellinsar/esedre');
    expect(ghCommit.url).toBe('https://github.com/Aellinsar/esedre/commit/c2c8014');

    const ghPr = parsePullRequestRefInput('#42', {
      repoUrl: 'https://github.com/Aellinsar/esedre',
    });
    expect(ghPr.id).toBe('#42');
    expect(ghPr.number).toBe(42);
    expect(ghPr.url).toBe('https://github.com/Aellinsar/esedre/pull/42');

    // GitLab MR and commit paths
    const glCommit = parseCommitRefInput('abcdef123456', {
      repoUrl: 'https://gitlab.com/acme/SubGroup/platform',
    });
    expect(glCommit.url).toBe('https://gitlab.com/acme/SubGroup/platform/-/commit/abcdef123456');

    const glPr = parsePullRequestRefInput(19, {
      repoUrl: 'https://gitlab.com/acme/SubGroup/platform',
    });
    expect(glPr.url).toBe('https://gitlab.com/acme/SubGroup/platform/-/merge_requests/19');

    // Gitea / Codeberg and Bitbucket
    expect(
      parsePullRequestRefInput('7', { repoUrl: 'https://codeberg.org/org/tool' }).url
    ).toBe('https://codeberg.org/org/tool/pulls/7');
    expect(
      parseCommitRefInput('1234567', { repoUrl: 'https://bitbucket.org/org/tool' }).url
    ).toBe('https://bitbucket.org/org/tool/commits/1234567');
    expect(
      parsePullRequestRefInput('7', { repoUrl: 'https://bitbucket.org/org/tool' }).url
    ).toBe('https://bitbucket.org/org/tool/pull-requests/7');

    // Full URL extraction & cross-repo shorthands
    const fromFullPrUrl = parsePullRequestRefInput(
      'https://github.com/Aellinsar/esedre-web/pull/88#issuecomment-1'
    );
    expect(fromFullPrUrl.id).toBe('#88');
    expect(fromFullPrUrl.number).toBe(88);
    expect(fromFullPrUrl.repo).toBe('Aellinsar/esedre-web');
    expect(fromFullPrUrl.url).toBe('https://github.com/Aellinsar/esedre-web/pull/88');

    const crossCommit = parseCommitRefInput('Aellinsar/esedre-web@31c121e');
    expect(crossCommit.repo).toBe('Aellinsar/esedre-web');
    expect(crossCommit.url).toBe('https://github.com/Aellinsar/esedre-web/commit/31c121e');

    // Deduplicating short SHA upgraded to full 40-char SHA + unlinking
    const merged = mergeCommitRefs([ghCommit], [
      {
        sha: 'c2c8014999999999999999999999999999999999',
        shortSha: 'c2c8014',
        url: 'https://github.com/Aellinsar/esedre/commit/c2c8014999999999999999999999999999999999',
        message: 'Support comment editing',
      },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].sha).toBe('c2c8014999999999999999999999999999999999');
    expect(merged[0].message).toBe('Support comment editing');

    expect(removeCommitRefs(merged, ['c2c8014'])).toEqual([]);
    expect(removePullRequestRefs([ghPr, fromFullPrUrl], ['42'])).toHaveLength(1);
    expect(removePullRequestRefs([ghPr, fromFullPrUrl], ['all'])).toEqual([]);
  });

  it('resolves --commit HEAD from local Git repo, preserves hash stability on untouched tickets, and survives moveTickets', async () => {
    const hubDir = path.join(tmpRoot, 'hub');
    const repoDir = path.join(tmpRoot, 'app-repo');
    fs.mkdirSync(path.join(hubDir, 'projects'), { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    runGit(repoDir, ['init']);
    runGit(repoDir, ['config', 'user.email', 'dev@example.com']);
    runGit(repoDir, ['config', 'user.name', 'Dev']);
    runGit(repoDir, ['checkout', '-b', 'ticket/App-1-provenance']);
    runGit(repoDir, ['remote', 'add', 'origin', 'git@github.com:TestOrg/app-repo.git']);
    fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const x = 1;\n', 'utf-8');
    runGit(repoDir, ['add', 'index.ts']);
    // Include an em dash in raw git commit subject to verify automatic sanitization
    runGit(repoDir, ['commit', '-m', '[#App-1] Implement provenance \u2014 end to end']);
    const expectedHeadSha = runGit(repoDir, ['rev-parse', 'HEAD']).toLowerCase();

    const storage = new FilesystemStorageAdapter(repoDir, {
      dataDir: hubDir,
      projectCode: 'App',
      allowedProjects: ['*'],
    });
    await storage.registerProject({ code: 'App', name: 'App Service' });
    await storage.registerProject({ code: 'Dest', name: 'Destination Project' });

    // 1. Legacy/untouched ticket: zero provenance keys on disk & unchanged sha1
    const untouched = await storage.createTicket({
      projectCode: 'App',
      title: 'Untouched Legacy Ticket',
      type: 'Feature',
    });
    const hashBefore = computeTicketHash(untouched);
    const updatedUntouched = await storage.updateTicket('App-1', { priority: 'High' });
    const rawUntouchedDisk = JSON.parse(
      fs.readFileSync(path.join(hubDir, 'projects', 'App', 'tickets', '1', 'meta.json'), 'utf-8')
    );
    expect('commits' in rawUntouchedDisk).toBe(false);
    expect('prs' in rawUntouchedDisk).toBe(false);
    expect('branch' in rawUntouchedDisk).toBe(false);
    expect(hashBefore).not.toBe(updatedUntouched.sha1);

    // 2. Ticket with HEAD commit & PR shorthand resolved via remote.origin.url
    const tracked = await storage.createTicket({
      projectCode: 'App',
      title: 'Provenance Ticket',
      type: 'Feature',
      commits: ['HEAD'],
      prs: [42],
    });
    expect(tracked.meta.commits).toHaveLength(1);
    expect(tracked.meta.commits![0].sha).toBe(expectedHeadSha);
    expect(tracked.meta.commits![0].shortSha).toBe(expectedHeadSha.slice(0, 7));
    expect(tracked.meta.commits![0].url).toBe(
      `https://github.com/TestOrg/app-repo/commit/${expectedHeadSha}`
    );
    expect(tracked.meta.commits![0].message).toBe('[#App-1] Implement provenance - end to end');
    expect(tracked.meta.commits![0].message).not.toContain('\u2014');
    expect(tracked.meta.commits![0].branch).toBe('ticket/App-1-provenance');
    expect(tracked.meta.prs).toHaveLength(1);
    expect(tracked.meta.prs![0].url).toBe('https://github.com/TestOrg/app-repo/pull/42');

    // Terminal detail formatter includes PRs and Commits without em dashes
    const formatted = formatTicketDetail(tracked);
    expect(formatted).toContain('Pull Requests (1):');
    expect(formatted).toContain('PR #42');
    expect(formatted).toContain('Commits (1):');
    expect(formatted).toContain(expectedHeadSha.slice(0, 7));
    expect(formatted).not.toContain('\u2014');

    // Search matches commit short SHA and PR number
    const bySha = await storage.listTickets({ project: 'App', search: expectedHeadSha.slice(0, 7) });
    expect(bySha.map((t) => t.meta.id)).toEqual([2]);
    const byPr = await storage.listTickets({ project: 'App', search: '#42' });
    expect(byPr.map((t) => t.meta.id)).toEqual([2]);

    // Project repoUrl set and clear
    const updatedProj = await storage.updateProject({
      code: 'Dest',
      repoUrl: 'git@gitlab.com:TestOrg/dest-service.git',
    });
    expect(updatedProj.repoUrl).toBe('https://gitlab.com/TestOrg/dest-service');
    const clearedProj = await storage.updateProject({ code: 'Dest', repoUrl: 'none' });
    expect(clearedProj.repoUrl).toBeUndefined();

    // 3. Move ticket preserves branch, commits, and prs
    await storage.updateTicket('App-2', { branch: 'ticket/App-2-work' });
    const moveRes = await storage.moveTickets({
      ticketIds: ['App-2'],
      targetProject: 'Dest',
      linkOriginal: true,
    });
    const movedTicket = moveRes.moved[0].targetTicket;
    expect(movedTicket.meta.branch).toBe('ticket/App-2-work');
    expect(movedTicket.meta.commits).toHaveLength(1);
    expect(movedTicket.meta.commits![0].sha).toBe(expectedHeadSha);
    expect(movedTicket.meta.prs).toHaveLength(1);
    expect(movedTicket.meta.prs![0].number).toBe(42);
  });

  it('retains lease.branch automatically on Completed release and projects provenance in snapshot.json', async () => {
    const hubDir = path.join(tmpRoot, 'mcp-hub');
    const wsDir = path.join(tmpRoot, 'mcp-ws');
    fs.mkdirSync(path.join(hubDir, 'projects'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, '.esedre'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, '.esedre', 'esedre.json'),
      JSON.stringify({ projectCode: 'App', dataDir: hubDir, allowedProjects: ['App'] }, null, 2) + '\n'
    );

    runGit(wsDir, ['init']);
    runGit(wsDir, ['config', 'user.email', 'agent@example.com']);
    runGit(wsDir, ['config', 'user.name', 'Agent']);
    runGit(wsDir, ['checkout', '-b', 'ticket/App-1-auto-branch']);
    runGit(wsDir, ['remote', 'add', 'origin', 'https://github.com/TestOrg/mcp-ws.git']);
    fs.writeFileSync(path.join(wsDir, 'app.ts'), 'export const ok = true;\n', 'utf-8');
    runGit(wsDir, ['add', 'app.ts']);
    runGit(wsDir, ['commit', '-m', '[#App-1] Ship feature']);
    const headSha = runGit(wsDir, ['rev-parse', 'HEAD']).toLowerCase();

    const fsStorage = new FilesystemStorageAdapter(wsDir, {
      dataDir: hubDir,
      projectCode: 'App',
      allowedProjects: ['App'],
    });
    await fsStorage.registerProject({ code: 'App', name: 'App' });

    const mcp = new EsedreMcpServer(fsStorage, {
      workspaceRoot: wsDir,
      projectCode: 'App',
      config: { projectCode: 'App', dataDir: hubDir, allowedProjects: ['App'] },
    });

    const created: any = await (mcp as any).executeTool('create_ticket', {
      title: 'Auto Retain Lease Branch',
      project: 'App',
      type: 'Feature',
    });
    expect(created.meta.id).toBe(1);

    const claimed: any = await (mcp as any).executeTool('claim_ticket', {
      ticketId: 'App-1',
      holder: 'Antigravity',
      branch: 'ticket/App-1-auto-branch',
    });
    expect(claimed.lease.branch).toBe('ticket/App-1-auto-branch');

    const released: any = await (mcp as any).executeTool('release_ticket', {
      ticketId: 'App-1',
      holder: 'Antigravity',
      finalStatus: 'Completed',
      commit: 'HEAD',
      pr: 55,
      notes: 'All unit tests verified.',
    });
    expect(released.released).toBe(true);
    expect(released.status).toBe('Completed');
    expect(released.branch).toBe('ticket/App-1-auto-branch');
    expect(released.commits).toHaveLength(1);
    expect(released.commits[0].sha).toBe(headSha);
    expect(released.prs).toHaveLength(1);
    expect(released.prs[0].url).toBe('https://github.com/TestOrg/mcp-ws/pull/55');

    // Verify Completed ticket in .esedre/snapshot.json retains branch, commits, and prs
    const snap = await generateProjectSnapshot(fsStorage, 'App', wsDir);
    const entry = snap.tickets.find((t) => t.id === 1);
    expect(entry).toBeDefined();
    expect(entry!.status).toBe('Completed');
    expect(entry!.branch).toBe('ticket/App-1-auto-branch');
    expect(entry!.commits?.[0]?.sha).toBe(headSha);
    expect(entry!.prs?.[0]?.number).toBe(55);
  });

  it('keeps ese sync --commit boolean while parsing --commit / --pr on update/release and supports HttpStorageAdapter HEAD pre-resolution', async () => {
    // 1. CLI parser non-regression for sync vs update/release
    const syncCommit = parseCliArgs(['sync', '--commit']);
    expect(syncCommit.command).toBe('sync');
    expect(syncCommit.flags['commit']).toBe(true);

    const syncNoCommit = parseCliArgs(['sync', '--push', '--no-commit']);
    expect(syncNoCommit.flags['commit']).toBe(false);
    expect(syncNoCommit.flags['push']).toBe(true);

    const updateCommit = parseCliArgs([
      'update',
      '131',
      '--commit',
      'HEAD',
      '--pr',
      '#42',
      '--branch',
      'ticket/Esedre-131',
    ]);
    expect(updateCommit.command).toBe('update');
    expect(updateCommit.positionals).toEqual(['131']);
    expect(updateCommit.flags['commit']).toBe('HEAD');
    expect(updateCommit.flags['pr']).toBe('#42');
    expect(updateCommit.flags['branch']).toBe('ticket/Esedre-131');

    // 2. HttpStorageAdapter client-side HEAD pre-resolution + server repoUrl enrichment
    const serverHub = path.join(tmpRoot, 'remote-hub');
    const clientRepo = path.join(tmpRoot, 'client-repo');
    fs.mkdirSync(path.join(serverHub, 'projects'), { recursive: true });
    fs.mkdirSync(clientRepo, { recursive: true });

    // Client repo has NO remote.origin.url, while server project.json HAS repoUrl
    runGit(clientRepo, ['init']);
    runGit(clientRepo, ['config', 'user.email', 'remote@example.com']);
    runGit(clientRepo, ['config', 'user.name', 'RemoteDev']);
    runGit(clientRepo, ['checkout', '-b', 'feature/remote-client']);
    fs.writeFileSync(path.join(clientRepo, 'main.ts'), 'console.log(1);\n', 'utf-8');
    runGit(clientRepo, ['add', 'main.ts']);
    runGit(clientRepo, ['commit', '-m', '[#Rem-1] Client commit from laptop']);
    const clientHeadSha = runGit(clientRepo, ['rev-parse', 'HEAD']).toLowerCase();

    const serverStorage = new FilesystemStorageAdapter(serverHub, {
      dataDir: serverHub,
      allowedProjects: ['*'],
    });
    await serverStorage.registerProject({
      code: 'Rem',
      name: 'Remote Project',
      repoUrl: 'https://github.com/TestOrg/remote-project',
    });

    const apiHandler = createApiHandler(serverStorage, serverHub);
    const server = http.createServer(async (req, res) => {
      const handled = await apiHandler(req, res);
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;

    try {
      const httpStorage = new HttpStorageAdapter({
        host: `http://127.0.0.1:${port}`,
        workspaceRoot: clientRepo,
        config: { projectCode: 'Rem', allowedProjects: ['Rem'] },
      });

      const created = await httpStorage.createTicket({
        projectCode: 'Rem',
        title: 'Remote Client Ticket',
        commits: ['HEAD'],
        prs: [108],
      });
      expect(created.meta.commits).toHaveLength(1);
      expect(created.meta.commits![0].sha).toBe(clientHeadSha);
      expect(created.meta.commits![0].message).toBe('[#Rem-1] Client commit from laptop');
      // Enriched with server project.json repoUrl even though client repo had no origin remote!
      expect(created.meta.commits![0].url).toBe(
        `https://github.com/TestOrg/remote-project/commit/${clientHeadSha}`
      );
      expect(created.meta.prs![0].url).toBe('https://github.com/TestOrg/remote-project/pull/108');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('resolves attached commit branch from local Git instead of stamping older meta.branch (#Esedre-140)', async () => {
    const hubDir = path.join(tmpRoot, 'branch-hub');
    const repoDir = path.join(tmpRoot, 'branch-repo');
    fs.mkdirSync(path.join(hubDir, 'projects'), { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    runGit(repoDir, ['init']);
    runGit(repoDir, ['config', 'user.email', 'dev@example.com']);
    runGit(repoDir, ['config', 'user.name', 'Dev']);
    runGit(repoDir, ['checkout', '-b', 'ticket/Sleep-185-context-engine-wave1']);
    runGit(repoDir, ['remote', 'add', 'origin', 'https://github.com/TestOrg/sleep-repo.git']);
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 1;\n', 'utf-8');
    runGit(repoDir, ['add', 'a.ts']);
    runGit(repoDir, ['commit', '-m', '[#Sleep-185] Wave 1 commit']);
    const wave1Sha = runGit(repoDir, ['rev-parse', 'HEAD']).toLowerCase();

    // Create release/upcoming branch and make a new commit there
    runGit(repoDir, ['checkout', '-b', 'release/upcoming']);
    fs.writeFileSync(path.join(repoDir, 'b.ts'), 'export const b = 2;\n', 'utf-8');
    runGit(repoDir, ['add', 'b.ts']);
    runGit(repoDir, ['commit', '-m', '[#Sleep-257] Follow-up commit on release/upcoming']);
    const upcomingSha = runGit(repoDir, ['rev-parse', 'HEAD']).toLowerCase();

    const storage = new FilesystemStorageAdapter(repoDir, {
      dataDir: hubDir,
      projectCode: 'Sleep',
      allowedProjects: ['Sleep'],
    });
    await storage.registerProject({ code: 'Sleep', name: 'Sleep' });

    const ticket = await storage.createTicket({
      projectCode: 'Sleep',
      title: 'Sleep Follow-up Ticket',
      branch: 'ticket/Sleep-185-context-engine-wave1',
      commits: [wave1Sha.slice(0, 8)],
    });
    expect(ticket.meta.branch).toBe('ticket/Sleep-185-context-engine-wave1');

    // Attach new commit from release/upcoming WITHOUT passing branch in updateTicket
    const updated = await storage.updateTicket('Sleep-1', {
      commits: [upcomingSha.slice(0, 8)],
    });
    // Durable meta.branch stays intact
    expect(updated.meta.branch).toBe('ticket/Sleep-185-context-engine-wave1');
    const attachedUpcoming = updated.meta.commits?.find((c) => c.sha === upcomingSha);
    expect(attachedUpcoming).toBeDefined();
    // Attached commit resolves its actual Git branch, NOT the older meta.branch
    expect(attachedUpcoming!.branch).toBe('release/upcoming');

    // Attaching an unknown/external SHA without passing branch does NOT stamp stale meta.branch
    const updatedUnknown = await storage.updateTicket('Sleep-1', {
      commits: ['deadbeef1234'],
    });
    const attachedUnknown = updatedUnknown.meta.commits?.find((c) => c.sha === 'deadbeef1234');
    expect(attachedUnknown).toBeDefined();
    expect(attachedUnknown!.branch).toBeUndefined();

    // Explicitly passing branch in updateTicket DOES stamp the explicit branch
    const updatedExplicit = await storage.updateTicket('Sleep-1', {
      branch: 'hotfix/explicit-override',
      commits: ['cafebabe5678'],
    });
    const attachedExplicit = updatedExplicit.meta.commits?.find((c) => c.sha === 'cafebabe5678');
    expect(attachedExplicit?.branch).toBe('hotfix/explicit-override');
  });
});
