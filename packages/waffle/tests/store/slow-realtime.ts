/** A Worker at the low end of the range wallNow accepts. Load the clock only after setting both readings. */
let date = 0
Date.now = () => date
performance.now = () => 0
const { timeOf } = await import("../../kernel/abi/clocks.ts")
const { Clock } = await import("../../kernel/abi/wire.ts")
const { setShared } = await import("../../store/clock.ts")

onmessage = ({ data }: MessageEvent<number>) => {
  // Date ticks between two reads that performance.now rounds to the same instant.
  date = data - 1
  setShared(0)
  const before = timeOf(Clock.REALTIME)
  date = data
  postMessage([before, timeOf(Clock.REALTIME)])
}
