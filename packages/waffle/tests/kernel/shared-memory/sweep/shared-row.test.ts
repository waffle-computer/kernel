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
import { type Alone, PAGE, PIECE, type Scene } from "./fixture.ts"
import { OTHER, PATH, Stored } from "./stored.ts"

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

test("who needs little room hears nothing of somebody who needs more than there is", () => {
  const stored = new Stored()
  scene = stored.scene
  const { core, caller } = scene
  const calls = core.kernel as unknown as Alone
  const needs = new Int32Array(
    core.stage.buffer,
    core.stage.byteOffset - AREA.STAGE + AREA.NEED_OF,
    3,
  )
  const askForRoom = (pages: number): bigint => {
    needs.set([NO_FILE, LOAD_ROOM, pages])
    return calls.ask_disk_alone(caller, 0)
  }
  const little = askForRoom(1)
  stored.disk.serveLoads()
  const much = askForRoom(stored.volume.at.pages + 1)
  stored.disk.serveLoads()
  expect(calls.is_brought_alone(caller, little)).toBe(IS_THERE)
  expect(calls.is_brought_alone(caller, much)).toBe(-ENOSPC)
})
