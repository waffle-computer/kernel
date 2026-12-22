import { afterEach, beforeEach, expect, test } from "bun:test"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { OpfsExtentDisk, pageOpfsControl } from "../vfs/diskfs/opfs-disk.js"
import { createPageOpfsIo, OpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import { OPEN_INTENT_BYTES } from "../vfs/diskfs/format.js"
import { LockRoot } from "../vfs/diskfs/lock-root.js"
import { OpfsIoErrorCode } from "../vfs/diskfs/opfs-io-errors.js"
import { OpfsIoWorkerEngine, type OpfsIoRequest } from "../vfs/diskfs/opfs-io-worker.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_RESERVE,
  DISKFS_OPFS_ROOT,
  OpfsIoKind,
  opfsExtentFileName,
} from "../vfs/diskfs/opfs-layout.js"
import { MIN_RUNTIME_OPFS_HANDLES, OpfsMessage } from "../vfs/diskfs/opfs-messages.js"
import {
  acquireWorkspaceLock,
  strandWorkspaceLock,
  WorkspaceBusy,
  workspaceLockName,
} from "../vfs/diskfs/workspace-lock.js"
import { VfsError } from "../vfs/runtime-error.js"
import { VfsErrorCode } from "../vfs/shared/error-code.js"
import {
  openWorkspaceDisk,
  removeOpfsVolumeDirectory,
} from "../vfs/public/browser-workspace-disk.js"
import { openOpfsVolume, type OpfsVolumeHost } from "../vfs/worker/disk-open.js"
import type { PageRequests } from "../vfs/worker/page-request.js"
import type { KernelWorkerMountConfig } from "../vfs/worker/protocol.js"
import { BLOCK_SIZE, DriverKind, StorageBackend } from "../vfs/types.js"
import {
  createOpfsWorkspacesApi,
  type OpfsWorkspacesTestOptions,
} from "../vfs/public/browser-workspaces.js"
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js"
import { FakeLocks } from "../../../tools/waffle-sim/origin/locks.ts"
import { OpfsClient } from "../../../tools/waffle-sim/origin/opfs-handles.ts"
import { runningClient, TestOpfsWorker } from "./fixtures/opfs-worker.js"

/**
 * A volume's OPFS handles go only with its I/O Worker, so its workspace lock goes only once the
 * Worker's exit is proven. These cover a stop that cannot be proven, a disk ended twice, and a
 * removal racing the browser's release of a stopped Worker's handles.
 */

let storage: FakeBrowserStorage
const cleanup: (() => unknown)[] = []

beforeEach(() => {
  storage = installFakeBrowserStorage()
})
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed())
    await Promise.resolve()
      .then(stop)
      .catch(() => {})
  storage.restore()
})

const settle = async (turns = 10) => {
  for (let turn = 0; turn < turns; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const outcome = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )

/** A Worker whose `terminate()` throws, as a browser's may: its stop cannot be proven. */
class StuckOpfsWorker extends TestOpfsWorker {
  override terminate(): void {
    throw new Error("terminate failed")
  }
}

test("workspaces.open close rejects and keeps the lock when the I/O Worker's stop fails", async () => {
  const id = "stuck-stop"
  const host = new OpfsIoHost()
  const opened = await openWorkspaceDisk(id, {
    create: true,
    readOnly: false,
    wait: false,
    host,
    source: { opfsIo: () => new StuckOpfsWorker().asWorker() },
  })
  await opened.driver.sync(0n)
  const closing = opened.close()
  // The close ends, with an error naming the unproven stop: it never waits on a reply.
  expect(await outcome(closing)).toContain("OPFS I/O Worker stop is unproven")
  await settle()
  // The Worker may still hold the volume's handles, so no other owner may take the workspace.
  expect(storage.locks.held(workspaceLockName(id))).toBe(true)
})

test("workspaces.open close reports a lost I/O Worker once and still releases the lock", async () => {
  const id = "lost-worker"
  const workers: TestOpfsWorker[] = []
  const opened = await openWorkspaceDisk(id, {
    create: true,
    readOnly: false,
    wait: false,
    host: new OpfsIoHost(),
    source: {
      opfsIo: () => {
        const worker = new TestOpfsWorker()
        workers.push(worker)
        return worker.asWorker()
      },
    },
  })
  // The Worker dies on its own: the browser releases its handles, and the page proves the exit.
  workers[0]!.exit()
  await settle()
  const error = await opened.close().then(
    () => undefined,
    (failure: unknown) => failure,
  )
  // The release reports the loss once; the disk's own close and the proven stop add nothing.
  expect(error).toBeInstanceOf(VfsErrnoError)
  expect(String(error)).not.toContain("stop is unproven")
  await settle()
  expect(storage.locks.held(workspaceLockName(id))).toBe(false)
})

/**
 * A Worker whose `terminate()` throws while `stuck` is on and it still holds a handle it never
 * closed, as a volume's Worker does: catalog Workers, which close theirs, stop normally.
 */
let stuck = false
class StuckVolumeWorker extends TestOpfsWorker {
  override terminate(): void {
    if (stuck && this.holdsHandles) throw new Error("terminate failed")
    super.terminate()
  }
}

/** The workspace locks this page holds exclusively. */
async function heldWorkspaces(): Promise<string[]> {
  const { held = [] } = await storage.locks.query()
  return held.flatMap((lock) => (lock.name?.startsWith(workspaceLockName("")) ? [lock.name] : []))
}

function stuckWorkspaces(options: OpfsWorkspacesTestOptions = {}) {
  stuck = false
  cleanup.push(() => (stuck = false))
  return createOpfsWorkspacesApi({
    ...options,
    opfsHost: new OpfsIoHost(),
    opfsSource: { opfsIo: () => new StuckVolumeWorker().asWorker() },
  })
}

test("a failed open whose I/O Worker stop is unproven reports both and keeps the lock", async () => {
  const id = "failed-open"
  const error = await openWorkspaceDisk(id, {
    create: false,
    readOnly: false,
    wait: false,
    host: new OpfsIoHost(),
    source: { opfsIo: () => new StuckOpfsWorker().asWorker() },
  }).then(
    () => undefined,
    (failure: unknown) => failure,
  )
  expect(error).toBeInstanceOf(AggregateError)
  const [opening, stopping] = (error as AggregateError).errors
  expect((opening as VfsErrnoError).errno).toBe(Errno.ENOENT)
  expect(String(stopping)).toContain("stop is unproven")
  await settle()
  expect(storage.locks.held(workspaceLockName(id))).toBe(true)
})

test("workspaces.create keeps the lock when formatting ends in an unproven stop", async () => {
  const workspaces = stuckWorkspaces()
  stuck = true
  expect(await outcome(workspaces.create({ name: "stuck-create" }))).toContain("stop is unproven")
  await settle()
  // The draft's cleanup failed at once on the stranded workspace; its lock stays held.
  expect(await heldWorkspaces()).toHaveLength(1)
})

test("a draft cleanup keeps the lock and the volume when authorizing meta ends in an unproven stop", async () => {
  let draft: string | undefined
  const workspaces = stuckWorkspaces({
    onDraftStage(stage, id) {
      if (stage !== "after-format") return
      draft = id
      stuck = true
      throw new Error("publish failed")
    },
  })
  expect(await outcome(workspaces.create({ name: "stuck-cleanup" }))).toBe("publish failed")
  await settle()
  expect(storage.locks.held(workspaceLockName(draft!))).toBe(true)
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT)
  expect(await exists(disks as unknown as FileSystemDirectoryHandle, draft!)).toBe(true)
})

test("workspaces.import keeps the lock when its draft ends in an unproven stop", async () => {
  const workspaces = stuckWorkspaces()
  const source = await workspaces.create({ name: "source" })
  const archive = await new Response(workspaces.export(source.id)).arrayBuffer()
  stuck = true
  const imported = workspaces.import(new Blob([archive]).stream(), { name: "stuck-import" })
  expect(await outcome(imported)).toContain("stop is unproven")
  await settle()
  expect(await heldWorkspaces()).toHaveLength(1)
})

test("workspaces.remove keeps the lock and the volume when releasing meta ends in an unproven stop", async () => {
  const workspaces = stuckWorkspaces()
  const info = await workspaces.create({ name: "stuck-remove" })
  stuck = true
  expect(await outcome(workspaces.remove(info.id))).toContain("stop is unproven")
  await settle()
  expect(storage.locks.held(workspaceLockName(info.id))).toBe(true)
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT)
  expect(await exists(disks as unknown as FileSystemDirectoryHandle, info.id)).toBe(true)
})

test("workspaces.eraseCorrupt never erases or lets go of a volume whose I/O Worker stop is unproven", async () => {
  const workspaces = stuckWorkspaces()
  const id = "corrupt-root"
  const formatted = await openWorkspaceDisk(id, {
    create: true,
    readOnly: false,
    wait: false,
    host: new OpfsIoHost(),
    source: { opfsIo: () => new TestOpfsWorker().asWorker() },
  })
  await formatted.close()
  const volume = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!.peekDirectory(id)!
  const meta = await volume.getFileHandle(DISKFS_OPFS_META)
  const handle = await meta.createSyncAccessHandle()
  handle.write(new Uint8Array(2 * BLOCK_SIZE).fill(0x5a), { at: 0 })
  handle.close()
  stuck = true
  const error = await workspaces.eraseCorrupt(id).then(
    () => undefined,
    (failure: unknown) => failure,
  )
  expect(String((error as AggregateError).errors?.[1])).toContain("stop is unproven")
  await settle()
  expect(storage.locks.held(workspaceLockName(id))).toBe(true)
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT)
  expect(await exists(disks as unknown as FileSystemDirectoryHandle, id)).toBe(true)
})

test("no release of a stranded workspace's lock lets it go, whoever holds it", async () => {
  const id = "stranded"
  const release = await acquireWorkspaceLock(id, WorkspaceBusy.ERROR, undefined)
  strandWorkspaceLock(id)
  release()
  await settle()
  expect(storage.locks.held(workspaceLockName(id))).toBe(true)
  // Nor may a new hold, or a page open under one, wait out handles that may never go.
  expect(await outcome(acquireWorkspaceLock(id, WorkspaceBusy.WAIT, undefined))).toContain(
    "stop is unproven",
  )
  expect(
    await outcome(
      openWorkspaceDisk(id, {
        create: true,
        readOnly: false,
        wait: false,
        heldLock: true,
        host: new OpfsIoHost(),
        source: { opfsIo: () => new TestOpfsWorker().asWorker() },
      }),
    ),
  ).toContain("stop is unproven")
})

const errnoOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => (error as VfsErrnoError).errno,
  )

test("removing or erasing a workspace this page stranded fails EIO at once, not EBUSY", async () => {
  const workspaces = stuckWorkspaces()
  const info = await workspaces.create({ name: "stranded-removal" })
  stuck = true
  expect(await outcome(workspaces.remove(info.id))).toContain("stop is unproven")
  stuck = false
  expect(storage.locks.held(workspaceLockName(info.id))).toBe(true)

  expect(await errnoOf(workspaces.remove(info.id))).toBe(Errno.EIO)
  expect(await errnoOf(workspaces.eraseCorrupt(info.id))).toBe(Errno.EIO)
})

test("list and inspect still work when a stranded workspace has an incomplete publication", async () => {
  let interrupt = false
  let halfPublished: string | undefined
  const workspaces = stuckWorkspaces({
    onDraftStage(stage, id) {
      if (stage !== "between-publish-slots" || !interrupt) return
      halfPublished = id
      throw new Error("publish interrupted")
    },
  })
  // Created first: a later catalog write would complete the interrupted publication.
  const other = await workspaces.create({ name: "other" })
  interrupt = true
  expect(await outcome(workspaces.create({ name: "half" }))).toBe("publish interrupted")
  const lockName = workspaceLockName(halfPublished!)
  const release = await acquireWorkspaceLock(halfPublished!, WorkspaceBusy.ERROR, undefined)
  strandWorkspaceLock(halfPublished!)
  release()
  expect(storage.locks.held(lockName)).toBe(true)

  // The row waits for a page that can take its lock, as one another owner holds does.
  expect((await workspaces.list()).map((listed) => listed.id)).toEqual([other.id])
  expect((await workspaces.inspect(other.id)).id).toBe(other.id)
  expect(await errnoOf(workspaces.inspect(halfPublished!))).toBe(Errno.ENOENT)
})

test("a stop whose exit proof is lost tells the kernel instead of leaving retire pending", async () => {
  const locks = new FakeLocks()
  const listeners = new Map<string, Set<(event: Event) => void>>()
  let arm: { readonly exit: string; readonly anchors: readonly string[] } | undefined
  const worker = {
    addEventListener(type: string, listener: (event: Event) => void) {
      const set = listeners.get(type) ?? new Set()
      set.add(listener)
      listeners.set(type, set)
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener)
    },
    postMessage(message: { readonly type?: string; readonly arm?: typeof arm }) {
      if (message.type !== "holdLifetime" || !message.arm) return
      arm = message.arm
      // The Worker queues behind every anchor the page holds, as a running Worker does.
      locks.as("opfs-worker", () => {
        for (const anchor of message.arm!.anchors)
          void locks.request(anchor, () => new Promise(() => {})).catch(() => {})
      })
    },
    terminate() {},
  }
  const io = createPageOpfsIo(worker as unknown as Worker, locks as unknown as LockManager)
  const control = pageOpfsControl(io.mount.opfsControl, () => {})
  try {
    await settle()
    for (const listener of Array.from(listeners.get("message") ?? []))
      listener(
        new MessageEvent("message", {
          data: { type: "worker-lifetime", name: arm!.exit, client: "opfs-worker" },
        }),
      )
    await settle()
    const retiring = outcome(control.retire())
    await settle()
    // Every anchor is stolen once the stop began: no proof of the Worker's exit can come.
    locks.as("thief", () => {
      for (const anchor of arm!.anchors)
        void locks.request(anchor, { steal: true }, () => new Promise(() => {}))
    })
    expect(await retiring).toContain("OPFS I/O Worker stop is unproven")
  } finally {
    io.mount.opfsPort.close()
    io.mount.opfsControl.close()
  }
})

/** Open a kernel OPFS volume over a scripted page: its control peer answers RETIRE with `reply`. */
async function kernelVolume(reply: string, workspace: string) {
  const io = new MessageChannel()
  io.port2.onmessage = (event: MessageEvent<{ readonly id: number; readonly kind: string }>) => {
    if (event.data.kind === "open") io.port2.postMessage({ id: event.data.id, ok: true })
  }
  const control = new MessageChannel()
  control.port2.onmessage = (event: MessageEvent<unknown>) => {
    if (event.data === OpfsMessage.RETIRE) control.port2.postMessage(reply)
  }
  cleanup.push(() => {
    io.port2.close()
    control.port2.close()
  })
  const lease = {
    ownerRuntimeId: 1,
    leaseId: 1,
    opfsPort: io.port1,
    opfsControl: control.port1,
    maxHandles: 2,
  }
  const host: OpfsVolumeHost = {
    page: { volume: async () => lease } as unknown as PageRequests,
    ownerRuntimeId: 1,
    handoffMs: 0,
    accept() {},
    retiring: () => false,
    lost() {},
  }
  const unlockDisk = await acquireWorkspaceLock(workspace, WorkspaceBusy.ERROR, undefined)
  const spec: KernelWorkerMountConfig = {
    at: "/",
    type: DriverKind.DISKFS,
    backend: StorageBackend.OPFS,
    workspace,
  } as KernelWorkerMountConfig
  const opened = await openOpfsVolume(host, {
    workspace,
    create: true,
    spec,
    openSignal: new AbortController().signal,
    unlockDisk,
    lockRoot: new LockRoot(),
    onHandoffWait: undefined,
  })
  return { opened, unlockDisk }
}

test("a kernel volume releases its lock once the page proves its I/O Worker stopped", async () => {
  const volume = await kernelVolume(OpfsMessage.RETIRED, "kernel-retired")
  await volume.opened.close()
  await settle()
  expect(storage.locks.held(workspaceLockName("kernel-retired"))).toBe(false)
})

test("a kernel volume whose I/O Worker stop is unproven fails its close and keeps the lock", async () => {
  const volume = await kernelVolume(OpfsMessage.UNPROVEN, "kernel-unproven")
  const closing = volume.opened.close()
  const error = await closing.then(
    () => undefined,
    (failure: unknown) => failure,
  )
  expect(error).toBeInstanceOf(VfsErrnoError)
  expect((error as VfsErrnoError).errno).toBe(Errno.EIO)
  expect(String(error)).toContain("stop is unproven")
  // Neither the volume nor the mount that opened it, which releases after a failed open, lets go.
  volume.unlockDisk()
  await settle()
  expect(storage.locks.held(workspaceLockName("kernel-unproven"))).toBe(true)
})

/** A disk over a scripted I/O Worker that answers its open. */
async function scriptedDisk() {
  const channel = new MessageChannel()
  channel.port2.onmessage = (
    event: MessageEvent<{ readonly id: number; readonly kind: string }>,
  ) => {
    if (event.data.kind === "open") channel.port2.postMessage({ id: event.data.id, ok: true })
  }
  cleanup.push(() => channel.port2.close())
  const disk = await OpfsExtentDisk.open({
    port: channel.port1,
    dirName: "scripted",
    incarnation: 1,
    maxHandles: 2,
    handoffMs: 0,
  })
  return disk
}

test("a loss reported after a clean close never fails a later close", async () => {
  const disk = await scriptedDisk()
  await disk.close()
  disk.fail(new VfsErrnoError(Errno.EIO, "late loss"))
  expect(await outcome(disk.close())).toBe("resolved")
})

test("a lost disk reports its loss on the first close only", async () => {
  const disk = await scriptedDisk()
  const loss = new VfsErrnoError(Errno.EIO, "worker lost")
  disk.fail(loss)
  expect(await outcome(disk.close())).toBe("worker lost")
  expect(await outcome(disk.close())).toBe("resolved")
})

/** A volume directory whose removal meets a handle `held` more times before it can go. */
async function heldVolumeDirectory(id: string, held: number) {
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
  const volume = await disks.getDirectoryHandle(id, { create: true })
  await volume.getFileHandle(DISKFS_OPFS_META, { create: true })
  let attempts = 0
  storage.hooks.onRemoveEntry = (path) => {
    if (!path.endsWith(id)) return
    attempts++
    if (attempts <= held)
      throw new DOMException("A sync handle is still open below", "NoModificationAllowedError")
  }
  return { disks, attempts: () => attempts }
}

const exists = (dir: FileSystemDirectoryHandle, id: string) =>
  dir.getDirectoryHandle(id).then(
    () => true,
    () => false,
  )

test("removing a volume directory waits out handles a stopped Worker still holds", async () => {
  const { disks, attempts } = await heldVolumeDirectory("released-late", 3)
  await removeOpfsVolumeDirectory("released-late", 5_000)
  expect(attempts()).toBe(4)
  expect(await exists(disks as unknown as FileSystemDirectoryHandle, "released-late")).toBe(false)
})

test("removing a volume directory still held after the handoff budget fails STORAGE_HANDOFF_TIMEOUT", async () => {
  const { disks } = await heldVolumeDirectory("held-on", Infinity)
  const error = await removeOpfsVolumeDirectory("held-on", 60).then(
    () => undefined,
    (failure: unknown) => failure,
  )
  expect(error).toBeInstanceOf(VfsError)
  expect((error as VfsError).code).toBe(VfsErrorCode.StorageHandoffTimeout)
  expect((error as VfsError).detail?.name).toBe("NoModificationAllowedError")
  expect(await exists(disks as unknown as FileSystemDirectoryHandle, "held-on")).toBe(true)
})

test("removing a volume directory fails at once on an error that is not contention", async () => {
  await heldVolumeDirectory("refused", 0)
  storage.hooks.onRemoveEntry = () => {
    throw new DOMException("refused", "InvalidModificationError")
  }
  const started = performance.now()
  expect(await outcome(removeOpfsVolumeDirectory("refused", 60_000))).toBe("refused")
  expect(performance.now() - started).toBeLessThan(30_000)
})

/** Resolves once an open or a removal is refused because a handle still holds `path`. */
function foundHeld(path: string): Promise<void> {
  const found = Promise.withResolvers<void>()
  storage.hooks.onHeld = (held) => {
    if (held === path) found.resolve()
  }
  return found.promise
}

test("a workspace removed right after its I/O Worker stopped waits for the browser to free the handles", async () => {
  const workers: TestOpfsWorker[] = []
  const workspaces = createOpfsWorkspacesApi({
    opfsHost: new OpfsIoHost(),
    opfsSource: {
      opfsIo: () => {
        const worker = new TestOpfsWorker()
        worker.freesLate = true
        workers.push(worker)
        return worker.asWorker()
      },
    },
  })
  const free = (path: string) => {
    for (const worker of workers) worker.freeFile(path)
  }
  // Firefox frees a stopped Worker's file late: here, a task after something found it still held.
  storage.hooks.onHeld = (path) => void setTimeout(() => free(path))
  const info = await workspaces.create({ name: "late-release" })

  // From the first removal of the volume on, the browser frees nothing until the test says so.
  const volume = `${DISKFS_OPFS_ROOT}/${info.id}`
  const meta = `${volume}/${DISKFS_OPFS_META}`
  const extent = `${volume}/${opfsExtentFileName(0)}`
  let removals = 0
  storage.hooks.onRemoveEntry = (path) => {
    if (path === volume) removals++
  }
  const refused = Promise.withResolvers<string>()
  storage.hooks.onHeld = (path) => {
    if (removals > 0) refused.resolve(path)
    else setTimeout(() => free(path))
  }
  // The removal's own meta check stopped one Worker, and formatting another that held the extent.
  const removing = outcome(workspaces.remove(info.id))
  expect(await refused.promise).toBe(meta)
  const extentHeld = foundHeld(extent)
  free(meta)
  // A removal that gives up instead ends the wait, and fails below.
  await Promise.race([extentHeld, removing])
  const disks = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT)
  expect(await exists(disks as unknown as FileSystemDirectoryHandle, info.id)).toBe(true)
  free(extent)
  expect(await removing).toBe("resolved")
  expect(removals).toBeGreaterThan(2)
  expect(await exists(disks as unknown as FileSystemDirectoryHandle, info.id)).toBe(false)
})

/** One I/O Worker engine's requests, numbered in order, run as `client`'s when given. */
function engineRequests(client?: OpfsClient) {
  const engine = new OpfsIoWorkerEngine()
  let id = 0
  return async (body: Record<string, unknown>) => {
    const request = { id: ++id, incarnation: 1, ...body } as OpfsIoRequest
    const handled = client
      ? runningClient.run(client, () => engine.handle(request))
      : engine.handle(request)
    return (await handled).response
  }
}

const openVolume = (dirName: string) => ({
  kind: OpfsIoKind.OPEN,
  dirName,
  create: true,
  readOnly: false,
  maxHandles: MIN_RUNTIME_OPFS_HANDLES + 1,
  handoffMs: 5_000,
  openToken: new Uint8Array(OPEN_INTENT_BYTES).fill(1).buffer,
})

test("a successor reclaims an extent whose handle a stopped owner's Worker still holds", async () => {
  const owner = new OpfsClient("owner")
  const first = engineRequests(owner)
  expect(await first(openVolume("reclaim-late"))).toMatchObject({ ok: true })
  expect(await first({ kind: OpfsIoKind.PROVISION, extent: 0 })).toMatchObject({ ok: true })
  // The owner's Worker stops without closing anything; the browser frees each file later.
  const unlocks = new Map(owner.stop().map((unlock) => [unlock.path, unlock]))
  const directory = `${DISKFS_OPFS_ROOT}/reclaim-late`
  const meta = `${directory}/${DISKFS_OPFS_META}`
  const extent = `${directory}/${opfsExtentFileName(0)}`
  expect(Array.from(unlocks.keys()).toSorted()).toEqual([extent, meta].toSorted())

  const next = engineRequests()
  const opening = next(openVolume("reclaim-late"))
  await Promise.race([foundHeld(meta), opening])
  unlocks.get(meta)!.free()
  expect(await opening).toMatchObject({ ok: true })
  // The successor has `meta` while the stopped owner's extent is still held.
  const reclaiming = next({ kind: OpfsIoKind.RECLAIM_EXTENT, extent: 0 })
  await Promise.race([foundHeld(extent), reclaiming])
  unlocks.get(extent)!.free()
  expect(await reclaiming).toMatchObject({ ok: true })
  const volume = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!.peekDirectory("reclaim-late")!
  expect(volume.hasFile(opfsExtentFileName(0))).toBe(false)
})

test("the volume measures each extent in request order, including a shortened one", async () => {
  const request = engineRequests()
  expect(await request(openVolume("measure"))).toMatchObject({ ok: true })
  for (const extent of [0, 1]) {
    expect(await request({ kind: OpfsIoKind.PROVISION, extent })).toMatchObject({ ok: true })
  }
  expect(
    await request({ kind: OpfsIoKind.TRUNCATE_EXTENT, extent: 1, blockCount: 0 }),
  ).toMatchObject({ ok: true })
  const measured = await request({ kind: OpfsIoKind.EXTENT_LENGTHS, extents: [1, 0] })
  expect(measured).toMatchObject({ ok: true, lengths: [0, 1] })
})

test.each(["QuotaExceededError", "NS_ERROR_FILE_NO_DEVICE_SPACE"])(
  "the reserve keeps its length and closes the handle on %s",
  async (failure) => {
    const request = engineRequests()
    const hold = (bytes?: number) => request({ kind: OpfsIoKind.HOLD_RESERVE, bytes })
    const open: string[] = []
    storage.hooks.onSyncHandleOpened = (path) => open.push(path)
    expect(await request(openVolume("reserve"))).toMatchObject({ ok: true })
    const volume = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)!.peekDirectory("reserve")!
    const length = () => volume.peekFile(DISKFS_OPFS_RESERVE)?.byteLength
    expect(await hold(2 * BLOCK_SIZE)).toMatchObject({ ok: true, reserved: 2 * BLOCK_SIZE })
    expect(length()).toBe(2 * BLOCK_SIZE)

    storage.hooks.truncate = (_, size) => {
      if (size > 2 * BLOCK_SIZE) throw new DOMException("Over quota", failure)
    }
    expect(await hold(4 * BLOCK_SIZE)).toMatchObject({ ok: false, code: OpfsIoErrorCode.ENOSPC })
    expect(await hold()).toMatchObject({ ok: true, reserved: 2 * BLOCK_SIZE })
    expect(length()).toBe(2 * BLOCK_SIZE)
    expect(await hold(0)).toMatchObject({ ok: true, reserved: 0 })
    expect(length()).toBe(0)
    // Each request opened its own handle, so none of them was left holding the file.
    expect(open.filter((path) => path.endsWith(DISKFS_OPFS_RESERVE))).toHaveLength(4)
  },
)
