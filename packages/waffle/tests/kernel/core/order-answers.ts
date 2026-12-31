/**
 * One result per operation, grouped by seed. A dot omits a table comparison where the installer
 * had extra steps. A dash means every compared word stayed the same. Only write-order-answers.ts
 * supplies a writer. Ordinary runs cannot replace an answer.
 */
import { readFileSync } from "node:fs"
import { differentWords, type Tables } from "../compared-tables.ts"
import { digestOfText } from "../compare/look/bytes.ts"
import { unlike } from "./whole-tree.ts"

const NO_CHANGES = "-"
const NOT_COMPARED = "."
const EXAMPLES = 12

/** The lines for each file. */
export type OrderWriter = Map<URL, string[]>
interface Observation {
  readonly result: string
  readonly tree?: readonly string[]
  readonly words?: readonly string[] | undefined
}

/** All changed words that matter to the comparison, including their positions and old values. */
export function changes(before: Tables, after: Tables): string[] {
  return differentWords(before, after, true, Infinity).map(({ text }) => text)
}

function summary({ result, tree, words }: Observation): string {
  const lines = tree ? " " + digestOfText(tree.toSorted().join("\n")) : ""
  if (!words) return `${result}${lines} ${NOT_COMPARED}`
  const delta = words.length ? digestOfText(words.join("\n")) : NO_CHANGES
  return `${result}${lines} ${delta}`
}

function details({ tree, words }: Observation, previous: readonly string[]): string {
  const changed = tree ? unlike(previous, tree) : []
  const lines = changed.length ? changed : (tree ?? [])
  return (words ?? []).slice(0, EXAMPLES).concat(lines.slice(0, EXAMPLES)).join("\n")
}

export class OrderAnswers {
  private readonly groups = new Map<string, string[]>()
  private current: readonly string[] | undefined
  private previous: readonly string[] = []
  private group = ""
  private step = 0
  private readonly lines: string[] = []
  constructor(
    file: URL,
    private readonly wrong: string[],
    private readonly seeds: number,
    private readonly writer?: OrderWriter,
  ) {
    if (writer) {
      writer.set(file, this.lines)
      return
    }
    for (const line of readFileSync(file, "utf8").trim().split("\n")) {
      if (line.startsWith("#")) continue
      const [group, index, ...answer] = line.split(" ")
      if (!group || !index || !answer.length) throw new Error(`incomplete answer: ${line}`)
      const all = this.groups.get(group) ?? []
      if (Number(index) !== all.length) throw new Error(`missing or repeated answer near ${line}`)
      all.push(answer.join(" "))
      this.groups.set(group, all)
    }
  }
  begin(seed: number | string): void {
    this.end()
    this.group = String(seed)
    this.step = 0
    this.previous = []
    this.current = this.groups.get(this.group)
    if (this.writer || (typeof seed === "number" && (seed < 1 || seed > this.seeds))) return
    if (!this.current) throw new Error(`no answers for ${seed}`)
  }
  check(what: string, got: Observation): void {
    const index = this.step++
    const answer = summary(got)
    const where = `${this.group}, step ${index}, ${what}`
    if (this.writer) this.lines.push(`${this.group} ${index} ${answer}`)
    if (this.current && this.current[index] !== answer)
      this.wrong.push(
        `${where}: ${answer} instead of ${this.current[index]}\n${details(got, this.previous)}`,
      )
    this.previous = got.tree ?? []
  }
  end(): void {
    if (this.current && this.step !== this.current.length)
      this.wrong.push(`${this.group}: ${this.step} steps instead of ${this.current.length}`)
  }
}
