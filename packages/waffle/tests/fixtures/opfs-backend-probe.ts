/**
 * Opens named OPFS roots through the page's OPFS I/O Worker and exercises early, mid-startup,
 * retiring, and late I/O Worker failures. Prints what the runtime saw as JSON. Opening an OPFS
 * disk reserves the process-wide OPFS handle budget, so the regression runs this in its own Bun
 * process.
 */
import { SharedFilesystem } from "../../browser/shared-fs.js"
import type { ExtentDisk } from "../../vfs/diskfs/disk.js"
import {
  configureRuntimeOpfsHandleBudget,
  runtimeOpfsIoHost,
} from "../../vfs/diskfs/opfs-io-host.js"
import { attachOpfsIoWorkerPort } from "../../vfs/diskfs/opfs-io-worker.js"
import { Errno, VfsErrnoError } from "../../vfs/errno.js"
import { VfsWorkerHostClient } from "../../vfs/worker/host-client.js"
import { createBrowserWorkspacesApi } from "../../workspaces.js"
import { installFakeBrowserStorage } from "./fake-browser-storage.js"
import { OpfsClient } from "../../../../tools/waffle-sim/origin/opfs-handles.ts"
import { FakeOpfsDirectory } from "../../../../tools/waffle-sim/origin/opfs.ts"
import { kernelWorkerClass, useKernelWorkerLocation } from "./runtime-kernel-worker.js"

const { locks } = installFakeBrowserStorage()
useKernelWorkerLocation()
/** Every I/O Worker below opens its files through this one client's root handle. */
const ioFiles = new OpfsClient("opfs-io")
const opfsRoot = new FakeOpfsDirectory().handle(ioFiles)
/** The lock's root check and the catalog recheck ask for the root under the lock before `openVolume`. */
const LOCKED_CALLS_BEFORE_OPEN = 2
/** While set, `getDirectory()` records its caller's entry and hangs once `openVolume` starts. */
let directoryHang: { readonly lock: string; callsWhileLocked: number; entered: boolean } | undefined
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    locks,
    storage: {
      getDirectory: async () => {
        if (!directoryHang || !locks.held(directoryHang.lock)) return opfsRoot
        directoryHang.callsWhileLocked++
        if (directoryHang.callsWhileLocked <= LOCKED_CALLS_BEFORE_OPEN) return opfsRoot
        directoryHang.entered = true
        return new Promise<never>(() => {})
      },
    },
  },
})

const Kernel = kernelWorkerClass()

/** The page's OPFS I/O Worker served in this realm; any other Worker is the in-realm kernel. */
class PageWorker {
  static readonly io: PageWorker[] = []
  /** Fail each I/O Worker as soon as anything listens for its errors. */
  static failEarly = false
  terminateCalls = 0
  onTerminate?: () => void
  get terminated(): boolean {
    return this.terminateCalls !== 0
  }
  readonly listeners = new Map<string, Set<(event: Event) => void>>()
  constructor(_url: URL | string, options?: WorkerOptions) {
    if (options?.name !== "waffle-opfs-io") return new Kernel() as unknown as PageWorker
    PageWorker.io.push(this)
  }
  addEventListener(type: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(type) ?? new Set()
    listeners.add(listener)
    this.listeners.set(type, listeners)
    if (type === "error" && PageWorker.failEarly) queueMicrotask(() => this.fail())
  }
  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener)
  }
  postMessage(message: {
    readonly type?: string
    readonly port?: MessagePort
    readonly trims?: MessagePort
  }): void {
    if (message.type !== "attach-port" || !message.port) return
    attachOpfsIoWorkerPort(message.port, message.trims)
  }
  terminate(): void {
    this.terminateCalls++
    for (const unlock of ioFiles.stop()) unlock.free()
    this.onTerminate?.()
    for (const listener of Array.from(this.listeners.get("close") ?? []))
      listener({ isTrusted: true } as Event)
  }
  fail(): void {
    for (const listener of this.listeners.get("error") ?? []) listener(new Event("error"))
  }
}
Object.defineProperty(globalThis, "Worker", { configurable: true, value: PageWorker })

/** "ok", the failure's errno, or the failure's class when it carries none. */
const outcome = (pending: Promise<unknown>) =>
  pending.then(
    () => "ok",
    (error: unknown) => (error as { errno?: string }).errno ?? (error as Error).constructor.name,
  )

/** Open `name` as a named OPFS root, write, and fail its I/O Worker before or after readiness. */
async function probe(name: string, failEarly: boolean) {
  PageWorker.failEarly = failEarly
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: "./kernel-worker.js" })
  const io = PageWorker.io.at(-1)!
  const ready = await outcome(fs.ready())
  const stoppedAtReady = io.terminated
  const storage = fs.vfs.storage
  if (ready === "ok") await fs.writeFile("/kept.txt", name)
  io.fail()
  // A Worker still in use reports to the kernel over its own port, which then reports the loss.
  const deadline = Date.now() + (stoppedAtReady ? 0 : 1_000)
  while (!fs.ownershipLost && Date.now() < deadline) await Bun.sleep(5)
  const writeAfter = await outcome(fs.writeFile("/after.txt", "after"))
  const seen = { ready, storage, stoppedAtReady, ownershipLost: fs.ownershipLost, writeAfter }
  await fs.dispose().catch(() => {})
  return seen
}

/** Wait up to `ms` for `pending` to settle; "pending" when it did not. */
const settled = (pending: Promise<string>, ms: number) =>
  Promise.race([pending, Bun.sleep(ms).then(() => "pending")])

/**
 * Fail the I/O Worker while the kernel's legacy OPFS probe waits in `getDirectory()`, and report
 * how startup settles and whether the workspace lock is still held, without disposing.
 */
async function probeMidLegacyCheck(name: string) {
  PageWorker.failEarly = false
  const lock = `waffle-diskfs-lock-${name}`
  const hang = { lock, callsWhileLocked: 0, entered: false }
  directoryHang = hang
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: "./kernel-worker.js" })
  const io = PageWorker.io.at(-1)!
  const ready = outcome(fs.ready())
  const deadline = Date.now() + 2_000
  while (!hang.entered && Date.now() < deadline) await Bun.sleep(5)
  const lockHeldInProbe = locks.held(lock)
  io.fail()
  const readyOutcome = await settled(ready, 1_000)
  // The kernel unwinds the cancelled mount on its own; nothing here disposes it.
  const released = Date.now() + 1_000
  while (locks.held(lock) && Date.now() < released) await Bun.sleep(5)
  const seen = {
    entered: hang.entered,
    lockHeldInProbe,
    ready: readyOutcome,
    lockHeldAfter: locks.held(lock),
  }
  directoryHang = undefined
  await fs.dispose().catch(() => {})
  return seen
}

/**
 * Start a kernel whose OPFS root has mounted while a second startup mount waits on a lock another
 * owner holds, fail the root's I/O Worker, and report how `init` settles and whether the root's
 * lease is still held.
 */
async function probeLostWhileStartupWaits() {
  PageWorker.failEarly = false
  const busy = "startup-busy-ws"
  let letGo = () => {}
  void locks.request(
    `waffle-diskfs-lock-${busy}`,
    { mode: "exclusive" },
    () => new Promise<void>((resolve) => (letGo = resolve)),
  )
  const kernel = new Kernel()
  const rootIoIndex = PageWorker.io.length
  const { client, ready } = VfsWorkerHostClient.create(
    {
      onBusy: "wait",
      mounts: [
        { at: "/", type: "diskfs", workspace: "startup-root-ws", backend: "opfs" },
        {
          at: "/busy",
          type: "diskfs",
          workspace: busy,
          backend: "opfs",
          createMountPoint: true,
        },
      ],
    },
    { worker: kernel as unknown as Worker },
  )
  const deadline = Date.now() + 2_000
  const waiting = () => locks.requested.filter((name) => name.endsWith(busy)).length >= 2
  while (!waiting() && Date.now() < deadline) await Bun.sleep(5)
  PageWorker.io[rootIoIndex]!.fail()
  const settled = await Promise.race([outcome(ready), Bun.sleep(1_000).then(() => "pending")])
  const released = Date.now() + 1_000
  while (locks.held("waffle-diskfs-lock-startup-root-ws") && Date.now() < released) {
    await Bun.sleep(5)
  }
  const seen = { settled, rootLeaseHeld: locks.held("waffle-diskfs-lock-startup-root-ws") }
  letGo()
  await client.dispose().catch(() => {})
  return seen
}

async function probeUnmountCloseError() {
  const workspace = "opfs-unmount-close-failure"
  const lock = `waffle-diskfs-lock-${workspace}`
  const fake = new Kernel()
  const { client, ready } = VfsWorkerHostClient.create(
    {
      mounts: [
        { at: "/", type: "tmpfs" },
        { at: "/mnt", type: "diskfs", backend: "opfs", workspace, createMountPoint: true },
      ],
    },
    { worker: fake as unknown as Worker },
  )
  try {
    await ready
    const mount = client.mounts.list().find(({ volume }) => volume === `diskfs:${workspace}`)!
    const [mounted] = Reflect.get(fake.kernel, "mountedDisks") as { driver: object }[]
    const disk = Reflect.get(mounted!.driver, "disk") as ExtentDisk
    const close = disk.close.bind(disk)
    disk.close = async () => {
      disk.close = close
      await close()
      throw new VfsErrnoError(Errno.EIO, "OPFS disk close failed")
    }
    const heldBefore = locks.held(lock)
    const stopped = Promise.withResolvers<void>()
    PageWorker.io[0]!.onTerminate = stopped.resolve
    const result = await outcome(client.mounts.unmount(mount.id))
    await stopped.promise
    return {
      heldBefore,
      result,
      listed: client.mounts.list().some(({ id }) => id === mount.id),
      heldAfter: locks.held(lock),
      workerStopped: PageWorker.io[0]?.terminated,
      disposed: await outcome(client.dispose()),
    }
  } finally {
    await client.dispose().catch(() => {})
  }
}

if (process.argv[2] === "unmount-close-error") {
  console.log(JSON.stringify(await probeUnmountCloseError()))
  process.exit(0)
}

/** Hold the kernel's "retire" request to the page until the probe delivers it. */
function holdRetire() {
  const sent = Promise.withResolvers<() => void>()
  const post = MessagePort.prototype.postMessage
  MessagePort.prototype.postMessage = new Proxy(post, {
    apply(send, port, args) {
      if (args[0] !== "retire") return Reflect.apply(send, port, args)
      sent.resolve(() => Reflect.apply(send, port, args))
    },
  })
  return {
    sent: sent.promise,
    restore: () => {
      MessagePort.prototype.postMessage = post
    },
  }
}

/** Yield whole event-loop turns, so every message and lock grant already queued is delivered. */
async function drain(turns = 20) {
  for (let turn = 0; turn < turns; turn++) await new Promise((resolve) => setImmediate(resolve))
}

/**
 * Unmount a page-owned root while a successor already waits on its workspace lock, and hold the
 * kernel's "retire" request before the page sees it. The old I/O Worker still holds the volume's
 * handles, so the successor must not get the lock until the page has stopped that Worker; then it
 * reads the acknowledged write.
 */
async function probeLockHandoff() {
  const name = "opfs-retire-handoff"
  const lock = `waffle-diskfs-lock-${name}`
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: "./kernel-worker.js" })
  await fs.ready()
  await fs.writeFile("/handoff.txt", "kept")
  const [root, ...support] = fs.mounts.list()
  for (const mount of support.toReversed()) await fs.mounts.unmount(mount.id)
  const events: string[] = []
  const io = PageWorker.io[0]!
  io.onTerminate = () => events.push("old worker terminated")
  const request = locks.request.bind(locks)
  locks.request = (lockName, options, callback) =>
    request(lockName, options, (granted) => {
      if (granted && lockName === lock) events.push("successor granted")
      return callback?.(granted)
    })
  const successor = new SharedFilesystem({
    storage: "opfs",
    name,
    worker: "./kernel-worker.js",
    onBusy: "wait",
  })
  const waiting = Date.now() + 2_000
  while (locks.requested.filter((requested) => requested === lock).length < 2) {
    if (Date.now() > waiting) throw new Error("The successor never waited on the workspace lock")
    await Bun.sleep(1)
  }
  const retire = holdRetire()
  try {
    let unmountSettled = false
    const unmounting = outcome(fs.mounts.unmount(root!.id)).finally(() => (unmountSettled = true))
    const deliver = await retire.sent
    await drain()
    const whileRetireHeld = {
      events: events.slice(),
      lockHeld: locks.held(lock),
      unmountSettled,
    }
    deliver()
    const result = await unmounting
    await successor.ready()
    return {
      whileRetireHeld,
      result,
      events,
      text: await successor.readText("/handoff.txt"),
      ownerLost: fs.ownershipLost,
    }
  } finally {
    retire.restore()
    await successor.dispose().catch(() => {})
    await fs.dispose().catch(() => {})
  }
}

/**
 * Close a page-owned OPFS root whose I/O Worker then fails before the page handles the kernel's
 * "retire", and report whether only that volume ended. `detached` detaches the root behind an
 * open reference, mounts a replacement workspace and closes the reference. `last-volume` unmounts
 * the root, the only volume; the replacement mounts afterwards.
 */
async function probeLossWhileRetiring(mode: "detached" | "last-volume") {
  const name = `opfs-loss-while-retiring-${mode}`
  const lock = `waffle-diskfs-lock-${name}`
  const { id: replacement } = await createBrowserWorkspacesApi().create({ name: "replacement" })
  const fs = new SharedFilesystem({ storage: "opfs", name, worker: "./kernel-worker.js" })
  await fs.ready()
  const [root, ...support] = fs.mounts.list()
  for (const mount of support.toReversed()) await fs.mounts.unmount(mount.id)
  const io = PageWorker.io.at(-1)!
  const reference = mode === "last-volume" ? undefined : await fs.root("/")
  if (reference) {
    await fs.mounts.unmount(root!.id, { detach: true })
    await fs.mounts.mount({ at: "/", type: "diskfs", workspace: replacement })
  }
  const retire = holdRetire()
  try {
    let closeSettled = false
    const closing = outcome(reference ? reference.close() : fs.mounts.unmount(root!.id)).finally(
      () => (closeSettled = true),
    )
    await retire.sent
    io.fail()
    await drain()
    const afterLoss = { closeSettled, lockHeld: locks.held(lock), ownerLost: fs.ownershipLost }
    ;(await retire.sent)()
    const closed = await closing
    if (!reference) await fs.mounts.mount({ at: "/", type: "diskfs", workspace: replacement })
    const write = await outcome(fs.writeFile("/after.txt", "fresh"))
    return {
      afterLoss,
      closed,
      heldAfter: locks.held(lock),
      ownerLost: fs.ownershipLost,
      write,
      text: await fs.readText("/after.txt").catch((error: Error) => error.constructor.name),
      terminateCalls: io.terminateCalls,
    }
  } finally {
    retire.restore()
    await fs.dispose().catch(() => {})
  }
}

/**
 * With a 2-handle runtime budget that the page-owned root fills, unmount the root and hold the
 * kernel's "retire" request. Either the Worker lives on (it still holds every handle) or it is
 * lost (the page stops it and confirms). A second OPFS workspace may spend the root's reservation
 * only once the old Worker is retired.
 */
async function probeCloseHandleBudget(mode: "held" | "lost") {
  configureRuntimeOpfsHandleBudget(2)
  const name = `opfs-close-budget-${mode}`
  const CatalogKernel = kernelWorkerClass({
    host: {
      lockDisk: async (workspace, spec, config, signal) => {
        const { lockEligibleDisk } = await import("../../vfs/worker/disk-open.js")
        return lockEligibleDisk(
          workspace,
          { ...spec, catalog: false, backend: "opfs" },
          config,
          signal,
        )
      },
    },
  })
  const fs = new SharedFilesystem({
    storage: "opfs",
    name,
    worker: () => new CatalogKernel() as unknown as Worker,
    opfsIo: () => new PageWorker("fixture", { name: "waffle-opfs-io" }) as unknown as Worker,
  })
  await fs.ready()
  const budget = runtimeOpfsIoHost
  const mountSecond = (at: string) =>
    outcome(
      fs.mounts.mount({
        at,
        type: "diskfs",
        workspace: `${name}-second`,
        createMountPoint: true,
      }),
    )
  const [root, ...support] = fs.mounts.list()
  for (const mount of support.toReversed()) await fs.mounts.unmount(mount.id)
  const beforeClose = await mountSecond("/second")
  const io = PageWorker.io[0]!
  const retire = holdRetire()
  try {
    const unmounting = outcome(fs.mounts.unmount(root!.id))
    const deliver = await retire.sent
    if (mode === "lost") io.fail()
    await drain()
    const whileRetireHeld = { reserved: budget.reservedHandles, mount: await mountSecond("/") }
    deliver()
    const unmounted = await unmounting
    const afterRetired = whileRetireHeld.mount === "ok" ? "mounted" : await mountSecond("/")
    await fs.writeFile("/after.txt", "fresh")
    return {
      beforeClose,
      whileRetireHeld,
      unmounted,
      afterRetired,
      reserved: budget.reservedHandles,
      text: await fs.readText("/after.txt"),
      ownerLost: fs.ownershipLost,
    }
  } finally {
    retire.restore()
    await fs.dispose().catch(() => {})
  }
}

switch (process.argv[2]) {
  case "budget-held":
  case "budget-lost":
    console.log(
      JSON.stringify(
        await probeCloseHandleBudget(process.argv[2] === "budget-lost" ? "lost" : "held"),
      ),
    )
    process.exit(0)
  case "detached":
  case "last-volume":
    console.log(JSON.stringify(await probeLossWhileRetiring(process.argv[2])))
    process.exit(0)
  case "handoff":
    console.log(JSON.stringify(await probeLockHandoff()))
    process.exit(0)
  case undefined:
  default:
    // The remaining probes are selected below.
    break
}

const result = {
  opfsEarly: await probe("opfs-early-ws", true),
  opfsLate: await probe("opfs-late-ws", false),
  opfsMidProbe: await probeMidLegacyCheck("opfs-mid-probe-ws"),
  opfsLostWhileStartupWaits: await probeLostWhileStartupWaits(),
}
console.log(JSON.stringify(result))
process.exit(0)
