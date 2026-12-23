/** The page of the suite `page-calls`. Each folder beside this file may have `cases.ts`, and needs a line here. */
import { type PageCase, Place, textOf } from "./case.ts"
import { commandCases } from "./commands/cases.ts"
import { streamCases } from "./streams/cases.ts"

const CASES: Readonly<Record<string, readonly PageCase[]>> = {
  commands: commandCases,
  streams: streamCases,
}
const all = new Map<string, PageCase>(
  Object.entries(CASES).flatMap(([part, cases]) =>
    cases.map((one) => [`${part}: ${one.name}`, one] as const),
  ),
)
/** Where it stands, for one that hangs. */
let place: Place | undefined

const pageCases = {
  names: (): string[] => Array.from(all.keys()),
  /** Answers what is wrong, or nothing. */
  async run(name: string): Promise<string | undefined> {
    const { right, got } = all.get(name)!
    const own = (place = new Place())
    try {
      const answer = JSON.stringify(await got(own))
      const wanted = JSON.stringify(right)
      return answer === wanted ? undefined : `got ${answer}, not ${wanted}`
    } finally {
      await own.runtime.dispose()
    }
  },
  /** What a program prints, and its status. */
  async start(path: string): Promise<string> {
    const { runtime } = (place = new Place())
    try {
      const { exit, stdout } = await runtime.run(path)
      return JSON.stringify([textOf(stdout.bytes), exit?.status])
    } finally {
      await runtime.dispose()
    }
  },
  describe: (): string => JSON.stringify(place?.counts()),
}
export type PageCases = typeof pageCases
Object.assign(globalThis, { pageCases })
