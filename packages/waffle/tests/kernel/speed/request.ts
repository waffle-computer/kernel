/** Reads what somebody wants compared from the words after the engine and the kernel. */
import { type Aim, LONG, SHORT } from "./comparison.ts"
import { HERE } from "./sides.ts"

export interface Request {
  /** Each is compared with `after`. */
  readonly befores: readonly string[]
  readonly after: string
  readonly aim: Aim
  /** A file that gets every round. */
  readonly raw?: string | undefined
  /** Only rows with one of these in their names. All when there are none. */
  readonly words: readonly string[]
}
const LONG_FORM = "long"
const NAMED = /^(before|after|raw)=(.+)$/

export function requestFrom(all: readonly string[]): Request {
  const named = new Map<string, string>()
  const words: string[] = []
  for (const word of all) {
    const found = NAMED.exec(word)
    if (found) named.set(found[1]!, found[2]!)
    else if (word !== LONG_FORM) words.push(word)
  }
  const befores = named.get("before")?.split(",")
  if (!befores) throw new Error("Say what to compare with: before=COMMIT")
  return {
    befores,
    after: named.get("after") ?? HERE,
    aim: all.includes(LONG_FORM) ? LONG : SHORT,
    raw: named.get("raw"),
    words,
  }
}
