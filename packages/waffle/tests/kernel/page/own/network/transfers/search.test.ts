/** Which error a service gets for a file it can't open. A program of the same user is told the same about the same path. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { USER } from "../../../../../../kernel/tables/layout.ts"
import { isInRust } from "../../../../core/files.ts"
import { chooseForFile } from "../../../../scene.ts"
import { codeOf, encoder, endAfter, errnoName, FOLDER, world } from "./world.ts"

await chooseForFile(afterAll)
endAfter(afterEach)

const testInRust = test.skipIf(!isInRust())
const DIRECTORY = `${FOLDER}/themes`
const ROOT = 0
const [KNOWN, MISSING] = ["known", "missing"] as const

/** A directory of root with one file. `open` is the service's way for a user, and `openAsProgram` that of a program. */
async function themes() {
  const { beside, counts, directories, listener, place, root, system } = await world()
  system.mkdir(DIRECTORY)
  system.write(`${DIRECTORY}/${KNOWN}`, encoder.encode("keys"))
  const directory = await directories.hold(DIRECTORY)
  const transfers = listener()
  const { user } = beside
  const open = (name: string, uid: number = USER) =>
    codeOf(async () => {
      const id = await transfers.openFile({ ...place(name, uid, uid), directory })
      await transfers.release(id)
    })
  const openAsProgram = (name: string, uid: number = USER): string => {
    const program = uid === ROOT ? system : user
    const fd = program.open(`${DIRECTORY}/${name}`)
    if (fd < 0) return errnoName(-fd)
    program.close(fd)
    return "ok"
  }
  return { counts, open, openAsProgram, root, system }
}

testInRust("a name in a directory that the user may not search is no answer", async () => {
  const { counts, open, openAsProgram, root, system } = await themes()
  system.symlink(KNOWN, `${DIRECTORY}/link`)
  system.mkdir(`${DIRECTORY}/folder`)
  root.chmod(DIRECTORY, 0o700)
  const before = counts()
  for (const name of [KNOWN, MISSING, "link", "folder"]) expect(await open(name)).toBe("EACCES")
  expect([openAsProgram(KNOWN), openAsProgram(MISSING)]).toEqual(["EACCES", "EACCES"])
  expect(await open(MISSING, ROOT)).toBe("ENOENT")
  expect(await open(KNOWN, ROOT)).toBe("ok")
  expect(counts()).toEqual(before)
})

for (const [mode, known, missing] of [
  [0o755, "ok", "ENOENT"],
  // Names can be looked up there, and not listed.
  [0o711, "ok", "ENOENT"],
  // They can be listed, and not looked up.
  [0o744, "EACCES", "EACCES"],
  [0o770, "EACCES", "EACCES"],
  [0o000, "EACCES", "EACCES"],
] as const) {
  const words = mode.toString(8).padStart(4, "0")
  testInRust(`the directory's mode ${words} says the same as to a program`, async () => {
    const { open, openAsProgram, root } = await themes()
    root.chmod(DIRECTORY, mode)
    expect([await open(KNOWN), await open(MISSING)]).toEqual([known, missing])
    expect([openAsProgram(KNOWN), openAsProgram(MISSING)]).toEqual([known, missing])
    expect([await open(KNOWN, ROOT), await open(MISSING, ROOT)]).toEqual(["ok", "ENOENT"])
    expect([openAsProgram(KNOWN, ROOT), openAsProgram(MISSING, ROOT)]).toEqual(["ok", "ENOENT"])
  })
}

testInRust("nothing is in a directory that has been removed", async () => {
  const { counts, open, system } = await themes()
  expect(system.unlink(`${DIRECTORY}/${KNOWN}`)).toBe(0)
  expect(system.rmdir(DIRECTORY)).toBe(0)
  const before = counts()
  expect([await open(KNOWN), await open(KNOWN, ROOT)]).toEqual(["ENOENT", "ENOENT"])
  expect(counts()).toEqual(before)
})
