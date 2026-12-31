// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { assembleSessionDetail, type AssembledMessage, type AssembledToolCall } from './session-detail.ts';
import type { TranscriptRecord } from './providers/types.ts';
import { SESSION_SNAPSHOT_EXTENSION, type SessionSnapshot } from './share-snapshot.ts';

const COLLAPSE_CHAR_THRESHOLD = 600;
const COLLAPSE_LINE_THRESHOLD = 12;

function escapeHtml(value: unknown): string {
  const str = value === null || value === undefined ? '' : String(value);
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sliceSafeUtf16(str: string, limit: number): string {
  if (str.length <= limit) return str;
  const code = str.charCodeAt(limit - 1);
  const splitsPair = code >= 0xd800 && code <= 0xdbff;
  return str.slice(0, splitsPair ? limit - 1 : limit);
}

function escapeEmbeddedScriptContent(jsonlText: string): string {
  return jsonlText
    .replace(/<\/script/gi, '\\u003c/script')
    .replace(/<!--/g, '\\u003c!--');
}

function shouldCollapse(text: string): boolean {
  if (text.length > COLLAPSE_CHAR_THRESHOLD) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > COLLAPSE_LINE_THRESHOLD) return true;
    }
  }
  return false;
}

function renderCollapsiblePre(label: string, text: string, extraClass = ''): string {
  const escaped = escapeHtml(text);
  const cls = extraClass ? ` ${extraClass}` : '';
  if (!shouldCollapse(text)) {
    return `<pre class="code-block${cls}">${escaped}</pre>`;
  }
  const preview = escapeHtml(sliceSafeUtf16(text.replace(/\s+/g, ' ').trim(), 96));
  return `<details class="collapsible${cls}">
    <summary>${escapeHtml(label)} (${text.length} chars) — ${preview}…</summary>
    <pre class="code-block${cls}">${escaped}</pre>
  </details>`;
}

function formatJsonPretty(raw: string | null): string {
  if (!raw) return '';
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function renderToolCall(tc: AssembledToolCall): string {
  const parts: string[] = [];
  const badge = tc.presentation === 'skill' ? 'skill' : 'tool';
  parts.push(`<div class="tool-call">`);
  parts.push(`<div class="tool-header"><span class="badge badge-tool">${escapeHtml(badge)}</span> <strong>${escapeHtml(tc.name)}</strong></div>`);
  if (tc.input_json) {
    parts.push(renderCollapsiblePre('Input', formatJsonPretty(tc.input_json), 'tool-input'));
  }
  if (tc.subagent) {
    parts.push(`<div class="subagent-note">Subagent <code>${escapeHtml(tc.subagent.agent_id)}</code>${tc.subagent.agent_type ? ` (${escapeHtml(tc.subagent.agent_type)})` : ''}${tc.subagent.description ? `: ${escapeHtml(tc.subagent.description)}` : ''}</div>`);
  }
  if (tc.workflow) {
    parts.push(`<div class="subagent-note">Workflow <code>${escapeHtml(tc.workflow.workflow_name || tc.workflow.run_id)}</code> · status: ${escapeHtml(tc.workflow.status || 'unknown')}</div>`);
  }
  if (tc.result) {
    const errCls = tc.result.is_error ? ' tool-error' : '';
    const errLabel = tc.result.is_error ? 'Error Output' : 'Output';
    parts.push(renderCollapsiblePre(errLabel, tc.result.content ?? '', `tool-result${errCls}`));
  }
  parts.push(`</div>`);
  return parts.join('\n');
}

function renderMessage(msg: AssembledMessage): string {
  const roleLabel = msg.role || msg.type || 'message';
  const roleClass = roleLabel === 'user' ? 'role-user' : roleLabel === 'assistant' ? 'role-assistant' : 'role-system';
  const metaParts: string[] = [];
  if (msg.timestamp) metaParts.push(escapeHtml(msg.timestamp));
  if (typeof msg.model === 'string' && msg.model) metaParts.push(escapeHtml(msg.model));
  if (msg.is_meta) metaParts.push('meta');
  if (typeof msg.skill === 'string' && msg.skill) metaParts.push(`skill:${escapeHtml(msg.skill)}`);

  const bodyParts: string[] = [];
  if (msg._thinking) {
    bodyParts.push(renderCollapsiblePre('Thinking', msg._thinking, 'thinking-block'));
  }
  if (msg.text) {
    if (shouldCollapse(msg.text)) {
      bodyParts.push(renderCollapsiblePre('Message content', msg.text, 'msg-text'));
    } else {
      bodyParts.push(`<div class="msg-body">${escapeHtml(msg.text)}</div>`);
    }
  }
  if (msg.tool_calls?.length) {
    bodyParts.push(`<div class="tool-calls">${msg.tool_calls.map(renderToolCall).join('\n')}</div>`);
  }
  if (bodyParts.length === 0) {
    bodyParts.push(`<div class="msg-empty">(no text content)</div>`);
  }

  return `<article class="message ${roleClass}" id="msg-${escapeHtml(msg.uuid)}">
  <header class="msg-header">
    <span class="badge ${roleClass}">${escapeHtml(roleLabel)}</span>
    <span class="msg-meta">${metaParts.join(' · ')}</span>
  </header>
  ${bodyParts.join('\n  ')}
</article>`;
}

export function extractEmbeddedSnapshotFromHtml(html: string): string | null {
  const match = /<script\b[^>]*\bid=["']obelisk-snapshot-data["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  return match ? match[1] : null;
}

export function renderSessionSnapshotHtml(snapshot: SessionSnapshot, jsonlText: string): string {
  const { header } = snapshot;
  const { provenance, boundary, omitted, redaction } = header;

  const detail = assembleSessionDetail(snapshot.records as unknown as TranscriptRecord[]);
  const title = provenance.title || provenance.session_id;
  const downloadFilename = `${provenance.session_id.replace(/[^A-Za-z0-9._-]+/g, '_')}${SESSION_SNAPSHOT_EXTENSION}`;

  const summariesHtml = detail.summaries.length > 0
    ? `<section class="summaries">
        <h2>Summaries (${detail.summaries.length})</h2>
        ${detail.summaries.map((s) => `<div class="summary-card"><div class="msg-meta">${escapeHtml(s.timestamp || '')} · ${escapeHtml(s.source)}</div><div class="msg-body">${escapeHtml(s.content)}</div></div>`).join('\n')}
      </section>`
    : '';

  const messagesHtml = detail.messages.length > 0
    ? detail.messages.map(renderMessage).join('\n')
    : '<p class="empty-state">No visible messages in this snapshot.</p>';

  const rulesText = redaction.rules_triggered.length > 0
    ? redaction.rules_triggered.join(', ')
    : 'none';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: https: http:;">
<title>${escapeHtml(title)} — Obelisk Session Snapshot</title>
<style>
  :root {
    --bg: #0f1117;
    --surface: #171a23;
    --surface-alt: #1e222e;
    --border: #2a3040;
    --text: #e6e9ef;
    --muted: #9aa3b2;
    --accent: #7aa2f7;
    --user: #24314a;
    --assistant: #1a2232;
    --warn: #e0af68;
    --error: #f7768e;
    --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "PingFang SC", "Noto Sans Mono CJK SC", monospace;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 24px 16px 64px;
    background: var(--bg);
    color: var(--text);
    font-family: var(--font-sans);
    line-height: 1.55;
  }
  .container { max-width: 960px; margin: 0 auto; }
  .banner {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 18px 20px;
    margin-bottom: 20px;
  }
  .banner-top {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    margin-bottom: 12px;
  }
  h1 { margin: 0; font-size: 1.25rem; word-break: break-word; }
  h2 { font-size: 1rem; margin: 20px 0 10px; color: var(--muted); }
  .btn-download {
    background: var(--accent);
    color: #0b0e14;
    border: none;
    border-radius: 6px;
    padding: 8px 14px;
    font-weight: 600;
    font-size: 0.875rem;
    cursor: pointer;
  }
  .meta-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 8px 16px;
    font-size: 0.85rem;
    color: var(--muted);
  }
  .meta-grid strong { color: var(--text); font-weight: 600; }
  .notice-bar {
    margin-top: 12px;
    padding-top: 12px;
    border-top: 1px solid var(--border);
    font-size: 0.82rem;
    color: var(--muted);
    display: flex;
    flex-wrap: wrap;
    gap: 10px 18px;
  }
  .notice-pill { color: var(--warn); }
  .message {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px 16px;
    margin-bottom: 14px;
  }
  .message.role-user { border-left: 3px solid var(--accent); }
  .msg-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
    font-size: 0.8rem;
  }
  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 0.75rem;
    font-weight: 600;
    background: var(--surface-alt);
    border: 1px solid var(--border);
  }
  .msg-meta { color: var(--muted); font-size: 0.78rem; }
  .msg-body { white-space: pre-wrap; word-break: break-word; font-size: 0.94rem; }
  .msg-empty { color: var(--muted); font-style: italic; font-size: 0.85rem; }
  .code-block {
    background: var(--surface-alt);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px 12px;
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: var(--font-mono);
    font-size: 0.82rem;
    margin: 8px 0 0;
  }
  .tool-calls { margin-top: 10px; display: flex; flex-direction: column; gap: 10px; }
  .tool-call {
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
  }
  .tool-header { font-size: 0.85rem; margin-bottom: 4px; }
  .tool-error { border-color: var(--error); }
  .subagent-note { font-size: 0.8rem; color: var(--muted); margin-top: 6px; }
  details.collapsible { margin-top: 8px; }
  details.collapsible summary {
    cursor: pointer;
    font-size: 0.82rem;
    color: var(--accent);
    user-select: none;
  }
  .summary-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px 14px;
    margin-bottom: 10px;
  }
  .empty-state { color: var(--muted); text-align: center; padding: 32px; }
</style>
</head>
<body>
<div class="container">
  <section class="banner">
    <div class="banner-top">
      <div>
        <h1>${escapeHtml(title)}</h1>
        <div class="msg-meta">Format: ${escapeHtml(header.format)} · Snapshot: ${escapeHtml(header.snapshot_id)} · Exported: ${escapeHtml(header.exported_at)}</div>
      </div>
      <button type="button" class="btn-download" id="obelisk-download-jsonl">Download .jsonl</button>
    </div>
    <div class="meta-grid">
      <div><strong>Session:</strong> ${escapeHtml(provenance.session_id)}</div>
      <div><strong>Source:</strong> ${escapeHtml(provenance.source)}</div>
      <div><strong>Project:</strong> ${escapeHtml(provenance.project || '—')}</div>
      <div><strong>Path:</strong> ${escapeHtml(provenance.project_path || '—')}</div>
      <div><strong>Branch:</strong> ${escapeHtml(provenance.git_branch || '—')}</div>
      <div><strong>Window:</strong> ${escapeHtml(provenance.started_at || '—')} → ${escapeHtml(provenance.ended_at || '—')}</div>
    </div>
    <div class="notice-bar">
      <span><strong>Boundary:</strong> ${escapeHtml(boundary.mode)} (${escapeHtml(boundary.text_mode)})</span>
      <span><strong>Omitted:</strong> hidden=${omitted.hidden_messages}, inactive=${omitted.inactive_messages}, subagents=${omitted.subagent_transcripts}, truncated=${omitted.truncated_messages}, memories=${escapeHtml(omitted.memories)}</span>
      <span class="notice-pill"><strong>Redaction:</strong> applied=${String(redaction.applied)} (${redaction.redacted_count}/${redaction.findings_count}, rules: ${escapeHtml(rulesText)})</span>
    </div>
  </section>
  ${summariesHtml}
  <main class="timeline">
    ${messagesHtml}
  </main>
</div>
<script type="application/x-obelisk-snapshot+jsonl" id="obelisk-snapshot-data">${escapeEmbeddedScriptContent(jsonlText)}</script>
<script>
(function () {
  var btn = document.getElementById('obelisk-download-jsonl');
  var dataEl = document.getElementById('obelisk-snapshot-data');
  if (!btn || !dataEl) return;
  btn.addEventListener('click', function () {
    var blob = new Blob([dataEl.textContent || ''], { type: 'application/x-ndjson;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = ${JSON.stringify(downloadFilename)};
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  });
})();
</script>
</body>
</html>
`;
}
