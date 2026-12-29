import React, { useState, useEffect } from 'react';
import { X, Tag, Check, AlertCircle } from 'lucide-react';
import { activePlanningProvider } from './planningClient';
import { PlannedFeature, CutReleaseResultUI } from './types';

interface CutReleaseModalProps {
  isOpen: boolean;
  onClose: () => void;
  projectCode: string;
  unreleasedTickets: PlannedFeature[];
  onCut: (result: CutReleaseResultUI) => void;
}

export const CutReleaseModal: React.FC<CutReleaseModalProps> = ({
  isOpen,
  onClose,
  projectCode,
  unreleasedTickets,
  onCut,
}) => {
  const [version, setVersion] = useState('');
  const [notes, setNotes] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setErrorMsg(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanVer = version.trim();
    if (!cleanVer) {
      setErrorMsg('Please enter a release version tag (e.g. v8.3.0).');
      return;
    }
    if (!activePlanningProvider.cutRelease) {
      setErrorMsg('Release cutting is not available in the active provider.');
      return;
    }
    setErrorMsg(null);
    setIsSubmitting(true);
    try {
      const res = await activePlanningProvider.cutRelease({
        version: cleanVer,
        project: projectCode,
        notes: notes.trim() || undefined,
      });
      setVersion('');
      setNotes('');
      onCut(res);
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to cut release.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[85vh] text-[var(--text-primary)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)]">
          <div className="flex items-center gap-2">
            <div className="p-2 rounded-xl bg-teal-500/15 text-teal-600 dark:text-teal-300 border border-teal-500/30">
              <Tag size={16} />
            </div>
            <div>
              <h3 className="text-sm font-bold text-[var(--text-primary)]">Cut Release ({projectCode})</h3>
              <p className="text-[11px] text-[var(--text-muted)]">
                Stamp {unreleasedTickets.length} unreleased completed ticket{unreleasedTickets.length === 1 ? '' : 's'} into a version tag
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--accent-bg-subtle)] cursor-pointer"
          >
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-4 overflow-y-auto flex-1">
          {errorMsg && (
            <div className="p-2.5 rounded-xl bg-rose-500/15 border border-rose-500/30 text-xs text-rose-700 dark:text-rose-300 flex items-center gap-2">
              <AlertCircle size={14} className="shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          <div className="space-y-1">
            <label className="text-xs font-bold text-[var(--text-primary)]">Release Version *</label>
            <input
              type="text"
              value={version}
              onChange={(e) => setVersion(e.target.value)}
              placeholder="e.g. v8.3.0 or 8.3.0"
              autoFocus
              className="w-full px-3 py-2 rounded-xl bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--border-accent)] text-xs font-mono text-[var(--text-primary)] focus:outline-none"
              required
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs font-bold text-[var(--text-primary)]">Release Notes Header (Optional)</label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={2}
              placeholder="Optional highlights saved in releases.json..."
              className="w-full px-3 py-2 rounded-xl bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--border-accent)] text-xs text-[var(--text-primary)] focus:outline-none resize-none"
            />
          </div>

          <div className="space-y-1.5">
            <div className="text-[11px] font-mono font-semibold text-[var(--text-muted)]">
              Tickets to stamp ({unreleasedTickets.length}):
            </div>
            <div className="max-h-44 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] divide-y divide-[var(--border-subtle)]">
              {unreleasedTickets.map((t) => (
                <div key={t.ticketId} className="px-3 py-1.5 flex items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono font-bold text-[var(--accent-primary)] shrink-0">#{t.number}</span>
                    <span className="truncate text-[var(--text-primary)]">{t.title}</span>
                  </div>
                  <span className="text-[10px] font-mono text-[var(--text-muted)] shrink-0">{t.type || t.category}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--border-subtle)]">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] text-xs font-semibold text-[var(--text-secondary)] hover:bg-[var(--accent-bg-subtle)] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting || !version.trim()}
              className="px-3.5 py-1.5 rounded-xl bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer shadow-sm"
            >
              <Check size={14} />
              <span>{isSubmitting ? 'Stamping...' : `Stamp ${version.trim() || 'Release'}`}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
