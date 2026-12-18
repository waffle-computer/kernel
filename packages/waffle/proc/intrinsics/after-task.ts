import { MapConstructor, mapDelete, mapGet, mapSet, reflectApply as apply } from "./core.ts"
import { MessageChannelConstructor } from "./channels.ts"
import { postPortMessage, setPortMessageHandler } from "./host.ts"

// Runs a callback in its own task. Browsers clamp nested zero-delay timers to at least 4 ms, so a
// loop that yields with setTimeout(0) spends most of its time asleep. A message on a private
// channel runs as soon as the queue reaches it. Guest code cannot replace any step of it.

type NodePortMethod = (() => void) | undefined
const portPrototype = globalThis.MessagePort?.prototype as
  | (MessagePort & { readonly ref?: NodePortMethod; readonly unref?: NodePortMethod })
  | undefined
const portRef = portPrototype?.ref
const portUnref = portPrototype?.unref

let receiver: MessagePort | undefined
let sender: MessagePort | undefined
/** The callbacks that wait for their task, numbered from `next` up to `end`. */
const waiting = new MapConstructor<number, () => void>()
let next = 0
let end = 0

/** Node and Bun keep the process alive while a port listens: only while a callback waits. */
function holdProcess(hold: boolean): void {
  const method = hold ? portRef : portUnref
  if (method) apply(method, receiver!, [])
}

function runNext(): void {
  const callback = mapGet(waiting, next)
  mapDelete(waiting, next)
  next++
  if (next === end) holdProcess(false)
  callback?.()
}

/** Calls `callback` in a later task, after the messages and timers that are due before it. */
export function afterTask(callback: () => void): void {
  if (!receiver) {
    const channel = new MessageChannelConstructor()
    receiver = channel.port1
    sender = channel.port2
    setPortMessageHandler(receiver, runNext)
  }
  if (next === end) holdProcess(true)
  mapSet(waiting, end++, callback)
  postPortMessage(sender!, null)
}
