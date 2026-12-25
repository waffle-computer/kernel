/** Cases like those in `cases.ts` that the kernel is known to fail. The suite `page-places` runs them, because `page-calls` knows no such cases. */
import { createRuntime } from "../../../kernel/page/api/start.ts"
import { type PageCase, Place } from "../../kernel/page/api/case.ts"
import { codeOf, sh } from "../../kernel/page/api/life/in-page.ts"
import {
  encoder,
  fullDisk,
  inVolume,
  leftBy,
  MARK,
  until,
} from "../../kernel/page/api/life/tools.ts"
import { TROUBLED, troubledDisk } from "./disks.ts"
import { saved } from "./end-cases.ts"

const NEW = "/work/new"
interface KnownCase extends PageCase {
  /** What is wrong in the kernel. */
  readonly known: string
}
const count = (channel: BroadcastChannel): { calls: number } => {
  const seen = { calls: 0 }
  channel.onmessage = () => void seen.calls++
  return seen
}
const CASES: readonly KnownCase[] = [
  {
    name: "a save that fails once at the end is tried again",
    known: "the end saves once, and whatever that save hears is final",
    right: [true, undefined, `${MARK}\n`, {}],
    async got(place) {
      await place.runtime.dispose()
      const channel = new BroadcastChannel(TROUBLED)
      const seen = count(channel)
      const said: unknown[] = []
      const left = await leftBy(async () => {
        const runtime = createRuntime(inVolume("save-again", { workers: { disk: troubledDisk } }))
        await sh(runtime, "echo first >/work/first; sync")
        await runtime.filesystem.writeFile(NEW, encoder.encode(`${MARK}\n`))
        const ended = await codeOf(runtime.dispose())
        // Without the failure this case would show nothing.
        said.push(await until(() => seen.calls === 1), ended)
        said.push(await saved("save-again", `cat ${NEW}`))
      })
      channel.close()
      return said.concat(left)
    },
  },
  {
    name: "an end that couldn't save names the volume",
    known: "the error says that not all files were saved, and not which volume it was",
    right: ["OWNER_LOST", true],
    async got(place) {
      await place.runtime.dispose()
      const runtime = createRuntime(inVolume("save-named", { workers: { disk: fullDisk } }))
      await sh(runtime, "sync")
      await runtime.filesystem.writeFile(NEW, encoder.encode(MARK))
      const failure = await runtime.dispose().then(
        () => undefined,
        (error: unknown) => error,
      )
      return [await codeOf(Promise.reject(failure)), String(failure).includes("save-named")]
    },
  },
]
const inPage = {
  names: () => CASES.map(({ name, known }) => ({ name, known })),
  /** Answers what is wrong, or nothing. */
  async run(name: string): Promise<string | undefined> {
    const { right, got } = CASES.find((one) => one.name === name)!
    const place = new Place()
    try {
      const [answer, wanted] = [JSON.stringify(await got(place)), JSON.stringify(right)]
      return answer === wanted ? undefined : `got ${answer}, not ${wanted}`
    } finally {
      await place.runtime.dispose()
    }
  },
}
export type KnownCases = typeof inPage
Object.assign(globalThis, { knownCases: inPage })
