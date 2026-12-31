/** The comparison finds a version that does something else. Here both are in TypeScript, and the second one has a fault. */
import { afterAll, expect, test } from "bun:test"
import type { CombinedCalls } from "../core.ts"
import { P } from "../../../kernel/tables/layout.ts"
import { answering, stopClock } from "../world.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"
import { type Case, childOf } from "./case.ts"
import { CASES } from "./cases.ts"
import { compareCase } from "./compare.ts"
import { linesOfWays } from "./digests.ts"
import type { Version } from "./side.ts"
import { tell } from "./written.ts"

await chooseForFile(afterAll, Core.TYPESCRIPT)

const HANG_MS = 120_000
const NO_ROOM = -24
const measure: Version = { name: "measure", core: { ...answering } }
/** `plant` changes the calls of each Worker. */
const planted = (plant: (calls: CombinedCalls) => void): Version => ({
  name: "planted",
  core: {
    ...measure.core,
    five: (calls, ...rest) => {
      if (!("fast" in calls)) throw new Error("these faults need comparison calls")
      plant(calls)
      return measure.core.five(calls, ...rest)
    },
  },
})
const compared = async (name: string, version: Version): Promise<string> =>
  (await compareCase(CASES.get(name)!, [measure, version])).bad.join("\n")
afterAll(stopClock())

test(
  "two equal versions",
  async () => {
    for (const name of ["make a pipe", "exit with open files", "write into a full pipe"])
      expect(
        await compared(
          name,
          planted(() => {}),
        ),
      ).toBe("")
  },
  HANG_MS,
)

const FAULTS: Readonly<
  Record<string, readonly [plant: (calls: CombinedCalls) => void, found: RegExp]>
> = {
  "another answer": [
    (calls) => {
      calls.pipe = () => NO_ROOM
    },
    /^the answers are 0 and -24/,
  ],
  "another result in the program's memory": [
    (calls) => {
      const pipe = calls.pipe.bind(calls)
      calls.pipe = (p, flags) => {
        const pair = pipe(p, flags)
        return (pair >>> 16) | ((pair & 0xffff) << 16)
      }
    },
    /^the program's memory at word \d+: 0 and 1/,
  ],
  "another word in the tables": [
    (calls) => {
      const pipe = calls.pipe.bind(calls)
      calls.pipe = (p, flags) => {
        calls.kernel.setProc(p.slot, P.Umask, 0o77)
        return pipe(p, flags)
      }
    },
    /^process 0, word \d+: \d+ and 63/,
  ],
  "a change that a stop does not take back": [
    (calls) => {
      const { kernel } = calls
      const pipe = calls.pipe.bind(calls)
      calls.pipe = (p, flags) => {
        const umask = kernel.proc(p.slot, P.Umask)
        kernel.setProc(p.slot, P.Umask, 0o77)
        const pair = pipe(p, flags)
        kernel.setProc(p.slot, P.Umask, umask)
        return pair
      }
    },
    /^planted stopped at step \d+ leaves what measure never does\nprocess 0, word \d+: 63 and \d+/,
  ],
}
for (const [name, [plant, found]] of Object.entries(FAULTS))
  test(
    `${name} is found`,
    async () => expect(await compared("make a pipe", planted(plant))).toMatch(found),
    HANG_MS,
  )

/** Where a call gets the second descriptor of a pipe. */
const SECOND_FD = 68
test(
  "each run of a call begins as the first one, also when its steps don't fit into one",
  async () => {
    const PIPES = 6
    const pipe = CASES.get("make a pipe")!
    let isFresh = false
    const call: Case["call"] = (p) => {
      isFresh = p.bytes[SECOND_FD] === 0
      return Array.from({ length: PIPES }, () => pipe.call(p)).join()
    }
    // The last of them has another mask for a while, but not in a program that has the results of a run before.
    const version = planted((calls) => {
      const { kernel } = calls
      const make = calls.pipe.bind(calls)
      let made = 0
      calls.pipe = (p, flags) => {
        const umask = kernel.proc(p.slot, P.Umask)
        const pair = make(p, flags)
        if (++made < PIPES || !isFresh) return pair
        kernel.setProc(p.slot, P.Umask, 0o77)
        kernel.setProc(p.slot, P.Umask, umask)
        return pair
      }
    })
    const { bad } = await compareCase({ ...pipe, call }, [measure, version])
    expect(bad.join("\n")).toMatch(
      /^planted stopped at step \d+ leaves what measure never does\nprocess 0, word \d+: 63 and \d+/,
    )
  },
  HANG_MS,
)

test(
  "somebody who was not woken is found",
  async () => {
    const version = planted((calls) => {
      const { kernel } = calls
      const kill = calls.kill.bind(calls)
      calls.kill = (p, pid, signal) => {
        const answer = kill(p, pid, signal)
        const slot = kernel.find(pid)
        kernel.setProc(slot, P.Wake, kernel.proc(slot, P.Wake) - 1)
        return answer
      }
    })
    expect(await compared("send a signal", version)).toMatch(/^woken were 4 and nobody/)
  },
  HANG_MS,
)

test(
  "a version that leaves a call to the other one is found, and one that no longer does",
  async () => {
    const tried = CASES.get("make a pipe")!
    const compare = async (answered: () => number, notInRust?: true): Promise<string> => {
      const versions = [measure, { ...measure, answered }] as const
      return (await compareCase({ ...tried, notInRust }, versions)).bad.join("\n")
    }
    let calls = 0
    expect(await compare(() => 0)).toBe("measure was not asked")
    expect(await compare(() => 0, true)).toBe("")
    expect(await compare(() => calls++)).toBe("")
    expect(await compare(() => calls++, true)).toMatch(/^measure answers this now/)
  },
  HANG_MS,
)

test(
  "a difference that a case gives a reason for is wanted, and only that",
  async () => {
    const tried = { ...CASES.get("make a pipe")!, unlikeTypeScript: "for a reason" }
    const compare = async (plant: (calls: CombinedCalls) => void): Promise<string> =>
      (await compareCase(tried, [measure, planted(plant)])).bad.join("\n")
    expect(await compare(() => {})).toBe("both cores do the same, so `unlikeTypeScript` can go")
    const [another] = FAULTS["another answer"]!
    expect(await compare(another)).toBe("")
    const breaks = (calls: CombinedCalls): void => {
      const pipe = calls.pipe.bind(calls)
      calls.pipe = (p, flags) => {
        const answer = pipe(p, flags)
        // Now each descriptor is above the highest one.
        calls.kernel.setProc(p.slot, P.FdHigh, 0)
        return answer
      }
    }
    expect(await compare(breaks)).toMatch(/^planted: /)
  },
  HANG_MS,
)

// Rust has no call that only joins this list, so it isn't among the cases. There `needs.ts` and `stopped.ts` in `core/` have a real
// read that waits.
test(
  "everybody looks again when the disk Worker is gone",
  async () => {
    const gone: Case = {
      prepare: (p) => p.kernel.waitForDisk(childOf(p).slot),
      call: (p) => p.kernel.endDiskWaits(),
    }
    const { lines, ways, bad } = await tell(gone, measure)
    expect(bad).toEqual([])
    expect(lines).toEqual([
      "wakes root and owner and group and stranger and child 1 and 43 rows that nobody has and every Worker",
      "the system: waits for the disk child 1 → none",
    ])
    expect(linesOfWays(ways)).toEqual([
      "before: files #a0feb631, processes #86ce9fd6, rest #02301a0c",
      "after: calls #74df5a58, woken #e8e84046, rest #4310783b",
    ])
  },
  HANG_MS,
)
