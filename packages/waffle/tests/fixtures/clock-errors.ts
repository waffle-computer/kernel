import type { WorstClockError } from "./boot-clock-e2e.js"

const CHANNEL = "boot-clock-errors"

/** Tell the page that this Worker's clock can be `errorNs` off the kernel's. */
export function reportClockError(errorNs: bigint): void {
  const channel = new BroadcastChannel(CHANNEL)
  channel.postMessage(errorNs)
  channel.close()
}

/** Collect the errors Workers report from now until `close`. */
export function collectClockErrors(): { readonly worst: WorstClockError; close(): void } {
  const channel = new BroadcastChannel(CHANNEL)
  let worst = 0n
  channel.onmessage = ({ data }: MessageEvent<bigint>) => {
    if (data > worst) worst = data
  }
  return { worst: () => worst, close: () => channel.close() }
}
