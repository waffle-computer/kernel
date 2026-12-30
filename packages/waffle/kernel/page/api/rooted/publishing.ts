/** Stages, and the calls of a folder that replace a file or a link in one step. */
import { FIRST_VOLUME } from "../../../tables/store.ts"
import type { Folder } from "../../own/rooted/folder.ts"
import type { OpenedParts } from "../../own/rooted/opened.ts"
import type { Candidate, Order, Replaced, Replacing } from "../../own/rooted/replacing.ts"
import type { Session } from "../../own/rooted/session.ts"
import { Contents, LinkTo, Stage } from "../../own/rooted/stage.ts"
import type {
  CompletePublishOptions,
  Durability,
  DurableReceipt,
  FileStage,
  Publication,
  PublishOptions,
  ReconcileResult,
  RootedFilesystem,
} from "../../types/rooted.ts"
import { notBuiltLater } from "../not-built.ts"
import { mustBeOwn, pathOf, stageMode, wrong } from "./input.ts"
import { fileOrder, linkOrder, operationOf } from "./publish-input.ts"
import { ownBytes } from "../../../../core/own-bytes.ts"

export interface PublishingParts extends OpenedParts {
  readonly session: Session
  readonly replacing: Replacing
  /** Whose stage is whose. */
  readonly stages: WeakMap<FileStage, Stage>
}
type Saved = NonNullable<Replaced["saved"]>
type Publishing = Pick<RootedFilesystem, "stageFile" | "replaceFile" | "replaceSymlink">

const receiptOf = (
  { operation, volume }: { readonly operation: string; readonly volume: number },
  version: Replaced["version"],
  { commits, through }: Saved,
): DurableReceipt => ({
  kind: "durable",
  effect: "published",
  volume: String(volume),
  operation,
  version,
  commit: BigInt(commits),
  throughMutation: BigInt(through),
})
type Answer<D extends Durability> = (
  volume: number,
  order: Order,
  replaced: Replaced,
) => Publication<D>
const ANSWERS: { readonly [D in Durability]: Answer<D> } = {
  visible: (_volume, _order, { version, mutation }) => ({
    durability: "visible",
    version,
    mutation: BigInt(mutation),
  }),
  durable: (volume, { operation }, { version, mutation, saved }) => ({
    durability: "durable",
    version,
    mutation: BigInt(mutation),
    receipt: receiptOf({ operation, volume }, version, saved!),
  }),
}

export async function reconciled(
  { session, replacing }: PublishingParts,
  volume: number,
  operation: string,
): Promise<ReconcileResult> {
  const name = operationOf(operation)
  // What is only in memory is gone with the page, and so is the answer.
  if (!session.saving.keeps(volume)) return { status: "unknown", reason: "unavailable" }
  const outcome = await replacing.find(volume, name)
  if (outcome.version) {
    const receipt = receiptOf({ operation: name, volume }, outcome.version, outcome.saved)
    return { status: "committed", receipt }
  }
  return outcome.isForgotten
    ? { status: "unknown", reason: "expired" }
    : { status: "not-committed" }
}
/** The number of a volume that callers know by its text. Nobody keeps anything of an unknown one. */
export const volumeOf = (volume: string): number =>
  volume === String(FIRST_VOLUME) ? FIRST_VOLUME : Number.NaN

function stageOf({ session, stages }: PublishingParts, stage: Stage): FileStage {
  const call = <T>(work: () => Promise<T>): Promise<T> => session.call(work)
  const made: FileStage = {
    write: (chunk) =>
      call(async () => {
        mustBeOwn(chunk)
        await stage.write(chunk)
      }),
    finish: () => call(async () => stage.finish()),
    seal: notBuiltLater("FileStage.seal"),
    // After the end of the runtime there is nothing left to give back.
    abort: async () => {
      stage.mustBeFree()
      await session.close(stage)
    },
  }
  stages.set(made, stage)
  return made
}

export function publishingOf(parts: PublishingParts, folder: Folder): Publishing {
  const { replacing, session, stages } = parts
  const { volume } = folder

  const replace = async <D extends Durability>(
    order: Order,
    durability: D,
    candidate: Candidate,
  ): Promise<Publication<D>> =>
    ANSWERS[durability](volume, order, await replacing.replace(folder, order, candidate))

  const replaceFile = <D extends Durability>(
    path: string | Uint8Array,
    content: FileStage | Uint8Array,
    options: PublishOptions<D> | CompletePublishOptions<D>,
  ): Promise<Publication<D>> =>
    session.call(async () => {
      // Each option is read once, so what was checked is also what counts.
      const own: CompletePublishOptions<D> = { ...options }
      const { durability, mode } = own
      const order = fileOrder(path, own)
      if (content instanceof Uint8Array) {
        mustBeOwn(content)
        const bytes = new Contents(parts, ownBytes(content), stageMode(mode))
        return replace(order, durability, bytes)
      }
      const stage = stages.get(content)
      if (!stage) throw wrong("Neither bytes nor a stage of this runtime")
      if (mode !== undefined) throw wrong("A stage has a mode already")
      const done = await stage.during(() => replace(order, durability, stage))
      // It is used up.
      await session.close(stage)
      return done
    })
  return {
    stageFile: ({ mode } = {}) =>
      session.call(async () => {
        const bits = stageMode(mode)
        folder.mustBeOpen()
        const stage = await Stage.open(parts, await replacing.areaOf(volume), bits)
        session.keep(stage)
        return stageOf(parts, stage)
      }),
    replaceFile,
    replaceSymlink: (path, target, options) =>
      session.call(async () => {
        const own = { ...options }
        return replace(linkOrder(path, own), own.durability, new LinkTo(pathOf(target)))
      }),
  }
}
