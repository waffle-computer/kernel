/** A page that changes its mind while its start waits, with `workspaceOwnership.signal`. */
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import type { PageCase } from "../case.ts"
import { codeOf } from "../life/in-page.ts"
import { encoder, inVolume, leftBy, ownVolume, withRuntime } from "../life/tools.ts"
import { started } from "./disks.ts"

const FILE = "/work/file"
export const signalCases: readonly PageCase[] = [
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
      await withRuntime(inVolume("files-handoff"), ({ filesystem }) =>
        filesystem.writeFile(FILE, encoder.encode("kept")),
      )
      const letGo = await holdFileOf("files-handoff")
      const said: unknown[] = []
      const left = await leftBy(async () => {
        said.push(...(await abandoned("files-handoff", "storage-handoff")))
        await letGo()
        said.push(
          await withRuntime(inVolume("files-handoff"), ({ filesystem }) =>
            filesystem.readText(FILE),
          ),
        )
      })
      return said.concat(left)
    },
  },
]
/** The page gives up its start at this stage: whether it hears its own reason, and what the runtime says of itself then. */
async function abandoned(volume: string, at: string): Promise<unknown[]> {
  const controller = new AbortController()
  const reason = new Error("the page has changed its mind")
  const losses: string[] = []
  const runtime = createRuntime(
    inVolume(volume, {
      workspaceOwnership: { onBusy: "wait", signal: controller.signal },
      onStartupStage: (stage) => void (stage === at && controller.abort(reason)),
    }),
  )
  const { filesystem } = runtime
  filesystem.onOwnershipLost = ({ reason }) => void losses.push(reason)
  const error = await filesystem.ready().catch((why: unknown) => why)
  const said = [error === reason, filesystem.state.status, losses, filesystem.ownershipLost]
  return said.concat((await codeOf(runtime.dispose())) as never)
}
/** Keeps the file of a volume open, as a page that is closing does, until the answer is called. */
async function holdFileOf(volume: string): Promise<() => Promise<void>> {
  const worker = started(`
    const root = await navigator.storage.getDirectory()
    let handle
    for await (const name of root.keys())
      if (name.startsWith(${JSON.stringify(`${volume}.`)}))
        handle = await (await root.getFileHandle(name)).createSyncAccessHandle()
    onmessage = () => {
      handle.close()
      postMessage("closed")
    }
    postMessage(handle ? "held" : "there is no volume")`)
  const answer = (): Promise<unknown> =>
    new Promise((resolve) => (worker.onmessage = ({ data }) => resolve(data)))
  const first = await answer()
  if (first !== "held") throw new Error(String(first))
  return async () => {
    const closed = answer()
    worker.postMessage("close")
    await closed
    worker.terminate()
  }
}
