import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type loadWafflifyCompanion,
  WafflifyMemoryError,
} from "../packages/waffle/interrupt/wafflify.ts"

export const Outcome = { ACCEPTED: "accepted", REFUSED: "refused", TRAPPED: "trapped" } as const
export type Outcome = (typeof Outcome)[keyof typeof Outcome]

/** Where a program came from and what was done to it. Each kind is counted on its own. */
export const Kind = {
  FIXTURE: "fixture",
  RECORDED: "recorded",
  RELEASED: "released",
  CUT: "cut short",
  CHANGED: "changed bytes",
} as const
export type Kind = (typeof Kind)[keyof typeof Kind]

export type Synthesize = Awaited<ReturnType<typeof loadWafflifyCompanion>>

const SEED = 0x9e3779b9
/** The native tool checks companions in batches, so they don't fill the disk. */
const BATCH_BYTES = 32 * 1024 * 1024
const BATCH_FILES = 512

function build(synthesize: Synthesize, program: Uint8Array) {
  try {
    return { outcome: Outcome.ACCEPTED, companion: synthesize(program).bytes }
  } catch (error) {
    if (error instanceof WebAssembly.CompileError) return { outcome: Outcome.REFUSED }
    if (error instanceof WebAssembly.RuntimeError || error instanceof WafflifyMemoryError)
      return { outcome: Outcome.TRAPPED }
    throw error
  }
}

/**
 * Checks each companion the page's build returns in two ways. The build that checks its own output
 * has to return the same bytes, and the native tool has to accept them. The tool runs `wasmparser`
 * on the bytes alone, so it also finds a fault in the code that both builds share.
 */
export class CompanionCheck {
  private readonly counts = new Map<Kind, Record<Outcome, number>>()
  private batch: { readonly name: string; readonly companion: Uint8Array }[] = []
  private batchBytes = 0

  constructor(
    private readonly page: Synthesize,
    private readonly checked: Synthesize,
    private readonly executable: string,
  ) {}

  /** Refusal messages may differ: only the preparation build names every proposal. */
  compare(kind: Kind, name: string, program: Uint8Array): Outcome {
    const wanted = build(this.checked, program)
    const got = build(this.page, program)
    const agree = Bun.deepEquals(got, wanted)
    assert.ok(agree, `${name}: ${got.outcome} for a page, ${wanted.outcome} with the full check`)
    if (got.companion) this.add(name, got.companion)
    this.count(kind)[got.outcome]++
    return got.outcome
  }

  /** Each case gives one byte of the program, as it was given, another value. */
  compareChanged(name: string, program: Uint8Array, count: number, from = SEED): void {
    assert.ok(program.length > 0, `${name} is empty, so no byte of it can change`)
    let seed = from
    const next = () => (seed = (Math.imul(seed ^ (seed >>> 15), 0x85ebca6b) + 0x6d2b79f5) >>> 0)
    for (let change = 0; change < count; change++) {
      const copy = new Uint8Array(program)
      const at = next() % copy.length
      // Bytes wrap at 256, so adding between 1 and 255 always gives another value.
      copy[at]! += 1 + (next() % 255)
      this.compare(Kind.CHANGED, `${name} with byte ${at} set to ${copy[at]}`, copy)
    }
  }

  /** Checks the companions still waiting, and returns how many programs of each kind there were. */
  finish(): Partial<Record<Kind, Record<Outcome, number>>> {
    this.validate()
    return Object.fromEntries(this.counts)
  }

  private count(kind: Kind): Record<Outcome, number> {
    const counts = this.counts.get(kind) ?? { accepted: 0, refused: 0, trapped: 0 }
    this.counts.set(kind, counts)
    return counts
  }

  private add(name: string, companion: Uint8Array): void {
    this.batch.push({ name, companion })
    this.batchBytes += companion.byteLength
    if (this.batchBytes >= BATCH_BYTES || this.batch.length >= BATCH_FILES) this.validate()
  }

  private validate(): void {
    if (this.batch.length === 0) return
    const directory = mkdtempSync(join(tmpdir(), "wafflify-companions-"))
    try {
      // The tool names the file it refuses, so the file carries the name of the case.
      const files = this.batch.map(({ name, companion }, index) => {
        const file = `${index}-${name.replaceAll(/[^\w.]+/g, "-")}.companion.wasm`
        writeFileSync(join(directory, file), companion)
        return file
      })
      const output = execFileSync(this.executable, ["validate", "--json"].concat(files), {
        cwd: directory,
        encoding: "utf8",
      })
      assert.deepEqual(JSON.parse(output), { valid: files.length })
    } finally {
      rmSync(directory, { recursive: true, force: true })
      this.batch = []
      this.batchBytes = 0
    }
  }
}

/** Compares recorded programs as they are. At least `minimum` of them have to get a companion. */
export function compareRecorded(
  check: CompanionCheck,
  programs: readonly { readonly name: string; readonly program: Uint8Array }[],
  minimum: number,
): void {
  const outcomes = programs.map(({ name, program }) => check.compare(Kind.RECORDED, name, program))
  const accepted = outcomes.filter((outcome) => outcome === Outcome.ACCEPTED)
  assert.ok(
    accepted.length >= minimum,
    `only ${accepted.length} of ${programs.length} recorded programs have a companion, not ${minimum}`,
  )
}

/** The programs in a directory. Their names are their hashes, so no two are the same. */
export function readPrograms(directory: string) {
  return readdirSync(directory)
    .toSorted()
    .map((name) => ({ name, program: new Uint8Array(readFileSync(join(directory, name))) }))
}
