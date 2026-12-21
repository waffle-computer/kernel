import { expect, test } from "bun:test"
import { encodeBytePath } from "../vfs/bytes.js"
import type { CowBTree } from "../vfs/diskfs/btree.js"
import { NULL_PBN, packPbn } from "../vfs/diskfs/format.js"
import { DiskfsDriver } from "../vfs/diskfs/index.js"
import type { CachedDataBlock } from "../vfs/diskfs/read-helpers.js"
import type { DiskfsRoots } from "../vfs/diskfs/root-record.js"
import type { FileStageHandle } from "../vfs/diskfs/stages.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import type { AcceptedWritePressure } from "../vfs/shared/engine-sync.js"
import { CompleteFilePublishKind, runCompleteFilePublish } from "../vfs/shared/staged-publish.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import {
  BLOCK_SIZE,
  DriverKind,
  ROOT_CALLER,
  type CallerContext,
  type ContentRoot,
  type DirectoryCursor,
  type FilesystemDriver,
  type InodeId,
  type PreparedMutation,
} from "../vfs/types.js"
import { replaceWholeFileIfMatches } from "../vfs/worker/conditional-write.js"
import { readWholeFile, writeWholeFile } from "../vfs/worker/host-file-io.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"
import { drain, enc, observe, PublicationDisk } from "./fixtures/diskfs-publication.js"

const dec = new TextDecoder()
const STAGE_SPILL_BYTES = 64 * BLOCK_SIZE
const SEED_CALLER: CallerContext = { ...ROOT_CALLER, umask: 0 }

interface DiskfsInternals {
  readonly btree: CowBTree
  readonly dataCache: Map<bigint, CachedDataBlock>
  readonly activeStages: Map<bigint, FileStageHandle>
  readonly roots: DiskfsRoots
  readonly persistedStageCount: number
}

function diskInternals(driver: DiskfsDriver): DiskfsInternals {
  return driver as unknown as DiskfsInternals
}

class StageReadFaultDisk extends PublicationDisk {
  failReadPbn: bigint | undefined

  override async read(...args: Parameters<PublicationDisk["read"]>): Promise<void> {
    const [address] = args
    if (this.failReadPbn !== undefined && packPbn(address) === this.failReadPbn) {
      this.failReadPbn = undefined
      throw new VfsErrnoError(Errno.EIO, "injected stage read failure")
    }
    return super.read(...args)
  }
}

class StaleReplaceTmpfsDriver extends TmpfsDriver {
  failNextReplaceStale = false

  override replaceFileContent(
    ...args: Parameters<TmpfsDriver["replaceFileContent"]>
  ): ReturnType<TmpfsDriver["replaceFileContent"]> {
    if (this.failNextReplaceStale) {
      this.failNextReplaceStale = false
      throw new VfsErrnoError(Errno.ESTALE, "injected tmpfs stale replace")
    }
    return super.replaceFileContent(...args)
  }
}

/** Non-DiskFS, non-TmpFS driver delegating to an inner TmpfsDriver to test fallback paths. */
class DelegatingHostDriver implements FilesystemDriver {
  readonly kind = DriverKind.HOST
  readonly volumeId = "host-custom-vol"
  readonly devId = 9001n
  readonly rootInode: InodeId
  readonly readOnlyDriver = false
  private readonly inner = new TmpfsDriver({ rootMode: 0o777 })

  constructor() {
    this.rootInode = this.inner.rootInode
  }

  lookup(context: CallerContext, directory: InodeId, name: Uint8Array) {
    return this.inner.lookup(context, directory, name)
  }
  getattr(context: CallerContext, inode: InodeId) {
    return this.inner.getattr(context, inode)
  }
  readlink(context: CallerContext, inode: InodeId) {
    return this.inner.readlink(context, inode)
  }
  readPages(revision: ContentRoot, startPage: bigint, pageCount: number) {
    return this.inner.readPages(revision, startPage, pageCount)
  }
  readRange(context: CallerContext, inode: InodeId, offset: bigint, into: Uint8Array) {
    return this.inner.readRange(context, inode, offset, into)
  }
  readDirectory(context: CallerContext, inode: InodeId, cursor: DirectoryCursor, limit: number) {
    return this.inner.readDirectory(context, inode, cursor, limit)
  }
  apply(context: CallerContext, transaction: PreparedMutation) {
    return this.inner.apply(context, transaction)
  }
  sync(throughMutation: bigint) {
    return this.inner.sync(throughMutation)
  }
  captureRevision(context: CallerContext, inode: InodeId) {
    return this.inner.captureRevision(context, inode)
  }
  releaseRevision(revision: ContentRoot) {
    this.inner.releaseRevision(revision)
  }
  retainOpen(inode: InodeId) {
    this.inner.retainOpen(inode)
  }
  releaseOpen(inode: InodeId) {
    this.inner.releaseOpen(inode)
  }
  getDirectoryParent(inode: InodeId) {
    return this.inner.getDirectoryParent(inode)
  }
  getParentLinks(inode: InodeId, limit?: number) {
    return this.inner.getParentLinks(inode, limit)
  }
  release() {
    return this.inner.release()
  }
}

type BackendKind = "tmpfs" | "diskfs"

async function openTmpfsBackend() {
  const engine = new VfsEngine()
  const driver = new StaleReplaceTmpfsDriver({ rootMode: 0o777 })
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/", {}, ROOT_CALLER)
  return { engine, driver, root }
}

async function openDiskfsBackend() {
  const engine = new VfsEngine()
  const disk = new StageReadFaultDisk()
  const driver = await DiskfsDriver.open(disk, {
    formatIfEmpty: true,
    volumeId: "slice3a-parity",
    rootMode: 0o777,
  })
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/", {}, ROOT_CALLER)
  return { engine, driver, root, disk }
}

function openBackend(kind: BackendKind) {
  return kind === "tmpfs" ? openTmpfsBackend() : openDiskfsBackend()
}

async function seedFile(engine: VfsEngine, path: string, content: string, mode = 0o666) {
  const file = await engine.openPath(
    encodeBytePath(path),
    { access: "write", create: true, truncate: true, mode },
    SEED_CALLER,
  )
  try {
    await file.write(enc.encode(content))
  } finally {
    await file.close()
  }
}

async function readText(engine: VfsEngine, path: string): Promise<string> {
  return dec.decode(await readWholeFile(engine, path))
}

function hostWrite(
  engine: VfsEngine,
  path: string,
  bytes: Uint8Array,
  options: {
    readonly durable?: boolean
    readonly exclusive?: boolean
    readonly mode?: number
  } = {},
) {
  return writeWholeFile(engine, {
    id: 1,
    type: KernelRequestType.WRITE_FILE,
    path,
    bytes,
    ...options,
  })
}

function injectNextStaleReplace(
  driver: StaleReplaceTmpfsDriver | DiskfsDriver,
  staged: boolean,
): void {
  if (driver instanceof StaleReplaceTmpfsDriver) {
    driver.failNextReplaceStale = true
    return
  }
  if (staged) {
    const orig = driver.replaceContentFromStage.bind(driver)
    driver.replaceContentFromStage = async () => {
      driver.replaceContentFromStage = orig
      throw new VfsErrnoError(Errno.ESTALE, "injected diskfs staged stale replace")
    }
    return
  }
  const orig = driver.replaceContentComplete.bind(driver)
  driver.replaceContentComplete = async () => {
    driver.replaceContentComplete = orig
    throw new VfsErrnoError(Errno.ESTALE, "injected diskfs direct stale replace")
  }
}

const BACKENDS: readonly BackendKind[] = ["tmpfs", "diskfs"]

test.each(BACKENDS)(
  "writable file in non-writable searchable directory succeeds for host and conditional writes (%s)",
  async (kind) => {
    const { engine, root } = await openBackend(kind)
    try {
      await root.mkdir("locked")
      await root.chmod("locked", 0o777)
      await seedFile(engine, "/locked/existing", "v0", 0o666)
      await root.chmod("locked", 0o555)

      const beforeStat = await root.stat("locked/existing")
      const overwritten = await hostWrite(engine, "/locked/existing", enc.encode("v1"))
      expect(overwritten.durable).toBe(false)
      expect(overwritten.file).toBe(beforeStat.version.file)
      expect(await readText(engine, "/locked/existing")).toBe("v1")

      // Creating a brand-new file still checks parent write permission and fails EACCES.
      await expect(hostWrite(engine, "/locked/new", enc.encode("nope"))).rejects.toMatchObject({
        errno: Errno.EACCES,
      })

      // Conditional replacement also runs with requireParentWrite: false.
      const conditional = await replaceWholeFileIfMatches(
        engine,
        "/locked/existing",
        enc.encode("v2"),
        false,
        enc.encode("v1"),
        beforeStat.version.file,
        overwritten.contentVersion,
      )
      expect(conditional.durable).toBe(false)
      expect(conditional.file).toBe(beforeStat.version.file)
      expect(await readText(engine, "/locked/existing")).toBe("v2")
    } finally {
      await root.close()
    }
  },
)

test("tmpfs host and conditional writes fail EXDEV when another mount replaces /out before turn", async () => {
  const { engine, root } = await openTmpfsBackend()
  const replacement = new TmpfsDriver({ rootMode: 0o777 })
  try {
    await root.mkdir("out")
    await root.chmod("out", 0o777)
    await seedFile(engine, "/out/a", "orig-a")
    await seedFile(engine, "/out/b", "orig-b")

    const holdEntered = Promise.withResolvers<void>()
    const holdRelease = Promise.withResolvers<void>()
    const holder = engine.runPathPublish(
      encodeBytePath("/out/a"),
      { caller: ROOT_CALLER, followFinalSymlink: false, requireParentWrite: false },
      async () => {
        holdEntered.resolve()
        await holdRelease.promise
      },
    )
    await holdEntered.promise

    // Queue mount on mutationChain while holder owns it.
    const mountOp = engine.mount({ at: "/out", driver: replacement })
    // Both callers inspect /out (old tmpfs) immediately, then queue runPathPublish behind mountOp.
    const ordinary = observe(hostWrite(engine, "/out/a", enc.encode("new-a")))
    const conditional = observe(
      replaceWholeFileIfMatches(
        engine,
        "/out/b",
        enc.encode("new-b"),
        false,
        enc.encode("orig-b"),
        undefined,
        undefined,
      ),
    )
    await drain()
    expect(ordinary.done()).toBe(false)
    expect(conditional.done()).toBe(false)

    holdRelease.resolve()
    await holder
    const mounted = await mountOp

    await expect(ordinary.work).rejects.toMatchObject({ errno: Errno.EXDEV })
    await expect(conditional.work).rejects.toMatchObject({ errno: Errno.EXDEV })
    expect(
      await replacement.lookup(ROOT_CALLER, replacement.rootInode, enc.encode("a")),
    ).toBeUndefined()
    expect(
      await replacement.lookup(ROOT_CALLER, replacement.rootInode, enc.encode("b")),
    ).toBeUndefined()

    await engine.unmount(mounted.id)
    expect(await readText(engine, "/out/a")).toBe("orig-a")
    expect(await readText(engine, "/out/b")).toBe("orig-b")
  } finally {
    await root.close()
  }
})

test("diskfs host and conditional writes fail EXDEV and abort stages when mount swaps on re-entry", async () => {
  const { engine, driver, root, disk } = await openDiskfsBackend()
  const replacement = new TmpfsDriver({ rootMode: 0o777 })
  try {
    await root.mkdir("out")
    await root.chmod("out", 0o777)
    await seedFile(engine, "/out/file", "before")

    const gate = disk.holdRoot()
    const save = driver.sync(0n)
    await gate.entered.promise

    const ordinary = observe(hostWrite(engine, "/out/file", enc.encode("after"), { durable: true }))
    const conditional = observe(
      replaceWholeFileIfMatches(
        engine,
        "/out/file",
        enc.encode("cond-after"),
        true,
        enc.encode("before"),
        undefined,
        undefined,
      ),
    )
    await drain()
    expect(ordinary.done()).toBe(false)
    expect(conditional.done()).toBe(false)

    const mounted = await engine.mount({ at: "/out", driver: replacement })
    gate.release.resolve()
    await save

    await expect(ordinary.work).rejects.toMatchObject({ errno: Errno.EXDEV })
    await expect(conditional.work).rejects.toMatchObject({ errno: Errno.EXDEV })
    expect(diskInternals(driver).activeStages.size).toBe(0)

    await engine.unmount(mounted.id)
    expect(await readText(engine, "/out/file")).toBe("before")
  } finally {
    disk.resume()
    await root.close()
  }
})

test.each(BACKENDS)(
  "trailing-slash errors preserve EISDIR for ordinary write and EAGAIN for conditional write (%s)",
  async (kind) => {
    const { engine, root } = await openBackend(kind)
    try {
      await root.mkdir("out")
      await root.chmod("out", 0o777)
      await seedFile(engine, "/out/file", "data")
      await root.symlink("/out/file/", "out/slashed-link")

      await expect(hostWrite(engine, "/out/file/", enc.encode("x"))).rejects.toMatchObject({
        errno: Errno.EISDIR,
      })
      await expect(hostWrite(engine, "/out/slashed-link", enc.encode("x"))).rejects.toMatchObject({
        errno: Errno.EISDIR,
      })

      await expect(
        replaceWholeFileIfMatches(
          engine,
          "/out/file/",
          enc.encode("x"),
          false,
          enc.encode("data"),
          undefined,
          undefined,
        ),
      ).rejects.toMatchObject({ errno: Errno.EAGAIN })
    } finally {
      await root.close()
    }
  },
)

test.each(BACKENDS)(
  "queued ordinary write following a cross-mount trailing-slash rename fails EISDIR before EXDEV (%s)",
  async (kind) => {
    const { engine, root } = await openBackend(kind)
    const other = new TmpfsDriver({ rootMode: 0o777 })
    try {
      await root.mkdir("out")
      await root.chmod("out", 0o777)
      await seedFile(engine, "/out/file", "before")
      await root.symlink("/out/file", "out/link")
      const otherMount = await engine.mount({ at: "/other", driver: other, createMountPoint: true })
      await root.symlink("/other/target/", "out/slashed-cross")

      const holdEntered = Promise.withResolvers<void>()
      const holdRelease = Promise.withResolvers<void>()
      const holder = engine.runPathPublish(
        encodeBytePath("/out/file"),
        { caller: ROOT_CALLER, followFinalSymlink: false, requireParentWrite: false },
        async () => {
          holdEntered.resolve()
          await holdRelease.promise
        },
      )
      await holdEntered.promise

      // Queue rename replacing /out/link with the cross-mount trailing-slash symlink ahead of write.
      const swap = observe(root.rename("out/slashed-cross", "out/link"))
      const write = observe(hostWrite(engine, "/out/link", enc.encode("after")))
      await drain()
      expect(swap.done()).toBe(false)
      expect(write.done()).toBe(false)

      holdRelease.resolve()
      await holder
      await swap.work

      await expect(write.work).rejects.toMatchObject({ errno: Errno.EISDIR })
      expect(await readText(engine, "/out/file")).toBe("before")
      expect(await other.lookup(ROOT_CALLER, other.rootInode, enc.encode("target"))).toBeUndefined()
      await engine.unmount(otherMount.id)
    } finally {
      await root.close()
    }
  },
)

test.each(BACKENDS)(
  "conditional write enforces followFinalSymlink:false, mapConditionalResolveError, and ESTALE->EAGAIN (%s)",
  async (kind) => {
    const { engine, driver, root } = await openBackend(kind)
    try {
      await root.mkdir("out")
      await root.chmod("out", 0o777)
      await seedFile(engine, "/out/target", "match")
      await root.symlink("/out/target", "out/link")

      // followFinalSymlink: false refuses replacing through a symlink with EAGAIN.
      await expect(
        replaceWholeFileIfMatches(
          engine,
          "/out/link",
          enc.encode("replaced"),
          false,
          enc.encode("match"),
          undefined,
          undefined,
        ),
      ).rejects.toMatchObject({ errno: Errno.EAGAIN })
      expect(await readText(engine, "/out/target")).toBe("match")
      expect(dec.decode(await root.readlink("out/link"))).toBe("/out/target")

      // mapConditionalResolveError maps ENOENT, ENOTDIR, and directory targets to EAGAIN.
      await expect(
        replaceWholeFileIfMatches(
          engine,
          "/missing-dir/file",
          enc.encode("x"),
          false,
          enc.encode("match"),
          undefined,
          undefined,
        ),
      ).rejects.toMatchObject({ errno: Errno.EAGAIN })
      await expect(
        replaceWholeFileIfMatches(
          engine,
          "/out/target/child",
          enc.encode("x"),
          false,
          enc.encode("match"),
          undefined,
          undefined,
        ),
      ).rejects.toMatchObject({ errno: Errno.EAGAIN })
      await expect(
        replaceWholeFileIfMatches(
          engine,
          "/out",
          enc.encode("x"),
          false,
          enc.encode("match"),
          undefined,
          undefined,
        ),
      ).rejects.toMatchObject({ errno: Errno.EAGAIN })

      // ESTALE from driver replace maps to EAGAIN and leaves no leaked stage on diskfs.
      injectNextStaleReplace(driver, false)
      await expect(
        replaceWholeFileIfMatches(
          engine,
          "/out/target",
          enc.encode("replaced"),
          false,
          enc.encode("match"),
          undefined,
          undefined,
        ),
      ).rejects.toMatchObject({ errno: Errno.EAGAIN })
      expect(await readText(engine, "/out/target")).toBe("match")

      if (driver instanceof DiskfsDriver) {
        injectNextStaleReplace(driver, true)
        await expect(
          replaceWholeFileIfMatches(
            engine,
            "/out/target",
            new Uint8Array(STAGE_SPILL_BYTES).fill(0x55),
            false,
            enc.encode("match"),
            undefined,
            undefined,
          ),
        ).rejects.toMatchObject({ errno: Errno.EAGAIN })
        expect(await readText(engine, "/out/target")).toBe("match")
        expect(diskInternals(driver).activeStages.size).toBe(0)
      }
    } finally {
      await root.close()
    }
  },
)

test("unsupported non-DiskFS/non-TmpFS host mount uses writeInPlace and rejectConditionalUnsupported", async () => {
  const engine = new VfsEngine()
  const rootTmp = new TmpfsDriver({ rootMode: 0o777 })
  const custom = new DelegatingHostDriver()
  await engine.mount({ at: "/", driver: rootTmp })
  await engine.mount({ at: "/custom", driver: custom, createMountPoint: true })

  const created = await hostWrite(engine, "/custom/file.txt", enc.encode("hello-host"))
  expect(created).toEqual({ durable: false })
  expect(await readText(engine, "/custom/file.txt")).toBe("hello-host")

  await expect(
    hostWrite(engine, "/custom/file.txt", enc.encode("dup"), { exclusive: true }),
  ).rejects.toMatchObject({ errno: Errno.EEXIST })
  await expect(
    hostWrite(engine, "/custom/file.txt", enc.encode("dur"), { durable: true }),
  ).rejects.toMatchObject({ errno: Errno.ENOTSUP })

  await hostWrite(engine, "/custom/file.txt", enc.encode("updated-host"))
  expect(await readText(engine, "/custom/file.txt")).toBe("updated-host")

  await expect(
    replaceWholeFileIfMatches(
      engine,
      "/custom/file.txt",
      enc.encode("cond"),
      false,
      enc.encode("updated-host"),
      undefined,
      undefined,
    ),
  ).rejects.toMatchObject({ errno: Errno.EAGAIN })
  expect(await readText(engine, "/custom/file.txt")).toBe("updated-host")

  await expect(
    replaceWholeFileIfMatches(
      engine,
      "/custom/file.txt",
      enc.encode("cond"),
      true,
      enc.encode("updated-host"),
      undefined,
      undefined,
    ),
  ).rejects.toMatchObject({ errno: Errno.ENOTSUP })
})

test("visible diskfs host and conditional writes propagate writePressure while durable and tmpfs omit it", async () => {
  const diskEnv = await openBackend("diskfs")
  const tmpEnv = await openBackend("tmpfs")
  try {
    await diskEnv.root.mkdir("out")
    await diskEnv.root.chmod("out", 0o777)
    const diskPressures: (AcceptedWritePressure | undefined)[] = []
    const stopDisk = diskEnv.engine.onDriverChange((_driver, _free, pressure) => {
      diskPressures.push(pressure)
    })

    await hostWrite(diskEnv.engine, "/out/a", enc.encode("v1"), { durable: false })
    await replaceWholeFileIfMatches(
      diskEnv.engine,
      "/out/a",
      enc.encode("v2"),
      false,
      enc.encode("v1"),
      undefined,
      undefined,
    )
    await hostWrite(diskEnv.engine, "/out/a", enc.encode("v3"), { durable: true })
    await replaceWholeFileIfMatches(
      diskEnv.engine,
      "/out/a",
      enc.encode("v4"),
      true,
      enc.encode("v3"),
      undefined,
      undefined,
    )
    stopDisk()

    expect(diskPressures).toHaveLength(4)
    expect(diskPressures[0]?.unfrozenBlocks).toBeGreaterThan(0)
    expect(diskPressures[1]?.unfrozenBlocks).toBeGreaterThan(0)
    expect(diskPressures[2]).toBeUndefined()
    expect(diskPressures[3]).toBeUndefined()

    await tmpEnv.root.mkdir("out")
    await tmpEnv.root.chmod("out", 0o777)
    const tmpPressures: (AcceptedWritePressure | undefined)[] = []
    const stopTmp = tmpEnv.engine.onDriverChange((_driver, _free, pressure) => {
      tmpPressures.push(pressure)
    })
    await hostWrite(tmpEnv.engine, "/out/a", enc.encode("t1"))
    await replaceWholeFileIfMatches(
      tmpEnv.engine,
      "/out/a",
      enc.encode("t2"),
      false,
      enc.encode("t1"),
      undefined,
      undefined,
    )
    stopTmp()
    expect(tmpPressures).toEqual([undefined, undefined])
  } finally {
    await diskEnv.root.close()
    await tmpEnv.root.close()
  }
})

test("runCompleteFilePublish rejects durable:true on TmpfsDriver with ENOTSUP", async () => {
  const { engine, driver, root } = await openTmpfsBackend()
  try {
    await expect(
      runCompleteFilePublish({
        driver,
        bytes: enc.encode("x"),
        durable: true,
        enterPublish: (run) =>
          engine.runPathPublish(
            encodeBytePath("/x"),
            { caller: ROOT_CALLER, followFinalSymlink: false, requireParentWrite: false },
            run,
          ),
        prepare: () => ({ kind: CompleteFilePublishKind.REPLACE_FILE }),
        onPublished: () => undefined,
      }),
    ).rejects.toMatchObject({ errno: Errno.ENOTSUP })
  } finally {
    await root.close()
  }
})

test.each([
  { label: "writeWholeFile", mode: "ordinary" as const, expectedErrno: Errno.EEXIST },
  { label: "replaceWholeFileIfMatches", mode: "conditional" as const, expectedErrno: Errno.EAGAIN },
])(
  "injected abortFileStage failure via staged-publish preserves primary error, releases activeStages, skips cleanup commit, and sweeps on reopen ($label)",
  async ({ mode, expectedErrno }) => {
    const disk = new StageReadFaultDisk()
    const engine = new VfsEngine()
    const driver = await DiskfsDriver.open(disk, {
      formatIfEmpty: true,
      volumeId: `abort-${mode}`,
      rootMode: 0o777,
    })
    await engine.mount({ at: "/", driver })
    const root = await engine.openRoot("/", {}, ROOT_CALLER)

    try {
      await root.mkdir("out")
      await root.chmod("out", 0o777)
      await hostWrite(engine, "/out/taken", enc.encode("original"), { durable: true })
      await root.mkdir("unrelated-dirty")

      const pubsBefore = disk.publishCount
      const origAbort = driver.abortFileStage.bind(driver)
      let abortCalls = 0
      driver.abortFileStage = (stage) => {
        abortCalls++
        diskInternals(driver).btree.clearCache()
        diskInternals(driver).dataCache.clear()
        disk.failReadPbn = diskInternals(driver).roots.stages.pbn
        return origAbort(stage)
      }

      const payload = new Uint8Array(STAGE_SPILL_BYTES).fill(0xab)
      const failingOp =
        mode === "ordinary"
          ? hostWrite(engine, "/out/taken", payload, { exclusive: true, durable: false })
          : replaceWholeFileIfMatches(
              engine,
              "/out/taken",
              payload,
              false,
              enc.encode("wrong-expected"),
              undefined,
              undefined,
            )

      await expect(failingOp).rejects.toMatchObject({ errno: expectedErrno })
      expect(abortCalls).toBe(1)
      expect(disk.failReadPbn).toBeUndefined()
      expect(driver.isFaulted).toBe(false)
      expect(diskInternals(driver).activeStages.size).toBe(0)
      expect(diskInternals(driver).persistedStageCount).toBe(1)
      expect(disk.publishCount).toBe(pubsBefore)
      expect(await readText(engine, "/out/taken")).toBe("original")

      // Subsequent writes succeed and reopening after sync sweeps the abandoned stage.
      await hostWrite(engine, "/out/after", enc.encode("still-healthy"), { durable: false })
      await root.sync()

      const reopenedDriver = await DiskfsDriver.open(disk.cloneAfterCrash(), {
        formatIfEmpty: false,
        volumeId: `abort-${mode}`,
      })
      const reopenedEngine = new VfsEngine()
      await reopenedEngine.mount({ at: "/", driver: reopenedDriver })
      expect(diskInternals(reopenedDriver).persistedStageCount).toBe(0)
      expect(diskInternals(reopenedDriver).roots.stages.pbn).toBe(NULL_PBN)
      expect(await readText(reopenedEngine, "/out/after")).toBe("still-healthy")
      const reopenedRoot = await reopenedEngine.openRoot("/", {}, ROOT_CALLER)
      try {
        expect((await reopenedRoot.stat("unrelated-dirty")).kind).toBe("directory")
      } finally {
        await reopenedRoot.close()
      }
    } finally {
      await root.close()
    }
  },
)

test("durable DiskFS host create, overwrite, and conditional replace snapshot SharedArrayBuffer views before hashing", async () => {
  const disk = new PublicationDisk()
  const driver = await DiskfsDriver.open(disk, {
    formatIfEmpty: true,
    autoGc: false,
    volumeId: "diskfs:shared-host-snapshot",
  })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/", {}, ROOT_CALLER)

  const sendSharedView = async (
    byte: number,
  ): Promise<{ sender: Uint8Array; received: Uint8Array }> => {
    const sab = new SharedArrayBuffer(64 * 1024)
    const sender = new Uint8Array(sab)
    sender.fill(byte)
    const channel = new MessageChannel()
    try {
      const received = await new Promise<Uint8Array>((resolve) => {
        channel.port2.onmessage = (event: MessageEvent<Uint8Array>) => resolve(event.data)
        channel.port1.postMessage(sender)
      })
      return { sender, received }
    } finally {
      channel.port1.close()
      channel.port2.close()
    }
  }

  const verifyBytesAndDigest = async (name: string, expectedFill: number) => {
    const path = `/out/${name}`
    const stored = await readWholeFile(engine, path)
    expect(stored.byteLength).toBe(64 * 1024)
    expect(stored.every((b) => b === expectedFill)).toBe(true)
    const digestBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", stored.slice().buffer))
    const expectedDigest = Array.from(digestBytes, (b) => b.toString(16).padStart(2, "0")).join("")
    const outEntry = await driver.lookup(ROOT_CALLER, driver.rootInode, enc.encode("out"))
    expect(outEntry).toBeDefined()
    const found = await driver.lookup(ROOT_CALLER, outEntry!.inode.ino, encodeBytePath(name))
    expect(found).toBeDefined()
    const rev = await driver.captureRevision(ROOT_CALLER, found!.inode.ino)
    try {
      expect(rev.verifiedDigest).toBe(expectedDigest)
    } finally {
      driver.releaseRevision(rev)
    }
  }

  try {
    await root.mkdir("out")
    await root.chmod("out", 0o777)

    // 1. Durable creation via writeWholeFile: mutate sender right after call entry (before publish completes).
    const createBuf = await sendSharedView(0x01)
    const createOp = hostWrite(engine, "/out/shared.bin", createBuf.received, { durable: true })
    createBuf.sender.fill(0x02)
    await createOp
    await verifyBytesAndDigest("shared.bin", 0x01)

    // 2. Durable creation via writeWholeFile: mutate sender during publication (after hashing begins).
    const createMidBuf = await sendSharedView(0x11)
    const createMidOp = hostWrite(engine, "/out/shared-mid.bin", createMidBuf.received, {
      durable: true,
    })
    await Promise.resolve()
    createMidBuf.sender.fill(0x12)
    await createMidOp
    await verifyBytesAndDigest("shared-mid.bin", 0x11)

    // 3. Durable overwrite via writeWholeFile: mutate sender immediately after call entry.
    const overwriteBuf = await sendSharedView(0x03)
    const overwriteOp = hostWrite(engine, "/out/shared.bin", overwriteBuf.received, {
      durable: true,
    })
    overwriteBuf.sender.fill(0x04)
    await overwriteOp
    await verifyBytesAndDigest("shared.bin", 0x03)

    // 4. Durable conditional replace via replaceWholeFileIfMatches: mutate both payload and expected.
    const condPayload = await sendSharedView(0x05)
    const condExpected = await sendSharedView(0x03)
    const condOp = replaceWholeFileIfMatches(
      engine,
      "/out/shared.bin",
      condPayload.received,
      true,
      condExpected.received,
      undefined,
      undefined,
    )
    condPayload.sender.fill(0x06)
    condExpected.sender.fill(0x07)
    await condOp
    await verifyBytesAndDigest("shared.bin", 0x05)
  } finally {
    disk.resume()
    await root.close()
    await driver.release()
  }
})
