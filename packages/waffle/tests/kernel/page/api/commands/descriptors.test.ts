/** The page's descriptors: none is closed twice, because another command may have its number by then, and none is lost. */
import { countsOf } from "../../../audit/counts.ts"
import type { KernelTables } from "../../../audit/processes.ts"
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { Kernel } from "../../../core.ts"
import { PAGE_OWNER } from "../../../../../kernel/tables/layout.ts"
import { type Behaviour, type Made, makeRuntime } from "../fake-worker.ts"
import { chooseForFile } from "../../../scene.ts"
import { Core } from "../../../core/builds.ts"
import { ProcessInRust } from "../../../../../kernel/core/process-in-rust.ts"

const selected = await chooseForFile(afterAll)

const HANG_MS = 90_000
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
function make(onlooker?: (kernel: KernelTables) => void): Made["runtime"] {
  const all = makeRuntime(programs, {}, (memory, at) => {
    onlooker?.({ words: new Int32Array(memory), at })
    return Promise.resolve()
  })
  made.push(all)
  return all.runtime
}
afterEach(async () => {
  for (const { runtime } of made.splice(0)) await runtime.dispose()
})

function recordCloses(closed: number[]) {
  if (selected !== Core.TYPESCRIPT) {
    const { close } = ProcessInRust.prototype
    return spyOn(ProcessInRust.prototype, "close").mockImplementation(function (
      this: ProcessInRust,
      fd,
    ) {
      const errno = close.call(this, fd)
      closed.push(errno)
      return errno
    })
  }
  const { close } = Kernel.prototype
  return spyOn(Kernel.prototype, "close").mockImplementation(function (this: Kernel, slot, fd) {
    const errno = close.call(this, slot, fd)
    if (this.worker === PAGE_OWNER) closed.push(errno)
    return errno
  })
}

/** Start the second command in the very turn in which the page collected the first. */
function afterWait(ended: () => void) {
  if (selected !== Core.TYPESCRIPT) {
    const { collect } = ProcessInRust.prototype
    return spyOn(ProcessInRust.prototype, "collect").mockImplementation(function (
      this: ProcessInRust,
      status,
    ) {
      const collected = collect.call(this, status)
      if (collected) ended()
      return collected
    })
  }
  const { wait } = Kernel.prototype
  return spyOn(Kernel.prototype, "wait").mockImplementation(function (this: Kernel, ...given) {
    const errno = wait.apply(this, given)
    if (errno === 0 && given[4][0] !== 0) ended()
    return errno
  })
}

test.each([
  ["bytes", () => new Uint8Array(1)],
  ["a stream that never ends", endless],
])("no descriptor is closed twice when the input is %s", async (_, stdin) => {
  const runtime = make()
  await runtime.run("/bin/true")
  const closed: number[] = []
  const spy = recordCloses(closed)
  try {
    await runtime.run("/bin/true", [], { stdin: stdin() })
    await Bun.sleep(5)
    expect(closed.length).toBeGreaterThan(0)
    expect(closed.filter((errno) => errno < 0)).toEqual([])
  } finally {
    spy.mockRestore()
  }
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
        const options = { stdin: encoder.encode(word) }
        const { stdout, exit } = await runtime.run("/bin/cat", [], options)
        return [decoder.decode(stdout.bytes), exit?.kind]
      }
      let second: Promise<unknown> | undefined
      const spy = afterWait(() => {
        second ??= begin()
      })
      try {
        await runtime.run("/bin/true", [], { stdin: endless() })
      } finally {
        spy.mockRestore()
      }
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
    let look!: KernelTables
    const runtime = make((kernel) => (look = kernel))
    await runtime.run("/bin/true")
    await Bun.sleep(20)
    const before = countsOf(look)
    const kinds = new Set<string | undefined>()
    for (let round = 0; round < 4; round++) {
      const all = Array.from({ length: MANY }, () => runtime.run("/bin/true"))
      for (const { exit } of await Promise.all(all))
        kinds.add(exit?.kind === "start-failed" ? exit.error : exit?.kind)
      for (let i = 0; i < 200 && !Bun.deepEquals(countsOf(look), before); i++) await Bun.sleep(5)
    }
    expect(kinds).toEqual(new Set(["exited", "EAGAIN"]))
    expect(countsOf(look)).toEqual(before)
  },
  HANG_MS,
)
