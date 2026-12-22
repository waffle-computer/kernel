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
/** Whether the kernel saved what no page asked it to save. */
const BACKGROUND_SAVE = "page.background-save"
/** The longest wait between two attempts to save, and a while for the last one. */
const SAVED_WITHIN_MS = 35_000
/** Changes that never pause are saved every 5 seconds, and the disk takes a moment too. */
const SAVED_WHILE_BUSY_MS = 6_500
/** Long enough for the first of them to be answered. */
const GETS_BUSY_MS = 500
const BUSY_MS = GETS_BUSY_MS + SAVED_WHILE_BUSY_MS + 500
/** Long enough for the kernel to find that it cannot save. */
const FULL_MS = 2_000

interface HostInput {
  /** Whether the workspace is mounted below the root of the page's filesystem. */
  readonly isNested: boolean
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
  isNested: boolean,
): Promise<boolean> {
  const [near, far] = world.channels.connect(page, kernel)
  const setup = disk.setup(left)
  await world.call(kernel, "serve", (program) =>
    program.serve(far as unknown as MessagePort, setup),
  )
  const isOpen = await world.call(page, "open", (program) =>
    program.open(near as unknown as MessagePort, isNested, (receipt) =>
      kernel.program.told(receipt),
    ),
  )
  await world.call(kernel, "opened", async (program) => program.opened())
  return isOpen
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

async function look(world: World, { kernel }: Tab): Promise<void> {
  reportViolations(world, await world.call(kernel, "look", (program) => program.look()))
}

async function work(
  world: World,
  tab: Tab,
  disk: DiskLife<typeof kernelProgram>,
  { commands, mix }: Life,
): Promise<void> {
  await runCommands(world, commands, {
    change: (numbers) => world.call(tab.page, "change", (program) => program.change(numbers, mix)),
    sync: () => syncPage(world, tab),
    look: () => look(world, tab),
  })
  await end(world, tab, disk)
}

/** How a life goes on until its crash, once its commands are done. */
const Ending = { CRASH: 0, REST: 1, DETACH: 2, BUSY: 3 } as const
/** How often each is chosen. Steady changes take the most events. */
const ENDINGS = [0, 0, 0, 1, 1, 1, 2, 2, 2, 3] as const

/** The kernel saves by itself what nobody syncs, and notices what an unmounted volume lost. */
async function end(
  world: World,
  { page, kernel }: Tab,
  disk: DiskLife<typeof kernelProgram>,
): Promise<void> {
  const ending = ENDINGS[world.pick("ending", ENDINGS.length)]
  if (ending === Ending.CRASH) return
  if (ending === Ending.DETACH) {
    if (!(await world.call(page, "detach", (program) => program.detach()))) return
    await world.call(kernel, "saved", async (program) => program.toldAll())
    return
  }
  let changing: Promise<unknown> | undefined
  if (ending === Ending.BUSY) {
    disk.heal()
    changing = world.call(page, "change steadily", (program) => program.changeSteadily(BUSY_MS))
    // A crash may end them before anyone waits for them.
    changing.catch(() => undefined)
    await rest(world, GETS_BUSY_MS)
  } else {
    disk.fill()
    await world.call(page, "touch", (program) => program.touch())
    await rest(world, FULL_MS)
    disk.heal()
  }
  const answered = await world.call(kernel, "answered", async (program) => program.answered())
  // Steady changes go on until after the check, since the first pause would save everything.
  await rest(world, changing ? SAVED_WHILE_BUSY_MS : SAVED_WITHIN_MS)
  const saved = await world.call(kernel, "saved", async (program) => program.saved(answered))
  const detail = `change ${answered} was answered long ago`
  world.always(BACKGROUND_SAVE, saved, "a change nobody synced was never saved", detail)
  await changing
}

/** The shipped kernel host and page client: requests, replies, stages and handles over a port. */
export const hostSuite: Suite<HostInput> = {
  name: "diskfs-host",
  input: fc.record({ isNested: fc.boolean(), lives }),
  always: [PAGE_SYNC, BACKGROUND_SAVE].concat(Object.values(DiskCheck)),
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
    {
      // One refused save, and the kernel never tries again by itself.
      name: "background-save-gives-up",
      file: join(VFS, "worker", "host", "background-sync.ts"),
      find: `if (state.firstDirtyAt === undefined) this.scheduleRetry(driver, state, this.clock.now())
    }
    this.dispatch`,
      replace: `}
    this.dispatch`,
      caughtBy: BACKGROUND_SAVE,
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
        for (const life of input.lives) {
          const tab = spawnTab(world)
          const disk = new DiskLife(world, tab.kernel, {
            crashAt: life.crashAt,
            others: [tab.page as Actor],
          })
          const opened = openTab(world, tab, disk, left, input.isNested)
          const lived = opened.then((isOpen) => (isOpen ? work(world, tab, disk, life) : undefined))
          left = await disk.liveUntilCrash(lived)
        }
        const tab = spawnTab(world)
        const disk = new DiskLife(world, tab.kernel, { crashAt: undefined })
        await world.within(
          "the reopened tab",
          SETTLE_MS,
          finish(world, tab, disk, left, input.isNested),
        )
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
  isNested: boolean,
): Promise<void> {
  const opened = await openTab(world, tab, disk, left, isNested)
  world.always(DiskProperty.MOUNT, opened, "a disk without faults refused the mount")
  await look(world, tab)
  world.always(DiskCheck.LIVE_VOLUME, true, "")
  await syncPage(world, tab)
  await world.call(tab.page, "dispose", (program) => program.dispose())
}
