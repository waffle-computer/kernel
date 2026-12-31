/**
 * Programs map more pages of a file than there is room for in memory. What the disk brings for a mapping stays in memory until the
 * call is over, and the call before it must not keep anything, or the last ones wait for ever.
 */
import "../../../../kernel/core-install.ts"
import { afterAll, afterEach, expect, test } from "bun:test"
import { Head } from "../../../../kernel/tables/store.ts"
import { Core } from "../../core/builds.ts"
import { crowded, FEW_LEFT, markOf, servesAndRests } from "../../core/crowded.ts"
import { Findings } from "../../core/findings.ts"
import { Operation, PAGE, READ } from "../../core/mapping-fixture.ts"
import { chooseForFile } from "../../scene.ts"
import { type Program, SIZE, System, turn } from "./system.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const [BASE, TWIN] = [2 * PAGE, 9 * PAGE]
const fresh = { copy: BASE, twin: TWIN, capacity: PAGE }
/** Of the disk. A program maps so many at once. */
const STORE_PAGE = 4096
const TOGETHER = PAGE / STORE_PAGE
/** More than there are free pages. */
const PROGRAMS = FEW_LEFT + 8
/** Far more than any call here needs. */
const MOST_LOOKS = 1000
/** Each has a shared buffer. */
const BUDGET = (PROGRAMS + 1) * SIZE

let system: System | undefined
afterEach(() => system?.page.leave()(true))

type Call = (program: Program, fd: number, offset: number) => Promise<number>
const map: Call = (program, fd, offset) => program.request({ ...fresh, fd, offset })
/** What a call needs is on the disk each time. */
const calls: Readonly<Record<string, { readonly before?: Call; readonly call: Call }>> = {
  mmap: { call: map },
  mprotect: {
    before: (program, fd, offset) =>
      program.request({ copy: BASE, capacity: PAGE, prot: READ, fd, offset }),
    call: (program) =>
      program.request({ ...fresh, op: Operation.Protect, old: BASE, oldLength: PAGE }),
  },
}

for (const [name, { before, call }] of Object.entries(calls)) {
  inRust(`more programs than free pages get theirs from the disk by ${name}`, async () => {
    const f = new Findings()
    const all = crowded(f, PROGRAMS * TOGETHER, FEW_LEFT)
    const { h, near } = all.cold
    const mine = (system = new System(h.world, BUDGET))
    /** The disk Worker answers as long as the call takes. */
    const served = async (what: string, asked: Promise<number>): Promise<void> => {
      let isOver = false
      const over = (): void => void (isOver = true)
      void asked.then(over, over)
      for (let looks = 0; !isOver; looks++) {
        if (looks > MOST_LOOKS) throw new Error(`${what} waits for ever`)
        await turn()
        servesAndRests(all)
      }
      expect(await asked).toBe(0)
    }
    const programs = Array.from({ length: PROGRAMS }, () => {
      const program = mine.program()
      return { program, fd: program.open(all.path) }
    })
    for (const [i, { program, fd }] of programs.entries())
      if (before) await served(`program ${i}, before that,`, before(program, fd, i * PAGE))
    near.forget()
    expect(h.world.store[Head.PAGES_LEFT]).toBeLessThan(PROGRAMS)
    for (const [i, { program, fd }] of programs.entries()) {
      await served(`program ${i}`, call(program, fd, i * PAGE))
      expect(program.bytes[TWIN]).toBe(markOf(i * TOGETHER))
      expect(program.bytes[TWIN + PAGE - 1]).toBe(markOf((i + 1) * TOGETHER - 1))
      near.forget()
    }
    expect(f.wrong).toEqual([])
  })
}
