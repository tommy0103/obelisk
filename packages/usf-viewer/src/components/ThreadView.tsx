// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  unstable_useThreadMessageIds,
  useExternalStoreRuntime,
  type ThreadMessageLike,
} from '@assistant-ui/react';
import { memo, useMemo, useRef, type ReactNode } from 'react';
import { keepUnchanged, toThreadMessages, type ResolvedEnvelope, type ViewMode } from '../usf-adapter.ts';
import { messageComponents } from './Messages.tsx';
import { SelectedKeyContext, TurnsContext, ViewerContext, type InspectTarget } from './viewer-context.ts';

const passThrough = (message: ThreadMessageLike) => message;

// A recorded trace is read-only; the runtime never accepts a new message.
const rejectNew = async () => {
  throw new Error('Trace viewer is read-only');
};

/**
 * The thread's messages by id, not by position: Published leaves out what was
 * rolled back, and that must not redraw every message after it.
 */
function Messages() {
  return unstable_useThreadMessageIds().map((id) => (
    <ThreadPrimitive.Unstable_MessageById key={id} messageId={id} components={messageComponents} />
  ));
}

/** One session as an assistant-ui thread, driven by an external store that never runs. */
export const ThreadView = memo(function ThreadView({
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
  const shown = useRef<ThreadMessageLike[]>([]);
  const messages = useMemo(() => {
    shown.current = keepUnchanged(shown.current, toThreadMessages(envelope.session, mode));
    return shown.current;
  }, [envelope, mode]);
  const runtime = useExternalStoreRuntime<ThreadMessageLike>({
    messages,
    convertMessage: passThrough,
    isRunning: false,
    onNew: rejectNew,
  });
  const sessionId = envelope.session.id;
  const viewer = useMemo(() => ({ mode, sessionId, select: onSelect }), [mode, sessionId, onSelect]);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ViewerContext.Provider value={viewer}>
        <TurnsContext.Provider value={envelope.session.turns}>
          <SelectedKeyContext.Provider value={selectedKey}>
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
                      <Messages />
                    </div>
                  )}
                </article>
              </ThreadPrimitive.Viewport>
            </ThreadPrimitive.Root>
          </SelectedKeyContext.Provider>
        </TurnsContext.Provider>
      </ViewerContext.Provider>
    </AssistantRuntimeProvider>
  );
});
