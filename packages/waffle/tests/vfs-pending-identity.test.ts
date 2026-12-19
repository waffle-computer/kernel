import { afterEach, expect, test } from "bun:test"
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { PublicRootedHandle } from "../vfs/public/handles.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { LazyPathsHost } from "../vfs/worker/lazy-paths-host.js"
import { LazyPathEventType } from "../vfs/worker/protocol.js"

const bytes = new TextEncoder().encode("identical expected content")
const options = {
  mode: 0o755,
  size: BigInt(bytes.length),
  sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
}
const visible = { durability: "visible" } as const
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close()
})

async function mount(driver: DiskfsDriver | TmpfsDriver) {
  cleanup.push(() => driver.release())
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const inner = await engine.openRoot("/")
  const root = new PublicRootedHandle(Symbol(), engine, inner, driver, new Map())
  cleanup.push(() => root.close())
  return root
}

async function finishedStage(root: PublicRootedHandle) {
  const stage = await root.stageFile()
  await stage.write(bytes)
  await stage.finish()
  return stage
}

test("diskfs rejects a lost pending creation after a crash reuses its file identity", async () => {
  const disk = new FaultingMemoryDisk()
  const first = await mount(await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false }))
  // Advance the first open's version sequence before the checkpoint, independent of random tags.
  await first.mkdir("saved")
  await first.sync()
  await first.createPending("lost", options)
  const lost = await first.stat("lost")

  const root = await mount(await DiskfsDriver.open(disk.cloneAfterCrash(), { autoGc: false }))
  await expect(root.stat("lost")).rejects.toMatchObject({ errno: Errno.ENOENT })
  await root.createPending("replacement", options)
  const live = await root.stat("replacement")
  expect(live.ino).toBe(lost.ino)
  expect(live.version.file).toBe(lost.version.file)
  expect(live.version.content).not.toBe(lost.version.content)

  const stage = await finishedStage(root)
  await expect(root.fillPending(lost, stage, visible)).rejects.toMatchObject({
    errno: Errno.ESTALE,
  })
  expect(await root.stat("replacement")).toEqual(live)
  await root.rename("replacement", "moved")
  await root.link("moved", "alias")
  await root.chmod("alias", 0o700)
  await root.setTimes("moved", { mtimeNs: 1000000000n })
  const { pending, ...before } = await root.stat("alias")
  expect(pending).toBe(true)
  await root.fillPending(live, stage, visible)
  expect(await root.stat("alias")).toEqual(before)
  expect((await root.readFile("moved")).bytes).toEqual(bytes)
})

test("tmpfs requires a content version and rejects a stale one before consuming the stage", async () => {
  const root = await mount(new TmpfsDriver())
  await root.createPending("file", options)
  const live = await root.stat("file")
  const stage = await finishedStage(root)
  const fill = (content: string) =>
    root.fillPending(
      { ino: live.ino, version: { file: live.version.file, content } },
      stage,
      visible,
    )
  await expect(fill("")).rejects.toMatchObject({ errno: Errno.EINVAL })
  await expect(fill("stale")).rejects.toMatchObject({ errno: Errno.ESTALE })
  expect(await root.stat("file")).toEqual(live)
  await root.fillPending(live, stage, visible)
  expect((await root.readFile("file")).bytes).toEqual(bytes)
})

test("page requests join and complete only for the same pending content version", () => {
  const answered: number[] = []
  const host = new LazyPathsHost({
    register() {},
    markMaterialized() {},
    unregister() {},
    answer(request, answer) {
      expect(answer.ok).toBe(true)
      answered.push(request)
    },
  })
  cleanup.push(() => host.close())
  const requested: string[] = []
  host.servePending((file) => {
    requested.push(file.version.content)
    return new Promise<void>(() => {})
  })
  const lost = { ...options, ino: 2n, version: { file: "same", content: "lost" } }
  const live = { ...lost, version: { file: "same", content: "live" } }
  host.handleEvent({ type: LazyPathEventType.PENDING, request: 1, file: lost })
  host.handleEvent({ type: LazyPathEventType.PENDING, request: 2, file: live })
  host.handleEvent({ type: LazyPathEventType.PENDING, request: 3, file: structuredClone(live) })
  expect(requested).toEqual(["lost", "live"])
  host.handleEvent({ type: LazyPathEventType.FILLED, file: lost })
  expect(answered).toEqual([1])
  host.handleEvent({ type: LazyPathEventType.FILLED, file: live })
  expect(answered).toEqual([1, 2, 3])
})
