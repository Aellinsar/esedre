import { EsedreTicket, TicketPriority, TicketType, TicketStatus, MilestoneStatus, Milestone, TicketLease, ReleaseListReport } from '../types.js';

const isColorSupported = !process.env.NO_COLOR && (process.stdout.isTTY || process.env.FORCE_COLOR);

export const colors = {
  reset: isColorSupported ? '\x1b[0m' : '',
  bold: isColorSupported ? '\x1b[1m' : '',
  dim: isColorSupported ? '\x1b[2m' : '',
  cyan: isColorSupported ? '\x1b[36m' : '',
  green: isColorSupported ? '\x1b[32m' : '',
  yellow: isColorSupported ? '\x1b[33m' : '',
  magenta: isColorSupported ? '\x1b[35m' : '',
  red: isColorSupported ? '\x1b[31m' : '',
  blue: isColorSupported ? '\x1b[34m' : '',
};

/**
 * Checks whether an input value represents an explicit clear sentinel
 * (null, empty string, "none", "clear", or "null" case-insensitively).
 */
export function isClearSentinel(val: unknown): boolean {
  if (val === null) return true;
  if (typeof val === 'string') {
    const trimmed = val.trim().toLowerCase();
    return trimmed === '' || trimmed === 'none' || trimmed === 'clear' || trimmed === 'null';
  }
  return false;
}

/**
 * Normalizes priority casing to canonical 'Critical' | 'High' | 'Medium' | 'Low'.
 */
export function normalizePriority(val?: string | null): TicketPriority | undefined {
  if (!val) return undefined;
  const lower = String(val).trim().toLowerCase();
  if (lower === 'critical') return 'Critical';
  if (lower === 'high') return 'High';
  if (lower === 'medium') return 'Medium';
  if (lower === 'low') return 'Low';

  return undefined;
}

/**
 * Normalizes ticket type/category casing to canonical 'Feature' | 'Platform' | 'Tools' | 'Idea' | 'Bug'.
 */
export function normalizeTicketType(val?: string | null): TicketType | undefined {
  if (!val) return undefined;
  const lower = String(val).trim().toLowerCase();
  if (lower === 'feature') return 'Feature';
  if (lower === 'platform') return 'Platform';
  if (lower === 'tools' || lower === 'tool') return 'Tools';
  if (lower === 'idea') return 'Idea';
  if (lower === 'bug') return 'Bug';
  return undefined;
}

export function validateTicketType(val: string): TicketType {
  const norm = normalizeTicketType(val);
  if (!norm) {
    throw new Error(`Invalid ticket type "${val}". Allowed values: Feature, Platform, Tools, Idea, Bug`);
  }
  return norm;
}

/**
 * Normalizes ticket status casing and common shorthand aliases to canonical
 * 'Planned' | 'In Development' | 'Completed' | 'Rejected'.
 */
export function normalizeTicketStatus(val?: string | null): TicketStatus | undefined {
  if (!val) return undefined;
  const lower = String(val).trim().toLowerCase();
  if (lower === 'planned') return 'Planned';
  if (
    lower === 'in development' ||
    lower === 'in-development' ||
    lower === 'in_development' ||
    lower === 'in-dev' ||
    lower === 'indev' ||
    lower === 'in progress' ||
    lower === 'in-progress' ||
    lower === 'in_progress'
  ) {
    return 'In Development';
  }
  if (lower === 'completed' || lower === 'complete') return 'Completed';
  if (lower === 'rejected') return 'Rejected';
  return undefined;
}

export function validateTicketStatus(val: string): TicketStatus {
  const norm = normalizeTicketStatus(val);
  if (!norm) {
    throw new Error(`Invalid ticket status "${val}". Allowed values: Planned, In Development, Completed, Rejected`);
  }
  return norm;
}

/**
 * Normalizes milestone status casing to canonical 'Planned' | 'Active' | 'Completed' | 'Closed'.
 */
export function normalizeMilestoneStatus(val?: string | null): MilestoneStatus | undefined {
  if (!val) return undefined;
  const lower = String(val).trim().toLowerCase();
  if (lower === 'planned') return 'Planned';
  if (lower === 'active') return 'Active';
  if (lower === 'completed' || lower === 'complete') return 'Completed';
  if (lower === 'closed') return 'Closed';
  return undefined;
}

export function validateMilestoneStatus(val: string): MilestoneStatus {
  const norm = normalizeMilestoneStatus(val);
  if (!norm) {
    throw new Error(`Invalid milestone status "${val}". Allowed values: Planned, Active, Completed, Closed`);
  }
  return norm;
}

/**
 * Normalizes Unicode dashes, Windows-1252 / ISO-8859-1 mojibake sequences,
 * and double-encoded UTF-8 characters to clean ASCII hyphens and quotes.
 * Guarantees consistent terminal output without mojibake across all platforms.
 */
const CP1252_HIGH_BYTE_TO_UTF8_OFFSET: Record<string, number> = {
  '\u20ac': 0x80,
  '\u0081': 0x81,
  '\u201a': 0x82,
  '\u0192': 0x83,
  '\u201e': 0x84,
  '\u2026': 0x85,
  '\u2020': 0x86,
  '\u2021': 0x87,
  '\u02c6': 0x88,
  '\u2030': 0x89,
  '\u0160': 0x8a,
  '\u2039': 0x8b,
  '\u0152': 0x8c,
  '\u008d': 0x8d,
  '\u017d': 0x8e,
  '\u008f': 0x8f,
  '\u0090': 0x90,
  '\u2018': 0x91,
  '\u2019': 0x92,
  '\u201c': 0x93,
  '\u201d': 0x94,
  '\u2022': 0x95,
  '\u2013': 0x96,
  '\u2014': 0x97,
  '\u02dc': 0x98,
  '\u2122': 0x99,
  '\u0161': 0x9a,
  '\u203a': 0x9b,
  '\u0153': 0x9c,
  '\u009d': 0x9d,
  '\u017e': 0x9e,
  '\u0178': 0x9f,
};

function decodeTwoByteUtf8MojibakePass(input: string): string {
  return input
    .replace(
      /\u00c3([\u0080-\u00bf\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178])/g,
      (_match, second: string) => {
        const rawCode = second.charCodeAt(0);
        const lowByte =
          rawCode >= 0x80 && rawCode <= 0xbf
            ? rawCode
            : CP1252_HIGH_BYTE_TO_UTF8_OFFSET[second];
        if (lowByte === undefined) return _match;
        return String.fromCharCode(lowByte + 0x40);
      }
    )
    .replace(/\u00c2([\u00a0-\u00bf])/g, (_match, second: string) =>
      second === '\u00a0' ? ' ' : second
    );
}

/**
 * Normalizes complexity values (including legacy numeric ratings '1'-'5')
 * to canonical 'Low' | 'Medium' | 'High'.
 */
export function normalizeComplexity(val?: string | number | null): string {
  if (val === undefined || val === null) return 'Medium';
  const rawCleaned = normalizeDashesAndMojibake(String(val)).trim();
  const cleaned = rawCleaned.toLowerCase();
  if (!cleaned || cleaned === 'undefined' || cleaned === 'null') return 'Medium';
  if (
    cleaned === 'low' ||
    cleaned === '1' ||
    cleaned === '2' ||
    cleaned === 'trivial' ||
    cleaned === 'easy' ||
    cleaned === 'simple'
  ) {
    return 'Low';
  }
  if (
    cleaned === 'medium' ||
    cleaned === 'med' ||
    cleaned === '3' ||
    cleaned === 'moderate' ||
    cleaned === 'normal'
  ) {
    return 'Medium';
  }
  if (
    cleaned === 'high' ||
    cleaned === '4' ||
    cleaned === '5' ||
    cleaned === 'complex' ||
    cleaned === 'hard' ||
    cleaned === 'critical'
  ) {
    return 'High';
  }
  return rawCleaned;
}

export function normalizeDashesAndMojibake(text: string): string;
export function normalizeDashesAndMojibake<T>(val: T): T;
export function normalizeDashesAndMojibake(val: any): any {
  if (typeof val !== 'string') return val;
  const punctuationCleaned = val
    // Double-encoded UTF-8 mojibake for dashes
    .replace(/Ã¢â‚¬â€œ|Ã¢â‚¬â€”/g, '-')
    // Double-encoded UTF-8 mojibake for quotes
    .replace(/Ã¢â‚¬[Ëœâ„¢]/g, "'")
    .replace(/Ã¢â‚¬[Å“Â ]/g, '"');
  const decoded = decodeTwoByteUtf8MojibakePass(decodeTwoByteUtf8MojibakePass(punctuationCleaned));
  return decoded
    // Double-encoded UTF-8 mojibake for dashes
    .replace(/Ã¢â‚¬â€œ|Ã¢â‚¬â€”/g, '-')
    // Double-encoded UTF-8 mojibake for quotes
    .replace(/Ã¢â‚¬[Ëœâ„¢]/g, "'")
    .replace(/Ã¢â‚¬[Å“Â ]/g, '"')
    // Windows-1252 / ISO-8859-1 mojibake of UTF-8 en-dash (0xE2 0x80 0x93 -> â€“)
    .replace(/\u00e2\u20ac\u201c|\u00e2\u0080\u0093|â€“/g, '-')
    // Windows-1252 / ISO-8859-1 mojibake of UTF-8 em-dash (0xE2 0x80 0x94 -> â€”)
    .replace(/\u00e2\u20ac\u201d|\u00e2\u0080\u0094|â€”/g, '-')
    // Windows-1252 / ISO-8859-1 mojibake of UTF-8 quotes
    .replace(/\u00e2\u20ac\u02dc|\u00e2\u20ac\u2122|â€˜|â€™/g, "'")
    .replace(/\u00e2\u20ac\u0153|\u00e2\u20ac\u009d|\u00e2\u0080\u009d|â€œ|â€\u009d|â€ /g, '"')
    // Windows-1252 / ISO-8859-1 mojibake of UTF-8 ellipsis
    .replace(/\u00e2\u20ac\u00a6|â€¦/g, '...')
    // Unicode en-dash, em-dash, horizontal bar, figure dash, and minus sign
    .replace(/[\u2012\u2013\u2014\u2015\u2212]/g, '-');
}

/**
 * Normalizes accidental double-escaped `\\n` / `\\r\\n` sequences in single-line
 * MCP or storage markdown/comment inputs (where zero real `\n` characters exist),
 * while preserving inline/fenced backtick code spans and Windows backslash paths.
 */
export function normalizeEscapedMultiline(val: string): string {
  const cleaned = normalizeDashesAndMojibake(val).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (cleaned.includes('\n')) {
    return cleaned;
  }
  if (!cleaned.includes('\\n') && !cleaned.includes('\\r\\n')) {
    return cleaned;
  }

  const segments = cleaned.split(/(```[\s\S]*?```|`[^`]*`)/g);
  return segments
    .map((seg, idx) => {
      // Odd indices are fenced or inline backtick code spans; keep literal \n intact
      if (idx % 2 === 1) return seg;

      const unescapedStructural = seg
        .replace(/\\r\\n/g, '\n')
        .replace(/\\n\\n/g, '\n\n')
        .replace(/\\n(?=\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```|\|))/g, '\n')
        .replace(/(^|[^\s.\\])([.!?;\)\]"'])\s*\\n/g, '$1$2\n');

      if (/[A-Za-z]:\\|\.\\|\.\.\\/.test(unescapedStructural)) {
        return unescapedStructural;
      }
      return unescapedStructural.replace(/\\n/g, '\n');
    })
    .join('');
}

export function normalizeTicketFields(ticket: EsedreTicket): EsedreTicket {
  if (!ticket) return ticket;
  if (ticket.meta) {
    if (ticket.meta.title) ticket.meta.title = normalizeDashesAndMojibake(ticket.meta.title);
    if (ticket.meta.estimatedEffort) {
      ticket.meta.estimatedEffort = normalizeDashesAndMojibake(ticket.meta.estimatedEffort);
      const lower = ticket.meta.estimatedEffort.trim().toLowerCase();
      if (lower === 'undefined' || lower === 'null' || lower === '') {
        delete ticket.meta.estimatedEffort;
      }
    }
    if (ticket.meta.complexity) ticket.meta.complexity = normalizeComplexity(ticket.meta.complexity);
    if (ticket.meta.milestone) ticket.meta.milestone = normalizeDashesAndMojibake(ticket.meta.milestone);
    if (ticket.meta.release) ticket.meta.release = normalizeDashesAndMojibake(ticket.meta.release).trim();
    if (ticket.meta.featureFlag) ticket.meta.featureFlag = normalizeDashesAndMojibake(ticket.meta.featureFlag);
    if (ticket.meta.inheritedFeatureFlag) ticket.meta.inheritedFeatureFlag = normalizeDashesAndMojibake(ticket.meta.inheritedFeatureFlag);
    if (ticket.meta.priority) {
      const norm = normalizePriority(ticket.meta.priority);
      if (norm) {
        ticket.meta.priority = norm;
      } else {
        delete ticket.meta.priority;
      }
    }
  }
  if (ticket.detail) {
    if (ticket.detail.title) ticket.detail.title = normalizeDashesAndMojibake(ticket.detail.title);
    if (ticket.detail.complexity) ticket.detail.complexity = normalizeComplexity(ticket.detail.complexity);
    if (ticket.detail.estimatedEffort) {
      ticket.detail.estimatedEffort = normalizeDashesAndMojibake(ticket.detail.estimatedEffort);
      const lower = ticket.detail.estimatedEffort.trim().toLowerCase();
      if (lower === 'undefined' || lower === 'null' || lower === '') {
        delete ticket.detail.estimatedEffort;
      }
    }
    if (ticket.detail.summary) ticket.detail.summary = normalizeDashesAndMojibake(ticket.detail.summary);
    if (ticket.detail.milestone) ticket.detail.milestone = normalizeDashesAndMojibake(ticket.detail.milestone);
    if (ticket.detail.priority) {
      const norm = normalizePriority(ticket.detail.priority);
      if (norm) {
        ticket.detail.priority = norm;
      } else {
        delete ticket.detail.priority;
      }
    }
    if (ticket.detail.breakdown) ticket.detail.breakdown = ticket.detail.breakdown.map((b) => normalizeDashesAndMojibake(b));
    if (ticket.detail.technicalDetails) ticket.detail.technicalDetails = ticket.detail.technicalDetails.map((t) => normalizeDashesAndMojibake(t));
    if (ticket.detail.openQuestions) ticket.detail.openQuestions = ticket.detail.openQuestions.map((q) => normalizeDashesAndMojibake(q));
    if (ticket.detail.raw) ticket.detail.raw = normalizeDashesAndMojibake(ticket.detail.raw);
  }
  if (ticket.meta && !ticket.meta.estimatedEffort && ticket.detail?.estimatedEffort) {
    ticket.meta.estimatedEffort = ticket.detail.estimatedEffort;
  }
  if (ticket.planMarkdown) {
    ticket.planMarkdown = normalizeDashesAndMojibake(ticket.planMarkdown);
  }
  if (ticket.comments) {
    for (const c of ticket.comments) {
      if (c.text) c.text = normalizeDashesAndMojibake(c.text);
      if (c.author) c.author = normalizeDashesAndMojibake(c.author);
    }
  }
  if (ticket.answers) {
    for (const key of Object.keys(ticket.answers)) {
      ticket.answers[key] = normalizeDashesAndMojibake(ticket.answers[key]);
    }
  }
  if (ticket.inlineComments) {
    for (const ic of ticket.inlineComments) {
      if (ic.selectedText) ic.selectedText = normalizeDashesAndMojibake(ic.selectedText);
      if (ic.comment) ic.comment = normalizeDashesAndMojibake(ic.comment);
      if (ic.author) ic.author = normalizeDashesAndMojibake(ic.author);
    }
  }
  return ticket;
}

export function formatTicketListTable(tickets: EsedreTicket[]): string {
  if (tickets.length === 0) {
    return `${colors.dim}No tickets found matching criteria.${colors.reset}`;
  }

  const showPriority = tickets.some((t) => Boolean(t.meta.priority));
  const showRelease = tickets.some((t) => Boolean(t.meta.release));

  const rows = tickets.map((t) => {
    const id = t.projectDescriptor?.code ? `${t.projectDescriptor.code}-${t.meta.id}` : `#${t.meta.id}`;
    const project = t.projectDescriptor?.code || 'CORE';
    const type = t.meta.type || t.meta.category || 'Feature';
    const priority = t.meta.priority || '-';
    const release = t.meta.release || '-';
    const status = t.meta.status;
    const title = normalizeDashesAndMojibake(t.meta.title) + (t.isBlocked ? ` ${colors.red}[BLOCKED]${colors.reset}` : '');
    return { id, project, type, priority, release, status, title };
  });

  const idWidth = Math.max(4, ...rows.map((r) => r.id.length));
  const projWidth = Math.max(7, ...rows.map((r) => r.project.length));
  const typeWidth = Math.max(8, ...rows.map((r) => r.type.length));
  const prioWidth = showPriority ? Math.max(8, ...rows.map((r) => r.priority.length)) : 0;
  const relWidth = showRelease ? Math.max(7, ...rows.map((r) => r.release.length)) : 0;
  const statusWidth = Math.max(14, ...rows.map((r) => r.status.length));

  const headerParts = [
    pad('ID', idWidth),
    pad('Project', projWidth),
    pad('Type', typeWidth),
  ];
  if (showPriority) headerParts.push(pad('Priority', prioWidth));
  if (showRelease) headerParts.push(pad('Release', relWidth));
  headerParts.push(pad('Status', statusWidth), 'Title');
  const header = `${colors.bold}${headerParts.join('  ')}${colors.reset}`;

  const dividerParts = [
    '-'.repeat(idWidth),
    '-'.repeat(projWidth),
    '-'.repeat(typeWidth),
  ];
  if (showPriority) dividerParts.push('-'.repeat(prioWidth));
  if (showRelease) dividerParts.push('-'.repeat(relWidth));
  dividerParts.push('-'.repeat(statusWidth), '-'.repeat(40));
  const divider = `${colors.dim}${dividerParts.join('  ')}${colors.reset}`;

  const formattedRows = rows.map((r) => {
    const statusColored = colorStatus(r.status);
    const typeColored = colorType(r.type);
    const projColored = `${colors.magenta}${r.project}${colors.reset}`;
    const rowParts = [
      `${colors.bold}${pad(r.id, idWidth)}${colors.reset}`,
      pad(projColored, projWidth + (isColorSupported ? colors.magenta.length + colors.reset.length : 0)),
      pad(typeColored, typeWidth + (isColorSupported ? 9 : 0)),
    ];
    if (showPriority) {
      const prioColored = r.priority === '-' ? `${colors.dim}-${colors.reset}` : colorPriority(r.priority);
      rowParts.push(pad(prioColored, prioWidth + (isColorSupported && r.priority !== '-' ? 9 : (isColorSupported ? colors.dim.length + colors.reset.length : 0))));
    }
    if (showRelease) {
      const relColored = r.release === '-' ? `${colors.dim}-${colors.reset}` : `${colors.cyan}${r.release}${colors.reset}`;
      rowParts.push(pad(relColored, relWidth + (isColorSupported ? (r.release === '-' ? colors.dim.length : colors.cyan.length) + colors.reset.length : 0)));
    }
    rowParts.push(
      pad(statusColored, statusWidth + (isColorSupported ? 9 : 0)),
      r.title
    );
    return rowParts.join('  ');
  });

  return [header, divider, ...formattedRows].join('\n');
}

export function formatTicketDetail(ticket: EsedreTicket): string {
  const { meta, detail, comments, planMarkdown, projectDescriptor } = ticket;

  const lines: string[] = [];
  lines.push(`${colors.bold}${colors.cyan}Ticket #${meta.project ? `${meta.project}-${meta.id}` : meta.id}: ${normalizeDashesAndMojibake(meta.title)}${colors.reset}`);
  lines.push(`${colors.dim}${'='.repeat(60)}${colors.reset}`);

  lines.push(`${colors.bold}Project:${colors.reset}     ${projectDescriptor ? `${projectDescriptor.code} - ${projectDescriptor.name}` : 'Default'}`);
  lines.push(`${colors.bold}Type:${colors.reset}        ${colorType(meta.type || meta.category || 'Feature')}`);
  if (meta.priority) {
    lines.push(`${colors.bold}Priority:${colors.reset}    ${colorPriority(meta.priority)}`);
  }
  lines.push(`${colors.bold}Status:${colors.reset}      ${colorStatus(meta.status)}`);
  lines.push(`${colors.bold}Complexity:${colors.reset}  ${normalizeDashesAndMojibake(meta.complexity || 'Medium')}`);
  lines.push(`${colors.bold}Effort:${colors.reset}      ${normalizeDashesAndMojibake(meta.estimatedEffort || 'N/A')}`);
  lines.push(`${colors.bold}Submitted By:${colors.reset} ${meta.submittedBy || 'Unknown'}`);
  if (meta.milestone) {
    lines.push(`${colors.bold}Milestone:${colors.reset}   ${colors.magenta}${meta.milestone}${colors.reset}`);
  }
  if (meta.release) {
    lines.push(`${colors.bold}Release:${colors.reset}     ${colors.cyan}${normalizeDashesAndMojibake(meta.release)}${colors.reset}`);
  }
  if (meta.featureFlag) {
    const isInherited = meta.inheritedFeatureFlag && meta.inheritedFeatureFlag === meta.featureFlag;
    lines.push(`${colors.bold}Feature Flag:${colors.reset} ${colors.yellow}${meta.featureFlag}${colors.reset}${isInherited ? ` ${colors.dim}(inherited from Milestone)${colors.reset}` : ''}`);
  }
  if (meta.branch) {
    lines.push(`${colors.bold}Branch:${colors.reset}       ${colors.cyan}${normalizeDashesAndMojibake(meta.branch)}${colors.reset}`);
  }
  if (ticket.isBlocked) {
    lines.push(`${colors.bold}Dependency:${colors.reset}   ${colors.red}${colors.bold}Blocked by uncompleted ticket${colors.reset}`);
  }
  if (ticket.lease) {
    const l = ticket.lease;
    const hostInfo = l.hostname ? ` on ${l.hostname}` : '';
    const branchInfo = l.branch ? ` [branch: ${l.branch}]` : '';
    lines.push(
      `${colors.bold}Active Lease:${colors.reset} ${colors.cyan}${colors.bold}${l.holder}${colors.reset}${hostInfo}${branchInfo} ${colors.dim}(expires ${l.expiresAt})${colors.reset}`
    );
  }

  if (detail?.summary) {
    lines.push('');
    lines.push(`${colors.bold}Summary:${colors.reset}`);
    lines.push(normalizeDashesAndMojibake(detail.summary));
  }

  if (detail?.breakdown && detail.breakdown.length > 0) {
    lines.push('');
    lines.push(`${colors.bold}Feature Breakdown:${colors.reset}`);
    for (const b of detail.breakdown) {
      lines.push(`  • ${normalizeDashesAndMojibake(b)}`);
    }
  }

  if (detail?.technicalDetails && detail.technicalDetails.length > 0) {
    lines.push('');
    lines.push(`${colors.bold}Technical Details:${colors.reset}`);
    for (const t of detail.technicalDetails) {
      lines.push(`  • ${normalizeDashesAndMojibake(t)}`);
    }
  }

  if (detail?.openQuestions && detail.openQuestions.length > 0) {
    lines.push('');
    lines.push(`${colors.bold}Open Decisions & Questions:${colors.reset}`);
    detail.openQuestions.forEach((q, idx) => {
      lines.push(`  • ${normalizeDashesAndMojibake(q)}`);
      if (ticket.answers && ticket.answers[String(idx)]) {
        lines.push(`    ${colors.green}> Answer:${colors.reset} ${normalizeDashesAndMojibake(ticket.answers[String(idx)])}`);
      }
    });
  }

  if (ticket.links && ticket.links.length > 0) {
    lines.push('');
    lines.push(`${colors.bold}Linked Tickets (${ticket.links.length}):${colors.reset}`);
    for (const l of ticket.links) {
      const relFormatted =
        l.relation === 'blocks'
          ? `${colors.red}Blocks${colors.reset}`
          : l.relation === 'blocked-by'
          ? `${colors.red}Blocked by${colors.reset}`
          : l.relation === 'parent-of'
          ? `${colors.magenta}Parent of${colors.reset}`
          : l.relation === 'child-of'
          ? `${colors.magenta}Child of${colors.reset}`
          : l.relation === 'duplicates'
          ? `${colors.yellow}Duplicates${colors.reset}`
          : l.relation === 'duplicated-by'
          ? `${colors.yellow}Duplicated by${colors.reset}`
          : `${colors.cyan}Relates to${colors.reset}`;

      const blockedTag = l.isBlockedByUncompleted ? ` ${colors.red}[BLOCKED]${colors.reset}` : '';
      const titleSnippet = l.targetTitle ? ` : ${normalizeDashesAndMojibake(l.targetTitle)}` : '';
      const statusSnippet = l.targetStatus ? ` [${l.targetStatus}]` : '';
      lines.push(`  • ${relFormatted} ${colors.bold}${l.targetKey}${colors.reset}${statusSnippet}${titleSnippet}${blockedTag}`);
    }
  }

  if (meta.prs && meta.prs.length > 0) {
    lines.push('');
    lines.push(`${colors.bold}Pull Requests (${meta.prs.length}):${colors.reset}`);
    for (const pr of meta.prs) {
      const prLabel = pr.id.startsWith('#') || pr.id.startsWith('!') ? `PR ${pr.id}` : pr.id;
      const titleSnippet = pr.title ? ` : ${normalizeDashesAndMojibake(pr.title)}` : '';
      const repoSnippet = pr.repo ? ` [${pr.repo}]` : '';
      const urlSnippet = pr.url ? ` ${colors.dim}(${pr.url})${colors.reset}` : '';
      lines.push(`  • ${colors.magenta}${colors.bold}${prLabel}${colors.reset}${repoSnippet}${titleSnippet}${urlSnippet}`);
    }
  }

  if (meta.commits && meta.commits.length > 0) {
    lines.push('');
    lines.push(`${colors.bold}Commits (${meta.commits.length}):${colors.reset}`);
    for (const c of meta.commits) {
      const short = c.shortSha || c.sha.slice(0, 7);
      const repoSnippet = c.repo ? ` [${c.repo}]` : '';
      const msgSnippet = c.message ? ` : ${normalizeDashesAndMojibake(c.message)}` : '';
      const urlSnippet = c.url ? ` ${colors.dim}(${c.url})${colors.reset}` : '';
      lines.push(`  • ${colors.cyan}${colors.bold}${short}${colors.reset}${repoSnippet}${msgSnippet}${urlSnippet}`);
    }
  }

  if (planMarkdown) {
    lines.push('');
    lines.push(`${colors.bold}Implementation Plan:${colors.reset}`);
    lines.push(normalizeDashesAndMojibake(planMarkdown.trim()));
  }

  if (comments && comments.length > 0) {
    lines.push('');
    lines.push(`${colors.bold}Comments (${comments.length}):${colors.reset}`);
    for (const c of comments) {
      lines.push(`  ${colors.dim}[${c.timestamp.slice(0, 10)}]${colors.reset} ${colors.bold}${normalizeDashesAndMojibake(c.author)}:${colors.reset} ${normalizeDashesAndMojibake(c.text)}`);
    }
  }

  return lines.join('\n');
}

function pad(str: string, width: number): string {
  return str.padEnd(width, ' ');
}

function colorStatus(status: string): string {
  switch (status) {
    case 'Completed': return `${colors.green}${status}${colors.reset}`;
    case 'In Development': return `${colors.green}${status}${colors.reset}`;
    case 'Rejected': return `${colors.red}${status}${colors.reset}`;
    default: return `${colors.cyan}${status}${colors.reset}`;
  }
}

function colorType(type: string): string {
  switch (type) {
    case 'Feature': return `${colors.blue}${type}${colors.reset}`;
    case 'Platform': return `${colors.magenta}${type}${colors.reset}`;
    case 'Tools': return `${colors.yellow}${type}${colors.reset}`;
    case 'Bug': return `${colors.red}${type}${colors.reset}`;
    case 'Idea': return `${colors.green}${type}${colors.reset}`;
    default: return type;
  }
}

export function colorPriority(priority?: string): string {
  if (!priority) return '';
  switch (priority.toLowerCase()) {
    case 'critical': return `${colors.red}${colors.bold}Critical${colors.reset}`;
    case 'high': return `${colors.yellow}${colors.bold}High${colors.reset}`;
    case 'medium': return `${colors.blue}Medium${colors.reset}`;
    case 'low': return `${colors.dim}Low${colors.reset}`;
    default: return priority;
  }
}

export function formatMilestoneListTable(milestones: Milestone[], tickets?: EsedreTicket[]): string {
  if (milestones.length === 0) {
    return `${colors.dim}No milestones found.${colors.reset}`;
  }

  const rows = milestones.map((m) => {
    const id = String(m.id);
    const project = m.project;
    const title = m.title;
    const status = m.status;
    const flag = m.featureFlag || '-';
    let progress = '-';
    if (tickets) {
      const mIdLower = String(m.id).toLowerCase();
      const mTitleLower = m.title.toLowerCase();
      const mProjLower = m.project.toLowerCase();
      const mTickets = tickets.filter((t) => {
        if (!t.meta.milestone) return false;
        const msLower = t.meta.milestone.trim().toLowerCase();
        if (msLower === `${mProjLower}:${mIdLower}` || msLower === `${mProjLower}:${mTitleLower}`) {
          return true;
        }
        const prefixMatch = msLower.match(/^([a-z0-9]{1,8}):(.+)$/);
        if (prefixMatch && prefixMatch[1] !== mProjLower) {
          return false;
        }
        const tProj = (t.projectDescriptor?.code || t.meta.project || '').trim().toLowerCase();
        if (msLower === mIdLower) {
          return !tProj || tProj === mProjLower;
        }
        if (msLower === mTitleLower) {
          if (!tProj || tProj === mProjLower) return true;
          const hasLocalSameTitle = milestones.some(
            (other) => other.project.toLowerCase() === tProj && other.title.toLowerCase() === mTitleLower
          );
          return !hasLocalSameTitle;
        }
        return false;
      });
      const completed = mTickets.filter((t) => t.meta.status === 'Completed').length;
      progress = `${completed}/${mTickets.length}`;
    }
    return { id, project, status, flag, progress, title };
  });

  const idWidth = Math.max(4, ...rows.map((r) => r.id.length));
  const projWidth = Math.max(7, ...rows.map((r) => r.project.length));
  const statusWidth = Math.max(10, ...rows.map((r) => r.status.length));
  const flagWidth = Math.max(14, ...rows.map((r) => r.flag.length));
  const progWidth = Math.max(8, ...rows.map((r) => r.progress.length));

  const header = `${colors.bold}${pad('ID', idWidth)}  ${pad('Project', projWidth)}  ${pad('Status', statusWidth)}  ${pad('Umbrella Flag', flagWidth)}  ${pad('Progress', progWidth)}  Title${colors.reset}`;
  const divider = `${colors.dim}${'-'.repeat(idWidth)}  ${'-'.repeat(projWidth)}  ${'-'.repeat(statusWidth)}  ${'-'.repeat(flagWidth)}  ${'-'.repeat(progWidth)}  ${'-'.repeat(30)}${colors.reset}`;

  const formattedRows = rows.map((r) => {
    return `${colors.bold}${pad(r.id, idWidth)}${colors.reset}  ${pad(r.project, projWidth)}  ${pad(r.status, statusWidth)}  ${pad(r.flag, flagWidth)}  ${pad(r.progress, progWidth)}  ${r.title}`;
  });

  return [header, divider, ...formattedRows].join('\n');
}

export function formatLeaseListTable(leases: TicketLease[]): string {
  if (leases.length === 0) {
    return `${colors.dim}No active ticket leases.${colors.reset}`;
  }

  const lines: string[] = [];
  const header = `${pad('TICKET', 12)} ${pad('HOLDER', 22)} ${pad('HOST / AGENT', 22)} ${pad('BRANCH', 24)} ${pad('EXPIRES AT', 24)}`;
  lines.push(`${colors.bold}${colors.cyan}${header}${colors.reset}`);
  lines.push(`${colors.dim}${'-'.repeat(108)}${colors.reset}`);

  for (const l of leases) {
    const hostAgent = [l.hostname, l.agentType].filter(Boolean).join(' / ') || '-';
    const branch = l.branch || '-';
    lines.push(
      `${colors.bold}${pad(l.ticketKey, 12)}${colors.reset} ` +
      `${colors.green}${pad(l.holder.slice(0, 20), 22)}${colors.reset} ` +
      `${pad(hostAgent.slice(0, 20), 22)} ` +
      `${colors.cyan}${pad(branch.slice(0, 22), 24)}${colors.reset} ` +
      `${colors.dim}${pad(l.expiresAt, 24)}${colors.reset}`
    );
  }

  return lines.join('\n');
}

export function formatReleaseListTable(report: ReleaseListReport): string {
  const lines: string[] = [];
  lines.push(
    `${colors.bold}Unreleased Completed Queue (${report.project}):${colors.reset} ${
      report.unreleasedCompletedCount > 0
        ? `${colors.yellow}${colors.bold}${report.unreleasedCompletedCount}${colors.reset}`
        : `${colors.green}0${colors.reset}`
    }`
  );

  if (report.releases.length === 0) {
    lines.push(`${colors.dim}No stamped releases found.${colors.reset}`);
    return lines.join('\n');
  }

  lines.push('');
  const rows = report.releases.map((r) => {
    const typeSummary = Object.entries(r.countsByType || {})
      .filter(([, count]) => typeof count === 'number' && count > 0)
      .map(([type, count]) => `${type}:${count}`)
      .join(', ');
    return {
      version: r.version,
      project: r.project,
      status: r.status || '-',
      releasedAt: r.releasedAt ? r.releasedAt.slice(0, 10) : '-',
      counts: `${r.completedTickets}/${r.totalTickets}`,
      types: typeSummary || '-',
    };
  });

  const verWidth = Math.max(7, ...rows.map((r) => r.version.length));
  const projWidth = Math.max(7, ...rows.map((r) => r.project.length));
  const statusWidth = Math.max(8, ...rows.map((r) => r.status.length));
  const dateWidth = Math.max(10, ...rows.map((r) => r.releasedAt.length));
  const countWidth = Math.max(7, ...rows.map((r) => r.counts.length));

  lines.push(
    `${colors.bold}${pad('Version', verWidth)}  ${pad('Project', projWidth)}  ${pad('Status', statusWidth)}  ${pad('Date', dateWidth)}  ${pad('Done', countWidth)}  Breakdown${colors.reset}`
  );
  lines.push(
    `${colors.dim}${'-'.repeat(verWidth)}  ${'-'.repeat(projWidth)}  ${'-'.repeat(statusWidth)}  ${'-'.repeat(dateWidth)}  ${'-'.repeat(countWidth)}  ${'-'.repeat(28)}${colors.reset}`
  );

  for (const r of rows) {
    lines.push(
      `${colors.cyan}${colors.bold}${pad(r.version, verWidth)}${colors.reset}  ${pad(r.project, projWidth)}  ${pad(r.status, statusWidth)}  ${colors.dim}${pad(r.releasedAt, dateWidth)}${colors.reset}  ${pad(r.counts, countWidth)}  ${r.types}`
    );
  }

  return lines.join('\n');
}
