/**
 * Recorded results of the old one-at-a-time implementation. One line per operation, grouped by
 * seed. The first group of making.txt covers the fixed cases before the random histories.
 * Making records the operation, result, stop index, tree digest and table delta. Volumes record
 * the operation, result and delta. A dot omits the delta where the installer had extra steps.
 * A dash means every compared word stayed the same. Tests only read these answers.
 */
import { readFileSync } from "node:fs"
import { differentWords, type Tables } from "../compared-tables.ts"
import { digestOfText } from "../compare/look/bytes.ts"

export const NO_CHANGES = "-"
export const NOT_COMPARED = "."

/** All changed words that matter to the comparison, including their positions and old values. */
export function changes(before: Tables, after: Tables): string {
  const words = differentWords(before, after, true, Infinity)
  return words.length ? digestOfText(words.map(({ text }) => text).join("\n")) : NO_CHANGES
}

export const treeDigest = (lines: readonly string[]): string =>
  digestOfText(lines.toSorted().join("\n"))

export class OrderAnswers {
  private readonly groups = new Map<string, string[]>()
  private current: readonly string[] | undefined
  private group = ""
  private step = 0
  constructor(
    file: URL,
    private readonly wrong: string[],
    private readonly seeds: number,
  ) {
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
    this.current = this.groups.get(this.group)
    if (typeof seed === "number" && (seed < 1 || seed > this.seeds)) return
    if (!this.current) throw new Error(`no answers for ${seed}`)
  }
  check(what: string, answer: string): void {
    const index = this.step++
    if (!this.current || this.current[index] === answer) return
    this.wrong.push(
      `${this.group}, step ${index}, ${what}: ${answer} instead of ${this.current[index]}`,
    )
  }
  end(): void {
    if (this.current && this.step !== this.current.length)
      this.wrong.push(`${this.group}: ${this.step} steps instead of ${this.current.length}`)
  }
}
