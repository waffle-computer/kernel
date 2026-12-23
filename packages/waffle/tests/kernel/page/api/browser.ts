/** The page of the suite `page-calls`. Each folder beside this file may have `cases.ts`, and needs a line here. */
import { type PageCase, Place } from "./case.ts"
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
  describe: (): string => JSON.stringify(place?.counts()),
}
export type PageCases = typeof pageCases
Object.assign(globalThis, { pageCases })
