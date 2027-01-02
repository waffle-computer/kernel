/** What the files of a listener stand on: descriptors that a test holds up, and the page's real reader of pixels. */
import type { PixelFile } from "../../../../../kernel/page/api/pixels/copy.ts"
import { PixelReads } from "../../../../../kernel/page/api/pixels/handles.ts"
import { Ending } from "../../../../../kernel/page/own/ending.ts"
import { KernelError } from "../../../../../kernel/tables/kernel-error.ts"
import {
  type Adopted,
  ListenerFiles,
  type LoadPixels,
  type Pinned,
  type Transfers,
} from "../../../../../kernel/page/own/network/service/files.ts"
import type { SocketPlace } from "../../../../../kernel/page/own/network/socket-file.ts"
import type { TransferPipe } from "../../../../../kernel/page/types/network.ts"
import { EBADF, ECANCELED } from "../../../../../core/control/errno.ts"
import { FileParts, pattern } from "../../api/pixels/files.ts"

/** The page's reader, which all listeners share. */
export function reader() {
  const ending = new Ending()
  const pixels = new PixelReads(ending, () => Promise.reject(new Error("nobody opens a path here")))
  const nothing = (): void => {}
  const end = (): Promise<void> => ending.end({ kill: nothing, save: nothing, leave: nothing })
  return { pixels, end, signal: ending.signal }
}

export const USER = { uid: 1000, gid: 1001 }
/** Where the socket of the service is. The user of its files comes from there too. */
const SOCKET: SocketPlace = { directory: 99, name: "service", ...USER }

/** The descriptors of one listener. What it is asked for takes as long as `gate`, and an aborted signal ends that. */
export class Descriptors implements Transfers<PixelFile> {
  gate: Promise<unknown> = Promise.resolve()
  /** A duplicate that comes although nobody wants it any more. */
  isDeaf = false
  readonly made: FileParts[] = []
  readonly asked: unknown[] = []
  readonly pins = new Map<string, number>()
  readonly ids = new Set<string>()
  /** Descriptors that came too late. */
  readonly closed: number[] = []
  hasEnded = false
  private last = 0

  async openFile(place: SocketPlace): Promise<string> {
    this.asked.push(place)
    await this.gate
    return this.id()
  }
  async createMemfd(bytes: Uint8Array, name: Uint8Array): Promise<string> {
    this.asked.push([bytes, name])
    await this.gate
    return this.id()
  }
  async createPipe(): Promise<TransferPipe> {
    await this.gate
    return { read: this.id(), write: this.id() }
  }
  async readPipe(id: string, most: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    this.mustHave(id)
    await this.wait(signal)
    return pattern().slice(0, most)
  }
  async writePipe(id: string, bytes: Uint8Array, signal: AbortSignal): Promise<number> {
    this.mustHave(id)
    this.asked.push(bytes)
    await this.wait(signal)
    return bytes.length
  }
  async readAt(id: string, offset: bigint, length: number): Promise<Uint8Array<ArrayBuffer>> {
    this.mustHave(id)
    return pattern().slice(Number(offset), Number(offset) + length)
  }
  pin(id: string): Pinned<PixelFile> {
    this.mustHave(id)
    this.pins.set(id, (this.pins.get(id) ?? 0) + 1)
    return {
      descriptor: Number(id),
      duplicate: (signal) => this.duplicate(signal),
      unpin: () => this.pins.set(id, this.pins.get(id)! - 1),
    }
  }
  async release(id: string): Promise<void> {
    this.mustHave(id)
    this.ids.delete(id)
  }
  /** A number below zero stands for a socket, which can't have an ID. */
  adopt(numbers: readonly number[]): Adopted {
    if (this.hasEnded) {
      this.closed.push(...numbers)
      throw new KernelError(ECANCELED, "too late")
    }
    const files = numbers.filter((number) => number >= 0)
    const handles = files.map(() => ({ id: this.id(), readable: true, pipe: false }))
    return { handles, isTruncated: files.length < numbers.length }
  }
  async end(): Promise<void> {
    this.hasEnded = true
    this.ids.clear()
  }

  private async duplicate(signal: AbortSignal): Promise<PixelFile> {
    if (this.isDeaf) await this.gate
    else await this.wait(signal)
    const file = new FileParts(pattern())
    this.made.push(file)
    return file
  }
  /** As a call of the kernel does that has to wait. */
  private async wait(signal: AbortSignal): Promise<void> {
    const stopped = Promise.withResolvers<never>()
    const stop = (): void => stopped.reject(new KernelError(ECANCELED, "given up"))
    signal.addEventListener("abort", stop)
    await Promise.race([this.gate, stopped.promise])
  }
  private mustHave(id: string): void {
    if (!this.ids.has(id)) throw new KernelError(EBADF, "no such ID")
  }
  private id(): string {
    const id = `${++this.last}`
    this.ids.add(id)
    return id
  }
}

export function listener(load?: LoadPixels<PixelFile>) {
  const page = reader()
  const own = new Descriptors()
  const loadPixels = load ?? (() => Promise.resolve(page.pixels))
  const files = new ListenerFiles(own, loadPixels, SOCKET, page.signal)
  return { ...page, own, files }
}
export async function codeOf(work: Promise<unknown>): Promise<unknown> {
  const error = await work.then(
    () => 0,
    (reason: unknown) => reason,
  )
  return error instanceof KernelError ? error.errno : error
}
/** Something that a test lets go on. */
export const gate = (): PromiseWithResolvers<void> => Promise.withResolvers<void>()
