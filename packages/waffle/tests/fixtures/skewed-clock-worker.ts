// A realm with a moved origin that installs the page's boot epoch and aligns to the page's clock.
import { skewOrigin } from "./skewed-origin.js"

export interface SkewedClockStart {
  readonly skewMs: number
  readonly epoch: bigint
}

/** What the Worker sends: a request for the reference's time, or both its clocks once aligned. */
export type SkewedClockMessage = "ask" | { readonly sinceBoot: bigint; readonly unix: bigint }

let answer: (reference: bigint) => void = () => {}

async function run({ skewMs, epoch }: SkewedClockStart): Promise<void> {
  skewOrigin(skewMs)
  const clock = await import("../../core/control/boot-clock.js")
  clock.installBootEpoch(epoch)
  await clock.alignBootClockAsync(() => {
    const asked = Promise.withResolvers<bigint>()
    answer = asked.resolve
    postMessage("ask" satisfies SkewedClockMessage)
    return asked.promise
  })
  const reading = { sinceBoot: clock.sinceBootNs(), unix: clock.unixNowNs() }
  postMessage(reading satisfies SkewedClockMessage)
}

self.onmessage = ({ data }: MessageEvent<SkewedClockStart | bigint>) => {
  if (typeof data === "bigint") answer(data)
  else void run(data)
}
