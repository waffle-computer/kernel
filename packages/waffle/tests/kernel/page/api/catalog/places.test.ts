/** The files of programs, when somebody else changes the same ones between two steps of the page. */
import { afterEach, expect, test } from "bun:test"
import { SystemImage } from "../../../../../kernel/late/system-image.ts"
import { type PlaceFiles, Places } from "../../../../../kernel/page/api/catalog/places.ts"
import { ProgramConflictError } from "../../../../../kernel/page/types/programs.ts"
import { type Files, ROOT_INO } from "../../../core.ts"
import { endWorlds, failureOf, World } from "./world.ts"

afterEach(endWorlds)

const PATH = "/bin/tool"
const NO_PROGRAMS = { entries: [], bytes: new SharedArrayBuffer(0) }
const contents = (word: number, size: number) => ({ source: new Int32Array(8).fill(word), size })
const FIRST = contents(1, 1)
const SECOND = contents(2, 8)

/** `meanwhile` happens just before the page puts something at the path. */
async function placesWith(meanwhile: (files: Files) => void) {
  const world = new World()
  await world.runtime.programs.ready
  const { files } = world
  const between: PlaceFiles = {
    actFor: (uid, gid) => files.actFor(uid, gid),
    isImageFile: (path) => files.isImageFile(path),
    makeDirs: (path) => files.makeDirs(path),
    patient: (work) => files.patient(work),
    stat: (...given) => files.stat(...given),
    unlink: (...given) => files.unlink(...given),
    imageFile(...given) {
      meanwhile(files)
      return files.imageFile(...given)
    },
  }
  const image = new SystemImage(NO_PROGRAMS)
  return { world, places: new Places(between, image), before: new Places(files, image) }
}

test("a program's file that is removed at this moment doesn't come back", async () => {
  const { world, places, before } = await placesWith((files) => files.unlink(ROOT_INO, PATH))
  expect(await before.take(PATH, FIRST)).toBe(true)
  expect(await places.change(PATH, FIRST, SECOND)).toBeUndefined()
  expect(await world.mode(PATH)).toBeUndefined()
})
test("a link that somebody puts there at this moment stays, and the installation hears of it", async () => {
  const { world, places } = await placesWith((files) => files.symlink("/etc", ROOT_INO, PATH))
  expect(await failureOf(places.take(PATH, FIRST))).toBeInstanceOf(ProgramConflictError)
  await places.leave(PATH)
  expect(world.files.readlink(ROOT_INO, PATH)).toBe("/etc")
})
