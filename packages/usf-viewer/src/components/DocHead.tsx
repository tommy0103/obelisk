// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { useCopyText } from '../copy.tsx';
import { BranchIcon, FolderIcon, Horizon } from '../icons.tsx';
import type { ResolvedEnvelope } from '../usf-adapter.ts';
import { HarnessIcon } from './HarnessIcon.tsx';
import { provenance, sessionTitle } from './session-info.ts';

function SessionId({ id }: { id: string }) {
  const [copied, copy] = useCopyText();
  return (
    <button type="button" className="chip doc-id" title={`Copy ${id}`} onClick={() => copy(id)}>
      {copied ? 'Copied' : id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id}
    </button>
  );
}

/** The session's title, where it came from, and the switch to its raw records, which bring its id. */
export function DocHead({ envelope, records, onRecords }: { envelope: ResolvedEnvelope; records: boolean; onRecords: () => void }) {
  return (
    <header className="doc-head">
      <h1 className="doc-title">{sessionTitle(envelope.session)}</h1>
      <div className="doc-meta">
        {provenance(envelope).map((part) => (
          <span key={part.kind} className="doc-meta-item" title={part.title}>
            {part.kind === 'harness' && <HarnessIcon name={part.text} />}
            {part.kind === 'project' && <FolderIcon />}
            {part.kind === 'branch' && <BranchIcon />}
            {part.text}
          </span>
        ))}
        {records && <SessionId id={envelope.session.id} />}
        <button
          type="button"
          className="mini doc-records"
          aria-pressed={records}
          title="Every item as it was recorded, with its ID"
          onClick={onRecords}
        >
          Raw records
        </button>
      </div>
      <Horizon />
    </header>
  );
}
