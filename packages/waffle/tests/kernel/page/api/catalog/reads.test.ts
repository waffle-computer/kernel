/** The page reads the files of installed programs, also those that nobody has run yet. */
import { afterEach, expect, test } from "bun:test"
import type { ProgramPackage } from "../../../../../kernel/page/types/programs.ts"
import { endWorlds, failureOf, Tool, TOOL_PATHS, wasmOf, World } from "./world.ts"

afterEach(endWorlds)

const BYTES = wasmOf(700_000, 7)
type Read = (world: World, directory: string, name: string) => Promise<Uint8Array | undefined>
const WAYS: readonly (readonly [string, Read])[] = [
  [
    "the whole file",
    ({ runtime }, directory, name) => runtime.filesystem.readFile(`${directory}/${name}`),
  ],
  [
    "an open file",
    async ({ runtime }, directory, name) => {
      const root = await runtime.filesystem.root(directory)
      const file = await root.open(name, { access: "read" })
      const into = new Uint8Array(BYTES.length + 1)
      const count = await file.read(into)
      await file.close()
      return into.slice(0, count)
    },
  ],
  [
    "a revision",
    async ({ runtime }, directory, name) => {
      const root = await runtime.filesystem.root(directory)
      const reader = await root.openRevision(name)
      const into = new Uint8Array(Number(reader.size))
      await reader.read(into, 0n)
      await reader.close()
      return into
    },
  ],
]
const added = async (pkg: ProgramPackage): Promise<World> => {
  const world = new World()
  await world.runtime.programs.onDemand(pkg)
  return world
}

for (const path of TOOL_PATHS)
  test.each(WAYS)(`the page reads ${path}, which nobody has loaded, as %s`, async (_, read) => {
    const tool = new Tool({ bytes: BYTES })
    const world = await added(tool.pkg)
    const at = path.lastIndexOf("/")
    const [directory, name] = [path.slice(0, at), path.slice(at + 1)]
    expect(await read(world, directory, name)).toEqual(BYTES)
    expect(await read(world, directory, name)).toEqual(BYTES)
    expect(tool.loads).toBe(1)
  })
test.each(WAYS)(
  "%s of a program that can't be loaded can't be read, and the next read tries again",
  async (_, read) => {
    const tool = new Tool({ bytes: BYTES, failures: 1 })
    const world = await added(tool.pkg)
    expect(await failureOf(read(world, "/usr/bin", "tool"))).toBeInstanceOf(Error)
    expect(await read(world, "/usr/bin", "tool")).toEqual(BYTES)
  },
)
