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
} from "../../../interrupt/compile-driver.ts"
import type { PreparedIdentity } from "../../../core/wasi/prepared-receipt.ts"
import { checkCompanionDriver } from "../../../interrupt/wafflify.ts"
import { outOfMemory } from "../../../proc/start-failure.ts"
import { EIO, ENOMEM } from "../../abi/wire.ts"
import { cut } from "../../late/pending.ts"
import type {
  CopiesFile,
  ForkFileAnswer,
  ForkFileReply,
  ForkFileRequest,
} from "../../worker/fork-files.ts"
import { unlessAborted } from "../../late/aborts.ts"

/** For the whole file, and also for a second request. A connection can die without a word. */
const LIMIT_MS = 45_000
const NO_FILE: ForkFileAnswer = { errno: EIO }

export interface ForkFilesOptions {
  /** Where the tool is. */
  readonly tool: () => string
  /** The bytes of a program that the system image doesn't have. Undefined when its forks don't need them any more. */
  readonly programBytes: (program: number, signal: AbortSignal) => Promise<Uint8Array | undefined>
  /**
   * Hears once why a file can't be used, before any `fork` fails or takes longer because of that. Also hears when a Worker
   * can't be sent any answer, because then its `fork` waits for ever.
   */
  readonly onError: (error: unknown) => void
  readonly limitMs?: number | undefined
}
export class ForkFiles {
  private readonly tool: SharedFile
  /** By the number of the program. */
  private readonly addresses = new Map<number, readonly string[]>()
  /** Those that somebody has asked for, by the number of the program and that of the file. */
  private readonly copies = new Map<string, SharedFile>()
  /** The programs themselves, by their numbers. */
  private readonly bytes = new Map<number, SharedFile>()
  constructor(private readonly options: ForkFilesOptions) {
    this.tool = new SharedFile(options, async (signal, bypassCache) => {
      const file = await compileFile(new URL(options.tool()), { signal, bypassCache })
      checkCompanionDriver(file)
      return moduleIn(file)
    })
  }

  /**
   * Where the files of copies are that the build has made together with this program. Two packages can have the same one, each
   * with files of its own. Then the first addresses stay, so nobody who comes later says what the page asks for.
   */
  place(program: number, addresses: readonly string[]): void {
    if (!this.addresses.has(program)) this.addresses.set(program, addresses)
  }
  /** What a Worker says about its requests. */
  hear(worker: Worker, request: ForkFileRequest): void {
    const { forkFile: number, isOver } = request
    if (isOver) return this.leave((other) => other.worker === worker && other.number === number)
    const asker = { worker, number }
    const file = this.wantedBy(request)
    if (file) file.ask(asker)
    else tellAll([asker], NO_FILE, this.options.onError)
  }
  /** This Worker has ended. */
  forget(worker: Worker): void {
    this.leave((asker) => asker.worker === worker)
  }
  private leave(isGone: IsGone): void {
    this.tool.leave(isGone)
    for (const file of this.copies.values()) file.leave(isGone)
    for (const file of this.bytes.values()) file.leave(isGone)
  }
  private wantedBy({ copies, bytesOf }: ForkFileRequest): SharedFile | undefined {
    if (bytesOf !== undefined) return this.bytesFor(bytesOf)
    return copies ? this.fileOf(copies) : this.tool
  }
  private bytesFor(program: number): SharedFile {
    const known = this.bytes.get(program)
    if (known) return known
    const load = async (signal: AbortSignal): Promise<ForkFileAnswer> => {
      const wanted = this.options.programBytes(program, signal).catch(notMemory)
      const bytes = await unlessAborted(wanted, signal)
      return bytes ? { bytes: cut(bytes) } : NO_FILE
    }
    const made = new SharedFile(this.options, load, false)
    this.bytes.set(program, made)
    return made
  }
  /** Undefined when nobody has said where it is. */
  private fileOf({ program, file, content }: CopiesFile): SharedFile | undefined {
    const addresses = this.addresses.get(program)
    if (!addresses) return undefined
    const key = `${program}/${file}`
    const known = this.copies.get(key)
    if (known) return known
    const made = new SharedFile(this.options, (signal, bypassCache) =>
      loadCopies(addresses[file], content, signal, bypassCache).then(moduleIn),
    )
    this.copies.set(key, made)
    return made
  }
}

/**
 * The hash is in the address, so a cache keeps the files of two builds apart. It can still have a wrong answer, from a
 * server that didn't have the right file yet. So a second try goes past the cache.
 */
async function loadCopies(
  address: string | undefined,
  content: PreparedIdentity,
  signal: AbortSignal,
  bypassCache: boolean,
): Promise<LoadedFile> {
  if (address === undefined)
    throw new Error("a program has more files of copies for fork than its receipt names")
  const url = new URL(address)
  if (/^https?:$/.test(url.protocol)) url.searchParams.set("sha256", content.sha256)
  const load = (pastCache: boolean): Promise<LoadedFile> =>
    compileFile(url, { signal, bypassCache: pastCache, content })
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
type Found = Exclude<ForkFileAnswer, { errno: number }>
type LoadFile = (signal: AbortSignal, bypassCache: boolean) => Promise<ForkFileAnswer>
const moduleIn = ({ module, url, status }: LoadedFile): Found => ({ module, url: url.href, status })
function tell({ worker, number }: Asker, answer: ForkFileAnswer): void {
  const send = (what: ForkFileAnswer): void =>
    worker.postMessage({ forkFile: number, answer: what } satisfies ForkFileReply)
  try {
    send(answer)
  } catch {
    // There is no memory for the module on its way.
    send({ errno: ENOMEM })
  }
}
/** One whose Worker can't be sent even that there is no memory doesn't keep the others from their answers. */
function tellAll(
  askers: readonly Asker[],
  answer: ForkFileAnswer,
  onError: (error: unknown) => void,
): void {
  let failure: { readonly cause: unknown } | undefined
  for (const asker of askers) {
    try {
      tell(asker, answer)
    } catch (cause) {
      failure ??= { cause }
    }
  }
  if (failure) onError(new Error("A fork can't go on, because its Worker can't be told", failure))
}

/** A package or a limit on downloads can fail with a `RangeError` too. That is for `onError`, and no lack of memory. */
function notMemory(error: unknown): never {
  throw error instanceof RangeError ? new Error(error.message, { cause: error }) : error
}

/** One request for all who wait for a file. */
class SharedFile {
  private waiting: readonly Asker[] = []
  private loading: AbortController | undefined
  private file: ForkFileAnswer | undefined
  /** The browser may have kept an answer that was wrong. */
  private bypassCache = false
  constructor(
    private readonly options: Pick<ForkFilesOptions, "onError" | "limitMs">,
    private readonly loadFile: LoadFile,
    /** Whether whoever comes later gets it at once. */
    private readonly keepsIt = true,
  ) {}

  ask(asker: Asker): void {
    this.waiting = this.waiting.concat(asker)
    if (this.file) return this.answer(this.file)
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
      if (this.keepsIt) this.file = file
      this.answer(file)
    } catch (error) {
      if (this.loading === loading) this.failed(error)
    } finally {
      clearTimeout(timer)
      if (this.loading === loading) this.loading = undefined
    }
  }
  private failed(error: unknown): void {
    this.loading = undefined
    const isMemory = outOfMemory(error)
    // Without memory the answer was right. Whoever asks again soon should not have to load it again.
    if (!isMemory) this.bypassCache = true
    try {
      if (!isMemory) this.options.onError(error)
    } finally {
      this.answer(isMemory ? { errno: ENOMEM } : NO_FILE)
    }
  }
  /** To all who wait. */
  private answer(answer: ForkFileAnswer): void {
    const all = this.waiting
    this.waiting = []
    tellAll(all, answer, this.options.onError)
  }
}
