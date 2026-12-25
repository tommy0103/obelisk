// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Server-side render entry used only by tests/usf-viewer.test.mjs. The test
// bundles it with the viewer's own Vite config, so it renders the same
// components, assistant-ui runtime and markdown pipeline the browser gets.

import { renderToStaticMarkup } from 'react-dom/server';
import { DocHead } from '../../../packages/usf-viewer/src/components/DocHead.tsx';
import { InspectorPanel } from '../../../packages/usf-viewer/src/components/Inspector.tsx';
import { RunBody } from '../../../packages/usf-viewer/src/components/run-card.tsx';
import { ToolBody } from '../../../packages/usf-viewer/src/components/tool-card.tsx';
import { StartPage } from '../../../packages/usf-viewer/src/components/StartPage.tsx';
import { ThreadView } from '../../../packages/usf-viewer/src/components/ThreadView.tsx';
import { loadTraceText } from '../../../packages/usf-viewer/src/trace-source.ts';
import { cleanOutput } from '../../../packages/usf-viewer/src/tool-output.ts';
import { liftDiffFile, toolShape } from '../../../packages/usf-viewer/src/tool-shapes.ts';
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

export function renderHead(text: string, filename: string, profile: 'local' | 'published', records: boolean): string {
  const base = loadTraceText(text, filename, 'file').envelopes[0];
  return renderToStaticMarkup(<DocHead envelope={projectEnvelope(base, profile)} records={records} onRecords={() => {}} />);
}

export function renderStart(files: readonly { text: string; filename: string }[]): string {
  const samples = files.map((file) => loadTraceText(file.text, file.filename, 'sample'));
  return renderToStaticMarkup(<StartPage samples={samples} onOpen={() => {}} onSample={() => {}} />);
}

export function renderInspector(text: string, filename: string, profile: 'local' | 'published'): string {
  const base = loadTraceText(text, filename, 'file').envelopes[0];
  return renderToStaticMarkup(
    <InspectorPanel
      base={base}
      view={projectEnvelope(base, profile)}
      profile={profile}
      onProfile={() => {}}
      target={null}
      onClearTarget={() => {}}
      onPick={() => {}}
    />,
  );
}

/** The body of an opened tool card, which starts closed in a rendered thread. */
export function renderToolBody(name: string, input: unknown, output?: string, failed = false): string {
  return renderToStaticMarkup(<ToolBody shape={liftDiffFile(toolShape(name, input))} input={input} output={output === undefined ? undefined : cleanOutput(output)} failed={failed} />);
}

export function renderRunBody(props: Omit<Parameters<typeof RunBody>[0], 'nested'>): string {
  return renderToStaticMarkup(<RunBody {...props} nested="NESTED-THREAD" />);
}
