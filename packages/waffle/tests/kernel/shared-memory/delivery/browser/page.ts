/**
 * A page with a stored volume, whose disk Worker is the one that ships. It has to sleep without looking by itself while nothing is on
 * its way to it, with and without a mapped file, and still hear every message about one.
 */
import { CountedMemory } from "../../../../../kernel/page/memory/counted-memory.ts"
import { PageStore } from "../../../../../kernel/page/own/store.ts"
import { System, type SystemOptions } from "../../../../../kernel/page/system.ts"
import { MappingCalls, PartState } from "../../../../../kernel/shared-memory/calls.ts"
import { Tab, TabState } from "../../../../../kernel/tabs/tab.ts"
import { Answer } from "../../../../../kernel/core/shared-numbers.ts"
import { defaultSharedMemoryPlatform } from "../../../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../../../memory/reservations.ts"
import { Doing, G } from "../../../../../kernel/tables/layout.ts"
import { pageCore } from "../../../hosts/page-core.ts"
import { Home, MARK, PAGE, READY, TAB_DISK, type TestApi, type Times } from "./shared.ts"
import type { Ops } from "./worker.ts"

/** Longer than two looks of a disk Worker that waits for messages, and shorter than any other limit of its sleep. */
const QUIET_MS = 600
const LOOK_MS = 10
/** Only for what hangs. */
const PATIENCE_MS = 20_000
/** One that sleeps for so long with a message on its way doesn't hear it. A Worker without programs leaves later, which would wake it. */
const DEAF_MS = 5000
const LATE = 1
/** One page of a file, and the note behind it. */
const SIZE = PAGE + 4 * BigUint64Array.BYTES_PER_ELEMENT
const FILE_BYTES = 2 * 1024 * 1024
/** A disk Worker has gone to sleep by then. */
const REST_MS = 80
const [MAPPED, COLD] = ["/mapped", "/cold"]

const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
function check(isRight: boolean, what: string): asserts isRight {
  if (!isRight) throw new Error(what)
}
async function until(isSo: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const end = performance.now() + PATIENCE_MS
  while (!(await isSo())) {
    check(performance.now() < end, `never: ${what}`)
    await later(LOOK_MS)
  }
}

/** One system on a volume. */
class Run {
  private readonly calls: MappingCalls
  private constructor(
    readonly system: System,
    readonly close: () => Promise<unknown>,
    private readonly errors: readonly unknown[],
    private readonly ledger: SharedMemoryLedger,
  ) {
    check(system.core !== undefined, "the page has no core in Rust")
    this.calls = new MappingCalls(system.core.needed)
  }
  static async open(home: Home, volume: string): Promise<Run> {
    const errors: unknown[] = []
    const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
    const options: SystemOptions = {
      counted: new CountedMemory(ledger.openRuntime(defaultSharedMemoryPlatform)),
      workers: 3,
      warm: 1,
      pages: 512,
      ...pageCore,
      sources: { manifest: undefined, ...(home === Home.Tab && { disk: `/${TAB_DISK}` }) },
      onError: (error) => void errors.push(error),
    }
    if (home === Home.Own) {
      const system = await System.boot({ ...options, volume })
      return new Run(system, () => system.stop(), errors, ledger)
    }
    const tab = await Tab.open(volume, options, async () => undefined)
    tab.setHidden(false)
    await until(() => tab.state === TabState.LEADING, `the tab leads: ${tab.story.join(", ")}`)
    return new Run(tab.system!, () => tab.close(), errors, ledger)
  }
  get reserved(): number {
    return this.ledger.snapshot().reservedBytes
  }
  call<Name extends keyof Ops>(
    name: Name,
    args: Parameters<Ops[Name]>,
    worker?: number,
  ): Promise<Awaited<ReturnType<Ops[Name]>>> {
    return this.system.call(name, args, undefined, worker)
  }
  private get isAsleep(): boolean {
    return Atomics.load(this.system.kernel.words, G.DiskDoing) === Doing.Sleep
  }
  /** The disk Worker sleeps for a while in the way that it can't hear messages in. */
  async quiet(when: string): Promise<void> {
    let since = performance.now()
    const isQuiet = (): boolean => {
      if (!this.isAsleep) since = performance.now()
      return performance.now() - since >= QUIET_MS
    }
    await until(isQuiet, `the disk Worker sleeps ${when}`)
  }
  /** The part's row, or nothing when it is free. */
  async row(part: number) {
    for (;;) {
      const caller = this.system.core!.needed.caller(0)
      const state = this.calls.call("mapping_part", caller, part)
      if (state > PartState.None) return { state, ...this.calls.part() }
      if (state === PartState.None) return undefined
      check(state === Answer.BUSY, `part ${part}: ${state}`)
      await later(1)
    }
  }
  /** The part's row gets free, for which the disk Worker has to hear that the file goes. */
  async gone(part: number): Promise<void> {
    let since = performance.now()
    const isGone = async (): Promise<boolean> => {
      if ((await this.row(part)) === undefined) return true
      if (!this.isAsleep) since = performance.now()
      const isDeaf = performance.now() - since >= DEAF_MS
      check(!isDeaf, "the disk Worker sleeps and does not hear that a file goes")
      return false
    }
    await until(isGone, "the part is free")
  }
  noErrors(): void {
    check(this.errors.length === 0, this.errors.map(String).join(", "))
  }
}

/** Two Workers and the disk get the buffer of a mapped file. One of them is ended and started again. Then the file goes. */
async function mapAndUnmap(run: Run): Promise<void> {
  const before = run.reserved
  const part = await run.call("map", [MAPPED])
  check((await run.call("touch", [part, MARK])) === MARK, "the first Worker writes")
  check(run.reserved === before + SIZE, `one buffer is counted: ${run.reserved - before}`)
  await run.quiet("while a file is mapped")
  const first = await run.row(part)
  check(first !== undefined && first.stored && first.disk === 2, "the disk has the buffer")
  await run.call("save", [])
  await run.quiet("after a save with a mapped file")
  await run.system.start(LATE)
  check((await run.call("touch", [part], LATE)) === MARK, "a later Worker reads")
  await run.system.kill(LATE)
  check((await run.row(part))?.low === first.low, "the lost Worker is forgotten")
  await run.system.start(LATE)
  check((await run.call("touch", [part], LATE)) === MARK, "its replacement reads")
  await run.quiet("after a Worker was replaced")
  await run.call("unmap", [])
  await run.gone(part)
  check(!(await run.call("has", [part])), "the first Worker has forgotten it")
  check(!(await run.call("has", [part], LATE)), "the other Worker has forgotten it")
  check(run.reserved === before, `nothing is counted any more: ${run.reserved - before}`)
  await run.quiet("after the file is gone")
  await run.system.kill(LATE)
}
const newVolume = (): string => `test-${crypto.randomUUID()}`
const bytes = (): Uint8Array => new Uint8Array(FILE_BYTES).fill(MARK)

async function checkHome(home: Home): Promise<string> {
  const volume = newVolume()
  const one = await Run.open(home, volume)
  try {
    await one.quiet("without a mapped file")
    await one.call("save", [])
    await one.call("saveNew", ["/new"])
    await one.quiet("after a save")
    await mapAndUnmap(one)
    // A second one finds nothing left of the first.
    await mapAndUnmap(one)
    await new PageStore(one.system.files).contents.write(COLD, bytes(), { mode: 0o755 })
    await one.call("save", [])
    one.noErrors()
  } finally {
    await one.close()
  }
  const two = await Run.open(home, volume)
  try {
    const part = await two.call("map", [MAPPED])
    await two.call("touch", [part, MARK])
    await two.quiet("before a cold read")
    const { bytes: read } = await two.call("read", [COLD])
    check(read === FILE_BYTES, `the cold file has ${read} bytes`)
    await two.call("unmap", [])
    await two.gone(part)
    await two.quiet("at the end")
    two.noErrors()
  } finally {
    await two.close()
  }
  return `${home}: right`
}

async function measure(home: Home, rounds: number): Promise<Times> {
  const times = { idleMs: [], savedMs: [], firstMs: [], allMs: [] } as {
    [Name in keyof Times]: number[]
  }
  const volume = newVolume()
  const run = await Run.open(home, volume)
  try {
    // The first ones compile what the others find ready.
    for (let round = -5; round < rounds; round++) {
      await later(REST_MS)
      const idle = await run.call("save", [])
      await later(REST_MS)
      const saved = await run.call("saveNew", [`/new-${round + 5}`])
      if (round < 0) continue
      times.idleMs.push(idle)
      times.savedMs.push(saved)
    }
    await new PageStore(run.system.files).contents.write(COLD, bytes(), { mode: 0o755 })
    await run.call("save", [])
  } finally {
    await run.close()
  }
  for (let round = 0; round < Math.ceil(rounds / 5); round++) {
    const again = await Run.open(home, volume)
    try {
      await later(REST_MS)
      const { firstMs, allMs } = await again.call("read", [COLD])
      times.firstMs.push(firstMs)
      times.allMs.push(allMs)
    } finally {
      await again.close()
    }
  }
  return times
}
const api: TestApi = { check: checkHome, measure }
Object.assign(globalThis, { [READY]: api })
