import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeErrno, type PipeController, type PipeEndpoint } from "../proc/pipes.js"
import { benchmarkPipes, median, Readers } from "./fixtures/pipe-benchmark-setup.js"
import { unrelatedExits } from "./fixtures/pipe-benchmark-exits.js"
import { SMALL_BYTES, STREAM_BYTES, workerRows } from "./fixtures/pipe-benchmark-workloads.js"

// Single-reader controls, a shell handing stdin to a child, and competing processes on Bun.
// The first group calls one endpoint on one thread, so it measures the code alone, in
// nanoseconds per call. The second runs each process in its own Worker: the time of a 1-byte
// message there and back, and the rates of one-way streams of 64 KiB and of 64-byte writes into a
// reader with a 64 KiB buffer.
// Each Worker sample includes elapsed time and, on Bun, process CPU across all threads.
// The row medians summarize those measurements independently.
//   bun tests/pipe-benchmark.ts [--runs N] [--ops N] [--messages N] [--megabytes N] [--exits N]
//   bun tests/pipe-benchmark.ts --browsers [--runs N] [--messages N] [--megabytes N]
// Add --workers-only on either host to omit the Bun microbenchmarks and exit sweep
// or the browser C pipeline (which needs the pinned WASI SDK).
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
// Three engines run serially under one page-runner deadline.
const browsers = args.includes("--browsers")
const messages = count("--messages", browsers ? 1_000 : 2_000)
const megabytes = count("--megabytes", browsers ? 16 : 64)
const exits = count("--exits", 1_000)
const workersOnly = args.includes("--workers-only")
const workload = { runs, messages, megabytes }
if (browsers) {
  const { browserPipes } = await import("./pipe-benchmark-browser.js")
  await browserPipes(workload, workersOnly)
  process.exit(0)
}
const SMALL_WRITES = 64
const started = { wall: performance.now(), cpu: process.cpuUsage() }

type OpenPipe = ReturnType<typeof benchmarkPipes>["open"]

/** Allow at most one delivery turn when a read needs the supervisor. */
function readWithDelivery(controller: PipeController, reader: PipeEndpoint, buffer: Uint8Array) {
  const got = reader.tryRead([buffer])
  if (got !== -PipeErrno.AGAIN) return got
  controller.pumpRelay()
  return reader.tryRead([buffer])
}

function transfer(open: OpenPipe, bytes: number, writes: number, capacity: number) {
  const { controller, reader, writer } = open()
  const data = new Uint8Array(bytes)
  const buffer = new Uint8Array(capacity)
  return () => {
    for (let index = 0; index < writes; index++) {
      if (writer.tryWrite([data]) !== bytes) throw new Error("short benchmark write")
    }
    let left = bytes * writes
    while (left > 0) {
      const got = readWithDelivery(controller, reader, buffer)
      if (got <= 0 || got > left) throw new Error(`read ${got} with ${left} bytes left`)
      left -= got
    }
  }
}

/** One call of each operation a program repeats, on a pipe in the state that operation needs. */
function operations(open: OpenPipe): Record<string, () => () => unknown> {
  const byte = new Uint8Array(1)
  const both = RIGHT_FD_READ | RIGHT_FD_WRITE
  const ended = () => {
    const pipe = open()
    pipe.writer.close()
    return pipe
  }
  return {
    "write and read 1 byte": () => transfer(open, 1, 1, 1),
    "write 1 byte, read up to 64 KiB": () => transfer(open, 1, 1, STREAM_BYTES),
    "64 writes of 64 bytes, read 4 KiB": () =>
      transfer(open, SMALL_BYTES, SMALL_WRITES, SMALL_BYTES * SMALL_WRITES),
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

async function report(mode: Readers) {
  const calls = workersOnly || mode === Readers.Competing ? undefined : singleThread(mode)
  return { ...calls, ...(await workerRows(mode, workload)) }
}

const direct = await report(Readers.Direct)
const relay = await report(Readers.AfterChildExit)
const registered = await report(Readers.Registered)
const shellHandoff = await report(Readers.Shell)
const competing = await report(Readers.Competing)
const churn = workersOnly ? undefined : unrelatedExits(exits, runs)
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
      ops: workersOnly ? undefined : ops,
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
