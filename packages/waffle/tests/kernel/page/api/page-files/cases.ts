/** What a page is told of its volume when its disk goes wrong, or when it changes its mind, as `docs/storage.md` says. */
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import type { Runtime, RuntimeOptions } from "../../../../../runtime.ts"
import { type PageCase, sleep } from "../case.ts"
import { codeOf, openBeside } from "../life/in-page.ts"
import { encoder, inVolume, leftBy, MARK, ownVolume, until, withRuntime } from "../life/tools.ts"
import { exitOf, GLASS, Looking } from "../terminals/looking.ts"
import {
  endsAtStart,
  flushesNothing,
  FULL_MS,
  fullForAWhile,
  getsNoFolder,
  holdFileOf,
  isTaken,
  whenDiskSays,
} from "./disks.ts"

/** What fits into a terminal before somebody reads it. */
const QUEUE = 32_768
const FILE = "/work/file"

const write = (runtime: Runtime, text: string): Promise<void> =>
  runtime.filesystem.writeFile(FILE, encoder.encode(text))
const saved = (volume: string): Promise<string | undefined> =>
  withRuntime(inVolume(volume), ({ filesystem }) => filesystem.readText(FILE))
/** A runtime, and each loss of its volume that it tells. */
function watched(options: RuntimeOptions): { runtime: Runtime; losses: string[] } {
  const runtime = createRuntime(options)
  const losses: string[] = []
  runtime.filesystem.onOwnershipLost = ({ reason }) => void losses.push(reason)
  return { runtime, losses }
}
const statusOf = ({ filesystem }: Runtime): string => filesystem.state.status
/** What `work` ends with, when that is an error. */
const errorOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  )
export const pageFilesCases: readonly PageCase[] = [
  {
    name: "a command fills a terminal and ends, and all of it is there for whoever reads later",
    right: [
      { kind: "exited", code: 0, status: 0 },
      "whole",
      "whole",
      { kind: "exited", code: 0, status: 0 },
      "ended",
    ],
    async got({ runtime }) {
      const terminal = runtime.openTerminal()
      const fill = (count: number) => runtime.spawn(GLASS, ["letters", `${count}`], { terminal })
      const first = await exitOf(fill(QUEUE))
      const screen = new Looking(terminal)
      const early = await screen.letters(QUEUE)
      const next = fill(26)
      const late = await screen.letters(26)
      const second = await exitOf(next)
      terminal.close()
      return [first, early, late, second, await screen.end()]
    },
  },
  {
    name: "an ordinary end is no loss, and what was saved durably is the next owner's",
    right: ["durable", "WORKSPACE_BUSY", undefined, [], false, "disposed", "hello = 1", {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(async () => {
        const { runtime, losses } = watched(inVolume("files-ends"))
        const root = await runtime.filesystem.root("/work")
        const options = { operation: "first", durability: "durable" } as const
        const { receipt } = await root.replaceFile("file", encoder.encode("hello = 1"), options)
        said.push(receipt.kind, await secondOwner("files-ends"))
        said.push(await codeOf(runtime.dispose()), losses)
        said.push(runtime.filesystem.ownershipLost, statusOf(runtime), await saved("files-ends"))
      })
      return said.concat(left)
    },
  },
  {
    name: "the page's signal ends a start that waits for another owner, and says the page's reason",
    right: [true, "failed", [], false, undefined, {}],
    async got(place) {
      await place.runtime.dispose()
      const giveBack = await ownVolume("files-abandoned")
      const said: unknown[] = []
      const left = await leftBy(async () => {
        said.push(...(await abandoned("files-abandoned", "lock-waiting")))
        giveBack()
      })
      return said.concat(left)
    },
  },
  {
    name: "the page's signal ends a start that waits for a file which somebody still has open",
    right: [true, "failed", [], false, undefined, "kept", {}],
    async got(place) {
      await place.runtime.dispose()
      await withRuntime(inVolume("files-handoff"), (runtime) => write(runtime, "kept"))
      const letGo = await holdFileOf("files-handoff")
      const said: unknown[] = []
      const left = await leftBy(async () => {
        said.push(...(await abandoned("files-handoff", "storage-handoff")))
        await letGo()
        said.push(await saved("files-handoff"))
      })
      return said.concat(left)
    },
  },
  {
    name: "a runtime ends although the browser never answers its disk, and another one has the volume",
    right: ["opening", undefined, "Runtime is disposed", false, "restarted", {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(async () => {
        const asks = whenDiskSays()
        const { runtime } = watched(inVolume("files-hung", { workers: { disk: getsNoFolder } }))
        const starting = codeOf(runtime.filesystem.ready())
        await asks
        said.push(statusOf(runtime), await codeOf(runtime.dispose()), await starting)
        said.push(await isTaken("files-hung"))
        await withRuntime(inVolume("files-hung"), (next) => write(next, "restarted"))
        said.push(await saved("files-hung"))
      })
      return said.concat(left)
    },
  },
  {
    name: "a disk Worker that ends by itself during the start fails that start, and nothing was lost",
    right: ["EIO", "failed", [], false, "EIO", undefined, "kept", {}],
    async got(place) {
      await place.runtime.dispose()
      await withRuntime(inVolume("files-lost-early"), (runtime) => write(runtime, "kept"))
      const said: unknown[] = []
      const left = await leftBy(async () => {
        const options = inVolume("files-lost-early", { workers: { disk: endsAtStart } })
        const { runtime, losses } = watched(options)
        said.push(await codeOf(runtime.filesystem.ready()), statusOf(runtime), losses)
        said.push(runtime.filesystem.ownershipLost)
        said.push(await codeOf(runtime.filesystem.readText(FILE)))
        said.push(await codeOf(runtime.dispose()), await saved("files-lost-early"))
      })
      return said.concat(left)
    },
  },
  {
    name: "a disk Worker that ends by itself later is a loss, told once, and what was saved is there",
    right: [["fault"], true, "failed", "OWNER_LOST", "OWNER_LOST", undefined, "kept", {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(async () => {
        const disks: Worker[] = []
        const disk = (): Worker => {
          const worker = new Worker("/disk-worker.js", { type: "module" })
          disks.push(worker)
          return worker
        }
        const { runtime, losses } = watched(inVolume("files-lost", { workers: { disk } }))
        const { filesystem } = runtime
        await write(runtime, "kept")
        await filesystem.sync()
        // As when the browser ends it. Nothing tells the page.
        disks[0]!.terminate()
        await until(() => losses.length > 0)
        said.push(losses, filesystem.ownershipLost, statusOf(runtime))
        said.push(await codeOf(write(runtime, "late")), await codeOf(filesystem.readText(FILE)))
        said.push(await codeOf(runtime.dispose()), await saved("files-lost"))
      })
      return said.concat(left)
    },
  },
  {
    name: "an end whose last save fails says so and names the volume, and the next owner has the old file",
    right: [true, true, false, "old", {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(async () => {
        const options = inVolume("files-last-save", { workers: { disk: flushesNothing } })
        const { runtime } = watched(options)
        await write(runtime, "old")
        await runtime.filesystem.sync()
        await write(runtime, MARK)
        const error = await errorOf(runtime.dispose())
        said.push(error instanceof Error, String(error).includes("files-last-save") || `${error}`)
        said.push(await isTaken("files-last-save"), await saved("files-last-save"))
      })
      return said.concat(left)
    },
  },
  {
    name: "a save that was refused and worked later is no failure at the end",
    right: [Errno.ENOSPC, undefined, MARK, {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(async () => {
        const options = inVolume("files-refused", { workers: { disk: fullForAWhile } })
        const { runtime } = watched(options)
        await runtime.filesystem.sync()
        await write(runtime, MARK)
        const refused = (await errorOf(runtime.filesystem.sync())) as { readonly errno?: number }
        said.push(refused?.errno)
        await sleep(FULL_MS)
        said.push(await codeOf(runtime.dispose()), await saved("files-refused"))
      })
      return said.concat(left)
    },
  },
]
/** What another page hears that wants the volume now. */
async function secondOwner(volume: string): Promise<string | undefined> {
  const other = await openBeside()
  const theirs = other.life.createRuntime(inVolume(volume))
  const answer = await codeOf(theirs.filesystem.ready())
  await theirs.dispose()
  other.close()
  return answer
}
/** The page gives up its start at this stage: whether it hears its own reason, and what the runtime says of itself then. */
async function abandoned(volume: string, at: string): Promise<unknown[]> {
  const controller = new AbortController()
  const reason = new Error("the page has changed its mind")
  const { runtime, losses } = watched(
    inVolume(volume, {
      workspaceOwnership: { onBusy: "wait", signal: controller.signal },
      onStartupStage: (stage) => void (stage === at && controller.abort(reason)),
    }),
  )
  const error = await errorOf(runtime.filesystem.ready())
  const said = [error === reason || `${error}`, statusOf(runtime), losses, runtime.filesystem.ownershipLost]
  return said.concat((await codeOf(runtime.dispose())) as never)
}
