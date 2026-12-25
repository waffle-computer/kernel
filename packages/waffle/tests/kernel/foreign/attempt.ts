/** Programs from outside that do harm if they can. `suites/foreign.ts` runs them in browsers, and the tests of this folder in Bun. */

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

/** What is wrong with what the script printed. Undefined for one that had to be killed. */
export function wrongEnd({ ends }: Attempt, out: string | undefined): string[] {
  if (ends === Ends.ANYHOW) return []
  if (ends === Ends.NEVER) return out === undefined ? [] : [`it ended, and printed ${quoted(out)}`]
  if (out === undefined) return ["it did not end"]
  if (ends === Ends.FAULT)
    return lines(out)
      .filter((line) => !isFault(Number(line.split(" ").at(-1))))
      .map((line) => `no fault ended ${quoted(line)}`)
  const isRight = lines(out).join("\n") === ends.toSorted().join("\n")
  return isRight ? [] : [`it printed ${quoted(out)}, not ${quoted(ends.join("\n"))}`]
}
const lines = (out: string): string[] =>
  out
    .split("\n")
    .filter((line) => line !== "")
    .toSorted()
const quoted = (text: string): string => JSON.stringify(text.slice(0, 400))
