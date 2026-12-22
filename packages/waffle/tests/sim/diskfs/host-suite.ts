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
import type * as pageProgram from "./page-program.ts"
import type { CrashedDisk } from "./simulated-disk.ts"

const KERNEL = join(import.meta.dir, "kernel-program.ts")
const PAGE = join(import.meta.dir, "page-program.ts")
const VFS = join(import.meta.dir, "..", "..", "..", "vfs")

/** Whether a page's sync covered every change the volume had answered when the page asked. */
const PAGE_SYNC = "page.sync-coverage"
/** A tab whose disk has no faults opens, saves and closes well within this. */
const SETTLE_MS = 60_000
/** One in this many commands is followed by a sync of the whole page. */
const SYNC_ODDS = 4

interface HostInput {
  readonly lives: readonly Life[]
}

interface Tab {
  readonly page: Actor<typeof pageProgram>
  readonly kernel: Actor<typeof kernelProgram>
}

async function openTab(
  world: World,
  { page, kernel }: Tab,
  disk: DiskLife<typeof kernelProgram>,
  left: CrashedDisk | undefined,
): Promise<boolean> {
  const [near, far] = world.channels.connect(page, kernel)
  const setup = disk.setup(left)
  await world.call(kernel, "serve", (program) =>
    program.serve(far as unknown as MessagePort, setup),
  )
  return world.call(page, "open", (program) =>
    program.open(near as unknown as MessagePort, (receipt) => kernel.program.told(receipt)),
  )
}

async function syncPage(world: World, { page, kernel }: Tab): Promise<void> {
  let answered = 0n
  const saved = await world.call(page, "sync", (program) => {
    answered = kernel.program.answered()
    return program.sync()
  })
  if (!saved) return
  const promised = kernel.program.promised()
  const detail = `change ${answered} was answered, but only ${promised} is safe`
  world.always(PAGE_SYNC, promised >= answered, "a page's sync left a change out", detail)
}

async function work(world: World, tab: Tab, commands: Life["commands"]): Promise<void> {
  await runCommands(commands, async (numbers) => {
    await world.call(tab.page, "change", (program) => program.change(numbers))
    if (world.pick("sync after change", SYNC_ODDS) === 1) await syncPage(world, tab)
  })
}

/** The shipped kernel host and page client: requests, replies, stages and handles over a port. */
export const hostSuite: Suite<HostInput> = {
  name: "diskfs-host",
  input: fc.record({ lives }),
  always: [PAGE_SYNC].concat(Object.values(DiskCheck)),
  sometimes: DISK_WITNESSES,
  delays: DELAYS,
  mutants: [
    {
      name: "unwaited-page-sync",
      file: join(VFS, "worker", "kernel-worker.ts"),
      find: "await this.engine.syncAll(SyncCaller.PAGE)",
      replace: "(void this.engine.syncAll(SyncCaller.PAGE).catch(() => {}), [])",
      caughtBy: PAGE_SYNC,
    },
    {
      name: "unwaited-publication",
      file: join(VFS, "shared", "publication.ts"),
      find: `const receipt = await turn.complete()
    await notify?.(receipt)`,
      replace: "void turn.complete().then((receipt) => notify?.(receipt)).catch(() => {})",
      caughtBy: DiskProperty.SYNC_LOST,
    },
  ],
  async prepare(mutant) {
    const kernel = await buildProgram<typeof kernelProgram>(KERNEL, mutant)
    const page = await buildProgram<typeof pageProgram>(PAGE)
    const spawnTab = (world: World): Tab => ({
      kernel: world.spawn("kernel", kernel),
      page: world.spawn("page", page),
    })
    return {
      fingerprint: `${kernel.fingerprint}+${page.fingerprint}`,
      async run(world, input) {
        let left: CrashedDisk | undefined
        for (const { commands, crashAt } of input.lives) {
          const tab = spawnTab(world)
          const disk = new DiskLife(world, tab.kernel, { crashAt, others: [tab.page as Actor] })
          const opened = openTab(world, tab, disk, left)
          const lived = opened.then((isOpen) => (isOpen ? work(world, tab, commands) : undefined))
          left = await disk.liveUntilCrash(lived)
        }
        const tab = spawnTab(world)
        const disk = new DiskLife(world, tab.kernel, { crashAt: undefined })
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
  const opened = await openTab(world, tab, disk, left)
  world.always(DiskProperty.MOUNT, opened, "a disk without faults refused the mount")
  const violations = await world.call(tab.kernel, "check", (program) => program.checkLive())
  reportViolations(world, violations)
  world.always(DiskCheck.LIVE_VOLUME, true, "")
  await syncPage(world, tab)
  await world.call(tab.page, "dispose", (program) => program.dispose())
}
