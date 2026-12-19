import { expect, test } from "bun:test"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { drain, enc, mounted, observe, publish, record } from "./fixtures/diskfs-publication.js"

const Case = {
  SYNC: "ordinary sync",
  DRIVER: "direct driver publication",
  ROOT: "rooted publication",
  ACK: "held acknowledgment",
  QUEUED: "publication behind sync",
  BATCH: "pre-freeze batch",
  LOST: "lost acknowledgment",
} as const

const empty = new Uint8Array()
const prefix = { receipt: true, history: empty }

for (const mode of Object.values(Case)) {
  test(`warm writes and crash recovery during ${mode}`, async () => {
    await using volume = await mounted()
    const { driver, disk, root, engine, history, other, image } = volume
    const queued = mode === Case.QUEUED
    const batch = mode === Case.BATCH
    const persisted = mode === Case.ACK || mode === Case.LOST
    if (mode === Case.SYNC)
      await root.replaceSymlink("link", "new", { ...publish, durability: "visible" })
    if (queued) await root.mkdir("preceding", { mode: 0o755 })

    let invalidations = 0
    let rollbacks = 0
    const stop = engine.onNamespaceChange(() => {
      invalidations++
    })
    const unsubscribe = driver.onRollback(() => {
      rollbacks++
    })
    const gate = batch ? disk.holdBatch() : disk.holdRoot(persisted)
    const start = (): Promise<unknown> => {
      if (mode === Case.SYNC || queued) return driver.sync(0n)
      if (mode !== Case.DRIVER) return volume.link()
      return driver.replaceSymlinkWithReceipt(
        driver.rootInode,
        enc.encode("link"),
        enc.encode("new"),
        {
          opId: publish.operation,
          durable: true,
          exclusive: true,
        },
      )
    }
    const first = observe(start())
    try {
      await gate.entered.promise
      const second = queued ? observe(volume.link()) : undefined
      await drain()
      const visible = !queued && !batch
      expect(Boolean(await volume.lookup())).toBe(visible)
      if (visible) expect(await volume.inner.readlink("link")).toEqual(enc.encode("new"))
      expect((await root.reconcile(publish.operation)).status).toBe("not-committed")
      expect(await image()).toEqual({ receipt: persisted, history: empty })
      expect(invalidations).toBe(Number(persisted || mode === Case.ROOT))
      const io = () => [disk.readCount, disk.writeCount, disk.publishCount]
      const before = io()
      const cross = observe(other.write(record))
      await drain()
      const direct = observe(volume.writeRaw())
      const framed = observe(volume.append())
      await drain()
      expect([cross.done(), direct.done(), framed.done()]).toEqual([!batch, !batch, !batch])
      expect(io()).toEqual(before)
      expect(first.done()).toBe(false)
      if (second) expect(second.done()).toBe(false)
      if (batch || queued) gate.release.resolve()
      expect(await cross.work).toBe(record.length)
      const applied = await direct.work
      expect(applied.bytesWritten).toBe(record.length)
      expect(await framed.work).toBe(record.length)
      if (queued) {
        await second!.work
        expect(await image()).toEqual({ receipt: true, history: record })
        return
      }
      const next = disk.holdRoot()
      const covering = observe(driver.sync(0n))
      await drain()
      expect(covering.done()).toBe(false)
      if (mode === Case.LOST) {
        const rejected = invalidations
        const successor = observe(driver.sync(applied.mutationSeq, applied.writeWatermark))
        gate.release.reject(new VfsErrnoError(Errno.EIO, "lost after flush"))
        await expect(first.work).rejects.toThrow("lost after flush")
        expect(rollbacks).toBe(1)
        expect(invalidations).toBe(rejected + 1)
        await expect(covering.work).rejects.toThrow()
        await expect(successor.work).rejects.toThrow()
        expect(driver.isFaulted).toBe(true)
        expect(await volume.lookup()).toBeUndefined()
        expect((await history.stat()).size).toBe(0n)
        expect((await root.reconcile(publish.operation)).status).toBe("not-committed")
        expect(await image()).toEqual(prefix)
        return
      }
      gate.release.resolve()
      await first.work
      await next.entered.promise
      expect((await root.reconcile(publish.operation)).status).toBe("committed")
      expect(await image()).toEqual(prefix)
      next.release.resolve()
      await covering.work
      expect(await image()).toEqual({ receipt: true, history: record })
    } finally {
      disk.resume()
      stop()
      unsubscribe()
    }
  })
}
