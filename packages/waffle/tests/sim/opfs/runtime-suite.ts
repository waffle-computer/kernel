import { join } from "node:path"
import { buildProgram, Engine, fc, type Mutant, type Suite } from "../simulator.ts"
import type * as guestProgram from "./guest-program.ts"
import type * as ioProgram from "./io-program.ts"
import type * as kernelProgram from "./kernel-worker-program.ts"
import type * as runtimePage from "./runtime-page.ts"
import {
  End,
  RuntimeCheck,
  RuntimeSite,
  RuntimeWitness,
  Task,
  type Command,
  type Life,
  type Programs,
} from "./runtime-site.ts"
import { Counted, EXPLAINED_FAILURES, Pace, Victim, type Crash } from "./site.ts"
import { StorageRule } from "./storage-rules.ts"

const program = (name: string) => join(import.meta.dir, `${name}.ts`)
const ROOT = join(import.meta.dir, "..", "..", "..")
/** The page's side of the filesystem. The rest runs in the kernel Worker. */
const PAGE_FILES = join(ROOT, "browser")
const PARK = join(ROOT, "vfs", "ownership", "storage-park.ts")

interface Input {
  readonly engine: Engine
  readonly pace: Pace
  readonly lives: readonly Life[]
}

const MAX_KEPT = 4096

const command: fc.Arbitrary<Command> = fc.record({
  task: fc.constantFrom(
    Task.WRITE,
    Task.GUEST_WRITE,
    Task.AWAY,
    Task.READ,
    Task.GUEST_READ,
    Task.DELETE_FILE,
    Task.GUEST_END,
    Task.GUEST_KILL,
  ),
  tab: fc.constantFrom(0, 0, 1),
  pick: fc.nat({ max: 999 }),
})

const crash: fc.Arbitrary<Crash> = fc.record({
  victim: fc.constantFrom(
    Victim.PAGE,
    Victim.CLIENT,
    Victim.KERNEL,
    Victim.PAGE,
    Victim.DATA,
    Victim.PROOF,
  ),
  counted: fc.constantFrom(Counted.CHANGES, Counted.EVERY),
  step: fc.integer({ min: 1, max: 150 }),
  kept: fc.nat({ max: MAX_KEPT }),
})

const life: fc.Arbitrary<Life> = fc.record({
  commands: fc.array(command, { minLength: 1, maxLength: 6, size: "max" }),
  crash,
  end: fc.constantFrom(End.DISPOSE, End.CLOSE),
})

const input: fc.Arbitrary<Input> = fc.record({
  engine: fc.constantFrom(Engine.FIREFOX, Engine.CHROMIUM, Engine.WEBKIT),
  pace: fc.constantFrom(Pace.PROMPT, Pace.LATE, Pace.LATE, Pace.LATE, Pace.STUCK, Pace.WITHHELD),
  lives: fc.array(life, { minLength: 1, maxLength: 3 }),
})

export async function buildRuntime(mutant?: Mutant): Promise<Programs> {
  const inPage = mutant?.file.startsWith(PAGE_FILES)
  return {
    io: await buildProgram<typeof ioProgram>(program("io-program")),
    kernel: await buildProgram<typeof kernelProgram>(
      program("kernel-worker-program"),
      inPage ? undefined : mutant,
    ),
    page: await buildProgram<typeof runtimePage>(
      program("runtime-page"),
      inPage ? mutant : undefined,
    ),
    guest: await buildProgram<typeof guestProgram>(program("guest-program")),
  }
}

/** The whole filesystem: a page, its kernel and OPFS I/O Workers, and a program on a lane. */
export const runtimeSuite: Suite<Input> = {
  name: "opfs-runtime",
  input,
  always: Object.values<string>(RuntimeCheck).concat(
    StorageRule.SINGLE_WRITER,
    StorageRule.WORKER_GONE_FIRST,
    EXPLAINED_FAILURES,
  ),
  sometimes: Object.values(RuntimeWitness),
  delays: [0, 300, 5000],
  mutants: [
    {
      name: "guest-sync-does-not-wait",
      file: join(ROOT, "vfs", "transport", "kernel-ops-fd.ts"),
      find: "await host.engine.syncAll(SyncCaller.GUEST)",
      replace: "void host.engine.syncAll(SyncCaller.GUEST).catch(() => {})",
      caughtBy: RuntimeCheck.CONTENT,
    },
    {
      name: "hidden-page-never-parks",
      file: PARK,
      find: "if (!this.parkWanted) return false",
      replace: "return false",
      caughtBy: RuntimeCheck.HIDDEN,
    },
    {
      name: "park-is-a-loss",
      file: PARK,
      find: "if (verdict === ReattachVerdict.RESUMED) return undefined",
      replace: "",
      caughtBy: RuntimeCheck.LOSS,
    },
    {
      name: "reattach-ignores-the-token",
      file: PARK,
      find: "if (verdict === ReattachVerdict.SUPERSEDED) return supersededLoss(volume)",
      replace: "if (verdict === ReattachVerdict.SUPERSEDED) return undefined",
      caughtBy: RuntimeCheck.TOLD,
    },
    {
      name: "kernel-unlocks-before-exit",
      file: join(ROOT, "vfs", "worker", "disk-open.ts"),
      find: "(closing ??= close().finally(() => {",
      replace: "(closing ??= (lock.release?.(), close()).finally(() => {",
      caughtBy: StorageRule.WORKER_GONE_FIRST,
    },
    {
      name: "lane-is-never-refunded",
      file: join(ROOT, "browser", "shared-fs.ts"),
      find: "if (this.kernelStopped || charged.kernelReleased) return refund()",
      replace: "if (this.kernelStopped) return refund()\n    if (charged.kernelReleased) return",
      caughtBy: RuntimeCheck.LANES,
    },
    {
      name: "disposal-keeps-the-root-lane",
      file: join(ROOT, "browser", "shared-fs.ts"),
      find: "this.charges.kernelStopped(this.rootIdentity.contextKey)",
      replace: "",
      caughtBy: RuntimeCheck.CLEAN,
    },
  ],
  async prepare(mutant) {
    const programs = await buildRuntime(mutant)
    const { io, kernel, page, guest } = programs
    return {
      fingerprint: [io, kernel, page, guest].map(({ fingerprint }) => fingerprint).join("+"),
      async run(world, { engine, pace, lives }) {
        const app = new RuntimeSite(world, programs, { engine, pace, fillsUp: true })
        for (const each of lives) await app.live(each)
        await app.finish()
      },
    }
  },
}
