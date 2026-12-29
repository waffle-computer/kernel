/** One line per seed. Each digest covers the request, response, table changes and
 * rollback decision. A ! marks a step the original comparison rolled back.
 */
import { readFileSync } from "node:fs"
import { digestOfText } from "../compare/look/bytes.ts"

export const RECORDED = 60
const RESTORE = "!"
const EXAMPLES = 8

function load(): string[][] {
  const file = new URL("answers/proc-names.txt", import.meta.url)
  const rows = readFileSync(file, "utf8").trimEnd().split("\n")
  if (rows.length !== RECORDED) throw new Error("missing /proc histories")
  return rows.map((row, index) => {
    const steps = row.match(/!?[0-9a-f]{8}/g)
    if (!steps || steps.join("") !== row) throw new Error(`invalid history for seed ${index + 1}`)
    return steps
  })
}
const recorded = load()

export class History {
  private step = 0
  readonly lines: string[] = []

  constructor(
    private readonly seed: number,
    private readonly expected: readonly string[] | undefined = recorded[seed - 1],
  ) {}

  /** Check the changes before restoring the tables for the next call. */
  check(pid: number, request: string, answer: string, words?: readonly string[]): boolean {
    const index = this.step++
    const previous = this.expected?.[index]
    const reset = previous?.startsWith(RESTORE) ?? false
    const digest = digestOfText(
      JSON.stringify([this.seed, index, pid, request, answer, words, reset]),
    )
    const step = reset ? RESTORE + digest : digest
    if (!this.expected) this.lines.push(step)
    else if (step !== previous) {
      const detail = words?.slice(0, EXAMPLES).join("\n") ?? ""
      throw new Error(
        `seed ${this.seed}, step ${index}: ${step} instead of ${previous}\n${pid} ${request}: ${answer}\n${detail}`,
      )
    }
    return reset
  }
  end(): void {
    if (this.expected && this.expected.length !== this.step)
      throw new Error(`seed ${this.seed}: ${this.step} steps instead of ${this.expected.length}`)
  }
}
