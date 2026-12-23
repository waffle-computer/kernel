import { MessageChannelConstructor } from "../../../proc/intrinsics/channels.ts"

/**
 * Lets the page do other things before more output comes. A message does it, not a timer: a hidden page gets its timers up to a
 * second late.
 */
export function nextTurn(): Promise<void> {
  const { port1, port2 } = new MessageChannelConstructor()
  const { promise, resolve } = Promise.withResolvers<void>()
  port1.onmessage = () => {
    port1.close()
    resolve()
  }
  port2.postMessage(null)
  return promise
}
