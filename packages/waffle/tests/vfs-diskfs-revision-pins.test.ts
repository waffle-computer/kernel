import { describe, expect, test } from "bun:test"
import { NodeKinds } from "../core/node-kinds.js"
import { BLOCK_SIZE, Errno, ROOT_CALLER, VfsEngine, VfsErrnoError } from "../vfs/index.js"
import { MutationKind, type CallerContext, type ContentRoot } from "../vfs/types.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import type { CowBTree } from "../vfs/diskfs/btree.js"
import { BLOCKS_PER_EXTENT, copyBytes, type PhysicalRef } from "../vfs/diskfs/format.js"
import { PendingBlockStore, type DiskRevisions } from "../vfs/diskfs/revision-pins.js"

/** What the tree's two lending APIs hand out, taken from their signatures. */
type LentRaw = NonNullable<Awaited<ReturnType<CowBTree["getRaw"]>>>
type LentEntry = NonNullable<Parameters<Parameters<CowBTree["visitAllNodes"]>[1]>[1]>[number]

const ctx: CallerContext = { contextKey: 1, uid: 0, gid: 0, umask: 0o022 }

/** The driver and tree state these tests observe; none of it is public API. */
interface DriverInternals {
  readonly btree: CowBTree
  readonly revisions: DiskRevisions
  readonly pendingBlocks: PendingBlockStore
  readonly roots: { readonly fileBlocks: PhysicalRef }
}

interface CachedNode {
  readonly incarnation: bigint
  readonly node: object
}

function internals(driver: DiskfsDriver): DriverInternals {
  return driver as unknown as DriverInternals
}

function cachedNode(tree: CowBTree, pbn: bigint): CachedNode | undefined {
  return (tree as unknown as { cache: Map<bigint, CachedNode> }).cache.get(pbn)
}

function page(fill: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(BLOCK_SIZE).fill(fill)
}

async function mount() {
  const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), { formatIfEmpty: true })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  return { driver, root }
}

type Root = Awaited<ReturnType<typeof mount>>["root"]

async function overwrite(root: Root, name: string, bytes: Uint8Array): Promise<void> {
  const fd = await root.open(name, { access: "write", create: true })
  await fd.write(bytes)
  await fd.close()
}

async function readPinnedPage(driver: DiskfsDriver, revision: ContentRoot): Promise<Uint8Array> {
  const [bytes] = await driver.readPages(revision, 0n, 1)
  return bytes!
}

/** Captures a pin and reads through it, so its tree borrows the live tree's cached nodes. */
async function pinAndRead(driver: DiskfsDriver, ino: bigint) {
  const revision = await driver.captureRevision(ctx, ino)
  const first = await readPinnedPage(driver, revision)
  const pinned = internals(driver).revisions.pinned.get(revision.revisionToken)!
  return { revision, first, pinned }
}

describe("diskfs revision pins borrow decoded nodes from the live tree", () => {
  test("a borrowed node is never rewritten in place while pinned, and reuse resumes on release", async () => {
    const { driver, root } = await mount()
    const live = internals(driver)
    await overwrite(root, "f.bin", page(0xa1))
    // A second write in the same epoch reuses the pending leaf in place: no pin exists yet.
    const before = live.roots.fileBlocks.pbn
    await overwrite(root, "f.bin", page(0xa2))
    expect(live.roots.fileBlocks.pbn).toBe(before)

    const { ino } = await root.stat("f.bin")
    const { revision, first, pinned } = await pinAndRead(driver, ino)
    expect(first).toEqual(page(0xa2))
    const leafPbn = pinned.fileBlocksRoot.pbn
    const pinnedTree = pinned.btree!
    expect(pinnedTree).toBeDefined()
    const borrowed = cachedNode(pinnedTree, leafPbn)!
    expect(borrowed.node).toBe(cachedNode(live.btree, leafPbn)!.node)
    const frozenCopy = structuredClone(borrowed.node)

    await overwrite(root, "f.bin", page(0xb0))
    // The guard: while a pin lends nodes, the live tree copies on write instead of reusing the page.
    expect(live.roots.fileBlocks.pbn).not.toBe(leafPbn)
    expect(cachedNode(pinnedTree, leafPbn)!.node).toBe(borrowed.node)
    expect(borrowed.node).toEqual(frozenCopy)
    expect(await readPinnedPage(driver, revision)).toEqual(page(0xa2))
    expect((await root.readFile("f.bin")).bytes).toEqual(page(0xb0))

    driver.releaseRevision(revision)
    expect(live.revisions.pinned.size).toBe(0)
    const afterRelease = live.roots.fileBlocks.pbn
    await overwrite(root, "f.bin", page(0xc0))
    expect(live.roots.fileBlocks.pbn).toBe(afterRelease)
    expect((await root.readFile("f.bin")).bytes).toEqual(page(0xc0))
  })

  test("in-place reuse stays barred until the last of several pins releases", async () => {
    const { driver, root } = await mount()
    const live = internals(driver)
    await overwrite(root, "f.bin", page(1))
    const { ino } = await root.stat("f.bin")
    const a = await pinAndRead(driver, ino)
    const b = await pinAndRead(driver, ino)

    driver.releaseRevision(a.revision)
    const withB = live.roots.fileBlocks.pbn
    await overwrite(root, "f.bin", page(2))
    expect(live.roots.fileBlocks.pbn).not.toBe(withB)
    expect(await readPinnedPage(driver, b.revision)).toEqual(page(1))

    driver.releaseRevision(b.revision)
    const released = live.roots.fileBlocks.pbn
    await overwrite(root, "f.bin", page(3))
    expect(live.roots.fileBlocks.pbn).toBe(released)
  })

  test("a released pin cannot be read and leaves no borrow behind", async () => {
    const { driver, root } = await mount()
    await overwrite(root, "f.bin", page(7))
    const { ino } = await root.stat("f.bin")
    const { revision } = await pinAndRead(driver, ino)
    driver.releaseRevision(revision)
    driver.releaseRevision(revision)
    expect(internals(driver).revisions.pinned.size).toBe(0)
    await expect(driver.readPages(revision, 0n, 1)).rejects.toMatchObject({ errno: Errno.ESTALE })
  })

  test("teardown drops every pin and its borrowed nodes", async () => {
    const { driver, root } = await mount()
    const live = internals(driver)
    await overwrite(root, "f.bin", page(9))
    const { ino } = await root.stat("f.bin")
    const a = await pinAndRead(driver, ino)
    await pinAndRead(driver, ino)
    expect(live.revisions.pinned.size).toBe(2)

    await driver.release()
    expect(live.revisions.pinned.size).toBe(0)
    expect(cachedNode(live.btree, a.pinned.fileBlocksRoot.pbn)).toBeUndefined()
    const read = driver.readPages(a.revision, 0n, 1)
    await expect(read).rejects.toBeInstanceOf(VfsErrnoError)
  })

  test("the tree lends cached entry bytes only as read-only bytes", async () => {
    // Type-level: `tsc -p tsconfig.tooling.json` fails if any write or writable alias typechecks.
    const rejectsAliases = (raw: LentRaw, entry: LentEntry): number => {
      // @ts-expect-error getRaw bytes have no index writes
      raw[0] = 1
      // @ts-expect-error getRaw bytes have no mutators
      raw.fill(0)
      // @ts-expect-error getRaw bytes keep their buffer inside the tree
      new DataView(raw.buffer).setUint8(0, 1)
      // @ts-expect-error getRaw bytes have no callbacks that would hand out the backing array
      raw.forEach((_byte: number, _index: number, array: Uint8Array) => array.fill(0))
      // @ts-expect-error getRaw bytes have no slice; Buffer.slice would alias the cache
      raw.slice()
      // @ts-expect-error visitAllNodes entry bytes have no index writes
      entry.value[0] = 1
      // @ts-expect-error visitAllNodes entry bytes keep their buffer inside the tree
      new DataView(entry.value.buffer).setUint8(0, 1)
      // @ts-expect-error visitAllNodes entry bytes have no callbacks that hand out the backing array
      entry.key.forEach((_byte: number, _index: number, array: Uint8Array) => array.fill(0))
      return raw[0]! + entry.key.byteLength
    }
    const { driver, root } = await mount()
    await overwrite(root, "f.bin", page(5))
    const live = internals(driver)
    const before: number[][] = []
    await live.btree.visitAllNodes(live.roots.fileBlocks, (_ref, entries) => {
      for (const entry of entries ?? []) {
        before.push(Array.from(copyBytes(entry.value)))
        copyBytes(entry.value).fill(0xff)
      }
    })
    const after: number[][] = []
    await live.btree.visitAllNodes(live.roots.fileBlocks, (_ref, entries) => {
      for (const entry of entries ?? []) after.push(Array.from(copyBytes(entry.value)))
    })
    expect(before.length).toBeGreaterThan(0)
    expect(after).toEqual(before)
    expect(typeof rejectsAliases).toBe("function")
  })

  test("copyBytes owns its result even when the cached bytes are a Node Buffer", () => {
    // Disk adapters may hand blocks back as Buffers, whose slice() is a view, not a copy.
    const cached = Buffer.from([1, 2, 3, 4])
    const copy = copyBytes(cached)
    copy.fill(0xff)
    expect(Array.from(cached)).toEqual([1, 2, 3, 4])
    expect(Object.getPrototypeOf(copy)).toBe(Uint8Array.prototype)
    const range = copyBytes(cached, 1, 3)
    range.fill(0xee)
    expect(Array.from(cached)).toEqual([1, 2, 3, 4])
    expect(range.byteLength).toBe(2)
  })
})

class HookedMemoryDisk extends FaultingMemoryDisk {
  onProvisionExtent?: (extentId: number) => Promise<void>
  onPublishRoot?: (expectedSeq: bigint, slot: 0 | 1, slotBytes: Uint8Array) => Promise<void>

  override async provisionExtent(extentId: number): Promise<void> {
    if (this.onProvisionExtent) await this.onProvisionExtent(extentId)
    return super.provisionExtent(extentId)
  }

  override publishRoot(expectedSeq: bigint, slot: 0 | 1, slotBytes: Uint8Array): Promise<void> {
    if (this.onPublishRoot) return this.onPublishRoot(expectedSeq, slot, slotBytes)
    return super.publishRoot(expectedSeq, slot, slotBytes)
  }
}

describe("diskfs copy-on-write pending-block snapshots", () => {
  test("concurrent readers share one pendingBlocks map and fork only when mutated while pinned", async () => {
    const { driver, root } = await mount()
    const live = internals(driver)
    try {
      await overwrite(root, "a.bin", page(0x11))
      await overwrite(root, "b.bin", page(0x22))
      const inoA = (await root.stat("a.bin")).ino
      const inoB = (await root.stat("b.bin")).ino

      const initialPending = live.pendingBlocks.currentSnapshot
      expect(initialPending.size).toBeGreaterThan(0)
      const initialKeys = Array.from(initialPending.keys())

      const revA1 = await driver.captureRevision(ctx, inoA)
      const revA2 = await driver.captureRevision(ctx, inoA)
      const revB1 = await driver.captureRevision(ctx, inoB)
      const pinA1 = live.revisions.pinned.get(revA1.revisionToken)!
      const pinA2 = live.revisions.pinned.get(revA2.revisionToken)!
      const pinB1 = live.revisions.pinned.get(revB1.revisionToken)!

      // All three concurrent pins borrow the exact live map with zero cloning.
      expect(pinA1.pinnedPending).toBe(initialPending)
      expect(pinA2.pinnedPending).toBe(initialPending)
      expect(pinB1.pinnedPending).toBe(initialPending)
      expect(live.pendingBlocks.activePinCount).toBe(3)

      // Mutating while pins are active forks pendingBlocks and leaves the shared snapshot frozen.
      await overwrite(root, "a.bin", page(0x33))
      expect(live.pendingBlocks.currentSnapshot).not.toBe(initialPending)
      expect(live.pendingBlocks.activePinCount).toBe(0)
      expect(Array.from(initialPending.keys())).toEqual(initialKeys)

      // Active pins still observe pre-mutation bytes; live file sees new bytes.
      expect(await readPinnedPage(driver, revA1)).toEqual(page(0x11))
      expect(await readPinnedPage(driver, revA2)).toEqual(page(0x11))
      expect(await readPinnedPage(driver, revB1)).toEqual(page(0x22))
      expect((await root.readFile("a.bin")).bytes).toEqual(page(0x33))

      // Syncing does not disturb the older shared snapshot.
      await driver.sync(0n)
      expect(live.pendingBlocks.size).toBe(0)
      expect(Array.from(initialPending.keys())).toEqual(initialKeys)
      expect(await readPinnedPage(driver, revA1)).toEqual(page(0x11))
      expect(await readPinnedPage(driver, revB1)).toEqual(page(0x22))

      // Releasing pins from an older map does not underflow activePinCount on the new map.
      driver.releaseRevision(revA1)
      driver.releaseRevision(revA2)
      driver.releaseRevision(revB1)
      expect(live.pendingBlocks.activePinCount).toBe(0)
      expect(live.revisions.blockBacked).toBe(false)
    } finally {
      await driver.release()
    }
  })

  test("sequential capture-and-release before a write mutates pendingBlocks in place without forking", async () => {
    const { driver, root } = await mount()
    const live = internals(driver)
    try {
      await overwrite(root, "f.bin", page(0x41))
      const { ino } = await root.stat("f.bin")
      const mapBefore = live.pendingBlocks.currentSnapshot

      const rev = await driver.captureRevision(ctx, ino)
      expect(live.pendingBlocks.activePinCount).toBe(1)
      expect(await readPinnedPage(driver, rev)).toEqual(page(0x41))
      driver.releaseRevision(rev)
      expect(live.pendingBlocks.activePinCount).toBe(0)

      // No active pin references mapBefore, so the next write reuses it in place.
      await overwrite(root, "f.bin", page(0x42))
      expect(live.pendingBlocks.currentSnapshot).toBe(mapBefore)
      expect((await root.readFile("f.bin")).bytes).toEqual(page(0x42))
    } finally {
      await driver.release()
    }
  })

  test("failed mutation rollback preserves active pinned snapshot and cleanly restores live state", async () => {
    const disk = new HookedMemoryDisk()
    let failProvision = false
    disk.onProvisionExtent = async (extentId) => {
      if (failProvision && extentId > 1) {
        throw new VfsErrnoError(Errno.ENOSPC, "injected extent provision failure")
      }
    }
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
    const live = internals(driver)
    try {
      const created = await driver.apply(ROOT_CALLER, {
        kind: MutationKind.CREATE,
        parent: driver.rootInode,
        name: new TextEncoder().encode("keep.bin"),
        nodeKind: NodeKinds.FILE,
        mode: 0o644,
        uid: 0,
        gid: 0,
        exclusive: true,
      })
      const ino = created.inode!.ino
      const origBytes = page(0x5a)
      await driver.apply(ROOT_CALLER, {
        kind: MutationKind.WRITE,
        inode: ino,
        offset: 0n,
        bytes: origBytes,
        append: false,
      })

      const rev = await driver.captureRevision(ROOT_CALLER, ino)
      const pinned = live.revisions.pinned.get(rev.revisionToken)!
      const sharedMap = pinned.pinnedPending
      const snapSize = sharedMap.size
      const snapKeys = Array.from(sharedMap.keys())

      // A failing write allocates blocks (triggering CoW fork) and then fails extent provisioning.
      failProvision = true
      const doomed = new Uint8Array((BLOCKS_PER_EXTENT + 2) * BLOCK_SIZE).fill(0xee)
      await expect(
        driver.apply(ROOT_CALLER, {
          kind: MutationKind.WRITE,
          inode: ino,
          offset: 0n,
          bytes: doomed,
          append: false,
        }),
      ).rejects.toBeInstanceOf(VfsErrnoError)
      failProvision = false

      // Pinned snapshot was never mutated; live state rolled back cleanly to origBytes.
      expect(sharedMap.size).toBe(snapSize)
      expect(Array.from(sharedMap.keys())).toEqual(snapKeys)
      expect(live.pendingBlocks.currentSnapshot).not.toBe(sharedMap)
      expect(await readPinnedPage(driver, rev)).toEqual(origBytes)

      const liveOut = new Uint8Array(BLOCK_SIZE)
      expect(await driver.readRange(ROOT_CALLER, ino, 0n, liveOut)).toBe(BLOCK_SIZE)
      expect(liveOut).toEqual(origBytes)

      // Subsequent overwrite succeeds while the old revision still returns origBytes.
      const updated = page(0x6b)
      await driver.apply(ROOT_CALLER, {
        kind: MutationKind.WRITE,
        inode: ino,
        offset: 0n,
        bytes: updated,
        append: false,
      })
      expect(await readPinnedPage(driver, rev)).toEqual(origBytes)
      expect(await driver.readRange(ROOT_CALLER, ino, 0n, liveOut)).toBe(BLOCK_SIZE)
      expect(liveOut).toEqual(updated)
      driver.releaseRevision(rev)
    } finally {
      await driver.release()
    }
  })

  test("pipelined sync landBarrier and barrier-fault rollback never mutate a shared pinned snapshot", async () => {
    const disk = new HookedMemoryDisk()
    let holdPublish = false
    let publishEntered = Promise.withResolvers<void>()
    let publishGate = Promise.withResolvers<void>()
    const resetBarrierGate = () => {
      publishEntered = Promise.withResolvers<void>()
      publishGate = Promise.withResolvers<void>()
    }

    disk.onPublishRoot = async (seq, slot, bytes) => {
      if (!holdPublish) return FaultingMemoryDisk.prototype.publishRoot.call(disk, seq, slot, bytes)
      holdPublish = false
      publishEntered.resolve()
      await publishGate.promise
      return FaultingMemoryDisk.prototype.publishRoot.call(disk, seq, slot, bytes)
    }
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver })
    const root = await engine.openRoot("/")
    const live = internals(driver)
    try {
      // Case 1: pin captured while a sync barrier is in flight survives landBarrier eviction.
      await overwrite(root, "piped.bin", page(0x71))
      const { ino } = await root.stat("piped.bin")
      holdPublish = true
      const sync1 = driver.sync(0n)
      await publishEntered.promise

      const revInFlight = await driver.captureRevision(ctx, ino)
      const pinnedInFlight = live.revisions.pinned.get(revInFlight.revisionToken)!
      const sharedInFlight = pinnedInFlight.pinnedPending
      const inFlightKeys = Array.from(sharedInFlight.keys())
      expect(inFlightKeys.length).toBeGreaterThan(0)
      expect(sharedInFlight).toBe(live.pendingBlocks.currentSnapshot)

      publishGate.resolve()
      await sync1

      expect(live.pendingBlocks.currentSnapshot).not.toBe(sharedInFlight)
      expect(live.pendingBlocks.size).toBe(0)
      expect(Array.from(sharedInFlight.keys())).toEqual(inFlightKeys)
      expect(await readPinnedPage(driver, revInFlight)).toEqual(page(0x71))
      driver.releaseRevision(revInFlight)

      // Case 2: pin captured while a sync barrier is in flight survives barrier failure rollback.
      resetBarrierGate()
      await overwrite(root, "piped.bin", page(0x72))
      holdPublish = true
      const sync2 = driver.sync(0n)
      const sync2Err = sync2.then(
        () => undefined,
        (err: unknown) => err,
      )
      await publishEntered.promise

      const revFault = await driver.captureRevision(ctx, ino)
      const sharedFault = live.revisions.pinned.get(revFault.revisionToken)!.pinnedPending
      const faultKeys = Array.from(sharedFault.keys())
      expect(sharedFault).toBe(live.pendingBlocks.currentSnapshot)

      publishGate.reject(new VfsErrnoError(Errno.EIO, "injected barrier fault"))
      expect(await sync2Err).toBeInstanceOf(VfsErrnoError)
      // Trigger fault rollback on next sync attempt.
      await expect(driver.sync(0n)).rejects.toBeInstanceOf(VfsErrnoError)

      expect(live.pendingBlocks.currentSnapshot).not.toBe(sharedFault)
      expect(live.pendingBlocks.size).toBe(0)
      expect(Array.from(sharedFault.keys())).toEqual(faultKeys)
      expect(await readPinnedPage(driver, revFault)).toEqual(page(0x72))
      driver.releaseRevision(revFault)
    } finally {
      publishGate.reject(new VfsErrnoError(Errno.EIO, "cleanup"))
      await root.close()
      await driver.release().catch(() => undefined)
    }
  })

  test("stage spill flushPendingBlocksToDiskOnly forks shared pendingBlocks without mutating active pins", async () => {
    const { driver, root } = await mount()
    const live = internals(driver)
    try {
      await overwrite(root, "pinned.bin", page(0x88))
      const { ino } = await root.stat("pinned.bin")
      const rev = await driver.captureRevision(ctx, ino)
      const sharedMap = live.revisions.pinned.get(rev.revisionToken)!.pinnedPending
      const keysBefore = Array.from(sharedMap.keys())

      // Appending >64 blocks to a FileStage triggers flushPendingBlocksToDiskOnly.
      const stage = await driver.openFileStage({ mode: 0o644 })
      await driver.appendFileStage(stage, new Uint8Array(70 * BLOCK_SIZE).fill(0x99))

      expect(Array.from(sharedMap.keys())).toEqual(keysBefore)
      expect(live.pendingBlocks.currentSnapshot).not.toBe(sharedMap)
      expect(await readPinnedPage(driver, rev)).toEqual(page(0x88))
      await driver.abortFileStage(stage)
      driver.releaseRevision(rev)
    } finally {
      await driver.release()
    }
  })

  test("inline file revisions never pin pendingBlocks, never allocate a B+tree, and do not trigger forks", async () => {
    const { driver, root } = await mount()
    const live = internals(driver)
    try {
      // Seed a large uncommitted dirty pending-block working set.
      await overwrite(root, "dirty.bin", new Uint8Array(64 * BLOCK_SIZE).fill(0x3c))
      const inlinePayload = new TextEncoder().encode("small inline file")
      await overwrite(root, "small.txt", inlinePayload)
      const { ino } = await root.stat("small.txt")

      const dirtyMap = live.pendingBlocks.currentSnapshot
      expect(dirtyMap.size).toBeGreaterThanOrEqual(64)

      const rev = await driver.captureRevision(ctx, ino)
      const pinned = live.revisions.pinned.get(rev.revisionToken)!
      expect(pinned.btree).toBeUndefined()
      expect(pinned.pinnedPending.size).toBe(0)
      expect(pinned.pinnedPending).not.toBe(dirtyMap)
      expect(live.pendingBlocks.activePinCount).toBe(0)
      expect(live.revisions.blockBacked).toBe(false)

      // Writing another file (and even promoting small.txt to block-backed) does not fork dirtyMap!
      await overwrite(root, "other.bin", page(0x51))
      expect(live.pendingBlocks.currentSnapshot).toBe(dirtyMap)
      await overwrite(root, "small.txt", page(0x52))
      expect(live.pendingBlocks.currentSnapshot).toBe(dirtyMap)

      // Pinned inline revision still returns original inline bytes on page 0 and zeros on page 1.
      const [page0, page1] = await driver.readPages(rev, 0n, 2)
      expect(page0!.subarray(0, inlinePayload.byteLength)).toEqual(inlinePayload)
      expect(page0!.subarray(inlinePayload.byteLength).every((b) => b === 0)).toBe(true)
      expect(page1!.every((b) => b === 0)).toBe(true)

      driver.releaseRevision(rev)
      expect(live.revisions.pinned.size).toBe(0)
      expect(live.pendingBlocks.activePinCount).toBe(0)
    } finally {
      await driver.release()
    }
  })

  test("neither PendingBlockStore nor remaining live revisions retain a replaced snapshot after fork and release", async () => {
    const { driver, root } = await mount()
    const live = internals(driver)
    try {
      await overwrite(root, "gc.bin", page(0x91))
      const { ino } = await root.stat("gc.bin")

      const rev1 = await driver.captureRevision(ctx, ino)
      const replacedMap = live.revisions.pinned.get(rev1.revisionToken)!.pinnedPending
      expect(live.pendingBlocks.currentSnapshot).toBe(replacedMap)
      expect(live.pendingBlocks.activePinCount).toBe(1)

      // Mutating while rev1 is pinned forks pendingBlocks onto a new map.
      await overwrite(root, "gc.bin", page(0x92))
      const forkedMap = live.pendingBlocks.currentSnapshot
      expect(forkedMap).not.toBe(replacedMap)
      expect(live.pendingBlocks.activePinCount).toBe(0)

      // Capture a second revision on the forked map, then release the older revision.
      const rev2 = await driver.captureRevision(ctx, ino)
      expect(live.revisions.pinned.get(rev2.revisionToken)!.pinnedPending).toBe(forkedMap)
      expect(live.pendingBlocks.activePinCount).toBe(1)

      driver.releaseRevision(rev1)
      expect(live.revisions.pinned.has(rev1.revisionToken)).toBe(false)
      expect(live.pendingBlocks.currentSnapshot).toBe(forkedMap)
      expect(live.pendingBlocks.currentSnapshot).not.toBe(replacedMap)
      expect(Object.values(live.pendingBlocks)).not.toContain(replacedMap)
      expect(live.pendingBlocks.activePinCount).toBe(1)
      for (const pinned of live.revisions.pinned.values()) {
        expect(pinned.pinnedPending).not.toBe(replacedMap)
      }

      driver.releaseRevision(rev2)
      expect(live.revisions.pinned.size).toBe(0)
      expect(live.pendingBlocks.activePinCount).toBe(0)
      expect(live.revisions.blockBacked).toBe(false)
      expect(Object.values(live.pendingBlocks)).not.toContain(replacedMap)

      // Subsequent writes mutate forkedMap in place without reintroducing replacedMap.
      await overwrite(root, "gc.bin", page(0x93))
      expect(live.pendingBlocks.currentSnapshot).toBe(forkedMap)
      expect(live.pendingBlocks.currentSnapshot).not.toBe(replacedMap)
    } finally {
      await driver.release()
    }
  })
})

describe("a dropped block that a revision still names", () => {
  const HELD = 7n
  const pinned: ReadonlySet<bigint> = new Set([HELD])
  const dropped = (store: PendingBlockStore, pbns: readonly bigint[], held = pinned) =>
    store.drop(pbns, held, () => {})

  function withheld(): PendingBlockStore {
    const store = new PendingBlockStore()
    for (const pbn of [HELD, 8n]) store.set(pbn, page(1))
    expect(dropped(store, [HELD, 8n])).toEqual([8n])
    return store
  }

  test("may be used again once, at the first drop after the revision closed", () => {
    const store = withheld()
    expect(dropped(store, [])).toEqual([])
    expect(dropped(store, [], new Set())).toEqual([HELD])
    expect(dropped(store, [], new Set())).toEqual([])
  })

  // The collector or the rollback frees it then, and by the next drop it may hold saved data.
  test.each([
    { event: "a commit", settle: (store: PendingBlockStore) => store.freeze() },
    { event: "a rollback", settle: (store: PendingBlockStore) => store.clear() },
  ])("is not freed by a drop after $event", ({ settle }) => {
    const store = withheld()
    settle(store)
    expect(dropped(store, [], new Set())).toEqual([])
  })
})

describe("the blocks of a commit in flight", () => {
  const FIRST = 7n
  const LATER = 9n

  function inFlight(): PendingBlockStore {
    const store = new PendingBlockStore()
    for (const pbn of [FIRST, 8n]) store.set(pbn, page(1))
    store.freeze()
    return store
  }

  test("are told apart from later ones, and go when it lands", () => {
    const store = inFlight()
    store.set(LATER, page(2))
    expect(store.unfrozenPbns()).toEqual([LATER])
    expect([FIRST, LATER].map((pbn) => store.isFrozen(pbn))).toEqual([true, false])
    store.evictFrozen(() => {})
    expect(Array.from(store.keys())).toEqual([LATER])
  })

  test("are forgotten by a rollback, so their places serve new blocks", () => {
    const store = inFlight()
    store.clear()
    store.set(FIRST, page(2))
    expect(store.isFrozen(FIRST)).toBe(false)
    expect(store.unfrozenPbns()).toEqual([FIRST])
  })
})
