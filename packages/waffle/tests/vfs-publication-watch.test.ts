import { expect, test } from "bun:test"
import { Errno } from "../vfs/errno.js"
import type { PublicRootedHandle } from "../vfs/public/handles.js"
import type { WatchBatch } from "../vfs/types.js"
import { drain, enc, mounted, observe, publish } from "./fixtures/diskfs-publication.js"

function watch(root: PublicRootedHandle) {
  const controller = new AbortController()
  const batches: WatchBatch[] = []
  async function collect() {
    for await (const batch of root.watch({ signal: controller.signal })) batches.push(batch)
  }
  const finished = collect()
  return {
    batches,
    async [Symbol.asyncDispose]() {
      controller.abort()
      await finished
    },
  }
}

test("watchers see the link before a rename and only the frozen prefix becomes durable", async () => {
  await using volume = await mounted()
  const { root, disk, driver, link } = volume
  await using events = watch(root)
  const gate = disk.holdRoot(true)
  const change = observe(link())
  await gate.entered.promise
  const mutation = driver.currentMutationSeq()
  const renamed = observe(root.rename("link", "moved"))
  await drain()
  expect(renamed.done()).toBe(true)
  await renamed.work
  expect(events.batches).toMatchObject([
    { kind: "changes", mutation, changes: [{ kind: "create", path: enc.encode("link") }] },
    {
      kind: "changes",
      mutation: mutation + 1n,
      changes: [{ kind: "rename", path: enc.encode("moved"), from: enc.encode("link") }],
    },
  ])
  expect(change.done()).toBe(false)
  gate.release.resolve()
  const { receipt } = await change.work
  expect(events.batches[2]).toMatchObject({
    kind: "durable",
    receipt: { commit: receipt.commit, throughMutation: mutation },
  })
  const replay = await link()
  expect(replay.receipt).toEqual(receipt)
  expect(events.batches).toHaveLength(3)
})

test("a durable retry returns the original mutation while the watch covers the entire freeze", async () => {
  await using volume = await mounted()
  const { root, disk, driver, link } = volume
  const visible = await root.replaceSymlink("link", "new", { ...publish, durability: "visible" })
  await volume.append()
  const throughMutation = driver.currentMutationSeq()
  expect(throughMutation).toBeGreaterThan(visible.mutation)
  await using events = watch(root)
  const gate = disk.holdRoot(true)
  const retry = observe(link())
  await gate.entered.promise
  await drain()
  expect(events.batches).toEqual([])
  expect((await root.reconcile(publish.operation)).status).toBe("not-committed")
  gate.release.resolve()
  const result = await retry.work
  expect(result.receipt.throughMutation).toBe(visible.mutation)
  expect(events.batches).toMatchObject([
    { kind: "durable", receipt: { commit: result.receipt.commit, throughMutation } },
  ])
})

test("a failed barrier publishes no watermark and a waiting publisher never applies", async () => {
  await using volume = await mounted()
  const { root, disk, driver, link } = volume
  await using events = watch(root)
  const gate = disk.holdRoot()
  const publication = observe(link())
  await gate.entered.promise
  const waiting = observe(
    root.replaceSymlink("second", "other", { ...publish, operation: "waiting" }),
  )
  await drain()
  expect(events.batches).toMatchObject([{ kind: "changes", changes: [{ kind: "create" }] }])
  disk.faults.failMetaFlush = true
  gate.release.resolve()
  await expect(publication.work).rejects.toMatchObject({ errno: Errno.EIO })
  await expect(waiting.work).rejects.toMatchObject({ errno: Errno.EIO })
  expect(await volume.lookup()).toBeUndefined()
  expect(events.batches).toHaveLength(1)
  expect(driver.isFaulted).toBe(true)
  expect((await root.reconcile(publish.operation)).status).toBe("not-committed")
  expect((await volume.image()).receipt).toBe(false)
})
