import { join } from "node:path"
import { buildProgram, Engine, fc, TICKS_PER_MS, type Suite } from "../../simulator.ts"
import type * as ioProgram from "../../opfs/io-program.ts"
import type * as kernelProgram from "../../opfs/kernel-worker-program.ts"
import { StorageRule } from "../../opfs/storage-rules.ts"
import { PresenceRule } from "../presence-rules.ts"
import { leaveAll, settle, SettleRule } from "../settling.ts"
import {
  Act,
  calmDown,
  kindsOf,
  MOST_TABS,
  perform,
  stepFields,
  tabInputs,
  type Step,
  type TabInput,
} from "../tab-acts.ts"
import type { TabKind } from "../tab.ts"
import type * as storageProgram from "./storage-page-program.ts"
import {
  SharedStorageRule,
  SharedStorageWitness,
  StorageSite,
  type StoragePrograms,
} from "./storage-site.ts"

const PAGE = join(import.meta.dir, "storage-page-program.ts")
const WORKERS = join(import.meta.dir, "..", "..", "opfs")
const PARK = join(import.meta.dir, "../../../../vfs/ownership/storage-park.ts")

/** How long the user looks at a tab at least, or watches it save at most. */
const LOOK_MS = 2_000

interface StorageStep extends Step<Act> {
  /** How many entries the page that leads saves first, without waiting for them. */
  readonly saves: number
}

interface StorageInput {
  readonly engine: Engine
  readonly led: boolean
  readonly tabs: readonly TabInput[]
  readonly steps: readonly StorageStep[]
}

/** What a page meets here. A kernel that dies has a suite of its own. */
const steps = fc.oneof(
  { weight: 2, arbitrary: fc.constantFrom(Act.OPEN, Act.CLOSE) },
  { weight: 5, arbitrary: fc.constantFrom(Act.HIDE, Act.SUSPEND, Act.STASH) },
  { weight: 4, arbitrary: fc.constant(Act.SWITCH) },
  { weight: 2, arbitrary: fc.constantFrom(Act.RETURN, Act.DETOUR) },
  { weight: 7, arbitrary: fc.constant(Act.SHOW) },
  { weight: 2, arbitrary: fc.constantFrom(Act.STALL, Act.FOCUS, Act.LEAVE, Act.JOIN) },
  { weight: 1, arbitrary: fc.constantFrom(Act.CLEAR, Act.CLEAR_UNHEARD) },
)
const step: fc.Arbitrary<StorageStep> = fc.record({
  ...stepFields(steps),
  // A real filesystem takes most of a second to open.
  waitMs: fc.constantFrom(0, 3, 200, 1100, 1100, 6000),
  saves: fc.constantFrom(0, 1, 1, 3),
})

async function save(site: StorageSite, times: number): Promise<void> {
  const owner = site.live.find((tab) => tab.leads) ?? site.live.find((tab) => tab.isParked)
  if (owner) await Promise.all(Array.from({ length: times }, () => site.save(owner)))
}

/** The user goes from the page that leads to another tab, works there, closes it and comes back. */
async function takeDetour(site: StorageSite, kinds: readonly TabKind[], at: number): Promise<void> {
  const home = site.live.find((tab) => tab.leads)
  if (!home || site.live.length >= MOST_TABS) return
  site.hide(home)
  await site.pause(LOOK_MS)
  const other = site.open(kinds[at % kinds.length]!, true)
  await site.pause(LOOK_MS)
  await Promise.race([site.save(other), site.pause(LOOK_MS)])
  site.close(other)
  await site.pause(LOOK_MS)
  if (!home.alive) return
  site.show(home)
  await site.pause(LOOK_MS)
}

/** Pages that share a workspace through the whole shipped filesystem. */
export const tabsStorageSuite: Suite<StorageInput> = {
  name: "tabs-storage",
  input: fc.record({
    engine: fc.constantFrom(Engine.CHROMIUM, Engine.FIREFOX, Engine.WEBKIT),
    led: fc.boolean(),
    tabs: tabInputs,
    steps: fc.array(step, { minLength: 3, maxLength: 10 }),
  }),
  always: Object.values<string>(SharedStorageRule).concat(
    StorageRule.SINGLE_WRITER,
    StorageRule.WORKER_GONE_FIRST,
    PresenceRule.ONE_LEADER,
    Object.values(SettleRule),
  ),
  sometimes: Object.values(SharedStorageWitness),
  delays: [0, 1, 20].map((ms) => ms * TICKS_PER_MS),
  mutants: [
    {
      name: "resumes-although-the-token-changed",
      file: PARK,
      find: "if (verdict === ReattachVerdict.SUPERSEDED) return supersededLoss(volume)",
      replace: "if (verdict === ReattachVerdict.SUPERSEDED) return undefined",
      caughtBy: SharedStorageRule.UNCHANGED,
    },
  ],
  async prepare(mutant) {
    const programs: StoragePrograms = {
      page: await buildProgram<typeof storageProgram>(PAGE),
      kernel: await buildProgram<typeof kernelProgram>(
        join(WORKERS, "kernel-worker-program.ts"),
        mutant,
      ),
      io: await buildProgram<typeof ioProgram>(join(WORKERS, "io-program.ts")),
    }
    return {
      fingerprint: Object.values(programs)
        .map(({ fingerprint }) => fingerprint)
        .join("+"),
      async run(world, input) {
        const site = new StorageSite(world, programs, input)
        const kinds = kindsOf(input.tabs)
        for (const [index, kind] of kinds.entries()) site.open(kind, input.tabs[index]!.visible)
        for (const each of input.steps) {
          await site.pause(each.waitMs)
          void save(site, each.saves)
          const { act } = each
          if (act === Act.DETOUR) await takeDetour(site, kinds, each.tab)
          else perform(site, kinds, { ...each, act })
        }
        calmDown(world, site, kinds)
        await settle(world, site)
        await site.checkWorks()
        await leaveAll(world, site)
      },
    }
  },
}
