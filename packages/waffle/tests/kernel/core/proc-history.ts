/** One line per seed. Each digest covers the request, response, table changes and
 * rollback decision. A ! marks a step the original comparison rolled back.
 */
import { readFileSync } from "node:fs"
import { digestOfText } from "../compare/look/bytes.ts"

export const RECORDED = 60
export const HISTORY_FILE = new URL("answers/proc-names.txt", import.meta.url)
const RESTORE = "!"

function load(): string[][] {
  const rows = readFileSync(HISTORY_FILE, "utf8").trimEnd().split("\n")
  if (rows.length !== RECORDED) throw new Error("missing /proc histories")
  return rows.map((row, index) => {
    const steps = row.match(/!?[0-9a-f]{8}/g)
    if (!steps || steps.join("") !== row) throw new Error(`invalid history for seed ${index + 1}`)
    return steps
  })
}
const recorded = load()

/** Only the standalone writer collects replacements. It must keep the rollback schedule. */
export interface Proposal {
  readonly rows: string[]
  readonly show?: { readonly seed: number; readonly step: number } | undefined
  report(message: string, changed: boolean): void
}

export class History {
  private step = 0
  readonly lines: string[] = []

  constructor(
    private readonly seed: number,
    private readonly expected: readonly string[] | undefined = recorded[seed - 1],
    private readonly proposal?: Proposal,
  ) {}

  /** Check the changes before restoring the tables for the next call. */
  check(pid: number, request: string, answer: string, words?: readonly string[]): boolean {
    const index = this.step++
    const { seed, expected, proposal } = this
    const previous = expected?.[index]
    const reset = previous?.startsWith(RESTORE) ?? false
    const digest = digestOfText(JSON.stringify([seed, index, pid, request, answer, words, reset]))
    const step = reset ? RESTORE + digest : digest
    if (!expected || proposal) this.lines.push(step)
    if (!expected) return reset
    const changed = step !== previous
    const show = proposal?.show
    if (!changed && !(show?.seed === seed && show.step === index)) return reset
    const status = changed ? `${step} instead of ${previous}` : step
    const changes = words?.join("\n") ?? "no table comparison"
    const message = `seed ${seed}, step ${index}: ${status}, ${reset ? "restore" : "keep"}\n${pid} ${request}: ${answer}\n${changes}`
    if (!proposal || previous === undefined) throw new Error(message)
    proposal.report(message, changed)
    return reset
  }

  end(): void {
    if (this.expected && this.expected.length !== this.step)
      throw new Error(
        `seed ${this.seed}, step ${this.step}: missing step, expected ${this.expected.length} steps`,
      )
    const show = this.proposal?.show
    if (show?.seed === this.seed && show.step >= this.step)
      throw new Error(`seed ${show.seed}, step ${show.step}: no such step`)
    this.proposal?.rows.push(this.lines.join(""))
  }
}
