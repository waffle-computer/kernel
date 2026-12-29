/** A trace of the paths a process asked about, the complete answers and changes to the tables. */
import { readFileSync } from "node:fs"
import { digestOfText } from "../compare/look/bytes.ts"

export const RECORDED = 60
const KEEP = "keep"
const RESTORE = "restore"
const UNCHANGED = "-"
const LOOK = "."
const EXAMPLES = 8
const recorded = new Map<number, string[]>()

/** Read only. Even a short run must reject a missing or repeated step in the file. */
function load(): void {
  const file = new URL("answers/proc-names.txt", import.meta.url)
  for (const line of readFileSync(file, "utf8").trimEnd().split("\n")) {
    if (line.startsWith("#")) continue
    const [group, index] = line.split(" ", 2)
    const seed = Number(group)
    const all = recorded.get(seed) ?? []
    if (!Number.isSafeInteger(seed) || seed < 1 || seed > RECORDED || Number(index) !== all.length)
      throw new Error(`unexpected step: ${line}`)
    all.push(line)
    recorded.set(seed, all)
  }
  if (recorded.size !== RECORDED) throw new Error("missing /proc histories")
}

/** The comparison rolled a change back when the cores gave different answers allowed by the case.
 * Replay that decision only after checking the actual result and all changes made before rollback.
 */
export class History {
  private step = 0
  readonly lines: string[] = []
  private readonly expected: readonly string[] | undefined
  constructor(
    private readonly seed: number,
    replay?: readonly string[],
  ) {
    if (recorded.size === 0) load()
    this.expected = replay ?? recorded.get(seed)
  }
  /** True if the next operation needs the state before this one. */
  check(
    pid: number,
    name: string,
    request: string,
    answer: string,
    words?: readonly string[],
  ): boolean {
    const { seed, expected } = this
    const index = this.step++
    const given = digestOfText(JSON.stringify([seed, index, pid, request]))
    const errno = Number.parseInt(answer)
    const changed = words?.length ? digestOfText(words.join("\n")) : UNCHANGED
    const previous = expected?.[index]
    const reset = previous?.endsWith(` ${RESTORE}`) ?? false
    const line = [
      seed,
      index,
      name,
      given,
      errno,
      digestOfText(answer),
      words ? changed : LOOK,
      reset ? RESTORE : KEEP,
    ].join(" ")
    if (!expected) this.lines.push(line)
    else if (line !== previous) {
      const detail = words?.slice(0, EXAMPLES).join("\n") ?? ""
      throw new Error(`${line} instead of ${previous}\n${pid} ${request}: ${answer}\n${detail}`)
    }
    return reset
  }
  end(): void {
    if (this.expected && this.expected.length !== this.step)
      throw new Error(`seed ${this.seed}: ${this.step} steps instead of ${this.expected.length}`)
  }
}
