/** A page that comes from the disk for a call stays in memory until the call is over. Then it may leave, also after a wait for a mapped part. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import type { MappedPrograms } from "../../../../kernel/shared-memory/entry/contract.ts"
import { chooseForFile } from "../../scene.ts"
import { Core } from "../builds.ts"
import { CREATE, pagesOf, Volume } from "../disk-volume.ts"
import { Pages } from "../../../../kernel/shared-memory/calls.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { Program as Bridged } from "../program.ts"
import { fillText, resize, writeAt } from "../programs.ts"
import { evict, HOME, PAGE, PART, Program } from "./shared.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
/** The last page of the file, and the next one, have their places in a page of the map. All of that can be on the disk. */
const END = 10 * PAGE + 2

/** Nobody needs a page of the file, so all of them leave. */
function allLeave(volume: Volume): void {
  evict(volume)
  expect(pagesOf(volume, PATH)).toEqual([])
}

function ending(): { file: File; volume: Volume } {
  const volume = new Volume()
  const { h } = volume
  const fd = h.open(PATH, CREATE)
  expect(writeAt(h, fd, END - 2, fillText(h, "cold"))).toBe(0)
  expect(resize(h, fd, END)).toBe(0)
  return { file: new File(h, fd), volume }
}

inRust("what a file call has waited for leaves memory once the part is full", async () => {
  const { file, volume } = ending()
  expect(volume.disk.commit()).toBe(0)
  allLeave(volume)
  const p = new Program(file)
  let waits = 0
  const answer = await p.until(() => {
    const now = p.imports.wait(p.caller, file.part)
    if (pagesOf(volume, PATH).length > 0) waits++
    volume.disk.serveLoads()
    return now
  })
  expect(answer).toBe(0)
  expect(waits).toBeGreaterThan(0)
  allLeave(volume)
  file.free()
})

inRust("what a resize by a path has waited for leaves memory once that is over", () => {
  const { file, volume } = ending()
  const { h } = volume
  file.run(Pages.Load)
  file.home.fill(HOME)
  const p = new Program(file)
  expect(volume.disk.commit()).toBe(0)
  allLeave(volume)
  const mapped: MappedPrograms = {
    enter: () => undefined,
    files: () => p.imports,
    work: () => {
      throw new Error("this program maps nothing")
    },
  }
  const program = new Bridged(h, 1, undefined, false, 1, mapped)
  let waits = 0
  program.onPark = () => {
    waits++
    volume.disk.serveLoads()
  }
  expect(program.truncate(PATH, 2 * PART)).toBe(0)
  expect(waits).toBeGreaterThan(0)
  expect(h.look(PATH).size).toBe(2 * PART)
  expect(file.home.subarray(0, END).every((byte) => byte === HOME)).toBe(true)
  expect(file.home.subarray(END).every((byte) => byte === 0)).toBe(true)
  expect(volume.disk.commit()).toBe(0)
  allLeave(volume)
  file.free()
})
