// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// One-click copy for blocks that are not whole messages (tool input and
// output, thoughts, summaries, code). Whole messages use assistant-ui's
// ActionBarPrimitive.Copy instead.

import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckIcon, CopyIcon } from './icons.tsx';

export function useCopyText(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = useCallback((text: string) => {
    navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1400);
      },
      () => setCopied(false),
    );
  }, []);
  return [copied, copy];
}

/** A quiet icon button; place it inside a `.copyable` container to reveal it on hover. */
export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, copy] = useCopyText();
  return (
    <button
      type="button"
      className={copied ? 'copy-btn is-copied' : 'copy-btn'}
      aria-label={copied ? 'Copied' : label}
      title={copied ? 'Copied' : label}
      onClick={(event) => {
        event.stopPropagation();
        copy(text);
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </button>
  );
}
