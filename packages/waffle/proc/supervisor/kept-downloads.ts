import { MAX_SIGNAL_NESTING } from "../../core/control/signal-restart.js"
import type { ExecCaller, ProcessRecord } from "../table.js"

/** What an exec asks for. Another directory makes a relative path another program. */
interface ExecProgram {
  readonly executable: string
  readonly cwd: string
}

/** The search for a program that goes on after its exec was withdrawn. */
interface KeptDownload {
  readonly program: ExecProgram
  release(): void
}

const { isSafeInteger } = Number

/** Names one `exec` call of the guest, which may take several attempts. Threads count their own. */
export function execCall(caller: ExecCaller | undefined, call: unknown): string | undefined {
  return isSafeInteger(call) ? `${caller?.key ?? "main"}/${call}` : undefined
}

function sameProgram(left: ExecProgram, right: ExecProgram): boolean {
  if (left.executable !== right.executable) return false
  return left.executable.startsWith("/") || left.cwd === right.cwd
}

/**
 * The downloads of one process that its withdrawn execs left running. Each belongs to the call that
 * asked for it, because a signal handler can call exec while the call it interrupted still waits. A
 * call lets go of its download when it returns, also when its handler leaves by an exception.
 */
export class KeptDownloads {
  private readonly downloads = new Map<string, KeptDownload>()

  /**
   * `call` asks again. A handler may have changed what it asks for, and then nobody wants the old
   * program any more.
   */
  attempt(call: string, program: ExecProgram): void {
    const kept = this.downloads.get(call)
    if (kept && !sameProgram(kept.program, program)) this.release(call)
  }

  /**
   * Keep the search of `call` running, if `keepDownload` can. It returns what ends that search. A
   * download from an earlier attempt covers this one.
   */
  keep(call: string, program: ExecProgram, keepDownload: () => (() => void) | undefined): void {
    // Handlers nest only so deep. A guest that never lets go must not collect downloads here.
    if (this.downloads.has(call) || this.downloads.size > MAX_SIGNAL_NESTING) return
    const release = keepDownload()
    if (release) this.downloads.set(call, { program, release })
  }

  /**
   * The search for the program of `call` has ended. The file can arrive before the page is done with
   * the download, for example while it installs more files, so the download ends by itself.
   */
  settle(call: string): void {
    this.downloads.delete(call)
  }

  /** `call` returned, so it no longer waits for its program. */
  release(call: string): void {
    const kept = this.downloads.get(call)
    this.downloads.delete(call)
    kept?.release()
  }

  /** No call of the process returns any more. `committed` is the program that replaces it, if any. */
  releaseAll(committed?: ExecProgram): void {
    const ended = Array.from(this.downloads.values())
    this.downloads.clear()
    for (const kept of ended)
      if (!committed || !sameProgram(kept.program, committed)) kept.release()
  }
}

export function releaseKeptDownloads(record: ProcessRecord, committed?: ExecProgram): void {
  record.keptDownloads?.releaseAll(committed)
}
