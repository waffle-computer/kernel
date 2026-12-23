import { join } from "node:path"
import { buildProgram, fc, type Actor, type Suite, type World } from "../simulator.ts"
import {
  DELAYS,
  DISK_WITNESSES,
  DiskCheck,
  DiskLife,
  lives,
  reportViolations,
  runCommands,
  type Life,
} from "./disk-life.ts"
import { DiskWitness } from "./checked-steps.ts"
import { DiskProperty } from "./oracle/properties.ts"
import type { CrashedDisk } from "./simulated-disk.ts"
import { RunSweep, SweptSide, type SweepInput } from "./sweep/sweep-input.ts"
import type * as volumeProgram from "./volume-program.ts"

type Volume = Actor<typeof volumeProgram>

const PROGRAM = join(import.meta.dir, "volume-program.ts")
const DISKFS = join(import.meta.dir, "..", "..", "..", "vfs", "diskfs")

/** A volume on a disk without faults is saved and closed well within this. */
const SETTLE_MS = 60_000

export interface VolumeInput {
  /** 0 is the shipped limit. The others leave little room beside the volume's own records. */
  readonly maxBlocks: number
  readonly lives: readonly Life[]
  /** Whether the last mount deletes everything before it closes. */
  readonly empties: boolean
  readonly sweep?: SweepInput
}

/** The shipped disk driver under overlapping changes, a slow and failing disk, and crashes. */
export const volumeSuite: Suite<VolumeInput> = {
  name: "diskfs",
  input: fc.record({ maxBlocks: fc.constantFrom(0, 130, 200), lives, empties: fc.boolean() }),
  always: Object.values(DiskCheck),
  sometimes: DISK_WITNESSES.concat(DiskWitness.EXTENT_RECLAIMED),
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
        const run = new RunSweep(world, input.sweep)
        const { isRepeating } = run
        let left: CrashedDisk | undefined
        for (const [index, { commands, crashAt }] of input.lives.entries()) {
          const volume = world.spawn("kernel", program)
          const sweep = run.setup(index, SweptSide.DRIVER)
          const disk = new DiskLife(world, volume, { maxBlocks, crashAt, sweep, isRepeating })
          left = await disk.liveUntilCrash(live(world, volume, disk, left, commands))
        }
        const volume = world.spawn("kernel", program)
        const sweep = run.setup(input.lives.length, SweptSide.DRIVER)
        const last = { maxBlocks, crashAt: undefined, sweep, isRepeating }
        const disk = new DiskLife(world, volume, last)
        await world.within(
          "the recovered volume",
          SETTLE_MS,
          finish(world, volume, disk, left, input.empties),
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
): Promise<void> {
  const setup = disk.setup(left)
  // An injected fault may refuse the mount. What it left is still checked.
  if (!(await world.call(volume, "mount", (program) => program.mount(setup)))) return
  await runCommands(world, commands, {
    change: (numbers) => world.call(volume, "change", (program) => program.change(numbers)),
    sync: () => world.call(volume, "sync", (program) => program.sync()),
  })
}

/** Without faults the volume has to mount, hold what it promised, save and close. */
async function finish(
  world: World,
  volume: Volume,
  disk: DiskLife<typeof volumeProgram>,
  left: CrashedDisk | undefined,
  empties: boolean,
): Promise<void> {
  const setup = disk.setup(left)
  const mounted = await world.call(volume, "mount", (program) => program.mount(setup))
  world.always(DiskProperty.MOUNT, mounted, "a disk without faults refused the mount")
  reportViolations(world, await world.call(volume, "check", (program) => program.checkLive()))
  world.always(DiskCheck.LIVE_VOLUME, true, "")
  if (empties) await world.call(volume, "empty", (program) => program.empty())
  const saved = await world.call(volume, "sync", (program) => program.sync())
  world.always(DiskProperty.ALLOCATION, saved, "a disk without faults refused a sync")
  // What it was told since the last check, and what the last answers promised.
  reportViolations(world, await world.call(volume, "check", (program) => program.checkLive()))
  await world.call(volume, "release", (program) => program.release())
  await world.call(volume, "check the disk", (program) => program.checkDisk())
}
