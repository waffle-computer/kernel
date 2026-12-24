/** What can get a name, see `replacing.ts`: a file that a caller writes piece by piece, bytes that are there, and a link. */
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import { OpenFlag, StoreErrno } from "../../../core.ts"
import { failure } from "../files/steps.ts"
import type { Area } from "./area.ts"
import { digestOf } from "./digest.ts"
import { OpenedFile, type OpenedParts } from "./opened.ts"
import type { Candidate } from "./replacing.ts"

const Phase = {
  /** It takes bytes. */
  OPEN: "open",
  /** It has all of them. */
  WHOLE: "whole",
  /** A request is about it. */
  ASKED: "asked",
  /** It has a name, or nobody wants it any more. */
  OVER: "over",
} as const
type Phase = (typeof Phase)[keyof typeof Phase]

const FLAGS = OpenFlag.READ | OpenFlag.WRITE
const wrong = (phase: Phase): VfsErrnoError =>
  new VfsErrnoError(Errno.EINVAL, `Not possible with a stage that is ${phase}`)
const printOf = (mode: number, digest: string): string => `file ${mode} ${digest}`

/** Writes all of it, or fails. */
async function writeAll(file: OpenedFile, bytes: Uint8Array, name: string): Promise<void> {
  const count = await file.write(bytes)
  if (count < bytes.length) throw failure(StoreErrno.NOSPC, name)
}

export class Stage implements Candidate {
  private phase: Phase = Phase.OPEN
  private printed: string | undefined

  private constructor(
    private readonly area: Area,
    private readonly name: string,
    private readonly file: OpenedFile,
    private readonly mode: number,
  ) {}
  static async open(parts: OpenedParts, area: Area, mode: number): Promise<Stage> {
    const { name, handle } = await area.createFile(mode)
    return new Stage(area, name, new OpenedFile(parts, handle, name, FLAGS, false), mode)
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (this.phase !== Phase.OPEN) throw wrong(this.phase)
    await writeAll(this.file, bytes, this.name)
  }
  /** All of it, for one that is whole. */
  async contents(): Promise<Uint8Array<ArrayBuffer>> {
    const { size } = await this.file.stat()
    const bytes = new Uint8Array(size)
    await this.file.read(bytes, 0n)
    return bytes
  }
  async size(): Promise<number> {
    return (await this.file.stat()).size
  }
  finish(): void {
    if (this.phase !== Phase.OPEN) throw wrong(this.phase)
    this.phase = Phase.WHOLE
  }
  /** Uses it for one request, and no other one meanwhile. */
  async during<T>(work: () => Promise<T>): Promise<T> {
    if (this.phase !== Phase.WHOLE) throw wrong(this.phase)
    this.phase = Phase.ASKED
    try {
      return await work()
    } finally {
      if (this.phase === Phase.ASKED) this.phase = Phase.WHOLE
    }
  }
  /** A request that runs decides what becomes of it. */
  mustBeFree(): void {
    if (this.phase === Phase.ASKED) throw wrong(this.phase)
  }
  /** Nobody wants it any more. */
  async close(): Promise<void> {
    if (this.phase === Phase.OVER) return
    this.phase = Phase.OVER
    await this.file.close()
    await this.area.remove(this.name)
  }

  /** Made once, by the first request. After that the file may have its name, and then programs can write to it. */
  async print(): Promise<string> {
    return (this.printed ??= await this.printNow())
  }
  private async printNow(): Promise<string> {
    const { size } = await this.file.stat()
    const piece = async (at: number, length: number): Promise<Uint8Array<ArrayBuffer>> => {
      const bytes = new Uint8Array(length)
      await this.file.read(bytes, BigInt(at))
      return bytes
    }
    return printOf(this.mode, await digestOf(size, piece))
  }
  wait(area: Area): Promise<string> {
    if (area !== this.area) return Promise.reject(failure(StoreErrno.XDEV, this.name))
    return Promise.resolve(this.name)
  }
  /** Whoever has it may try something else. */
  async refused(): Promise<void> {}
  used(): Promise<void> {
    return this.close()
  }
}

/** Something that is made only when it is needed, and taken back when nothing came of it. */
abstract class Made implements Candidate {
  private name: string | undefined
  abstract print(): Promise<string>
  protected abstract make(area: Area): Promise<string>

  async wait(area: Area): Promise<string> {
    return (this.name = await this.make(area))
  }
  async refused(area: Area): Promise<void> {
    if (this.name) await area.remove(this.name)
  }
  async used(): Promise<void> {}
}
export class Contents extends Made {
  constructor(
    private readonly parts: OpenedParts,
    private readonly bytes: Uint8Array<ArrayBuffer>,
    private readonly mode: number,
  ) {
    super()
  }
  async print(): Promise<string> {
    const { bytes, mode } = this
    const piece = async (at: number, length: number) => bytes.subarray(at, at + length)
    return printOf(mode, await digestOf(bytes.length, piece))
  }
  protected async make(area: Area): Promise<string> {
    const { name, handle } = await area.createFile(this.mode)
    const file = new OpenedFile(this.parts, handle, name, FLAGS, false)
    try {
      await writeAll(file, this.bytes, name)
    } catch (error) {
      await area.remove(name)
      throw error
    } finally {
      await file.close()
    }
    return name
  }
}
export class LinkTo extends Made {
  constructor(private readonly target: string) {
    super()
  }
  async print(): Promise<string> {
    return `link ${this.target}`
  }
  protected make(area: Area): Promise<string> {
    return area.createLink(this.target)
  }
}
