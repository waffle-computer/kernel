import { expect } from "bun:test"
import {
  createNotificationBridge,
  type NotificationBridge,
} from "../../browser/notification-relay.js"
import type { WorkerSource } from "../../browser/worker/source.js"
import { notificationParker } from "./notification-park.js"

export interface NotificationGuest {
  readonly bridge: NotificationBridge
  readonly word: Int32Array
  readonly replies: unknown[]
  park(): void
}

/** Arms one bridge on its own word, the way a guest's NotificationWaitScope does. */
export async function notificationGuest(source?: WorkerSource): Promise<NotificationGuest> {
  const bridge = createNotificationBridge(source)
  const word = new Int32Array(new SharedArrayBuffer(4))
  const replies: unknown[] = []
  const port = bridge.connection.port
  const armed = new Promise<unknown>((resolve) => {
    port.onmessage = ({ data }) => {
      replies.push(data)
      resolve(data)
    }
  })
  const parker = notificationParker(
    bridge.connection.state,
    (request) => port.postMessage(request),
    () => [Atomics.load(word, 0)],
  )
  port.postMessage({ type: "arm", words: [{ cells: word, index: 0 }] })
  expect(await armed).toEqual({ type: "armed" })
  return {
    bridge,
    word,
    replies,
    park: () => void parker.park(),
  }
}

/** Parks, changes the guest's word and waits up to 1 s for its publication. */
export async function forwarded({ bridge, word, park }: NotificationGuest): Promise<boolean> {
  const state = bridge.connection.state
  const sequence = Atomics.load(state, 0)
  park()
  await new Promise((resolve) => setTimeout(resolve, 5))
  Atomics.add(word, 0, 1)
  Atomics.notify(word, 0)
  const waiting = Atomics.waitAsync(state, 0, sequence, 1000)
  return (waiting.async ? await waiting.value : waiting.value) !== "timed-out"
}
