import type { AgentEventSink } from './events.js';
import type { ChatTextSink, ChatTextStream } from './providers/types.js';

/**
 * The model's text as AG-UI events while it is generated.
 *
 * A step can reach more than one model call: a retry after a cut connection, a failover, a small model that is
 * escalated to the large one. Each call opens its own message, and opening one ends the one before it as
 * `discarded`. When the step's response arrives, the streamed message is kept only if it ended cleanly and is
 * exactly the response's text; otherwise it is discarded too and the caller emits the text whole, as before.
 * So a stream never leaves a client with text the run did not return from that step.
 *
 * Streamed text is the model's proposal, like the whole-message event it replaces: what the run decided arrives
 * with RUN_FINISHED.
 */
export class StepTextStream {
  private seq = 0;
  private current: { id: string; text: string; ended: boolean } | null = null;

  constructor(private readonly emit: AgentEventSink) {}

  /** The sink for one step's request. `stepName` names the messages it opens. */
  forStep(stepName: string): ChatTextStream {
    return { open: () => this.open(stepName) };
  }

  private open(stepName: string): ChatTextSink {
    this.discard();
    this.seq += 1;
    const message = { id: `${stepName}-text-${this.seq}`, text: '', ended: false };
    this.current = message;
    this.emit({ type: 'TEXT_MESSAGE_START', messageId: message.id, role: 'assistant' });
    return {
      delta: (text) => {
        // A call that was superseded, or a step that already settled, says nothing more.
        if (this.current !== message || message.ended || !text) return;
        message.text += text;
        this.emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: message.id, delta: text });
      },
      end: () => {
        if (this.current === message) message.ended = true;
      },
    };
  }

  /** The step's response arrived. True when the streamed message is exactly `content` and stands. */
  settle(content: string | null): boolean {
    const message = this.current;
    if (!message) return false;
    this.current = null;
    const kept = message.ended && content !== null && message.text === content;
    this.emit(kept
      ? { type: 'TEXT_MESSAGE_END', messageId: message.id }
      : { type: 'TEXT_MESSAGE_END', messageId: message.id, discarded: true });
    return kept;
  }

  /** The step ended without a response it will use (an error, a cancel): what was streamed does not stand. */
  discard(): void {
    const message = this.current;
    if (!message) return;
    this.current = null;
    this.emit({ type: 'TEXT_MESSAGE_END', messageId: message.id, discarded: true });
  }
}
