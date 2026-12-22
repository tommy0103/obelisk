// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type ThreadMessageLike,
} from '@assistant-ui/react';
import { useMemo, type ReactNode } from 'react';
import { toThreadMessages, type ResolvedEnvelope, type ViewMode } from '../usf-adapter.ts';
import { AssistantMessage, UserMessage } from './Messages.tsx';
import { ViewerContext, type InspectTarget } from './viewer-context.ts';

const passThrough = (message: ThreadMessageLike) => message;

// A recorded trace is read-only; the runtime never accepts a new message.
const rejectNew = async () => {
  throw new Error('Trace viewer is read-only');
};

const messageComponents = { UserMessage, AssistantMessage };

/** One session as an assistant-ui thread, driven by an external store that never runs. */
export function ThreadView({
  envelope,
  mode,
  header,
  selectedKey,
  onSelect,
}: {
  envelope: ResolvedEnvelope;
  mode: ViewMode;
  header: ReactNode;
  selectedKey: string | null;
  onSelect: (target: InspectTarget) => void;
}) {
  const messages = useMemo(() => toThreadMessages(envelope.session, mode), [envelope, mode]);
  const runtime = useExternalStoreRuntime<ThreadMessageLike>({
    messages,
    convertMessage: passThrough,
    isRunning: false,
    onNew: rejectNew,
  });
  const viewer = useMemo(
    () => ({ mode, turns: envelope.session.turns, selectedKey, select: onSelect }),
    [mode, envelope, selectedKey, onSelect],
  );

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ViewerContext.Provider value={viewer}>
        <ThreadPrimitive.Root className="thread-root">
          <ThreadPrimitive.Viewport
            className="viewport"
            autoScroll={false}
            scrollToBottomOnInitialize={false}
            scrollToBottomOnThreadSwitch={false}
            scrollToBottomOnRunStart={false}
          >
            <div className="aurora" aria-hidden="true" />
            <article className="column">
              {header}
              {messages.length === 0 ? (
                <p className="doc-empty">This session has no messages to show.</p>
              ) : (
                <div className="stream">
                  <ThreadPrimitive.Messages components={messageComponents} />
                </div>
              )}
            </article>
          </ThreadPrimitive.Viewport>
        </ThreadPrimitive.Root>
      </ViewerContext.Provider>
    </AssistantRuntimeProvider>
  );
}
