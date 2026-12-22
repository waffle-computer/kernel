import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createRuntime } from "../index.js"
import { OPEN_INTENT_BYTES, OPEN_INTENT_OFFSET } from "../vfs/diskfs/format.js"
import { OpfsIoErrorCode } from "../vfs/diskfs/opfs-io-errors.js"
import { OpfsIoWorkerEngine, type OpfsIoRequest } from "../vfs/diskfs/opfs-io-worker.js"
import { DISKFS_OPFS_META, DISKFS_OPFS_ROOT, OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import { MIN_RUNTIME_OPFS_HANDLES, OpfsMessage } from "../vfs/diskfs/opfs-messages.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { Errno } from "../vfs/errno.js"
import { OwnerLossReason, type OwnerLoss } from "../vfs/runtime-error.js"
import { VfsErrorCode } from "../vfs/shared/error-code.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { KernelRequestType, type KernelWorkerRequest } from "../vfs/worker/protocol.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import { breakOrigin, holdFile, volumeDir as makeVolumeDir } from "./fixtures/cleared-origin.js"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import type { FakeOpfsDirectory } from "../../../tools/waffle-sim/origin/opfs.ts"
import {
  failedState,
  lockReleased,
  loseAtStartup,
  openOpfsVolume,
  type OpenVolume,
} from "./fixtures/opfs-volume.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)
const dec = new TextDecoder()
/** A volume's whole `meta`: two superblock slots and the open-intent token. */
const META_SIZE = OPEN_INTENT_OFFSET + OPEN_INTENT_BYTES
/** What another owner's volume holds in `meta`, byte for byte, at the size of this one's. */
const FOREIGN_META = new Uint8Array(META_SIZE).fill(0x5a)
/** The open-intent token each engine-level volume opens with. */
const TOKEN_BYTE = 1
/** Writes and checkpoints an unchanged volume goes through. */
const ROUNDS = 4

const open = (name: string) => openOpfsVolume(cleanup, name)

function disks(storage: FakeBrowserStorage): FakeOpfsDirectory {
  const found = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)
  if (!found) throw new Error("No volume was created")
  return found
}

async function names(dir: FakeOpfsDirectory): Promise<string[]> {
  const found: string[] = []
  for await (const { name } of dir.values()) found.push(name)
  return found
}

/** The one volume directory under the disks root. */
async function volumeName(storage: FakeBrowserStorage): Promise<string> {
  const [name, ...others] = await names(disks(storage))
  if (!name || others.length > 0) throw new Error("Expected exactly one volume")
  return name
}

async function mounted(storage: FakeBrowserStorage, name: string) {
  const volume = open(name)
  await volume.fs.ready()
  await volume.fs.writeFile("/kept.txt", "kept")
  await volume.fs.sync()
  return { ...volume, dir: await volumeName(storage) }
}

/** A write and a checkpoint after the storage moved: the checkpoint fails and the page hears why. */
async function checkpointLoses(volume: OpenVolume): Promise<void> {
  await volume.fs.writeFile("/after.txt", "after").catch(() => {})
  const error = await rejection(volume.fs.sync())
  expect(error).toBeInstanceOf(VfsOwnerLostError)
  expect((error as Error).message).toContain("is gone")
  await failedState(volume.fs)
  expect(volume.losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
}

test("meta replaced under a live volume is storage-lost and nothing lands in the new directory", async () => {
  const storage = withBrowserStorage()
  const volume = await mounted(storage, "identity-replaced")
  disks(storage).evict(volume.dir)
  const replaced = await disks(storage).getDirectoryHandle(volume.dir, {
    create: true,
  })
  replaced.setFile(DISKFS_OPFS_META, FOREIGN_META)

  await checkpointLoses(volume)
  expect(replaced.peekFile(DISKFS_OPFS_META)).toEqual(FOREIGN_META)
  expect(await names(replaced)).toEqual([DISKFS_OPFS_META])
})

/** Requests to one I/O Worker engine, numbered in order, all of its first incarnation. */
function engineRequests(engine: OpfsIoWorkerEngine) {
  let id = 0
  return async (body: Record<string, unknown>) =>
    (await engine.handle({ id: ++id, incarnation: 1, ...body } as OpfsIoRequest)).response
}

const LOST = { ok: false, code: OpfsIoErrorCode.STORAGE_LOST }

/** An I/O Worker engine with `dir` open, writable, and its open-intent token not yet written. */
async function openEngine(dir: string) {
  const request = engineRequests(new OpfsIoWorkerEngine())
  expect(
    await request({
      kind: OpfsIoKind.OPEN,
      dirName: dir,
      create: true,
      readOnly: false,
      maxHandles: MIN_RUNTIME_OPFS_HANDLES + 1,
      handoffMs: 0,
      openToken: new Uint8Array(OPEN_INTENT_BYTES).fill(TOKEN_BYTE).buffer,
    }),
  ).toMatchObject({ ok: true })
  return request
}

/** The checkpoint after `sequence`: a superblock slot of `fill` bytes. */
function checkpoint(sequence: number, fill: number) {
  return {
    kind: OpfsIoKind.PUBLISH_ROOT,
    expectedSequence: String(sequence),
    slot: sequence % 2,
    bytes: new Uint8Array(BLOCK_SIZE).fill(fill).buffer,
  }
}

/** Remove the volume directory and create it again holding `files`, as another page might. */
async function replaceVolume(
  storage: FakeBrowserStorage,
  dir: string,
  files: ReadonlyMap<string, Uint8Array>,
): Promise<FakeOpfsDirectory> {
  disks(storage).evict(dir)
  const replaced = await disks(storage).getDirectoryHandle(dir, { create: true })
  for (const [name, bytes] of files) replaced.setFile(name, bytes)
  return replaced
}

/** Every file in a volume directory, by name. */
async function contents(dir: FakeOpfsDirectory): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>()
  for (const name of await names(dir)) {
    const bytes = dir.peekFile(name)
    if (bytes) files.set(name, bytes)
  }
  return files
}

/** The volume directory `dir` under the disks root. */
function volumeDir(storage: FakeBrowserStorage, dir: string): FakeOpfsDirectory {
  const found = disks(storage).peekDirectory(dir)
  if (!found) throw new Error(`No volume directory ${dir}`)
  return found
}

/** A `meta` that a fresh volume elsewhere wrote: its own slots and its own token. */
function freshMeta(): Uint8Array {
  const meta = new Uint8Array(META_SIZE)
  meta.fill(TOKEN_BYTE + 1, OPEN_INTENT_OFFSET)
  return meta
}

const refuse = (name: string) => {
  if (name !== DISKFS_OPFS_META) return
  throw new DOMException("The access handle was closed", "InvalidStateError")
}

test("a meta restored from a backup this incarnation made is storage-lost", async () => {
  const storage = withBrowserStorage()
  const dir = "identity-backup"
  const request = await openEngine(dir)
  expect(await request({ kind: OpfsIoKind.PROVISION, extent: 0 })).toMatchObject({ ok: true })
  const backup = await contents(volumeDir(storage, dir))
  expect(await request(checkpoint(0, 7))).toMatchObject({ ok: true })

  const restored = await replaceVolume(storage, dir, backup)
  expect(await request(checkpoint(1, 8))).toMatchObject(LOST)
  expect(await contents(restored)).toEqual(backup)
})

test("a replaced meta is storage-lost when the old handle refuses every access", async () => {
  const storage = withBrowserStorage()
  const dir = "identity-orphaned"
  const request = await openEngine(dir)
  expect(await request({ kind: OpfsIoKind.PROVISION, extent: 0 })).toMatchObject({ ok: true })
  const meta = freshMeta()
  const replaced = await replaceVolume(storage, dir, new Map([[DISKFS_OPFS_META, meta]]))
  // Chromium's handles on a storage bucket Clear site data deleted refuse every call.
  storage.hooks.read = refuse
  storage.hooks.write = refuse

  expect(await request(checkpoint(0, 7))).toMatchObject(LOST)
  expect(replaced.peekFile(DISKFS_OPFS_META)).toEqual(meta)
})

test("a volume opened before any token is storage-lost once another meta of its size replaces it", async () => {
  const storage = withBrowserStorage()
  const dir = "identity-pre-token"
  const disksRoot = await storage.opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
  const volume = await disksRoot.getDirectoryHandle(dir, { create: true })
  volume.setFile(DISKFS_OPFS_META, new Uint8Array(OPEN_INTENT_OFFSET).fill(3))
  const request = await openEngine(dir)
  const other = new Uint8Array(OPEN_INTENT_OFFSET).fill(4)
  const replaced = await replaceVolume(storage, dir, new Map([[DISKFS_OPFS_META, other]]))

  expect(await request({ kind: OpfsIoKind.READ, extent: 0, block: 0 })).toMatchObject(LOST)
  expect(await contents(replaced)).toEqual(new Map([[DISKFS_OPFS_META, other]]))
})

test("a meta that is gone by the time it is read is storage-lost", async () => {
  const storage = withBrowserStorage()
  const dir = "identity-vanishing"
  const request = await openEngine(dir)
  expect(await request({ kind: OpfsIoKind.PROVISION, extent: 0 })).toMatchObject({ ok: true })
  storage.hooks.onReadFile = (path) => {
    if (path === `${DISKFS_OPFS_ROOT}/${dir}/${DISKFS_OPFS_META}`) {
      throw new DOMException("A requested file could not be found", "NotFoundError")
    }
  }

  expect(await request(checkpoint(0, 7))).toMatchObject(LOST)
})

test("an emptied meta is storage-lost", async () => {
  const storage = withBrowserStorage()
  const dir = "identity-emptied"
  const request = await openEngine(dir)
  expect(await request({ kind: OpfsIoKind.PROVISION, extent: 0 })).toMatchObject({ ok: true })
  const empty = new Map([[DISKFS_OPFS_META, new Uint8Array()]])
  const replaced = await replaceVolume(storage, dir, empty)

  expect(await request(checkpoint(0, 7))).toMatchObject(LOST)
  expect(await contents(replaced)).toEqual(empty)
})

test.each([
  ["an uncached extent provisioned", { kind: OpfsIoKind.PROVISION, extent: 5 }],
  ["an uncached extent measured", { kind: OpfsIoKind.EXTENT_LENGTHS, extents: [5] }],
  ["an extent reclaimed", { kind: OpfsIoKind.RECLAIM_EXTENT, extent: 0 }],
  ["a reserve held", { kind: OpfsIoKind.HOLD_RESERVE, bytes: BLOCK_SIZE }],
])("%s after a backup is restored is storage-lost and touches no file", async (_, body) => {
  const storage = withBrowserStorage()
  const dir = "identity-extents"
  const request = await openEngine(dir)
  expect(await request({ kind: OpfsIoKind.PROVISION, extent: 0 })).toMatchObject({ ok: true })
  const backup = await contents(volumeDir(storage, dir))
  expect(await request(checkpoint(0, 7))).toMatchObject({ ok: true })
  const restored = await replaceVolume(storage, dir, backup)

  expect(await request(body)).toMatchObject(LOST)
  expect(await contents(restored)).toEqual(backup)
})

test("a write the old files refuse answers storage-lost, and so does every later request", async () => {
  const storage = withBrowserStorage()
  const request = engineRequests(new OpfsIoWorkerEngine())
  const dir = "identity-engine"
  expect(
    await request({
      kind: OpfsIoKind.OPEN,
      dirName: dir,
      create: true,
      readOnly: false,
      maxHandles: MIN_RUNTIME_OPFS_HANDLES + 1,
      handoffMs: 0,
      openToken: new Uint8Array(OPEN_INTENT_BYTES).fill(1).buffer,
    }),
  ).toMatchObject({ ok: true })
  expect(await request({ kind: OpfsIoKind.PROVISION, extent: 0 })).toMatchObject({ ok: true })
  disks(storage).evict(dir)
  const replaced = await disks(storage).getDirectoryHandle(dir, { create: true })
  replaced.setFile(DISKFS_OPFS_META, FOREIGN_META)
  // Chromium's open handles fail every write once Clear site data deleted their files.
  storage.hooks.write = () => {
    throw new DOMException("Failed to write to the access handle", "InvalidStateError")
  }
  const run = { extent: 0, startBlock: 1, bytes: new Uint8Array(BLOCK_SIZE).buffer }

  expect(await request({ kind: OpfsIoKind.WRITE_RUNS, runs: [run] })).toMatchObject(LOST)
  storage.hooks.write = undefined
  expect(await request({ kind: OpfsIoKind.READ, extent: 0, block: 0 })).toMatchObject(LOST)
  expect(replaced.peekFile(DISKFS_OPFS_META)).toEqual(FOREIGN_META)
})

test("a replaced meta is storage-lost even when the old files refuse writes", async () => {
  const storage = withBrowserStorage()
  const volume = await mounted(storage, "identity-refused")
  disks(storage).evict(volume.dir)
  const replaced = await disks(storage).getDirectoryHandle(volume.dir, {
    create: true,
  })
  replaced.setFile(DISKFS_OPFS_META, FOREIGN_META)
  // Chromium's open handles fail every write once Clear site data deleted their files.
  const refuse = () => {
    throw new DOMException("Failed to write to the access handle", "InvalidStateError")
  }
  storage.hooks.write = refuse
  storage.hooks.flush = refuse

  await checkpointLoses(volume)
  expect(replaced.peekFile(DISKFS_OPFS_META)).toEqual(FOREIGN_META)
  expect(await names(replaced)).toEqual([DISKFS_OPFS_META])
})

test.each([
  [
    "the workspace directory",
    (storage: FakeBrowserStorage, dir: string) => disks(storage).evict(dir),
  ],
  ["the disks root", (storage: FakeBrowserStorage) => storage.opfs.evict(DISKFS_OPFS_ROOT)],
])(
  "%s removed under a live volume is storage-lost and nothing is created again",
  async (_, remove) => {
    const storage = withBrowserStorage()
    const volume = await mounted(storage, "identity-removed")
    remove(storage, volume.dir)

    await checkpointLoses(volume)
    const root = storage.opfs.peekDirectory(DISKFS_OPFS_ROOT)
    expect(root?.hasDirectory(volume.dir) ?? false).toBe(false)
  },
)

test("an unchanged volume never reports a loss", async () => {
  const storage = withBrowserStorage()
  const volume = await mounted(storage, "identity-unchanged")
  for (let round = 0; round < ROUNDS; round++) {
    await volume.fs.writeFile(`/round-${round}.txt`, `round ${round}`)
    await volume.fs.sync()
  }
  for (let round = 0; round < ROUNDS; round++) {
    expect(dec.decode(await volume.fs.readFile(`/round-${round}.txt`))).toBe(`round ${round}`)
  }
  await volume.fs.dispose()
  expect(volume.losses).toEqual([])
  expect(await names(disks(storage))).toEqual([volume.dir])
})

test("storage-lost releases the workspace lock", async () => {
  const storage = withBrowserStorage()
  const volume = await mounted(storage, "identity-lock")
  expect(storage.locks.held(workspaceLockName(volume.dir))).toBe(true)
  await replaceVolume(storage, volume.dir, new Map([[DISKFS_OPFS_META, FOREIGN_META]]))

  await checkpointLoses(volume)
  // The volume closes its handles on the old files, then lets the lock go, on its own.
  await lockReleased(storage, workspaceLockName(volume.dir))
})

test("storage lost while the filesystem starts rejects its startup with OWNER_LOST", async () => {
  const storage = withBrowserStorage()
  loseAtStartup(storage)
  const volume = open("identity-startup")
  const order: string[] = []
  volume.fs.onOwnershipLost = (loss) => {
    order.push("lost")
    volume.losses.push(loss)
  }

  const error = await rejection(
    volume.fs.ready().catch((reason: unknown) => {
      order.push("rejected")
      throw reason
    }),
  )
  expect(error).toBeInstanceOf(VfsOwnerLostError)
  const { message } = error as Error
  expect(message).toContain("is gone")
  expect(order).toEqual(["lost", "rejected"])
  expect(volume.losses).toEqual([{ reason: OwnerLossReason.StorageLost, message }])
  expect(volume.fs.ownershipLost).toBe(true)
  // The kernel closed the volume before it reported the loss, so the workspace is free.
  expect(storage.locks.held(workspaceLockName(await volumeName(storage)))).toBe(false)

  const late: OwnerLoss[] = []
  volume.fs.onOwnershipLost = (loss) => late.push(loss)
  await volume.fs.dispose()
  expect(late).toEqual([])
  expect(volume.losses).toHaveLength(1)
})

test("a runtime whose storage is lost while it starts reports the loss once and disposes", async () => {
  const storage = withBrowserStorage()
  loseAtStartup(storage)
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name: "identity-startup-runtime" },
    workers: { fs: () => new Kernel() as unknown as Worker, opfsIo: testOpfsWorker },
  })
  cleanup.push(() => runtime.dispose())
  const losses: OwnerLoss[] = []
  runtime.filesystem.onOwnershipLost = (loss) => losses.push(loss)

  expect(await rejection(runtime.filesystem.ready())).toBeInstanceOf(VfsOwnerLostError)
  expect(losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
  expect(runtime.filesystem.ownershipLost).toBe(true)
  await runtime.dispose()
  expect(losses).toHaveLength(1)
})

test("a loss report the page never gets leaves ready() rejecting with the loss", async () => {
  const storage = withBrowserStorage()
  loseAtStartup(storage)
  const kernel = new (kernelWorkerClass())()
  const deliver = kernel.deliver.bind(kernel)
  let refused = 0
  kernel.deliver = (data) => {
    if ((data as { readonly type?: string }).type !== "owner-lost") return deliver(data)
    refused += 1
    throw new DOMException("The report could not be posted", "DataCloneError")
  }
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name: "identity-startup-unsent" },
    workers: { fs: () => kernel as unknown as Worker, opfsIo: testOpfsWorker },
  })
  cleanup.push(() => runtime.dispose())

  const error = await rejection(runtime.filesystem.ready())
  expect(refused).toBe(1)
  expect(error).toBeInstanceOf(VfsOwnerLostError)
  expect((error as Error).message).toContain("is gone")
})

/** A kernel Worker whose page answers every I/O Worker stop it asks for as unproven. */
class UnprovenStopKernel extends kernelWorkerClass() {
  override postMessage(message: KernelWorkerRequest): void {
    if (message.type !== KernelRequestType.INIT) return super.postMessage(message)
    const mounts = message.config.mounts.map((mount) =>
      mount.opfs ? { ...mount, opfs: { ...mount.opfs, opfsControl: unprovenControl() } } : mount,
    )
    super.postMessage({ ...message, config: { ...message.config, mounts } })
  }
}

function unprovenControl(): MessagePort {
  const { port1, port2 } = new MessageChannel()
  cleanup.push(() => port2.close())
  port2.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (data === OpfsMessage.RETIRE) port2.postMessage(OpfsMessage.UNPROVEN)
  }
  return port1
}

test("a startup storage loss whose I/O Worker stop is unproven is reported once and keeps the lock", async () => {
  const storage = withBrowserStorage()
  loseAtStartup(storage)
  const workspace = "identity-startup-unproven"
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name: workspace },
    workers: { fs: () => new UnprovenStopKernel() as unknown as Worker, opfsIo: testOpfsWorker },
  })
  cleanup.push(() => runtime.dispose())
  const losses: OwnerLoss[] = []
  runtime.filesystem.onOwnershipLost = (loss) => losses.push(loss)

  const error = await rejection(runtime.filesystem.ready())
  expect(error).toBeInstanceOf(VfsOwnerLostError)
  const { message } = error as Error
  expect(message).toContain("is gone")
  await runtime.dispose()
  expect(losses).toEqual([{ reason: OwnerLossReason.StorageLost, message }])
  expect(runtime.filesystem.ownershipLost).toBe(true)
  // The I/O Worker may still hold the volume's handles, so no other owner may take the workspace.
  expect(storage.locks.held(workspaceLockName(workspace))).toBe(true)
})

/** A budget short enough that a handle held for good fails the startup quickly. */
const FAST_HANDOFF_MS = 60
const STARTUP_WORKSPACE = "identity-refused"

test.each<[string, (storage: FakeBrowserStorage) => unknown, object]>([
  [
    "a corrupt disk",
    async (storage) =>
      (await makeVolumeDir(storage, STARTUP_WORKSPACE)).setFile(
        DISKFS_OPFS_META,
        new Uint8Array(META_SIZE).fill(0xaa),
      ),
    { code: VfsErrorCode.CorruptDisk },
  ],
  [
    "a busy workspace lock",
    (storage) => mounted(storage, STARTUP_WORKSPACE),
    { code: VfsErrorCode.WorkspaceBusy },
  ],
  [
    "a handoff timeout",
    async (storage) =>
      holdFile(cleanup, await makeVolumeDir(storage, STARTUP_WORKSPACE), DISKFS_OPFS_META),
    { code: VfsErrorCode.StorageHandoffTimeout },
  ],
  ["a broken origin", breakOrigin, { code: VfsErrorCode.StorageRestartRequired }],
  [
    "an I/O error",
    (storage) => {
      storage.hooks.onOpenSyncAccessHandle = () => {
        throw new DOMException("The disk failed", "UnknownError")
      }
    },
    { errno: Errno.EIO },
  ],
])("a startup that fails on %s reports no loss", async (_, refuse, expected) => {
  const storage = withBrowserStorage()
  await refuse(storage)
  const volume = openOpfsVolume(cleanup, STARTUP_WORKSPACE, {
    onBusy: "error",
    reloadGraceMs: 0,
    handoffTimeoutMs: FAST_HANDOFF_MS,
  })

  expect(await rejection(volume.fs.ready())).toMatchObject(expected)
  expect(volume.fs.ownershipLost).toBe(false)
  await volume.fs.dispose()
  expect(volume.losses).toEqual([])
  expect(volume.fs.ownershipLost).toBe(false)
})

test("disposing from the loss a startup reports neither repeats it nor changes why ready() rejects", async () => {
  const storage = withBrowserStorage()
  loseAtStartup(storage)
  const volume = open("identity-startup-dispose")
  let disposal: Promise<void> | undefined
  volume.fs.onOwnershipLost = (loss) => {
    volume.losses.push(loss)
    disposal = volume.fs.dispose()
  }

  expect(await rejection(volume.fs.ready())).toBeInstanceOf(VfsOwnerLostError)
  await disposal
  expect(volume.losses.map((loss) => loss.reason)).toEqual([OwnerLossReason.StorageLost])
})

test.each<[string, (volume: OpenVolume, abort: AbortController) => unknown]>([
  ["disposal", (volume) => volume.fs.dispose()],
  ["an aborted startup", (_, abort) => abort.abort(new Error("left"))],
])("storage lost under %s is reported at most once, and never after disposal", async (_, stop) => {
  const storage = withBrowserStorage()
  const abort = new AbortController()
  const volume = openOpfsVolume(cleanup, "identity-startup-race", { signal: abort.signal })
  const stopped = Promise.withResolvers<void>()
  loseAtStartup(storage, () => {
    void stop(volume, abort)
    stopped.resolve()
  })

  expect(await rejection(volume.fs.ready())).toBeInstanceOf(Error)
  await stopped.promise
  await volume.fs.dispose()
  const reported = volume.losses.length
  expect(reported).toBeLessThanOrEqual(1)

  // A report the kernel posted before it was stopped can still reach the page.
  volume.deliver({ type: "owner-lost", message: "late", reason: OwnerLossReason.StorageLost })
  await Bun.sleep(0)
  expect(volume.losses).toHaveLength(reported)
})
