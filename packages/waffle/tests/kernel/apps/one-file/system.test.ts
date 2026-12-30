/** Programs of the system, and copies of them, which nobody has compiled yet. */
import { endApp } from "../trees.ts"
import { expect, test } from "bun:test"
import { NONE, Signal, signaled } from "../../../../kernel/tables/layout.ts"
import { sceneOf } from "../../scene.ts"
import { pageOn } from "../page.ts"
import { moves, put, RUNNABLE } from "./changes.ts"
import { ending, LOOKED_AT, OTHER, SYSTEM } from "./programs.ts"
import { boot, compileChecked, HANG_MS, NOTHING, type World, world } from "./world.ts"

test(
  "a copy of a system program whose first start was killed is compared with that program again",
  async () => {
    const { promise: isAsked, resolve } = Promise.withResolvers<void>()
    const host = await boot({ compile: () => (resolve(), new Promise(() => {})) })
    const { start, ended, kernel } = await pageOn(host)
    const { root } = await sceneOf(host)
    root.mkdir("/work")
    root.put("/work/copy", ending(SYSTEM), RUNNABLE)
    const { image } = host
    let compared = 0
    const copiedIn = image.copiedIn.bind(image)
    image.copiedIn = (bytes) => (compared++, copiedIn(bytes))

    const pid = start("/work/copy")
    await isAsked
    expect(endApp(kernel, pid, Signal.KILL)).toBe(0)
    expect(await ended()).toEqual([pid, signaled(Signal.KILL)])
    expect(compared).toBe(1)

    start("/work/copy")
    while (compared === 1) await Bun.sleep(1)
    expect(compared).toBe(2)
  },
  HANG_MS,
)

test(
  "at any step a link leads to a program of the system that nobody has started before",
  async () => {
    const ends = new Set<number>()
    const dir = "/work/first"
    for (let step = 0; !ends.has(NONE); step++) {
      const { other, run, isClean } = await world()
      await put(other, dir)
      ends.add(await run(dir, "l", () => moves("to-system", "l")(other, dir), step))
      await isClean()
    }
    expect(ends).toEqual(new Set([SYSTEM, LOOKED_AT, NONE]))
  },
  HANG_MS,
)
/** A folder in which `one` is a copy of the system's program. Its first start was killed before anybody had compiled that. */
async function withKilledCopy(dir: string): Promise<World> {
  const { promise: isAsked, resolve } = Promise.withResolvers<void>()
  let isSlow = true
  const made = await world({
    compile: (id, source, checked, signal) => {
      if (!isSlow || id === NONE) return compileChecked(id, source, checked, signal)
      const compiling = Promise.withResolvers<never>()
      // Its bytes count until it ends.
      signal.addEventListener("abort", () => compiling.reject(signal.reason))
      resolve()
      return compiling.promise
    },
  })
  const { host, other, kernel, start, ended } = made
  await put(other, dir)
  const { root } = await sceneOf(host)
  root.put(`${dir}/one`, ending(SYSTEM), RUNNABLE)
  const pid = start("l", { cwd: dir })
  await isAsked
  expect(endApp(kernel, pid, Signal.KILL)).toBe(0)
  expect(await ended()).toEqual([pid, signaled(Signal.KILL)])
  isSlow = false
  return made
}
test(
  "a copy of a system program was killed, and at any step of its next start a link leads to another program",
  async () => {
    const ends = new Set<number>()
    const dir = "/work/copy"
    for (let step = 0; !ends.has(NONE); step++) {
      const { other, run, isClean } = await withKilledCopy(dir)
      ends.add(await run(dir, "l", () => moves("to-two", "l")(other, dir), step))
      expect(await run(dir, "/usr/bin/system", NOTHING, 0)).toBe(SYSTEM)
      expect(await run(dir, `${dir}/one`, NOTHING, 0)).toBe(SYSTEM)
      expect(await run(dir, `${dir}/two`, NOTHING, 0)).toBe(OTHER)
      await isClean()
    }
    expect(ends).toEqual(new Set([OTHER, SYSTEM, NONE]))
  },
  HANG_MS,
)
