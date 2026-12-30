/**
 * Git has a shared memory and forks without another thread. Here it has a file mapped behind everything that it knows of, so all
 * of its forks and those of its children take the way that a program with shared mappings takes.
 */
import { afterEach, expect } from "bun:test"
import { NONE } from "../../../../kernel/core.ts"
import { Spread } from "../../../../kernel/worker/options.ts"
import { type Image, PAGE, pagesOf, type Snapshot } from "../../../../kernel/worker/program.ts"
import { SuspendHost } from "../../../../kernel/worker/suspend-host.ts"
import { auditKernel } from "../../audit/kernel.ts"
import { bootReleased } from "../../check.ts"
import { PAGE_OWNER } from "../../core.ts"
import { memoryCalls } from "../../given-memory.ts"
import { testInRust } from "../../program-tests.ts"
import { ALL_STEPS_HANG_MS, besideHost } from "../../scene.ts"
import { sh } from "../../worker/driver.ts"
import { type Layout, MappedFiles } from "./files.ts"

const GIT = "git -c alias.child='!echo child' child"
/** Something else computes, so whoever can leave this Worker does. */
const BESIDE = `while :; do :; done & ${GIT}; kill $!; wait`
const X = 100
/** By then nothing goes on, and the log says what each program waits for. */
const HANG_MS = 60_000
/** Room for the loops, the copy and its twin. */
const MORE = 3

/**
 * Gives git a mapping before it forks for the first time. Each of its processes counts one up there whenever it comes, and
 * brings that to the file at once. So whoever comes finds what the last one has left, wherever that was.
 */
class Mapping extends SuspendHost {
  mapped!: MappedFiles
  readonly found: (number | undefined)[] = []
  /** Whether a child that was to be sent away can't go. */
  cannotSend = false
  /** Whether a turn is over as soon as a child has come, so that whoever has lent it the memory leaves. */
  parentsLeave = false
  said: readonly string[] = []
  sent = 0
  moved = 0
  /** For each program that has replaced git: whether it had given its memory back before its files closed. */
  readonly gaveBack: boolean[] = []
  private at: Layout | undefined
  private isMapping = false

  watch(): void {
    const { kernel } = this
    const { prepareExec } = kernel
    kernel.prepareExec = (slot) => {
      if (this.tasks.get(slot)?.image?.program.shared)
        this.gaveBack.push(kernel.memoryOf(slot) === NONE)
      prepareExec.call(kernel, slot)
    }
  }
  protected override departs(image: Image, error: unknown): Promise<void> | undefined {
    if (!image.program.shared || this.isMapping) return super.departs(image, error)
    this.isMapping = true
    return this.maps(image, error)
  }
  /** It takes the memory behind everything that git has. */
  private async maps(image: Image, error: unknown): Promise<void> {
    const pages = pagesOf(image)
    this.shared.grow(image.number, pages + MORE)
    memoryCalls(this.kernel).setMemoryPages(image.number, pages + MORE)
    image.place.guest.follow()
    const at = { room: pages * PAGE, copy: (pages + 1) * PAGE, twin: (pages + 2) * PAGE }
    this.mapped.room = at.room
    await this.mapped.map(image, image.place.seat.proc, at)
    this.at = at
    await this.arrives(image)
    await super.departs(image, error)
  }
  protected override arrives(image: Image): Promise<void> | undefined {
    if (!image.program.shared || !this.at) return undefined
    return super.arrives(image)?.then(() => {
      this.countsUp(image, this.at!)
      if (this.parentsLeave && image.lenders.length > 0) this.split(image, true)
    })
  }
  private countsUp(image: Image, { copy, twin }: Layout): void {
    const { guest, seat } = image.place
    if (this.mapped.rows(seat.proc.slot).length === 0) return
    const { bytes } = guest
    expect(bytes[twin + X]).toBe(bytes[copy + X])
    this.found.push(bytes[copy + X])
    bytes[copy + X]!++
    void this.mappings!.threadIn(image)!.before()
  }
  protected override sendCaptured(...given: Parameters<SuspendHost["sendCaptured"]>): boolean {
    const [{ shared }, { proc }] = given
    if (!shared) return super.sendCaptured(...given)
    expect(this.kernel.memoryOf(proc.slot)).toBeLessThan(NONE)
    if (this.cannotSend || !super.sendCaptured(...given)) return false
    this.sent++
    return true
  }
  protected override free(image: Image): Snapshot[] {
    const lenders = super.free(image)
    if (image.program.shared) this.moved += lenders.length
    return lenders
  }
}

let host: Mapping | undefined
afterEach(async () => {
  if (!host) return
  expect(await host.mapped.drained()).toBe(0)
  expect(auditKernel(host.kernel)).toEqual([])
  host = undefined
})

async function boot(options: Parameters<typeof bootReleased>[0] = {}): Promise<Mapping> {
  let files!: MappedFiles
  const said: string[] = []
  const made = (await bootReleased({
    diagnostic: (text) => void said.push(text),
    ...options,
    Host: Mapping,
    mappings: (host) => (files = new MappedFiles(host, ({ shared }) => shared)),
  })) as Mapping
  made.mapped = files
  made.said = said
  const page = await besideHost(made, PAGE_OWNER)
  page.kernel.mutex.mayPark = false
  files.joinPage(page.kernel.core)
  made.watch()
  // Without it nobody waits in the queue.
  if (options.spread === Spread.CROWDED) made.kernel.room = 1
  return (host = made)
}
/** What `script` prints, and what git's processes have found. */
async function run(made: Mapping, script: string) {
  const hang = setTimeout(() => {
    console.log(made.describe(), made.said, made.found, made.mapped.log.slice(-20))
  }, HANG_MS)
  const { out, status } = await sh(made, script).finally(() => clearTimeout(hang))
  const { found, sent, moved, gaveBack, mapped } = made
  expect(found.length).toBeGreaterThan(2)
  expect(found).toEqual(Array.from(found, (_, at) => at))
  expect(new Set(gaveBack)).toEqual(new Set([true]))
  const fills = mapped.log.filter((line) => line.startsWith("fill")).length
  return { out, status, sent, moved, fills }
}
const inRust = (name: string, work: () => Promise<void>): void =>
  testInRust(name, work, ALL_STEPS_HANG_MS)

inRust("its child borrows the memory, and gives it back before its files close", async () => {
  const made = await boot({ spread: Spread.NONE, sliceMs: Infinity })
  expect(await run(made, `${GIT}; echo $?`)).toEqual({
    out: "child\n0\n",
    status: 0,
    sent: 0,
    moved: 0,
    fills: 0,
  })
})
inRust("git moves to another memory while its child computes", async () => {
  const made = await boot({ spread: Spread.NONE, sliceMs: Infinity })
  made.parentsLeave = true
  const { moved, fills, ...rest } = await run(made, `${GIT}; echo $?`)
  expect(rest).toEqual({ out: "child\n0\n", status: 0, sent: 0 })
  expect(moved).toBeGreaterThan(0)
  expect(fills).toBe(moved)
})
inRust("its child goes on elsewhere when the Worker is crowded", async () => {
  const made = await boot({ spread: Spread.CROWDED })
  const { out, sent, fills } = await run(made, BESIDE)
  expect({ out, sent, fills }).toEqual({ out: "child\n", sent: 1, fills: 1 })
})
inRust("its child borrows after all when nobody takes it", async () => {
  const made = await boot({ spread: Spread.CROWDED })
  made.cannotSend = true
  const { out, sent, fills, moved } = await run(made, BESIDE)
  expect({ out, sent }).toEqual({ out: "child\n", sent: 0 })
  expect(fills).toBe(moved)
})
