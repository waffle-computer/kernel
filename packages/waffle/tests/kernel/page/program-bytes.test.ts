/** Which programs' bytes the page keeps, because copies for `fork` may have to be made from them. */
import { getEventListeners } from "node:events"
import { expect, test } from "bun:test"
import { ProgramBytes, type ProgramSource } from "../../../kernel/page/fork/program-bytes.ts"

const PROGRAM = 7
const BYTES = Uint8Array.of(1, 2, 3)
const { signal } = new AbortController()

const never = (): Promise<never> => new Promise(() => {})
/** A source that counts what it is asked for. */
function sourceWith({ file, server }: { file?: Uint8Array; server?: Uint8Array } = {}) {
  const asked: string[] = []
  const source: ProgramSource = {
    atHand: async () => (asked.push("file"), file),
    async again() {
      asked.push("server")
      if (server) return server
      throw new Error("no server")
    },
  }
  return { asked, source }
}
const has = (all: ProgramBytes): Promise<Uint8Array | undefined> =>
  all.bytesOf(PROGRAM, signal).catch(() => undefined)

test("of several packages with one program, each is asked until one still has it", async () => {
  const [gone, last] = [sourceWith(), sourceWith({ file: BYTES })]
  const all = new ProgramBytes()
  for (const { source } of [gone, last]) all.offer(PROGRAM, source)
  all.heard(PROGRAM, true, undefined)
  expect(await has(all)).toBe(BYTES)
  // A file is nearer than any server.
  expect([gone.asked, last.asked]).toEqual([["file"], ["file"]])
  const others = new ProgramBytes()
  for (const { source } of [sourceWith(), sourceWith({ server: BYTES })])
    others.offer(PROGRAM, source)
  others.heard(PROGRAM, true, undefined)
  expect(await has(others)).toBe(BYTES)
})
test("a file that can't be read is not the end when the package has the bytes", async () => {
  const all = new ProgramBytes()
  const { source } = sourceWith({ server: BYTES })
  all.offer(PROGRAM, { ...source, atHand: () => Promise.reject(new Error("EIO")) })
  all.heard(PROGRAM, true, undefined)
  expect(await has(all)).toBe(BYTES)
})
test("nobody is asked for the bytes of a program that has all copies, and that is no failure", async () => {
  const all = new ProgramBytes()
  all.heard(PROGRAM, true, BYTES)
  all.heard(PROGRAM, false, undefined)
  expect(await all.bytesOf(PROGRAM, signal)).toBeUndefined()
  const { asked, source } = sourceWith({ file: BYTES })
  all.offer(PROGRAM, source)
  expect(await all.bytesOf(PROGRAM, signal)).toBeUndefined()
  expect(asked).toEqual([])
})
test("the bytes of a program that nobody can bring stay until it has all copies", async () => {
  const all = new ProgramBytes()
  all.heard(PROGRAM, true, BYTES)
  expect(await has(all)).toBe(BYTES)
  // With the first of its files of copies.
  all.heard(PROGRAM, true, undefined)
  expect(await has(all)).toBe(BYTES)
  all.heard(PROGRAM, false, undefined)
  expect(await has(all)).toBeUndefined()
})
test("a program that somebody can bring comes from its file, or else from its server", async () => {
  for (const [given, asked] of [
    [{ file: BYTES }, ["file"]],
    [{ server: BYTES }, ["file", "server"]],
  ] as const) {
    const all = new ProgramBytes()
    const from = sourceWith(given)
    all.offer(PROGRAM, from.source)
    all.heard(PROGRAM, true, Uint8Array.of(9))
    expect(from.asked).toEqual([])
    expect(await has(all)).toBe(BYTES)
    expect(from.asked).toEqual([...asked])
  }
})
test("what the page had to keep goes when somebody can bring it", async () => {
  const all = new ProgramBytes()
  all.heard(PROGRAM, true, Uint8Array.of(9))
  all.offer(PROGRAM, sourceWith({ file: BYTES }).source)
  expect(await has(all)).toBe(BYTES)
})
for (const given of [{ file: BYTES }, { server: BYTES }])
  test(`the last one who can bring it leaves the bytes here (${Object.keys(given)[0]})`, async () => {
    const all = new ProgramBytes()
    const [first, last] = [sourceWith(given), sourceWith(given)]
    const [endFirst, endLast] = [first, last].map(({ source }) => all.offer(PROGRAM, source))
    all.heard(PROGRAM, true, BYTES)
    await endFirst!(signal)
    expect(first.asked).toEqual([])
    await endLast!(signal)
    last.asked.length = 0
    expect(await has(all)).toBe(BYTES)
    expect(last.asked).toEqual([])
  })
test("but not of a program that nobody has started, or that has all copies", async () => {
  const all = new ProgramBytes()
  const { asked, source } = sourceWith({ file: BYTES })
  await all.offer(PROGRAM, source)(signal)
  all.heard(PROGRAM, true, undefined)
  const end = all.offer(PROGRAM, source)
  all.heard(PROGRAM, false, undefined)
  await end(signal)
  expect([asked, await has(all)]).toEqual([[], undefined])
})
test("copies that come while it leaves make the bytes useless", async () => {
  const all = new ProgramBytes()
  const file = Promise.withResolvers<Uint8Array>()
  const end = all.offer(PROGRAM, { atHand: () => file.promise, again: () => file.promise })
  all.heard(PROGRAM, true, undefined)
  const ended = end(signal)
  all.heard(PROGRAM, false, undefined)
  file.resolve(BYTES)
  await ended
  expect(await has(all)).toBeUndefined()
})
test("a program that is compiled only after that leaves its bytes itself, and a source that fails leaves none", async () => {
  const all = new ProgramBytes()
  const end = all.offer(PROGRAM, sourceWith().source)
  all.heard(PROGRAM, true, undefined)
  await end(signal)
  expect(await has(all)).toBeUndefined()
  all.heard(PROGRAM, true, BYTES)
  expect(await has(all)).toBe(BYTES)
})
test("a source that never answers keeps nobody waiting for ever", async () => {
  for (const source of [
    { atHand: never, again: never },
    { atHand: async () => undefined, again: never },
  ]) {
    const all = new ProgramBytes(5)
    const end = all.offer(PROGRAM, source)
    all.heard(PROGRAM, true, undefined)
    await end(signal)
    expect(await has(all)).toBeUndefined()
  }
})
test("a package that has gone leaves nothing behind that listens to the page's end", async () => {
  const all = new ProgramBytes()
  const page = new AbortController()
  const file = Promise.withResolvers<Uint8Array>()
  const end = all.offer(PROGRAM, { atHand: () => file.promise, again: never })
  all.heard(PROGRAM, true, undefined)
  const ended = end(page.signal)
  expect(getEventListeners(page.signal, "abort")).toHaveLength(1)
  file.resolve(BYTES)
  await ended
  expect(getEventListeners(page.signal, "abort")).toHaveLength(0)
})
test("when the page ends nobody brings anything any more, and whoever waits for it goes on", async () => {
  const all = new ProgramBytes()
  const [ending, over] = [new AbortController(), AbortSignal.abort()]
  const end = all.offer(PROGRAM, { atHand: never, again: never })
  all.heard(PROGRAM, true, undefined)
  const ended = end(ending.signal)
  ending.abort()
  await ended
  const { asked, source } = sourceWith({ file: BYTES })
  await all.offer(PROGRAM, source)(over)
  expect(asked).toEqual([])
})
