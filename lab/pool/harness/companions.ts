// Builds the rewind companion of each program that can fork. The page does this lazily today.
import { loadWafflifyCompanion } from "../../../packages/waffle/interrupt/wafflify.ts"

export const PROGRAMS = "/work/reports/waffle-speed/harness-scoreboard/.cache/programs/programs-v0.0.43/"

export async function buildCompanion(name: string): Promise<Uint8Array<ArrayBuffer>> {
  const synthesize = await loadWafflifyCompanion()
  return synthesize(await Bun.file(`${PROGRAMS}${name}.wasm`).bytes()).bytes
}

/** A program's bytes, exactly as released. */
export const programBytes = (name: string): Promise<Uint8Array<ArrayBuffer>> => Bun.file(`${PROGRAMS}${name}.wasm`).bytes()
