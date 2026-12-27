/** The comparison finds a version that does something else. Here both are in TypeScript, and the second one has a fault. */
import { afterAll, expect, test } from "bun:test"
import { type CombinedCalls, P } from "../core.ts"
import { answering, stopClock } from "../world.ts"
import { CASES } from "./cases.ts"
import { compareCase } from "./compare.ts"
import type { Version } from "./side.ts"

const HANG_MS = 120_000
const NO_ROOM = -24
const measure: Version = { name: "measure", core: { ...answering } }
/** `plant` changes the calls of each Worker. */
const planted = (plant: (calls: CombinedCalls) => void): Version => ({
  name: "planted",
  core: {
    ...measure.core,
    five: (calls, ...rest) => {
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
    expect(await compare(() => 0)).toBe("measure left the call to the other one")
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
