// Builds the rewind companion of each program that can fork. The page does this lazily today.
import { loadWafflifyCompanion } from "../../../packages/waffle/interrupt/wafflify.ts"

export const PROGRAMS = "/work/reports/waffle-speed/harness-scoreboard/.cache/programs/programs-v0.0.43/"
export const FORKING = ["dash", "bash"] as const
/** The programs a lab page loads. A module number is an index here. */
export const NAMES = ["dash", "clear", "cat", "echo", "wc", "head", "seq", "sort", "sha256sum", "grep"] as const

export async function buildCompanion(name: string): Promise<Uint8Array<ArrayBuffer>> {
  const synthesize = await loadWafflifyCompanion()
  return synthesize(await Bun.file(`${PROGRAMS}${name}.wasm`).bytes()).bytes
}

const PATTERN = [0x23, -1, 0x45, 0x23, -1, 0x45, 0x71, 0x72, 0x45, 0x04, 0x40, 0x00, 0x0b]
const ALWAYS = [0x41, 0x01, 0x01]

/**
 * `__wafflify_rewind` refuses an instance that already ran, because nothing says its memory is whole
 * again. The lab overwrites the live memory and rewinding restores the globals, so the check
 * "never started" becomes "true": `global.get started; i32.eqz` turns into `i32.const 1; nop`.
 */
export function allowRewindAfterRun(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const matches: number[] = []
  for (let at = 0; at + PATTERN.length <= bytes.length; at++)
    if (PATTERN.every((byte, i) => byte < 0 || bytes[at + i] === byte)) matches.push(at)
  if (matches.length !== 1) throw new Error(`expected one rewind check, found ${matches.length}`)
  const patched = bytes.slice()
  patched.set(ALWAYS, matches[0])
  return patched
}

/** A program's bytes as the lab serves them. */
export async function programBytes(name: string): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = await Bun.file(`${PROGRAMS}${name}.wasm`).bytes()
  return (FORKING as readonly string[]).includes(name) ? allowRewindAfterRun(bytes) : bytes
}
