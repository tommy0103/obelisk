// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { Horizon } from '../icons.tsx';
import type { LoadedTrace } from '../trace-source.ts';
import { HarnessIcon } from './HarnessIcon.tsx';
import { FORMAT_NAMES, sessionTitle } from './session-info.ts';

/** The files the viewer reads, as the page names them wherever one can be opened. */
export function TraceExtensions() {
  return ['.usf.json', '.usf.jsonl', '.atif.json', '.sts.jsonl'].map((ext) => <code key={ext}>{ext}</code>);
}

/** Before any trace is open: how to open one, and samples that say they are samples. */
export function StartPage({ samples, onOpen, onSample }: { samples: readonly LoadedTrace[]; onOpen: () => void; onSample: (key: string) => void }) {
  return (
    <div className="start">
      <header className="doc-head">
        <h1 className="doc-title">Drop a trace to read it</h1>
        <div className="start-open">
          <button type="button" className="btn-primary" onClick={onOpen}>Open file</button>
          <span className="start-formats"><TraceExtensions /></span>
        </div>
        <Horizon />
      </header>
      <section aria-labelledby="start-samples">
        <h2 id="start-samples" className="start-label">Or look at a sample</h2>
        {samples.map(({ key, format, envelopes: [{ session }] }) => (
          <button key={key} type="button" className="start-sample" onClick={() => onSample(key)}>
            <HarnessIcon name={session.harness.name} />
            <span className="start-sample-title">{sessionTitle(session)}</span>
            <span className="start-sample-format">{FORMAT_NAMES[format]}</span>
          </button>
        ))}
      </section>
    </div>
  );
}
