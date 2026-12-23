import { bytesToKey } from "../../../../vfs/bytes.js"
import type { DiskfsDriver } from "../../../../vfs/diskfs/engine.js"
import type { PublicationTurn } from "../../../../vfs/shared/publication.js"
import {
  MutationKind,
  ROOT_CALLER,
  type AppliedMutation,
  type InodeRecord,
  type PreparedMutation,
} from "../../../../vfs/types.js"
import { AnswerSweep, type SweepSetup, type SweptCall } from "./answer-sweep.js"

/** What the suites use of a driver. A run fails when one of them uses something else. */
const VALUES: ReadonlySet<string> = new Set([
  "volumeId",
  "devId",
  "rootInode",
  "currentCommitSequence",
])
const ANSWERS_AT_ONCE: ReadonlySet<string> = new Set([
  "currentMutationSeq",
  "retainOpen",
  "releaseOpen",
  "releaseRevision",
  "relinquish",
])

type Args = readonly unknown[]
type Uses = Partial<SweptCall<unknown>>

interface PublishOptions {
  readonly durable?: boolean
  readonly turn?: PublicationTurn
}

/** What each other call is given, apart from who asks and the volume's own handles. */
const CALLS: Readonly<Record<string, (args: Args) => Uses>> = {
  sync: () => ({}),
  collectGarbage: () => ({}),
  openFileStage: ([options]) => ({ inputs: [options], isHandle: true }),
  appendFileStage: ([, chunk]) => ({ inputs: [chunk] }),
  abortFileStage: () => ({}),
  commitFileStage: ([, ...inputs]) => publication(inputs),
  replaceContentFromStage: ([, ...inputs]) => publication(inputs),
  commitCompleteFile: publication,
  replaceContentComplete: publication,
  replaceSymlinkWithReceipt: publication,
  publishSealedTree: ([parent, name, , options]) => publication([parent, name, options]),
  unpublishSealedTree: publication,
  lookup: ([, , name]) => ({
    // What a name is for decides what the kernel does with the answer.
    name: `lookup of ${bytesToKey(name as Uint8Array)}`,
    inputs: [name],
    isRead: true,
  }),
  getattr: () => ({ isRead: true }),
  readlink: () => ({ isRead: true }),
  readRange: ([, , , into]) => ({ output: into as Uint8Array, isRead: true }),
  readDirectory: ([, , cursor]) => ({ inputs: [cursor], isRead: true }),
  readPages: () => ({ isRead: true }),
  captureRevision: () => ({ isHandle: true }),
  reconcile: ([, fingerprint]) => ({ inputs: [fingerprint], isRead: true }),
  statfs: () => ({ isRead: true }),
  release: () => ({}),
}

function publication(inputs: Args): Uses {
  const nothingToDo = async (last: unknown) => ({ ...(last as object), replayed: true })
  return { inputs, nothingToDo }
}

/** Open a volume whose answers, from this first one on, are part of a sweep. */
export async function openSwept(
  setup: SweepSetup,
  open: () => Promise<DiskfsDriver>,
): Promise<DiskfsDriver> {
  const sweep = new AnswerSweep(setup)
  return sweepDriver(await sweep.call({ name: "open", isHandle: true, call: open }), sweep)
}

/** `driver`, with one answer that `sweep` may change. */
export function sweepDriver(driver: DiskfsDriver, sweep: AnswerSweep): DiskfsDriver {
  return new Proxy(driver, {
    get(target, key) {
      // Whoever waits for a volume asks whether it is a promise.
      if (!(key in target)) return undefined
      const name = String(key)
      const value: unknown = Reflect.get(target, key, target)
      if (VALUES.has(name)) return sweep.now(name, () => value)
      if (name === "apply") return (_: unknown, tx: PreparedMutation) => apply(target, sweep, tx)
      if (typeof value !== "function") throw new Error(`No sweep covers the driver's ${name}`)
      return sweepMethod(sweep, name, (args) => value.apply(target, args) as unknown)
    },
  })
}

function apply(
  driver: DiskfsDriver,
  sweep: AnswerSweep,
  tx: PreparedMutation,
): Promise<AppliedMutation> {
  return sweep.call({
    name: `apply ${tx.kind}`,
    inputs: [tx],
    nothingToDo: () => unchanged(driver, tx),
    call: () => driver.apply(ROOT_CALLER, tx),
  })
}

function sweepMethod(
  sweep: AnswerSweep,
  name: string,
  call: (args: Args) => unknown,
): (...args: Args) => unknown {
  if (ANSWERS_AT_ONCE.has(name)) return (...args) => sweep.now(name, () => call(args))
  if (name === "onRollback") {
    return (told) => call([() => sweep.now("told of a rollback", told as () => void)])
  }
  const usesOf = CALLS[name]
  if (!usesOf) throw new Error(`No sweep covers the driver's ${name}`)
  return (...args) => {
    const options = args.at(-1) as PublishOptions | undefined
    // A caller that does not wait for the disk is promised less.
    const called = options?.durable === false ? `${name} visibly` : name
    const once = () => call(args) as Promise<unknown>
    return landing(sweep, { name: called, ...usesOf(args), call: once }, options)
  }
}

/** Inside a turn the volume answers a second time, once the change is on the disk. */
async function landing(
  sweep: AnswerSweep,
  swept: SweptCall<unknown>,
  options: PublishOptions | undefined,
): Promise<unknown> {
  const answer = await sweep.call(swept)
  const turn = options?.turn
  const land = turn?.complete
  if (land) turn.complete = () => sweep.call({ name: `${swept.name} landing`, call: land })
  return answer
}

/** What the driver would answer to `tx` if the volume already was as asked. */
async function unchanged(driver: DiskfsDriver, tx: PreparedMutation): Promise<AppliedMutation> {
  return {
    mutationSeq: driver.currentMutationSeq(),
    noMutation: true,
    inode: await subjectOf(driver, tx).catch(() => undefined),
    bytesWritten: tx.kind === MutationKind.WRITE ? tx.bytes.byteLength : undefined,
    removed: tx.kind === MutationKind.UNLINK ? false : undefined,
  }
}

async function subjectOf(
  driver: DiskfsDriver,
  tx: PreparedMutation,
): Promise<InodeRecord | undefined> {
  if (tx.kind === MutationKind.UNLINK) return undefined
  if (tx.kind === MutationKind.LINK) return driver.getattr(ROOT_CALLER, tx.targetIno)
  if ("inode" in tx) return driver.getattr(ROOT_CALLER, tx.inode)
  const [parent, name] =
    tx.kind === MutationKind.RENAME ? [tx.fromParent, tx.fromName] : [tx.parent, tx.name]
  return (await driver.lookup(ROOT_CALLER, parent, name))?.inode
}
