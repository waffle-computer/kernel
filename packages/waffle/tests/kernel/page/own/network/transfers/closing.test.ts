/** What comes too late for a listener, and what is closed when the page's sockets are gone already. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { P, ProcState } from "../../../../../../kernel/tables/layout.ts"
import { isInRust } from "../../../../core/files.ts"
import { LockKeeper } from "../../../../lock-keeper.ts"
import { chooseForFile } from "../../../../scene.ts"
import { codeOf, encoder, endAfter, FOLDER, keptOf, patternOf, world } from "./world.ts"

await chooseForFile(afterAll)
endAfter(afterEach)

const testInRust = test.skipIf(!isInRust())
const PATH = `${FOLDER}/keymap`
const NO_NAME = new Uint8Array(0)
const MANY_BYTES = 512 * 1024
const KEEPER = 5

testInRust("what is being made when the listener closes is closed too", async () => {
  const { counts, listener, place, system } = await world()
  system.write(PATH, encoder.encode("keys"))
  const before = counts()
  const transfers = listener()
  const making = [
    codeOf(() => transfers.createMemfd(patternOf(MANY_BYTES), NO_NAME)),
    codeOf(() => transfers.openFile(place("keymap"))),
    codeOf(() => transfers.createPipe()),
  ]
  await Promise.all([transfers.end(), transfers.end()])
  expect(counts()).toEqual(before)
  expect(await Promise.all(making)).toEqual(["ECANCELED", "ECANCELED", "ECANCELED"])
})

testInRust("a message that comes after the end is closed, and every call says so", async () => {
  const { arrived, counts, listener, pipe, place, system } = await world()
  system.write(PATH, encoder.encode("keys"))
  const before = counts()
  const transfers = listener()
  const file = await transfers.createMemfd(encoder.encode("abc"), NO_NAME)
  await transfers.end()
  const late = [arrived.open(PATH), ...pipe()]
  expect(counts().files).toBe(before.files + 3)
  expect(await codeOf(() => transfers.adopt(late))).toBe("ECANCELED")
  const calls = [
    () => transfers.pin(file),
    () => transfers.release(file),
    () => transfers.readAt(file, 0n, 1),
    () => transfers.readPipe(file, 1),
    () => transfers.openFile(place("keymap")),
    () => transfers.createMemfd(NO_NAME, NO_NAME),
    () => transfers.createPipe(),
  ]
  for (const call of calls) expect(await codeOf(call)).toBe("ECANCELED")
  expect(counts()).toEqual(before)
})

testInRust("what has to be closed waits until nobody else has the lock", async () => {
  const { counts, kernel, listener } = await world()
  const before = counts()
  const transfers = listener()
  const id = await transfers.createMemfd(encoder.encode("abc"), NO_NAME)
  await transfers.createPipe()
  const kept = await keptOf(transfers, id)
  await transfers.release(id)
  const lock = new LockKeeper(kernel, KEEPER)
  lock.take()
  let settled = 0
  const count = (): void => void settled++
  const closing = [transfers.end().then(count), kept.close().then(count)]
  try {
    expect(await lock.isAskedFor()).toBe(true)
    expect(settled).toBe(0)
  } finally {
    lock.drop()
  }
  await Promise.all(closing)
  expect(counts()).toEqual(before)
})

testInRust("nothing is closed for the next process in the same row", async () => {
  const { beside, kernel, listener, outside, slot, system } = await world()
  system.write(PATH, encoder.encode("keys"))
  const transfers = listener()
  const id = await transfers.createMemfd(encoder.encode("abc"), NO_NAME)
  const kept = await keptOf(transfers, id)
  await outside.stop()
  expect(kernel.proc(slot, P.State)).not.toBe(ProcState.Running)
  let next = beside.newProcess()
  for (let tries = 0; next.slot !== slot && tries < kernel.at.processes; tries++)
    next = beside.newProcess()
  expect(next.slot).toBe(slot)
  const program = beside.programIn(slot)
  // It has none yet, so these get the numbers from the first one on.
  for (let fd = 0; fd <= kept.fd; fd++) expect(program.open(PATH)).toBeGreaterThanOrEqual(0)
  const seen = program.fstat(kept.fd)
  await kept.close()
  await transfers.end()
  expect(program.fstat(kept.fd)).toEqual(seen)
  expect(await codeOf(() => transfers.createPipe())).toBe("ECANCELED")
})
