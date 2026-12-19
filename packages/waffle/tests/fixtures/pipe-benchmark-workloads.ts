import { benchmarkPipes, median, Readers } from "./pipe-benchmark-setup.js"
import { inWorkers } from "./pipe-benchmark-workers.js"

export const STREAM_BYTES = 65_536
export const SMALL_BYTES = 64

export interface Workload {
  readonly runs: number
  readonly messages: number
  readonly megabytes: number
}

/** Microseconds for a 1-byte message and its 1-byte answer between two processes. */
async function roundTripMicros(mode: Readers, messages: number) {
  const pipes = benchmarkPipes(mode)
  const task = { bytes: 1, count: messages }
  try {
    const there = pipes.open()
    const back = pipes.open(true)
    const sample = await inWorkers([
      { ...task, steps: [there.writer.handle(), back.reader.handle()] },
      { ...task, steps: [there.reader.handle(), back.writer.handle()] },
    ])
    return { ...sample, value: (sample.ms * 1000) / messages }
  } finally {
    pipes.dispose()
  }
}

/** All readers start together. Each must consume its share before the clock stops. */
async function streamRate(mode: Readers, bytes: number, megabytes: number) {
  const pipes = benchmarkPipes(mode)
  const total = megabytes * 1_048_576
  try {
    const { readers, writer } = pipes.open()
    const tasks = [{ bytes, count: total / bytes, steps: [writer.handle()] }]
    for (const end of readers)
      tasks.push({
        bytes: STREAM_BYTES,
        count: total / STREAM_BYTES / readers.length,
        steps: [end.handle()],
      })
    const sample = await inWorkers(tasks)
    return { ...sample, value: (megabytes * 1000) / sample.ms }
  } finally {
    pipes.dispose()
  }
}

/** Preserve each run's elapsed and CPU times. The two medians are independent. */
async function summarize(runs: number, run: () => ReturnType<typeof streamRate>) {
  const samples = []
  for (let i = 0; i < runs; i++) samples.push(await run())
  const cpu = samples.flatMap(({ cpuMs }) => (cpuMs === undefined ? [] : [cpuMs]))
  return {
    median: median(samples.map((s) => s.value)),
    cpuMs: cpu.length ? median(cpu) : undefined,
    samples,
  }
}

/** Identical Worker workloads in Bun and in each isolated browser page. */
export async function workerRows(mode: Readers, { runs, messages, megabytes }: Workload) {
  // The competing stream has two consumers, so it cannot echo one reply per request.
  const roundTrip =
    mode === Readers.Competing
      ? undefined
      : await summarize(runs, () => roundTripMicros(mode, messages))
  return {
    roundTripMicros: roundTrip,
    streamMebibytesPerSecond: await summarize(runs, () =>
      streamRate(mode, STREAM_BYTES, megabytes),
    ),
    smallWriteMebibytesPerSecond: await summarize(runs, () =>
      streamRate(mode, SMALL_BYTES, Math.ceil(megabytes / 8)),
    ),
  }
}
