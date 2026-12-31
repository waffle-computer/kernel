/** A browser for one tab, in which a test says when each thing happens. */
import { setFileState } from "../../../store/disk/disk-hold.ts"
import type { StoreWords } from "../../../store/disk/unsaved.ts"
import {
  Durable,
  END,
  FileState,
  Head,
  InodeField,
  layoutOf,
  type Sizes as StoreSizes,
} from "../../../kernel/tables/store.ts"
import { formatFiles } from "../core.ts"
import { chosenCore } from "../page/systems.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import type { DiskSetup } from "../../../kernel/page/disk-messages.ts"
import type { SystemOptions } from "../../../kernel/page/system.ts"
import { DiskNews, type FromDisk, type Lost, type ToDisk } from "../../../kernel/tabs/news.ts"
import type { RecordBook, VolumeRecord } from "../../../kernel/tabs/record.ts"
import { Tab, type TabBrowser, type TabOptions, type TabSystem } from "../../../kernel/tabs/tab.ts"

const RECORD: VolumeRecord = { file: "volume-1", madeAt: 0 }
/** Of the store, only its first words and what was changed last are looked at here. */
const SIZES: StoreSizes = { inodes: 8, dentries: 8, handles: 8, pages: 8 }
/** The played system looks at none of it. */
const SETUP = {} as DiskSetup

/** Lets everything run that does not wait for a timer. */
export const settle = (): Promise<void> => Bun.sleep(1)

export class PlayedDisk {
  onmessage: ((event: MessageEvent<FromDisk>) => void) | null = null
  onerror: ((event: Partial<ErrorEvent>) => void) | null = null
  isEnded = false
  /** The mount is answered at once, unless a test wants to do it. */
  mountsItself = true
  readonly heard: ToDisk[] = []
  /** `lost`: what its next mount doesn't find. */
  constructor(public lost?: Lost) {}
  postMessage(message: ToDisk): void {
    this.heard.push(message)
    if ("mount" in message && this.mountsItself) this.says(DiskNews.MOUNTED, { lost: this.lost })
  }
  terminate(): void {
    this.isEnded = true
  }
  says(news: DiskNews, more: Omit<FromDisk, "news"> = {}): void {
    // As the browser does it: later, and in order.
    queueMicrotask(() => this.onmessage?.({ data: { news, ...more } } as MessageEvent<FromDisk>))
  }
  /** It has the lock and the file. */
  isFirst(): void {
    this.says(DiskNews.HERE)
    this.says(DiskNews.MINE, { lockAt: 0, openAt: 0 })
  }
  get life(): string {
    return this.heard.flatMap((message) => ("lineUp" in message ? [message.lineUp.life] : []))[0]!
  }
  count(kind: "mount"): number {
    return this.heard.filter((message) => kind in message).length
  }
}

/** Nothing in it has changed. */
function emptyStore(): StoreWords {
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  formatFiles(memory, at, Durable.DISK)
  return { w: new Int32Array(memory), at }
}

export class PlayedSystem implements TabSystem {
  isCutShort = false
  isStopped = false
  private readonly end = Promise.withResolvers<void>()
  constructor(
    endsAtOnce: boolean,
    readonly files = emptyStore(),
  ) {
    if (endsAtOnce) this.end.resolve()
  }
  get w(): Int32Array {
    return this.files.w
  }
  stop(): Promise<void> {
    this.isStopped = true
    return this.end.promise
  }
  /** Whatever held up its end is over. */
  ends(): void {
    this.end.resolve()
  }
  /** A program changes something that is not saved yet. */
  writes(): void {
    const { w, at } = this.files
    w[at.inode + ROOT_INO * InodeField.WORDS + InodeField.DIRTY] = END
    w[Head.DIRTY_INODES] = ROOT_INO
  }
  is(state: FileState): Promise<void> {
    setFileState(this.w, state)
    return settle()
  }
}

export class PlayedBrowser implements TabBrowser<PlayedSystem> {
  readonly disks: PlayedDisk[] = []
  readonly systems: PlayedSystem[] = []
  /** So many times the browser's storage does not answer. */
  failures = 0
  /** So many times it answers, but the record can't be read. */
  findFailures = 0
  systemsEndAtOnce = true
  startLimitMs: number | undefined
  /** Those that the starts were given. */
  readonly limits: SystemOptions["startLimit"][] = []
  /** What the next disk Workers don't find in the volume any more. */
  lost: Lost | undefined
  /** A real store for the next system. */
  store: StoreWords | undefined
  /** A start waits for this before it asks for its disk Worker, as a real one waits for the programs. */
  beforeMount: Promise<void> = Promise.resolve()
  /** And for this afterwards. */
  afterMount: Promise<void> = Promise.resolve()
  /** Ends the connection to the records, as a clear and a restart do. */
  loseRecords = (): void => {}
  /** What the records say, or nothing after a clear. */
  record: VolumeRecord | undefined = RECORD
  /** How often the records were asked for, and how many connections are open. */
  opens = 0
  connections = 0
  hasRoomForNotes = true
  private readonly kept = new Map<string, string>()
  private readonly lives = new Map<string, PromiseWithResolvers<void>>()
  private readonly tabs: Tab<PlayedSystem>[] = []

  readonly notes = {
    getItem: (key: string) => this.kept.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (!this.hasRoomForNotes) throw new DOMException("no more room", "QuotaExceededError")
      this.kept.set(key, value)
    },
    removeItem: (key: string) => void this.kept.delete(key),
  }
  get note(): string {
    return Array.from(this.kept.values()).join()
  }
  /** The disk Worker that was started last. */
  get disk(): PlayedDisk {
    return this.disks.at(-1)!
  }
  get system(): PlayedSystem {
    return this.systems.at(-1)!
  }

  async openRecords(onLost: () => void): Promise<RecordBook> {
    this.opens++
    if (this.failures-- > 0) throw new DOMException("the storage is gone", "UnknownError")
    this.connections++
    let isOpen = true
    const end = (): void => {
      if (isOpen) this.connections--
      isOpen = false
    }
    this.loseRecords = () => {
      end()
      onLost()
    }
    return {
      find: async () => {
        if (!isOpen) throw new DOMException("the connection has ended", "InvalidStateError")
        if (this.findFailures-- > 0) throw new DOMException("not now", "UnknownError")
        return this.record
      },
      findOrMake: async () => this.record ?? RECORD,
      forget: async () => {},
      close: end,
    }
  }
  async hasRecords(): Promise<boolean> {
    if (this.failures-- > 0) throw new DOMException("the storage is gone", "UnknownError")
    return this.record !== undefined
  }
  async root(): Promise<FileSystemDirectoryHandle> {
    return {} as FileSystemDirectoryHandle
  }
  startDisk(): Worker {
    this.disks.push(new PlayedDisk(this.lost))
    return this.disk as unknown as Worker
  }
  whenGone(life: string): Promise<void> {
    const gone = Promise.withResolvers<void>()
    this.lives.set(life, gone)
    return gone.promise
  }
  /** The disk Worker ends by itself, and the browser gives its locks back. */
  async loses(disk: PlayedDisk): Promise<void> {
    this.lives.get(disk.life)!.resolve()
    await settle()
  }
  async boot(options: SystemOptions): Promise<PlayedSystem> {
    this.limits.push(options.startLimit)
    await this.beforeMount
    await options.startDisk!(SETUP)
    await this.afterMount
    this.systems.push(new PlayedSystem(this.systemsEndAtOnce, this.store))
    return this.system
  }

  async open(options: Partial<TabOptions> = {}): Promise<Tab<PlayedSystem>> {
    const tab = await Tab.openIn(
      this,
      "v",
      { ...chosenCore, ...options },
      async (system, script) => ({
        script,
        started: this.systems.indexOf(system),
      }),
    )
    this.tabs.push(tab)
    return tab
  }
  /** A tab that leads. */
  async lead(options?: Partial<TabOptions>): Promise<Tab<PlayedSystem>> {
    const tab = await this.open(options)
    this.disk.isFirst()
    await settle()
    return tab
  }
  async close(): Promise<void> {
    for (const system of this.systems) system.ends()
    for (const tab of this.tabs) {
      // Its disk Worker would close the file now.
      if (tab.system) setFileState(tab.system.w, FileState.CLOSED)
      await tab.close()
    }
  }
}
