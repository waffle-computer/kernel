/** Git has threads and forks. Its parent hears from the kernel when there is no memory in which it could go on beside its child. */
import { WorkerJobs } from "../worker-jobs.ts"
import { countPages, memoryCalls } from "../given-memory.ts"
import { expect } from "bun:test"
import { sh } from "./driver.ts"
import { limitMemories } from "./fork-scene.ts"
import { NONE } from "../../../kernel/tables/layout.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { type Image, pagesOf } from "../../../kernel/worker/program.ts"
import { reservedFor } from "../../../kernel/worker/settled.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { PROGRAM_MAX_MEMORY_PAGES as USUAL } from "../../../memory/shared-memory-limits.ts"
import { Spread } from "../../../kernel/worker/options.ts"
import { bootReleased } from "../check.ts"
import { testReleased } from "../program-tests.ts"
import { auditKernel } from "../audit/kernel.ts"

const ONE = reservedFor(USUAL)
const GIT = "git -c alias.child='!echo child' child"
/** Whoever forks hears that it can, and from then on the page lets programs have no other shared memory than those that are there. */
class Shrinking extends SuspendHost {
  static shrunk = 0
  override forkReserve(p: Task): number {
    if (!p.image!.program.shared) return super.forkReserve(p)
    limitMemories(this.kernel, 2 * ONE)
    const errno = super.forkReserve(p)
    limitMemories(this.kernel, 0)
    Shrinking.shrunk++
    return errno
  }
}
/** More pages than all programs may have. */
const PLENTY = 2 ** 29
/** Whoever forks grows after it has heard that it can, to save its stack. By then others have all that programs may have. */
class Growing extends SuspendHost {
  protected override lend(image: Image): void {
    const { kernel, shared } = this
    if (image.number === NONE) return super.lend(image)
    const pages = pagesOf(image) + 1
    shared.grow(image.number, pages)
    memoryCalls(kernel).setMemoryPages(image.number, pages)
    countPages(kernel, PLENTY)
    super.lend(image)
    countPages(kernel, -PLENTY)
  }
}
/** What a child of git says, three times, on a page with so much `room` for shared memories. */
async function forks(room: number, Host = SuspendHost) {
  const host = await bootReleased({ diagnostic: () => {}, Host })
  limitMemories(host.kernel, room)
  const { out, err } = await sh(host, `${GIT}; echo $?; ${GIT}; echo $?; ${GIT}; echo $?`)
  expect(auditKernel(host.kernel)).toEqual([])
  expect(host.kernel.sharedHeld()).toBe(host.kernel.sharedMade())
  expect(host.shared.counts.memories).toBeLessThanOrEqual(Math.floor(room / ONE))
  return { out, err }
}
testReleased(
  "its child leaves before the next program is compiled, also when there is room for one memory only",
  async () => {
    const calm = { spread: Spread.NONE, sliceMs: Infinity }
    const host = await bootReleased({ diagnostic: () => {}, ...calm })
    limitMemories(host.kernel, 2 * ONE)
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
  "in a crowded Worker its child leaves with the memory that is kept, and hears it when there is none",
  async () => {
    for (const { memories, said, sent } of [
      { memories: 1, said: "", sent: 0 },
      { memories: 2, said: "child\n", sent: 1 },
    ]) {
      const crowded = { Host: Counting, spread: Spread.CROWDED }
      const host = (await bootReleased({ diagnostic: () => {}, ...crowded })) as Counting
      limitMemories(host.kernel, memories * ONE)
      // Without it nobody waits in the queue.
      new WorkerJobs(host.kernel).setRoom(1)
      const { out } = await sh(host, `while :; do :; done & ${GIT}; kill $!; wait`)
      expect({ out, sent: host.sent }).toEqual({ out: said, sent })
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
testReleased("after a yes it doesn't matter what others take", async () => {
  Shrinking.shrunk = 0
  const { out, err } = await forks(2 * ONE, Shrinking)
  expect({ out, err }).toEqual({ out: "child\n0\nchild\n0\nchild\n0\n", err: "" })
  expect(Shrinking.shrunk).toBeGreaterThanOrEqual(3)
})
testReleased(
  "one that has grown since the yes needs more, and hears it when there is no more",
  async () => {
    const { out, err } = await forks(2 * ONE, Growing)
    expect(out).toBe(REFUSED)
    expect(err).toContain("fork")
  },
)
