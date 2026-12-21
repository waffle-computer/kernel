import { expect, test } from "bun:test"
import { PRESSURE_WAIT_BLOCKS } from "../vfs/diskfs/commit/write-pressure.js"
import { COMPLETE_FILE_DIRECT_MAX_BYTES } from "../vfs/shared/staged-publish.js"
import { Errno } from "../vfs/errno.js"
import type { PublicRootedHandle } from "../vfs/public/handles.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { BLOCK_SIZE, type WatchBatch } from "../vfs/types.js"
import { replaceWholeFileIfMatches } from "../vfs/worker/conditional-write.js"
import { writeWholeFile } from "../vfs/worker/host-file-io.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"
import { drain, enc, mounted, observe } from "./fixtures/diskfs-publication.js"

const PRESSURE_FILL = new Uint8Array(PRESSURE_WAIT_BLOCKS * BLOCK_SIZE).fill(0x33)

const dec = new TextDecoder()

type Volume = Awaited<ReturnType<typeof mounted>>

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

async function seedDir(volume: Volume, dir = "out") {
  await volume.root.mkdir(dir)
  await volume.root.chmod(dir, 0o777)
}

async function seedFile(volume: Volume, path: string, text: string) {
  const file = await volume.engine.openPath(
    enc.encode(path),
    { access: "write", create: true, truncate: true, mode: 0o666 },
    { uid: 0, gid: 0, groups: [], contextKey: 0, umask: 0 },
  )
  try {
    await file.write(enc.encode(text))
  } finally {
    await file.close()
  }
}

async function readText(volume: Volume, path: string): Promise<string> {
  return dec.decode((await volume.root.readFile(path)).bytes)
}

function hostWrite(
  volume: Volume,
  path: string,
  payload: string | Uint8Array,
  options: { readonly durable?: boolean; readonly exclusive?: boolean } = {},
) {
  return writeWholeFile(volume.engine, {
    id: 1,
    type: KernelRequestType.WRITE_FILE,
    path,
    bytes: typeof payload === "string" ? enc.encode(payload) : payload,
    ...options,
  })
}

const HOST_RETRY_PAYLOADS = [
  {
    label: "< 256 KiB direct",
    payload: enc.encode("after"),
    expectedStageOps: 0,
  },
  {
    label: ">= 256 KiB staged",
    payload: new Uint8Array(COMPLETE_FILE_DIRECT_MAX_BYTES).fill(0x61),
    expectedStageOps: 1,
  },
] as const

async function holdSync(volume: Volume) {
  await volume.append()
  const gate = volume.disk.holdRoot()
  const save = volume.driver.sync(0n)
  await gate.entered.promise
  return {
    async release() {
      gate.release.resolve()
      await save
    },
  }
}

test.each(HOST_RETRY_PAYLOADS)(
  "host write rewalks /out after /out is renamed to /old and recreated during yield ($label)",
  async ({ payload, expectedStageOps }) => {
    await using volume = await mounted()
    const { root, driver } = volume
    await seedDir(volume, "out")
    await seedFile(volume, "/out/file", "before")

    let stageOpens = 0
    let stageAppends = 0
    const origOpen = driver.openFileStage.bind(driver)
    const origAppend = driver.appendFileStage.bind(driver)
    driver.openFileStage = (...args) => {
      stageOpens++
      return origOpen(...args)
    }
    driver.appendFileStage = (...args) => {
      stageAppends++
      return origAppend(...args)
    }

    const held = await holdSync(volume)
    await using events = watch(root)
    try {
      const write = observe(hostWrite(volume, "/out/file", payload, { durable: true }))
      await drain()
      expect(write.done()).toBe(false)

      await root.rename("out", "old")
      await seedDir(volume, "out")

      await held.release()
      const result = await write.work
      expect(result.durable).toBe(true)
      expect((await root.readFile("out/file")).bytes).toEqual(payload)
      expect(await readText(volume, "old/file")).toBe("before")
      expect(stageOpens).toBe(expectedStageOps)
      expect(stageAppends).toBe(expectedStageOps)
      const durableBatch = events.batches.find((batch) => batch.kind === "durable")
      expect(durableBatch).toMatchObject({
        kind: "durable",
        receipt: { volume: driver.volumeId, throughMutation: driver.currentMutationSeq() },
      })
    } finally {
      volume.disk.resume()
    }
  },
)

test("host write fails ENOENT if /out is renamed away without replacement during yield", async () => {
  await using volume = await mounted()
  const { root } = volume
  await seedDir(volume, "out")
  await seedFile(volume, "/out/file", "before")

  const held = await holdSync(volume)
  try {
    const write = observe(hostWrite(volume, "/out/file", "after", { durable: true }))
    await drain()
    expect(write.done()).toBe(false)

    await root.rename("out", "old")

    await held.release()
    await expect(write.work).rejects.toMatchObject({ errno: Errno.ENOENT })
    expect(await readText(volume, "old/file")).toBe("before")
  } finally {
    volume.disk.resume()
  }
})

test("host write follows a final symlink retargeted during yield", async () => {
  await using volume = await mounted()
  const { root } = volume
  await seedDir(volume, "out")
  await seedFile(volume, "/out/a", "a0")
  await seedFile(volume, "/out/b", "b0")
  await root.symlink("/out/a", "out/alias")

  const held = await holdSync(volume)
  try {
    const write = observe(hostWrite(volume, "/out/alias", "written", { durable: true }))
    await drain()
    expect(write.done()).toBe(false)

    await root.unlink("out/alias")
    await root.symlink("/out/b", "out/alias")

    await held.release()
    const result = await write.work
    expect(result.durable).toBe(true)
    expect(await readText(volume, "out/b")).toBe("written")
    expect(await readText(volume, "out/a")).toBe("a0")
    expect(dec.decode(await root.readlink("out/alias"))).toBe("/out/b")
  } finally {
    volume.disk.resume()
  }
})

test("visible host write and conditional replace proceed alongside a held sync below pressure", async () => {
  await using volume = await mounted()
  const { engine } = volume
  await seedDir(volume, "out")
  await seedFile(volume, "/out/file", "before")

  const held = await holdSync(volume)
  try {
    const overwrite = observe(hostWrite(volume, "/out/file", "middle", { durable: false }))
    await drain()
    expect(overwrite.done()).toBe(true)
    expect((await overwrite.work).durable).toBe(false)
    expect(await readText(volume, "out/file")).toBe("middle")

    const conditional = observe(
      replaceWholeFileIfMatches(
        engine,
        "/out/file",
        enc.encode("final"),
        false,
        enc.encode("middle"),
        undefined,
        undefined,
      ),
    )
    await drain()
    expect(conditional.done()).toBe(true)
    expect((await conditional.work).durable).toBe(false)
    expect(await readText(volume, "out/file")).toBe("final")
    await held.release()
  } finally {
    volume.disk.resume()
  }
})

test.each([
  { label: "durable direct", durable: true, payload: enc.encode("after"), expectedAborts: 0 },
  {
    label: "durable staged",
    durable: true,
    payload: new Uint8Array(COMPLETE_FILE_DIRECT_MAX_BYTES).fill(0x62),
    expectedAborts: 1,
  },
  {
    label: "visible at pressure limit direct",
    durable: false,
    payload: enc.encode("after"),
    expectedAborts: 0,
  },
  {
    label: "visible at pressure limit staged",
    durable: false,
    payload: new Uint8Array(COMPLETE_FILE_DIRECT_MAX_BYTES).fill(0x63),
    expectedAborts: 1,
  },
])(
  "host write fails EXDEV and writes nothing when tmpfs is mounted at /out during yield ($label)",
  async ({ durable, payload, expectedAborts }) => {
    await using volume = await mounted()
    const { engine, driver } = volume
    await seedDir(volume, "out")
    await seedFile(volume, "/out/file", "before")
    const tmpfs = new TmpfsDriver({ rootMode: 0o777 })
    let stageAborts = 0
    const origAbort = driver.abortFileStage.bind(driver)
    driver.abortFileStage = (stage) => {
      stageAborts++
      return origAbort(stage)
    }

    const held = await holdSync(volume)
    const stopPressure = durable ? undefined : engine.onDriverChange(() => {})
    const fillPressure = async () => {
      const filler = await engine.openPath("/pressure-fill", {
        access: "write",
        create: true,
        truncate: true,
      })
      try {
        await filler.write(PRESSURE_FILL, { offset: 0n })
      } finally {
        await filler.close()
      }
    }
    if (!durable && expectedAborts === 0) {
      await fillPressure()
    } else if (!durable) {
      // A >= 256 KiB stage spills pending blocks during appendFileStage; refill pressure once
      // staging completes so commitFileStage still enters above PRESSURE_WAIT_BLOCKS.
      const origAppend = driver.appendFileStage.bind(driver)
      driver.appendFileStage = async (...args) => {
        driver.appendFileStage = origAppend
        await origAppend(...args)
        await fillPressure()
      }
    }
    let mountId: string | undefined
    try {
      const write = observe(hostWrite(volume, "/out/file", payload, { durable }))
      await drain()
      expect(write.done()).toBe(false)

      mountId = (await engine.mount({ at: "/out", driver: tmpfs })).id

      await held.release()
      await expect(write.work).rejects.toMatchObject({ errno: Errno.EXDEV })
      expect(stageAborts).toBe(expectedAborts)
      expect(
        await tmpfs.lookup(
          { uid: 0, gid: 0, groups: [], contextKey: 0, umask: 0 },
          tmpfs.rootInode,
          enc.encode("file"),
        ),
      ).toBeUndefined()
      await engine.unmount(mountId)
      mountId = undefined
      expect(await readText(volume, "out/file")).toBe("before")
    } finally {
      stopPressure?.()
      if (mountId) await engine.unmount(mountId).catch(() => {})
      volume.disk.resume()
    }
  },
)

test.each(HOST_RETRY_PAYLOADS)(
  "host write fails EROFS and cleans up when a read-only mount covers /out during yield ($label)",
  async ({ payload, expectedStageOps }) => {
    await using volume = await mounted()
    const { engine, driver } = volume
    await seedDir(volume, "out")
    await seedFile(volume, "/out/file", "before")
    await seedDir(volume, "ro-src")
    const roRoot = await engine.openRoot("/ro-src")
    let stageAborts = 0
    const origAbort = driver.abortFileStage.bind(driver)
    driver.abortFileStage = (stage) => {
      stageAborts++
      return origAbort(stage)
    }

    const held = await holdSync(volume)
    let mountId: string | undefined
    try {
      const write = observe(hostWrite(volume, "/out/file", payload, { durable: true }))
      await drain()
      expect(write.done()).toBe(false)

      mountId = (await engine.bindMount(roRoot, "/out", { readOnly: true })).id

      await held.release()
      await expect(write.work).rejects.toMatchObject({ errno: Errno.EROFS })
      expect(stageAborts).toBe(expectedStageOps)
      await engine.unmount(mountId)
      mountId = undefined
      expect(await readText(volume, "out/file")).toBe("before")
    } finally {
      if (mountId) await engine.unmount(mountId).catch(() => {})
      await roRoot.close()
      volume.disk.resume()
    }
  },
)

test("conditional write fails EXDEV and writes nothing when tmpfs is mounted at /out during yield", async () => {
  await using volume = await mounted()
  const { engine } = volume
  await seedDir(volume, "out")
  await seedFile(volume, "/out/file", "before")
  const tmpfs = new TmpfsDriver({ rootMode: 0o777 })

  const held = await holdSync(volume)
  let mountId: string | undefined
  try {
    const write = observe(
      replaceWholeFileIfMatches(
        engine,
        "/out/file",
        enc.encode("after"),
        true,
        enc.encode("before"),
        undefined,
        undefined,
      ),
    )
    await drain()
    expect(write.done()).toBe(false)

    mountId = (await engine.mount({ at: "/out", driver: tmpfs })).id
    await seedFile(volume, "/out/file", "before")

    await held.release()
    await expect(write.work).rejects.toMatchObject({ errno: Errno.EXDEV })
    expect(
      dec.decode(
        await engine.openRoot("/out").then(async (r) => {
          try {
            return (await r.readFile("file")).bytes
          } finally {
            await r.close()
          }
        }),
      ),
    ).toBe("before")
    await engine.unmount(mountId)
    mountId = undefined
    expect(await readText(volume, "out/file")).toBe("before")
  } finally {
    if (mountId) await engine.unmount(mountId).catch(() => {})
    volume.disk.resume()
  }
})

test("conditional content write rechecks the new file at /out after rename during yield", async () => {
  await using volume = await mounted()
  const { engine, root } = volume
  await seedDir(volume, "out")
  await seedFile(volume, "/out/file", "match")
  const oldIdentity = (await root.stat("out/file")).version.file

  const held = await holdSync(volume)
  try {
    const write = observe(
      replaceWholeFileIfMatches(
        engine,
        "/out/file",
        enc.encode("updated"),
        true,
        enc.encode("match"),
        undefined,
        undefined,
      ),
    )
    await drain()
    expect(write.done()).toBe(false)

    await root.rename("out", "old")
    await seedDir(volume, "out")
    await seedFile(volume, "/out/file", "match")
    const newIdentity = (await root.stat("out/file")).version.file
    expect(newIdentity).not.toBe(oldIdentity)

    await held.release()
    const result = await write.work
    expect(result.durable).toBe(true)
    expect(result.file).toBe(newIdentity)
    expect(await readText(volume, "out/file")).toBe("updated")
    expect(await readText(volume, "old/file")).toBe("match")
  } finally {
    volume.disk.resume()
  }
})

test("conditional content write fails EAGAIN when replacement /out/file has different bytes", async () => {
  await using volume = await mounted()
  const { engine, root } = volume
  await seedDir(volume, "out")
  await seedFile(volume, "/out/file", "match")

  const held = await holdSync(volume)
  try {
    const write = observe(
      replaceWholeFileIfMatches(
        engine,
        "/out/file",
        enc.encode("updated"),
        true,
        enc.encode("match"),
        undefined,
        undefined,
      ),
    )
    await drain()
    expect(write.done()).toBe(false)

    await root.rename("out", "old")
    await seedDir(volume, "out")
    await seedFile(volume, "/out/file", "different")

    await held.release()
    await expect(write.work).rejects.toMatchObject({ errno: Errno.EAGAIN })
    expect(await readText(volume, "out/file")).toBe("different")
    expect(await readText(volume, "old/file")).toBe("match")
  } finally {
    volume.disk.resume()
  }
})

test("identity-pinned conditional write fails EAGAIN and leaves moved file untouched", async () => {
  await using volume = await mounted()
  const { engine, root } = volume
  await seedDir(volume, "out")
  await seedFile(volume, "/out/file", "match")
  const pinnedIdentity = (await root.stat("out/file")).version.file

  const held = await holdSync(volume)
  try {
    const write = observe(
      replaceWholeFileIfMatches(
        engine,
        "/out/file",
        enc.encode("updated"),
        true,
        enc.encode("match"),
        pinnedIdentity,
        undefined,
      ),
    )
    await drain()
    expect(write.done()).toBe(false)

    await root.rename("out", "old")
    await seedDir(volume, "out")
    await seedFile(volume, "/out/file", "match")

    await held.release()
    await expect(write.work).rejects.toMatchObject({ errno: Errno.EAGAIN })
    expect(await readText(volume, "old/file")).toBe("match")
    expect(await readText(volume, "out/file")).toBe("match")
  } finally {
    volume.disk.resume()
  }
})

test("host write preserves target rules for dangling symlinks, directories, exclusive races, conditional symlinks, and cross-mount symlinks", async () => {
  await using volume = await mounted()
  const { engine, root } = volume
  await seedDir(volume, "out")

  // 1. Dangling symlink creates referent.
  await root.symlink("/out/created", "out/dangle")
  const dangling = await hostWrite(volume, "/out/dangle", "from-dangle", { durable: true })
  expect(dangling.durable).toBe(true)
  expect(await readText(volume, "out/created")).toBe("from-dangle")
  expect((await root.stat("out/dangle", { follow: false })).kind).toBe("symlink")

  // 2. Directory gives EISDIR (direct, symlink-to-dir, root, dot, trailing slash).
  await root.mkdir("out/subdir")
  await root.symlink("/out/subdir", "out/dirlink")
  for (const dirPath of ["/out/subdir", "/out/dirlink", "/", "/out/.", "/out/file/"]) {
    await expect(hostWrite(volume, dirPath, "nope")).rejects.toMatchObject({
      errno: Errno.EISDIR,
    })
  }

  // 3. Exclusive create racing a symlink during yield gives EEXIST.
  const heldExcl = await holdSync(volume)
  try {
    const create = observe(
      hostWrite(volume, "/out/race-excl", "body", { exclusive: true, durable: true }),
    )
    await drain()
    expect(create.done()).toBe(false)
    await root.symlink("/out/never-created", "out/race-excl")
    await heldExcl.release()
    await expect(create.work).rejects.toMatchObject({ errno: Errno.EEXIST })
    expect((await root.stat("out/race-excl", { follow: false })).kind).toBe("symlink")
    await expect(root.stat("out/never-created")).rejects.toMatchObject({ errno: Errno.ENOENT })
  } finally {
    volume.disk.resume()
  }

  // 4. Conditional write on symlink (immediate and racing during yield) gives EAGAIN.
  await seedFile(volume, "/out/real", "orig")
  await root.symlink("/out/real", "out/sym")
  await expect(
    replaceWholeFileIfMatches(
      engine,
      "/out/sym",
      enc.encode("new"),
      true,
      enc.encode("orig"),
      undefined,
      undefined,
    ),
  ).rejects.toMatchObject({ errno: Errno.EAGAIN })

  await seedFile(volume, "/out/cond-race", "orig")
  const heldCond = await holdSync(volume)
  try {
    const cond = observe(
      replaceWholeFileIfMatches(
        engine,
        "/out/cond-race",
        enc.encode("new"),
        true,
        enc.encode("orig"),
        undefined,
        undefined,
      ),
    )
    await drain()
    expect(cond.done()).toBe(false)
    await root.rename("out/cond-race", "out/cond-moved")
    await root.symlink("/out/cond-moved", "out/cond-race")
    await heldCond.release()
    await expect(cond.work).rejects.toMatchObject({ errno: Errno.EAGAIN })
    expect(await readText(volume, "out/cond-moved")).toBe("orig")
    expect((await root.stat("out/cond-race", { follow: false })).kind).toBe("symlink")
  } finally {
    volume.disk.resume()
  }

  // 5. Cross-mount symlink reaches tmpfs.
  await root.mkdir("scratch")
  const tmpfs = new TmpfsDriver({ rootMode: 0o777 })
  const tmpMount = await engine.mount({ at: "/scratch", driver: tmpfs })
  try {
    await root.symlink("/scratch/cross", "out/to-tmp")
    const cross = await hostWrite(volume, "/out/to-tmp", "in-tmpfs", { durable: false })
    expect(cross.durable).toBe(false)
    const tmpRoot = await engine.openRoot("/scratch")
    try {
      expect(dec.decode((await tmpRoot.readFile("cross")).bytes)).toBe("in-tmpfs")
    } finally {
      await tmpRoot.close()
    }
    await expect(hostWrite(volume, "/out/to-tmp", "x", { durable: true })).rejects.toMatchObject({
      errno: Errno.ENOTSUP,
    })
  } finally {
    await engine.unmount(tmpMount.id)
  }
})
