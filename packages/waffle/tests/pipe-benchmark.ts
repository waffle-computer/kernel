import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeErrno } from "../proc/pipes.js"
import { benchmarkPipes, median, Readers } from "./fixtures/pipe-benchmark-setup.js"
import { unrelatedExits } from "./fixtures/pipe-benchmark-exits.js"
import type { PipeBenchmarkTask } from "./fixtures/pipe-benchmark-worker.js"
import { PipeBenchmarkGate } from "./fixtures/pipe-benchmark-gate.js"

// Single-reader controls, a shell handing stdin to a child, and competing processes on Bun.
// The first group calls one endpoint on one thread, so it measures the code alone, in
// nanoseconds per call. The second runs each process in its own Worker: the time of a 1-byte
// message there and back, and the rates of one-way streams of 64 KiB and of 64-byte writes into a
// reader with a 64 KiB buffer.
// Reports medians over `--runs` runs. Each Worker row also gives the median CPU time of one run
// across all threads, and the totals give the CPU time of the whole process beside the wall time.
//   bun tests/pipe-benchmark.ts [--runs N] [--ops N] [--messages N] [--megabytes N] [--exits N]
//   bun tests/pipe-benchmark.ts --browsers [--runs N]  (requires the pinned WASI SDK)
const args = process.argv.slice(2)
function count(name: string, fallback: number): number {
  const index = args.indexOf(name)
  if (index < 0) return fallback
  const value = Number(args[index + 1])
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`)
  return value
}
const runs = count("--runs", 9)
if (args.includes("--browsers")) {
  const { browserPipelines } = await import("./pipe-benchmark-browser.js")
  await browserPipelines(runs)
  process.exit(0)
}
const ops = count("--ops", 200_000)
const messages = count("--messages", 2_000)
const megabytes = count("--megabytes", 64)
const exits = count("--exits", 1_000)
const STREAM_BYTES = 65_536
const SMALL_BYTES = 64
const SMALL_WRITES = 64
const started = { wall: performance.now(), cpu: process.cpuUsage() }

/** One call of each operation a program repeats, on a pipe in the state that operation needs. */
function operations(
  open: ReturnType<typeof benchmarkPipes>["open"],
): Record<string, () => () => unknown> {
  const byte = new Uint8Array(1)
  const both = RIGHT_FD_READ | RIGHT_FD_WRITE
  const ended = () => {
    const pipe = open()
    pipe.writer.close()
    return pipe
  }
  function transfer(bytes: number, writes: number, capacity: number) {
    const { controller, reader, writer } = open()
    const data = new Uint8Array(bytes)
    const buffer = new Uint8Array(capacity)
    return () => {
      for (let index = 0; index < writes; index++) {
        if (writer.tryWrite([data]) !== bytes) throw new Error("short benchmark write")
      }
      let left = bytes * writes
      while (left > 0) {
        let got = reader.tryRead([buffer])
        if (got === -PipeErrno.AGAIN) {
          controller.pumpRelay()
          got = reader.tryRead([buffer])
        }
        if (got <= 0 || got > left) throw new Error(`read ${got} with ${left} bytes left`)
        left -= got
      }
    }
  }
  return {
    "write and read 1 byte": () => transfer(1, 1, 1),
    "write 1 byte, read up to 64 KiB": () => transfer(1, 1, STREAM_BYTES),
    "64 writes of 64 bytes, read 4 KiB": () =>
      transfer(SMALL_BYTES, SMALL_WRITES, SMALL_BYTES * SMALL_WRITES),
    "read an empty pipe": () => {
      const { reader } = open()
      return () => reader.tryRead([byte])
    },
    "read at end of file": () => {
      const { reader } = ended()
      return () => reader.tryRead([byte])
    },
    "poll an empty read end": () => {
      const { reader } = open()
      return () => reader.readiness()
    },
    "poll a read end with data": () => {
      const { reader, writer } = open()
      writer.tryWrite([byte])
      return () => reader.readiness()
    },
    "poll a write end": () => {
      const { writer } = open()
      return () => writer.readiness()
    },
    "epoll scan of both ends": () => {
      const shared = new SharedPipe(open().controller.sharedHandle())
      return () => shared.epollState(both)
    },
  }
}

function sampleCalls(call: () => unknown, calls: number) {
  const cpu = process.cpuUsage()
  const from = performance.now()
  for (let index = 0; index < calls; index++) call()
  const wallNs = ((performance.now() - from) * 1e6) / calls
  const used = process.cpuUsage(cpu)
  return { wallNs, cpuNs: ((used.user + used.system) * 1000) / calls }
}

function singleThread(mode: Readers) {
  const pipes = benchmarkPipes(mode, true)
  const nanosPerCall: Record<string, number> = {}
  const cpuNanosPerCall: Record<string, number> = {}
  try {
    for (const [name, prepare] of Object.entries(operations(pipes.open))) {
      const call = prepare()
      const calls = name.startsWith("64 writes") ? Math.ceil(ops / SMALL_WRITES) : ops
      sampleCalls(call, calls)
      const samples = Array.from({ length: runs }, () => sampleCalls(call, calls))
      nanosPerCall[name] = median(samples.map((s) => s.wallNs))
      cpuNanosPerCall[name] = median(samples.map((s) => s.cpuNs))
    }
    return { nanosPerCall, cpuNanosPerCall }
  } finally {
    pipes.dispose()
  }
}

/** Time the common start through the final transfer. Exclude Worker creation
 * and teardown from both clocks. CPU includes the supervisor. */
async function inWorkers(tasks: readonly Omit<PipeBenchmarkTask, "gate">[]) {
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const workers: Worker[] = []
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(() => deadline.reject(new Error("pipe Workers timed out")), 180_000)
  const next = (worker: Worker) =>
    new Promise<unknown>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<unknown>) => resolve(data)
      worker.onerror = (event) => reject(new Error(event.message))
    })
  try {
    while (workers.length < tasks.length)
      workers.push(new Worker(new URL("./fixtures/pipe-benchmark-worker.ts", import.meta.url).href))
    const ready = workers.map(next)
    for (const [index, worker] of workers.entries()) worker.postMessage({ ...tasks[index]!, gate })
    await Promise.race([Promise.all(ready), deadline.promise])
    const finished = workers.map(next)
    const cpu = process.cpuUsage()
    Atomics.store(gate, PipeBenchmarkGate.WORD, PipeBenchmarkGate.OPEN)
    Atomics.notify(gate, PipeBenchmarkGate.WORD)
    const durations = await Promise.race([Promise.all(finished), deadline.promise])
    const used = process.cpuUsage(cpu)
    return { ms: Math.max(...durations.map(Number)), cpuMs: (used.user + used.system) / 1000 }
  } finally {
    clearTimeout(timer)
    await Promise.all(workers.map((worker) => worker.terminate()))
  }
}

/** Microseconds for a 1-byte message and its 1-byte answer between two processes. */
async function roundTripMicros(mode: Readers) {
  const pipes = benchmarkPipes(mode)
  const task = { bytes: 1, count: messages }
  try {
    const there = pipes.open()
    const back = pipes.open(true)
    const { ms, cpuMs } = await inWorkers([
      { ...task, steps: [there.writer.handle(), back.reader.handle()] },
      { ...task, steps: [there.reader.handle(), back.writer.handle()] },
    ])
    return { value: (ms * 1000) / messages, cpuMs }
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
    const { ms, cpuMs } = await inWorkers(tasks)
    return { value: (megabytes * 1000) / ms, cpuMs }
  } finally {
    pipes.dispose()
  }
}

/** The median result of a Worker row, and the median CPU time in milliseconds one run of it
 * takes across every thread of the process. */
async function medianOf(sample: () => Promise<{ value: number; cpuMs: number }>) {
  const values: number[] = []
  const cpuMs: number[] = []
  for (let run = 0; run < runs; run++) {
    const result = await sample()
    values.push(result.value)
    cpuMs.push(result.cpuMs)
  }
  return {
    median: Math.round(median(values) * 10) / 10,
    cpuMs: Math.round(median(cpuMs) * 10) / 10,
  }
}

async function streams(mode: Readers) {
  return {
    streamMebibytesPerSecond: await medianOf(() => streamRate(mode, STREAM_BYTES, megabytes)),
    smallWriteMebibytesPerSecond: await medianOf(() =>
      streamRate(mode, SMALL_BYTES, Math.ceil(megabytes / 8)),
    ),
  }
}

async function report(mode: Readers) {
  return {
    ...singleThread(mode),
    roundTripMicros: await medianOf(() => roundTripMicros(mode)),
    ...(await streams(mode)),
  }
}

const direct = await report(Readers.Direct)
const relay = await report(Readers.AfterChildExit)
const registered = await report(Readers.Registered)
const shellHandoff = await report(Readers.Shell)
const competing = await streams(Readers.Competing)
const churn = unrelatedExits(exits, runs)
const cpu = process.cpuUsage(started.cpu)
const totals = {
  wallMs: Math.round(performance.now() - started.wall),
  cpuMs: Math.round((cpu.user + cpu.system) / 1000),
}
console.log(
  JSON.stringify(
    {
      runtime: `bun ${Bun.version}`,
      runs,
      ops,
      messages,
      megabytes,
      direct,
      relay,
      registered,
      shellHandoff,
      competing,
      churn,
      totals,
    },
    null,
    2,
  ),
)
