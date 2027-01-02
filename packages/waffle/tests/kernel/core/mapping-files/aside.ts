/** A real page beside a program that has a part of a file mapped, with the turns of its file calls. */
import { expect } from "bun:test"
import { AS_ITSELF } from "../../../../kernel/core/page.ts"
import { serveFiles } from "../../../../kernel/shared-memory/files/page.ts"
import { Steps } from "../../../../kernel/page/own/files/steps.ts"
import type { LastCalls } from "../../../../kernel/page/own/last-calls.ts"
import { OpenedFile } from "../../../../kernel/page/own/rooted/opened.ts"
import { PageStore } from "../../../../kernel/page/own/store.ts"
import { OpenFlag } from "../../../../kernel/tables/files.ts"
import { type File, PATH } from "../mapping-pages/file.ts"
import { OwnPage } from "../own-page.ts"
import { PAGE, Shared, SIZE } from "./shared.ts"

export const FLAGS = OpenFlag.READ | OpenFlag.WRITE
export const OTHER = "/open/other"
export const TEXT = new TextEncoder().encode("nobody has mapped this")
export const filled = (length: number, byte: number): Uint8Array<ArrayBuffer> =>
  new Uint8Array(length).fill(byte)

/** What a call has answered so far. */
export class Noted<T> {
  isOver = false
  constructor(readonly answer: Promise<T>) {
    const end = (): void => void (this.isOver = true)
    void answer.then(end, end)
  }
}
export const errnoOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 0,
    (error: { errno?: unknown }) => error.errno ?? error,
  )

/** A real page, with the turns of its file calls. */
export class Aside extends Shared {
  readonly own: OwnPage
  readonly store: PageStore

  constructor(file?: File, lastCalls?: LastCalls) {
    super(file)
    this.own = new OwnPage(this.file.h.world, undefined, lastCalls)
    this.store = new PageStore(this.own.files)
    serveFiles(this.own.core, this.buffers, () => this.publish)
  }
  static async withOther(lastCalls?: LastCalls): Promise<Aside> {
    const a = new Aside(undefined, lastCalls)
    await a.store.contents.write(OTHER, TEXT)
    return a
  }
  get contents() {
    return this.store.contents
  }
  async handle(): Promise<number> {
    const { files, rust } = this.own
    const handle = await files.patient(() => rust.sure(rust.open(PATH, FLAGS, 0, AS_ITSELF)))
    expect(handle).toBeGreaterThan(0)
    return handle
  }
  async open(): Promise<OpenedFile> {
    const { saving } = this.store
    const parts = {
      steps: new Steps(this.own.files),
      saving,
      imageBytes: () => new Uint8Array(),
      bringContents: async () => false,
    }
    return new OpenedFile(parts, await this.handle(), PATH, FLAGS, false)
  }
  async readsOther(): Promise<void> {
    expect(await this.contents.read(OTHER)).toEqual(TEXT)
  }
  /** Of the part, from its start. */
  first(count: number): number[] {
    return Array.from(this.file.home.subarray(0, count))
  }
}

/** Calls that need the first part. */
export const calls: Record<string, (file: OpenedFile) => Promise<unknown>> = {
  read: (file) => file.read(new Uint8Array(PAGE), 0n),
  write: (file) => file.write(filled(5, 7), 0n),
  "long write": (file) => file.write(filled(SIZE, 7), 0n),
  "shorter length": (file) => file.truncate(BigInt(PAGE + 5)),
}
