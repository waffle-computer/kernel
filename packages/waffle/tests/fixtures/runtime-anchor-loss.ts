import assert from "node:assert/strict"
import {
  WorkerLifetimeType,
  type HoldWorkerLifetime,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js"
import {
  createRuntime,
  runtimeAvailability,
  RuntimeAvailabilityState,
  type OwnerLoss,
  type Runtime,
} from "../../index.js"
import { workspaceLockName } from "../../vfs/diskfs/workspace-lock.js"
import { KernelRequestType, type KernelWorkerRequest } from "../../vfs/worker/protocol.js"
import { FakeLocks, PAGE_CLIENT } from "../../../../tools/waffle-sim/origin/locks.ts"
import { TestOpfsWorker } from "./opfs-worker.js"

const KERNEL = "kernel"
const IO = "io"
const workspace = "restored"
const lock = workspaceLockName(workspace)
const locks = new FakeLocks()
Object.defineProperty(globalThis, "navigator", { value: { locks }, configurable: true })
const untilExit = Promise.withResolvers<void>()

/** The two Workers keep all their locks while the suspended page loses its own. */
function armWorker(
  client: string,
  { arm }: HoldWorkerLifetime,
  reply: (data: WorkerLifetimeReply) => void,
) {
  const worker = locks.manager(client)
  void worker.request(arm.exit, { ifAvailable: true }, (held) => {
    assert.ok(held)
    for (const anchor of arm.anchors) void worker.request(anchor, {}, () => untilExit.promise)
    reply({ type: WorkerLifetimeType.REPORT, name: arm.exit, client })
    return untilExit.promise
  })
}

class AttachedIo extends TestOpfsWorker {
  readonly attached = Promise.withResolvers<void>()
  override postMessage(message: Parameters<TestOpfsWorker["postMessage"]>[0] | HoldWorkerLifetime) {
    if ("arm" in message)
      return armWorker(IO, message, (data) =>
        this.dispatchEvent(new MessageEvent("message", { data })),
      )
    super.postMessage(message)
    this.attached.resolve()
  }
}

class Kernel extends EventTarget {
  onmessage?: (event: MessageEvent) => void
  readonly stopping = Promise.withResolvers<void>()
  terminated = false

  postMessage(message: HoldWorkerLifetime | KernelWorkerRequest) {
    if (message.type === WorkerLifetimeType.HOLD)
      return armWorker(KERNEL, message, (data) => this.reply(data))
    if (message.type !== KernelRequestType.INIT) return this.reply({ id: message.id, ok: true })
    void locks.manager(KERNEL).request(lock, {}, () => {
      this.reply({ id: message.id, ok: true, result: { mounts: [], value: {} } })
      return untilExit.promise
    })
  }

  private reply(data: unknown) {
    queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data })))
  }

  terminate() {
    this.terminated = true
    this.stopping.resolve()
  }
}

const io = new AttachedIo()
io.delayExit = true
const kernel = new Kernel()

async function stopInOrder(runtime: Runtime, charged: number) {
  const disposal = runtime.dispose()
  await io.stopping.promise
  assert.equal(kernel.terminated, false)
  assert.equal(locks.holder(lock), KERNEL)
  assert.equal(runtimeAvailability().state, RuntimeAvailabilityState.Held)
  locks.exit(IO)
  await kernel.stopping.promise
  assert.equal(runtimeAvailability().state, RuntimeAvailabilityState.Held)
  assert.equal(runtime.sharedMemory.snapshot().reservedBytes, charged)
  locks.exit(KERNEL)
  await disposal
  assert.equal(runtimeAvailability().state, RuntimeAvailabilityState.Free)
}

async function loseProof(runtime: Runtime, fault: Promise<OwnerLoss>, charged: number) {
  const resume = locks.suspend(PAGE_CLIENT)
  assert.equal(locks.holder(lock), KERNEL)
  assert.equal(runtime.filesystem.ownershipLost, false)
  resume()
  assert.equal((await fault).message, "Kernel Worker exit is unproven")
  const failure = await runtime.dispose().then(
    () => undefined,
    (error: unknown) => error,
  )
  const retained = runtimeAvailability()
  assert.equal(retained.state, RuntimeAvailabilityState.Unavailable)
  assert.ok(failure instanceof Error)
  assert.equal(retained.error, failure)
  assert.equal(io.terminated, true)
  assert.ok(locks.entries(IO) > 0)
  assert.equal(kernel.terminated, false)
  assert.equal(locks.holder(lock), KERNEL)
  assert.equal(runtime.sharedMemory.snapshot().reservedBytes, charged)
  assert.throws(() => createRuntime(), /live page runtime/)
}

try {
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name: workspace },
    workers: { fs: () => kernel as unknown as Worker, opfsIo: () => io.asWorker() },
  })
  const fault = Promise.withResolvers<OwnerLoss>()
  runtime.filesystem.onOwnershipLost = fault.resolve
  await Promise.all([runtime.filesystem.ready(), io.attached.promise])
  const charged = runtime.sharedMemory.snapshot().reservedBytes
  assert.ok(charged > 0)
  const owner = runtimeAvailability()
  assert.equal(owner.state, RuntimeAvailabilityState.Held)
  const changed = owner.changed(new AbortController().signal)
  if (process.argv[2] === "suspend") await loseProof(runtime, fault.promise, charged)
  else await stopInOrder(runtime, charged)
  await changed
} finally {
  io.exit()
  for (const client of [IO, KERNEL, PAGE_CLIENT]) locks.exit(client)
  untilExit.resolve()
}
