/** The files of programs, when somebody else changes the same ones between two steps of the page. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { SystemImage } from "../../../../../kernel/late/system-image.ts"
import { Places } from "../../../../../kernel/page/api/catalog/places.ts"
import { ProgramConflictError } from "../../../../../kernel/page/types/programs.ts"
import { Core } from "../../../core/builds.ts"
import type { Beside } from "../../beside.ts"
import { endWorlds, failureOf, World } from "./world.ts"
import { chooseForFile } from "../../../scene.ts"

const chosen = await chooseForFile(afterAll)

afterEach(endWorlds)

const PATH = "/bin/tool"
const NO_PROGRAMS = { entries: [], bytes: new SharedArrayBuffer(0) }
const contents = (word: number, size: number) => ({ source: new Int32Array(8).fill(word), size })
const FIRST = contents(1, 1)
const SECOND = contents(2, 8)

/** `meanwhile` happens just before the page puts something at the path. */
async function placesWith(meanwhile: (beside: Beside) => void) {
  const world = new World()
  await world.runtime.programs.ready
  const between = world.placeFiles({ install: () => meanwhile(world.beside) })
  const image = new SystemImage(NO_PROGRAMS)
  return {
    world,
    places: new Places(between, image),
    before: new Places(world.placeFiles(), image),
  }
}

test("a program's file that is removed at this moment doesn't come back", async () => {
  const { world, places, before } = await placesWith(({ root }) => root.unlink(PATH))
  expect(await before.take(PATH, FIRST)).toBe(true)
  expect(await places.change(PATH, FIRST, SECOND)).toBeUndefined()
  expect(await world.mode(PATH)).toBeUndefined()
})
test("a link that somebody puts there at this moment stays, and the installation hears of it", async () => {
  const { world, places } = await placesWith(({ root }) => root.symlink("/etc", PATH))
  expect(await failureOf(places.take(PATH, FIRST))).toBeInstanceOf(ProgramConflictError)
  await places.leave(PATH)
  expect(world.beside.root.readlink(PATH)).toBe("/etc")
})

const inRust = test.skipIf(chosen === Core.TYPESCRIPT)

/** Let a program change the file after the page decided to remove it. */
async function leaveDuring(change: (beside: Beside, attempt: number) => void) {
  const world = new World()
  await world.runtime.programs.ready
  const files = world.placeFiles()
  let attempts = 0
  const places = new Places(
    {
      ...files,
      unlink(from, path) {
        if (++attempts > 3) throw new Error("unlink keeps retrying")
        change(world.beside, attempts)
        return files.unlink(from, path)
      },
    },
    new SystemImage(NO_PROGRAMS),
  )
  await places.take(PATH, FIRST)
  await places.leave(PATH)
  expect(attempts).toBe(1)
  return world
}

inRust("changing the mode at each unlink cannot keep an installed program in place", async () => {
  const world = await leaveDuring(({ root }, attempt) => {
    expect(root.chmod(PATH, attempt % 2 ? 0o711 : 0o755)).toBe(0)
  })
  expect(await world.mode(PATH)).toBeUndefined()
})

inRust("a program that writes over the installed file keeps its changes", async () => {
  const world = await leaveDuring(({ root }) => root.put(PATH, new Uint8Array([42])))
  expect(await world.runtime.filesystem.readFile(PATH)).toEqual(new Uint8Array([42]))
})
