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
import type * as kernelProgram from "./kernel-program.ts"
import { DiskProperty } from "./oracle/properties.ts"
import { PageProperty } from "./page-ledger.ts"
import type * as pageProgram from "./page-program.ts"
import type { CrashedDisk } from "./simulated-disk.ts"
import type { SweepSetup } from "./sweep/answer-sweep.ts"
import { RunSweep, SweptSide, type SweepInput } from "./sweep/sweep-input.ts"

const KERNEL = join(import.meta.dir, "kernel-program.ts")
const PAGE = join(import.meta.dir, "page-program.ts")
const VFS = join(import.meta.dir, "..", "..", "..", "vfs")

/** A tab whose disk has no faults opens, saves and closes well within this. */
const SETTLE_MS = 60_000

export interface HostInput {
  readonly lives: readonly Life[]
  readonly sweep?: SweepInput
}

interface Tab {
  readonly page: Actor<typeof pageProgram>
  readonly kernel: Actor<typeof kernelProgram>
  readonly pageSweep: SweepSetup | undefined
  readonly driverSweep: SweepSetup | undefined
}

async function openTab(
  world: World,
  { page, kernel, pageSweep }: Tab,
  disk: DiskLife<typeof kernelProgram>,
  left: CrashedDisk | undefined,
): Promise<boolean> {
  const [near, far] = world.channels.connect(page, kernel)
  const setup = disk.setup(left)
  await world.call(kernel, "serve", (program) =>
    program.serve(far as unknown as MessagePort, setup, (...check) => world.always(...check)),
  )
  return world.call(page, "open", (program) =>
    program.open(
      near as unknown as MessagePort,
      (request) => kernel.program.ask(request),
      pageSweep,
    ),
  )
}

function work(world: World, tab: Tab, commands: Life["commands"]): Promise<void> {
  return runCommands(world, commands, {
    change: (numbers) => world.call(tab.page, "change", (program) => program.change(numbers)),
    sync: () => world.call(tab.page, "sync", (program) => program.sync()),
  })
}

/** The shipped kernel host and page client: requests, replies, stages and handles over a port. */
export const hostSuite: Suite<HostInput> = {
  name: "diskfs-host",
  input: fc.record({ lives }),
  always: Object.values<string>(PageProperty).concat(Object.values(DiskCheck)),
  sometimes: DISK_WITNESSES,
  delays: DELAYS,
  mutants: [
    {
      name: "unwaited-page-sync",
      file: join(VFS, "worker", "kernel-worker.ts"),
      find: "await this.engine.syncAll(SyncCaller.PAGE)",
      replace: "(void this.engine.syncAll(SyncCaller.PAGE).catch(() => {}), [])",
      caughtBy: PageProperty.SYNC_COVERAGE,
    },
    {
      name: "unwaited-publication",
      file: join(VFS, "shared", "publication.ts"),
      find: `const receipt = await turn.complete()
    await notify?.(receipt)`,
      replace: "void turn.complete().then((receipt) => notify?.(receipt)).catch(() => {})",
      caughtBy: DiskProperty.SYNC_LOST,
    },
    {
      name: "refused-page-sync",
      file: join(VFS, "worker", "kernel-worker.ts"),
      find: "await this.engine.syncAll(SyncCaller.PAGE)",
      replace: 'await Promise.reject(new VfsErrnoError(Errno.EIO, "a disk that never failed"))',
      caughtBy: PageProperty.ANSWERS,
    },
    {
      name: "short-publication",
      file: join(VFS, "shared", "staged-publish.ts"),
      find: "return driver.commitCompleteFile(bytes, ctx.parent.ino, ctx.leaf, {",
      replace: "return driver.commitCompleteFile(bytes.subarray(1), ctx.parent.ino, ctx.leaf, {",
      caughtBy: PageProperty.CHANGES,
    },
  ],
  async prepare(mutant) {
    const kernel = await buildProgram<typeof kernelProgram>(KERNEL, mutant)
    const page = await buildProgram<typeof pageProgram>(PAGE)
    const spawnTab = (world: World, sweep: RunSweep, life: number): Tab => ({
      kernel: world.spawn("kernel", kernel),
      page: world.spawn("page", page),
      driverSweep: sweep.setup(life, SweptSide.DRIVER),
      pageSweep: sweep.setup(life, SweptSide.PAGE),
    })
    return {
      fingerprint: `${kernel.fingerprint}+${page.fingerprint}`,
      async run(world, input) {
        const run = new RunSweep(world, input.sweep)
        const { isRepeating } = run
        let left: CrashedDisk | undefined
        for (const [index, { commands, crashAt }] of input.lives.entries()) {
          const tab = spawnTab(world, run, index)
          const { kernel: holder, driverSweep: sweep } = tab
          const others = [tab.page as Actor]
          const disk = new DiskLife(world, holder, { crashAt, others, sweep, isRepeating })
          const opened = openTab(world, tab, disk, left)
          const lived = opened.then((isOpen) => (isOpen ? work(world, tab, commands) : undefined))
          left = await disk.liveUntilCrash(lived)
        }
        const tab = spawnTab(world, run, input.lives.length)
        const { kernel: holder, driverSweep: sweep } = tab
        const disk = new DiskLife(world, holder, { crashAt: undefined, sweep, isRepeating })
        await world.within("the reopened tab", SETTLE_MS, finish(world, tab, disk, left))
      },
    }
  },
}

/** Without faults the tab has to open, show what was promised, save and close. */
async function finish(
  world: World,
  tab: Tab,
  disk: DiskLife<typeof kernelProgram>,
  left: CrashedDisk | undefined,
): Promise<void> {
  const { page, kernel } = tab
  const checkVolume = async () => {
    reportViolations(world, await world.call(kernel, "check", (program) => program.checkLive()))
    world.always(DiskCheck.LIVE_VOLUME, true, "")
  }
  const opened = await openTab(world, tab, disk, left)
  world.always(DiskProperty.MOUNT, opened, "a disk without faults refused the mount")
  await checkVolume()
  await world.call(page, "read all", (program) => program.readAll())
  await world.call(page, "sync", (program) => program.sync())
  await checkVolume()
  await world.call(page, "dispose", (program) => program.dispose())
  await world.call(kernel, "check disk", (program) => program.checkDisk())
}
