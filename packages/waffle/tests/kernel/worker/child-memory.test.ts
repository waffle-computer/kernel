/**
 * How large the memory is that a program gets which began with more than 256 MiB, when it forks. No engine gives a shared memory back, so
 * one that is too small for the next child is lost. Safari adds some pages to each memory, and `reservedFor` counts those.
 */
import { afterAll, expect, spyOn, test } from "bun:test"
import { ENOMEM } from "../../../kernel/abi/wire.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import type { Image, Program } from "../../../kernel/worker/program.ts"
import { reservedFor } from "../../../kernel/worker/settled.ts"
import { auditKernel } from "../audit/kernel.ts"
import { memoryCalls } from "../given-memory.ts"
import { chooseForFile } from "../scene.ts"
import { begin, type Given, limitMemories } from "./fork-scene.ts"

await chooseForFile(afterAll)

const MIB = 16
const GIB = 1024 * MIB
/** 272 MiB, and a maximum of 1 GiB. */
const LARGE = { pages: 272 * MIB, most: GIB }
/** The next power of two above what it begins with. */
const HALF = 512 * MIB
const STEP = 8 * MIB
const FORKED = 0

type Scene = ReturnType<typeof begin>
const sceneWith = (given: Given = {}): Scene => begin({ large: LARGE, ...given })
/**
 * A page that lets all shared memories have `limit` pages. The program has one of 1 GiB already. Bun has the engine of Safari, so 2 GiB have
 * no room for another one of that size.
 */
const limitedTo = (limit: number): Scene => sceneWith({ room: limit - reservedFor(LARGE.most) })

/** Which maxima the program asks for, one after the other, with `pages` and no room for any. It `goesOn` after a fork, or only starts. */
function triedFor(large: typeof LARGE, pages = large.pages, goesOn = true): number[] {
  const scene = begin({ large: { ...large, most: Math.max(large.most, pages) } })
  const { kernel, images, child } = scene
  const program = { ...scene.program, first: large } as Program
  limitMemories(kernel, 0)
  const keep = spyOn(images, "keep")
  expect(() => images.memoryFor(program, child.home, pages, goesOn)).toThrow(RangeError)
  return keep.mock.calls.map(([, { most }]) => most)
}
/** The program grows to `pages`, and forks for `child`, which gets a copy. Why there is none, or what the child may have. */
function copyFor(scene: Scene, child: Task, pages: number, program = scene.program) {
  const { room, parent, image, images, grow } = scene
  grow(pages)
  image.size.value = pages
  const errno = room.toFork(parent, { ...image, program } as Image, true)
  if (errno !== FORKED) return errno
  const copy = room.toCopy(parent, child, program, pages)
  return copy ? images.get(copy.number).most : -ENOMEM
}
/** The child goes on as another program, and somebody else can have its memory. */
const leave = ({ kernel }: Scene, { slot }: Task): void => memoryCalls(kernel).releaseMemory(slot)
/** With so many pages it could start its last child, when it grows by `STEP` between two starts. */
function lastStart(scene: Scene): number {
  const { child } = scene
  for (let pages = LARGE.pages; pages <= LARGE.most; pages += STEP) {
    if (copyFor(scene, child, pages) < 0) return pages - STEP
    leave(scene, child)
  }
  return LARGE.most
}
/** What each of its children may have when none of them leaves, until there is no room for one more. */
function copiesAtOnce(scene: Scene): number[] {
  const all: number[] = []
  for (const child of scene.others) {
    const most = copyFor(scene, child, LARGE.pages)
    if (most < 0) return all
    all.push(most)
  }
  return all
}

test("a parent that grows between two starts uses one memory for its children again and again", () => {
  const scene = limitedTo(2 * GIB)
  expect(lastStart(scene)).toBe(HALF)
  expect(scene.images.counts.memories).toBe(1)
  expect(auditKernel(scene.kernel)).toEqual([])
})
test.each([undefined, reservedFor(LARGE.most)])(
  "with room for its maximum it can grow up to that: %p",
  (room) => {
    const scene = sceneWith(room === undefined ? {} : { room })
    expect(lastStart(scene)).toBe(LARGE.most)
    expect(scene.images.counts.memories).toBe(1)
    expect(scene.said).toEqual([])
  },
)
test("it asks for its maximum, then for the next power of two, and then for what it has", () => {
  const sizeIn = (room: number): number => {
    const scene = sceneWith({ room })
    return copyFor(scene, scene.child, LARGE.pages)
  }
  expect(sizeIn(reservedFor(LARGE.most))).toBe(LARGE.most)
  expect(sizeIn(reservedFor(LARGE.most) - 1)).toBe(HALF)
  expect(sizeIn(reservedFor(HALF))).toBe(HALF)
  expect(sizeIn(reservedFor(HALF) - 1)).toBe(LARGE.pages)
  expect(sizeIn(reservedFor(LARGE.pages))).toBe(LARGE.pages)
  expect(sizeIn(reservedFor(LARGE.pages) - 1)).toBe(-ENOMEM)
})
test("it tries no size twice, and none above its maximum unless it has more already", () => {
  const { pages, most } = LARGE
  expect(triedFor(LARGE)).toEqual([most, HALF, pages])
  // One that has just a power of two asks for the next one.
  expect(triedFor({ pages: HALF, most: 4 * HALF })).toEqual([4 * HALF, 2 * HALF, HALF])
  expect(triedFor({ pages, most: HALF + 1 })).toEqual([HALF + 1, HALF, pages])
  expect(triedFor({ pages, most: HALF })).toEqual([HALF, pages])
  expect(triedFor({ pages, most: HALF - 1 })).toEqual([HALF - 1, pages])
  expect(triedFor(LARGE, most - 1)).toEqual([most, most - 1])
  expect(triedFor(LARGE, most)).toEqual([most])
  expect(triedFor(LARGE, most + 1)).toEqual([most + 1])
})
test("one that only starts leaves the room for a power of two to its first child", () => {
  const { pages, most } = LARGE
  expect(triedFor(LARGE, pages, false)).toEqual([most, pages])
  const scene = sceneWith({ room: 768 * MIB })
  const { room, other, program, images, child } = scene
  expect(room.toGoOn(other, program, { rounds: undefined })).toBe(0)
  expect(images.get(room.take(other, program)!.number).most).toBe(pages)
  expect(copyFor(scene, child, pages)).toBe(pages)
})
test("one that has grown past its maximum in the memory of a larger one still gets a child", () => {
  const most = LARGE.pages + 2 * STEP
  for (const pages of [most - 1, most, most + 1, HALF]) {
    const scene = sceneWith()
    const first = { ...LARGE, most }
    const has = copyFor(scene, scene.child, pages, { ...scene.program, first } as Program)
    expect(has).toBe(Math.max(most, pages))
    expect(scene.said).toEqual([])
    expect(auditKernel(scene.kernel)).toEqual([])
  }
})
test("several children hold a copy at once until the page has no more room", () => {
  // One of 512 MiB takes the room of about two that fit exactly.
  expect(copiesAtOnce(limitedTo(2 * GIB))).toEqual([HALF, LARGE.pages])
  const scene = limitedTo(4 * GIB)
  const all = [LARGE.most, LARGE.most, HALF, LARGE.pages]
  expect(copiesAtOnce(scene)).toEqual(all)
  for (const child of scene.others.slice(0, all.length)) leave(scene, child)
  expect(copiesAtOnce(scene)).toEqual(all)
  expect(scene.images.counts.memories).toBe(all.length)
  expect(auditKernel(scene.kernel)).toEqual([])
})
/** The parent goes on in another memory, while its child has the one that it had. Answers what it may have there. */
function goOn(scene: Scene): number {
  const { room, parent, child, image, program, pages, lend } = scene
  expect(room.toFork(parent, image, false)).toBe(FORKED)
  expect(lend(parent, child)).toBe(true)
  expect(room.toGoOn(parent, program, { rounds: undefined }, pages)).toBe(0)
  const { number } = room.take(parent, program, pages)!
  const { most } = scene.images.get(number)
  expect(scene.images.grow(number, most)).toBe(pages)
  expect(() => scene.images.grow(number, reservedFor(most) + 1)).toThrow(RangeError)
  return most
}
test("a parent that goes on after a fork grows to its maximum, or as far as the page has heard", () => {
  const ample = sceneWith()
  expect(goOn(ample)).toBe(LARGE.most)
  expect(ample.said).toEqual([])
  const little = limitedTo(2 * GIB)
  expect(goOn(little)).toBe(HALF)
  expect(little.said).toHaveLength(1)
  expect(little.said[0]).toStartWith(`threads gets ${HALF} of ${LARGE.most} pages: RangeError`)
})
test("the page hears it once of each program, also when the memory was there already", () => {
  const scene = limitedTo(2 * GIB)
  const { child, said, program } = scene
  const start = (next: Program): void => {
    expect(copyFor(scene, child, LARGE.pages, next)).toBe(HALF)
    leave(scene, child)
  }
  start(program)
  start(program)
  expect(said).toHaveLength(1)
  start({ ...program, name: "other" } as Program)
  expect(said).toHaveLength(2)
  expect(said[1]).toBe(`other gets ${HALF} of ${LARGE.most} pages: a memory with less was free\n`)
  expect(scene.images.counts.memories).toBe(1)
})
