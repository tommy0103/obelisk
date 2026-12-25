// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Bounded LRU cache around rehype-katex so repeated formulas within a long math
// session and Reader <-> Inspector mode switches skip both katex.renderToString
// and parse5 HTML-to-HAST re-parsing.

import rehypeKatex, { type Options as RehypeKatexOptions } from 'rehype-katex';

type KatexTransform = ReturnType<typeof rehypeKatex>;
type HastRoot = Parameters<KatexTransform>[0];
type HastFile = Parameters<KatexTransform>[1];
type HastContent = HastRoot['children'][number];
type HastElement = Extract<HastContent, { type: 'element' }>;

interface CacheConfig {
  readonly maxEntries?: number;
  readonly maxTexLength?: number;
  readonly onMiss?: () => void;
}

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_TEX_LENGTH = 4096;

function mathClasses(el: HastElement): { languageMath: boolean; mathDisplay: boolean; mathInline: boolean } {
  const raw = el.properties?.className;
  const classes = Array.isArray(raw) ? raw : [];
  return {
    languageMath: classes.includes('language-math'),
    mathDisplay: classes.includes('math-display'),
    mathInline: classes.includes('math-inline'),
  };
}

function collectText(node: HastContent): string {
  if (node.type === 'text') return node.value;
  if (node.type !== 'element') return '';
  let out = '';
  for (const child of node.children) out += collectText(child);
  return out;
}

function matchMathScope(child: HastContent): { scope: HastElement; displayMode: boolean } | null {
  if (child.type !== 'element') return null;
  if (child.tagName === 'pre' && child.children.length === 1) {
    const inner = child.children[0];
    if (inner.type === 'element' && inner.tagName === 'code' && mathClasses(inner).languageMath) {
      return { scope: child, displayMode: true };
    }
  }
  const { languageMath, mathDisplay, mathInline } = mathClasses(child);
  if (languageMath || mathDisplay || mathInline) {
    return { scope: child, displayMode: mathDisplay };
  }
  return null;
}

/**
 * Wraps `rehype-katex` with a bounded LRU cache keyed by `(displayMode, tex)`.
 * Cached HAST subtrees are treated as read-only by `react-markdown`'s JSX emitter.
 */
export function createCachedKatexPlugin(
  options: Readonly<RehypeKatexOptions>,
  config: CacheConfig = {},
): () => KatexTransform {
  const maxEntries = config.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxTexLength = config.maxTexLength ?? DEFAULT_MAX_TEX_LENGTH;
  const onMiss = config.onMiss;
  const baseTransform = rehypeKatex(options);
  const cache = new Map<string, readonly HastContent[]>();

  function renderMath(scope: HastElement, displayMode: boolean, file: HastFile): readonly HastContent[] {
    const tex = collectText(scope);
    const cacheable = maxEntries > 0 && tex.length <= maxTexLength;
    const key = cacheable ? `${displayMode ? 'D' : 'I'}\0${tex}` : '';

    if (cacheable) {
      const hit = cache.get(key);
      if (hit !== undefined) {
        cache.delete(key);
        cache.set(key, hit);
        return hit;
      }
    }

    onMiss?.();
    const miniRoot: HastRoot = { type: 'root', children: [scope] };
    baseTransform(miniRoot, file);
    const rendered: readonly HastContent[] = miniRoot.children;

    if (cacheable) {
      if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, rendered);
    }

    return rendered;
  }

  function visitChildren(children: HastContent[], file: HastFile): void {
    for (let i = 0; i < children.length; ) {
      const child = children[i];
      const matched = matchMathScope(child);
      if (matched) {
        const rendered = renderMath(matched.scope, matched.displayMode, file);
        children.splice(i, 1, ...rendered);
        i += rendered.length;
        continue;
      }
      if (child.type === 'element' && child.children.length > 0) {
        visitChildren(child.children, file);
      }
      i += 1;
    }
  }

  const transform: KatexTransform = (tree, file) => {
    visitChildren(tree.children, file);
  };

  return () => transform;
}
