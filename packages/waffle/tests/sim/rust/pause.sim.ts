import { expect, test } from "bun:test"
import { openVolume } from "../../../store/disk/volume.ts"
import { Medium } from "../disk/medium.ts"
import { plainFile } from "../disk/plain-file.ts"
import { coreOfPage } from "./build.ts"
import { RUST_CHANGES } from "./planted.ts"
import { coreInRust } from "./volume-calls.ts"

const PAGES = 128
const makeTables = coreInRust(await coreOfPage(RUST_CHANGES), (rule, holds, cause) => {
  if (!holds) throw new Error(`${rule}: ${cause}`)
})

function mount(medium: Medium, pause: () => void) {
  const { memory, at, diskParts } = makeTables(PAGES)
  const { make } = diskParts(pause)
  return openVolume(memory, at, plainFile(medium), undefined, undefined, make)
}

test("mounting a copy keeps the original disk's pause after unlocking", () => {
  const medium = new Medium()
  const pauses: string[] = []
  const original = mount(medium, () => pauses.push("original"))
  mount(medium.copy(), () => pauses.push("copy"))
  pauses.length = 0
  // Counting free rows takes the disk lock even when the root is empty.
  original.names.tidy()
  expect(new Set(pauses)).toEqual(new Set(["original"]))
  pauses.length = 0
  // The disk takes the lock to check for unsaved changes before it sleeps.
  expect(original.listen(false, false)).toBe(false)
  expect(new Set(pauses)).toEqual(new Set(["original"]))
})
