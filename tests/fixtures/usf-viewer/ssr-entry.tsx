// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Server-side render entry used only by tests/usf-viewer.test.mjs. The test
// bundles it with the viewer's own Vite config, so it renders the same
// components, assistant-ui runtime and markdown pipeline the browser gets.

import { renderToStaticMarkup } from 'react-dom/server';
import { ThreadView } from '../../../packages/usf-viewer/src/components/ThreadView.tsx';
import { loadTraceText } from '../../../packages/usf-viewer/src/trace-source.ts';
import { projectEnvelope, type ViewMode } from '../../../packages/usf-viewer/src/usf-adapter.ts';

export function renderTrace(text: string, filename: string, mode: ViewMode, profile: 'local' | 'published' = 'local'): string {
  const trace = loadTraceText(text, filename, 'file');
  const base = trace.envelopes[0];
  const envelope = mode === 'inspector' ? projectEnvelope(base, profile) : base;
  return renderToStaticMarkup(
    <ThreadView
      envelope={envelope}
      mode={mode}
      header={<h1 className="doc-title">{envelope.session.title ?? envelope.session.id}</h1>}
      selectedKey={null}
      onSelect={() => {}}
    />,
  );
}
