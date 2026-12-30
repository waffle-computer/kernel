/** `registerLazyPaths`: files that a loader puts there when a program first looks for them. */
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test"
import { Making, type Order } from "../../../../../kernel/core/making.ts"
import type { LazyPathMaterializer } from "../../../../../kernel/page/types/files.ts"
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { isInRust } from "../../../core/files.ts"
import { endAll, forever, looked, type Reader, soon, start } from "./reader.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

/** A program that makes it would ask for it first. */
const OWN: readonly Order[] = [{ kind: Making.DIRECTORY, path: "/lib/own" }]
afterEach(async () => {
  await endAll()
  mock.restore()
})

/** What a loader of a product has, by path. It writes only what is there, and notes what it was asked for. */
function loaderOf({ filesystem }: Reader, files: Readonly<Record<string, string>>) {
  const asked: string[] = []
  const load: LazyPathMaterializer = async (path) => {
    asked.push(path)
    const known = Object.entries(files).filter(
      ([name]) => name === path || name.startsWith(`${path}/`),
    )
    // A directory brings the names of its files, as unpacking a part of an archive does.
    for (const [name, text] of known) {
      await filesystem.mkdirp(name.slice(0, name.lastIndexOf("/")) || "/")
      if (name === path) await filesystem.writeFile(name, text)
    }
  }
  return { asked, load }
}

test("a program finds what the loader brings, and asks only once", async () => {
  const reader = await start()
  const { filesystem, program } = reader
  await filesystem.mkdirp("/lib")
  const { asked, load } = loaderOf(reader, { "/lib/one": "1", "/lib/deep/two": "22" })
  const lazy = filesystem.registerLazyPaths({ prefixes: ["/lib/"] }, load)
  expect(await program("cat", "/lib/one")).toBe("1")
  expect(await program("cat", "/lib/deep/two")).toBe("22")
  expect(asked).toEqual(["/lib/one", "/lib/deep", "/lib/deep/two"])
  expect(await program("stat", "/lib/one")).toBe("1")
  expect(await program("cat", "/lib/deep/two")).toBe("22")
  expect(asked.length).toBe(3)
  // A name that nobody has is asked for each time, because it can come later.
  expect(await program("cat", "/lib/none")).toBe("NOENT")
  expect(await program("cat", "/lib/none")).toBe("NOENT")
  expect(asked.slice(3)).toEqual(["/lib/none", "/lib/none"])
  // The page looks at what is there, and starts no loader.
  expect(await filesystem.stat("/lib/other")).toBeUndefined()
  expect(asked.length).toBe(5)
  expect(await program("cat", "/library")).toBe("NOENT")
  expect(await program("cat", "/tmp/none")).toBe("NOENT")
  expect(asked.length).toBe(5)
  lazy.dispose()
  expect(await program("cat", "/lib/none")).toBe("NOENT")
  expect(asked.length).toBe(5)
})

test("a program looks into a new directory without waiting for the page's next look", async () => {
  const reader = await start()
  const { filesystem, program, lookNoMore } = reader
  await filesystem.mkdirp("/lib")
  const { asked, load } = loaderOf(reader, { "/lib/deep/file": "text" })
  filesystem.registerLazyPaths({ prefixes: ["/lib"] }, load)
  await program("stat", "/lib")
  lookNoMore()
  expect(await program("cat", "/lib/deep/file")).toBe("text")
  expect(asked).toEqual(["/lib/deep", "/lib/deep/file"])
})

test("nobody is asked for a name that has come before its question is looked at", async () => {
  const reader = await start()
  const { filesystem, program, pending } = reader
  await filesystem.mkdirp("/lib")
  const { asked, load } = loaderOf(reader, { "/lib/file": "the loader's" })
  filesystem.registerLazyPaths({ prefixes: ["/lib"] }, load)
  await program("stat", "/lib")
  const ask = pending.ask.bind(pending)
  spyOn(pending, "ask").mockImplementation((question) => {
    void filesystem.writeFile("/lib/file", "a program's").then(() => ask(question))
  })
  expect(await program("cat", "/lib/file")).toBe("a program's")
  expect(await filesystem.readText("/lib/file")).toBe("a program's")
  expect(asked).toEqual([])
})

test("a loader isn't asked any more once its registration has ended", async () => {
  const { filesystem, program } = await start()
  await filesystem.mkdirp("/lib")
  const go = Promise.withResolvers<void>()
  const asked: string[] = []
  const loader = (name: string, work: () => Promise<void>) =>
    filesystem.registerLazyPaths({ prefixes: ["/lib"] }, async () => {
      asked.push(name)
      await work()
    })
  loader("first", () => go.promise)
  const second = loader("second", () => Promise.reject(new Error("its owner is gone")))
  const reading = program("cat", "/lib/file")
  await soon(() => asked.length === 1)
  second.dispose()
  go.resolve()
  expect(await reading).toBe("NOENT")
  expect(asked).toEqual(["first"])
})

test.skipIf(!isInRust())("a vanished directory does not block another lazy prefix", async () => {
  const reader = await start()
  const { filesystem, program, pageFiles, beside } = reader
  reader.lookNoMore()
  await filesystem.mkdirp("/lib/gone")
  await filesystem.mkdirp("/lib/other")
  const reported = spyOn(globalThis, "reportError").mockImplementation(() => {})
  const rust = pageFiles.inRust!
  const open = rust.open.bind(rust)
  let scans = 0
  rust.open = (...given) => {
    if (given[0] === "/lib/gone" && ++scans === 1) expect(beside.system.rmdir("/lib/gone")).toBe(0)
    return open(...given)
  }
  const { asked, load } = loaderOf(reader, {
    "/lib/other/file": "other",
    "/lib/gone/deep/file": "back",
  })
  filesystem.registerLazyPaths({ prefixes: ["/lib/gone", "/lib/other"] }, load)
  expect(await program("cat", "/lib/other/file")).toBe("other")
  expect(scans).toBe(1)
  await filesystem.mkdirp("/lib/gone/deep")
  filesystem.registerLazyPaths({ prefixes: ["/lib/gone"] }, load)
  expect(await program("cat", "/lib/gone/deep/file")).toBe("back")
  expect(scans).toBeGreaterThan(1)
  expect(asked).toEqual(["/lib/other/file", "/lib/gone/deep/file"])
  expect(reported).not.toHaveBeenCalled()
})

test("programs go on when a directory can't be read, and find its names after the next look", async () => {
  const reader = await start()
  const { filesystem, program, pageFiles } = reader
  await filesystem.mkdirp("/lib/broken")
  const reported = spyOn(globalThis, "reportError").mockImplementation(() => {})
  const reads = spyOn(pageFiles, "readdir").mockReturnValueOnce(-StoreErrno.IO)
  const { asked, load } = loaderOf(reader, { "/lib/broken/file": "text" })
  filesystem.registerLazyPaths({ prefixes: ["/lib"] }, load)
  expect(await program("stat", "/tmp")).toMatch(/^\d+$/)
  expect(reads.mock.results[0]?.value).toBe(-StoreErrno.IO)
  await soon(() => reported.mock.calls.length === 1)
  await looked()
  expect(await program("cat", "/lib/broken/file")).toBe("text")
  expect(asked).toEqual(["/lib/broken/file"])
  expect(reported.mock.calls).toEqual([[expect.objectContaining({ errno: Errno.EIO })]])
})

test("a prefix that isn't there is asked for first, however it is written", async () => {
  const reader = await start()
  const { filesystem, program } = reader
  const { asked, load } = loaderOf(reader, { "/a/b/c/file": "text", "/exact": "x" })
  filesystem.registerLazyPaths({ prefixes: ["a//./b/x/../c/", "/exact"] }, load)
  expect(await program("cat", "/a/b/c/file")).toBe("text")
  expect(asked).toEqual(["/a/b/c", "/a/b/c/file"])
  expect(await program("cat", "/exact")).toBe("x")
  expect(asked.slice(2)).toEqual(["/exact"])
})

test("links lead to the same names, wherever they point by then", async () => {
  const reader = await start()
  const { filesystem, program, beside } = reader
  await filesystem.mkdirp("/v1/lib")
  await filesystem.mkdirp("/v2/lib")
  beside.root.symlink("/v1", "/current")
  const all = { "/current/lib/a": "a", "/current/lib/b": "b" }
  const { asked, load } = loaderOf(reader, all)
  filesystem.registerLazyPaths({ prefixes: ["/current/lib"] }, load)
  expect(await program("cat", "/v1/lib/a")).toBe("a")
  expect(asked).toEqual(["/current/lib/a"])
  expect(await filesystem.readText("/v1/lib/a")).toBe("a")
  expect(beside.root.unlink("/current")).toBe(0)
  beside.root.symlink("/v2", "/current")
  await looked()
  expect(await program("cat", "/current/lib/b")).toBe("b")
  expect(await filesystem.readText("/v2/lib/b")).toBe("b")
  expect(await program("cat", "/v1/lib/b")).toBe("NOENT")
})

test("several loaders are asked in their order until the name is there", async () => {
  const reader = await start()
  const { filesystem, program } = reader
  await filesystem.mkdirp("/lib")
  const order: string[] = []
  const loader =
    (name: string, work: LazyPathMaterializer): LazyPathMaterializer =>
    async (path, signal) => {
      order.push(name)
      await work(path, signal)
    }
  const nothing = () => Promise.resolve()
  const missing = () => Promise.reject(new VfsErrnoError(Errno.ENOENT))
  const bring = (path: string) => filesystem.writeFile(path, "here")
  for (const [name, work] of Object.entries({ nothing, missing, bring, last: bring }))
    filesystem.registerLazyPaths({ prefixes: ["/lib"] }, loader(name, work))
  expect(await program("cat", "/lib/file")).toBe("here")
  expect(order).toEqual(["nothing", "missing", "bring"])
})

test("a program hears what went wrong, and the next one asks again", async () => {
  const { filesystem, program } = await start()
  await filesystem.mkdirp("/lib")
  const errors = [new Error("network"), new VfsErrnoError(Errno.EACCES)]
  filesystem.registerLazyPaths({ prefixes: ["/lib"] }, async (path) => {
    const error = errors.shift()
    if (error) throw error
    await filesystem.writeFile(path, "here")
  })
  expect(await program("cat", "/lib/file")).toBe("IO")
  expect(await program("cat", "/lib/file")).toBe("ACCES")
  expect(await program("cat", "/lib/file")).toBe("here")
})

/** A loader that never ends, and what it was asked. */
async function stuck(prefixes: readonly string[]) {
  const reader = await start()
  for (const prefix of prefixes) await reader.filesystem.mkdirp(prefix)
  const calls: { readonly path: string; readonly signal: AbortSignal }[] = []
  const lazy = reader.filesystem.registerLazyPaths({ prefixes }, async (path, signal) => {
    calls.push({ path, signal })
    await forever()
  })
  return { ...reader, lazy, calls }
}

test("programs share one call, which stops with the last of them", async () => {
  const { program, calls } = await stuck(["/lib"])
  const [one, other] = [new AbortController(), new AbortController()]
  const first = program("cat", "/lib/file", one.signal)
  const second = program("stat", "/lib/file", other.signal)
  await soon(() => calls.length === 1)
  await Bun.sleep(50)
  one.abort()
  expect(await first).toBe("killed")
  await Bun.sleep(50)
  expect(calls.map(({ signal }) => signal.aborted)).toEqual([false])
  other.abort()
  expect(await second).toBe("killed")
  await soon(() => calls[0]!.signal.aborted)
  expect(calls.length).toBe(1)
})

test("whoever waits below a prefix that is complete looks again at once, and others go on waiting", async () => {
  const { filesystem, program, lazy, calls } = await stuck(["/lib", "/other"])
  const there = program("cat", "/lib/file")
  const missing = program("cat", "/lib/none")
  const waiting = program("cat", "/other/file")
  await soon(() => calls.length === 3)
  await filesystem.writeFile("/lib/file", "all")
  lazy.markMaterialized({ prefixes: ["/lib/"] })
  expect(await there).toBe("all")
  expect(await missing).toBe("NOENT")
  const other = calls.find(({ path }) => path === "/other/file")!
  expect(calls.map(({ signal }) => signal.aborted)).toEqual(calls.map((call) => call !== other))
  expect(await program("cat", "/lib/none")).toBe("NOENT")
  expect(calls.length).toBe(3)
  lazy.dispose()
  expect(await waiting).toBe("NOENT")
  expect(other.signal.aborted).toBe(true)
})

test("directories that others make below a prefix are lazy too", async () => {
  const reader = await start()
  const { filesystem, program, questions } = reader
  await filesystem.mkdirp("/lib")
  const { asked, load } = loaderOf(reader, { "/lib/own/file": "text" })
  filesystem.registerLazyPaths({ prefixes: ["/lib"] }, load)
  await program("stat", "/lib")
  reader.beside.make(OWN)
  await looked()
  expect(await program("cat", "/lib/own/file")).toBe("text")
  expect(asked).toEqual(["/lib/own/file"])
  expect(questions()).toBe(1)
})

test("a look that failed is made again, although no name has changed since", async () => {
  const reader = await start()
  const { filesystem, program, beside, pageFiles } = reader
  await filesystem.mkdirp("/lib")
  const { asked, load } = loaderOf(reader, { "/lib/own/file": "text" })
  filesystem.registerLazyPaths({ prefixes: ["/lib"] }, load)
  await program("stat", "/lib")
  await looked()
  const reads = spyOn(pageFiles, "readdir").mockReturnValueOnce(-StoreErrno.IO)
  beside.make(OWN)
  await soon(() => reads.mock.calls.length > 0)
  expect(reads.mock.results[0]?.value).toBe(-StoreErrno.IO)
  await looked()
  expect(await program("cat", "/lib/own/file")).toBe("text")
  expect(asked).toEqual(["/lib/own/file"])
})

test("wrong registrations are refused, and a runtime ends while a loader never does", async () => {
  const { filesystem, program, runtime, calls } = await stuck(["/lib"])
  const { registerLazyPaths } = filesystem
  expect(() => registerLazyPaths({ prefixes: ["/lib"] }, undefined as never)).toThrow(TypeError)
  expect(() => registerLazyPaths(undefined as never, forever)).toThrow(TypeError)
  const waiting = program("cat", "/lib/file").catch(() => "over")
  await soon(() => calls.length === 1)
  await runtime.dispose()
  expect(["killed", "over"]).toContain(await waiting)
  expect(calls[0]!.signal.aborted).toBe(true)
  expect(() => registerLazyPaths({ prefixes: ["/lib"] }, forever)).toThrow()
})
