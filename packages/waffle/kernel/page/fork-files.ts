/**
 * The files that programs need when they fork. The build has made copies of functions for its programs, in which forked
 * processes go on. For any other program a Worker makes them with a tool, which is a file too. Few programs fork, so the page
 * loads each file when somebody needs it, once for all Workers. A `fork` waits for it. So whatever becomes of the request,
 * there is an answer, and after a failure the next one who asks makes a new one.
 */
import {
  compileDriver as compileFile,
  type DriverFile as LoadedFile,
  DownloadTimeout,
} from "../../interrupt/compile-driver.ts"
import { checkCompanionDriver } from "../../interrupt/wafflify.ts"
import { RuntimeFileError, RuntimeFileFailure } from "../../core/control/runtime-file-error.ts"
import { outOfMemory } from "../../proc/start-failure.ts"
import { EIO, ENOMEM } from "../abi/wire.ts"
import type {
  CopiesFile,
  ForkFileAnswer,
  ForkFileReply,
  ForkFileRequest,
} from "../worker/fork-files.ts"
import { buildOf } from "../worker/packed.ts"

/** For the whole file, and also for a second request. A connection can die without a word. */
const LIMIT_MS = 45_000
const NO_FILE: ForkFileAnswer = { errno: EIO }

export interface ForkFilesOptions {
  /** Where the tool is. Read only when it is needed, because a test makes a system where there is no page. */
  readonly tool: () => URL
  /** Hears once why a file can't be used, before any `fork` fails or takes longer because of that. */
  readonly onError: (error: unknown) => void
  readonly limitMs?: number | undefined
}
export class ForkFiles {
  private readonly tool: SharedFile
  /** By the number of the program. */
  private readonly addresses = new Map<number, readonly string[]>()
  /** Those that somebody has asked for, by the number of the program and that of the file. */
  private readonly copies = new Map<string, SharedFile>()
  constructor(private readonly options: ForkFilesOptions) {
    this.tool = new SharedFile(options, async (signal, bypassCache) => {
      const file = await compileFile(options.tool(), { signal, bypassCache })
      checkCompanionDriver(file)
      return file
    })
  }

  /** Where the files of copies are that the build has made together with this program. */
  place(program: number, addresses: readonly string[]): void {
    this.addresses.set(program, addresses)
  }
  /** What a Worker says about its requests. */
  hear(worker: Worker, { forkFile: number, copies, isOver }: ForkFileRequest): void {
    if (isOver) return this.leave((other) => other.worker === worker && other.number === number)
    const asker = { worker, number }
    const file = copies ? this.fileOf(copies) : this.tool
    if (file) file.ask(asker)
    else tell(asker, NO_FILE)
  }
  /** This Worker has ended. */
  forget(worker: Worker): void {
    this.leave((asker) => asker.worker === worker)
  }
  private leave(isGone: IsGone): void {
    this.tool.leave(isGone)
    for (const file of this.copies.values()) file.leave(isGone)
  }
  /** Undefined when nobody has said where it is. */
  private fileOf({ program, file, build }: CopiesFile): SharedFile | undefined {
    const addresses = this.addresses.get(program)
    if (!addresses) return undefined
    const key = `${program}/${file}`
    const known = this.copies.get(key)
    if (known) return known
    const made = new SharedFile(this.options, (signal, bypassCache) =>
      // The address may be another one by the next try.
      loadCopies(this.addresses.get(program)?.[file], build, signal, bypassCache),
    )
    this.copies.set(key, made)
    return made
  }
}

/**
 * The build is in the address, so a cache keeps the files of two builds apart. It can still have a wrong answer, from a
 * server that didn't have the right file yet. So a second try goes past the cache.
 */
async function loadCopies(
  address: string | undefined,
  build: string,
  signal: AbortSignal,
  bypassCache: boolean,
): Promise<LoadedFile> {
  if (address === undefined)
    throw new RangeError("a program has more files of copies for fork than its receipt names")
  const url = new URL(address)
  if (/^https?:$/.test(url.protocol)) url.searchParams.set("build", build)
  const load = async (pastCache: boolean): Promise<LoadedFile> => {
    const file = await compileFile(url, { signal, bypassCache: pastCache })
    if (buildOf(file.module) === build) return file
    const { status } = file
    const cause = new Error("it is from another build of the program")
    throw new RuntimeFileError(url, RuntimeFileFailure.INVALID, { status, cause })
  }
  if (bypassCache) return load(true)
  return load(false).catch((error: unknown) => {
    if (signal.aborted || outOfMemory(error)) throw error
    return load(true)
  })
}

/** Somebody who waits: a Worker, with one of its requests. */
interface Asker {
  readonly worker: Worker
  readonly number: number
}
type IsGone = (asker: Asker) => boolean
type LoadFile = (signal: AbortSignal, bypassCache: boolean) => Promise<LoadedFile>
const tell = ({ worker, number }: Asker, answer: ForkFileAnswer): void =>
  worker.postMessage({ forkFile: number, answer } satisfies ForkFileReply)

/** One request for all who wait for a file. */
class SharedFile {
  private waiting: readonly Asker[] = []
  private loading: AbortController | undefined
  private file: LoadedFile | undefined
  /** The browser may have kept an answer that was wrong. */
  private bypassCache = false
  constructor(
    private readonly options: Pick<ForkFilesOptions, "onError" | "limitMs">,
    private readonly loadFile: LoadFile,
  ) {}

  ask(asker: Asker): void {
    this.waiting = this.waiting.concat(asker)
    if (this.file) return this.give(this.file)
    if (!this.loading) void this.load()
  }
  /** Some don't wait any more. What nobody waits for is given up, and that is no failure. */
  leave(isGone: IsGone): void {
    if (!this.waiting.some(isGone)) return
    this.waiting = this.waiting.filter((asker) => !isGone(asker))
    if (this.waiting.length > 0) return
    this.loading?.abort()
    this.loading = undefined
  }
  private async load(): Promise<void> {
    const loading = new AbortController()
    this.loading = loading
    const { limitMs = LIMIT_MS } = this.options
    const timer = setTimeout(() => loading.abort(new DownloadTimeout(limitMs)), limitMs)
    try {
      const file = await this.loadFile(loading.signal, this.bypassCache)
      this.file = file
      this.give(file)
    } catch (error) {
      if (this.loading === loading) this.failed(error)
    } finally {
      clearTimeout(timer)
      if (this.loading === loading) this.loading = undefined
    }
  }
  private failed(error: unknown): void {
    this.bypassCache = true
    this.loading = undefined
    const isMemory = outOfMemory(error)
    try {
      if (!isMemory) this.options.onError(error)
    } finally {
      this.answer(isMemory ? { errno: ENOMEM } : NO_FILE)
    }
  }
  private give({ module, url, status }: LoadedFile): void {
    this.answer({ module, url: url.href, status })
  }
  /** To all who wait. */
  private answer(answer: ForkFileAnswer): void {
    const all = this.waiting
    this.waiting = []
    for (const asker of all) tell(asker, answer)
  }
}
