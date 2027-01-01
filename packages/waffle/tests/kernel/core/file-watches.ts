/**
 * The watches of a file that closes. They go with its last holder, all of them and nobody else's. `file-watch-faults.ts` lets one stay.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/file-watches.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { F } from "../../../kernel/tables/layout.ts"
import { MAX_WATCHES } from "../../../kernel/tables/rows.ts"
import { auditEpolls } from "../audit/epolls.ts"
import { ModuleRows } from "../core.ts"
import { stopClock } from "../world.ts"
import { EventProgram } from "./eventful-program.ts"
import { coreToTest } from "./files.ts"
import { type Cases, type Findings, isInRust, runCases } from "./findings.ts"
import { chooseCore } from "./version.ts"

const { Watch, WATCH_BASE } = ModuleRows
const EPOLLS = 3

/** The rows of all watches there are, each with the file that it watches. */
function watchesIn({ world: { kernel } }: Hand): ReadonlyMap<number, number> {
  const all = new Map<number, number>()
  for (let watch = 0; watch < MAX_WATCHES; watch++) {
    const row = WATCH_BASE + watch * Watch.WORDS
    if (kernel.words[row + Watch.Epoll]) all.set(watch, kernel.words[row + Watch.File]!)
  }
  return all
}
function tell(
  f: Findings,
  program: EventProgram,
  epolls: readonly number[],
  what: string,
  ready: readonly number[],
): void {
  for (const epoll of epolls) {
    f.equal(`${what}: a wait with ${epoll}`, program.wait(epoll, 0), 0)
    f.equal(`${what}: what ${epoll} tells`, program.told, ready.map((fd) => `${fd} in`).join(", "))
  }
}

const cases: Cases = {
  "a file closes that several epolls watch"(f) {
    const h = new Hand(false)
    const program = new EventProgram(h)
    const { kernel } = h.world
    const epolls = Array.from({ length: EPOLLS }, () => program.epoll()!)
    const [before, closing, between, behind] = Array.from({ length: 4 }, () =>
      program.eventfd(1)!,
    ) as [number, number, number, number]
    const copy = program.dup(closing, 0)!
    // So the watches of the one that closes have those of others before, between and behind them.
    const inOrder = [before, closing, between, copy, behind]
    for (const epoll of epolls)
      for (const fd of inOrder) f.equal(`watch ${fd}`, program.watch(epoll, fd), 0)
    const file = kernel.file(h.task.home, closing)
    const all = watchesIn(h)
    const others = Array.from(all).filter(([, watched]) => watched !== file)
    f.equal("watches of the file", kernel.fileWord(file, F.Watches), 2 * EPOLLS)
    f.equal("watches of others", others.length, 3 * EPOLLS)
    tell(f, program, epolls, "all are open", inOrder)

    f.equal("close one of two", program.close(closing), 0)
    f.equal("no watch goes", watchesIn(h).size, all.size)
    tell(f, program, epolls, "somebody has it still", inOrder)

    f.equal("the last holder closes it", program.close(copy), 0)
    f.equal("the watches that stay", Array.from(watchesIn(h)).join(" "), others.join(" "))
    const left = [before, between, behind]
    tell(f, program, epolls, "it is closed", left)
    // The next file gets its row, and nobody watches that one.
    const next = program.eventfd(1)!
    f.equal("the row of the next file", kernel.file(h.task.home, next), file)
    f.equal("its watches", kernel.fileWord(file, F.Watches), 0)
    tell(f, program, epolls, "another file in its row", left)
    f.equal("a watch of that one", program.watch(epolls[0]!, next), 0)
    tell(f, program, epolls.slice(0, 1), "one watches it", left.concat(next))

    f.isWhole(h)
    f.equal("the rows of epoll", auditEpolls(kernel).join("; "), "")
    isInRust(f, h, "epoll_create1", "epoll_ctl", "epoll_pwait", "fd_close")
  },
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreToTest)
await runCases(cases, () => false)
