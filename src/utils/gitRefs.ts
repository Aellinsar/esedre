import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { TicketCommitRef, TicketPullRequestRef } from '../types.js';
import { normalizeDashesAndMojibake } from './formatter.js';
import { detectGitBranch } from './identity.js';

export type GitForgeKind = 'github' | 'gitlab' | 'bitbucket' | 'gitea';

interface CachedRemoteEntry {
  url: string | undefined;
  expiresAt: number;
}

const remoteOriginCache = new Map<string, CachedRemoteEntry>();
const REMOTE_CACHE_TTL_MS = 10_000;

export function clearGitRemoteCache(): void {
  remoteOriginCache.clear();
}

function isClearValue(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    return lower === '' || lower === 'none' || lower === 'null' || lower === 'clear' || lower === '-';
  }
  return false;
}

/**
 * Normalizes SSH, git://, and HTTPS remote URLs into a clean web base URL
 * (e.g. "https://github.com/Aellinsar/esedre"), stripping embedded credentials and ".git".
 */
export function normalizeRepoWebUrl(rawRemoteUrl?: string | null): string | undefined {
  if (isClearValue(rawRemoteUrl)) return undefined;
  const trimmed = String(rawRemoteUrl).trim();
  if (!trimmed) return undefined;

  // 1. SCP-style SSH remote: git@github.com:owner/repo.git or user@gitlab.example.com:group/sub/repo.git
  // Guard against Windows drive paths (e.g. C:\repo) by requiring a dot or "localhost" in host and no backslashes.
  const scpMatch = trimmed.match(/^(?:[a-zA-Z0-9._-]+@)?([a-zA-Z0-9.-]+):(?![/\\]|\d+\/)([^\s\\]+)$/);
  if (scpMatch && (scpMatch[1].includes('.') || scpMatch[1].toLowerCase() === 'localhost')) {
    const host = scpMatch[1];
    const cleanPath = cleanRepoPath(scpMatch[2]);
    if (!cleanPath) return undefined;
    return `https://${host}/${cleanPath}`;
  }

  // 2. Standard URL schemes: https://, http://, ssh://, git+ssh://, git+https://, git://
  const normalizedScheme = trimmed.replace(/^git\+/i, '');
  if (/^(?:https?|ssh|git):\/\//i.test(normalizedScheme)) {
    try {
      const parsed = new URL(normalizedScheme);
      const origProtocol = parsed.protocol.toLowerCase();
      const protocol = origProtocol === 'http:' ? 'http:' : 'https:';
      // Drop custom SSH ports (e.g. ssh://git@gitlab.com:2222/org/repo.git -> https://gitlab.com/org/repo)
      const host = origProtocol === 'ssh:' || origProtocol === 'git:' ? parsed.hostname : parsed.host;
      if (!host) return undefined;
      const cleanPath = cleanRepoPath(parsed.pathname);
      if (!cleanPath) return undefined;
      return `${protocol}//${host}/${cleanPath}`;
    } catch {
      return undefined;
    }
  }

  return undefined;
}

function cleanRepoPath(rawPathname: string): string {
  let cleaned = rawPathname
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (cleaned.toLowerCase().endsWith('.git')) {
    cleaned = cleaned.slice(0, -4).replace(/\/+$/, '');
  }
  cleaned = cleaned.replace(/\/{2,}/g, '/');
  return cleaned;
}

export function extractRepoSlug(repoWebUrl?: string): string | undefined {
  if (!repoWebUrl) return undefined;
  try {
    const parsed = new URL(repoWebUrl);
    const slug = cleanRepoPath(parsed.pathname);
    return slug || undefined;
  } catch {
    return undefined;
  }
}

export function detectForgeKind(urlOrHost?: string): GitForgeKind {
  if (!urlOrHost) return 'github';
  const lower = urlOrHost.toLowerCase();
  if (lower.includes('/-/commit/') || lower.includes('/-/merge_requests/') || lower.includes('gitlab')) {
    return 'gitlab';
  }
  if (lower.includes('/pull-requests/') || lower.includes('/commits/') || lower.includes('bitbucket')) {
    return 'bitbucket';
  }
  if (
    lower.includes('/pulls/') ||
    lower.includes('codeberg.org') ||
    lower.includes('gitea') ||
    lower.includes('forgejo')
  ) {
    return 'gitea';
  }
  return 'github';
}

export function buildCommitWebUrl(repoWebUrl: string, sha: string): string {
  const base = repoWebUrl.replace(/\/+$/, '');
  const cleanSha = sha.trim().toLowerCase();
  const kind = detectForgeKind(base);
  if (kind === 'gitlab') return `${base}/-/commit/${cleanSha}`;
  if (kind === 'bitbucket') return `${base}/commits/${cleanSha}`;
  return `${base}/commit/${cleanSha}`;
}

export function buildPullRequestWebUrl(repoWebUrl: string, prNumber: number): string {
  const base = repoWebUrl.replace(/\/+$/, '');
  const kind = detectForgeKind(base);
  if (kind === 'gitlab') return `${base}/-/merge_requests/${prNumber}`;
  if (kind === 'bitbucket') return `${base}/pull-requests/${prNumber}`;
  if (kind === 'gitea') return `${base}/pulls/${prNumber}`;
  return `${base}/pull/${prNumber}`;
}

function findGitCommonDir(startDir: string): string | null {
  let current = path.resolve(startDir);
  while (true) {
    const dotGit = path.join(current, '.git');
    try {
      if (fs.existsSync(dotGit)) {
        const st = fs.statSync(dotGit);
        if (st.isDirectory()) {
          return dotGit;
        }
        if (st.isFile()) {
          const raw = fs.readFileSync(dotGit, 'utf-8');
          const match = raw.match(/^gitdir:\s*(.+)$/im);
          if (match?.[1]) {
            const gitDir = path.resolve(current, match[1].trim());
            const commonDirFile = path.join(gitDir, 'commondir');
            if (fs.existsSync(commonDirFile)) {
              const relCommon = fs.readFileSync(commonDirFile, 'utf-8').trim();
              if (relCommon) {
                return path.resolve(gitDir, relCommon);
              }
            }
            return gitDir;
          }
        }
      }
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function readOriginUrlFromGitConfig(gitCommonDir: string): string | undefined {
  const cfgPath = path.join(gitCommonDir, 'config');
  if (!fs.existsSync(cfgPath)) return undefined;
  try {
    const lines = fs.readFileSync(cfgPath, 'utf-8').split(/\r?\n/);
    let inOrigin = false;
    let firstRemoteUrl: string | undefined;
    let inAnyRemote = false;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      const secMatch = line.match(/^\[([^\]]+)\]$/);
      if (secMatch) {
        const header = secMatch[1].trim();
        inOrigin = /^remote\s+"origin"$/i.test(header);
        inAnyRemote = /^remote\s+"[^"]+"$/i.test(header);
        continue;
      }
      if (inOrigin || inAnyRemote) {
        const kvMatch = line.match(/^url\s*=\s*(.+)$/i);
        if (kvMatch?.[1]) {
          const rawVal = kvMatch[1].trim().replace(/^"(.*)"$/, '$1');
          if (inOrigin) return rawVal;
          if (!firstRemoteUrl) firstRemoteUrl = rawVal;
        }
      }
    }
    return firstRemoteUrl;
  } catch {
    return undefined;
  }
}

export function detectGitRepoWebUrl(repoDir?: string): string | undefined {
  if (!repoDir) return undefined;
  const resolvedDir = path.resolve(repoDir);
  const now = Date.now();
  const cached = remoteOriginCache.get(resolvedDir);
  if (cached && cached.expiresAt > now) {
    return cached.url;
  }

  let detected: string | undefined;
  try {
    if (fs.existsSync(resolvedDir)) {
      const gitCommonDir = findGitCommonDir(resolvedDir);
      if (gitCommonDir) {
        const rawFromConfig = readOriginUrlFromGitConfig(gitCommonDir);
        if (rawFromConfig) {
          detected = normalizeRepoWebUrl(rawFromConfig);
        }
        if (!detected) {
          try {
            const out = execFileSync('git', ['config', '--get', 'remote.origin.url'], {
              cwd: resolvedDir,
              stdio: ['ignore', 'pipe', 'ignore'],
              encoding: 'utf-8',
              timeout: 1500,
              windowsHide: true,
            }).trim();
            if (out) {
              detected = normalizeRepoWebUrl(out);
            }
          } catch {}
        }
      }
    }
  } catch {}

  remoteOriginCache.set(resolvedDir, {
    url: detected,
    expiresAt: now + REMOTE_CACHE_TTL_MS,
  });
  return detected;
}

export interface ResolvedGitCommitDetails {
  sha: string;
  shortSha: string;
  message?: string;
  branch?: string;
}

export function detectCommitBranch(repoDir: string, sha: string): string | undefined {
  if (!repoDir || !sha) return undefined;
  const resolvedDir = path.resolve(repoDir);
  if (!fs.existsSync(resolvedDir) || !findGitCommonDir(resolvedDir)) {
    return undefined;
  }

  const runGitLines = (args: string[]): string[] => {
    try {
      const out = execFileSync('git', args, {
        cwd: resolvedDir,
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf-8',
        timeout: 1500,
        windowsHide: true,
      });
      return out
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('('));
    } catch {
      return [];
    }
  };

  const containingBranches = runGitLines([
    'branch',
    '--contains',
    sha,
    '--format=%(refname:short)',
  ]);

  if (containingBranches.length === 1) {
    return containingBranches[0];
  }

  if (containingBranches.length > 1) {
    const currentBranch = detectGitBranch(resolvedDir);
    const pointingBranches = runGitLines([
      'branch',
      '--points-at',
      sha,
      '--format=%(refname:short)',
    ]);
    if (currentBranch && pointingBranches.includes(currentBranch)) {
      return currentBranch;
    }
    if (pointingBranches.length === 1) {
      return pointingBranches[0];
    }
    if (currentBranch && containingBranches.includes(currentBranch)) {
      return currentBranch;
    }
    const nameRevLines = runGitLines([
      'name-rev',
      '--name-only',
      '--no-undefined',
      '--refs=refs/heads/*',
      sha,
    ]);
    if (nameRevLines.length > 0) {
      const candidate = nameRevLines[0].replace(/[~^].*$/, '').trim();
      if (candidate && containingBranches.includes(candidate)) {
        return candidate;
      }
    }
    return containingBranches[0];
  }

  // Fallback for detached HEAD or remote-only commits
  const remoteBranches = runGitLines([
    'branch',
    '-r',
    '--contains',
    sha,
    '--format=%(refname:short)',
  ])
    .filter((b) => !b.endsWith('/HEAD'))
    .map((b) => b.replace(/^origin\//, ''));
  if (remoteBranches.length > 0) {
    return remoteBranches[0];
  }

  return undefined;
}

export function resolveLocalCommitInfo(
  repoDir?: string,
  rev: string = 'HEAD'
): ResolvedGitCommitDetails | null {
  if (!repoDir) return null;
  const resolvedDir = path.resolve(repoDir);
  if (!fs.existsSync(resolvedDir) || !findGitCommonDir(resolvedDir)) {
    return null;
  }
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%H%n%h%n%s', rev], {
      cwd: resolvedDir,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf-8',
      timeout: 2000,
      windowsHide: true,
    })
      .replace(/\r\n/g, '\n')
      .trim();
    if (!out) return null;
    const [fullShaRaw, shortShaRaw, subjectRaw] = out.split('\n');
    const sha = (fullShaRaw || '').trim().toLowerCase();
    if (!/^[0-9a-f]{7,64}$/.test(sha)) return null;
    const shortSha = (shortShaRaw || sha.slice(0, 7)).trim().toLowerCase();
    const cleanMsg = subjectRaw
      ? normalizeDashesAndMojibake(subjectRaw).trim().slice(0, 140)
      : undefined;
    const branch =
      rev === 'HEAD' || rev === '@'
        ? detectGitBranch(resolvedDir) || detectCommitBranch(resolvedDir, sha)
        : detectCommitBranch(resolvedDir, sha);
    return {
      sha,
      shortSha: shortSha || sha.slice(0, 7),
      ...(cleanMsg ? { message: cleanMsg } : {}),
      ...(branch ? { branch } : {}),
    };
  } catch {
    return null;
  }
}

export function parseCommitUrl(rawUrl: string): {
  sha: string;
  shortSha: string;
  repo?: string;
  repoWebUrl: string;
  url: string;
} | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const baseOrigin = `${parsed.protocol}//${parsed.host}`;
  const pathname = parsed.pathname.replace(/\/+$/, '');

  const patterns: RegExp[] = [
    /^\/(.+?)\/-\/commit\/([0-9a-fA-F]{7,64})$/,
    /^\/(.+?)\/commits\/([0-9a-fA-F]{7,64})$/,
    /^\/(.+?)\/commit\/([0-9a-fA-F]{7,64})$/,
  ];

  for (const re of patterns) {
    const m = pathname.match(re);
    if (m) {
      const repoSlug = cleanRepoPath(m[1]);
      const sha = m[2].toLowerCase();
      const repoWebUrl = `${baseOrigin}/${repoSlug}`;
      return {
        sha,
        shortSha: sha.slice(0, 7),
        repo: repoSlug || undefined,
        repoWebUrl,
        url: buildCommitWebUrl(repoWebUrl, sha),
      };
    }
  }
  return null;
}

export function parsePullRequestUrl(rawUrl: string): {
  id: string;
  number: number;
  repo?: string;
  repoWebUrl: string;
  url: string;
} | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const baseOrigin = `${parsed.protocol}//${parsed.host}`;
  const pathname = parsed.pathname.replace(/\/+$/, '');

  const patterns: RegExp[] = [
    /^\/(.+?)\/-\/merge_requests\/([1-9]\d*)$/,
    /^\/(.+?)\/pull-requests\/([1-9]\d*)$/,
    /^\/(.+?)\/pulls\/([1-9]\d*)$/,
    /^\/(.+?)\/pull\/([1-9]\d*)$/,
  ];

  for (const re of patterns) {
    const m = pathname.match(re);
    if (m) {
      const repoSlug = cleanRepoPath(m[1]);
      const num = parseInt(m[2], 10);
      const repoWebUrl = `${baseOrigin}/${repoSlug}`;
      // Preserve forge path kind from original URL
      const url =
        pathname.includes('/-/merge_requests/')
          ? `${repoWebUrl}/-/merge_requests/${num}`
          : pathname.includes('/pull-requests/')
            ? `${repoWebUrl}/pull-requests/${num}`
            : pathname.includes('/pulls/')
              ? `${repoWebUrl}/pulls/${num}`
              : `${repoWebUrl}/pull/${num}`;
      return {
        id: `#${num}`,
        number: num,
        repo: repoSlug || undefined,
        repoWebUrl,
        url,
      };
    }
  }
  return null;
}

function resolveCrossRepoBaseUrl(repoSlug: string, fallbackRepoUrl?: string): string {
  const cleanSlug = cleanRepoPath(repoSlug);
  if (fallbackRepoUrl) {
    try {
      const parsed = new URL(fallbackRepoUrl);
      return `${parsed.protocol}//${parsed.host}/${cleanSlug}`;
    } catch {}
  }
  return `https://github.com/${cleanSlug}`;
}

export interface ParseGitRefOptions {
  repoUrl?: string;
  repoDir?: string;
  author?: string;
  branch?: string;
  now?: string;
}

export function parseCommitRefInput(
  rawInput: string | Partial<TicketCommitRef>,
  options: ParseGitRefOptions = {}
): TicketCommitRef {
  const effectiveRepoUrl =
    normalizeRepoWebUrl(options.repoUrl) || detectGitRepoWebUrl(options.repoDir);
  const now = options.now || new Date().toISOString();
  const cleanAuthor = options.author ? normalizeDashesAndMojibake(options.author).trim() : undefined;
  const cleanBranchOpt =
    options.branch && !isClearValue(options.branch)
      ? normalizeDashesAndMojibake(options.branch).trim()
      : undefined;

  if (typeof rawInput === 'object' && rawInput !== null) {
    const rawShaOrUrl = String(rawInput.sha || rawInput.url || '').trim();
    if (!rawShaOrUrl) {
      throw new Error('Commit reference object must include "sha" or "url".');
    }
    const base = parseCommitRefInput(rawShaOrUrl, options);
    const cleanMsg = rawInput.message
      ? normalizeDashesAndMojibake(String(rawInput.message)).trim().slice(0, 140)
      : base.message;
    const cleanBranch = rawInput.branch
      ? normalizeDashesAndMojibake(String(rawInput.branch)).trim()
      : base.branch;
    const explicitUrl = rawInput.url ? String(rawInput.url).trim() : undefined;
    return {
      ...base,
      ...(explicitUrl ? { url: explicitUrl } : {}),
      ...(cleanMsg ? { message: cleanMsg } : {}),
      ...(cleanBranch ? { branch: cleanBranch } : {}),
      ...(rawInput.repo ? { repo: normalizeDashesAndMojibake(String(rawInput.repo)).trim() } : {}),
      addedAt: rawInput.addedAt || base.addedAt || now,
      ...(rawInput.addedBy
        ? { addedBy: normalizeDashesAndMojibake(String(rawInput.addedBy)).trim() }
        : cleanAuthor
          ? { addedBy: cleanAuthor }
          : {}),
    };
  }

  const trimmed = String(rawInput || '').trim();
  if (!trimmed) {
    throw new Error('Commit reference cannot be empty.');
  }

  // 1. HEAD / @ auto-resolution
  if (trimmed.toUpperCase() === 'HEAD' || trimmed === '@') {
    const headInfo = resolveLocalCommitInfo(options.repoDir, 'HEAD');
    if (!headInfo) {
      throw new Error(
        'Cannot resolve "--commit HEAD": no local Git repository with commits was found for this project. Pass an explicit commit SHA or URL instead.'
      );
    }
    const repo = extractRepoSlug(effectiveRepoUrl);
    return {
      sha: headInfo.sha,
      shortSha: headInfo.shortSha,
      ...(effectiveRepoUrl ? { url: buildCommitWebUrl(effectiveRepoUrl, headInfo.sha) } : {}),
      ...(headInfo.message ? { message: headInfo.message } : {}),
      ...(cleanBranchOpt || headInfo.branch ? { branch: cleanBranchOpt || headInfo.branch } : {}),
      ...(repo ? { repo } : {}),
      addedAt: now,
      ...(cleanAuthor ? { addedBy: cleanAuthor } : {}),
    };
  }

  // 2. Full HTTP(S) commit URL
  if (/^https?:\/\//i.test(trimmed)) {
    const parsedCommitUrl = parseCommitUrl(trimmed);
    if (parsedCommitUrl) {
      const localMatch =
        options.repoDir &&
        (!effectiveRepoUrl ||
          parsedCommitUrl.repoWebUrl.toLowerCase() === effectiveRepoUrl.toLowerCase())
          ? resolveLocalCommitInfo(options.repoDir, parsedCommitUrl.sha)
          : null;
      const finalSha = localMatch?.sha || parsedCommitUrl.sha;
      const resolvedBranch = cleanBranchOpt || localMatch?.branch;
      return {
        sha: finalSha,
        shortSha: finalSha.slice(0, 7),
        url: buildCommitWebUrl(parsedCommitUrl.repoWebUrl, finalSha),
        ...(localMatch?.message ? { message: localMatch.message } : {}),
        ...(resolvedBranch ? { branch: resolvedBranch } : {}),
        ...(parsedCommitUrl.repo ? { repo: parsedCommitUrl.repo } : {}),
        addedAt: now,
        ...(cleanAuthor ? { addedBy: cleanAuthor } : {}),
      };
    }

    // Generic custom review/commit URL (e.g. Gerrit / internal forge)
    try {
      const genericUrl = new URL(trimmed);
      genericUrl.username = '';
      genericUrl.password = '';
      const tail = genericUrl.pathname.replace(/\/+$/, '').split('/').pop() || 'commit';
      return {
        sha: tail,
        shortSha: tail.slice(0, 10),
        url: genericUrl.toString(),
        ...(cleanBranchOpt ? { branch: cleanBranchOpt } : {}),
        addedAt: now,
        ...(cleanAuthor ? { addedBy: cleanAuthor } : {}),
      };
    } catch {
      throw new Error(`Invalid commit URL "${trimmed}".`);
    }
  }

  // 3. Cross-repo shorthand: owner/repo@sha
  const crossRepoMatch = trimmed.match(/^([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]+)@([0-9a-fA-F]{7,64})$/);
  if (crossRepoMatch) {
    const repoSlug = cleanRepoPath(crossRepoMatch[1]);
    const sha = crossRepoMatch[2].toLowerCase();
    const targetRepoWebUrl = resolveCrossRepoBaseUrl(repoSlug, effectiveRepoUrl);
    return {
      sha,
      shortSha: sha.slice(0, 7),
      url: buildCommitWebUrl(targetRepoWebUrl, sha),
      ...(cleanBranchOpt ? { branch: cleanBranchOpt } : {}),
      repo: repoSlug,
      addedAt: now,
      ...(cleanAuthor ? { addedBy: cleanAuthor } : {}),
    };
  }

  // 4. Bare hex SHA (7..64 chars)
  if (/^[0-9a-fA-F]{7,64}$/.test(trimmed)) {
    const inputSha = trimmed.toLowerCase();
    const localInfo = resolveLocalCommitInfo(options.repoDir, inputSha);
    const finalSha = localInfo?.sha || inputSha;
    const repo = extractRepoSlug(effectiveRepoUrl);
    const resolvedBranch = cleanBranchOpt || localInfo?.branch;
    return {
      sha: finalSha,
      shortSha: finalSha.slice(0, 7),
      ...(effectiveRepoUrl ? { url: buildCommitWebUrl(effectiveRepoUrl, finalSha) } : {}),
      ...(localInfo?.message ? { message: localInfo.message } : {}),
      ...(resolvedBranch ? { branch: resolvedBranch } : {}),
      ...(repo ? { repo } : {}),
      addedAt: now,
      ...(cleanAuthor ? { addedBy: cleanAuthor } : {}),
    };
  }

  throw new Error(
    `Invalid commit reference "${trimmed}". Expected a 7-40 character hex SHA, "HEAD", "owner/repo@sha", or a commit URL.`
  );
}

export function parsePullRequestRefInput(
  rawInput: string | number | Partial<TicketPullRequestRef>,
  options: ParseGitRefOptions = {}
): TicketPullRequestRef {
  const effectiveRepoUrl =
    normalizeRepoWebUrl(options.repoUrl) || detectGitRepoWebUrl(options.repoDir);
  const now = options.now || new Date().toISOString();
  const cleanAuthor = options.author ? normalizeDashesAndMojibake(options.author).trim() : undefined;

  if (typeof rawInput === 'object' && rawInput !== null) {
    const seed =
      rawInput.url ||
      (rawInput.number !== undefined ? rawInput.number : undefined) ||
      rawInput.id;
    if (seed === undefined || seed === null || String(seed).trim() === '') {
      throw new Error('Pull request reference object must include "id", "number", or "url".');
    }
    const base = parsePullRequestRefInput(seed as string | number, options);
    const cleanTitle = rawInput.title
      ? normalizeDashesAndMojibake(String(rawInput.title)).trim().slice(0, 140)
      : base.title;
    const validState =
      rawInput.state === 'open' || rawInput.state === 'merged' || rawInput.state === 'closed'
        ? rawInput.state
        : base.state;
    return {
      ...base,
      ...(rawInput.id ? { id: normalizeDashesAndMojibake(String(rawInput.id)).trim() } : {}),
      ...(rawInput.number !== undefined ? { number: Number(rawInput.number) } : {}),
      ...(rawInput.url ? { url: String(rawInput.url).trim() } : {}),
      ...(cleanTitle ? { title: cleanTitle } : {}),
      ...(rawInput.repo ? { repo: normalizeDashesAndMojibake(String(rawInput.repo)).trim() } : {}),
      ...(validState ? { state: validState } : {}),
      addedAt: rawInput.addedAt || base.addedAt || now,
      ...(rawInput.addedBy
        ? { addedBy: normalizeDashesAndMojibake(String(rawInput.addedBy)).trim() }
        : cleanAuthor
          ? { addedBy: cleanAuthor }
          : {}),
    };
  }

  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) {
    throw new Error('Pull request reference cannot be empty.');
  }

  // 1. Full HTTP(S) PR / MR URL
  if (/^https?:\/\//i.test(trimmed)) {
    const parsedPrUrl = parsePullRequestUrl(trimmed);
    if (parsedPrUrl) {
      return {
        id: parsedPrUrl.id,
        number: parsedPrUrl.number,
        url: parsedPrUrl.url,
        ...(parsedPrUrl.repo ? { repo: parsedPrUrl.repo } : {}),
        addedAt: now,
        ...(cleanAuthor ? { addedBy: cleanAuthor } : {}),
      };
    }

    try {
      const genericUrl = new URL(trimmed);
      genericUrl.username = '';
      genericUrl.password = '';
      const tail = genericUrl.pathname.replace(/\/+$/, '').split('/').pop() || 'PR';
      const numMatch = tail.match(/^([1-9]\d*)$/);
      return {
        id: numMatch ? `#${numMatch[1]}` : tail,
        ...(numMatch ? { number: parseInt(numMatch[1], 10) } : {}),
        url: genericUrl.toString(),
        addedAt: now,
        ...(cleanAuthor ? { addedBy: cleanAuthor } : {}),
      };
    } catch {
      throw new Error(`Invalid pull request URL "${trimmed}".`);
    }
  }

  // 2. Cross-repo PR shorthand: owner/repo#42 or owner/repo!42
  const crossPrMatch = trimmed.match(/^([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]+)[#!]([1-9]\d*)$/);
  if (crossPrMatch) {
    const repoSlug = cleanRepoPath(crossPrMatch[1]);
    const num = parseInt(crossPrMatch[2], 10);
    const targetRepoWebUrl = resolveCrossRepoBaseUrl(repoSlug, effectiveRepoUrl);
    return {
      id: `#${num}`,
      number: num,
      url: buildPullRequestWebUrl(targetRepoWebUrl, num),
      repo: repoSlug,
      addedAt: now,
      ...(cleanAuthor ? { addedBy: cleanAuthor } : {}),
    };
  }

  // 3. Bare PR number: 42, #42, !42, PR 42, PR #42, MR !42
  const numMatch = trimmed.match(/^(?:(?:pr|mr)\s*)?[#! ]?([1-9]\d*)$/i);
  if (numMatch) {
    const num = parseInt(numMatch[1], 10);
    const repo = extractRepoSlug(effectiveRepoUrl);
    return {
      id: `#${num}`,
      number: num,
      ...(effectiveRepoUrl ? { url: buildPullRequestWebUrl(effectiveRepoUrl, num) } : {}),
      ...(repo ? { repo } : {}),
      addedAt: now,
      ...(cleanAuthor ? { addedBy: cleanAuthor } : {}),
    };
  }

  throw new Error(
    `Invalid pull request reference "${trimmed}". Expected a PR number (e.g. 42 or #42), "owner/repo#42", or a pull request URL.`
  );
}

function isHexSha(s?: string): boolean {
  return Boolean(s && /^[0-9a-f]{7,64}$/i.test(s));
}

function commitsReferToSameTarget(a: TicketCommitRef, b: TicketCommitRef): boolean {
  if (a.url && b.url && a.url.replace(/\/+$/, '').toLowerCase() === b.url.replace(/\/+$/, '').toLowerCase()) {
    return true;
  }
  const sameOrCompatibleRepo =
    !a.repo || !b.repo || a.repo.toLowerCase() === b.repo.toLowerCase();
  if (!sameOrCompatibleRepo) return false;

  const shaA = a.sha.toLowerCase();
  const shaB = b.sha.toLowerCase();
  if (shaA === shaB) return true;
  if (isHexSha(shaA) && isHexSha(shaB)) {
    return shaA.startsWith(shaB) || shaB.startsWith(shaA);
  }
  return false;
}

export function mergeCommitRefs(
  existing: TicketCommitRef[] | undefined,
  incoming: TicketCommitRef[]
): TicketCommitRef[] {
  const result: TicketCommitRef[] = (existing || []).map((c) => ({ ...c }));
  for (const next of incoming) {
    const idx = result.findIndex((cur) => commitsReferToSameTarget(cur, next));
    if (idx >= 0) {
      const cur = result[idx];
      const longerSha = next.sha.length >= cur.sha.length ? next.sha : cur.sha;
      result[idx] = {
        ...cur,
        ...next,
        sha: longerSha,
        shortSha: (next.shortSha || cur.shortSha || longerSha.slice(0, 7)).slice(0, 10),
        url:
          next.url && (!cur.url || next.sha.length >= cur.sha.length)
            ? next.url
            : cur.url || next.url,
        message: next.message || cur.message,
        branch: next.branch || cur.branch,
        repo: next.repo || cur.repo,
        addedAt: cur.addedAt || next.addedAt,
        addedBy: cur.addedBy || next.addedBy,
      };
    } else {
      result.push({ ...next });
    }
  }
  return result;
}

export function removeCommitRefs(
  existing: TicketCommitRef[] | undefined,
  queries: string[]
): TicketCommitRef[] {
  if (!existing || existing.length === 0) return [];
  const cleanQueries = queries.map((q) => String(q || '').trim()).filter(Boolean);
  if (cleanQueries.length === 0) return [...existing];
  if (cleanQueries.some((q) => ['all', 'none', '*'].includes(q.toLowerCase()))) {
    return [];
  }

  return existing.filter((c) => {
    for (const rawQ of cleanQueries) {
      const qLower = rawQ.toLowerCase().replace(/\/+$/, '');
      if (c.url && c.url.toLowerCase().replace(/\/+$/, '') === qLower) {
        return false;
      }
      const parsedUrl = /^https?:\/\//i.test(rawQ) ? parseCommitUrl(rawQ) : null;
      if (parsedUrl) {
        const targetSha = parsedUrl.sha.toLowerCase();
        const curSha = c.sha.toLowerCase();
        if (curSha.startsWith(targetSha) || targetSha.startsWith(curSha)) {
          return false;
        }
      }
      const crossMatch = rawQ.match(/^([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]+)@([0-9a-fA-F]{7,64})$/);
      if (crossMatch) {
        const qRepo = cleanRepoPath(crossMatch[1]).toLowerCase();
        const qSha = crossMatch[2].toLowerCase();
        const curSha = c.sha.toLowerCase();
        if (
          (!c.repo || c.repo.toLowerCase() === qRepo) &&
          (curSha.startsWith(qSha) || qSha.startsWith(curSha))
        ) {
          return false;
        }
      }
      if (/^[0-9a-fA-F]{7,64}$/.test(rawQ)) {
        const curSha = c.sha.toLowerCase();
        if (curSha.startsWith(qLower) || qLower.startsWith(curSha)) {
          return false;
        }
      }
      if (c.sha.toLowerCase() === qLower || (c.shortSha && c.shortSha.toLowerCase() === qLower)) {
        return false;
      }
    }
    return true;
  });
}

function prsReferToSameTarget(a: TicketPullRequestRef, b: TicketPullRequestRef): boolean {
  if (a.url && b.url && a.url.replace(/\/+$/, '').toLowerCase() === b.url.replace(/\/+$/, '').toLowerCase()) {
    return true;
  }
  const sameOrCompatibleRepo =
    !a.repo || !b.repo || a.repo.toLowerCase() === b.repo.toLowerCase();
  if (!sameOrCompatibleRepo) return false;
  if (a.number !== undefined && b.number !== undefined && a.number === b.number) {
    return true;
  }
  return a.id.trim().toLowerCase() === b.id.trim().toLowerCase();
}

export function mergePullRequestRefs(
  existing: TicketPullRequestRef[] | undefined,
  incoming: TicketPullRequestRef[]
): TicketPullRequestRef[] {
  const result: TicketPullRequestRef[] = (existing || []).map((p) => ({ ...p }));
  for (const next of incoming) {
    const idx = result.findIndex((cur) => prsReferToSameTarget(cur, next));
    if (idx >= 0) {
      const cur = result[idx];
      result[idx] = {
        ...cur,
        ...next,
        id: next.id || cur.id,
        ...(next.number !== undefined || cur.number !== undefined
          ? { number: next.number ?? cur.number }
          : {}),
        url: next.url || cur.url,
        title: next.title || cur.title,
        repo: next.repo || cur.repo,
        state: next.state || cur.state,
        addedAt: cur.addedAt || next.addedAt,
        addedBy: cur.addedBy || next.addedBy,
      };
    } else {
      result.push({ ...next });
    }
  }
  return result;
}

export function removePullRequestRefs(
  existing: TicketPullRequestRef[] | undefined,
  queries: Array<string | number>
): TicketPullRequestRef[] {
  if (!existing || existing.length === 0) return [];
  const cleanQueries = queries.map((q) => String(q ?? '').trim()).filter(Boolean);
  if (cleanQueries.length === 0) return [...existing];
  if (cleanQueries.some((q) => ['all', 'none', '*'].includes(q.toLowerCase()))) {
    return [];
  }

  return existing.filter((pr) => {
    for (const rawQ of cleanQueries) {
      const qLower = rawQ.toLowerCase().replace(/\/+$/, '');
      if (pr.url && pr.url.toLowerCase().replace(/\/+$/, '') === qLower) {
        return false;
      }
      const parsedUrl = /^https?:\/\//i.test(rawQ) ? parsePullRequestUrl(rawQ) : null;
      if (parsedUrl && pr.number !== undefined && pr.number === parsedUrl.number) {
        if (!pr.repo || !parsedUrl.repo || pr.repo.toLowerCase() === parsedUrl.repo.toLowerCase()) {
          return false;
        }
      }
      const crossMatch = rawQ.match(/^([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]+)[#!]([1-9]\d*)$/);
      if (crossMatch) {
        const qRepo = cleanRepoPath(crossMatch[1]).toLowerCase();
        const qNum = parseInt(crossMatch[2], 10);
        if (
          (!pr.repo || pr.repo.toLowerCase() === qRepo) &&
          (pr.number === qNum || pr.id.toLowerCase() === `#${qNum}`)
        ) {
          return false;
        }
      }
      const numMatch = rawQ.match(/^(?:(?:pr|mr)\s*)?[#! ]?([1-9]\d*)$/i);
      if (numMatch) {
        const qNum = parseInt(numMatch[1], 10);
        if (pr.number === qNum || pr.id.toLowerCase() === `#${qNum}` || pr.id.toLowerCase() === `!${qNum}`) {
          return false;
        }
      }
      if (pr.id.toLowerCase() === qLower) {
        return false;
      }
    }
    return true;
  });
}
