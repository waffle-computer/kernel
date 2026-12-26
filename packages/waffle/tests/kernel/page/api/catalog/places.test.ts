/** The files of programs, when somebody else changes the same ones between two steps of the page. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { SystemImage } from "../../../../../kernel/late/system-image.ts"
import { type PlaceFiles, Places } from "../../../../../kernel/page/api/catalog/places.ts"
import { ProgramConflictError } from "../../../../../kernel/page/types/programs.ts"
import type { Beside } from "../../beside.ts"
import { endWorlds, failureOf, World } from "./world.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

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
  const { files, beside } = world
  const between: PlaceFiles = {
    actFor: (uid, gid) => files.actFor(uid, gid),
    isImageFile: (path) => files.isImageFile(path),
    makeDirs: (path) => files.makeDirs(path),
    patient: (work) => files.patient(work),
    stat: (...given) => files.stat(...given),
    unlink: (...given) => files.unlink(...given),
    imageFile(...given) {
      meanwhile(beside)
      return files.imageFile(...given)
    },
  }
  const image = new SystemImage(NO_PROGRAMS)
  return { world, places: new Places(between, image), before: new Places(files, image) }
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
