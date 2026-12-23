/** What a page of either kernel answers to `both.ts`. */
import { Talk } from "../terminals/talk.ts"
import { AT_TERMINALS } from "./both-cases.ts"

/** Opens a program on a new terminal. `close` hangs up. */
export type Open = (argv: readonly string[]) => Promise<{ readonly talk: Talk; close(): void }>
const TERMINALS_CASE_MS = 40_000

export function exposeTerminals(open: Open): void {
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
  Object.assign(globalThis, { atTerminal })
}
