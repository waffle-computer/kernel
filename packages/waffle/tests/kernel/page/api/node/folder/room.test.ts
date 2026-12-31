/** Programs in a folder of the computer, when there is little memory left. They wait for it like programs of the store. */
import { countPages } from "../../../../given-memory.ts"
import { endApp } from "../../../../apps/trees.ts"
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
import { FOLDER, mountOutside } from "../../../../core/outside.ts"
import type { WorkerKernel } from "../../../../../../kernel/worker/task/binding.ts"
import { G, Signal, signaled } from "../../../../../../kernel/tables/layout.ts"
import { startErrnoOf } from "../../../../../../kernel/abi/child-status.ts"
import { besideHost, sceneOf } from "../../../../scene.ts"
import { until } from "../../life/tools.ts"
import { programsOf } from "./in-world.ts"
import { openIn, Tree } from "./tree.ts"

const KIB = 1024
const LIMITS: MemoryLimits = { pages: 1000, spare: 100, small: 256, shared: 300 }
const PROGRAM = `${FOLDER}/next`
const FIRST = "/work/first"
/** Worker zero and one run the programs. */
const PRESSURE = 3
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
  readonly others: WorkerKernel
  charged: number
}
/** One Worker, or two that give each other every program. `next` is the program in the folder. */
async function scene(next: Uint8Array, isApart = false): Promise<Scene> {
  writeFileSync(tree.at("next"), next, { mode: RUNNABLE })
  const Host = isApart ? ApartHost : SuspendHost
  const elsewhere = programsOf(tree)
  const options = { memory: LIMITS, compile: compileChecked, checked: true, elsewhere }
  const host = await boot({ Host, ...options })
  const scene = await sceneOf(host)
  const { root } = scene
  root.mkdir(FOLDER)
  mountOutside(scene)
  const { kernel: others } = await besideHost(host, PRESSURE)
  return {
    page: await pageOn(host),
    root,
    hosts: isApart ? [host, beside(host, options, ApartHost)] : [host],
    others,
    charged: 0,
  }
}
/** Does something each time that a program has just begun to wait for memory. */
function whenWaiting({ hosts }: Scene, work: () => void): void {
  for (const { kernel } of hosts) {
    const { core, words } = kernel
    if (!core) {
      watchPressure(kernel, work)
      continue
    }
    const starve = core.starve.bind(core)
    core.starve = (exhausted) => {
      const counter = exhausted ? G.Exhausted : G.Starving
      const before = Atomics.load(words, counter)
      const answer = starve(exhausted)
      expect(answer).toBe(before + 1)
      expect(Atomics.load(words, counter)).toBe(before + 1)
      work()
      return answer
    }
  }
}
function watchPressure(kernel: WorkerKernel, work: () => void): void {
  const starve = kernel.starve.bind(kernel)
  kernel.starve = (exhausted) => {
    starve(exhausted)
    work()
  }
}
function charge(scene: Scene, pages: number): void {
  const held = countPages(scene.others, pages)
  scene.charged += pages
  expect(held).toBe(scene.charged)
}

async function release(scene: Scene): Promise<void> {
  charge(scene, -scene.charged)
  await countIsRight(scene.hosts)
}

/** The others take all that is left, now or once the second Worker gets the program. */
function takeRest(scene: Scene, isApart: boolean): void {
  const { hosts, others } = scene
  const take = (): void => charge(scene, LIMITS.pages - others.memoryHeld())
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
        charge(all, -LIMITS.pages / 2)
      })
      takeRest(all, isApart)
      const pid = all.page.start(PROGRAM)
      const [who, status] = await all.page.ended()
      expect([who, endOf(status)]).toEqual([pid, LOOKED_AT])
      expect(waits).toBe(1)
      await release(all)
    },
    HANG_MS,
  )
  test.each(WAITS)(
    "one that is ended while it waits for its %s leaves nothing open",
    async (what, bytes) => {
      const all = await scene(bytes, isApart)
      const { page } = all
      const [before, seen] = [openIn(tree), [] as (readonly string[])[]]
      const during = before.concat(tree.at("next"))
      let pid = 0
      whenWaiting(all, () => {
        seen.push(openIn(tree))
        expect(endApp(page.kernel, pid, Signal.KILL)).toBe(0)
      })
      takeRest(all, isApart)
      pid = page.start(PROGRAM)
      expect(await page.ended()).toEqual([pid, signaled(Signal.KILL)])
      // Another Worker has read the file and closed it before it asks for the memory.
      const isRead = isApart && what === "memory"
      expect(seen).toEqual([isRead ? before : during])
      await until(() => openIn(tree).length === before.length)
      expect(openIn(tree)).toEqual(before)
      await release(all)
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
    charge(all, LIMITS.pages - own - free)
    const before = openIn(tree)
    const pid = all.page.start(FIRST)
    const [who, status] = await all.page.ended()
    expect([who, endOf(status)]).toEqual([pid, end])
    expect(openIn(tree)).toEqual(before)
    await release(all)
  },
  HANG_MS,
)
