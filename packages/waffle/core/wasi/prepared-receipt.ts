// Runtime options and executable admission share one parser. It has no process or compiler dependencies.
import { InterruptProfile, type InterruptRewriteProfile } from "../interrupt-profile.js"

export const CONTINUATION_PROFILE = "continuation"

/** `[output, source, count]`: `count` consecutive output functions from `output` come from the
 * source functions from `source`, by absolute function index. */
export type FunctionRun = readonly [output: number, source: number, count: number]

/** Revision of the tool's output this runtime loads (`wafflify::REVISION`). */
export const WAFFLIFY_REVISION = 8

/** Size and SHA-256 of a module's bytes. */
export interface PreparedIdentity {
  readonly bytes: number
  readonly sha256: string
}

/** What `wafflify process --receipt` writes beside a prepared module. */
export interface PreparedReceipt {
  readonly revision: number
  readonly source: PreparedIdentity
  readonly output: PreparedIdentity
  readonly profile: InterruptRewriteProfile
  readonly fork: typeof CONTINUATION_PROFILE | null
  /** Where each output function came from: the source's definitions and their rewind copies,
   * sorted by output index. */
  readonly functions: readonly FunctionRun[]
  /** Where the files are that the build has made for the program's `fork`, first the usual one. Absolute addresses, which
   * the generated module makes when it runs. Without them the page makes such copies itself, which takes longer. */
  readonly copies?: readonly string[]
}

const SHA256_HEX = /^[a-f0-9]{64}$/
const RECEIPT_KEYS = ["fork", "functions", "output", "profile", "revision", "source"] as const
const IDENTITY_KEYS = ["bytes", "sha256"] as const

function refuse(reason: string): never {
  throw new TypeError(`Invalid prepared program receipt: ${reason}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isIndex(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 0xffff_ffff
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], what: string) {
  const own = Object.keys(value).toSorted()
  if (own.length !== keys.length || own.some((key, index) => key !== keys[index]))
    refuse(`${what} must have exactly ${keys.join(", ")}`)
}

function identity(value: unknown, what: string): PreparedIdentity {
  if (!isRecord(value)) return refuse(`${what} must be an object`)
  exactKeys(value, IDENTITY_KEYS, what)
  const { bytes, sha256 } = value
  if (!isIndex(bytes)) refuse(`${what}.bytes must be a byte count`)
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256))
    refuse(`${what}.sha256 must be a lowercase SHA-256`)
  return Object.freeze({ bytes, sha256 })
}

function profile(value: unknown): InterruptRewriteProfile {
  if (value === InterruptProfile.Ordinary || value === InterruptProfile.Supervised) return value
  return refuse(`unknown profile ${String(value)}`)
}

function functionRuns(value: unknown): readonly FunctionRun[] {
  if (!Array.isArray(value)) return refuse("functions must be an array of runs")
  let end = 0
  return Object.freeze(
    Array.from(value, (run: unknown): FunctionRun => {
      if (!Array.isArray(run) || run.length !== 3)
        refuse("each function run must be [output, source, count]")
      const output: unknown = run[0]
      const source: unknown = run[1]
      const count: unknown = run[2]
      if (!isIndex(output) || !isIndex(source) || !isIndex(count))
        refuse("each function run must be [output, source, count]")
      if (count === 0 || output < end) refuse("function runs must be nonempty and sorted")
      end = output + count
      if (!isIndex(end) || !isIndex(source + count)) refuse("a function run is out of range")
      return Object.freeze([output, source, count] as const)
    }),
  )
}

/** Checks the addresses that come with a receipt. */
export function readCopies(value: unknown): readonly string[] {
  if (!Array.isArray(value)) refuse("copies must be an array of absolute addresses")
  return Object.freeze(Array.from(value, address))
}
function address(value: unknown): string {
  if (typeof value !== "string" || !URL.canParse(value))
    refuse("copies must be an array of absolute addresses")
  return value
}

/** Checks a receipt's shape. A receipt from another tool revision is refused, naming the
 * rebuild: processed bytes cannot be processed again. */
export function readPreparedReceipt(value: unknown): PreparedReceipt {
  if (!isRecord(value)) return refuse("it must be an object")
  const { copies, ...described } = value
  exactKeys(described, RECEIPT_KEYS, "the receipt")
  const { revision, source, output, profile: named, fork, functions } = described
  if (revision !== WAFFLIFY_REVISION) {
    throw new TypeError(
      `Prepared program is from wafflify revision ${String(revision)}; this runtime loads ` +
        `revision ${WAFFLIFY_REVISION}. Rebuild the program package for this runtime.`,
    )
  }
  if (fork !== null && fork !== CONTINUATION_PROFILE)
    refuse(`unknown fork profile ${typeof fork === "string" ? fork : typeof fork}`)
  return Object.freeze({
    revision: WAFFLIFY_REVISION,
    source: identity(source, "source"),
    output: identity(output, "output"),
    profile: profile(named),
    fork,
    functions: functionRuns(functions),
    ...(copies === undefined ? undefined : { copies: readCopies(copies) }),
  })
}
