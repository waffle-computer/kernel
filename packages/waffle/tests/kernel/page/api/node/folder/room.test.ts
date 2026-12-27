/** Programs in a folder of the computer, when there is little memory left. They wait for it like programs of the store. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { ENOMEM } from "../../../../../../kernel/abi/wire.ts"
import type { MemoryLimits } from "../../../../../../kernel/worker/instances/memory-budget.ts"
import { SuspendHost } from "../../../../../../kernel/worker/suspend-host.ts"
import { RUNNABLE } from "../../../../apps/one-file/changes.ts"
import { ending, execs, LOOKED_AT } from "../../../../apps/one-file/programs.ts"
import {
  ApartHost,
  beside,
  boot,
  compileChecked,
  countIsRight,
  HANG_MS,
} from "../../../../apps/one-file/world.ts"
import { type Page, pageOn } from "../../../../apps/page.ts"
import type { Root } from "../../../../callers.ts"
import { coreNamed } from "../../../../core/builds.ts"
import { FOLDER, mountOutside, saysWhenClosed } from "../../../../core/outside.ts"
import { endApp, Kernel, Signal, startErrnoOf } from "../../../../core.ts"
import { sceneOf } from "../../../../scene.ts"
import { until } from "../../life/tools.ts"
import { programsOf } from "./in-world.ts"
import { openIn, Tree } from "./tree.ts"

const KIB = 1024
const LIMITS: MemoryLimits = { pages: 1000, spare: 100, small: 256, shared: 300 }
const PROGRAM = `${FOLDER}/next`
const FIRST = "/work/first"
const SIGNAL_BITS = 0x7f
/** Its status, or the errno of a program that did not start. */
const endOf = (status: number): number => startErrnoOf(status) || status >> 8

let tree: Tree
beforeEach(() => {
  tree = new Tree()
})
afterEach(() => tree.remove())

interface Scene {
  readonly page: Page
  readonly hosts: readonly SuspendHost[]
  readonly root: Root
  /** What the programs of another Worker have. */
  readonly others: Kernel
}
/** One Worker, or two that give each other every program. `next` is the program in the folder. */
async function scene(next: Uint8Array, isApart = false): Promise<Scene> {
  writeFileSync(tree.at("next"), next, { mode: RUNNABLE })
  const Host = isApart ? ApartHost : SuspendHost
  const elsewhere = programsOf(tree)
  const options = { memory: LIMITS, compile: compileChecked, checked: true, elsewhere }
  const host = await boot({ Host, ...options })
  const { root } = await sceneOf(host)
  root.mkdir(FOLDER)
  mountOutside(host.files)
  const { memory, at } = host.kernel
  return {
    page: await pageOn(host),
    root,
    hosts: isApart ? [host, beside(host, options, ApartHost)] : [host],
    others: new Kernel(memory, at, 1),
  }
}
/** Does something each time that a program has just begun to wait for memory. */
function whenWaiting({ hosts }: Scene, work: () => void): void {
  for (const { kernel } of hosts) {
    const { starve } = kernel
    kernel.starve = (...given) => {
      starve.apply(kernel, given)
      work()
    }
  }
}
/** The others take all that is left, now or once the second Worker gets the program. */
function takeRest({ hosts, others }: Scene, isApart: boolean): void {
  const take = (): void => void others.countMemory(LIMITS.pages - others.memoryHeld())
  if (!isApart) return take()
  const { kernel } = hosts[1]!
  const { takeJob } = kernel
  kernel.takeJob = (...given) => {
    take()
    return takeJob.apply(kernel, given)
  }
}

/** For what it waits: its file has more than a page, or its memory. */
const WAITS = [
  ["bytes", ending(LOOKED_AT, 200 * KIB)],
  ["memory", ending(LOOKED_AT, KIB, { pages: 200 })],
] as const
describe.each([
  ["in the Worker that finds it", false],
  ["in another Worker", true],
])("%s", (_, isApart) => {
  test.each(WAITS)(
    "a program of the folder waits for its %s until somebody gives up some",
    async (_what, bytes) => {
      const all = await scene(bytes, isApart)
      let waits = 0
      whenWaiting(all, () => {
        waits++
        all.others.countMemory(-LIMITS.pages / 2)
      })
      takeRest(all, isApart)
      all.page.start(PROGRAM)
      expect(endOf((await all.page.ended())[1])).toBe(LOOKED_AT)
      expect(waits).toBe(1)
    },
    HANG_MS,
  )
  test.each(WAITS)(
    "one that is ended while it waits for its %s leaves nothing open",
    async (what, bytes) => {
      const all = await scene(bytes, isApart)
      const { page, hosts, others } = all
      const [before, seen] = [openIn(tree), [] as (readonly string[])[]]
      const during = before.concat(tree.at("next"))
      // The Worker that finds the file closes it itself. The other one has it from the kernel, whose core has to say that it is closed.
      const after = isApart && !saysWhenClosed(coreNamed(process.env.LAB_CORE)) ? during : before
      let pid = 0
      whenWaiting(all, () => {
        seen.push(openIn(tree))
        endApp(page.kernel, pid, Signal.KILL)
      })
      takeRest(all, isApart)
      pid = page.start(PROGRAM)
      expect((await page.ended())[1] & SIGNAL_BITS).toBe(Signal.KILL)
      // Another Worker has read the file and closed it before it asks for the memory.
      const isRead = isApart && what === "memory"
      expect(seen).toEqual([isRead ? after : during])
      await until(() => openIn(tree).length === after.length)
      expect(openIn(tree)).toEqual(after)
      others.countMemory(-others.memoryHeld())
      await countIsRight(hosts)
    },
    HANG_MS,
  )
})
test.each([
  ["begins in the room of the one that it replaces", 0, LOOKED_AT],
  ["is refused while that one can still hear it", 1, ENOMEM],
])(
  "a program of the folder %s",
  async (_what, tooMuch, end) => {
    const [own, free] = [200, 20]
    const all = await scene(ending(LOOKED_AT, KIB, { pages: own + free + tooMuch }))
    all.root.mkdir("/work")
    all.root.put(FIRST, execs(PROGRAM, { pages: own }), RUNNABLE)
    all.others.countMemory(LIMITS.pages - own - free)
    const before = openIn(tree)
    all.page.start(FIRST)
    expect(endOf((await all.page.ended())[1])).toBe(end)
    expect(openIn(tree)).toEqual(before)
  },
  HANG_MS,
)
