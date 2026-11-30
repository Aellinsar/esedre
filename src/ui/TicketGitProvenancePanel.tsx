import React, { useState } from 'react';
import {
  GitCommitHorizontal,
  GitPullRequest,
  GitBranch,
  ExternalLink,
  Plus,
  Trash2,
  Check,
  X,
  Edit3,
  AlertCircle,
} from 'lucide-react';
import { TicketCommitRef, TicketPullRequestRef } from './types';
import { activePlanningProvider } from './planningClient';

export interface TicketGitProvenancePanelProps {
  ticketKey: string;
  branch?: string;
  commits?: TicketCommitRef[];
  prs?: TicketPullRequestRef[];
  repoUrl?: string;
  isOwner: boolean;
  onUpdated: () => void;
}

export const TicketGitProvenancePanel: React.FC<TicketGitProvenancePanelProps> = ({
  ticketKey,
  branch,
  commits = [],
  prs = [],
  repoUrl,
  isOwner,
  onUpdated,
}) => {
  const [commitInput, setCommitInput] = useState('');
  const [prInput, setPrInput] = useState('');
  const [branchDraft, setBranchDraft] = useState(branch || '');
  const [isEditingBranch, setIsEditingBranch] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const runMutation = async (updates: Record<string, unknown>, onSuccess?: () => void) => {
    setErrorMsg(null);
    setIsBusy(true);
    try {
      await activePlanningProvider.updateMeta(ticketKey, updates as any);
      onSuccess?.();
      onUpdated();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update Git provenance.');
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <div className="p-3.5 bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] rounded-2xl space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-bold text-[var(--text-primary)] text-xs flex items-center gap-1.5">
          <GitCommitHorizontal size={14} className="text-emerald-600 dark:text-emerald-400" />
          Code &amp; Git Provenance ({prs.length + commits.length})
        </h4>
        {repoUrl && (
          <a
            href={repoUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[10px] font-mono text-[var(--text-muted)] hover:text-[var(--accent-primary)] inline-flex items-center gap-1 transition-colors"
            title="Open project repository"
          >
            <span className="truncate max-w-[220px]">{repoUrl.replace(/^https?:\/\//i, '')}</span>
            <ExternalLink size={10} />
          </a>
        )}
      </div>

      {errorMsg && (
        <div className="p-2.5 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-600 dark:text-rose-400 text-[11px] flex items-start justify-between gap-2">
          <div className="flex items-start gap-1.5">
            <AlertCircle size={13} className="shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-rose-500 hover:text-rose-700 cursor-pointer shrink-0"
            title="Dismiss error"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Branch Row */}
      <div className="p-2.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span className="text-[10px] font-mono font-semibold text-[var(--text-muted)] uppercase shrink-0 flex items-center gap-1">
            <GitBranch size={12} className="text-teal-600 dark:text-teal-400" />
            Branch
          </span>
          {isEditingBranch ? (
            <input
              type="text"
              value={branchDraft}
              onChange={(e) => setBranchDraft(e.target.value)}
              placeholder="e.g. ticket/Esedre-131-git-provenance"
              className="flex-1 min-w-[180px] px-2.5 py-1 bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--accent-primary)] rounded-lg text-xs font-mono text-[var(--text-primary)] focus:outline-none"
            />
          ) : branch ? (
            <span className="font-mono text-[11px] font-semibold px-2 py-0.5 rounded-md bg-teal-500/10 border border-teal-500/30 text-teal-800 dark:text-teal-300 truncate">
              {branch}
            </span>
          ) : (
            <span className="text-[11px] text-[var(--text-muted)] italic">
              No durable branch recorded (auto-saved when a leased ticket completes)
            </span>
          )}
        </div>
        {isOwner && (
          <div className="flex items-center gap-1 shrink-0">
            {isEditingBranch ? (
              <>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() =>
                    runMutation({ branch: branchDraft.trim() || 'none' }, () => setIsEditingBranch(false))
                  }
                  className="px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[10px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                >
                  <Check size={11} /> Save
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBranchDraft(branch || '');
                    setIsEditingBranch(false);
                  }}
                  className="px-2 py-1 rounded-lg bg-[var(--bg-input)] text-[var(--text-muted)] hover:text-[var(--text-primary)] border border-[var(--border-subtle)] text-[10px] cursor-pointer"
                >
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setBranchDraft(branch || '');
                    setIsEditingBranch(true);
                  }}
                  className="px-2 py-1 rounded-lg bg-[var(--bg-input)] hover:bg-[var(--accent-bg-subtle)] text-[var(--text-secondary)] border border-[var(--border-subtle)] text-[10px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                >
                  <Edit3 size={11} /> {branch ? 'Edit' : 'Set Branch'}
                </button>
                {branch && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => runMutation({ branch: 'none' })}
                    className="p-1 text-[var(--text-muted)] hover:text-rose-500 rounded-lg hover:bg-rose-500/10 cursor-pointer"
                    title="Clear branch"
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Pull Requests & Commits Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {/* Pull Requests Column */}
        <div className="p-2.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-2">
          <div className="text-[11px] font-bold text-[var(--text-secondary)] flex items-center gap-1.5">
            <GitPullRequest size={12} className="text-fuchsia-600 dark:text-fuchsia-400" />
            Pull Requests ({prs.length})
          </div>
          {prs.length > 0 ? (
            <div className="space-y-1.5">
              {prs.map((pr, idx) => (
                <div
                  key={`${pr.id}-${idx}`}
                  className="px-2.5 py-1.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0 flex-1 flex items-center gap-1.5">
                    {pr.url ? (
                      <a
                        href={pr.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-mono font-semibold text-fuchsia-700 dark:text-fuchsia-300 hover:underline inline-flex items-center gap-1 shrink-0"
                      >
                        <span>PR {pr.id}</span>
                        <ExternalLink size={10} />
                      </a>
                    ) : (
                      <span className="font-mono font-semibold text-fuchsia-700 dark:text-fuchsia-300 shrink-0">
                        PR {pr.id}
                      </span>
                    )}
                    {(pr.title || pr.repo) && (
                      <span className="text-[11px] text-[var(--text-muted)] truncate">
                        {pr.title || pr.repo}
                      </span>
                    )}
                  </div>
                  {isOwner && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => runMutation({ removePrs: [pr.url || pr.id] })}
                      className="p-1 text-[var(--text-muted)] hover:text-rose-500 rounded-md hover:bg-rose-500/10 cursor-pointer shrink-0"
                      title="Unlink pull request"
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="text-[11px] text-[var(--text-muted)] py-1">No pull requests attached.</div>
          )}
          {isOwner && (
            <div className="flex items-center gap-1.5 pt-1">
              <input
                type="text"
                value={prInput}
                onChange={(e) => setPrInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && prInput.trim()) {
                    e.preventDefault();
                    runMutation({ prs: [prInput.trim()] }, () => setPrInput(''));
                  }
                }}
                placeholder="#42, org/repo#42, or PR URL"
                className="flex-1 min-w-0 px-2.5 py-1 bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--accent-primary)] rounded-lg text-[11px] font-mono text-[var(--text-primary)] focus:outline-none"
              />
              <button
                type="button"
                disabled={isBusy || !prInput.trim()}
                onClick={() => runMutation({ prs: [prInput.trim()] }, () => setPrInput(''))}
                className="px-2.5 py-1 rounded-lg bg-fuchsia-600 hover:bg-fuchsia-500 disabled:opacity-50 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0"
              >
                <Plus size={11} /> Add
              </button>
            </div>
          )}
        </div>

        {/* Commits Column */}
        <div className="p-2.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-2">
          <div className="text-[11px] font-bold text-[var(--text-secondary)] flex items-center gap-1.5">
            <GitCommitHorizontal size={12} className="text-emerald-600 dark:text-emerald-400" />
            Commits ({commits.length})
          </div>
          {commits.length > 0 ? (
            <div className="space-y-1.5">
              {commits.map((c, idx) => {
                const short = c.shortSha || c.sha.slice(0, 7);
                return (
                  <div
                    key={`${c.sha}-${idx}`}
                    className="px-2.5 py-1.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0 flex-1 flex items-center gap-1.5">
                      {c.url ? (
                        <a
                          href={c.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono font-semibold text-emerald-700 dark:text-emerald-300 hover:underline inline-flex items-center gap-1 shrink-0"
                          title={c.sha}
                        >
                          <span>{short}</span>
                          <ExternalLink size={10} />
                        </a>
                      ) : (
                        <span
                          className="font-mono font-semibold text-emerald-700 dark:text-emerald-300 shrink-0"
                          title={c.sha}
                        >
                          {short}
                        </span>
                      )}
                      {(c.message || c.repo) && (
                        <span className="text-[11px] text-[var(--text-muted)] truncate" title={c.message}>
                          {c.message || c.repo}
                        </span>
                      )}
                    </div>
                    {isOwner && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => runMutation({ removeCommits: [c.sha] })}
                        className="p-1 text-[var(--text-muted)] hover:text-rose-500 rounded-md hover:bg-rose-500/10 cursor-pointer shrink-0"
                        title="Unlink commit"
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="text-[11px] text-[var(--text-muted)] py-1">No commits attached.</div>
          )}
          {isOwner && (
            <div className="flex items-center gap-1.5 pt-1">
              <input
                type="text"
                value={commitInput}
                onChange={(e) => setCommitInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && commitInput.trim()) {
                    e.preventDefault();
                    runMutation({ commits: [commitInput.trim()] }, () => setCommitInput(''));
                  }
                }}
                placeholder="SHA, HEAD, or commit URL"
                className="flex-1 min-w-0 px-2.5 py-1 bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--accent-primary)] rounded-lg text-[11px] font-mono text-[var(--text-primary)] focus:outline-none"
              />
              <button
                type="button"
                disabled={isBusy || !commitInput.trim()}
                onClick={() => runMutation({ commits: [commitInput.trim()] }, () => setCommitInput(''))}
                className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0"
              >
                <Plus size={11} /> Add
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
