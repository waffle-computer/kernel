/** Files whose contents come when a program opens them, as a product brings them. */
import { handlesOf } from "../../../audit/handles.ts"
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test"
import { Pending } from "../../../../../kernel/late/pending.ts"
import { serve } from "../../../../../kernel/page/own/late/serving.ts"
import type { PendingFile } from "../../../../../kernel/page/types/pending.ts"
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { sourceOf } from "../../../../../kernel/late/source.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { bytesOf, endAll, fill, forever, optionsFor, type Reader, soon, start } from "./reader.ts"
import { chooseForFile } from "../../../scene.ts"
import { closePageFile } from "../../close-page-file.ts"

await chooseForFile(afterAll)

afterEach(async () => {
  await endAll()
  mock.restore()
})

const TEXT = "the contents"
const PENDING = { code: "CONTENT_PENDING" }

/** `/tool`, which nobody has filled yet. */
async function withTool(
  mode?: number,
): Promise<Reader & { root: Awaited<ReturnType<Reader["filesystem"]["root"]>> }> {
  const reader = await start()
  const root = await reader.filesystem.root("/")
  await root.createPending("tool", await optionsFor(TEXT, mode))
  return { ...reader, root }
}

test("the page counts a held folder until it closes", async () => {
  const { filesystem, open } = await start()
  const before = open()
  const root = await filesystem.root("/")
  expect(open()).toBe(before + 1)
  await root.close()
  expect(open()).toBe(before)
})

test("a program that opens a file waits until the page has brought it", async () => {
  const { filesystem, program, root } = await withTool()
  const seen: PendingFile[] = []
  const serving = filesystem.servePending(async (file) => {
    seen.push(file)
    await fill(root, file, TEXT)
  })
  await root.link("tool", "alias")
  await root.symlink("alias", "link")
  const before = await root.stat("tool")
  expect(before).toMatchObject({ pending: true, size: BigInt(TEXT.length), mode: 0o755, uid: 0 })
  expect(await filesystem.stat("/link")).toMatchObject({ pending: true })
  expect(await program("stat", "/link")).toBe(`${TEXT.length}`)
  expect(seen).toEqual([])

  expect(await program("cat", "/link")).toBe(TEXT)
  const { ino, version, size } = before
  const { file, content } = version
  expect(seen).toEqual([
    { ino, version: { file, content }, size, sha256: (await optionsFor(TEXT)).sha256 },
  ])
  const { pending, ...after } = before
  expect(pending).toBe(true)
  expect(await root.stat("tool")).toEqual(after)
  expect(await filesystem.readText("/tool")).toBe(TEXT)
  expect(await program("cat", "/tool")).toBe(TEXT)
  expect(seen.length).toBe(1)
  serving.dispose()
})

test("the page's own reads don't wait", async () => {
  const { filesystem, root } = await withTool()
  filesystem.servePending(forever)
  await expect(filesystem.readFile("/tool")).rejects.toMatchObject(PENDING)
  await expect(root.readFile("tool")).rejects.toMatchObject(PENDING)
  await expect(root.openRevision("tool")).rejects.toMatchObject(PENDING)
  await expect(root.open("tool", { access: "read" })).rejects.toMatchObject(PENDING)
  await expect(root.open("tool", { access: "write" })).rejects.toMatchObject(PENDING)
  const path = await root.open("tool", { access: "path" })
  expect((await path.stat()).size).toBe(BigInt(TEXT.length))
  await path.close()
  const empty = await root.open("tool", { access: "write", truncate: true })
  await empty.close()
  expect(await root.stat("tool")).toMatchObject({ size: 0n })
  expect((await root.stat("tool")).pending).toBeUndefined()
})

test("programs share one download, whatever name they use, and it stops with the last of them", async () => {
  const { filesystem, pending, program, root } = await withTool()
  await root.link("tool", "alias")
  const signals: AbortSignal[] = []
  filesystem.servePending(async (_, signal) => {
    signals.push(signal)
    await forever()
  })
  const [one, other] = [new AbortController(), new AbortController()]
  const first = program("cat", "/tool", one.signal)
  await soon(() => signals.length === 1)
  const second = program("cat", "/alias", other.signal)
  await Bun.sleep(50)
  one.abort()
  expect(await first).toBe("killed")
  await Bun.sleep(50)
  expect(signals.map(({ aborted }) => aborted)).toEqual([false])
  other.abort()
  expect(await second).toBe("killed")
  await soon(() => signals[0]!.aborted)
  await soon(() => pending.running === 0)
  expect((await root.stat("tool")).pending).toBe(true)
})

test("who waits goes on when somebody else has filled the file", async () => {
  const { filesystem, program, root, lookNoMore } = await withTool()
  const signals: AbortSignal[] = []
  filesystem.servePending(async (_, signal) => {
    signals.push(signal)
    await forever()
  })
  const reading = program("cat", "/tool")
  await soon(() => signals.length === 1)
  // It hears of that at once.
  lookNoMore()
  await fill(root, await root.stat("tool"), TEXT)
  expect(await reading).toBe(TEXT)
  expect(signals.map(({ aborted }) => aborted)).toEqual([false])
})

/** `/tool`, whose supplier has the contents at once. `store` puts them into the file, and says when. The page looks only when it is told. */
async function withContents(store: (put: () => Promise<number>) => Promise<number>) {
  const reader = await withTool()
  const { pageFiles, pending, worker } = reader
  reader.lookNoMore()
  const signals: AbortSignal[] = []
  const contents = async (_: Int32Array, signal: AbortSignal): Promise<Uint8Array> => {
    signals.push(signal)
    return bytesOf(TEXT)
  }
  const downloads = new Pending(worker, pageFiles, { contents }, (...file) =>
    store(() => pageFiles.bring(...file)),
  )
  const asks = spyOn(pending, "ask").mockImplementation((question) => downloads.ask(question))
  const stopped = (): boolean[] => signals.map(({ aborted }) => aborted)
  return { ...reader, downloads, asks, stopped }
}

test("a download isn't stopped when its program finds the file before the page hears that it is filled", async () => {
  const told = Promise.withResolvers<void>()
  const { downloads, program, stopped } = await withContents(async (put) => {
    const errno = await put()
    await told.promise
    return errno
  })
  expect(await program("restless", "/tool")).toBe(TEXT)
  downloads.look()
  expect(stopped()).toEqual([false])
  told.resolve()
  await soon(() => downloads.running === 0)
  expect(stopped()).toEqual([false])
})

test("a download isn't stopped while the page closes the file that it has filled", async () => {
  const read = Promise.withResolvers<void>()
  const { downloads, pageFiles, program, stopped } = await withContents(async (put) => {
    const errno = await put()
    await read.promise
    return errno
  })
  const close = pageFiles.close.bind(pageFiles)
  const closes = spyOn(pageFiles, "close").mockImplementation((handle) => {
    downloads.look()
    return close(handle)
  })
  expect(await program("restless", "/tool")).toBe(TEXT)
  read.resolve()
  await soon(() => downloads.running === 0)
  expect(closes).toHaveBeenCalled()
  expect(stopped()).toEqual([false])
})

test("contents that have come are for the next program when the first one has ended", async () => {
  const go = Promise.withResolvers<void>()
  const { asks, downloads, program, stopped } = await withContents(async (put) => {
    await go.promise
    return put()
  })
  const end = new AbortController()
  const first = program("cat", "/tool", end.signal)
  await soon(() => stopped().length === 1)
  // The supplier's answer has gone through by now.
  await Bun.sleep(1)
  end.abort()
  expect(await first).toBe("killed")
  downloads.look()
  const second = program("cat", "/tool")
  await soon(() => asks.mock.calls.length === 2)
  go.resolve()
  expect(await second).toBe(TEXT)
  expect(stopped()).toEqual([false])
  await soon(() => downloads.running === 0)
})

test("a program hears why a download failed, and the next one tries again", async () => {
  const { filesystem, program, root } = await withTool()
  expect(await program("cat", "/tool")).toBe("IO")
  const ways = [
    () => Promise.reject(new Error("network")),
    () => Promise.reject(new VfsErrnoError(Errno.ENOSPC)),
    () => Promise.reject(new VfsErrnoError(Errno.ENOENT)),
    // To a process it would say that the page has brought something.
    () => Promise.reject(new VfsErrnoError(Errno.EAGAIN)),
    () => Promise.resolve(),
    () => {
      throw new VfsErrnoError(Errno.EACCES)
    },
  ]
  filesystem.servePending(async (file) => {
    const way = ways.shift()
    if (way) return way()
    await fill(root, file, TEXT)
  })
  const heard: string[] = []
  for (let turn = 0; turn < 7; turn++) heard.push(await program("cat", "/tool"))
  expect(heard).toEqual(["IO", "NOSPC", "IO", "IO", "IO", "ACCES", TEXT])
})

test("a file that is emptied or loses its name keeps nobody waiting", async () => {
  const { filesystem, program, root } = await withTool()
  const signals: AbortSignal[] = []
  filesystem.servePending(async (_, signal) => {
    signals.push(signal)
    await forever()
  })
  const old = await root.stat("tool")
  const emptied = program("cat", "/tool")
  await soon(() => signals.length === 1)
  const file = await root.open("tool", { access: "write", truncate: true })
  await file.close()
  expect(await emptied).toBe("")
  expect(signals[0]!.aborted).toBe(true)
  await expect(fill(root, old, TEXT)).rejects.toMatchObject({ errno: Errno.ESTALE })

  await root.unlink("tool")
  await root.createPending("tool", await optionsFor(TEXT))
  const removed = program("cat", "/tool")
  await soon(() => signals.length === 2)
  await root.unlink("tool")
  expect(await removed).toBe("NOENT")

  await root.createPending("tool", await optionsFor(TEXT))
  const replaced = program("cat", "/tool")
  await soon(() => signals.length === 3)
  await root.replaceFile("tool", new TextEncoder().encode("new"), {
    durability: "visible",
    operation: "new",
    mode: 0o755,
  })
  expect(await replaced).toBe("new")
})

test("whoever holds a file without a name waits for one download, however long it takes", async () => {
  const { filesystem, beside, pageFiles, pending, program, root } = await withTool()
  const go = Promise.withResolvers<void>()
  const signals: AbortSignal[] = []
  filesystem.servePending(async (_, signal) => {
    signals.push(signal)
    await go.promise
  })
  const row = beside.world.rowOf("/tool")
  const looks = spyOn(pending, "look")
  const reading = program("hold", "/tool")
  await soon(() => handlesOf(pageFiles).some(({ ino }) => ino === row))
  await root.unlink("tool")
  await soon(() => signals.length === 1)
  const before = looks.mock.calls.length
  await soon(() => looks.mock.calls.length > before + 5)
  expect(signals.map(({ aborted }) => aborted)).toEqual([false])
  go.resolve()
  // Nobody can fill it by a name, so this handler had nothing for it.
  expect(await reading).toBe("IO")
  expect(signals.length).toBe(1)
})

test("a handler that is gone by the time its code is there isn't asked", async () => {
  const { pageFiles, beside, open } = await withTool()
  const row = beside.world.rowOf("/tool")
  const before = open()
  const handle = pageFiles.holdPending(row)
  expect(handle).toBeGreaterThan(0)
  expect(pageFiles.inoOf(handle)).toBe(row)
  expect(open()).toBe(before + 1)
  const handler = mock(forever)
  const [here, gone] = [new AbortController().signal, AbortSignal.abort()]
  await expect(serve(pageFiles, handler, handle, here, gone)).rejects.toMatchObject({
    errno: StoreErrno.IO,
  })
  expect(handler).not.toHaveBeenCalled()
  closePageFile(pageFiles, handle)
  expect(open()).toBe(before)
})

test("there is one handler, and whoever waits for it hears that it is gone", async () => {
  const { filesystem, program } = await withTool()
  expect(() => filesystem.servePending(undefined as never)).toThrow(TypeError)
  const signals: AbortSignal[] = []
  const serving = filesystem.servePending(async (_, signal) => {
    signals.push(signal)
    await forever()
  })
  expect(() => filesystem.servePending(forever)).toThrow(
    expect.objectContaining({ errno: Errno.EBUSY }),
  )
  const reading = program("cat", "/tool")
  await soon(() => signals.length === 1)
  serving.dispose()
  expect(await reading).toBe("IO")
  expect(signals[0]!.aborted).toBe(true)
  // Another one may serve now, and the first can't end that.
  const next = filesystem.servePending(forever)
  serving.dispose()
  expect(() => filesystem.servePending(forever)).toThrow()
  next.dispose()
})

test("contents that the page has wait for no Worker once the runtime has ended", async () => {
  const { pageFiles, worker, beside } = await withTool()
  const row = beside.world.rowOf("/tool")
  const gone = new Error("there is no Worker now")
  const fills = mock(() => Promise.reject(gone))
  const pending = new Pending(worker, pageFiles, {}, fills)
  const bytes = new TextEncoder().encode(TEXT)
  const source = await sourceOf(bytes)
  const filling = pending.bringContents(row, source, new AbortController().signal, { bytes })
  await soon(() => fills.mock.calls.length > 1)
  pending.stop()
  await expect(filling).rejects.toBe(gone)
  expect(fills.mock.calls.length).toBeLessThan(5)
})

test("a runtime ends while a handler never answers", async () => {
  const { filesystem, program, runtime } = await withTool()
  let asked: AbortSignal | undefined
  filesystem.servePending(async (_, signal) => {
    asked = signal
    await forever()
  })
  const reading = program("cat", "/tool").catch(() => "over")
  await soon(() => asked !== undefined)
  await runtime.dispose()
  expect(["killed", "over"]).toContain(await reading)
  expect(asked!.aborted).toBe(true)
  expect(() => filesystem.servePending(forever)).toThrow()
})
