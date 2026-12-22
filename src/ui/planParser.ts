import {
  ProjectName,
  getProjectDescriptor,
  PlannedFeature,
  TicketMeta,
  TicketType,
  TicketCategory,
} from './types';

export const MAX_TICKET_TITLE_LENGTH = 48;

export interface FeatureFlagCandidate {
  name: string;
  description: string;
  projectId?: number;
  project?: ProjectName;
}

export interface MajorIdea {
  id: string;
  title: string;
  details: string;
  why: string;
}

export interface ParsedPlanData {
  plannedFeatures: PlannedFeature[];
  featureFlags: FeatureFlagCandidate[];
  majorIdeas: MajorIdea[];
  rawMarkdown: string;
}

const INLINE_SUMMARY_META_LINE_RE =
  /^[ \t]*\*\*(?:Project|Type|Category|Priority|Milestone|Complexity|(?:Estimated\s+)?Effort|Status|(?:Feature\s+)?Flag|Submitted\s+By)\*\*:\s*[^\n]*$/i;

function stripSummaryInlineMetadata(text: string): string {
  if (!text) return '';
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let end = lines.length;
  let hadTrailingDivider = false;

  while (end > 0) {
    const trimmed = lines[end - 1].trim();
    if (!trimmed) {
      end--;
    } else if (/^---+\s*$/.test(trimmed)) {
      hadTrailingDivider = true;
      end--;
    } else {
      break;
    }
  }

  let scan = end;
  let metaLineCount = 0;
  let firstMetaIdx = -1;
  while (scan > 0) {
    const rawLine = lines[scan - 1];
    const trimmed = rawLine.trim();
    if (!trimmed || /^---+\s*$/.test(trimmed)) {
      scan--;
      continue;
    }
    if (INLINE_SUMMARY_META_LINE_RE.test(rawLine)) {
      metaLineCount++;
      firstMetaIdx = scan - 1;
      scan--;
      continue;
    }
    break;
  }

  if (firstMetaIdx >= 0) {
    const precededByBlankOrDivider =
      firstMetaIdx === 0 ||
      !lines[firstMetaIdx - 1].trim() ||
      /^---+\s*$/.test(lines[firstMetaIdx - 1].trim());
    if (precededByBlankOrDivider && (metaLineCount >= 2 || (metaLineCount >= 1 && hadTrailingDivider))) {
      end = firstMetaIdx;
      while (end > 0) {
        const trimmed = lines[end - 1].trim();
        if (!trimmed || /^---+\s*$/.test(trimmed)) {
          end--;
        } else {
          break;
        }
      }
    }
  }

  let start = 0;
  while (start < end) {
    const trimmed = lines[start].trim();
    if (!trimmed || /^---+\s*$/.test(trimmed)) {
      start++;
    } else {
      break;
    }
  }

  return lines.slice(start, end).join('\n').trim();
}

export function parsePlannedWorkMarkdown(
  raw: string = '',
  includeModularTickets = true,
  overrideDetailsMap?: Record<string, string>,
  overrideMetasMap?: Record<string, TicketMeta>
): ParsedPlanData {
  const plannedFeatures: PlannedFeature[] = [];
  const featureFlags: FeatureFlagCandidate[] = [];
  const majorIdeas: MajorIdea[] = [];

  if (raw) {
    const sections = raw.split(/(?=\n## )/);

    for (const section of sections) {
      const trimmed = section.trim();
      if (!trimmed) continue;

      const cleaned = trimmed.replace(/^##+\s*/, '');
      const firstLineEnd = cleaned.indexOf('\n');
      const headerLine = firstLineEnd !== -1 ? cleaned.substring(0, firstLineEnd).trim() : cleaned;
      const body = firstLineEnd !== -1 ? cleaned.substring(firstLineEnd + 1).trim() : '';

      const featureMatch = headerLine.match(/^Planned Feature (\d+):\s*(.*)$/i);
      if (featureMatch) {
        const number = parseInt(featureMatch[1], 10);
        const title = featureMatch[2];

        const complexityMatch = body.match(/\*\*Complexity\*\*:\s*([^\n]+)/i);
        const flagMatch = body.match(/\*\*(?:Feature\s*)?Flag\*\*:\s*`?([a-z0-9_]+)`?/i);
        const featureFlag = flagMatch ? flagMatch[1].trim() : undefined;

        let rationale: string | undefined;
        const rationaleMatch = body.match(/### Rationale\s*\n([\s\S]*?)(?=\n#|\n---|\n$)/i);
        if (rationaleMatch) {
          rationale = rationaleMatch[1].trim();
        }

        const breakdown: string[] = [];
        const breakdownMatch = body.match(/### (?:Feature|Task|Fix|Implementation) Breakdown\s*\n([\s\S]*?)(?=\n#|\n---|\n$)/i);
        if (breakdownMatch) {
          const breakdownLines = breakdownMatch[1].split('\n');
          let currentItem = '';
          for (const line of breakdownLines) {
            const itemMatch = line.match(/^\d+\.\s*(.*)$/);
            if (itemMatch) {
              if (currentItem) breakdown.push(currentItem);
              currentItem = itemMatch[1].trim();
            } else if (line.trim().startsWith('-')) {
              currentItem += (currentItem ? '\n  ' : '') + line.trim();
            } else if (currentItem && line.trim()) {
              currentItem += ' ' + line.trim();
            }
          }
          if (currentItem) breakdown.push(currentItem);
        }

        const techDetails: string[] = [];
        const openQuestions: string[] = [];
        const techMatch = body.match(/### Technical Details?\s*&\s*Open Questions?\s*\n([\s\S]*?)(?=\n#|\n---|\n$)/i);
        if (techMatch) {
          const lines = techMatch[1].split('\n');
          for (const line of lines) {
            const lineTrimmed = line.trim();
            if (/^[-*•]\s*\*\*Open Questions?\*\*:/i.test(lineTrimmed)) {
              openQuestions.push(lineTrimmed.replace(/^[-*•]\s*\*\*Open Questions?\*\*:\s*/i, ''));
            } else if (/^[-*•]\s*\*\*Technical Details?\*\*:/i.test(lineTrimmed)) {
              techDetails.push(lineTrimmed.replace(/^[-*•]\s*\*\*Technical Details?\*\*:\s*/i, ''));
            } else if (lineTrimmed.startsWith('- ')) {
              techDetails.push(lineTrimmed.replace(/^- /, ''));
            }
          }
        }

        const typeMatch = body.match(/\*\*(?:Type|Category)\*\*:\s*([^\n]+)/i);
        const typeText = typeMatch ? typeMatch[1].trim() : '';
        let type: TicketType = 'Feature';
        if (typeText.toLowerCase().includes('bug')) {
          type = 'Bug';
        } else if (typeText.toLowerCase().includes('idea')) {
          type = 'Idea';
        } else if (typeText.toLowerCase().includes('tool')) {
          type = 'Tools';
        } else if (typeText.toLowerCase().includes('platform') || typeText.toLowerCase().includes('technical')) {
          type = 'Platform';
        }

        const isCompleted = headerLine.toLowerCase().includes('(completed)') || body.toLowerCase().includes('status: completed');
        const cleanTitle = title.replace(/\s*\([^)]*completed[^)]*\)/i, '').trim();

        plannedFeatures.push({
          id: `feature-${number}`,
          number,
          ticketId: String(number),
          title: cleanTitle,
          type,
          category: type,
          complexity: complexityMatch ? complexityMatch[1].trim() : 'Medium',
          rationale,
          breakdown,
          technicalDetails: techDetails.length > 0 ? techDetails : undefined,
          openQuestions: openQuestions.length > 0 ? openQuestions : undefined,
          isCompleted: isCompleted ? true : undefined,
          featureFlag,
          projectId: undefined,
          project: undefined,
        });
      }
    }
  }

  // Construct features from modular tickets
  if (includeModularTickets) {
    const metasMap = overrideMetasMap || {};
    const detailsMap = overrideDetailsMap || {};

    for (const ticketId in metasMap) {
      const meta = metasMap[ticketId];
      if (!meta) continue;

      let num = meta.id;
      if (num === undefined) {
        const parsed = parseInt(ticketId.replace(/^[a-zA-Z0-9]+[-_:]/, ''), 10);
        num = isNaN(parsed) ? parseInt(ticketId, 10) : parsed;
      }
      if (isNaN(num)) continue;

      const detailRaw = (detailsMap[ticketId] || '').replace(/^\uFEFF/, '');

      const rationaleMatch = detailRaw.match(/(?:##|###)\s*(?:Summary|Rationale)\s*\n([\s\S]*?)(?=\n##|\n###|\n#|$)/i) || detailRaw.match(/(?:##|###)\s*(?:Problem(?:\s+Statement)?|Overview|Background|Context|Motivation|Description|Issue|Symptom|Goal|Objective|Executive\s+Summary)\s*\n([\s\S]*?)(?=\n##|\n###|\n#|$)/i);

      const breakdown: string[] = [];
      const bdMatch = detailRaw.match(/(?:##|###)\s*(?:(?:Feature|Task|Fix|Implementation|Work|Scope|Deliverables?|Action|Change|Step|Requirement|Component|Module|Design|Architecture|Bug)\s+Breakdown|Breakdown|Proposed\s+(?:Solutions?|Fix(?:es)?|Changes?|Approach|Implementation|Design|Plan|Work|Resolution)|Solutions?|Proposals?|Resolution|Deliverables?|Action\s+Items?|Steps?|Implementation\s+Steps?|Reproduction\s+Steps?|Steps?\s+to\s+Reproduce|Repro\s+Steps?|Requirements?|Acceptance\s+Criteria|Scope|Changes?|Key\s+Changes?|What\s+Changed|Objectives?|Goals?|Tasks?|Todo|To-Do|Work\s+Items?)\s*\n([\s\S]*?)(?=\n##|\n###|\n#|$)/i);
      if (bdMatch) {
        const lines = bdMatch[1].split('\n');
        let currentItem = '';
        for (const line of lines) {
          const itemMatch = line.match(/^\d+\.\s*(.*)$/);
          if (itemMatch) {
            if (currentItem) breakdown.push(currentItem);
            currentItem = itemMatch[1].trim();
          } else if (line.trim().startsWith('-') || line.trim().startsWith('*') || line.trim().startsWith('•')) {
            if (currentItem) {
              currentItem += '\n  ' + line.trim();
            } else {
              breakdown.push(line.trim().replace(/^[-*•]\s*/, ''));
            }
          } else if (currentItem && line.trim()) {
            currentItem += ' ' + line.trim();
          }
        }
        if (currentItem) breakdown.push(currentItem);
      }

      const techDetails: string[] = [];
      const openQuestions: string[] = [];
      const techMatch = detailRaw.match(/(?:##|###)\s*Technical Details?\s*&\s*Open Questions?\s*\n([\s\S]*?)(?=\n##|\n###|\n#|$)/i);
      if (techMatch) {
        const lines = techMatch[1].split('\n');
        for (const line of lines) {
          const lineTrimmed = line.trim();
          if (/^[-*•]\s*\*\*Open Questions?\*\*:/i.test(lineTrimmed)) {
            const q = lineTrimmed.replace(/^[-*•]\s*\*\*Open Questions?\*\*:\s*/i, '').trim();
            if (q && !/^(?:None|None recorded at initialization|N\/A)\.?$/i.test(q)) {
              openQuestions.push(q);
            }
          } else if (/^[-*•]\s*\*\*Technical Details?\*\*:/i.test(lineTrimmed)) {
            const td = lineTrimmed.replace(/^[-*•]\s*\*\*Technical Details?\*\*:\s*/i, '').trim();
            if (td && !/^Architecture specifications to be documented\.?$/i.test(td)) {
              techDetails.push(td);
            }
          } else if (lineTrimmed.startsWith('- ') || lineTrimmed.startsWith('* ') || lineTrimmed.startsWith('• ')) {
            const td = lineTrimmed.replace(/^[-*•]\s*/, '').trim();
            if (td && !/^Architecture specifications to be documented\.?$/i.test(td)) {
              techDetails.push(td);
            }
          }
        }
      }

      const standaloneTechMatch = detailRaw.match(/(?:##|###)\s*(?:Technical Details?(?!\s*&\s*Open Questions?)(?:\s*&\s*Architecture)?|Architecture(?:\s*(?:&|and)\s*(?:Design|Technical\s+Details?))?|Root\s+Cause(?:\s*(?:&|and)\s*[^\n]+|\s+Analysis)?|Technical\s+(?:Approach|Notes?|Analysis|Context|Background|Design|Specifications?|Specs?)|Implementation\s+(?:Details?|Notes?|Approach|Design)|Design(?:\s+Notes?|\s+Details?)?|Verification(?:\s+Plan|\s+Steps?|\s+Notes?)?|Testing(?:\s+Plan|\s+Strategy|\s+Notes?)?|Impact(?:\s+Analysis)?|Edge\s+Cases?|Risks?(?:\s*(?:&|and)\s*Mitigations?)?)\s*\n([\s\S]*?)(?=\n##|\n###|\n#|$)/i);
      if (standaloneTechMatch) {
        const lines = standaloneTechMatch[1].split('\n');
        for (const line of lines) {
          const lineTrimmed = line.trim();
          if (/^[-*•]\s*\*\*Open Questions?\*\*:/i.test(lineTrimmed)) {
            const q = lineTrimmed.replace(/^[-*•]\s*\*\*Open Questions?\*\*:\s*/i, '').trim();
            if (q && !/^(?:None|None recorded at initialization|N\/A)\.?$/i.test(q)) {
              openQuestions.push(q);
            }
          } else if (lineTrimmed.startsWith('- ') || lineTrimmed.startsWith('* ') || lineTrimmed.startsWith('• ')) {
            const td = lineTrimmed.replace(/^[-*•]\s*/, '').replace(/^\*\*Technical Details?\*\*:\s*/i, '').trim();
            if (td && !/^Architecture specifications to be documented\.?$/i.test(td)) {
              techDetails.push(td);
            }
          }
        }
      }

      const standaloneOqMatch = detailRaw.match(/(?:##|###)\s*(?:Open Questions?(?:\s*&\s*Decisions)?|Decisions)\s*\n([\s\S]*?)(?=\n##|\n###|\n#|$)/i);
      if (standaloneOqMatch) {
        const lines = standaloneOqMatch[1].split('\n');
        for (const line of lines) {
          const lineTrimmed = line.trim();
          if (lineTrimmed.startsWith('- ') || lineTrimmed.startsWith('* ') || lineTrimmed.startsWith('• ')) {
            const q = lineTrimmed.replace(/^[-*•]\s*/, '').replace(/^\*\*Open Questions?\*\*:\s*/i, '').trim();
            if (q && !/^(?:None|None recorded at initialization|N\/A)\.?$/i.test(q)) {
              openQuestions.push(q);
            }
          }
        }
      }

      const metaSummary = typeof (meta as any).summary === 'string' && (meta as any).summary.trim()
        ? (meta as any).summary.trim()
        : undefined;
      const effectiveRationale = rationaleMatch
        ? stripSummaryInlineMetadata(
            rationaleMatch[1].trim().replace(/^Summary to be defined\.?[ \t]*\r?\n+(?=\S)/i, '').trim()
          )
        : (!bdMatch && !techMatch && !standaloneTechMatch && !standaloneOqMatch && detailRaw)
        ? detailRaw.trim()
        : metaSummary;

      const projDesc =
        getProjectDescriptor(meta.projectId ?? (meta.project as string | number)) ||
        getProjectDescriptor(1);
      const projectCode = projDesc?.code || meta.project || 'Prof';

      const existingIdx = plannedFeatures.findIndex(
        (pf) => pf.ticketId === ticketId || (pf.number === num && pf.projectId === projDesc?.id)
      );
      const existing = existingIdx >= 0 ? plannedFeatures[existingIdx] : undefined;

      const detailTitleMatch = detailRaw.match(/^#\s*(?:Ticket\s*#?\d+\s*:\s*|\d+\s*:\s*)?([^\n]+)/im);
      const rawTitle = (meta.title && meta.title.trim()) || (detailTitleMatch ? detailTitleMatch[1].trim() : '') || existing?.title || '';
      const effectiveTitle = rawTitle.slice(0, MAX_TICKET_TITLE_LENGTH);

      const detailTypeMatch = detailRaw.match(/\*\*(?:Type|Category)\*\*:\s*([^\n]+)/i);
      const effectiveType = meta.type || meta.category || (detailTypeMatch ? detailTypeMatch[1].trim() as TicketType : undefined) || existing?.type || existing?.category || 'Feature';

      const detailComplexityMatch = detailRaw.match(/\*\*Complexity\*\*:\s*([^\n]+)/i);
      const effectiveComplexity = meta.complexity || (detailComplexityMatch ? detailComplexityMatch[1].trim() : undefined) || existing?.complexity || 'Medium';

      const detailEffortMatch = detailRaw.match(/(?:[-*•]\s+)?\*\*(?:Estimated\s+)?Effort\*\*:\s*([^\n]+)/i);
      const rawDetailEffort = detailEffortMatch ? detailEffortMatch[1].trim() : undefined;
      const validDetailEffort = rawDetailEffort && rawDetailEffort.toLowerCase() !== 'undefined' && rawDetailEffort.toLowerCase() !== 'null' ? rawDetailEffort : undefined;
      const validMetaEffort = meta.estimatedEffort && meta.estimatedEffort !== 'undefined' && meta.estimatedEffort !== 'null' ? meta.estimatedEffort : undefined;
      const validExistingEffort = existing?.estimatedEffort && existing.estimatedEffort !== 'undefined' && existing.estimatedEffort !== 'null' ? existing.estimatedEffort : undefined;
      const effectiveEffort = validMetaEffort || validDetailEffort || validExistingEffort || '2.0 - 4.0 hours';

      const effectiveFeatureFlag = meta.featureFlag || existing?.featureFlag;
      const effectiveMilestone = meta.milestone || existing?.milestone;
      const effectiveInheritedFlag = meta.inheritedFeatureFlag || existing?.inheritedFeatureFlag;
      const isCompleted = meta.status === 'Completed' || (meta.status === undefined && existing?.isCompleted);
      const isRejected = meta.status === 'Rejected' || (meta.status === undefined && existing?.isRejected);

      const modularFeature: PlannedFeature = {
        id: `feature-${projectCode}-${num}`,
        number: num,
        ticketId,
        title: effectiveTitle,
        type: effectiveType,
        category: effectiveType,
        complexity: effectiveComplexity,
        estimatedEffort: effectiveEffort,
        rationale: effectiveRationale || existing?.rationale,
        breakdown: breakdown.length > 0 ? breakdown : (existing?.breakdown || []),
        technicalDetails: techDetails.length > 0 ? techDetails : existing?.technicalDetails,
        openQuestions: openQuestions.length > 0 ? openQuestions : existing?.openQuestions,
        featureFlag: effectiveFeatureFlag,
        milestone: effectiveMilestone,
        inheritedFeatureFlag: effectiveInheritedFlag,
        branch: meta.branch || existing?.branch,
        commits: meta.commits || existing?.commits,
        prs: meta.prs || existing?.prs,
        projectId: projDesc?.id,
        project: projectCode,
        projectDescriptor: projDesc,
        isCompleted,
        isRejected,
        rawDetail: detailRaw || existing?.rawDetail || undefined,
      };

      if (existingIdx >= 0) {
        plannedFeatures[existingIdx] = modularFeature;
      } else {
        plannedFeatures.push(modularFeature);
      }
    }
  }

  return {
    plannedFeatures: plannedFeatures.sort((a, b) => a.number - b.number),
    featureFlags,
    majorIdeas,
    rawMarkdown: raw,
  };
}
