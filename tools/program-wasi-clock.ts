import { EFAULT, EINVAL, SUCCESS } from "../packages/waffle/core/control/errno.ts"
import {
  EVENTTYPE_CLOCK,
  EventRecord,
  SUBCLOCK_ABSTIME,
  SubscriptionClock,
  SubscriptionRecord,
} from "../packages/waffle/core/wasi/poll-layout.ts"

const SUBCLOCK_RELATIVE = 0

export interface StockClock {
  clock_time_get(id: number, precision: bigint, output: number): number
  poll_oneoff(input: number, output: number, count: number, events: number): number
}

/**
 * Node's single-clock poll treats an absolute timeout as a duration. Read the same
 * clock through Preview 1 and let Node wait on the remaining duration. Only the
 * private command's input record is borrowed, with both fields restored on return.
 */
export function stockPoll(host: StockClock, memory: () => WebAssembly.Memory) {
  return (input: number, output: number, count: number, events: number): number => {
    if (count !== 1) return host.poll_oneoff(input, output, count, events)
    input >>>= 0
    output >>>= 0
    events >>>= 0
    const view = new DataView(memory().buffer)
    const end = input + SubscriptionRecord.Bytes
    if (end > view.byteLength) return EFAULT
    const flags = input + SubscriptionClock.Flags
    if (
      view.getUint8(input + SubscriptionRecord.Type) !== EVENTTYPE_CLOCK ||
      view.getUint16(flags, true) !== SUBCLOCK_ABSTIME
    )
      return host.poll_oneoff(input, output, count, events)
    if (
      output + EventRecord.Bytes > view.byteLength ||
      events + Uint32Array.BYTES_PER_ELEMENT > view.byteLength
    )
      return EFAULT
    if (
      (output < end && input < output + EventRecord.Bytes) ||
      (events < end && input < events + Uint32Array.BYTES_PER_ELEMENT)
    )
      return EINVAL
    const timeout = input + SubscriptionClock.Timeout
    const deadline = view.getBigUint64(timeout, true)
    try {
      const result = host.clock_time_get(
        view.getUint32(input + SubscriptionClock.Id, true),
        0n,
        timeout,
      )
      if (result !== SUCCESS) return result
      const now = view.getBigUint64(timeout, true)
      view.setBigUint64(timeout, deadline > now ? deadline - now : 0n, true)
      view.setUint16(flags, SUBCLOCK_RELATIVE, true)
      return host.poll_oneoff(input, output, count, events)
    } finally {
      view.setBigUint64(timeout, deadline, true)
      view.setUint16(flags, SUBCLOCK_ABSTIME, true)
    }
  }
}
