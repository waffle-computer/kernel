/** Register before any imports so the writer's message cannot arrive while the Worker loads the clock. */
onmessage = async ({ data }: MessageEvent<number>) => {
  let date = data - 1
  Date.now = () => date
  performance.now = () => 0
  const { timeOf } = await import("../../kernel/abi/clocks.ts")
  const { Clock } = await import("../../kernel/abi/wire.ts")
  const { setShared } = await import("../../store/clock.ts")

  // Start below the range wallNow accepts. Date ticks between two reads that performance.now rounds to the same instant.
  setShared(0)
  const before = timeOf(Clock.REALTIME)
  date = data
  postMessage([before, timeOf(Clock.REALTIME)])
}
