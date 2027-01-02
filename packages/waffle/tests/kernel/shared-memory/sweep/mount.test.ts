/** A mapped file keeps its mount, also when no descriptor leads to it any more. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { EBUSY } from "../../../../core/control/errno.ts"
import { mappedStorage } from "../../../../kernel/shared-memory/sweep/worker.ts"
import { mountRow } from "../../../../kernel/tables/mounts.ts"
import { MountField } from "../../../../kernel/tables/store.ts"
import { copyOf, tablesOf } from "../../compared-tables.ts"
import { changes } from "../../core/order-answers.ts"
import { type Mounts, volumesFor } from "../../core/volume-calls.ts"
import { chooseForFile } from "../../scene.ts"
import { AT_CWD, broken } from "../../world.ts"
import { type Mapping, PAGE, PartState, Scene, STORE_PAGE, until } from "./fixture.ts"

await chooseForFile(afterAll)
const PLACE = "/open/d"
const PATH = `${PLACE}/mapped`
const ELSEWHERE = "/open/mapped"
const MODE = 0o777
const [AT, VALUE] = [7, 41]
const MAPPED_PAGES = PAGE / STORE_PAGE

let scene: Scene
let mounts: Mounts
let volume: number
afterEach(() => scene?.end())

function begin(budget?: number): void {
  scene = new Scene(budget === undefined ? {} : { budget })
  mounts = volumesFor(scene.world)
  volume = mounted()
}
function mounted(): number {
  const number = mounts.mount(PLACE, { mode: MODE })
  expect(number).toBeGreaterThan(0)
  return number
}
const pagesCounted = (): number => scene.world.store[mountRow(volume) + MountField.PAGES]!
const sweep = (): void => mappedStorage(scene.core, scene.program).sweep()
async function hasLeft({ part }: Mapping): Promise<void> {
  await until("the part has left", () => scene.state(part) === PartState.None)
}
/** Only the mapping has the file from here on. */
async function mapped(path = PATH): Promise<Mapping> {
  const fd = scene.open(path)
  scene.resize(fd, PAGE)
  const mapping = await scene.map(fd)
  scene.write(mapping.part, AT, VALUE)
  scene.close(fd)
  return mapping
}
function isRefused(): void {
  const live = tablesOf(scene.world)
  const before = copyOf(live)
  expect(mounts.unmount(PLACE)).toBe(-EBUSY)
  expect(changes(before, live)).toEqual([])
}
/** The next mount gets the same number, and counts only its own pages. */
function goesAndComesBack(): void {
  expect(mounts.unmount(PLACE)).toBe(0)
  expect(pagesCounted()).toBe(0)
  expect(mounted()).toBe(volume)
  expect(pagesCounted()).toBe(0)
  const { root } = scene.world
  root.put(PATH, new Uint8Array(STORE_PAGE), MODE)
  expect(pagesCounted()).toBe(1)
  expect(broken(scene.world)).toEqual([])
  expect(mounts.unmount(PLACE)).toBe(0)
  expect(pagesCounted()).toBe(0)
  expect(scene.errors).toEqual([])
}

test("a mapped file keeps its mount until its part has left", async () => {
  begin()
  const mapping = await mapped()
  isRefused()
  scene.unmap(mapping)
  // Its bytes are not in the file yet.
  isRefused()
  sweep()
  await hasLeft(mapping)
  expect(pagesCounted()).toBeGreaterThan(0)
  expect(pagesCounted()).toBeLessThanOrEqual(MAPPED_PAGES + 1)
  const fd = scene.open(PATH)
  expect(scene.read(fd, AT)).toBe(VALUE)
  scene.close(fd)
  goesAndComesBack()
})

test("the same when the file has no name either", async () => {
  begin()
  const mapping = await mapped()
  const { by, seat } = scene.world
  expect(by.unlink(seat.proc, AT_CWD, PATH)).toBe(0)
  isRefused()
  scene.unmap(mapping)
  isRefused()
  sweep()
  await hasLeft(mapping)
  goesAndComesBack()
})

test("the same when the program ends and has not unmapped it", async () => {
  begin()
  const mapping = await mapped()
  isRefused()
  const { kernel, seat } = scene.world
  kernel.end(seat.proc.slot, 0)
  isRefused()
  sweep()
  await hasLeft(mapping)
  goesAndComesBack()
})

test("a part that got no buffer keeps the mount until its `mmap` is over", async () => {
  begin(PAGE)
  const fd = scene.open(PATH)
  scene.resize(fd, 2 * PAGE)
  const mapping = scene.begin(fd)
  expect(await scene.program.request(mapping.part)).not.toBe(0)
  expect(scene.state(mapping.part)).toBe(PartState.Refused)
  scene.close(fd)
  isRefused()
  scene.rollBack(mapping)
  isRefused()
  sweep()
  await hasLeft(mapping)
  goesAndComesBack()
})

test("a part that is leaving has already given its file back", async () => {
  begin()
  const mapping = await mapped()
  scene.unmap(mapping)
  sweep()
  expect(scene.state(mapping.part)).toBe(PartState.Leaving)
  goesAndComesBack()
  await hasLeft(mapping)
})

test("a file that is mapped elsewhere keeps no mount", async () => {
  begin()
  const mapping = await mapped(ELSEWHERE)
  goesAndComesBack()
  expect(scene.state(mapping.part)).toBe(PartState.Full)
  scene.unmap(mapping)
  sweep()
  await hasLeft(mapping)
})
