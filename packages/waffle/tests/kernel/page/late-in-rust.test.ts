/** What the page does for files and names that come later, with the core in Rust. TypeScript makes none of it. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Places } from "../../../kernel/page/own/late/places.ts"
import type { PendingFile } from "../../../kernel/page/types/pending.ts"
import type { RootedFilesystem } from "../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../vfs/errno.ts"
import { ActsAs, KernelRows, Questions } from "../core.ts"
import {
  OpenFlag,
  Errno as StoreErrno,
  type Stat as StoreStat,
} from "../../../kernel/tables/files.ts"
import { isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { errnoOf } from "./api/files/file-runtime.ts"
import {
  endAll,
  fill,
  forever,
  optionsFor,
  type Reader,
  soon,
  start,
} from "./api/late-files/reader.ts"
import { InTypeScript } from "./in-typescript.ts"

await chooseForFile(afterAll)

const testInRust = test.skipIf(!isInRust())
const TEXT = "the contents"
/** A mode with which programs may write to a file of the page's. */
const FOR_ALL = 0o666
const inTypeScript = new InTypeScript()
afterEach(async () => {
  inTypeScript.end()
  await endAll()
})

/** A folder with a file that somebody has to fill. */
async function withLate(): Promise<Reader & { readonly root: RootedFilesystem }> {
  const reader = await start()
  await reader.filesystem.mkdirp("/lib/deep")
  const root = await reader.filesystem.root("/lib")
  await root.createPending("late", await optionsFor(TEXT))
  return { ...reader, root }
}

testInRust(
  "nothing that the page does for late files and names is made in TypeScript",
  async () => {
    const { filesystem, program, pageFiles, root } = await withLate()
    await root.createPending("emptied", await optionsFor(TEXT, FOR_ALL))
    const answers = spyOn(Questions.prototype, "answer")
    inTypeScript.watch(pageFiles)
    const asked: string[] = []
    const load = async (path: string): Promise<void> => {
      asked.push(path)
      if (path === "/lib/deep/one") await filesystem.writeFile(path, "1")
      if (path === "/none/below") await filesystem.mkdirp(path)
    }
    filesystem.registerLazyPaths({ prefixes: ["/lib", "/none/below"] }, load)
    const serving = filesystem.servePending((file: PendingFile) => fill(root, file, TEXT))
    expect(await program("cat", "/lib/late")).toBe(TEXT)
    expect(await program("cat", "/lib/deep/one")).toBe("1")
    expect(await program("cat", "/lib/deep/none")).toBe("NOENT")
    expect(await program("cat", "/none/below/file")).toBe("NOENT")
    expect(asked).toEqual(["/lib/deep/one", "/lib/deep/none", "/none/below", "/none/below/file"])
    serving.dispose()
    let isStopped = false
    filesystem.servePending(async (_, signal) => {
      signal.addEventListener("abort", () => void (isStopped = true))
      await forever()
    })
    const reading = program("cat", "/lib/emptied")
    await Bun.sleep(5)
    expect(await program("empty", "/lib/emptied")).toBe("")
    expect(await reading).toBe("")
    await soon(() => isStopped)
    const inTheEnd = [inTypeScript.made(), answers.mock.calls.length]
    answers.mockRestore()
    expect(inTheEnd).toEqual([[], 0])
  },
)

async function fillTable({ filesystem, pageFiles }: Reader, held: number[]): Promise<void> {
  await filesystem.writeFile("/tmp/file", TEXT)
  const open = (): Promise<number> =>
    pageFiles.patient(() => {
      const beside = { acts: ActsAs.Itself }
      return pageFiles.inRust!.sure(pageFiles.inRust!.open("/tmp/file", OpenFlag.READ, 0, beside))
    })
  let handle = await open()
  for (; handle > 0; handle = await open()) held.push(handle)
  expect(handle).toBe(-KernelRows.Errno.MFILE)
}

async function withHandles<T>(reader: Reader, work: (fill: () => Promise<void>) => Promise<T>) {
  const held: number[] = []
  try {
    return await work(() => fillTable(reader, held))
  } finally {
    for (const each of held) expect(reader.pageFiles.close(each)).toBe(0)
  }
}

function withFullTable<T>(reader: Reader, work: () => Promise<T>): Promise<T> {
  return withHandles(reader, async (fill) => {
    await fill()
    return work()
  })
}

testInRust("a program hears that the page has too many files open to bring one more", async () => {
  const reader = await withLate()
  const { filesystem, program, root } = reader
  filesystem.servePending((file: PendingFile) => fill(root, file, TEXT))
  const result = await withFullTable(reader, () => program("cat", "/lib/late"))
  expect(result).toBe(`errno ${KernelRows.Errno.MFILE}`)
  expect(await program("cat", "/lib/late")).toBe(TEXT)
})

testInRust("a failed directory scan retries after a descriptor is freed", async () => {
  const reader = await start()
  await reader.filesystem.mkdirp("/lib/deep")
  const places = new Places(reader.pageFiles, () => ["/lib"])
  const failure = await withFullTable(reader, () => errnoOf(places.look()))
  const child = () => reader.pageFiles.inRust!.look("/lib/deep/x")
  expect(child()).toMatchObject({ canComeLater: false })
  await places.look()
  expect(child()).toMatchObject({ canComeLater: true })
  expect(failure).toBe(Errno.EMFILE)
})

testInRust("a waiting program hears EMFILE when its lazy prefix needs a new scan", async () => {
  const reader = await start()
  const { filesystem, program } = reader
  reader.lookNoMore()
  await filesystem.mkdirp("/lib")
  const asked: string[] = []
  filesystem.registerLazyPaths({ prefixes: ["/lib"] }, async (path) => {
    asked.push(path)
    await filesystem.writeFile(path, TEXT)
  })
  await program("stat", "/lib")
  await filesystem.mkdirp("/lib/sub")
  const result = await withFullTable(reader, () => program("cat", "/lib/x"))
  expect(result).toBe(`errno ${KernelRows.Errno.MFILE}`)
  expect(asked).toEqual([])
  expect(await program("cat", "/lib/x")).toBe(TEXT)
  expect(asked).toEqual(["/lib/x"])
})

testInRust("a waiting program hears EMFILE when the loader fills the table", async () => {
  const reader = await start()
  const { filesystem, program } = reader
  reader.lookNoMore()
  await filesystem.mkdirp("/lib")
  const asked: string[] = []
  const result = await withHandles(reader, async (fill) => {
    filesystem.registerLazyPaths({ prefixes: ["/lib"] }, async (path) => {
      asked.push(path)
      await filesystem.mkdirp("/lib/sub")
      await fill()
    })
    return program("cat", "/lib/x")
  })
  expect(asked).toEqual(["/lib/x"])
  expect(result).toBe(`errno ${KernelRows.Errno.MFILE}`)
})

testInRust("a program hears a directory path error after the page has waited", async () => {
  const { filesystem, program, pageFiles } = await start()
  await filesystem.mkdirp("/lib")
  const asked: string[] = []
  filesystem.registerLazyPaths({ prefixes: ["/lib"] }, async (path) => void asked.push(path))
  let attempts = 0
  pageFiles.inRust!.placeOf = () => (++attempts === 1 ? BLOCK : -StoreErrno.NAMETOOLONG)
  expect(await program("cat", "/lib/none")).toBe("NAMETOOLONG")
  expect(attempts).toBe(2)
  expect(asked).toEqual([])
})

testInRust("a directory in the place of the one that was seen is not marked", async () => {
  const { filesystem, pageFiles } = await start()
  const rust = pageFiles.inRust!
  const PLACE = "/lib/deep"
  const seen = async (): Promise<StoreStat> => {
    let stat: StoreStat | undefined
    await pageFiles.patient(() => {
      const facts = rust.look(PLACE)
      if (typeof facts !== "object") return rust.sure(facts)
      stat = facts.stat
      return 0
    })
    return stat!
  }
  const mark = (stat: StoreStat): Promise<number> =>
    pageFiles.patient(() => rust.awaitNames(PLACE, stat))
  const isMarked = (): unknown => rust.look(`${PLACE}/name`)
  await filesystem.mkdirp(PLACE)
  const first = await seen()
  await filesystem.remove(PLACE)
  await filesystem.mkdirp(PLACE)
  expect(await mark(first)).toBeLessThan(0)
  expect(isMarked()).toMatchObject({ canComeLater: false })
  expect(await mark(await seen())).toBe(0)
  expect(isMarked()).toMatchObject({ canComeLater: true })
})

testInRust(
  "a program asks again when its directory leaves memory while the page looks for it",
  async () => {
    const { filesystem, program, pageFiles, questions } = await start()
    await filesystem.mkdirp("/lib")
    const asked: string[] = []
    filesystem.registerLazyPaths({ prefixes: ["/lib"] }, async (path) => void asked.push(path))
    const rust = pageFiles.inRust!
    const placeOf = rust.placeOf.bind(rust)
    const identityOf = pageFiles.identityOf.bind(pageFiles)
    let hasLeft = false
    let isAnother = false
    rust.placeOf = (...given) => {
      const place = placeOf(...given)
      isAnother = !hasLeft && typeof place === "string"
      return place
    }
    // Another directory has the row then. The program finds its own one with its next look, and asks with the number of that.
    pageFiles.identityOf = (row) => {
      if (!isAnother) return identityOf(row)
      hasLeft = true
      isAnother = false
      return -1
    }
    expect(await program("cat", "/lib/none")).toBe("NOENT")
    expect([asked, questions()]).toEqual([["/lib/none"], 2])
  },
)
