/** The parts of a program with libraries come when somebody first runs it. */
import { expect, test } from "bun:test"
import { linkedSource } from "../../../kernel/linking/linked-source.ts"
import { mergeLinked } from "../../../kernel/linking/merge.ts"
import { core, coreMember, library, member } from "./members.ts"

const RESERVE = "reserve"
const never = new AbortController().signal
const whole = (): Promise<Uint8Array<ArrayBuffer>> =>
  mergeLinked({
    core: coreMember(core()),
    libraries: [member("library", library())],
    reserve: RESERVE,
  })

test("nothing is loaded before the first run, and then all parts at the same time", async () => {
  const asked: string[] = []
  const gate = Promise.withResolvers<void>()
  const later = (id: string, bytes: Uint8Array) => async () => {
    asked.push(id)
    await gate.promise
    return bytes
  }
  const load = linkedSource({
    core: { ...coreMember(core()), source: later("core", core()) },
    libraries: [{ ...member("library", library()), source: later("library", library()) }],
    reserve: RESERVE,
  })
  expect(asked).toEqual([])
  const loading = load(never)
  expect(asked).toEqual(["core", "library"])
  gate.resolve()
  expect(await loading).toEqual(await whole())
})
test.each([
  ["a Uint8Array", library()],
  // Its `slice` makes no copy.
  ["a Buffer", Buffer.from(library())],
])(
  "what the app changes in its plan and in %s after it has registered the program makes no difference",
  async (_, mine) => {
    const initializeMemory: string[] = []
    const initialize = ["construct"]
    const libraries = [member("library", mine, { initializeMemory, initialize })]
    const load = linkedSource({ core: coreMember(core()), libraries, reserve: RESERVE })
    mine.fill(0)
    initializeMemory.push("absent")
    initialize.pop()
    libraries.pop()
    expect(await load(never)).toEqual(await whole())
  },
)
test("when one part cannot be had, the others are told to stop, and the next run tries again", async () => {
  const stopped: unknown[] = []
  let isBroken = true
  const load = linkedSource({
    core: {
      ...coreMember(core()),
      source: async (signal) => {
        if (!isBroken) return core()
        const stop = Promise.withResolvers<never>()
        signal.addEventListener("abort", () => {
          stopped.push(signal.reason)
          stop.reject(signal.reason)
        })
        return stop.promise
      },
    },
    libraries: [
      {
        ...member("library", library()),
        source: async () => {
          if (isBroken) throw new TypeError("offline")
          return library()
        },
      },
    ],
    reserve: RESERVE,
  })
  await expect(load(never)).rejects.toThrow("offline")
  expect(stopped.map(String)).toEqual(["TypeError: offline"])
  isBroken = false
  expect(await load(never)).toEqual(await whole())
})
test("a source that answers something else than bytes is named, and is no program that can't run", async () => {
  const { buffer } = library()
  const load = linkedSource({
    core: coreMember(core()),
    libraries: [{ ...member("library", library()), source: async () => buffer as never }],
    reserve: RESERVE,
  })
  const failure = await load(never).catch((error: unknown) => error)
  expect(failure).toEqual(new TypeError("link library: its source must return bytes"))
})
test("a load that nobody wants any more gives no program", async () => {
  const load = linkedSource({
    core: coreMember(core()),
    libraries: [member("library", library())],
    reserve: RESERVE,
  })
  await expect(load(AbortSignal.abort(new Error("gone")))).rejects.toThrow("gone")
})
