// A realm whose host clock and kernel answers are scripted: it aligns its boot clock as a guest
// Worker does and reports how far its clocks then are from the kernel's.

/** This Worker's origin is `skewMs` late, and each question and answer take a fixed time. */
export interface ScriptedClockStart {
  readonly skewMs: number
  readonly outUs: number
  readonly backUs: number
}

export interface ScriptedClockErrors {
  readonly sinceBoot: bigint
  readonly unix: bigint
  readonly rounds: number
}

const NS_PER_MS = 1_000_000n
const US_PER_MS = 1_000
const NS_PER_US = 1_000n
const BOOT_MS = 1_800_000_000_000
/** How long after boot this Worker's origin really is. */
const LATE_MS = 7_200_000

async function run({ skewMs, outUs, backUs }: ScriptedClockStart): Promise<ScriptedClockErrors> {
  // Whole microseconds, so every reading is exact.
  let nowUs = 50_000
  globalThis.performance = {
    timeOrigin: BOOT_MS + LATE_MS + skewMs,
    now: () => nowUs / US_PER_MS,
  } as Performance
  const kernel = () => BigInt(LATE_MS) * NS_PER_MS + BigInt(nowUs) * NS_PER_US
  const clock = await import("../../core/control/boot-clock.js")
  clock.installBootEpoch(BigInt(BOOT_MS) * NS_PER_MS)
  let rounds = 0
  clock.alignBootClock(() => {
    rounds++
    nowUs += outUs
    const answer = kernel()
    nowUs += backUs
    return answer
  })
  return {
    sinceBoot: clock.sinceBootNs() - kernel(),
    unix: clock.unixNowNs() - BigInt(BOOT_MS) * NS_PER_MS - kernel(),
    rounds,
  }
}

self.onmessage = async ({ data }: MessageEvent<ScriptedClockStart>) => postMessage(await run(data))
