import { CASES, CaseId } from "../lib/cases.ts"

export const CaseStatus = { OK: "ok", NA: "na", ERROR: "error" } as const
export type CaseStatus = (typeof CaseStatus)[keyof typeof CaseStatus]

export interface CaseReport {
  readonly status: CaseStatus
  /** Raw milliseconds per timed section, warm-up excluded, before the case divisor. */
  readonly samplesMs: readonly number[]
  readonly warmupMs?: number
  readonly results: readonly string[]
  readonly reason?: string
}

export interface CaseRun {
  readonly ms: number
  readonly result: string
}

export class NotAvailable extends Error {}

/** A way to run `sh b.sh CASE ID` in a guest and watch what it prints. */
export interface GuestAdapter {
  readonly meta: Record<string, unknown>
  /** Boot, run one echo in the guest's shell, and resolve once the host has seen it. */
  boot(): Promise<void>
  /** Install the inputs. Never timed. `note` says how far it got, for a guest that hangs. */
  prepare(note?: (text: string) => void): Promise<void>
  /** Runtimes without a POSIX shell implement cases themselves. */
  runCase?(id: CaseId): Promise<CaseRun>
  /** Start the case. `onText` gets everything printed since the start, on every change. */
  start?(caseId: CaseId, id: number, onText: (text: string) => void): Promise<unknown>
  dispose?(): Promise<void>
}

const PREP_TIMEOUT_MS = 300_000
let nextId = 1

function runScriptCase(guest: GuestAdapter, caseId: CaseId, timeoutMs: number): Promise<CaseRun> {
  const id = nextId++
  return new Promise<CaseRun>((resolve, reject) => {
    let startedAt = -1
    let endedAt = -1
    let status = ""
    let last = ""
    let settled = false
    const settle = (act: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      act()
    }
    const timer = setTimeout(
      () => settle(() => reject(new Error(`timed out after ${timeoutMs} ms; output tail: ${last.slice(-300)}`))),
      timeoutMs,
    )
    const onText = (text: string): void => {
      if (settled) return
      const now = performance.now()
      last = text
      const flat = text.replace(/[\r\n]/g, "")
      const na = new RegExp(`@N${id}:([^@]*)@`).exec(flat)
      if (na) return settle(() => reject(new NotAvailable(na[1])))
      if (startedAt < 0 && flat.includes(`@S${id}@`)) startedAt = now
      const end = endedAt < 0 ? new RegExp(`@E${id}:(\\d+)@`).exec(flat) : null
      if (end) {
        endedAt = now
        status = end[1]!
      }
      const result = new RegExp(`@R${id}:([^@]*)@`).exec(flat)
      if (!result || endedAt < 0) return
      if (status !== "0") return settle(() => reject(new Error(`exit status ${status}; result ${result[1]}`)))
      settle(() => resolve({ ms: endedAt - startedAt, result: result[1]!.trim() }))
    }
    guest.start!(caseId, id, onText).catch((error: unknown) => settle(() => reject(error)))
  })
}

export async function runOne(guest: GuestAdapter, caseId: CaseId, timeoutMs = PREP_TIMEOUT_MS): Promise<CaseRun> {
  if (!guest.runCase) return runScriptCase(guest, caseId, timeoutMs)
  let timer: ReturnType<typeof setTimeout> | undefined
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs)
  })
  try {
    return await Promise.race([guest.runCase(caseId), expiry])
  } finally {
    clearTimeout(timer)
  }
}

export async function runCases(
  guest: GuestAdapter,
  ids: readonly CaseId[],
  samples: number,
  progress: (note: string) => void,
): Promise<Record<string, CaseReport>> {
  const out: Record<string, CaseReport> = {}
  for (const id of ids) {
    const spec = CASES.find((c) => c.id === id)
    const timeoutMs = spec?.timeoutMs ?? PREP_TIMEOUT_MS
    const warmups = spec?.once || !spec ? 0 : 1
    const wanted = spec?.once || !spec ? 1 : samples
    const samplesMs: number[] = []
    const results: string[] = []
    let warmupMs: number | undefined
    try {
      for (let i = 0; i < warmups + wanted; i++) {
        progress(`${id} ${i}`)
        const run = await runOne(guest, id, timeoutMs)
        results.push(run.result)
        if (i < warmups) warmupMs = run.ms
        else samplesMs.push(run.ms)
      }
      out[id] = { status: CaseStatus.OK, samplesMs, warmupMs, results }
    } catch (error) {
      const status = error instanceof NotAvailable ? CaseStatus.NA : CaseStatus.ERROR
      out[id] = { status, samplesMs, warmupMs, results, reason: error instanceof Error ? error.message : String(error) }
      progress(`${id} ${status}: ${out[id].reason}`)
      // A hung guest cannot run the next case either.
      if (status === CaseStatus.ERROR && /timed out|Killed|signal/.test(out[id].reason ?? "")) break
    }
  }
  return out
}
