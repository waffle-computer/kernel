import { expect, test } from "bun:test"
import { DISK_OWNER } from "../../../kernel/tables/layout.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { coreInTypescript } from "./calls-in-typescript.ts"
import { Medium } from "./medium.ts"
import { plainFile } from "./plain-file.ts"

function mount(medium: Medium, pause: () => void) {
  const { memory, at, diskParts } = coreInTypescript(128)
  const { make } = diskParts(pause)
  return openVolume(memory, at, DISK_OWNER + 1, plainFile(medium), undefined, undefined, make)
}

test("mounting a copy keeps the original disk's pause after unlocking", () => {
  const medium = new Medium()
  const pauses: string[] = []
  const original = mount(medium, () => pauses.push("original"))
  mount(medium.copy(), () => pauses.push("copy"))
  pauses.length = 0
  original.lock.take()
  original.lock.drop()
  expect(pauses).toEqual(["original"])
})
