// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// A serialized trace can be megabytes of text, and laying all of it out takes
// seconds. It is split into parts that CSS lets the browser skip until they
// come near the view (`content-visibility`). All of the text stays in the
// page, so find-in-page and selection still reach it.

import { memo, useMemo } from 'react';
import { codeParts } from '../code-parts.ts';

export const CodeText = memo(function CodeText({ text }: { text: string }) {
  const parts = useMemo(() => codeParts(text), [text]);
  return (
    <pre className="code">
      {parts.map(({ lines, pieces }, i) => (
        <span key={i} className="code-part" style={{ height: `${lines * 1.6}em` }}>
          {pieces.length === 1
            ? pieces[0]
            : pieces.map((piece, j) => <span key={j} className="code-piece" style={{ containIntrinsicWidth: `auto ${piece.length}ch` }}>{piece}</span>)}
        </span>
      ))}
    </pre>
  );
});
