import { expect, test } from "bun:test"
import { P, PROC_BASE } from "../../../kernel/tables/layout.ts"
import { clock, stopClock } from "../world.ts"
import { BESIDE_DISK } from "./beside-disk.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { OUT, type Side, type Subject, together } from "./together.ts"
import { TERMINALS } from "./together-terminals.ts"
import { kernelDigest } from "./recorded-steps.ts"
import { forgetCore } from "./version.ts"

test("a kernel history follows a row when another table grows", () => {
  const digest = (words: number, values: readonly number[]): string =>
    kernelDigest(Int32Array.from(values), [
      { name: "socket", of: "kernel", from: 0, rows: 2, words },
      { name: "process", of: "kernel", from: 2 * words, rows: 1, words: 1 },
    ])
  const original = digest(1, [7, 8, 9])
  expect(digest(2, [7, 0, 8, 0, 9])).toBe(original)
  expect(digest(2, [7, 8, 0, 0, 9])).not.toBe(original)
  expect(digest(2, [7, 0, 8, 1, 9])).not.toBe(original)
  expect(digest(2, [8, 0, 7, 0, 9])).not.toBe(original)
})

// Each history runs on the build with steps beside the ordinary one.
const inRust = test.skipIf(coreNamed(process.env.LAB_CORE) !== Core.CHECKED)
const TERMINAL_SEED = 30
const INTERVAL = 100

async function run(subject: Subject, seed: number, count = 1) {
  const saved = clock.now
  const restart = stopClock()
  try {
    const builds = { core: Core.CHECKED, bytesOf: coreFile }
    return await together(seed, count, INTERVAL, builds, false, subject)
  } finally {
    forgetCore()
    clock.now = saved
    restart()
  }
}

/** Each build has its own fresh guest, and both get the same change. */
function atOpen(change: (side: Side, view: DataView) => void): Subject {
  return {
    ...TERMINALS,
    choose(dice, side, slot, index) {
      const step = TERMINALS.choose(dice, side, slot, index)
      if (index !== 0) return step
      return {
        ...step,
        async run(system) {
          const answer = await step.run(system)
          const view = new DataView(system.runners.get(slot)!.place.memory!.buffer)
          expect(view.getUint32(OUT, true)).toBe(0)
          expect(system.workers[0]!.kernel.proc(0, P.Umask)).toBe(0o022)
          change(system, view)
          return answer
        },
      }
    },
  }
}

inRust("a master opened as fd 0 cannot return fd 9 on both builds", async () => {
  const badFd = atOpen((_, view) => view.setUint32(OUT, 9, true))
  const { bad } = await run(badFd, TERMINAL_SEED)
  expect(bad.at(-1)).toMatch(/steps 0 to 99 gave .*recorded/)
})

inRust("a shared change to the first process's umask fails the history", async () => {
  const badMask = atOpen((side) => {
    side.tables.kernel[PROC_BASE + P.Umask] = 0o023
  })
  const { bad } = await run(badMask, TERMINAL_SEED)
  expect(bad.at(-1)).toMatch(/steps 0 to 99 gave .*recorded/)
})

inRust("a seed starts at the same time after a different seed", async () => {
  const seen: number[] = []
  const subject = {
    ...TERMINALS,
    habitsOf(seed: number) {
      if (seed === TERMINAL_SEED) seen.push(clock.now)
      return TERMINALS.habitsOf(seed)
    },
  }
  expect((await run(subject, TERMINAL_SEED)).bad).toEqual([])
  expect((await run(subject, TERMINAL_SEED - 1, 2)).bad).toEqual([])
  expect(seen).toEqual([1_700_000_000_000, 1_700_000_000_000])
})

inRust("a save shows only the calls dispatched, including the fallback stats", async () => {
  const events: string[] = []
  const { bad } = await run(
    {
      ...BESIDE_DISK,
      note(_seed, _first, expected, digest, rows) {
        expect(digest).toBe(expected)
        for (const row of rows) events.push(JSON.parse(row)[0])
      },
    },
    3,
  )
  expect(bad).toEqual([])
  expect(events[13]).toBe(
    "disk commit(1); 3 fchdir(2); 0 stat(-2,1,512,11,4096,96) /none/loop1; 1 stat(2,1,512,9,4096,96) /open/d/d; 2 truncate(8,512,9,4222966) /open/d/e",
  )
  expect(events[34]).toBe("2 stat(-2,0,512,6,4096,96) /dev/a")
  expect(events[35]).toBe("disk commit(1)")
})
