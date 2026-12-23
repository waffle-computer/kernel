/** What a page of either kernel answers to `both.ts` and `late/btop.ts`. */
import { Talk } from "../terminals/talk.ts"
import { AT_TERMINALS } from "./both-cases.ts"

/** Opens a program on a new terminal. `close` hangs up, and `ended` says how it ended. */
export type Open = (argv: readonly string[]) => Promise<{ readonly talk: Talk; readonly ended: Promise<unknown>; close(): void }>
const TERMINALS_CASE_MS = 40_000

export function exposeTerminals(open: Open): void {
  const opened: Awaited<ReturnType<Open>>[] = []
  async function atTerminal(index: number): Promise<string> {
    const { talk, close } = await open(AT_TERMINALS[index]!.argv)
    const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no end: ${JSON.stringify(talk.text.slice(-500))}`)), TERMINALS_CASE_MS))
    try {
      await Promise.race([AT_TERMINALS[index]!.run(talk), late])
      return ""
    } catch (error) {
      return String(error)
    } finally {
      close()
    }
  }
  const terminals = {
    open: async (argv: readonly string[]) => opened.push(await open(argv)) - 1,
    text: (index: number) => opened[index]!.talk.text,
    type: (index: number, keys: string) => opened[index]!.talk.type(keys),
    size: (index: number, rows: number, columns: number) => opened[index]!.talk.screen.resize(rows, columns),
    close: (index: number) => opened[index]!.close(),
    end: (index: number, limitMs: number) => Promise.race([opened[index]!.ended, new Promise((resolve) => setTimeout(() => resolve("did not end"), limitMs))]),
  }
  Object.assign(globalThis, { atTerminal, terminals })
}
