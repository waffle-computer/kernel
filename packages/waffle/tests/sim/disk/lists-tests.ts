import { expect, test } from "bun:test"
import { join } from "node:path"
import { MANY_MEMORIES } from "../engine.ts"
import { HANG_MS } from "../seed-tests.ts"
import { DiskCheck } from "./checks.ts"

/** The programs of `fixedLists`. */
export const SWEEP = "sweep.ts"
const TORN_PAIRS = "torn-pairs.ts"
type Args = readonly string[]

/** A few points of each list. It has as many of them on both cores. */
const PARTS: readonly (readonly [program: string, args: Args, says: string])[] = [
  [SWEEP, ["--event", "broken", "disk-stays-broken"], "as it is: 0 of 50 points fail"],
  [TORN_PAIRS, ["--part", "0/1200"], "as it is: 50 runs, in 2 of them something never came"],
  [
    TORN_PAIRS,
    ["--refused", "--part", "0/200"],
    "as it is: 91 runs, in 21 of them something never came",
  ],
]
/** The first point that shows a fault, and what is wrong there. */
export interface ListFault {
  readonly program: string
  readonly args: Args
  readonly fault: string
  readonly says: string
}
/** In the files of the store, so both cores can have them. */
const FAULTS: readonly ListFault[] = [
  {
    program: SWEEP,
    args: ["--event", "broken", "sync-after-failed-flush"],
    fault: "failed-flush-counts-as-done",
    says: `${DiskCheck.STATE}: `,
  },
  {
    program: TORN_PAIRS,
    args: [],
    fault: "goes-on-with-a-torn-record",
    says: `${DiskCheck.STATE}: a tab goes on over what another one has saved`,
  },
  {
    program: TORN_PAIRS,
    args: ["--refused"],
    fault: "refused-root-record-counts-as-written",
    says: `${DiskCheck.OPENS}: a volume does not open: Error: the volume is damaged: both root records`,
  },
]
async function run(path: string, args: Args): Promise<readonly [code: number, said: string]> {
  const list = Bun.spawn([process.execPath, path].concat(args), {
    env: { ...process.env, ...MANY_MEMORIES },
    stdio: ["ignore", "pipe", "inherit"],
    timeout: HANG_MS,
    killSignal: "SIGKILL",
  })
  const said = await new Response(list.stdout).text()
  return [await list.exited, said]
}

/** The lists as `sim:long` runs them, by the programs in `folder`. `others` are faults of that core alone. */
export function testLists(folder: string, others: readonly ListFault[] = []): void {
  test.each(PARTS)(
    `${folder}: %s goes through %j`,
    async (program, args, says) => {
      const [code, said] = await run(join(import.meta.dir, "..", folder, program), args)
      expect(said).toContain(says)
      expect(code).toBe(0)
    },
    HANG_MS,
  )
  test.each(FAULTS.concat(others))(
    `${folder}: $program $args finds $fault`,
    async ({ program, args, fault, says }) => {
      const path = join(import.meta.dir, "..", folder, program)
      const [code, said] = await run(path, ["--with", fault].concat(args))
      expect(said).toContain(says)
      expect(code).toBe(1)
    },
    HANG_MS,
  )
}
