/** Git has threads and forks. Its parent hears from the kernel when there is no memory in which it could go on beside its child. */
import { expect } from "bun:test"
import { sh } from "../../../kernel/worker/driver.ts"
import {
  makeAllowance,
  SharedAllowance,
} from "../../../kernel/worker/instances/shared-allowance.ts"
import { reservedFor } from "../../../kernel/worker/settled.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { PROGRAM_MAX_MEMORY_PAGES as USUAL } from "../../../memory/shared-memory-limits.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import { bootReleased } from "../check.ts"
import { testReleased } from "../program-tests.ts"

const ONE = reservedFor(USUAL)
const GIT = "git -c alias.child='!echo child' child"
/** Another Worker takes the room between the answer to the program and the fork itself. */
class TooLate extends SharedAllowance {
  override keep(): boolean {
    return false
  }
}
/** What a child of git says, three times, on a page with so much `room` for shared memories. */
async function forks(room: number, Allowance = SharedAllowance) {
  const allowance = new Allowance(makeAllowance())
  allowance.allow(room)
  const host = await bootReleased({ diagnostic: () => {}, allowance })
  const { out, err } = await sh(host, `${GIT}; echo $?; ${GIT}; echo $?; ${GIT}; echo $?`)
  expect(host.kernel.audit()).toEqual([])
  expect(allowance.kept).toBe(0)
  expect(host.shared.counts.memories).toBeLessThanOrEqual(Math.floor(room / ONE))
  return { out, err }
}
testReleased(
  "its child leaves before the next program is compiled, also when there is room for one memory only",
  async () => {
    const allowance = new SharedAllowance(makeAllowance())
    allowance.allow(2 * ONE)
    const calm = { spread: Spread.NONE, sliceMs: Infinity }
    const host = await bootReleased({ diagnostic: () => {}, allowance, ...calm })
    const { out, err } = await sh(host, "echo a | git -c alias.child='!cat' child")
    expect({ out, err }).toEqual({ out: "a\n", err: "" })
    // Git has never needed a second one.
    expect(host.shared.counts.memories).toBe(1)
  },
)
/** Counts the forked processes of git that leave for another Worker. */
class Counting extends SuspendHost {
  sent = 0
  protected override sendCaptured(...given: Parameters<SuspendHost["sendCaptured"]>): boolean {
    const isSent = super.sendCaptured(...given)
    if (isSent && given[0].name === "git") this.sent++
    return isSent
  }
}
testReleased(
  "in a crowded Worker its child leaves only when there is room for one more than both need",
  async () => {
    for (const [memories, sent] of [
      [2, 0],
      [3, 1],
    ] as const) {
      const allowance = new SharedAllowance(makeAllowance())
      allowance.allow(memories * ONE)
      const crowded = { Host: Counting, spread: Spread.CROWDED }
      const host = (await bootReleased({ diagnostic: () => {}, allowance, ...crowded })) as Counting
      // Without it nobody waits in the queue.
      host.kernel.room = 1
      const { out } = await sh(host, `while :; do :; done & ${GIT}; kill $!; wait`)
      expect({ out, sent: host.sent }).toEqual({ out: "child\n", sent })
    }
  },
)
/** The status with which git says that it can't. */
const REFUSED = "128\n128\n128\n"

testReleased("it forks when there is room for one more memory", async () => {
  expect(await forks(2 * ONE)).toEqual({ out: "child\n0\nchild\n0\nchild\n0\n", err: "" })
})
testReleased("without that it hears that it can't, and says so", async () => {
  const { out, err } = await forks(2 * ONE - 1)
  expect(out).toBe(REFUSED)
  expect(err).toContain("fork")
})
testReleased("so it does when somebody else was faster", async () => {
  const { out, err } = await forks(2 * ONE, TooLate)
  expect(out).toBe(REFUSED)
  expect(err).toContain("fork")
})
