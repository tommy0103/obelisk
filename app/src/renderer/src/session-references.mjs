// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  MAX_SESSION_REF_CANDIDATES,
  normalizeSessionReferenceCandidate,
} from '../../shared/session-references.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';

function isLinkableSessionCode(code) {
  return !code.closest('pre, a, button') && !code.querySelector('a, button');
}

export function collectSessionReferenceCandidatesFromRoot(rootEl) {
  if (!rootEl) return [];
  const seen = new Set();
  for (const code of rootEl.querySelectorAll('code')) {
    if (!isLinkableSessionCode(code)) continue;
    const candidate = normalizeSessionReferenceCandidate(code.textContent);
    if (!candidate) continue;
    seen.add(candidate);
    if (seen.size >= MAX_SESSION_REF_CANDIDATES) break;
  }
  return [...seen];
}

export function mayContainSessionReference(html) {
  return typeof html === 'string' && /<code[\s>]/i.test(html);
}

function createSessionLinkIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const box = document.createElementNS(SVG_NS, 'path');
  box.setAttribute('d', 'M3 4h10v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4z');
  svg.appendChild(box);

  const lines = document.createElementNS(SVG_NS, 'path');
  lines.setAttribute('d', 'M5.5 7h5M5.5 9.5h3');
  lines.setAttribute('stroke-linecap', 'round');
  svg.appendChild(lines);

  return svg;
}

function createSessionLinkButton(match) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'session-link';
  button.dataset.sessionId = match.id;
  button.title = match.id;
  button.appendChild(createSessionLinkIcon());

  const label = document.createElement('span');
  label.textContent = typeof match.title === 'string' && match.title.trim() ? match.title : match.id;
  button.appendChild(label);
  return button;
}

export function markSessionReferences(rootEl, sessionReferences) {
  if (!(sessionReferences instanceof Map) || sessionReferences.size === 0) return rootEl;
  for (const code of rootEl.querySelectorAll('code')) {
    if (!isLinkableSessionCode(code)) continue;
    const candidate = normalizeSessionReferenceCandidate(code.textContent);
    if (!candidate) continue;
    const match = sessionReferences.get(candidate);
    if (!match) continue;
    code.replaceWith(createSessionLinkButton(match));
  }
  return rootEl;
}
