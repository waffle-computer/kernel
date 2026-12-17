import { createWiredSupervisor } from "../support/owned-supervisor.js"
import { DescriptorTable } from "../../core/descriptors.js"
import { RIGHT_FD_READ } from "../../core/rights.js"
import { TestVfs } from "../vfs-test-fs.js"
import { ProcessABI } from "../../proc/abi.js"
import type { PipeEndpointHandle } from "../../proc/pipes.js"
import { ExecutableRegistry } from "../../proc/registry.js"

/** A reader's scan in its own thread. With `stop` it stops once at one atomic load of the pipe
 * buffer (its byte offset and index, and whether to stop before or after the load) so the
 * supervisor can move bytes while the scan is in progress. `operation` is what it runs, and the
 * results it leaves in gate words 2 and 3:
 * - `readiness` (the default): the endpoint's readiness; nbytes, then its readable and hangup
 *   flags as bits 0 and 1.
 * - `poll`: the reader's process makes a zero-timeout runtime_proc.poll, then reads up to 8 bytes;
 *   the poll's event count, then the read's result.
 * - `read`: one nonblocking read of up to 8 bytes; its result.
 * - `epoll`: the pipe-wide epoll scan for a read end; its event mask.
 * Gate word 0 is set by the test (1 scan, 2 resume), word 1 by this worker (1 stopped, 3 waiting
 * for a relay handoff to end, 2 done). */
interface ScanStop {
  byteOffset: number
  index: number
  after: boolean
}

interface ScanMessage {
  handle: PipeEndpointHandle
  gate: Int32Array
  stop?: ScanStop
  operation?: "readiness" | "poll" | "read" | "epoll"
}

const isolated = import("./pipes-intrinsics.ts").then(({ isolatedPipes }) => isolatedPipes())

const ALL = (1n << 29n) - 1n
const SUBSCRIPTIONS = 256
const EVENTS = 512
const BYTES = 4096
const READ_BYTES = 8

function publish(gate: Int32Array, state: number): void {
  Atomics.store(gate, 1, state)
  Atomics.notify(gate, 1)
}

/** A process whose only subscription is a read on `reader`: poll it once with a zero timeout,
 * then read. Returns [events, read result]. */
function pollThenRead(reader: Parameters<DescriptorTable["open"]>[0]): [number, number] {
  const descriptors = new DescriptorTable()
  const fs = new TestVfs()
  const supervisor = createWiredSupervisor({
    registry: new ExecutableRegistry(),
    launch() {
      throw new Error("not launched by this test")
    },
  }).supervisor
  try {
    const pid = supervisor.createRoot({ descriptors })
    const memory = new WebAssembly.Memory({ initial: 1 })
    const abi = new ProcessABI({
      processIdentity: supervisor.get(pid)!.processIdentity,
      memory,
      descriptors,
      fs,
      pid,
      service: supervisor,
      signals: supervisor.get(pid)!,
      wait() {
        throw new Error("a zero-timeout poll slept")
      },
    })
    const fd = descriptors.open(reader, ALL, ALL)
    const view = new DataView(memory.buffer)
    view.setUint32(SUBSCRIPTIONS, 0, true)
    view.setUint32(SUBSCRIPTIONS + 4, fd, true)
    view.setBigUint64(SUBSCRIPTIONS + 8, 1n, true)
    const events = abi.imports.poll!(SUBSCRIPTIONS, 1, 0, EVENTS)
    return [events, abi.imports.read!(fd, BYTES, READ_BYTES)]
  } finally {
    descriptors.dispose()
    fs.close()
    supervisor.dispose()
  }
}

self.onmessage = async ({ data }: MessageEvent<ScanMessage>) => {
  const { pipes, atomics } = await isolated
  const reader = pipes.attachPipeEndpoint(data.handle)
  const { gate, stop } = data
  const { load, wait } = atomics
  const scan = (): [number, number] => {
    if (data.operation === "poll") return pollThenRead(reader)
    if (data.operation === "read") return [reader.tryRead([new Uint8Array(READ_BYTES)]), 0]
    if (data.operation === "epoll")
      return [new pipes.SharedPipe(data.handle).epollState(RIGHT_FD_READ).mask, 0]
    const state = reader.readiness()
    return [state.nbytes ?? -1, Number(state.readable) | (Number(state.hangup) << 1)]
  }
  let stopped = false
  let waited = false
  const pause = () => {
    stopped = true
    publish(gate, 1)
    Atomics.wait(gate, 0, 1)
  }
  atomics.load = ((array: Int32Array, index: number) => {
    const target =
      stop !== undefined &&
      !stopped &&
      array.buffer === data.handle.buffer &&
      array.byteOffset === stop.byteOffset &&
      index === stop.index
    if (target && !stop.after) pause()
    const value = Reflect.apply(load, Atomics, [array, index]) as number
    if (target && stop.after) pause()
    return value
  }) as typeof Atomics.load
  atomics.wait = ((...args: Parameters<typeof Atomics.wait>) => {
    if (!waited && args[0].buffer === data.handle.buffer) {
      waited = true
      publish(gate, 3)
    }
    return Reflect.apply(wait, Atomics, args) as ReturnType<typeof Atomics.wait>
  }) as typeof Atomics.wait
  self.postMessage("ready")
  Atomics.wait(gate, 0, 0)
  const [result, detail] = scan()
  Atomics.store(gate, 2, result)
  Atomics.store(gate, 3, detail)
  atomics.load = load
  atomics.wait = wait
  publish(gate, 2)
}
