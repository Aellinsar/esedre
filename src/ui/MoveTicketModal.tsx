import React, { useState, useEffect, useMemo } from 'react';
import {
  X,
  ArrowRight,
  FolderKanban,
  Link2,
  Milestone as MilestoneIcon,
  ShieldAlert,
  Loader2,
} from 'lucide-react';
import {
  PlannedFeature,
  TicketMeta,
  ProjectDescriptor,
  Milestone,
  MoveMilestoneMode,
  MoveTicketsResultUI,
  getProjectDescriptor,
} from './types';
import { activePlanningProvider } from './planningClient';

interface MoveTicketModalProps {
  isOpen: boolean;
  onClose: () => void;
  sourceTicket: PlannedFeature;
  sourceMeta?: TicketMeta;
  initialTargetProject?: string;
  availableProjects: ProjectDescriptor[];
  milestones: Milestone[];
  defaultAuthor?: string;
  onMoved: (result: MoveTicketsResultUI) => void;
}

export const MoveTicketModal: React.FC<MoveTicketModalProps> = ({
  isOpen,
  onClose,
  sourceTicket,
  sourceMeta,
  initialTargetProject,
  availableProjects,
  milestones,
  defaultAuthor = 'Developer',
  onMoved,
}) => {
  const sourceProjectCode = useMemo(() => {
    const rawCode = sourceMeta?.project || sourceTicket.project;
    if (rawCode) return rawCode;
    const desc = getProjectDescriptor(sourceMeta?.projectId ?? sourceTicket.projectId);
    return desc?.code || '';
  }, [sourceMeta, sourceTicket]);

  const sourceKey = sourceProjectCode
    ? `${sourceProjectCode}-${sourceTicket.number}`
    : sourceTicket.ticketId;

  const destinationProjects = useMemo(
    () =>
      availableProjects.filter(
        (p) => p.code.toLowerCase() !== sourceProjectCode.toLowerCase()
      ),
    [availableProjects, sourceProjectCode]
  );

  const rawSourceMilestone = (sourceMeta?.milestone || sourceTicket.milestone || '').trim();
  const sourceMilestoneObj = useMemo(() => {
    if (!rawSourceMilestone) return null;
    const colonIdx = rawSourceMilestone.indexOf(':');
    const pref = colonIdx > 0 ? rawSourceMilestone.slice(0, colonIdx).trim().toLowerCase() : sourceProjectCode.toLowerCase();
    const target = (colonIdx > 0 ? rawSourceMilestone.slice(colonIdx + 1) : rawSourceMilestone).trim().toLowerCase();
    return (
      milestones.find(
        (m) =>
          m.project.toLowerCase() === pref &&
          (m.title.toLowerCase() === target || String(m.id).toLowerCase() === target)
      ) || null
    );
  }, [rawSourceMilestone, milestones, sourceProjectCode]);

  const sourceMilestoneTitle = sourceMilestoneObj?.title || rawSourceMilestone;

  const [targetProjectCode, setTargetProjectCode] = useState('');
  const [linkOriginal, setLinkOriginal] = useState(true);
  const [milestoneMode, setMilestoneMode] = useState<MoveMilestoneMode>('clone');
  const [selectedTargetMilestone, setSelectedTargetMilestone] = useState('');
  const [forceOverride, setForceOverride] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const targetProjectMilestones = useMemo(
    () =>
      milestones.filter(
        (m) => m.project.toLowerCase() === targetProjectCode.toLowerCase()
      ),
    [milestones, targetProjectCode]
  );

  const existingMatchingTargetMs = useMemo(() => {
    if (!sourceMilestoneTitle) return null;
    return (
      targetProjectMilestones.find(
        (m) => m.title.toLowerCase() === sourceMilestoneTitle.toLowerCase()
      ) || null
    );
  }, [targetProjectMilestones, sourceMilestoneTitle]);

  useEffect(() => {
    if (!isOpen) return;
    const validInit =
      initialTargetProject &&
      destinationProjects.find(
        (p) => p.code.toLowerCase() === initialTargetProject.toLowerCase()
      );
    const nextProj = validInit ? validInit.code : destinationProjects[0]?.code || '';
    setTargetProjectCode(nextProj);
    setLinkOriginal(true);
    setMilestoneMode(rawSourceMilestone ? 'clone' : 'clear');
    setSelectedTargetMilestone('');
    setForceOverride(false);
    setErrorMsg(null);
  }, [isOpen, initialTargetProject, destinationProjects, rawSourceMilestone]);

  useEffect(() => {
    if (milestoneMode === 'select' && targetProjectMilestones.length === 0) {
      setMilestoneMode(rawSourceMilestone ? 'clone' : 'clear');
      setSelectedTargetMilestone('');
    } else if (
      milestoneMode === 'select' &&
      selectedTargetMilestone &&
      !targetProjectMilestones.some((m) => m.title === selectedTargetMilestone)
    ) {
      setSelectedTargetMilestone(targetProjectMilestones[0]?.title || '');
    }
  }, [targetProjectMilestones, milestoneMode, selectedTargetMilestone, rawSourceMilestone]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isSubmitting, onClose]);

  if (!isOpen) return null;

  const activeLease = sourceMeta?.lease || sourceTicket.lease;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetProjectCode) {
      setErrorMsg('Please select a destination project.');
      return;
    }
    if (!activePlanningProvider.moveTickets) {
      setErrorMsg('Ticket moves are not supported by the active provider.');
      return;
    }
    if (milestoneMode === 'select' && !selectedTargetMilestone) {
      setErrorMsg(`Please select a milestone in ${targetProjectCode}.`);
      return;
    }

    setErrorMsg(null);
    setIsSubmitting(true);
    try {
      const effectiveMode: MoveMilestoneMode = rawSourceMilestone
        ? milestoneMode
        : selectedTargetMilestone
          ? 'select'
          : 'clear';

      const result = await activePlanningProvider.moveTickets({
        ticketIds: [sourceKey],
        targetProject: targetProjectCode,
        sourceProject: sourceProjectCode || undefined,
        linkOriginal,
        milestoneMode: effectiveMode,
        milestone:
          effectiveMode === 'select' ? selectedTargetMilestone : undefined,
        author: defaultAuthor,
        holder: defaultAuthor,
        force: forceOverride,
      });

      setIsSubmitting(false);
      onMoved(result);
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to move ticket.');
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in"
      onClick={() => !isSubmitting && onClose()}
    >
      <div
        className="relative w-full max-w-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh] text-[var(--text-primary)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)]">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 rounded-xl border border-indigo-500/20 shrink-0">
              <FolderKanban size={18} />
            </div>
            <div className="min-w-0">
              <h3 className="font-bold text-[var(--text-primary)] text-sm">
                Move Ticket to Another Project
              </h3>
              <p className="text-[11px] text-[var(--text-muted)] truncate">
                Clone specification, plan, and notes; close original as Rejected
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="min-w-[44px] min-h-[44px] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--accent-bg-subtle)] rounded-lg transition-colors cursor-pointer"
            aria-label="Close modal"
          >
            <X size={18} />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="p-4 overflow-y-auto space-y-4 flex-1 bg-[var(--bg-app)]">
          {errorMsg && (
            <div className="p-3 bg-rose-500/15 border border-rose-500/30 rounded-xl text-xs text-rose-800 dark:text-rose-300">
              {errorMsg}
            </div>
          )}

          {/* Source -> Target Preview */}
          <div className="p-3 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] space-y-1.5">
            <div className="flex items-center gap-2 flex-wrap text-xs font-mono font-bold">
              <span className="px-2 py-0.5 rounded-md bg-rose-500/10 text-rose-700 dark:text-rose-300 border border-rose-500/30">
                {sourceKey} (Rejected)
              </span>
              <ArrowRight size={14} className="text-[var(--text-muted)] shrink-0" />
              <span className="px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
                {targetProjectCode || 'Target'}-#new
              </span>
            </div>
            <div className="text-xs font-semibold text-[var(--text-primary)] truncate">
              {sourceMeta?.title || sourceTicket.title}
            </div>
          </div>

          {/* Destination Project Selector */}
          <div className="space-y-1.5">
            <label className="text-xs font-bold text-[var(--text-primary)] block">
              Destination Project *
            </label>
            <select
              value={targetProjectCode}
              onChange={(e) => setTargetProjectCode(e.target.value)}
              className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--border-strong)] text-xs font-mono text-[var(--text-primary)] outline-none"
            >
              {destinationProjects.map((proj) => (
                <option key={proj.code} value={proj.code}>
                  {proj.name} ({proj.code})
                </option>
              ))}
            </select>
          </div>

          {/* Link vs No-Link Option */}
          <label className="flex items-start gap-3 p-3 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] hover:border-[var(--border-strong)] cursor-pointer transition-colors">
            <input
              type="checkbox"
              checked={linkOriginal}
              onChange={(e) => setLinkOriginal(e.target.checked)}
              className="mt-0.5 rounded border-[var(--border-strong)] cursor-pointer"
            />
            <div className="space-y-0.5 text-xs">
              <div className="font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                <Link2 size={13} className="text-cyan-500 shrink-0" />
                <span>Link original and moved ticket (relates-to)</span>
              </div>
              <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
                {linkOriginal
                  ? `Creates a bi-directional relates-to link and provenance comments between ${sourceKey} and ${targetProjectCode || 'target'}.`
                  : `Leaves zero cross-project link or target-project reference on ${sourceKey} (ideal for isolated workspaces).`}
              </p>
            </div>
          </label>

          {/* Milestone Warning & Options */}
          {rawSourceMilestone ? (
            <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 space-y-2.5">
              <div className="flex items-start gap-2 text-xs text-amber-900 dark:text-amber-300">
                <ShieldAlert size={15} className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                <div>
                  <span className="font-bold">Milestone Assigned (&quot;{sourceMilestoneTitle}&quot;):</span>{' '}
                  <span>
                    {sourceKey} will be automatically unlinked from its milestone when marked Rejected. Choose how to assign the moved ticket in {targetProjectCode}:
                  </span>
                </div>
              </div>

              <div className="space-y-1.5 pl-1 text-xs">
                <label className="flex items-center gap-2.5 py-1 cursor-pointer">
                  <input
                    type="radio"
                    name="milestoneMode"
                    checked={milestoneMode === 'clone'}
                    onChange={() => setMilestoneMode('clone')}
                  />
                  <span className="text-[var(--text-primary)] font-medium">
                    {existingMatchingTargetMs
                      ? `Use matching "${existingMatchingTargetMs.title}" milestone in ${targetProjectCode}`
                      : `Clone "${sourceMilestoneTitle}" into ${targetProjectCode}`}
                  </span>
                </label>

                {targetProjectMilestones.length > 0 && (
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-2.5 py-1 cursor-pointer">
                      <input
                        type="radio"
                        name="milestoneMode"
                        checked={milestoneMode === 'select'}
                        onChange={() => {
                          setMilestoneMode('select');
                          if (!selectedTargetMilestone && targetProjectMilestones[0]) {
                            setSelectedTargetMilestone(targetProjectMilestones[0].title);
                          }
                        }}
                      />
                      <span className="text-[var(--text-primary)] font-medium">
                        Assign to an existing {targetProjectCode} milestone
                      </span>
                    </label>
                    {milestoneMode === 'select' && (
                      <select
                        value={selectedTargetMilestone}
                        onChange={(e) => setSelectedTargetMilestone(e.target.value)}
                        className="w-full min-h-[40px] px-2.5 py-1.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] text-xs font-mono text-[var(--text-primary)]"
                      >
                        {targetProjectMilestones.map((m) => (
                          <option key={`${m.project}-${m.id}`} value={m.title}>
                            {m.title} ({m.status})
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}

                <label className="flex items-center gap-2.5 py-1 cursor-pointer">
                  <input
                    type="radio"
                    name="milestoneMode"
                    checked={milestoneMode === 'keep'}
                    onChange={() => setMilestoneMode('keep')}
                  />
                  <span className="text-[var(--text-primary)] font-medium">
                    Keep cross-project milestone ({sourceProjectCode}:{sourceMilestoneTitle})
                  </span>
                </label>

                <label className="flex items-center gap-2.5 py-1 cursor-pointer">
                  <input
                    type="radio"
                    name="milestoneMode"
                    checked={milestoneMode === 'clear'}
                    onChange={() => setMilestoneMode('clear')}
                  />
                  <span className="text-[var(--text-secondary)]">
                    Clear milestone (leave unassigned)
                  </span>
                </label>
              </div>
            </div>
          ) : (
            targetProjectMilestones.length > 0 && (
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                  <MilestoneIcon size={13} className="text-indigo-500" />
                  <span>Assign Milestone in {targetProjectCode} (Optional)</span>
                </label>
                <select
                  value={selectedTargetMilestone}
                  onChange={(e) => setSelectedTargetMilestone(e.target.value)}
                  className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-[var(--bg-input)] border border-[var(--border-subtle)] text-xs font-mono text-[var(--text-primary)]"
                >
                  <option value="">None (Unassigned)</option>
                  {targetProjectMilestones.map((m) => (
                    <option key={`${m.project}-${m.id}`} value={m.title}>
                      {m.title} ({m.status})
                    </option>
                  ))}
                </select>
              </div>
            )
          )}

          {/* Active Lease Override Toggle when leased */}
          {activeLease && (
            <label className="flex items-center gap-2.5 p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={forceOverride}
                onChange={(e) => setForceOverride(e.target.checked)}
              />
              <span className="text-amber-900 dark:text-amber-300">
                Override active lease held by <strong>{activeLease.holder}</strong> and release it on move
              </span>
            </label>
          )}

          {/* Footer Actions */}
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--border-subtle)]">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="min-h-[44px] px-4 py-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--accent-bg-subtle)] text-xs font-semibold text-[var(--text-secondary)] transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting || !targetProjectCode}
              className="min-h-[44px] px-4 py-2 rounded-xl bg-[var(--accent-primary)] hover:brightness-110 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer"
            >
              {isSubmitting ? (
                <>
                  <Loader2 size={14} className="animate-spin" />
                  <span>Moving Ticket...</span>
                </>
              ) : (
                <>
                  <ArrowRight size={14} />
                  <span>Move to {targetProjectCode || 'Project'}</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
