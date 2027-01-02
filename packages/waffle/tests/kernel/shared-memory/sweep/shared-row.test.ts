/**
 * All that a Worker does for no process asks the disk in one row: each `msync`, the sweep and whoever loads a program. Nobody may take
 * the answer to somebody else's question for its own.
 */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { EIO, ENOSPC } from "../../../../core/control/errno.ts"
import { AREA } from "../../../../kernel/core/area.ts"
import type { Steps } from "../../../../kernel/shared-memory/sweep/steps.ts"
import { mappedStorage } from "../../../../kernel/shared-memory/sweep/worker.ts"
import { LOAD_ROOM } from "../../../../kernel/tables/store.ts"
import { chooseForFile } from "../../scene.ts"
import { type Alone, PAGE, PIECE, type Scene, STORE_PAGE } from "./fixture.ts"
import { OTHER, PATH, Stored } from "./stored.ts"
import { inOne } from "../../core/replies.ts"

await chooseForFile(afterAll)
const [VALUE, OTHER_VALUE] = [41, 42]
/** Only the disk knows where this belongs once the file's pages have left memory. */
const COLD_AT = 2 * PIECE
const IS_THERE = 1
const NO_FILE = 0
let scene: Scene
afterEach(() => scene?.end())

async function written(stored: Stored, path: string, value: number) {
  const mapping = await scene.map(await stored.cold(PAGE, path))
  scene.write(mapping.part, COLD_AT, value)
  return mapping
}
function asks(steps: Steps<number>): void {
  expect(steps.next().value).toHaveProperty("settles")
}
/** The disk answers, but can't read its file. */
function answerWithFailure({ disk, volume }: Stored): void {
  const read = spyOn(volume.file, "read").mockImplementation(() => {
    throw new DOMException("the device fails", "UnknownError")
  })
  try {
    disk.serveLoads()
    expect(read).toHaveBeenCalled()
  } finally {
    read.mockRestore()
  }
}

test("msync hears no error of a file that another one in this Worker saves", async () => {
  const stored = new Stored()
  scene = stored.scene
  const files = [
    await written(stored, PATH, VALUE),
    await written(stored, OTHER, OTHER_VALUE),
  ] as const
  stored.evict()
  const storage = mappedStorage(scene.core, scene.program)
  const first = storage.save(scene.caller, files[0].part)
  const second = storage.save(scene.caller, files[1].part)
  asks(first)
  asks(second)
  stored.disk.serveLoads()
  // It looks before the first one does, takes that answer away and asks for its own page.
  asks(second)
  answerWithFailure(stored)
  expect(first.next()).toEqual({ done: false, value: { seen: expect.any(Number) } })
  expect(second.next()).toEqual({ done: true, value: EIO })
  expect(await stored.commit()).toBe(0)
  expect(first.next()).toEqual({ done: true, value: 0 })
  expect([stored.saved(COLD_AT), stored.savedIn(OTHER)(COLD_AT)]).toEqual([VALUE, OTHER_VALUE])
  for (const mapping of files) scene.unmap(mapping)
  storage.sweep()
  await stored.sweep.sweep(Infinity)
  await scene.isBack()
})

/** Asks in the row of this Worker, as after a call that lacks so many pages from `first` on. */
function questions({ core, caller }: Scene) {
  const calls = inOne(core) as unknown as Alone
  const needs = new Int32Array(
    core.stage.buffer,
    core.stage.byteOffset - AREA.STAGE + AREA.NEED_OF,
    3,
  )
  return {
    ask(file: number, first: number, pages: number): bigint {
      needs.set([file, first, pages])
      return calls.ask_disk_alone(caller, 0)
    },
    hear: (ticket: bigint): number => calls.is_brought_alone(caller, ticket),
  }
}

test("who needs little room hears nothing of somebody who needs more than there is", () => {
  const stored = new Stored()
  scene = stored.scene
  const { ask, hear } = questions(scene)
  const little = ask(NO_FILE, LOAD_ROOM, 1)
  stored.disk.serveLoads()
  const much = ask(NO_FILE, LOAD_ROOM, stored.volume.at.pages + 1)
  stored.disk.serveLoads()
  expect(hear(little)).toBe(IS_THERE)
  expect(hear(much)).toBe(-ENOSPC)
})

test("who needs one page of a file hears no error of another page of it", async () => {
  const stored = new Stored()
  scene = stored.scene
  await stored.cold(PAGE)
  const file = scene.world.rowOf(PATH)
  const { ask, hear } = questions(scene)
  const first = ask(file, 0, 1)
  stored.disk.serveLoads()
  const later = ask(file, COLD_AT / STORE_PAGE, 1)
  answerWithFailure(stored)
  expect(hear(first)).toBe(IS_THERE)
  expect(hear(later)).toBe(-EIO)
})
