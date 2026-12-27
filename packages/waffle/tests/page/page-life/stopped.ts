/** For the suite `page-life`: the browser stops the page while its disk Worker is in the middle of a save. */
import { pageView } from "../../../kernel/page/api/life/parking.ts"
import { createRuntime } from "../../../kernel/page/api/start.ts"
import type { Runtime } from "../../../runtime.ts"
import { describeLastDisk } from "../../kernel/page/api/last-disk.ts"
import { codeOf } from "../../kernel/page/api/life/in-page.ts"
import {
  encoder,
  hangingDisk,
  inVolume,
  MARK,
  slowDisk,
  whenDiskHangs,
} from "../../kernel/page/api/life/tools.ts"

const EVENTS = ["freeze", "resume", "pageshow"] as const
interface Heard {
  readonly event: string
  /** How the volume stood right after the runtime had heard of it too. */
  readonly disk: string | undefined
}
const heard: Heard[] = []
let saved: Promise<string | undefined> | undefined

/** Listens after the runtime's own listeners. */
function listen(): void {
  const hear = ({ type }: Event): void =>
    void heard.push({ event: type, disk: describeLastDisk()[0] })
  for (const event of EVENTS)
    (event === "pageshow" ? globalThis : document).addEventListener(event, hear)
}
async function beginSave(disk: () => Worker, isStoppedWhenHidden: boolean): Promise<Runtime> {
  const view = { ...pageView()!, isStoppedWhenHidden: () => isStoppedWhenHidden }
  const runtime = createRuntime(inVolume("life", { workers: { disk } }), undefined, view)
  await runtime.filesystem.ready()
  listen()
  const saving = whenDiskHangs()
  await runtime.filesystem.writeFile("/work/file", encoder.encode(MARK))
  await saving
  return runtime
}
const stopped = {
  /** The save never ends, and the page gives its volume away once it is hidden, as on a phone. */
  async hangInSave(): Promise<void> {
    await beginSave(hangingDisk, true)
  },
  /** The save takes a moment, and somebody waits for it. The page keeps its volume, as it does on a desk. */
  async saveSlowly(): Promise<void> {
    const { filesystem } = await beginSave(slowDisk, false)
    saved = codeOf(filesystem.sync())
  },
  /** What the file has in it once it is saved. */
  text: (): string => MARK,
  heard: (): readonly Heard[] => heard,
  /** Why it could not be saved. */
  whenSaved: (): Promise<string | undefined> => saved!,
}
export type Stopped = typeof stopped
Object.assign(globalThis, { stopped })
