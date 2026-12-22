import { afterEach, describe, expect, test } from "bun:test"
import type { DescriptorTable } from "../core/descriptors.js"
import { createRuntime, type Runtime } from "../index.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js"
import { pageLinks } from "./fixtures/page-links.js"
import { createProgramShell } from "./fixtures/program-shell.js"
import { wasiCat } from "./fixtures/wasi-cat.js"

const TEXT = "printed by a lazy program\n"
const EIO = 29
const ENOENT = 44
const PROGRAM = "/opt/lazy/bin/cat"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of cleanups.splice(0).toReversed()) await stop()
})

interface Case {
  readonly path: string
  readonly links: Readonly<Record<string, string>>
  /** Links the loader puts in place, instead of the program, when it is asked for their name. */
  readonly lazyLinks?: Readonly<Record<string, string>>
  readonly directories?: readonly string[]
  readonly loaded?: readonly string[]
  /** The loader fails with this error. */
  readonly failing?: ErrnoCode
}

/** A page whose loader fetches the program below `/opt/lazy`, and the names it was asked for. */
async function lazyProgram({ links, lazyLinks = {}, directories = [], failing }: Case) {
  const runtime = createRuntime({ filesystem: { storage: "memory" } })
  cleanups.push(() => runtime.dispose())
  const { filesystem } = runtime
  await filesystem.ready()
  const linker = pageLinks(filesystem.connect(filesystem.createIdentity()))
  cleanups.push(() => linker.dispose())
  for (const directory of ["/usr/bin", "/tmp"].concat(directories)) {
    await filesystem.mkdirp(directory)
  }
  await filesystem.writeFile("/tmp/text", TEXT)
  await filesystem.writeFile("/tmp/script", "#!/usr/bin/cat\n", { mode: 0o755 })
  for (const [name, target] of Object.entries(links)) await linker.link(target, name)
  const loaded: string[] = []
  filesystem.registerLazyPaths({ prefixes: ["/opt/lazy"] }, async (name) => {
    loaded.push(name)
    if (failing) throw new VfsErrnoError(failing, "The loader failed")
    await filesystem.mkdirp(name.slice(0, name.lastIndexOf("/")))
    const target = lazyLinks[name]
    if (target) await linker.link(target, name)
    else await filesystem.writeFile(name, wasiCat(), { mode: 0o755 })
  })
  return { runtime, loaded }
}

async function guestShell(runtime: Runtime) {
  const tables: DescriptorTable[] = []
  cleanups.push(() => {
    for (const table of tables) table.dispose()
  })
  return createProgramShell(runtime, tables)
}

const cases: Readonly<Record<string, Case>> = {
  "a relative link": {
    path: "/usr/bin/cat",
    links: { "/usr/bin/cat": "../../opt/lazy/bin/cat" },
    directories: ["/opt/lazy/bin"],
  },
  "an absolute link": {
    path: "/usr/bin/cat",
    links: { "/usr/bin/cat": PROGRAM },
    directories: ["/opt/lazy/bin"],
  },
  "a link whose target's directory is missing too": {
    path: "/usr/bin/cat",
    links: { "/usr/bin/cat": PROGRAM },
  },
  "a link to the directory": {
    path: "/usr/lazy/cat",
    links: { "/usr/lazy": "/opt/lazy/bin" },
    directories: ["/opt/lazy/bin"],
  },
  "a link that is loaded too": {
    path: "/usr/bin/cat",
    links: { "/usr/bin/cat": "/opt/lazy/alias" },
    lazyLinks: { "/opt/lazy/alias": "bin/cat" },
    loaded: ["/opt/lazy/alias", PROGRAM],
  },
}

describe("a program that is loaded when it is looked up", () => {
  for (const [name, one] of Object.entries(cases)) {
    const names = one.loaded ?? [PROGRAM]

    test(`runs through ${name}`, async () => {
      const { runtime, loaded } = await lazyProgram(one)
      const { exit, stdout } = await runtime.run(one.path, ["/tmp/text"])
      expect(exit).toMatchObject({ kind: "exited", code: 0 })
      expect(new TextDecoder().decode(stdout.bytes)).toBe(TEXT)
      expect(loaded).toEqual([...names])
    })

    test(`is found and spawned by a guest through ${name}`, async () => {
      const { runtime, loaded } = await lazyProgram(one)
      const shell = await guestShell(runtime)
      expect(await shell.access(one.path)).toBe(0)
      expect(loaded).toEqual([...names])
      const exit = await shell.exec(one.path, ["cat", "/tmp/text"])
      expect(exit).toMatchObject({ kind: "exited", code: 0 })
      expect(shell.output.join("")).toBe(TEXT)
      expect(loaded).toEqual([...names])
    })
  }

  test("runs as the interpreter a script names through a link", async () => {
    const { runtime, loaded } = await lazyProgram(cases["an absolute link"]!)
    const shell = await guestShell(runtime)
    const exit = await shell.exec("/tmp/script", ["/tmp/script"])
    expect(exit).toMatchObject({ kind: "exited", code: 0 })
    expect(shell.output.join("")).toBe("#!/usr/bin/cat\n")
    expect(loaded).toEqual([PROGRAM])
  })

  test.each([
    ["ENOENT", Errno.ENOENT, ENOENT],
    ["EIO", Errno.EIO, EIO],
  ])(
    "is reported with %s after one call when the loader fails with it",
    async (_, failing, errno) => {
      const { runtime, loaded } = await lazyProgram({ ...cases["an absolute link"]!, failing })
      const shell = await guestShell(runtime)
      expect(await shell.access("/usr/bin/cat")).toBe(-errno)
      expect(loaded).toEqual([PROGRAM])
    },
  )

  test.each([
    ["/usr/bin/none", 0],
    ["/opt/lazy/bin/none", 1],
  ])("is reported missing at %s after %i calls", async (path, calls) => {
    const { runtime, loaded } = await lazyProgram({ path, links: {}, failing: Errno.ENOENT })
    const shell = await guestShell(runtime)
    expect(await shell.access(path)).toBe(-ENOENT)
    expect(loaded).toHaveLength(calls)
  })
})
