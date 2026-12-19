import { MAX_SIGNAL_NESTING } from "../../core/control/signal-restart.js"
import type { ExecCaller, ProcessRecord } from "../table.js"

/** What an exec asks for. Another directory makes a relative path another program. */
interface ExecProgram {
  readonly executable: string
  readonly cwd: string
}

/** One exec's search for its program, which can go on after the exec was withdrawn. */
interface ProgramSearch {
  readonly request: ExecProgram
  /** False if the search has already ended. */
  keepDownload(): boolean
  /** Ends a search that was kept. */
  releaseDownload(): void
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
  private readonly downloads = new Map<string, ProgramSearch>()

  /**
   * `call` asks again. A handler may have changed what it asks for, and then nobody wants the old
   * program any more.
   */
  attempt(call: string, program: ExecProgram): void {
    const kept = this.downloads.get(call)
    if (kept && !sameProgram(kept.request, program)) this.release(call)
  }

  /**
   * Keep the search of `call` running, unless it has ended. A download from an earlier attempt covers
   * this one.
   */
  keep(call: string, search: ProgramSearch): void {
    // Handlers nest only so deep. A guest that never lets go must not collect downloads here.
    if (this.downloads.has(call) || this.downloads.size > MAX_SIGNAL_NESTING) return
    if (search.keepDownload()) this.downloads.set(call, search)
  }

  /**
   * `call` found its program. The file can arrive before the page is done with the download, for
   * example while it installs more files, so the download ends by itself.
   */
  found(call: string): void {
    this.downloads.delete(call)
  }

  /**
   * A search that was kept for `call` has ended. The call may have found its program since, asked for
   * another one and kept the download of that one, which must stay within its reach.
   */
  ended(call: string, search: ProgramSearch): void {
    if (this.downloads.get(call) === search) this.downloads.delete(call)
  }

  /** `call` returned, so it no longer waits for its program. */
  release(call: string): void {
    const kept = this.downloads.get(call)
    this.downloads.delete(call)
    kept?.releaseDownload()
  }

  /** No call of the process returns any more. `committed` is the program that replaces it, if any. */
  releaseAll(committed?: ExecProgram): void {
    const ended = Array.from(this.downloads.values())
    this.downloads.clear()
    for (const kept of ended)
      if (!committed || !sameProgram(kept.request, committed)) kept.releaseDownload()
  }
}

export function releaseKeptDownloads(record: ProcessRecord, committed?: ExecProgram): void {
  record.keptDownloads?.releaseAll(committed)
}
