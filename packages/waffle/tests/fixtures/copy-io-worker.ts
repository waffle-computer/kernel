import { parentPort, workerData } from "node:worker_threads"
import { createJobStopController } from "../../browser/worker/job-stop.js"
import { WorkerCopyFence } from "../../browser/worker/copy-fence.js"
import { NET_MSG_TRUNC } from "../../browser/net/socket-lane-layout.js"
import { KernelSocketClient } from "../../browser/worker/socket-client.js"
import { OpenDescription, type Stream } from "../../core/descriptors.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { RIGHT_FD_READ } from "../../core/rights.js"
import { Wasi } from "../../core/wasi.js"
import { parkLaneWaitCells, parkLaneStopAck } from "../../core/control/park-lane.js"
import { createSupervisedWaitImports } from "../../interrupt/wait.js"
import { observeWorkerWrites } from "../../proc/intrinsics/core.js"
import { VfsGuestClient } from "../../vfs/transport/guest-client.js"
import { ROOT_CALLER } from "../../vfs/types.js"
import { guestModule } from "./publication-wasm.js"
import { TestVfs } from "../vfs-test-fs.js"

export interface CopyIoInput {
  kind: "read" | "recv" | "timeout"
  lane: SharedArrayBuffer
  copyControl: SharedArrayBuffer
  parkLane: SharedArrayBuffer
  memory: WebAssembly.Memory
  checks: Int32Array
  job: Int32Array
}

const input: CopyIoInput = workerData
const park = new Int32Array(input.parkLane, 0, 1)
const stop = createJobStopController(
  undefined,
  () => true,
  () => {},
)
stop.bind(input.job, parkLaneStopAck(input.parkLane), undefined, park)
const writer = new WorkerCopyFence(
  input.copyControl,
  park,
  () => parentPort!.postMessage(null),
  () => {
    Atomics.add(input.checks, 0, 1)
    stop.parkWhileStopped()
  },
  stop.acknowledgeDrain,
)

function read(): number {
  const channel = new MessageChannel()
  const client = new VfsGuestClient({
    laneId: 1,
    sab: input.lane,
    ownerEpoch: 1,
    park,
    doorbellPort: channel.port1,
    caller: ROOT_CALLER,
  })
  try {
    const bytes = new Uint8Array(input.memory.buffer)
    return client.readvSync(3, [bytes.subarray(0, 2), bytes.subarray(8, 16)])
  } finally {
    client.close()
    channel.port2.close()
  }
}

function recv(): number {
  const channel = new MessageChannel()
  const client = new KernelSocketClient({
    connection: { lane: input.lane, port: channel.port1 },
    park,
    interruptPending: () => false,
    checkActive() {},
    raiseSigpipe() {},
  })
  const stream: Stream = {
    kind: NodeKinds.SOCKET,
    recv(chunks) {
      const result = client.recv({ kernelFd: 4, descId: 1, slotIncarnation: 1 }, chunks[0]!, 0)
      return { count: result.count, truncated: (result.flags & NET_MSG_TRUNC) !== 0 }
    },
    read() {
      throw new Error("expected recv")
    },
    write() {
      throw new Error("unexpected send")
    },
    readiness() {
      throw new Error("unexpected poll")
    },
  }
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: new TestVfs(),
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {},
  })
  const fd = wasi.descriptors.add(new OpenDescription(stream), {
    rightsBase: RIGHT_FD_READ,
    rightsInheriting: 0n,
  })
  const module = guestModule("wasi_snapshot_preview1", [
    { name: "sock_recv", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
  ])
  try {
    const iov = new Uint32Array(input.memory.buffer, 32, 2)
    iov.set([0, 4])
    const imports = wasi.imports(module, { env: { memory: input.memory } })
    const receive = imports.wasi_snapshot_preview1!.sock_recv
    if (typeof receive !== "function") throw new Error("missing sock_recv")
    return receive(fd, 32, 1, 0, 8, 12)
  } finally {
    client.dispose()
    channel.port2.close()
  }
}

function run(): number {
  if (input.kind === "read") return read()
  if (input.kind === "recv") return recv()
  const waits = createSupervisedWaitImports(
    input.memory,
    parkLaneWaitCells(input.parkLane),
    () => 0,
  )
  const result = waits.__waffle_wait32(0, 0, 0n, 0)
  Atomics.store(new Int32Array(input.memory.buffer), 0, result)
  return result
}

observeWorkerWrites(writer)
try {
  parentPort!.postMessage(run())
} finally {
  observeWorkerWrites(undefined)
  parentPort!.close()
}
