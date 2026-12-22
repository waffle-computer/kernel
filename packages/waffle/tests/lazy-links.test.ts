import { afterEach, describe, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import type { LazyLookup, LazyLookupRequest } from "./fixtures/lazy-links-worker.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js"
import { pageLinks } from "./fixtures/page-links.js"

const FILE = 4
const EIO = 29
const ENOENT = 44
const TEXT = "loaded"
const LOOKUPS: readonly (readonly [LazyLookup, unknown])[] = [
  ["stat", FILE],
  ["open", TEXT],
  ["create", TEXT],
  ["probe", true],
  ["access", 0],
  ["statfs", 0],
  ["pathOnly", FILE],
]

/** What each lookup reports when the loader fails with `EIO`, and when nothing is there. */
const failures = (errno: number): readonly (readonly [LazyLookup, unknown])[] => [
  ["stat", -errno],
  ["open", -errno],
  ["probe", false],
  ["access", errno],
  ["statfs", errno],
  ["pathOnly", -errno],
]
const FAILURES = failures(EIO).concat([["create", -EIO]])
const MISSES = failures(ENOENT)

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of cleanups.splice(0).toReversed()) await stop()
})

interface Case {
  readonly preopen: string
  readonly path: string
  readonly links: Readonly<Record<string, string>>
  /** Links the loader puts in place, instead of a file, when it is asked for their name. */
  readonly lazyLinks?: Readonly<Record<string, string>>
  readonly directories: readonly string[]
  readonly prefix?: string | readonly string[]
  /** The loader finds nothing, or only the file with this name. */
  readonly unknown?: boolean | string
  /** The loader fails with these errors for these names, or with one for every name. */
  readonly failing?: Readonly<Record<string, ErrnoCode>> | ErrnoCode
}

/** What a guest gets from `lookup`, and the names the loader was asked for on the way. */
async function look(lookup: LazyLookup, { preopen, path, links, lazyLinks = {}, ...rest }: Case) {
  const page = new SharedFilesystem({
    storage: "memory",
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
  })
  cleanups.push(() => page.dispose())
  const linker = pageLinks(page.fork())
  cleanups.push(() => linker.dispose())
  for (const directory of rest.directories) await page.mkdirp(directory)
  for (const [name, target] of Object.entries(links)) await linker.link(target, name)
  const loaded: string[] = []
  page.registerLazyPaths({ prefixes: [rest.prefix ?? "/work/lazy"].flat() }, async (name) => {
    loaded.push(name)
    const { failing } = rest
    const errno = typeof failing === "object" ? failing[name] : failing
    if (errno) throw new VfsErrnoError(errno, "The loader failed")
    if (rest.unknown && rest.unknown !== name) return
    await page.mkdirp(name.slice(0, name.lastIndexOf("/")))
    const target = lazyLinks[name]
    if (target) await linker.link(target, name)
    else await page.writeFile(name, TEXT)
  })
  const connection = page.fork()
  const worker = new Worker(new URL("./fixtures/lazy-links-worker.ts", import.meta.url).href)
  cleanups.push(() => worker.terminate())
  const reply = new Promise<{ value?: unknown; error?: string }>((resolve, reject) => {
    worker.onmessage = (event) => resolve(event.data)
    worker.onerror = reject
  })
  const request: LazyLookupRequest = { connection, preopen, path, lookup }
  worker.postMessage(request, [connection.port])
  const { value, error } = await reply
  if (error) throw new Error(error)
  return { value, loaded }
}

const FILE_NAME = "/work/lazy/pkg/file"
const PKG = ["/work/lazy/pkg"]
const WORK = ["/work"]

const cases: Readonly<Record<string, Case>> = {
  "a relative link": {
    preopen: "/",
    path: "work/link",
    links: { "/work/link": "lazy/pkg/file" },
    directories: PKG,
  },
  "an absolute link": {
    preopen: "/",
    path: "work/link",
    links: { "/work/link": FILE_NAME },
    directories: PKG,
  },
  "two links": {
    preopen: "/",
    path: "work/link",
    links: { "/work/link": "/work/next", "/work/next": "lazy/pkg/file" },
    directories: PKG,
  },
  "a link whose target's directory is missing too": {
    preopen: "/",
    path: "work/link",
    links: { "/work/link": FILE_NAME },
    directories: WORK,
  },
  "a link to the directory": {
    preopen: "/",
    path: "work/dir/file",
    links: { "/work/dir": "lazy/pkg" },
    directories: PKG,
  },
  "a link, without a / preopen": {
    preopen: "/work",
    path: "link",
    links: { "/work/link": "lazy/pkg/file" },
    directories: PKG,
  },
  "a link whose target's directory is missing too, without a / preopen": {
    preopen: "/work",
    path: "link",
    links: { "/work/link": "lazy/pkg/file" },
    directories: WORK,
  },
  "a link to the directory, without a / preopen": {
    preopen: "/work",
    path: "dir/file",
    links: { "/work/dir": "lazy/pkg" },
    directories: PKG,
  },
}

describe("a file that is loaded when it is looked up", () => {
  for (const [name, one] of Object.entries(cases)) {
    for (const [lookup, value] of LOOKUPS) {
      test(`is loaded once by ${lookup} through ${name}`, async () => {
        expect(await look(lookup, one)).toEqual({ value, loaded: [FILE_NAME] })
      })
    }
  }

  for (const preopen of ["/", "/work"]) {
    for (const [lookup, value] of LOOKUPS) {
      test(`is loaded by ${lookup} through a link that is loaded too, from ${preopen}`, async () => {
        const seen = await look(lookup, {
          preopen,
          path: preopen === "/" ? "work/link" : "link",
          links: { "/work/link": "lazy/alias" },
          lazyLinks: { "/work/lazy/alias": "pkg/file" },
          directories: PKG,
        })
        expect(seen).toEqual({ value, loaded: ["/work/lazy/alias", FILE_NAME] })
      })
    }
  }

  test.each(["stat", "open", "probe"] as const)(
    "is reported missing by %s after the loader was asked once",
    async (lookup) => {
      const seen = await look(lookup, { ...cases["two links"]!, unknown: true })
      expect(seen).toEqual({ value: lookup === "probe" ? false : -ENOENT, loaded: [FILE_NAME] })
    },
  )

  test.each(LOOKUPS)("is loaded by %s when only the link is registered", async (lookup, value) => {
    const seen = await look(lookup, {
      preopen: "/",
      path: "work/dir/file",
      links: { "/work/dir": "elsewhere" },
      directories: ["/work/elsewhere"],
      prefix: "/work/dir",
    })
    expect(seen).toEqual({ value, loaded: ["/work/dir/file"] })
  })

  // `/lib` is a link to `/usr/lib` on most Linux systems, and programs are linked to `/lib/...`.
  const libraries = { "/lib": "usr/lib" }
  const byLibraryName: Readonly<Record<string, Case>> = {
    "a link to it": {
      preopen: "/",
      path: "app/l",
      links: { ...libraries, "/app/l": "/lib/x.so" },
      directories: ["/usr/lib", "/app"],
      prefix: "/lib",
    },
    "two links to it": {
      preopen: "/",
      path: "app/l",
      links: { ...libraries, "/app/l": "m", "/app/m": "../lib/x.so" },
      directories: ["/usr/lib", "/app"],
      prefix: "/lib",
    },
  }
  for (const [name, one] of Object.entries(byLibraryName)) {
    test.each(LOOKUPS)(
      `is loaded below a linked prefix by %s through ${name}`,
      async (lookup, value) => {
        expect(await look(lookup, one)).toEqual({ value, loaded: ["/lib/x.so"] })
      },
    )
  }

  test.each(LOOKUPS)(
    "is loaded below a linked prefix by %s through a link beside it",
    async (lookup, value) => {
      const seen = await look(lookup, {
        preopen: "/",
        path: "lib/l.so",
        links: { ...libraries, "/usr/lib/l.so": "x.so" },
        directories: ["/usr/lib"],
        prefix: "/lib",
        unknown: "/lib/x.so",
      })
      expect(seen).toEqual({ value, loaded: ["/lib/l.so", "/lib/x.so"] })
    },
  )

  test.each(LOOKUPS)(
    "is loaded below a linked prefix by %s without a / preopen",
    async (lookup, value) => {
      const seen = await look(lookup, {
        preopen: "/work",
        path: "l",
        links: { "/work/lib": "real", "/work/l": "lib/x" },
        directories: ["/work/real"],
        prefix: "/work/lib",
      })
      expect(seen).toEqual({ value, loaded: ["/work/lib/x"] })
    },
  )

  for (const prefix of ["/", ["/work/dir", "/work/else"]]) {
    test.each(LOOKUPS)(
      `is loaded by %s by any of its names below ${prefix}`,
      async (lookup, value) => {
        const one: Case = {
          preopen: "/",
          path: "work/dir/file",
          links: { "/work/dir": "else" },
          directories: ["/work/else"],
          prefix,
        }
        const asked = await look(lookup, { ...one, unknown: "/work/dir/file" })
        expect(asked).toEqual({ value, loaded: ["/work/dir/file"] })
        const landing = await look(lookup, { ...one, unknown: "/work/else/file" })
        expect(landing).toEqual({ value, loaded: ["/work/dir/file", "/work/else/file"] })
      },
    )
  }

  const twoNames: Case = {
    preopen: "/",
    path: "work/dir/file",
    links: { "/work/dir": "else" },
    directories: ["/work/else"],
    prefix: ["/work/dir", "/work/else"],
  }

  test.each(LOOKUPS)(
    "is loaded by %s after the loader said ENOENT for another name",
    async (lookup, value) => {
      const failing = { "/work/dir/file": Errno.ENOENT }
      const seen = await look(lookup, { ...twoNames, failing })
      expect(seen).toEqual({ value, loaded: ["/work/dir/file", "/work/else/file"] })
    },
  )

  test.each(FAILURES)("%s reports the first load that fails, and stops", async (lookup, value) => {
    const seen = await look(lookup, { ...twoNames, failing: Errno.EIO })
    expect(seen).toEqual({ value, loaded: ["/work/dir/file"] })
  })

  test.each(FAILURES)("%s reports a failure that follows an ENOENT", async (lookup, value) => {
    const failing = { "/work/dir/file": Errno.ENOENT, "/work/else/file": Errno.EIO }
    const seen = await look(lookup, { ...twoNames, failing })
    expect(seen).toEqual({ value, loaded: ["/work/dir/file", "/work/else/file"] })
  })

  test.each(FAILURES)("%s asks a loader that fails once for 40 links", async (lookup, value) => {
    const links = Object.fromEntries(
      Array.from({ length: 40 }, (_, at) => [`/work/l${at}`, `l${at + 1}`]),
    )
    const chain = { preopen: "/", path: "work/l0", links, directories: WORK, prefix: "/" }
    const seen = await look(lookup, { ...chain, failing: Errno.EIO })
    expect(seen).toEqual({ value, loaded: ["/work/l0"] })
  })

  const misses: Readonly<Record<string, Case & { readonly asked: readonly string[] }>> = {
    "when it is missing outside the prefixes": {
      preopen: "/",
      path: "usr/lib/none",
      links: {},
      directories: ["/usr/lib"],
      prefix: "/opt",
      asked: [],
    },
    "when it is missing below a prefix": {
      preopen: "/",
      path: "usr/lib/none",
      links: {},
      directories: ["/usr/lib"],
      prefix: "/usr/lib",
      asked: ["/usr/lib/none"],
    },
    "when it is missing below a prefix that is a link": {
      preopen: "/",
      path: "lib/none",
      links: { "/lib": "usr/lib" },
      directories: ["/usr/lib"],
      prefix: "/lib",
      asked: ["/lib/none"],
    },
  }
  for (const [name, { asked, ...one }] of Object.entries(misses)) {
    test.each(MISSES)(`is asked for once per request by %s ${name}`, async (lookup, value) => {
      const seen = await look(lookup, { ...one, unknown: true })
      // `path_access` and `path_statfs` send a second request to tell what is missing.
      const requests = lookup === "access" || lookup === "statfs" ? 2 : 1
      const loaded = Array.from({ length: requests }, () => asked).flat()
      expect(seen).toEqual({ value, loaded })
    })
  }

  test.each(["stat", "open", "probe"] as const)(
    "is not looked for by %s outside the guest's directory",
    async (lookup) => {
      const links = { "/work/in/link": "gone/../../../lazy/s" }
      for (const path of ["link", "gone/../../../lazy/s"]) {
        const one = { preopen: "/work/in", path, links, directories: ["/work/in"], prefix: "/lazy" }
        const missing = lookup === "probe" ? false : -ENOENT
        expect(await look(lookup, one)).toEqual({ value: missing, loaded: [] })
      }
    },
  )
})
