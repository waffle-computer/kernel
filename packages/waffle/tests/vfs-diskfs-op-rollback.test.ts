import { describe, expect, test } from "bun:test"
import { NodeKinds } from "../core/node-kinds.js"
import { BLOCK_SIZE, Errno, ROOT_CALLER, VfsEngine } from "../vfs/index.js"
import { MutationKind } from "../vfs/types.js"
import type { DiskInode } from "../vfs/diskfs/codec.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import type { PhysicalRef } from "../vfs/diskfs/format.js"
import type { PendingBlockStore } from "../vfs/diskfs/revision-pins.js"

interface RollbackInternals {
  readonly pendingBlocks: PendingBlockStore
  readonly roots: { readonly inodes: PhysicalRef; readonly fileBlocks: PhysicalRef }
  withOpRollback<T>(fn: () => Promise<T>): Promise<T>
  allocateBlock(bytes: Uint8Array, incarnation: bigint): PhysicalRef | Promise<PhysicalRef>
  updatePendingNodeInPlace(
    pbn: bigint,
    bytes: Uint8Array,
    incarnation: bigint,
    crc: number,
  ): PhysicalRef
  requireInode(ino: bigint): Promise<DiskInode>
  putInode(node: DiskInode): Promise<void>
}

function internals(driver: DiskfsDriver): RollbackInternals {
  return driver as unknown as RollbackInternals
}

function page(fill: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(BLOCK_SIZE).fill(fill)
}

async function setMode(ops: RollbackInternals, ino: bigint, mode: number): Promise<void> {
  const node = await ops.requireInode(ino)
  await ops.putInode({ ...node, mode: (node.mode & ~0o7777) | mode })
}

async function rewriteModeInNestedOp(
  ops: RollbackInternals,
  ino: bigint,
  mode: number,
  expectedLeafPbn: bigint,
): Promise<void> {
  await ops.withOpRollback(async () => {
    await setMode(ops, ino, mode)
    expect(ops.roots.inodes.pbn).toBe(expectedLeafPbn)
  })
}

function allocateLeafInNestedOp(
  ops: RollbackInternals,
  ino: bigint,
  mode: number,
): Promise<bigint> {
  return ops.withOpRollback(async () => {
    await setMode(ops, ino, mode)
    return ops.roots.inodes.pbn
  })
}

function rewriteBlockAndFailInNestedOp(
  ops: RollbackInternals,
  pbn: bigint,
  bytes: Uint8Array,
): Promise<never> {
  return ops.withOpRollback(async () => {
    ops.updatePendingNodeInPlace(pbn, bytes, 301n, 0)
    throw new Error("inner fails")
  })
}

describe("diskfs withOpRollback double-write handling", () => {
  test("new block allocated and rewritten twice before throw is removed from pendingBlocks on rollback", async () => {
    const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), {
      formatIfEmpty: true,
      autoGc: false,
    })
    const ops = internals(driver)
    try {
      await driver.sync(0n)
      expect(ops.pendingBlocks.size).toBe(0)
      const allocBefore = driver.currentAllocatedBlocks
      let allocatedPbn: bigint | undefined

      await expect(
        ops.withOpRollback(async () => {
          const ref = await ops.allocateBlock(page(0x11), 100n)
          allocatedPbn = ref.pbn
          expect(ops.pendingBlocks.get(ref.pbn)).toEqual(page(0x11))

          // Rewrite the op-allocated block in place twice before failing.
          ops.updatePendingNodeInPlace(ref.pbn, page(0x22), 101n, 0)
          expect(ops.pendingBlocks.get(ref.pbn)).toEqual(page(0x22))

          ops.updatePendingNodeInPlace(ref.pbn, page(0x33), 102n, 0)
          expect(ops.pendingBlocks.get(ref.pbn)).toEqual(page(0x33))

          throw new Error("boom after double rewrite")
        }),
      ).rejects.toThrow("boom after double rewrite")

      expect(allocatedPbn).toBeDefined()
      expect(ops.pendingBlocks.has(allocatedPbn!)).toBe(false)
      expect(ops.pendingBlocks.size).toBe(0)
      expect(driver.currentAllocatedBlocks).toBe(allocBefore)
    } finally {
      await driver.release()
    }
  })

  test("pre-existing pending block rewritten twice before throw restores original pre-op bytes", async () => {
    const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), {
      formatIfEmpty: true,
      autoGc: false,
    })
    const ops = internals(driver)
    try {
      await driver.sync(0n)
      const origBytes = page(0xa1)
      const ref = await ops.withOpRollback(async () => ops.allocateBlock(origBytes, 200n))
      expect(ops.pendingBlocks.get(ref.pbn)).toEqual(origBytes)

      await expect(
        ops.withOpRollback(async () => {
          ops.updatePendingNodeInPlace(ref.pbn, page(0xb2), 201n, 0)
          expect(ops.pendingBlocks.get(ref.pbn)).toEqual(page(0xb2))

          ops.updatePendingNodeInPlace(ref.pbn, page(0xc3), 202n, 0)
          expect(ops.pendingBlocks.get(ref.pbn)).toEqual(page(0xc3))

          throw new Error("boom after double overwrite")
        }),
      ).rejects.toThrow("boom after double overwrite")

      expect(ops.pendingBlocks.has(ref.pbn)).toBe(true)
      expect(ops.pendingBlocks.get(ref.pbn)).toEqual(origBytes)
    } finally {
      await driver.release()
    }
  })

  test("nested withOpRollback rewriting an outer-allocated block leaves pendingBlocks clean on outer rollback", async () => {
    const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), {
      formatIfEmpty: true,
      autoGc: false,
    })
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver })
    const root = await engine.openRoot("/")
    const ops = internals(driver)
    try {
      await (await root.open("nested.txt", { access: "write", create: true, mode: 0o600 })).close()
      await driver.sync(0n)
      expect(ops.pendingBlocks.size).toBe(0)
      const { ino } = await root.stat("nested.txt")
      let outerLeafPbn: bigint | undefined

      await expect(
        ops.withOpRollback(async () => {
          await setMode(ops, ino, 0o644)
          outerLeafPbn = ops.roots.inodes.pbn
          expect(ops.pendingBlocks.has(outerLeafPbn)).toBe(true)

          // Inner op rewrites the outer-allocated inode leaf in place and succeeds.
          await rewriteModeInNestedOp(ops, ino, 0o700, outerLeafPbn)

          throw new Error("outer op fails after nested in-place rewrite")
        }),
      ).rejects.toThrow("outer op fails after nested in-place rewrite")

      expect(outerLeafPbn).toBeDefined()
      expect(ops.pendingBlocks.has(outerLeafPbn!)).toBe(false)
      expect(ops.pendingBlocks.size).toBe(0)
      expect((await root.stat("nested.txt")).mode & 0o7777).toBe(0o600)
    } finally {
      await root.close()
      await driver.release()
    }
  })

  test("nested withOpRollback allocating a block that outer rewrites before failing leaves pendingBlocks clean", async () => {
    const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), {
      formatIfEmpty: true,
      autoGc: false,
    })
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver })
    const root = await engine.openRoot("/")
    const ops = internals(driver)
    try {
      await (
        await root.open("inner-new.txt", { access: "write", create: true, mode: 0o600 })
      ).close()
      await driver.sync(0n)
      expect(ops.pendingBlocks.size).toBe(0)
      const { ino } = await root.stat("inner-new.txt")
      let innerLeafPbn: bigint | undefined

      await expect(
        ops.withOpRollback(async () => {
          innerLeafPbn = await allocateLeafInNestedOp(ops, ino, 0o644)
          // Outer op rewrites the inner-allocated inode leaf in place before throwing.
          await setMode(ops, ino, 0o755)
          expect(ops.roots.inodes.pbn).toBe(innerLeafPbn)
          throw new Error("outer fails after rewriting inner-allocated page")
        }),
      ).rejects.toThrow("outer fails after rewriting inner-allocated page")

      expect(innerLeafPbn).toBeDefined()
      expect(ops.pendingBlocks.has(innerLeafPbn!)).toBe(false)
      expect(ops.pendingBlocks.size).toBe(0)
      expect((await root.stat("inner-new.txt")).mode & 0o7777).toBe(0o600)
    } finally {
      await root.close()
      await driver.release()
    }
  })

  test("failed nested op restores outer-allocated block bytes while outer rollback still removes it", async () => {
    const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), {
      formatIfEmpty: true,
      autoGc: false,
    })
    const ops = internals(driver)
    try {
      await driver.sync(0n)
      const firstBytes = page(0x41)
      let outerPbn: bigint | undefined

      await expect(
        ops.withOpRollback(async () => {
          const ref = await ops.allocateBlock(firstBytes, 300n)
          outerPbn = ref.pbn

          await expect(rewriteBlockAndFailInNestedOp(ops, ref.pbn, page(0x42))).rejects.toThrow(
            "inner fails",
          )

          // Inner rollback restored the outer op's first-write bytes without deleting the block.
          expect(ops.pendingBlocks.get(ref.pbn)).toEqual(firstBytes)

          throw new Error("outer fails after caught inner rollback")
        }),
      ).rejects.toThrow("outer fails after caught inner rollback")

      expect(outerPbn).toBeDefined()
      expect(ops.pendingBlocks.has(outerPbn!)).toBe(false)
      expect(ops.pendingBlocks.size).toBe(0)
    } finally {
      await driver.release()
    }
  })

  test("failed real WRITE that promotes an inline file and rewrites its new fileBlocks leaf in place leaves no stale pendingBlocks", async () => {
    const disk = new FaultingMemoryDisk()
    const seed = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
    const initialText = new TextEncoder().encode("hello inline")
    const created = await seed.apply(ROOT_CALLER, {
      kind: MutationKind.CREATE,
      parent: seed.rootInode,
      name: new TextEncoder().encode("promote.bin"),
      nodeKind: NodeKinds.FILE,
      mode: 0o644,
      uid: 0,
      gid: 0,
      exclusive: true,
    })
    const ino = created.inode!.ino
    await seed.apply(ROOT_CALLER, {
      kind: MutationKind.WRITE,
      inode: ino,
      offset: 0n,
      bytes: initialText,
      append: false,
    })
    await seed.sync(0n)
    const usedAfterSync = seed.currentAllocatedBlocks
    await seed.release()

    // Small-volume reserve with no free blocks or recovery items is 3 * 8 + 2 = 26 blocks.
    // Leaving exactly 4 allocatable blocks lets WRITE run:
    //   1) promoteInlineToBlock (1 data block + 1 new fileBlocks leaf),
    //   2) writeBlocksForRange for 2 pages (2 data blocks + in-place rewrite of the new fileBlocks leaf),
    //   3) putInode -> ENOSPC on the 5th allocation!
    const driver = await DiskfsDriver.open(disk.cloneAfterCrash(), {
      autoGc: false,
      maxBlocks: usedAfterSync + 30n,
    })
    const ops = internals(driver)
    try {
      expect(ops.pendingBlocks.size).toBe(0)
      const allocBefore = driver.currentAllocatedBlocks

      await expect(
        driver.apply(ROOT_CALLER, {
          kind: MutationKind.WRITE,
          inode: ino,
          offset: 0n,
          bytes: new Uint8Array(2 * BLOCK_SIZE).fill(0x55),
          append: false,
        }),
      ).rejects.toMatchObject({ errno: Errno.ENOSPC })

      expect(ops.pendingBlocks.size).toBe(0)
      expect(driver.currentAllocatedBlocks).toBe(allocBefore)

      // Original inline contents remain intact and volume stays usable.
      const out = new Uint8Array(initialText.byteLength)
      expect(await driver.readRange(ROOT_CALLER, ino, 0n, out)).toBe(initialText.byteLength)
      expect(out).toEqual(initialText)

      const updatedText = new TextEncoder().encode("still works!")
      await driver.apply(ROOT_CALLER, {
        kind: MutationKind.WRITE,
        inode: ino,
        offset: 0n,
        bytes: updatedText,
        append: false,
      })
      const afterOut = new Uint8Array(updatedText.byteLength)
      expect(await driver.readRange(ROOT_CALLER, ino, 0n, afterOut)).toBe(updatedText.byteLength)
      expect(afterOut).toEqual(updatedText)
      await driver.sync(0n)
    } finally {
      await driver.release()
    }
  })
})
