// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// The quieter pieces of an agent's process: thoughts, compaction summaries,
// system events and tool output without a call. Tool calls, subagents and
// workflows are in tool-card.tsx.

import { useState, type ReactNode } from 'react';
import type { UsfOrphanToolResultItem, UsfSummaryItem, UsfSystemItem } from '@obelisk/core/usf-interop';
import { ChevronRight, InfoIcon } from '../icons.tsx';
import { CopyButton } from '../copy.tsx';
import { MarkdownText } from '../markdown.tsx';
import { contentText } from '../usf-adapter.ts';
import { Disclosure } from './Disclosure.tsx';
import { OrphanOutputCard } from './tool-card.tsx';

const OUTPUT_LIMIT = 40_000;

function clip(text: string): string {
  if (text.length <= OUTPUT_LIMIT) return text;
  return `${text.slice(0, OUTPUT_LIMIT)}\n… ${(text.length - OUTPUT_LIMIT).toLocaleString()} more characters`;
}

function firstLine(text: string, max = 96): string {
  const line = text.trim().split('\n').find((l) => l.trim()) ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A block with a copy button that appears on hover. */
function Copyable({ text, className, children }: { text: string; className?: string; children: ReactNode }) {
  return (
    <div className={className ? `copyable ${className}` : 'copyable'}>
      {children}
      <CopyButton text={text} />
    </div>
  );
}

export function ThinkingView({ text }: { text: string }) {
  return (
    <Disclosure label={<span className="thought-label">Thought<span className="thought-preview">{firstLine(text)}</span></span>} railClassName="thinking">
      <Copyable text={text}>{text.trimEnd()}</Copyable>
    </Disclosure>
  );
}

function capitalize(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

const SUMMARY_LABELS = new Map<string, string>([
  ['compaction', 'Earlier context summarized'],
  ['recap', 'Recap'],
]);

export function SummaryView({ item }: { item: UsfSummaryItem }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="divider">
      <div className="divider-line">
        <button type="button" className="row" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <span className="row-label">{SUMMARY_LABELS.get(item.kind) ?? `${capitalize(item.kind)} summary`}</span>
          <ChevronRight className="chev" />
        </button>
      </div>
      {open && (
        <Copyable text={contentText(item.content)} className="divider-body">
          <MarkdownText text={contentText(item.content)} />
        </Copyable>
      )}
    </div>
  );
}

export function SystemView({ item }: { item: UsfSystemItem }) {
  const text = contentText(item.content);
  return (
    <Disclosure
      icon={<InfoIcon className="row-icon" />}
      label={<span className="thought-label">System {item.kind}<span className="thought-preview">{firstLine(text, 72)}</span></span>}
      railClassName="thinking"
    >
      <Copyable text={text}>{clip(text)}</Copyable>
    </Disclosure>
  );
}

export function OrphanResultView({ item }: { item: UsfOrphanToolResultItem }) {
  return <OrphanOutputCard text={contentText(item.content)} file={item.file} failed={item.error === true} />;
}
