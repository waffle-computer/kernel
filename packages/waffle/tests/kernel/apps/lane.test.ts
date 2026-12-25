/** A command whose first program runs behind a lane, and the browser gives no Worker for it. */
import { afterEach, expect, test } from "bun:test"
import { LANES } from "../../../kernel/core.ts"
import { appCount, Errno, exited, Job, P, startErrnoOf } from "../core.ts"
import { sceneOf } from "../scene.ts"
import { build } from "../worker/module.ts"
import { type Lanes, openLanes, type Plan } from "./lane-page.ts"
import { execs } from "./one-file/programs.ts"

const HANG_MS = 20_000
const CANNOT_START = 126
const LANE = "/usr/bin/lane"
const NOTHING = build({ imports: [], functions: [{ code: [], export: "_start" }] })

let lanes: Lanes | undefined
afterEach(() => lanes?.close())

/** The program is there, and is given to Worker 0. Then another spare one is wanted, and 0 turns out to be lost. */
const LOST_WITH_PROGRAM: Plan = {
  compiled: ({ send }, compiled) => send({ compiled }),
  wanted: ({ send }, number) => number === 1 && send({ lost: 0, hasLived: false }),
}
/** Nobody has compiled the program yet, and each Worker is lost at once. */
const LOST_BEFORE_PROGRAM: Plan = { wanted: ({ send }, lost) => send({ lost, hasLived: false }) }

async function open(plan: Plan, early?: string): Promise<Lanes> {
  lanes = await openLanes({ lane: NOTHING }, ["lane"], plan, { early })
  const { root } = await sceneOf(lanes.host)
  root.put("/goes-on", execs(LANE), 0o755)
  return lanes
}

test.each([
  ["it has been given the program", LOST_WITH_PROGRAM],
  ["the program is still being compiled", LOST_BEFORE_PROGRAM],
])(
  "a command says that it could not begin when its Worker is lost and %s",
  async (_, plan) => {
    const { start, ended, kernel } = await open(plan)
    const pid = start(LANE)
    const [who, status] = await ended()
    expect([who, startErrnoOf(status)]).toEqual([pid, Errno.AGAIN])
    expect(appCount(kernel, pid)).toBe(0)
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
test.each([
  ["it has been given the program", LOST_WITH_PROGRAM],
  ["the program is still being compiled", LOST_BEFORE_PROGRAM],
])(
  "a command that goes on as such a program had begun, when its Worker is lost and %s",
  async (_, plan) => {
    const { start, ended, kernel } = await open(plan)
    const pid = start("/goes-on")
    expect(await ended()).toEqual([pid, exited(CANNOT_START)])
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
test(
  "a program that this Worker was given before it was there is found without another wake",
  async () => {
    const { pid, kernel } = await open({ wanted: () => {} }, LANE)
    const slots = Array.from({ length: kernel.at.processes }, (_, slot) => slot)
    const slot = slots.find((each) => kernel.proc(each, P.Pid) === pid)!
    expect(kernel.proc(slot, P.Worker)).toBe(LANES)
    while (kernel.proc(slot, P.Job) !== Job.None) await Bun.sleep(1)
  },
  HANG_MS,
)
