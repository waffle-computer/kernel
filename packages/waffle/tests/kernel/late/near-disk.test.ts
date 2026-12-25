/** The disk that tests under Bun give to programs has a real file, and nobody has to remove it. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { SCRATCH } from "../places.ts"
import { RealFile } from "./near-disk.ts"

const [WRITTEN, READ] = [Uint8Array.of(1, 2, 3), new Uint8Array(3)]
let folder: string
let file: RealFile | undefined
beforeEach(() => {
  folder = mkdtempSync(join(SCRATCH, "near-disk-"))
  READ.fill(0)
})
afterEach(() => {
  file?.close()
  file = undefined
  rmSync(folder, { recursive: true })
})

test("a new file works and leaves nothing in the folder", () => {
  file = new RealFile(undefined, folder)
  expect(readdirSync(folder)).toEqual([])
  expect(file.getSize()).toBe(0)
  file.write(WRITTEN, { at: 4096 })
  file.flush()
  expect(file.read(READ, { at: 4096 })).toBe(WRITTEN.length)
  expect(READ).toEqual(WRITTEN)
  file.truncate(10)
  expect(file.getSize()).toBe(10)
})
test("a copy works, leaves the volume as it was, and nothing else in the folder", async () => {
  const volume = join(folder, "volume")
  writeFileSync(volume, WRITTEN)
  file = new RealFile(volume, folder)
  expect(readdirSync(folder)).toEqual(["volume"])
  expect(file.read(READ, { at: 0 })).toBe(WRITTEN.length)
  expect(READ).toEqual(WRITTEN)
  file.write(Uint8Array.of(9), { at: 0 })
  expect(await Bun.file(volume).bytes()).toEqual(WRITTEN)
})
test("a volume that is not there leaves nothing in the folder either", () => {
  expect(() => new RealFile(join(folder, "missing"), folder)).toThrow()
  expect(readdirSync(folder)).toEqual([])
})
