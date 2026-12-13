import { MessageChannelConstructor } from "../../proc/intrinsics/host.js"
import type { ProducerMemoryAttachment } from "../shared-mappings.js"
import type { ContextKey } from "../types.js"
import { ProducerMemoryEventType, type ProducerMemoryEvent } from "./protocol.js"

export interface ProducerMemoryHandler {
  readonly request: (contextKey: ContextKey) => ProducerMemoryAttachment | undefined
  readonly detached: (contextKey: ContextKey, attachSeq: number) => void
}

export function handleProducerMemoryEvent(
  event: ProducerMemoryEvent,
  handler: ProducerMemoryHandler | undefined,
  isActive: () => boolean,
  answerPageRequest: (request: number, value: unknown) => Promise<unknown>,
  isolate: (fn: () => void) => void,
): void {
  if (event.type === ProducerMemoryEventType.DETACHED) {
    if (handler) isolate(() => handler.detached(event.contextKey, event.attachSeq))
    return
  }
  if (!isActive()) return
  const answer = handler ? handler.request(event.contextKey) : undefined
  void answerPageRequest(event.request, answer).catch(() => {})
}

export async function openReadRectsChannel(
  sendPort: (port: MessagePort) => Promise<unknown>,
): Promise<MessagePort> {
  const channel = new MessageChannelConstructor()
  try {
    await sendPort(channel.port1)
    return channel.port2
  } catch (error) {
    channel.port1.close()
    channel.port2.close()
    throw error
  }
}
