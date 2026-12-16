// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { homedir } from 'node:os';

export const SHARE_REDACTION_RULE_VERSION = 'v1';

export type PrivacySeverity = 'high' | 'medium';

export interface PrivacyFinding {
  id: string;
  ruleId: string;
  severity: PrivacySeverity;
  location: string;
  matchCount: number;
  preview: string;
}

export interface PrivacyScanResult {
  findings: PrivacyFinding[];
  highRiskCount: number;
  totalFindings: number;
  rulesTriggered: string[];
}

export interface RedactionSummary {
  applied: boolean;
  rule_version: string;
  findings_count: number;
  redacted_count: number;
  rules_triggered: string[];
}

export interface SharePrivacyOptions {
  homeDir?: string;
  redact?: boolean;
}

interface SecretRule {
  ruleId: string;
  severity: PrivacySeverity;
  pattern: RegExp;
  replace: (match: string) => string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function maskSecretForPreview(ruleId: string, match: string): string {
  if (ruleId === 'url_credentials') {
    const schemeIdx = match.indexOf('://');
    if (schemeIdx !== -1) {
      return `${match.slice(0, schemeIdx + 3)}[REDACTED:${ruleId}]@`;
    }
  }
  if (ruleId === 'local_home_path') {
    return '~/...';
  }
  if (match.length <= 8) {
    return `[REDACTED:${ruleId}]`;
  }
  return `${match.slice(0, 4)}...[REDACTED:${ruleId}]`;
}

function buildSecretRules(homeDirInput?: string): SecretRule[] {
  const rules: SecretRule[] = [
    {
      ruleId: 'private_key',
      severity: 'high',
      pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g,
      replace: () => '[REDACTED:private_key]',
    },
    {
      ruleId: 'aws_access_key',
      severity: 'high',
      pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
      replace: () => '[REDACTED:aws_access_key]',
    },
    {
      ruleId: 'github_token',
      severity: 'high',
      pattern: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
      replace: () => '[REDACTED:github_token]',
    },
    {
      ruleId: 'api_key_sk',
      severity: 'high',
      pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g,
      replace: () => '[REDACTED:api_key_sk]',
    },
    {
      ruleId: 'bearer_jwt',
      severity: 'high',
      pattern: /\bBearer\s+(?=[A-Za-z0-9\-._~+/]*[0-9._~+/=-])[A-Za-z0-9\-._~+/]{16,}=*|\bBearer\s+[A-Za-z0-9\-._~+/]{24,}=*|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      replace: () => '[REDACTED:bearer_jwt]',
    },
    {
      ruleId: 'url_credentials',
      severity: 'high',
      pattern: /\bhttps?:\/\/[^\s:/@"'<>]+:[^\s/@"'<>]+@/g,
      replace: (match: string) => {
        const schemeEnd = match.indexOf('://');
        const scheme = schemeEnd !== -1 ? match.slice(0, schemeEnd + 3) : 'https://';
        return `${scheme}[REDACTED:url_credentials]@`;
      },
    },
  ];

  const resolvedHome = (homeDirInput ?? homedir()).trim();
  const homeParts: string[] = [];
  if (resolvedHome && resolvedHome !== '/' && resolvedHome !== '\\') {
    const normalizedPosix = resolvedHome.replace(/\\/g, '/').replace(/\/+$/, '');
    const normalizedWin = resolvedHome.replace(/\//g, '\\').replace(/\\+$/, '');
    const normalizedWinJson = normalizedWin.replace(/\\/g, '\\\\');
    for (const variant of new Set([normalizedPosix, normalizedWinJson, normalizedWin].filter(Boolean))) {
      homeParts.push(escapeRegExp(variant));
    }
  }
  homeParts.push(
    '\\/(?:Users|home)\\/[A-Za-z0-9._-]+',
    '[A-Za-z]:\\\\\\\\Users\\\\\\\\[A-Za-z0-9._-]+',
    '[A-Za-z]:\\\\Users\\\\[A-Za-z0-9._-]+',
  );
  rules.push({
    ruleId: 'local_home_path',
    severity: 'medium',
    pattern: new RegExp(`(?:${homeParts.join('|')})(?=(?:\\/|\\\\\\\\|\\\\|$|[\\s"'\\x60),;:]))`, 'g'),
    replace: () => '~',
  });

  return rules;
}

function makeSnippetPreview(text: string, index: number, matchLen: number, ruleId: string, match: string): string {
  const start = Math.max(0, index - 16);
  const end = Math.min(text.length, index + matchLen + 16);
  const prefix = (start > 0 ? '...' : '') + text.slice(start, index);
  const suffix = text.slice(index + matchLen, end) + (end < text.length ? '...' : '');
  const masked = maskSecretForPreview(ruleId, match);
  return `${prefix}${masked}${suffix}`.replace(/\s+/g, ' ').trim();
}

export function scanAndRedactText(
  text: string,
  location: string,
  options: SharePrivacyOptions = {},
): { text: string; findings: PrivacyFinding[]; redactedCount: number } {
  const applyRedact = options.redact !== false;
  const rules = buildSecretRules(options.homeDir);
  const findings: PrivacyFinding[] = [];
  let findingSeq = 0;

  // Scan against the original text per rule so findings reflect all matches
  // cleanly, then apply replacements sequentially.
  for (const rule of rules) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    let matchCount = 0;
    let firstPreview = '';
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      if (matchCount === 0) {
        firstPreview = makeSnippetPreview(text, m.index, m[0].length, rule.ruleId, m[0]);
      }
      matchCount += 1;
    }
    if (matchCount > 0) {
      // Merge with existing finding for same (location, ruleId) if multiple home rules hit.
      const existing = findings.find((f) => f.location === location && f.ruleId === rule.ruleId);
      if (existing) {
        existing.matchCount += matchCount;
      } else {
        findingSeq += 1;
        findings.push({
          id: `${location}:${rule.ruleId}:${findingSeq}`,
          ruleId: rule.ruleId,
          severity: rule.severity,
          location,
          matchCount,
          preview: firstPreview,
        });
      }
    }
  }

  if (!applyRedact || findings.length === 0) {
    return { text, findings, redactedCount: 0 };
  }

  let out = text;
  let redactedCount = 0;
  for (const rule of rules) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    out = out.replace(re, (match) => {
      redactedCount += 1;
      return rule.replace(match);
    });
  }
  return { text: out, findings, redactedCount };
}

export interface ShareableRecordLike {
  kind: string;
  [key: string]: unknown;
}

const STRING_FIELDS_BY_KIND: Record<string, readonly string[]> = {
  session: ['title', 'project', 'project_path', 'git_branch'],
  message: ['text', 'cwd'],
  tool_call: ['input_json', 'file_path'],
  tool_result: ['content', 'file_path'],
  subagent: ['description'],
  workflow: ['script', 'result_json', 'workflow_name'],
  workflow_agent: ['description', 'label'],
  summary: ['content'],
};

function recordLocation(record: ShareableRecordLike, index: number): string {
  switch (record.kind) {
    case 'session':
      return `session:${String(record.id ?? index)}`;
    case 'message':
      return `message:${String(record.uuid ?? index)}`;
    case 'tool_call':
      return `tool_call:${String(record.id ?? index)}`;
    case 'tool_result':
      return `tool_result:${String(record.tool_use_id ?? index)}`;
    case 'subagent':
      return `subagent:${String(record.agent_id ?? index)}`;
    case 'workflow':
      return `workflow:${String(record.run_id ?? index)}`;
    case 'workflow_agent':
      return `workflow_agent:${String(record.agent_id ?? index)}`;
    case 'summary':
      return `summary:${String(record.id ?? index)}`;
    default:
      return `${record.kind}:${index}`;
  }
}

export function scanSessionPrivacy(
  records: readonly ShareableRecordLike[],
  options: SharePrivacyOptions = {},
): PrivacyScanResult {
  const allFindings: PrivacyFinding[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const fields = STRING_FIELDS_BY_KIND[rec.kind];
    if (!fields) continue;
    const baseLoc = recordLocation(rec, i);
    for (const field of fields) {
      const value = rec[field];
      if (typeof value !== 'string' || value.length === 0) continue;
      const { findings } = scanAndRedactText(value, `${baseLoc}.${field}`, {
        homeDir: options.homeDir,
        redact: false,
      });
      allFindings.push(...findings);
    }
  }
  const highRiskCount = allFindings
    .filter((f) => f.severity === 'high')
    .reduce((sum, f) => sum + f.matchCount, 0);
  const totalFindings = allFindings.reduce((sum, f) => sum + f.matchCount, 0);
  const rulesTriggered = Array.from(new Set(allFindings.map((f) => f.ruleId)));
  return {
    findings: allFindings,
    highRiskCount,
    totalFindings,
    rulesTriggered,
  };
}

export function applySessionRedaction<T extends ShareableRecordLike>(
  records: readonly T[],
  options: SharePrivacyOptions = {},
): {
  records: T[];
  scan: PrivacyScanResult;
  redaction: RedactionSummary;
} {
  const applyRedact = options.redact !== false;
  const allFindings: PrivacyFinding[] = [];
  let redactedCount = 0;
  const outRecords: T[] = [];

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const fields = STRING_FIELDS_BY_KIND[rec.kind];
    const copy = { ...rec };
    if (rec.kind === 'session' && 'jsonl_path' in copy) {
      (copy as Record<string, unknown>).jsonl_path = null;
    }
    if (fields) {
      const baseLoc = recordLocation(rec, i);
      for (const field of fields) {
        const value = copy[field];
        if (typeof value !== 'string' || value.length === 0) continue;
        const result = scanAndRedactText(value, `${baseLoc}.${field}`, {
          homeDir: options.homeDir,
          redact: applyRedact,
        });
        if (applyRedact) {
          (copy as Record<string, unknown>)[field] = result.text;
          redactedCount += result.redactedCount;
        }
        allFindings.push(...result.findings);
      }
    }
    outRecords.push(copy);
  }

  const highRiskCount = allFindings
    .filter((f) => f.severity === 'high')
    .reduce((sum, f) => sum + f.matchCount, 0);
  const totalFindings = allFindings.reduce((sum, f) => sum + f.matchCount, 0);
  const rulesTriggered = Array.from(new Set(allFindings.map((f) => f.ruleId)));

  return {
    records: outRecords,
    scan: {
      findings: allFindings,
      highRiskCount,
      totalFindings,
      rulesTriggered,
    },
    redaction: {
      applied: applyRedact,
      rule_version: SHARE_REDACTION_RULE_VERSION,
      findings_count: totalFindings,
      redacted_count: applyRedact ? redactedCount : 0,
      rules_triggered: rulesTriggered,
    },
  };
}
