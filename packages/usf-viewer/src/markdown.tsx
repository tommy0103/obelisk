// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Markdown for trace text through assistant-ui's MarkdownTextPrimitive, which
// renders the current text part with react-markdown. Trace text is written by
// third-party agents and may be attacker-controlled: react-markdown builds
// React elements only, so raw HTML stays literal text, its default URL
// transform drops `javascript:` and other unsafe links, and images render as
// their alt text so a trace cannot make the browser fetch remote URLs.

import { TextMessagePartProvider } from '@assistant-ui/react';
import { MarkdownTextPrimitive, type CodeHeaderProps } from '@assistant-ui/react-markdown';
import type { ComponentProps } from 'react';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { CopyButton } from './copy.tsx';
import { preprocessMath } from './math-preprocess.ts';
import { createCachedKatexPlugin } from './rehype-katex-cached.ts';

// KaTeX runs on untrusted third-party agent prose: keep `trust: false` (blocks
// \href, \url, \includegraphics, \htmlClass, \htmlStyle), bound macro expansion
// and sizes against DoS, and silence strict Unicode warnings (e.g. CJK in \text).
const rehypeKatexCached = createCachedKatexPlugin({
  trust: false,
  strict: 'ignore',
  maxExpand: 1000,
  maxSize: 10,
  errorColor: 'var(--err)',
});

const remarkPlugins = [remarkGfm, remarkMath];
const rehypePlugins: NonNullable<ComponentProps<typeof MarkdownTextPrimitive>['rehypePlugins']> = [rehypeKatexCached];

function CodeHeader({ language, code }: CodeHeaderProps) {
  return (
    <div className="code-head">
      <span>{language && language !== 'unknown' ? language : ''}</span>
      <CopyButton text={code} label="Copy code" />
    </div>
  );
}

const components = {
  img: ({ alt }: ComponentProps<'img'>) => <span className="md-img">[image{alt ? `: ${alt}` : ''}]</span>,
  a: ({ href, children }: ComponentProps<'a'>) => (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
  CodeHeader,
};

/** Renders the enclosing assistant-ui text part. */
export function MarkdownPart({ className }: { className?: string }) {
  return (
    <MarkdownTextPrimitive
      className={className ? `md ${className}` : 'md'}
      preprocess={preprocessMath}
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      components={components}
      smooth={false}
    />
  );
}

/** Renders text that is not a part of a thread message (nested runs, summaries). */
export function MarkdownText({ text, className }: { text: string; className?: string }) {
  return (
    <TextMessagePartProvider text={text}>
      <MarkdownPart className={className} />
    </TextMessagePartProvider>
  );
}
