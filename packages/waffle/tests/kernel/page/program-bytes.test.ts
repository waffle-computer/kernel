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
  const leaving = new AbortController()
  const source: ProgramSource = {
    atHand: async () => (asked.push("file"), file),
    async again() {
      asked.push("server")
      if (server) return server
      throw new Error("no server")
    },
    leaving: leaving.signal,
  }
  return { asked, source, leave: () => leaving.abort(new Error("it leaves")) }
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
test("the last one who leaves gives the bytes of its file to the page", async () => {
  const all = new ProgramBytes()
  const [first, last] = [sourceWith({ file: BYTES }), sourceWith({ file: BYTES })]
  const [endFirst, endLast] = [first, last].map(({ source }) => all.offer(PROGRAM, source))
  all.heard(PROGRAM, true, BYTES)
  first.leave()
  await endFirst!()
  expect(first.asked).toEqual([])
  last.leave()
  await endLast!()
  last.asked.length = 0
  expect(await has(all)).toBe(BYTES)
  expect(last.asked).toEqual([])
})
test("one who leaves without a file is not asked for the bytes, and keeps nobody waiting", async () => {
  const all = new ProgramBytes()
  const { asked, source, leave } = sourceWith({ server: BYTES })
  const end = all.offer(PROGRAM, source)
  all.heard(PROGRAM, true, undefined)
  leave()
  // Neither while it leaves nor afterwards.
  expect(await has(all)).toBeUndefined()
  await end()
  expect(await has(all)).toBeUndefined()
  expect(asked).toEqual(["file", "file"])
})
for (const [what, files] of [
  ["first", [BYTES, undefined]],
  ["last", [undefined, BYTES]],
] as const)
  test(`of several who leave together only the ${what} still has its file, and a fork finds the bytes at any moment`, async () => {
    for (let turns = 0; turns < 30; turns++) {
      const all = new ProgramBytes()
      const given = files.map((file) => ({ file }))
      const sources = given.map((state) => {
        const { source, leave } = sourceWith()
        return { source: { ...source, atHand: async () => state.file }, leave }
      })
      const ends = sources.map(({ source }) => all.offer(PROGRAM, source))
      all.heard(PROGRAM, true, undefined)
      for (const { leave } of sources) leave()
      // As two installations do it, each of which takes its own file away then.
      const gone = ends.map(async (end, at) => {
        await end()
        given[at]!.file = undefined
      })
      for (let i = 0; i < turns; i++) await undefined
      expect(await has(all), `after ${turns} turns`).toBe(BYTES)
      await Promise.all(gone)
      expect(await has(all)).toBe(BYTES)
    }
  })
test("a fork that asks while the page still reads the last file finds the bytes", async () => {
  const all = new ProgramBytes()
  const { source, leave } = sourceWith()
  const file = Promise.withResolvers<Uint8Array>()
  const end = all.offer(PROGRAM, { ...source, atHand: () => file.promise })
  all.heard(PROGRAM, true, undefined)
  leave()
  const ended = end()
  const got = has(all)
  file.resolve(BYTES)
  await ended
  expect(await got).toBe(BYTES)
})
test("a fork whose own look at the file came too late finds what the page has read before", async () => {
  const all = new ProgramBytes()
  const { source, leave } = sourceWith()
  const late = Promise.withResolvers<undefined>()
  let looks = 0
  const atHand = async (): Promise<Uint8Array | undefined> => (looks++ === 0 ? late.promise : BYTES)
  const end = all.offer(PROGRAM, { ...source, atHand })
  all.heard(PROGRAM, true, undefined)
  const got = has(all)
  leave()
  await end()
  late.resolve(undefined)
  expect(await got).toBe(BYTES)
})
test("one who leaves while another is asked is not asked any more", async () => {
  const all = new ProgramBytes()
  const [first, second] = [sourceWith(), sourceWith({ server: BYTES })]
  const answer = Promise.withResolvers<Uint8Array>()
  all.offer(PROGRAM, { ...first.source, again: () => answer.promise })
  const end = all.offer(PROGRAM, second.source)
  all.heard(PROGRAM, true, undefined)
  const got = all.bytesOf(PROGRAM, signal).catch(String)
  await Bun.sleep(1)
  second.leave()
  await end()
  answer.reject(new Error("no server"))
  expect(await got).toBe("Error: no server")
  expect(second.asked).not.toContain("server")
})
test("a fork that waits for one who leaves goes on at once, with those who are still there", async () => {
  for (const more of [undefined, { server: BYTES }]) {
    const all = new ProgramBytes()
    const { source, leave } = sourceWith()
    const asked = Promise.withResolvers<AbortSignal>()
    const again = (stop: AbortSignal): Promise<never> => (asked.resolve(stop), never())
    all.offer(PROGRAM, { ...source, again })
    all.heard(PROGRAM, true, undefined)
    const got = all.bytesOf(PROGRAM, signal).catch(String)
    const stop = await asked.promise
    // One who comes only now helps too.
    if (more) all.offer(PROGRAM, sourceWith(more).source)
    expect(stop.aborted).toBe(false)
    leave()
    expect(stop.aborted).toBe(true)
    expect(await got).toEqual(more ? BYTES : "Error: it leaves")
  }
})
test("the bytes that a Worker sends while the only one leaves stay here", async () => {
  const all = new ProgramBytes()
  const { source, leave } = sourceWith()
  const end = all.offer(PROGRAM, source)
  leave()
  all.heard(PROGRAM, true, BYTES)
  await end()
  expect(await has(all)).toBe(BYTES)
})
test("but not of a program that nobody has started, or that has all copies", async () => {
  const all = new ProgramBytes()
  const { asked, source } = sourceWith({ file: BYTES })
  await all.offer(PROGRAM, source)()
  all.heard(PROGRAM, true, undefined)
  const end = all.offer(PROGRAM, source)
  all.heard(PROGRAM, false, undefined)
  await end()
  expect([asked, await has(all)]).toEqual([[], undefined])
})
test("copies that come while it leaves make the bytes useless", async () => {
  const all = new ProgramBytes()
  const file = Promise.withResolvers<Uint8Array>()
  const end = all.offer(PROGRAM, { ...sourceWith().source, atHand: () => file.promise })
  all.heard(PROGRAM, true, undefined)
  const ended = end()
  all.heard(PROGRAM, false, undefined)
  file.resolve(BYTES)
  await ended
  expect(await has(all)).toBeUndefined()
})
test("a program that is compiled only after that leaves its bytes itself, and a source that fails leaves none", async () => {
  const all = new ProgramBytes()
  const end = all.offer(PROGRAM, sourceWith().source)
  all.heard(PROGRAM, true, undefined)
  await end()
  expect(await has(all)).toBeUndefined()
  all.heard(PROGRAM, true, BYTES)
  expect(await has(all)).toBe(BYTES)
})
test("whoever doesn't wait any more goes on, and nothing listens to anybody's end afterwards", async () => {
  const all = new ProgramBytes()
  const [asker, silent] = [new AbortController(), sourceWith()]
  const asked = Promise.withResolvers<void>()
  all.offer(PROGRAM, { ...silent.source, again: () => (asked.resolve(), never()) })
  all.heard(PROGRAM, true, undefined)
  const got = all.bytesOf(PROGRAM, asker.signal).catch(String)
  await asked.promise
  const signals = [asker.signal, silent.source.leaving]
  const listening = (): number[] => signals.map((each) => getEventListeners(each, "abort").length)
  expect(listening()).toEqual([1, 1])
  asker.abort(new Error("killed"))
  expect(await got).toBe("Error: killed")
  expect(listening()).toEqual([0, 0])
})
