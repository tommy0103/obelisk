// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

const LINE_SUFFIX = /:(\d+)$/;
const URI_SCHEME = /^[a-z][a-z\d+.-]*:/i;
// Numeric URLs such as tel:42 overlap with the filename:line syntax.
const KNOWN_SCHEME = /^(?:https?|ftps?|file|mailto|tel|callto|sms|cid|xmpp|matrix|data|blob|javascript|vbscript):/i;

export function isRelativeMemoryHref(href) {
  return typeof href === 'string'
    && Boolean(href)
    && !/^[#?/\\]/.test(href)
    && !KNOWN_SCHEME.test(href)
    && (!URI_SCHEME.test(href) || LINE_SUFFIX.test(href));
}

export function splitMemoryFileHref(href) {
  if (!isRelativeMemoryHref(href) || href.length > 2048 || /[\\?#]/.test(href)
    || [...href].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return null;
  const suffix = LINE_SUFFIX.exec(href);
  const target = suffix ? href.slice(0, -suffix[0].length) : href;
  const line = suffix ? Number(suffix[1]) : null;
  if (!target || target.includes(':') || (line != null && (!Number.isSafeInteger(line) || line < 1))) return null;
  return { target, line };
}
