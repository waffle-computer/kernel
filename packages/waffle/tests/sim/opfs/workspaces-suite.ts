import { join } from "node:path"
import { buildProgram, Engine, fc, type Mutant, type Suite } from "../simulator.ts"
import type * as ioProgram from "./io-program.ts"
import { crashInput } from "./crash-input.ts"
import { EXPLAINED_FAILURES, Pace, SiteWitness, Victim } from "./site.ts"
import { StorageRule, StorageWitness } from "./storage-rules.ts"
import {
  LossWitness,
  Loss,
  Task,
  WorkspaceCheck,
  WorkspaceSite,
  type Command,
  type Life,
  type Programs,
} from "./workspace-site.ts"
import type * as workspacesPage from "./workspaces-page.ts"

const PAGE = join(import.meta.dir, "workspaces-page.ts")
const IO = join(import.meta.dir, "io-program.ts")
const VFS = join(import.meta.dir, "..", "..", "..", "vfs")
const IO_WORKER = join(VFS, "diskfs", "opfs-io-worker.ts")
const CATALOG = join(VFS, "diskfs", "workspace-catalog.ts")
const SESSION_DISK = join(VFS, "public", "browser-workspace-disk.ts")

interface Input {
  readonly engine: Engine
  readonly pace: Pace
  readonly lives: readonly Life[]
  readonly loss: Loss
}

const command: fc.Arbitrary<Command> = fc.record({
  task: fc.constantFrom(
    Task.WRITE,
    Task.CREATE,
    Task.WRITE,
    Task.READ,
    Task.LIST,
    Task.REMOVE,
    Task.DELETE_FILE,
    Task.TIDY,
  ),
  tab: fc.constantFrom(0, 0, 1),
  pick: fc.nat({ max: 999 }),
})

const crash = crashInput([
  Victim.CLIENT,
  Victim.PAGE,
  Victim.CLIENT,
  Victim.PAGE,
  Victim.DATA,
  Victim.DATA,
  Victim.PROOF,
])

const life: fc.Arbitrary<Life> = fc.record({
  commands: fc.array(command, { minLength: 1, maxLength: 6, size: "max" }),
  crash,
})

const input: fc.Arbitrary<Input> = fc.record({
  engine: fc.constantFrom(Engine.FIREFOX, Engine.CHROMIUM, Engine.WEBKIT),
  pace: fc.constantFrom(
    Pace.PROMPT,
    Pace.LATE,
    Pace.LATE,
    Pace.LATE,
    Pace.STUCK,
    Pace.WITHHELD,
    Pace.WITHHELD,
  ),
  lives: fc.array(life, { minLength: 2, maxLength: 4, size: "max" }),
  loss: fc.constantFrom(Loss.NOTHING, Loss.EXTENT, Loss.TAIL),
})

/** The option that makes `replaceFile` wait for the disk. */
const SAVE_DURABLY = `bytes,
      durable: options.durability === Durability.DURABLE`

export async function buildPrograms(inWorker?: Mutant, inPage?: Mutant): Promise<Programs> {
  return {
    io: await buildProgram<typeof ioProgram>(IO, inWorker),
    page: await buildProgram<typeof workspacesPage>(PAGE, inPage),
  }
}

/** Workspaces as pages use them: made, filled, listed, read and removed while tabs come and go. */
export const workspacesSuite: Suite<Input> = {
  name: "opfs-workspaces",
  input,
  always: Object.values<string>(WorkspaceCheck).concat(
    Object.values(StorageRule),
    EXPLAINED_FAILURES,
  ),
  sometimes: Object.values<string>(StorageWitness).concat(
    Object.values(SiteWitness),
    Object.values(LossWitness),
  ),
  delays: [0, 300, 5000],
  // A wait for a held file looks for it a thousand times.
  maxEvents: 200_000,
  mutants: [
    {
      name: "remove-once",
      file: IO_WORKER,
      find: 'if (domErrorName(error) !== "NoModificationAllowedError") throw failed(error)',
      replace: "throw failed(error)",
      caughtBy: EXPLAINED_FAILURES,
      shownBy: [2n, 10n, 51n],
    },
    {
      name: "remove-directory-once",
      file: SESSION_DISK,
      find: 'if (domErrorName(error) !== "NoModificationAllowedError") throw error',
      replace: "throw error",
      caughtBy: EXPLAINED_FAILURES,
      shownBy: [10n],
    },
    {
      name: "torn-catalog-slot-is-fatal",
      file: CATALOG,
      find: "if (v0 && !v1) return readySnapshot(0, v0, undefined)",
      replace: `if (d0?.kind === "torn" || d1?.kind === "torn")
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "torn")
  if (v0 && !v1) return readySnapshot(0, v0, undefined)`,
      caughtBy: EXPLAINED_FAILURES,
      shownBy: [24n, 27n],
    },
    {
      name: "blind-retry",
      file: IO_WORKER,
      find: "beforeRetry: beforeAttempt,",
      replace: "beforeRetry: async () => {},",
      caughtBy: StorageRule.NO_STALE_RETRY,
      shownBy: [3n, 54n],
    },
    {
      name: "open-without-lock",
      file: SESSION_DISK,
      find: "if (!options.heldLock) {",
      replace: "if (options.heldLock === false) {",
      caughtBy: StorageRule.SINGLE_WRITER,
    },
    {
      name: "unlock-before-exit",
      file: SESSION_DISK,
      find: "await activeRaw.close().catch(fail)",
      replace: "releaseLock?.()\n      await activeRaw.close().catch(fail)",
      caughtBy: StorageRule.WORKER_GONE_FIRST,
    },
    {
      name: "unlock-without-proof",
      file: SESSION_DISK,
      find: "strandWorkspaceLock(id)",
      replace: "",
      caughtBy: StorageRule.WORKER_GONE_FIRST,
      shownBy: [19n, 23n],
    },
    {
      name: "answer-before-publishing",
      file: join(VFS, "public", "browser-workspaces.ts"),
      find: "await publishDraftRow(info)\n",
      replace: "void publishDraftRow(info).catch(() => {})\n",
      caughtBy: WorkspaceCheck.KEPT,
    },
    {
      name: "list-removed",
      file: CATALOG,
      find: "row?.state === CatalogRowState.ACTIVE",
      replace: "row?.state === CatalogRowState.ACTIVE || row?.state === CatalogRowState.DELETED",
      caughtBy: WorkspaceCheck.ACCOUNTED,
      shownBy: [1n],
    },
    {
      name: "early-save",
      file: join(VFS, "public", "handles.ts"),
      find: SAVE_DURABLY,
      replace: SAVE_DURABLY.replace("=== Durability.DURABLE", "!== Durability.DURABLE"),
      caughtBy: WorkspaceCheck.CONTENT,
      shownBy: [6n, 18n],
    },
    {
      name: "forget-draft-files",
      file: join(VFS, "ownership", "removal.ts"),
      find: "await ops.removeVolumeDirectory(id)\n  await ops.deleteDraftRow(id)",
      replace: "await ops.deleteDraftRow(id)",
      caughtBy: WorkspaceCheck.SWEPT,
      shownBy: [1n, 11n],
    },
    {
      name: "short-read-is-no-corruption",
      file: IO_WORKER,
      find: `VfsErrorCode.CorruptDisk,
    \`Short block read`,
      replace: `VfsErrorCode.OwnerLost,
    \`Short block read`,
      caughtBy: WorkspaceCheck.LOSS,
      shownBy: [11n],
    },
  ],
  async prepare(mutant) {
    const inWorker = mutant?.file === IO_WORKER ? mutant : undefined
    const programs = await buildPrograms(inWorker, inWorker ? undefined : mutant)
    return {
      fingerprint: `${programs.io.fingerprint}+${programs.page.fingerprint}`,
      async run(world, { engine, pace, lives, loss }) {
        const app = new WorkspaceSite(world, programs, { engine, pace, fillsUp: true })
        for (const each of lives) await app.live(each)
        await app.finish(loss)
      },
    }
  },
}
