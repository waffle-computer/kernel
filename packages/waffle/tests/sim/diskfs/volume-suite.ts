import { join } from "node:path"
import { buildProgram, fc, type Actor, type Suite, type World } from "../simulator.ts"
import {
  DELAYS,
  DiskCheck,
  DiskLife,
  lives,
  reportViolations,
  rest,
  runCommands,
  type Life,
} from "./disk-life.ts"
import { DiskProperty } from "./oracle/properties.ts"
import { DiskWitness } from "./oracle/witnesses.ts"
import type { CrashedDisk } from "./simulated-disk.ts"
import type * as volumeProgram from "./volume-program.ts"

type Volume = Actor<typeof volumeProgram>

const PROGRAM = join(import.meta.dir, "volume-program.ts")
const DISKFS = join(import.meta.dir, "..", "..", "..", "vfs", "diskfs")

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
  /** How many blocks the rest of the site leaves when the volume is made. 0 is all of them. */
  readonly siteLeaves: number
  /** Whether the rest of the site stores and deletes things all the time. */
  readonly isSiteBusy: boolean
  /** Whether the volume gets many files before anything else happens. */
  readonly hasFiles: boolean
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
    siteBlocks: fc.constantFrom(0, 4_200, 4_600, 9_000),
    siteLeaves: fc.constantFrom(0, 100, 200, 400, 1_000),
    isSiteBusy: fc.boolean(),
    hasFiles: fc.boolean(),
    isForgetful: fc.boolean(),
    lives,
    empties: fc.boolean(),
    fills: fc.boolean(),
  }),
  always: Object.values(DiskCheck),
  sometimes: Object.values(DiskWitness),
  delays: DELAYS,
  mutants: [
    {
      name: "early-sync",
      file: join(DISKFS, "commit", "commit-root.ts"),
      find: "return { kind: SyncStepKind.JOIN, epoch: (await host.startCommit()).epoch }",
      replace: "return { kind: SyncStepKind.DONE, receipt: (await host.startCommit()).receipt }",
      caughtBy: DiskProperty.SYNC_LOST,
    },
    {
      // Nothing can be deleted once the site is full.
      name: "reserve-never-lent",
      file: join(DISKFS, "commit", "commit-room.ts"),
      find: "      if (!loan) throw error\n",
      replace: "      throw error\n",
      caughtBy: DiskProperty.ALLOCATION,
    },
    {
      name: "lost-write",
      file: join(DISKFS, "mutations.ts"),
      find: `if (len === 0) {
    return {
      mutationSeq: host.currentMutationSeq(),
      inode: host.toRecord(node),
      bytesWritten: 0,`,
      replace: `if (len < 4096) {
    return {
      mutationSeq: host.currentMutationSeq(),
      inode: host.toRecord(node),
      bytesWritten: len,`,
      caughtBy: DiskProperty.REPLIES,
    },
    {
      // Only a volume that collects by itself, so the mounts that check a crash cannot show it.
      name: "stale-receipt",
      file: join(DISKFS, "engine.ts"),
      find: "return runDiskfsSync(this.syncHost(), writeWatermark)",
      replace: `return runDiskfsSync(this.syncHost(), writeWatermark).then((receipt) =>
      this.gcSchedule && receipt.throughMutation > 0n
        ? { ...receipt, throughMutation: receipt.throughMutation - 1n }
        : receipt,
    )`,
      caughtBy: DiskProperty.SYNC_COVERAGE,
    },
  ],
  async prepare(mutant) {
    const program = await buildProgram<typeof volumeProgram>(PROGRAM, mutant)
    return {
      fingerprint: program.fingerprint,
      async run(world, input) {
        const maxBlocks = input.maxBlocks === 0 ? undefined : BigInt(input.maxBlocks)
        const siteBlocks = input.siteBlocks === 0 ? undefined : input.siteBlocks
        const siteLeaves = input.siteLeaves === 0 ? undefined : input.siteLeaves
        const room = { maxBlocks, siteBlocks, siteLeaves }
        let left: CrashedDisk | undefined
        for (const { commands, crashAt, faultOdds, mix } of input.lives) {
          const volume = world.spawn("kernel", program)
          const disk = new DiskLife(world, volume, { ...room, crashAt, faultOdds })
          const { isForgetful, isSiteBusy } = input
          const use = { isForgetful, isSiteBusy, mix, unpacks: input.hasFiles && !left }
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

interface LifeUse extends volumeProgram.MountUse {
  /** Whether it gets many files first. */
  readonly unpacks: boolean
}

async function live(
  world: World,
  volume: Volume,
  disk: DiskLife<typeof volumeProgram>,
  left: CrashedDisk | undefined,
  commands: Life["commands"],
  { unpacks, ...use }: LifeUse,
): Promise<void> {
  const setup = disk.setup(left)
  // An injected fault may refuse the mount. What it left is still checked.
  if (!(await world.call(volume, "mount", (program) => program.mount(setup, use)))) return
  if (unpacks) await world.call(volume, "unpack", (program) => program.unpack())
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
const Ending = { CRASH: 0, RECOVER: 1, CLOSE: 2, LOSE_DISK: 3 } as const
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
  if (ending === Ending.LOSE_DISK) {
    await world.call(volume, "lose disk", (program) => program.loseDisk())
    reportViolations(world, await world.call(volume, "look", (program) => program.look()))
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
    program.mount(setup, { isForgetful, isSiteBusy: false, mix: [] }),
  )
  world.always(DiskProperty.MOUNT, mounted, "a disk without faults refused the mount")
  reportViolations(world, await world.call(volume, "look", (program) => program.look()))
  world.always(DiskCheck.LIVE_VOLUME, true, "")
  if (empties) await emptyVolume(world, volume, maxBlocks, fills)
  reportViolations(world, await world.call(volume, "look", (program) => program.look()))
  const saved = await world.call(volume, "sync", (program) => program.sync())
  world.always(DiskProperty.ALLOCATION, saved, "a disk without faults refused a sync")
  // What it was told since the last look, and what the last answers promised.
  reportViolations(world, await world.call(volume, "look", (program) => program.look()))
  const closed = await world.call(volume, "release", (program) => program.release())
  world.always(DiskProperty.ALLOCATION, closed, "a disk without faults refused to close")
  await world.call(volume, "check the disk", (program) => program.checkDisk())
}

/** Deleting always works, however full the volume or its site is, once nobody reads what is deleted. */
async function emptyVolume(
  world: World,
  volume: Volume,
  maxBlocks: number,
  fills: boolean,
): Promise<void> {
  const isLimited = fills && maxBlocks >= DELETES_FROM
  await world.call(volume, "fill", (program) => program.fill(isLimited))
  const save = () => world.call(volume, "sync", (program) => program.sync())
  // The deletes find changes that nobody saved, that are on their way, or none.
  if (world.pick("save first", 2) === 1) await save()
  // The volume takes its reserve a while after a commit.
  await rest(world, RESERVE_MS)
  const isSiteFull = await world.call(volume, "fill site", (program) => program.fillSite())
  const saving = world.pick("save meanwhile", 2) === 1 ? save() : undefined
  if (world.pick("read meanwhile", 2) === 1) {
    // What is deleted now takes room until its reader is gone, so this may be refused.
    await world.call(volume, "empty beside a reader", (program) => program.empty(true))
  }
  const emptied = await world.call(volume, "empty", (program) => program.empty(false))
  await saving
  const isTooSmall = maxBlocks > 0 && maxBlocks < DELETES_FROM
  if (isTooSmall || (!isLimited && !isSiteFull)) return
  const reason = await world.call(volume, "refusal", async (program) => program.lastRefusal())
  const full = isSiteFull ? "site" : "volume"
  world.always(DiskProperty.ALLOCATION, emptied, `a full ${full} refused to delete`, reason)
}
