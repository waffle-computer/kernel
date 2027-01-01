/**
 * Git and what it starts under the Worker's own host, with every program that has a shared memory taken for one that maps files. So
 * its calls, sleeps, handlers, forks and execs go through the entry, first without a mapping and then with one behind all that git
 * knows of. Git has no store notes.
 */
import { afterEach, expect } from "bun:test"
import { type MappedWorker, mappedWorker } from "../../../../kernel/mapped.ts"
import { follow, SLOW } from "../../../../kernel/abi/gate.ts"
import type { Seat } from "../../../../kernel/abi/placement.ts"
import { Signal } from "../../../../kernel/abi/wire.ts"
import type { ProgramEntry } from "../../../../kernel/shared-memory/entry/program-entry.ts"
import { Spread } from "../../../../kernel/worker/options.ts"
import { type Image, PAGE, pagesOf } from "../../../../kernel/worker/program.ts"
import { SuspendHost } from "../../../../kernel/worker/suspend-host.ts"
import { auditKernel } from "../../audit/kernel.ts"
import { bootReleased } from "../../check.ts"
import { PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import { type Task } from "../../../../kernel/worker/task/task.ts"
import { memoryCalls } from "../../given-memory.ts"
import { testReleased } from "../../program-tests.ts"
import { ALL_STEPS_HANG_MS, besideHost } from "../../scene.ts"
import { sh } from "../../worker/driver.ts"
import { bind } from "../fixture.ts"
import { MappedFiles } from "../lifetime/files.ts"

const GIT = "git -c alias.child='!echo child' child"
const MAP = { module: "runtime_fs", name: "mmap_shared" }
const X = 100
/** Room for the loops of the first fill, the copy and its twin. */
const MORE = 3

class Mapping extends SuspendHost {
  behind!: MappedFiles
  doesMap = false
  arrivals = 0
  /** What was in the mapping whenever somebody came, each time one more. */
  readonly found: number[] = []
  private copy = 0

  protected override departs(image: Image, error: unknown): Promise<void> | undefined {
    if (!this.doesMap || this.copy !== 0 || !image.program.shared)
      return super.departs(image, error)
    return this.maps(image, error)
  }
  private async maps(image: Image, error: unknown): Promise<void> {
    await super.departs(image, error)
    const pages = pagesOf(image)
    this.shared.grow(image.number, pages + MORE)
    memoryCalls(this.kernel).setMemoryPages(image.number, pages + MORE)
    image.place.guest.follow()
    this.behind.room = pages * PAGE
    this.copy = (pages + 1) * PAGE
    const { proc } = image.place.seat
    await this.behind.map(image, proc, { copy: this.copy, twin: this.copy + PAGE })
    await this.arrives(image)
    await super.departs(image, error)
  }
  protected override arrives(image: Image): Promise<void> | undefined {
    return super.arrives(image)?.then(() => {
      this.arrivals++
      const { guest, seat } = image.place
      if (this.copy === 0 || this.behind.rows(seat.proc.slot).length === 0) return
      this.found.push(guest.bytes[this.copy + X]!)
      // It goes out with the program's own next call.
      guest.bytes[this.copy + X]!++
    })
  }
}

let host: Mapping | undefined
let loads = 0
/** How often a program of the host has slept through its entry, and has run a handler through it. */
let sleeps = 0
let handlers = 0
afterEach(async () => {
  if (!host) return
  expect(await host.behind.drained()).toBe(0)
  expect(auditKernel(host.kernel)).toEqual([])
  host = undefined
})

/** `breaks`: every exchange of a mapping throws. */
async function boot(doesMap: boolean, breaks = false): Promise<Mapping> {
  let files!: MappedFiles
  loads = sleeps = handlers = 0
  const load = async () => {
    loads++
    return breaks ? broken : bind
  }
  const mappings = (worker: ConstructorParameters<typeof MappedFiles>[0]): MappedWorker => {
    files = new MappedFiles(worker)
    const made = mappedWorker(worker.core!, worker, load)
    const { programs } = made
    return {
      ...made,
      selects: ({ shared }) => shared,
      programs: {
        ...programs,
        enter: ({ wanted, memory }, ...given) =>
          counted(programs.enter({ wanted: wanted.concat(MAP), memory }, ...given), given[0]),
      },
    }
  }
  const made = (await bootReleased({
    spread: Spread.NONE,
    Host: Mapping,
    mappings,
  })) as Mapping
  const page = await besideHost(made, PAGE_OWNER)
  page.kernel.mutex.mayPark = false
  files.joinPage(page.kernel.core)
  made.behind = files
  made.doesMap = doesMap
  return (host = made)
}
/** Counts what the host lets the entry do. All of a handler is in Wasm, because it can sleep. */
function counted(
  entry: ProgramEntry | undefined,
  { broken }: Seat<Task>,
): ProgramEntry | undefined {
  if (!entry) return undefined
  const [outside, around] = [entry.outside.bind(entry), entry.aroundHandlers.bind(entry)]
  const counts = (): number => {
    handlers++
    return SLOW
  }
  entry.outside = (...given) => {
    sleeps++
    return outside(...given)
  }
  entry.aroundHandlers = (dispatch) => {
    const own = dispatch as unknown as WebAssembly.ImportValue
    return around(follow("", counts, own, broken) as unknown as () => number)
  }
  return entry
}
const broken: typeof bind = (...given) => ({
  ...bind(...given),
  exchange: () => {
    throw new Error("half an exchange")
  },
})
const inRust = (name: string, work: () => Promise<void>): void =>
  testReleased(name, work, ALL_STEPS_HANG_MS)

inRust("git works as before while nothing is mapped, and nothing is loaded for it", async () => {
  const made = await boot(false)
  expect(await sh(made, `${GIT}; echo $?`)).toMatchObject({ out: "child\n0\n", status: 0 })
  expect(made.arrivals).toBeGreaterThan(1)
  expect(loads).toBe(0)
})
inRust("with a mapping, each of its processes finds what the last one has stored", async () => {
  const made = await boot(true)
  expect(await sh(made, `${GIT}; echo $?`)).toMatchObject({ out: "child\n0\n", status: 0 })
  const { found } = made
  expect(found.length).toBeGreaterThan(2)
  expect(found).toEqual(Array.from(found, (_, at) => at))
  expect(loads).toBeGreaterThan(0)
})
inRust("a mapped program sleeps and runs its handlers through its entry", async () => {
  const made = await boot(true)
  // Git has a handler for this that ends its child, and then it ends by the signal itself. It installs that once the child has begun.
  const ends = "git -c alias.child='!sleep 1; kill -TERM $PPID; sleep 5' child"
  const { out } = await sh(made, `${GIT}; ${ends}; echo $?`)
  expect(out).toEndWith(`child\n${128 + Signal.TERM}\n`)
  expect(made.found.length).toBeGreaterThan(2)
  expect(sleeps).toBeGreaterThan(0)
  expect(handlers).toBe(1)
})
inRust(
  "an exchange that breaks ends the program as SIGKILL does, and nothing of it stays",
  async () => {
    const made = await boot(true, true)
    const { out, status } = await sh(made, `${GIT} 2> /dev/null; echo $?`)
    expect(status).toBe(0)
    expect(out).toEndWith(`${128 + Signal.KILL}\n`)
    expect(loads).toBeGreaterThan(0)
  },
)
