/** What the next case finds after one that was cut off, as `--known-seconds` does: nothing of it goes on. */
import type { Worker } from "playwright"
import { type Case, lines, PROMPT, Shell } from "../../programs/case.ts"
import { PageMachine } from "../hosts/in-page.ts"
import type { Machine } from "../hosts/machine.ts"
import type { FoundCase } from "../runner/areas.ts"
import { CaseTime } from "../runner/case-time.ts"
import { machineFor, READY } from "../runner/machines.ts"
import { Engine, When } from "../runner/names.ts"
import { TestPage } from "../runner/page.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { check } from "./programs.ts"

/** Enough to start all programs of the case. */
const CUT_MS = 3000
const LOOK_MS = 20
/** A signal to hang up ends neither of them, and the second one never waits. */
const STAY = "trap '' HUP INT TERM; sleep 1000 & while :; do :; done &"

const hanging: readonly Case[] = [
  { name: "a script that hangs", script: `${STAY} echo begun; wait`, out: "" },
  {
    name: "a terminal whose text never comes",
    async talk(terminal) {
      await terminal.see(PROMPT)
      await terminal.type(`${STAY}\n`)
      await terminal.see("what nobody says")
    },
  },
  { name: "a script that leaves programs behind", script: `(${STAY}) >/dev/null 2>&1`, out: "" },
]
/** Names each process and each file, but for itself and what started it, which is the driver. */
const next: Case = {
  name: "next",
  script: [
    "for each in /proc/[0-9]*; do",
    'case ${each#/proc/} in $$ | $PPID) ;; *) echo "$each" ;; esac',
    "done",
    "ls -A /work /tmp",
  ].join("\n"),
  out: lines("/tmp:", "", "/work:"),
}
const found = (each: Case): FoundCase => ({
  name: each.name,
  area: "cut-off",
  shell: Shell.Dash,
  each,
  needsThreads: false,
})

const nothing = (): void => {}

interface Place {
  readonly machine: Machine
  workers(): readonly Worker[]
}
async function placeFor(run: TestRun): Promise<Place> {
  if (run.plan.engine === Engine.Bun) return { machine: await machineFor(run), workers: () => [] }
  const { evaluate, page } = await TestPage.open(run, Site.New, { ready: READY })
  return { machine: new PageMachine(evaluate), workers: () => page.workers() }
}

async function cutOff(run: TestRun): Promise<void> {
  const chosen = run.choose(hanging)
  const { machine, workers } = await placeFor(run)
  await machine.boot()
  for (const each of chosen)
    await run.test(each.name, async () => {
      const before = workers()
      const time = new CaseTime(CUT_MS)
      const problem = await check(machine, found(each), { note: nothing, time })
      if (problem === undefined || !time.isCut) return `it was not cut off: ${problem}`
      const after = await check(machine, found(next), {
        note: nothing,
        time: new CaseTime(),
      })
      return after ?? (await stillThere(before, workers))
    })
  await machine.dispose()
}
/** The browser needs a moment to say that a Worker has ended. */
async function stillThere(
  before: readonly Worker[],
  workers: Place["workers"],
): Promise<string | undefined> {
  const until = performance.now() + CUT_MS
  for (;;) {
    const now = workers()
    const left = before.filter((worker) => now.includes(worker)).length
    if (left === 0) return undefined
    if (performance.now() > until) return `${left} of ${before.length} Workers go on`
    await Bun.sleep(LOOK_MS)
  }
}

const suite: Suite = {
  about: "What is left of a case that was cut off because it is known to fail: nothing",
  engines: [Engine.Bun, ...BROWSERS],
  kernels: ONLY_NEW,
  parts: ["1/1"],
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  run: cutOff,
}
export default suite
