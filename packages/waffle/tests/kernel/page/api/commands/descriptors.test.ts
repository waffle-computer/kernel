/** The page's descriptors: none is closed twice, because another command may have its number by then, and none is lost. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { Kernel, PAGE_OWNER } from "../../../core.ts"
import { type Behaviour, type Made, makeRuntime } from "../fake-worker.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const HANG_MS = 90_000
/** A command that lost its input would wait for it until then. */
const DEADLINE_MS = 700
/** An end takes fewer turns of the page than this. */
const TURNS = 60
/** More than the tables have room for. */
const MANY = 200
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const programs: Record<string, Behaviour> = {
  "/bin/true": () => Promise.resolve(0),
  "/bin/cat": async ({ read, write }) => {
    for (let bytes = await read(0); bytes; bytes = await read(0)) await write(1, bytes)
    return 0
  },
}
const endless = (): ReadableStream<Uint8Array> => new ReadableStream<Uint8Array>()

const made: Made[] = []
function make(onlooker?: (kernel: Kernel) => void): Made["runtime"] {
  const all = makeRuntime(programs, {}, (memory, at) => {
    onlooker?.(new Kernel(memory, at, PAGE_OWNER))
    return Promise.resolve()
  })
  made.push(all)
  return all.runtime
}
afterEach(async () => {
  for (const { runtime } of made.splice(0)) await runtime.dispose()
})

test.each([
  ["bytes", () => new Uint8Array(1)],
  ["a stream that never ends", endless],
])("no descriptor is closed twice when the input is %s", async (_, stdin) => {
  const runtime = make()
  await runtime.run("/bin/true")
  const failed: number[] = []
  const { close } = Kernel.prototype
  const spy = spyOn(Kernel.prototype, "close").mockImplementation(function (
    this: Kernel,
    slot,
    fd,
  ) {
    const errno = close.call(this, slot, fd)
    if (this.worker === PAGE_OWNER && errno < 0) failed.push(fd)
    return errno
  })
  await runtime.run("/bin/true", [], { stdin: stdin() })
  await Bun.sleep(5)
  spy.mockRestore()
  expect(failed).toEqual([])
})
test(
  "a command that starts in any turn of another one's end keeps its pipes",
  async () => {
    const wrong: unknown[] = []
    for (let turns = 0; turns < TURNS; turns++) {
      const runtime = make()
      await runtime.run("/bin/true")
      const word = `word ${turns}`
      const begin = async (): Promise<unknown> => {
        for (let turn = 0; turn < turns; turn++) await Promise.resolve()
        const options = { stdin: encoder.encode(word), deadlineMs: DEADLINE_MS }
        const { stdout, exit } = await runtime.run("/bin/cat", [], options)
        return [decoder.decode(stdout.bytes), exit?.kind]
      }
      let second: Promise<unknown> | undefined
      const { wait } = Kernel.prototype
      const spy = spyOn(Kernel.prototype, "wait").mockImplementation(function (
        this: Kernel,
        ...given
      ) {
        const errno = wait.apply(this, given)
        if (errno === 0 && given[4][0] !== 0) second ??= begin()
        return errno
      })
      await runtime.run("/bin/true", [], { stdin: endless() })
      spy.mockRestore()
      const answer = await second!.catch(String)
      if (!Bun.deepEquals(answer, [word, "exited"])) wrong.push([turns, answer])
      // A page has one runtime at a time.
      await runtime.dispose()
    }
    expect(wrong).toEqual([])
  },
  HANG_MS,
)
test(
  "commands that find no room all say so, and leave nothing behind",
  async () => {
    let look!: Kernel
    const runtime = make((kernel) => (look = kernel))
    await runtime.run("/bin/true")
    await Bun.sleep(20)
    const before = look.counts()
    const kinds = new Set<string | undefined>()
    for (let round = 0; round < 4; round++) {
      const all = Array.from({ length: MANY }, () => runtime.run("/bin/true"))
      for (const { exit } of await Promise.all(all))
        kinds.add(exit?.kind === "start-failed" ? exit.error : exit?.kind)
      for (let i = 0; i < 200 && !Bun.deepEquals(look.counts(), before); i++) await Bun.sleep(5)
    }
    expect(kinds).toEqual(new Set(["exited", "EAGAIN"]))
    expect(look.counts()).toEqual(before)
  },
  HANG_MS,
)
