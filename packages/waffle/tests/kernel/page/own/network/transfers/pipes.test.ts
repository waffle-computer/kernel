/** Pipe ends of a listener's service: bytes in both directions, the end of them, and calls that are cancelled. */
import { afterAll, expect, test } from "bun:test"
import { FdFlag } from "../../../../../../kernel/abi/wire.ts"
import type { Transfers } from "../../../../../../kernel/page/own/network/transfers/transfers.ts"
import { isInRust } from "../../../../core/files.ts"
import { LockKeeper } from "../../../../lock-keeper.ts"
import { chooseForFile } from "../../../../scene.ts"
import { codeOf, encoder, numberOf, patternOf, textOf, world } from "./world.ts"

await chooseForFile(afterAll)

const testInRust = test.skipIf(!isInRust())
/** The most that one call takes, and what a pipe holds. */
const CHUNK = 65_536
const KEEPER = 5
const NO_NAME = new Uint8Array(0)

/** Several turns of the page, in which a call that need not wait would be over. */
async function isWaiting(work: Promise<unknown>): Promise<boolean> {
  const over = work.then(
    () => false,
    () => false,
  )
  return Promise.race([over, Bun.sleep(20).then(() => true)])
}
/** Fills it until nothing more finds room. Answers how much that was. */
async function fill(transfers: Transfers, write: string): Promise<number> {
  const first = await transfers.writePipe(write, patternOf(CHUNK - 100))
  return first + (await transfers.writePipe(write, patternOf(CHUNK)))
}

testInRust("a program writes into the end that it got, and its exit is the end", async () => {
  const { counts, listener, peer } = await world()
  const before = counts()
  const transfers = listener()
  const { read, write } = await transfers.createPipe()
  const fd = numberOf(transfers, write)
  const { program, end } = peer()
  await transfers.release(write)
  const reading = transfers.readPipe(read, CHUNK)
  expect(await isWaiting(reading)).toBe(true)
  expect(program.writeTo(fd, encoder.encode("hello"))).toBe(5)
  expect(textOf(await reading)).toBe("hello")
  const last = transfers.readPipe(read, CHUNK)
  expect(await isWaiting(last)).toBe(true)
  end()
  expect(await last).toHaveLength(0)
  await transfers.release(read)
  expect(counts()).toEqual(before)
})

testInRust("a program reads what the service writes, in parts, and then the end", async () => {
  const { counts, listener, peer } = await world()
  const before = counts()
  const transfers = listener()
  const { read, write } = await transfers.createPipe()
  const [fd, other] = [numberOf(transfers, read), numberOf(transfers, write)]
  const { program, end } = peer()
  // The fork has both ends, and a message would have brought only one.
  expect(program.close(other)).toBe(0)
  await transfers.release(read)
  const filled = await fill(transfers, write)
  expect(filled).toBe(CHUNK)
  const rest = transfers.writePipe(write, patternOf(CHUNK))
  expect(await isWaiting(rest)).toBe(true)
  const part = new Uint8Array(CHUNK)
  let came = 0
  while (came < filled) came += program.readFrom(fd, part)
  const more = await rest
  expect(more).toBeGreaterThan(0)
  await transfers.release(write)
  while (came < filled + more) came += program.readFrom(fd, part)
  expect(program.readFrom(fd, part)).toBe(0)
  end()
  expect(counts()).toEqual(before)
})

testInRust("ends that arrive work in both directions", async () => {
  const { counts, listener, pipe } = await world()
  const before = counts()
  const transfers = listener()
  const { handles } = transfers.adopt(pipe())
  expect(handles).toMatchObject([
    { readable: true, pipe: true },
    { readable: false, pipe: true },
  ])
  const [read, write] = handles.map(({ id }) => id) as [string, string]
  expect(await transfers.writePipe(write, encoder.encode("there and back"))).toBe(14)
  expect(textOf(await transfers.readPipe(read, 5))).toBe("there")
  expect(textOf(await transfers.readPipe(read, CHUNK))).toBe(" and back")
  await transfers.end()
  expect(counts()).toEqual(before)
})

testInRust("an end of a program that doesn't wait still lets the service wait", async () => {
  const { arrived, listener, peer, pipe } = await world()
  const transfers = listener()
  const ends = pipe()
  for (const fd of ends) expect(arrived.setFlags(fd, FdFlag.NONBLOCK)).toBe(0)
  const { handles } = transfers.adopt(ends)
  const [read, write] = handles.map(({ id }) => id) as [string, string]
  const { program, end } = peer()
  const reading = transfers.readPipe(read, CHUNK)
  expect(await isWaiting(reading)).toBe(true)
  expect(program.writeTo(ends[1], encoder.encode("late"))).toBe(4)
  expect(textOf(await reading)).toBe("late")

  const filled = await fill(transfers, write)
  const writing = transfers.writePipe(write, patternOf(CHUNK))
  expect(await isWaiting(writing)).toBe(true)
  for (let came = 0; came < filled;) came += program.readFrom(ends[0], new Uint8Array(CHUNK))
  expect(await writing).toBeGreaterThan(0)
  end()
})

testInRust("a write that nobody can read any more fails, also one that waits", async () => {
  const { listener, peer } = await world()
  const transfers = listener()
  const { read, write } = await transfers.createPipe()
  const { end } = peer()
  await transfers.release(read)
  await fill(transfers, write)
  const writing = codeOf(() => transfers.writePipe(write, patternOf(CHUNK)))
  expect(await isWaiting(writing)).toBe(true)
  end()
  expect(await writing).toBe("EPIPE")
  expect(await codeOf(() => transfers.writePipe(write, Uint8Array.of(1)))).toBe("EPIPE")
})

testInRust("each end is for one direction, and for one call at a time", async () => {
  const { listener } = await world()
  const transfers = listener()
  const { read, write } = await transfers.createPipe()
  const file = await transfers.createMemfd(encoder.encode("abc"), NO_NAME)
  expect(await codeOf(() => transfers.readPipe(write, 1))).toBe("EACCES")
  expect(await codeOf(() => transfers.writePipe(read, Uint8Array.of(1)))).toBe("EACCES")
  expect(await codeOf(() => transfers.readPipe(file, 1))).toBe("EINVAL")
  const reading = transfers.readPipe(read, 1)
  expect(await codeOf(() => transfers.readPipe(read, 1))).toBe("EAGAIN")
  expect(await transfers.writePipe(write, Uint8Array.of(7))).toBe(1)
  expect(await reading).toEqual(Uint8Array.of(7))
})

testInRust("a call that is cancelled takes nothing, and the next one goes on", async () => {
  const { listener } = await world()
  const transfers = listener()
  const { read, write } = await transfers.createPipe()
  const early = codeOf(() => transfers.readPipe(read, 1, AbortSignal.abort()))
  expect(await early).toBe("ECANCELED")
  const cancel = new AbortController()
  const reading = codeOf(() => transfers.readPipe(read, 1, cancel.signal))
  expect(await isWaiting(reading)).toBe(true)
  cancel.abort()
  expect(await reading).toBe("ECANCELED")
  expect(await transfers.writePipe(write, encoder.encode("abc"))).toBe(3)
  const late = new AbortController()
  expect(textOf(await transfers.readPipe(read, CHUNK, late.signal))).toBe("abc")
  late.abort()
  await fill(transfers, write)
  const again = new AbortController()
  const writing = codeOf(() => transfers.writePipe(write, patternOf(CHUNK), again.signal))
  expect(await isWaiting(writing)).toBe(true)
  again.abort()
  expect(await writing).toBe("ECANCELED")
  expect(await transfers.readPipe(read, CHUNK)).toHaveLength(CHUNK)
})

testInRust("a cancelled call is over at once, without a look at the tables", async () => {
  const { listener, notices } = await world()
  const transfers = listener()
  const { read } = await transfers.createPipe()
  const cancel = new AbortController()
  const reading = codeOf(() => transfers.readPipe(read, 1, cancel.signal))
  expect(await isWaiting(reading)).toBe(true)
  // From now on nobody looks from time to time.
  notices.stop()
  cancel.abort()
  expect(await reading).toBe("ECANCELED")
})

testInRust("a call that waits for the lock can be cancelled too", async () => {
  const { kernel, listener } = await world()
  const transfers = listener()
  const { read, write } = await transfers.createPipe()
  await transfers.writePipe(write, encoder.encode("abc"))
  const lock = new LockKeeper(kernel, KEEPER)
  lock.take()
  try {
    const cancel = new AbortController()
    const reading = codeOf(() => transfers.readPipe(read, CHUNK, cancel.signal))
    expect(await isWaiting(reading)).toBe(true)
    cancel.abort()
    expect(await reading).toBe("ECANCELED")
  } finally {
    lock.drop()
  }
  expect(textOf(await transfers.readPipe(read, CHUNK))).toBe("abc")
})

testInRust("a release ends the call that waits, and so does the end of the listener", async () => {
  const { counts, listener } = await world()
  const before = counts()
  const transfers = listener()
  const [one, other] = [await transfers.createPipe(), await transfers.createPipe()]
  const reading = codeOf(() => transfers.readPipe(one.read, 1))
  const late = codeOf(() => transfers.readPipe(other.read, 1))
  expect(await isWaiting(reading)).toBe(true)
  await transfers.release(one.read)
  expect(await reading).toBe("ECANCELED")
  expect(await codeOf(() => transfers.readPipe(one.read, 1))).toBe("EBADF")
  expect(await codeOf(() => transfers.release(one.read))).toBe("EBADF")
  expect(await codeOf(() => transfers.writePipe(one.write, Uint8Array.of(1)))).toBe("EPIPE")
  expect(await isWaiting(late)).toBe(true)
  await transfers.end()
  expect(await late).toBe("ECANCELED")
  expect(counts()).toEqual(before)
})
