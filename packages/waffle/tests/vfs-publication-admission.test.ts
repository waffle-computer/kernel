import { expect, test } from "bun:test"
import { PRESSURE_WAIT_BLOCKS } from "../vfs/diskfs/commit/write-pressure.js"
import { Errno } from "../vfs/errno.js"
import { BLOCK_SIZE, MutationKind, ROOT_CALLER } from "../vfs/types.js"
import { writeWholeFile } from "../vfs/worker/host-file-io.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"
import { replaceWholeFileIfMatches } from "../vfs/worker/conditional-write.js"
import { drain, enc, mounted, observe, publish, record } from "./fixtures/diskfs-publication.js"

const PRESSURE_FILL_BYTES = new Uint8Array(PRESSURE_WAIT_BLOCKS * BLOCK_SIZE).fill(0x55)

async function fillUnfrozenToPressure(volume: Awaited<ReturnType<typeof mounted>>) {
  const stopPressure = volume.engine.onDriverChange(() => {})
  const filler = await volume.engine.openPath("/pressure-filler", {
    access: "write",
    create: true,
    truncate: true,
  })
  try {
    await filler.write(PRESSURE_FILL_BYTES, { offset: 0n })
  } finally {
    await filler.close()
  }
  return stopPressure
}

test("a publisher yields once, then freezes ahead of the next three competing syncs", async () => {
  await using volume = await mounted()
  const { driver, disk, append, writeRaw } = volume
  await append()
  const first = disk.holdRoot()
  const second = disk.holdRoot()
  const third = disk.holdRoot()
  const saving = driver.sync(0n)
  await first.entered.promise
  const publication = observe(volume.link())
  await drain()
  // A ready sync takes the volume turn while the publisher repeats its namespace walk.
  const competed: bigint[] = []
  async function compete() {
    for (let round = 0; round < 3; round++) {
      const write = await writeRaw()
      const receipt = await driver.sync(write.mutationSeq, write.writeWatermark)
      competed.push(receipt.commit)
    }
  }
  const loops = Promise.all([compete(), compete(), compete()])
  try {
    await drain()
    expect(publication.done()).toBe(false)
    const before = driver.currentMutationSeq()
    first.release.resolve()
    await second.entered.promise
    const saved = await saving
    await drain()
    expect(await volume.lookup()).toBeUndefined()
    const queued = observe(append())
    await drain()
    expect(queued.done()).toBe(false)
    second.release.resolve()
    await third.entered.promise
    await drain()
    expect(competed).toEqual(Array<bigint>(3).fill(saved.commit + 1n))
    expect(await volume.lookup()).toBeDefined()
    expect(queued.done()).toBe(true)
    expect(await queued.work).toBe(record.length)
    expect(publication.done()).toBe(false)
    third.release.resolve()
    const result = await publication.work
    expect(result.receipt.commit).toBe(saved.commit + 2n)
    expect(result.mutation).toBe(before + 1n)
    await loops
    expect(competed.length).toBe(9)
  } finally {
    disk.resume()
    await Promise.allSettled([loops, publication.work, saving])
  }
})

test("two publishers freeze once each and let an append enter each successor", async () => {
  await using volume = await mounted()
  const { driver, disk, root, append } = volume
  const first = disk.holdRoot()
  const second = disk.holdRoot()
  const initial = observe(volume.link())
  await first.entered.promise
  const following = observe(
    root.replaceSymlink("another", "new", { ...publish, operation: "second" }),
  )
  const between = observe(append())
  await drain()
  expect(between.done()).toBe(true)
  expect(following.done()).toBe(false)
  first.release.resolve()
  await second.entered.promise
  const after = observe(append())
  await drain()
  expect(initial.done()).toBe(true)
  expect(after.done()).toBe(true)
  expect(following.done()).toBe(false)
  second.release.resolve()
  const a = await initial.work
  const b = await following.work
  expect(b.mutation).toBe(a.mutation + 2n)
  expect(b.receipt.commit).toBe(a.receipt.commit + 1n)
  expect(driver.currentMutationSeq()).toBe(b.mutation + 1n)
})

test("a closed root cannot publish on re-entry", async () => {
  await using volume = await mounted()
  await volume.append()
  const held = volume.disk.holdRoot()
  const save = volume.driver.sync(0n)
  await held.entered.promise
  const publication = observe(volume.link())
  await drain()
  await volume.root.close()
  held.release.resolve()
  await save
  await expect(publication.work).rejects.toMatchObject({ errno: Errno.ESTALE })
  expect(await volume.lookup()).toBeUndefined()
})

test("visible conditional host writes proceed alongside a held sync below pressure", async () => {
  await using volume = await mounted()
  const { engine, driver, disk, root, append } = volume
  await append()
  const held = disk.holdRoot()
  const save = driver.sync(0n)
  await held.entered.promise
  const replace = observe(
    replaceWholeFileIfMatches(
      engine,
      "/history",
      enc.encode("replaced"),
      false,
      record,
      undefined,
      undefined,
    ),
  )
  await drain()
  expect(replace.done()).toBe(true)
  expect((await replace.work).durable).toBe(false)
  expect((await root.readFile("history")).bytes).toEqual(enc.encode("replaced"))
  held.release.resolve()
  await save
})

test.each([
  { label: "durable", durable: true },
  { label: "visible at pressure limit", durable: false },
])("conditional host writes recheck the bytes after yielding ($label)", async ({ durable }) => {
  await using volume = await mounted()
  const { engine, driver, disk, root, append } = volume
  await append()
  const held = disk.holdRoot()
  const save = driver.sync(0n)
  await held.entered.promise
  const stopPressure = durable ? undefined : await fillUnfrozenToPressure(volume)
  try {
    const replace = observe(
      replaceWholeFileIfMatches(
        engine,
        "/history",
        new Uint8Array(),
        durable,
        record,
        undefined,
        undefined,
      ),
    )
    await drain()
    const historyIno = (await root.stat("history")).ino
    const changed = observe(
      driver.apply(ROOT_CALLER, {
        kind: MutationKind.WRITE,
        inode: historyIno,
        offset: 0n,
        bytes: record,
        append: true,
      }),
    )
    await drain()
    expect(changed.done()).toBe(true)
    expect(replace.done()).toBe(false)
    held.release.resolve()
    await save
    await expect(replace.work).rejects.toMatchObject({ errno: Errno.EAGAIN })
    expect((await root.readFile("history")).bytes).toEqual(enc.encode("line\nline\n"))
  } finally {
    stopPressure?.()
  }
})

test("visible staged host creates proceed alongside a held sync below pressure", async () => {
  await using volume = await mounted()
  const { root, driver, engine, disk } = volume
  await root.mkdir("out")
  await root.chmod("out", 0o777)
  const held = disk.holdRoot()
  const save = driver.sync(0n)
  await held.entered.promise
  const write = observe(
    writeWholeFile(engine, {
      id: 1,
      type: KernelRequestType.WRITE_FILE,
      path: "/out/new",
      bytes: record,
      durable: false,
    }),
  )
  await drain()
  expect(write.done()).toBe(true)
  expect((await write.work).durable).toBe(false)
  expect((await root.readFile("out/new")).bytes).toEqual(record)
  held.release.resolve()
  await save
})

test.each([
  { label: "durable", durable: true },
  { label: "visible at pressure limit", durable: false },
])("a staged host create rechecks parent permissions on re-entry ($label)", async ({ durable }) => {
  await using volume = await mounted()
  const { root, driver, engine, disk } = volume
  await root.mkdir("out")
  await root.chmod("out", 0o777)
  const held = disk.holdRoot()
  const save = driver.sync(0n)
  await held.entered.promise
  const stopPressure = durable ? undefined : await fillUnfrozenToPressure(volume)
  try {
    const write = observe(
      writeWholeFile(engine, {
        id: 1,
        type: KernelRequestType.WRITE_FILE,
        path: "/out/new",
        bytes: record,
        durable,
      }),
    )
    await drain()
    expect(write.done()).toBe(false)
    await root.chmod("out", 0o755)
    held.release.resolve()
    await save
    await expect(write.work).rejects.toMatchObject({ errno: Errno.EACCES })
    await expect(root.stat("out/new")).rejects.toMatchObject({ errno: Errno.ENOENT })
  } finally {
    stopPressure?.()
  }
})
