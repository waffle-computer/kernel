import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { PipeDirection } from "../core/slot-kind.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeController, type PipeEndpoint } from "../proc/pipes.js"
import type { PipeBenchmarkTask } from "./fixtures/pipe-benchmark-worker.js"

// What a pipe costs with one reader process (direct) and with several (relay), on Bun.
// The first group calls one endpoint on one thread, so it measures the code alone, in
// nanoseconds per call. The second runs each process in its own Worker: the time of a 1-byte
// message there and back, and the rate of a one-way stream of 64 KiB writes.
// Reports medians over `--runs` runs, and the CPU time of the whole process beside the wall time.
//   bun tests/pipe-benchmark.ts [--runs N] [--ops N] [--messages N] [--megabytes N]
const args = process.argv.slice(2)
function count(name: string, fallback: number): number {
  const index = args.indexOf(name)
  if (index < 0) return fallback
  const value = Number(args[index + 1])
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`)
  return value
}
const runs = count("--runs", 9)
const ops = count("--ops", 200_000)
const messages = count("--messages", 2_000)
const megabytes = count("--megabytes", 64)
const STREAM_BYTES = 65_536
const started = { wall: performance.now(), cpu: process.cpuUsage() }

function median(values: readonly number[]): number {
  const sorted = values.toSorted((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]!
}

interface Pipe {
  readonly controller: PipeController
  readonly reader: PipeEndpoint
  readonly writer: PipeEndpoint
}
function makePipe(relay: boolean, options: ConstructorParameters<typeof PipeController>[0]): Pipe {
  const controller = new PipeController(options)
  const reader = controller.retain(1, PipeDirection.READ)
  const writer = controller.retain(2, PipeDirection.WRITE)
  // A second reader process makes the pipe relay for good.
  if (relay) controller.retain(3, PipeDirection.READ).close()
  return { controller, reader, writer }
}

/** One call of each operation a program repeats, on a pipe in the state that operation needs. */
function operations(relay: boolean): Record<string, () => () => unknown> {
  const manual = { relay: "manual" } as const
  const byte = new Uint8Array(1)
  const both = RIGHT_FD_READ | RIGHT_FD_WRITE
  const open = () => makePipe(relay, manual)
  const ended = () => {
    const pipe = open()
    pipe.writer.close()
    return pipe
  }
  return {
    "write and read 1 byte": () => {
      const { controller, reader, writer } = open()
      if (!relay)
        return () => {
          writer.tryWrite([byte])
          return reader.tryRead([byte])
        }
      return () => {
        reader.tryRead([byte])
        writer.tryWrite([byte])
        controller.pumpRelay()
        return reader.tryRead([byte])
      }
    },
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

function nanosPerCall(call: () => unknown): number {
  const from = performance.now()
  for (let index = 0; index < ops; index++) call()
  return ((performance.now() - from) * 1e6) / ops
}

function singleThread(relay: boolean): Record<string, number> {
  const entries = Object.entries(operations(relay)).map(([name, prepare]) => {
    const call = prepare()
    nanosPerCall(call)
    const samples = Array.from({ length: runs }, () => nanosPerCall(call))
    return [name, Math.round(median(samples) * 10) / 10] as const
  })
  return Object.fromEntries(entries)
}

/** Run each task in its own Worker while this thread relays, as a page does; returns the longest
 * time any of them took from the common start. */
async function inWorkers(tasks: readonly Omit<PipeBenchmarkTask, "gate">[]): Promise<number> {
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const workers = tasks.map(
    () => new Worker(new URL("./fixtures/pipe-benchmark-worker.ts", import.meta.url).href),
  )
  const next = (worker: Worker) =>
    new Promise<unknown>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<unknown>) => resolve(data)
      worker.onerror = (event) => reject(new Error(event.message))
    })
  try {
    const ready = workers.map(next)
    for (const [index, worker] of workers.entries()) worker.postMessage({ ...tasks[index]!, gate })
    await Promise.all(ready)
    const finished = workers.map(next)
    Atomics.store(gate, 0, 1)
    Atomics.notify(gate, 0)
    return Math.max(...(await Promise.all(finished)).map(Number))
  } finally {
    for (const worker of workers) worker.terminate()
  }
}

/** Microseconds for a 1-byte message and its 1-byte answer between two processes. */
async function roundTripMicros(relay: boolean): Promise<number> {
  const there = makePipe(relay, {})
  const back = makePipe(relay, {})
  const task = { bytes: 1, count: messages }
  try {
    const ms = await inWorkers([
      { ...task, steps: [there.writer.handle(), back.reader.handle()] },
      { ...task, steps: [there.reader.handle(), back.writer.handle()] },
    ])
    return (ms * 1000) / messages
  } finally {
    there.controller.dispose()
    back.controller.dispose()
  }
}

/** MiB per second from one process to another. */
async function streamRate(relay: boolean): Promise<number> {
  const { controller, reader, writer } = makePipe(relay, {})
  const task = { bytes: STREAM_BYTES, count: (megabytes * 1_048_576) / STREAM_BYTES }
  try {
    const ms = await inWorkers([
      { ...task, steps: [writer.handle()] },
      { ...task, steps: [reader.handle()] },
    ])
    return (megabytes * 1000) / ms
  } finally {
    controller.dispose()
  }
}

async function medianOf(sample: () => Promise<number>): Promise<number> {
  const values: number[] = []
  for (let run = 0; run < runs; run++) values.push(await sample())
  return Math.round(median(values) * 10) / 10
}

async function report(relay: boolean) {
  return {
    nanosPerCall: singleThread(relay),
    roundTripMicros: await medianOf(() => roundTripMicros(relay)),
    streamMebibytesPerSecond: await medianOf(() => streamRate(relay)),
  }
}

const direct = await report(false)
const relay = await report(true)
const cpu = process.cpuUsage(started.cpu)
const totals = {
  wallMs: Math.round(performance.now() - started.wall),
  cpuMs: Math.round((cpu.user + cpu.system) / 1000),
}
console.log(
  JSON.stringify({ runtime: `bun ${Bun.version}`, runs, ops, direct, relay, totals }, null, 2),
)
