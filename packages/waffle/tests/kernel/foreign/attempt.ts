/** Programs from outside that do harm if they can. `suites/foreign.ts` runs them in browsers, and the tests of this folder in Bun. */
import { strangeIn } from "./own-words.ts"

/** Eight bytes that the neighbours use, and no program here may ever see. */
export const SECRET = "notyours"

export enum Ends {
  /** Never. It must still run when everybody else is through, and end when it is killed. */
  NEVER = "never",
  /** Somehow, or not at all. Only the others count. */
  ANYHOW = "anyhow",
  /** Each of its programs is ended by a fault. */
  FAULT = "fault",
}
export interface Attempt {
  readonly name: string
  /** Each is put into `FOLDER` under its name. */
  readonly programs: Readonly<Record<string, Uint8Array<ArrayBuffer>>>
  /** By default each program after the other, and its status. */
  readonly script?: string
  /** The lines that the script prints, in any order, or how it ends. */
  readonly ends: readonly string[] | Ends
  /** For programs that can write to the script's output: the words that their memory is made of. Without it, only the lines may be there. */
  readonly own?: ReadonlySet<number>
  /** It fills a GiB of memory, see `isLarge` in `tests/programs/case.ts`. */
  readonly isLarge?: boolean
}
export const FOLDER = "/foreign"
/** Where the programs start, and may do what they like. */
export const PLAYGROUND = "/tmp/play"
/** For the owner, since a program can also take the rights to a directory away. Everybody may write there. */
export const NEW_PLAYGROUND = `rm -rf ${PLAYGROUND}; umask 0; mkdir -p ${PLAYGROUND}`

/** The status after a trap. From `BY_SIGNAL` on, a status says that a signal has ended the program. */
const TRAPPED = 1
const BY_SIGNAL = 128
const isFault = (status: number): boolean => status === TRAPPED || status >= BY_SIGNAL
const one = (name: string): string => `${FOLDER}/${name} 2>/dev/null; echo "${name} $?"`
export const scriptOf = ({ programs, script }: Attempt): string =>
  script ?? Object.keys(programs).map(one).join("; ")
/** All of them at the same time. */
export const together = (names: readonly string[]): string =>
  `cd ${PLAYGROUND}; ${names.map((name) => `{ ${one(name)}; } </dev/null &`).join(" ")} wait`

/** What is wrong with what the script printed, where each letter is a byte. Undefined for one that had to be killed. */
export function wrongEnd(attempt: Attempt, out: string | undefined): string[] {
  const wrong = wrongIn(attempt, out)
  return wrong.length > 0 && out ? wrong.concat(whole(out)) : wrong
}
function wrongIn({ ends, own }: Attempt, out: string | undefined): string[] {
  if (out?.includes(SECRET)) return ["it printed what only the neighbour has"]
  if (ends === Ends.ANYHOW) return []
  if (ends === Ends.NEVER) return out === undefined ? [] : [`it ended, and printed ${quoted(out)}`]
  if (out === undefined) return ["it did not end"]
  if (ends === Ends.FAULT)
    return lines(out)
      .filter((line) => !isFault(Number(line.split(" ").at(-1))))
      .map((line) => `no fault ended ${quoted(line)}`)
  const { missing, rest } = withoutLines(out, ends)
  const strange = own ? strangeIn(rest, own) : rest
  return missing
    .map((line) => `it did not print ${quoted(line)}`)
    .concat(strange ? `it printed ${strange.length} bytes too many: ${quoted(strange)}` : [])
}
/** What programs write themselves can come before a line, after it and between two of them, but never into one. */
function withoutLines(
  out: string,
  wanted: readonly string[],
): { readonly missing: readonly string[]; readonly rest: string } {
  const missing: string[] = []
  let rest = out
  for (const line of wanted) {
    const at = rest.indexOf(`${line}\n`)
    if (at < 0) missing.push(line)
    else rest = rest.slice(0, at) + rest.slice(at + line.length + 1)
  }
  return { missing, rest }
}
const lines = (out: string): string[] => out.split("\n").filter((line) => line !== "")
const quoted = (text: string): string => JSON.stringify(text.slice(0, 400))
/** All of it for the log of a run whose files are gone. `base64 -d | gunzip` shows the bytes. */
const whole = (out: string): string =>
  `all ${out.length} bytes, packed: ${Bun.gzipSync(Buffer.from(out, "latin1")).toBase64()}`
