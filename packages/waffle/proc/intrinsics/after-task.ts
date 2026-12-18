import { MessageChannelConstructor } from "./channels.ts"
import { MapConstructor, mapDelete, mapGet, mapSet } from "./core.ts"
import { postPortMessage, setPortMessageHandler } from "./host.ts"

// Runs a callback in its own task. Guest code cannot replace any step of it.
//
// Node and Bun have `setImmediate`. They handle up to a thousand messages of one port in a single
// turn, so a loop that posts to its own port would hold up every other task there. Browsers handle
// one message per task. They clamp nested zero-delay timers to at least 4 ms, so a loop that yields
// with setTimeout(0) would spend most of its time asleep.

type ScheduleImmediate = (callback: () => void) => unknown
const hostImmediate = (globalThis as { setImmediate?: ScheduleImmediate }).setImmediate
const scheduleImmediate = hostImmediate?.bind(globalThis) as ScheduleImmediate | undefined

let sender: MessagePort | undefined
/** The callbacks that wait for their message, numbered from `next` up to `end`. */
const waiting = new MapConstructor<number, () => void>()
let next = 0
let end = 0

function runNext(): void {
  const callback = mapGet(waiting, next)
  mapDelete(waiting, next)
  next++
  callback?.()
}

function openChannel(): MessagePort {
  const channel = new MessageChannelConstructor()
  setPortMessageHandler(channel.port1, runNext)
  return channel.port2
}

/** Calls `callback` in a later task, so that other tasks of this thread run in between. */
export function afterTask(callback: () => void): void {
  if (scheduleImmediate) {
    scheduleImmediate(callback)
    return
  }
  sender ??= openChannel()
  mapSet(waiting, end++, callback)
  postPortMessage(sender, null)
}
