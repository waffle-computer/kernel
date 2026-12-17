import { afterEach, beforeEach, expect, test } from "bun:test"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { OpfsExtentDisk, pageOpfsControl } from "../vfs/diskfs/opfs-disk.js"
import { createPageOpfsIo, OpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import { DISKFS_OPFS_META, DISKFS_OPFS_ROOT } from "../vfs/diskfs/opfs-layout.js"
import { OpfsMessage } from "../vfs/diskfs/opfs-messages.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { VfsError } from "../vfs/runtime-error.js"
import { VfsErrorCode } from "../vfs/shared/error-code.js"
import {
  openWorkspaceDisk,
  removeOpfsVolumeDirectory,
} from "../vfs/public/browser-workspace-disk.js"
import { openOpfsVolume, type OpfsVolumeHost } from "../vfs/worker/disk-open.js"
import type { PageRequests } from "../vfs/worker/page-request.js"
import type { KernelWorkerMountConfig } from "../vfs/worker/protocol.js"
import { DriverKind, StorageBackend } from "../vfs/types.js"
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js"
import { FakeLocks } from "./fixtures/fake-locks.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"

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
async function kernelVolume(reply: string) {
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
  let released = 0
  const lock = { release: () => void released++ }
  const spec: KernelWorkerMountConfig = {
    at: "/",
    type: DriverKind.DISKFS,
    backend: StorageBackend.OPFS,
    workspace: "kernel-volume",
  } as KernelWorkerMountConfig
  const opened = await openOpfsVolume(host, {
    workspace: "kernel-volume",
    create: true,
    spec,
    openSignal: new AbortController().signal,
    lock,
    onHandoffWait: undefined,
  })
  return { opened, lock, released: () => released }
}

test("a kernel volume releases its lock once the page proves its I/O Worker stopped", async () => {
  const volume = await kernelVolume(OpfsMessage.RETIRED)
  await volume.opened.close()
  expect(volume.released()).toBe(1)
  expect(volume.lock.release).toBeUndefined()
})

test("a kernel volume whose I/O Worker stop is unproven fails its close and keeps the lock", async () => {
  const volume = await kernelVolume(OpfsMessage.UNPROVEN)
  const closing = volume.opened.close()
  const error = await closing.then(
    () => undefined,
    (failure: unknown) => failure,
  )
  expect(error).toBeInstanceOf(VfsErrnoError)
  expect((error as VfsErrnoError).errno).toBe(Errno.EIO)
  expect(String(error)).toContain("stop is unproven")
  // Neither the volume nor the mount that opened it may release the lock now.
  expect(volume.released()).toBe(0)
  expect(volume.lock.release).toBeUndefined()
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
