import { join } from "node:path"
import { buildProgram, fc, type Actor, type Suite, type World } from "../simulator.ts"
import {
  DELAYS,
  DISK_WITNESSES,
  DiskCheck,
  DiskLife,
  lives,
  reportViolations,
  rest,
  runCommands,
  type Life,
} from "./disk-life.ts"
import { DiskWitness } from "./checked-steps.ts"
import { DiskProperty } from "./oracle/properties.ts"
import type { CrashedDisk } from "./simulated-disk.ts"
import type * as volumeProgram from "./volume-program.ts"

type Volume = Actor<typeof volumeProgram>

const PROGRAM = join(import.meta.dir, "volume-program.ts")
const COMMIT = join(import.meta.dir, "..", "..", "..", "vfs", "diskfs", "commit", "commit-root.ts")

/** A volume on a disk without faults is saved and closed well within this. */
const SETTLE_MS = 60_000
/** A volume holds room back by this long after a commit. */
const RESERVE_MS = 3_000
/** Smaller volumes have too little room for the records of a delete. */
const DELETES_FROM = 1_024

interface VolumeInput {
  /** 0 is the shipped limit. The others leave little room beside the volume's own records. */
  readonly maxBlocks: number
  /** 0 is a site that always has room. The others hold little more than the volume's reserve. */
  readonly siteBlocks: number
  /** Whether hardly anything stays in memory, so that most reads ask the disk. */
  readonly isForgetful: boolean
  readonly lives: readonly Life[]
  /** Whether the last mount deletes everything before it closes. */
  readonly empties: boolean
  /** Whether it is full by then. */
  readonly fills: boolean
}

/** The shipped disk driver under overlapping changes, a slow and failing disk, and crashes. */
export const volumeSuite: Suite<VolumeInput> = {
  name: "diskfs",
  input: fc.record({
    maxBlocks: fc.constantFrom(0, 0, 130, 200, 1_100, 1_100),
    siteBlocks: fc.constantFrom(0, 0, 4_200, 4_600, 9_000),
    isForgetful: fc.boolean(),
    lives,
    empties: fc.boolean(),
    fills: fc.boolean(),
  }),
  always: Object.values(DiskCheck),
  sometimes: DISK_WITNESSES.concat(DiskWitness.EXTENT_RECLAIMED),
  delays: DELAYS,
  mutants: [
    {
      name: "early-sync",
      file: COMMIT,
      find: "return { kind: SyncStepKind.JOIN, epoch: (await host.startCommit()).epoch }",
      replace: "return { kind: SyncStepKind.DONE, receipt: (await host.startCommit()).receipt }",
      caughtBy: DiskProperty.SYNC_LOST,
    },
  ],
  async prepare(mutant) {
    const program = await buildProgram<typeof volumeProgram>(PROGRAM, mutant)
    return {
      fingerprint: program.fingerprint,
      async run(world, input) {
        const maxBlocks = input.maxBlocks === 0 ? undefined : BigInt(input.maxBlocks)
        const siteBlocks = input.siteBlocks === 0 ? undefined : input.siteBlocks
        let left: CrashedDisk | undefined
        for (const { commands, crashAt, mix } of input.lives) {
          const volume = world.spawn("kernel", program)
          const disk = new DiskLife(world, volume, { maxBlocks, siteBlocks, crashAt })
          const use = { isForgetful: input.isForgetful, mix }
          left = await disk.liveUntilCrash(live(world, volume, disk, left, commands, use))
        }
        const volume = world.spawn("kernel", program)
        const disk = new DiskLife(world, volume, { maxBlocks, siteBlocks, crashAt: undefined })
        await world.within(
          "the recovered volume",
          SETTLE_MS,
          finish(world, volume, disk, left, input),
        )
      },
    }
  },
}

async function live(
  world: World,
  volume: Volume,
  disk: DiskLife<typeof volumeProgram>,
  left: CrashedDisk | undefined,
  commands: Life["commands"],
  use: volumeProgram.MountUse,
): Promise<void> {
  const setup = disk.setup(left)
  // An injected fault may refuse the mount. What it left is still checked.
  if (!(await world.call(volume, "mount", (program) => program.mount(setup, use)))) return
  const look = async () =>
    reportViolations(world, await world.call(volume, "look", (program) => program.look()))
  await runCommands(world, commands, {
    change: (numbers) => world.call(volume, "change", (program) => program.change(numbers)),
    sync: () => world.call(volume, "sync", (program) => program.sync()),
    look,
  })
  await end(world, volume, disk)
}

/** How a life goes on until its crash, once its commands are done. */
const Ending = { CRASH: 0, RECOVER: 1, CLOSE: 2 } as const
const ENDINGS = Object.keys(Ending).length

async function end(
  world: World,
  volume: Volume,
  disk: DiskLife<typeof volumeProgram>,
): Promise<void> {
  const ending = world.pick("ending", ENDINGS)
  if (ending === Ending.CLOSE) {
    await world.call(volume, "release", (program) => program.release())
    return
  }
  if (ending !== Ending.RECOVER) return
  disk.heal()
  reportViolations(world, await world.call(volume, "recover", (program) => program.recover()))
}

/** Without faults the volume has to mount, hold what it promised, save and close. */
async function finish(
  world: World,
  volume: Volume,
  disk: DiskLife<typeof volumeProgram>,
  left: CrashedDisk | undefined,
  { maxBlocks, isForgetful, empties, fills }: VolumeInput,
): Promise<void> {
  // The rest of the site made room again.
  left?.site?.storeElsewhere(0)
  const setup = disk.setup(left)
  const mounted = await world.call(volume, "mount", (program) =>
    program.mount(setup, { isForgetful, mix: [] }),
  )
  world.always(DiskProperty.MOUNT, mounted, "a disk without faults refused the mount")
  reportViolations(world, await world.call(volume, "look", (program) => program.look()))
  world.always(DiskCheck.LIVE_VOLUME, true, "")
  if (empties) await emptyVolume(world, volume, fills && maxBlocks >= DELETES_FROM)
  const saved = await world.call(volume, "sync", (program) => program.sync())
  world.always(DiskProperty.ALLOCATION, saved, "a disk without faults refused a sync")
  const closed = await world.call(volume, "release", (program) => program.release())
  world.always(DiskProperty.ALLOCATION, closed, "a disk without faults refused to close")
}

/** Deleting always works, however full the volume or its site is. */
async function emptyVolume(world: World, volume: Volume, isLimited: boolean): Promise<void> {
  await world.call(volume, "fill", (program) => program.fill(isLimited))
  const save = () => world.call(volume, "sync", (program) => program.sync())
  // The deletes find changes that nobody saved, that are on their way, or none.
  if (world.pick("save first", 2) === 1) await save()
  // The volume takes its reserve a while after a commit.
  await rest(world, RESERVE_MS)
  const isSiteFull = await world.call(volume, "fill site", (program) => program.fillSite())
  const isRead = world.pick("read meanwhile", 2) === 1
  const saving = world.pick("save meanwhile", 2) === 1 ? save() : undefined
  const emptied = await world.call(volume, "empty", (program) => program.empty(isRead))
  await saving
  // On a full site, nothing is promised while somebody reads what is deleted.
  if (isSiteFull ? isRead : !isLimited) return
  const reason = await world.call(volume, "refusal", async (program) => program.lastRefusal())
  const full = isSiteFull ? "site" : "volume"
  world.always(DiskProperty.ALLOCATION, emptied, `a full ${full} refused to delete`, reason)
}
