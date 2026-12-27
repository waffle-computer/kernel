/** Puts the programs, the devices and the usual directories into the tree with the core in Rust, as `installImage` says. */
import { BLOCK } from "../abi/calls.ts"
import { Device } from "../core-ts/combined/devices.ts"
import { Errno, MAX_TERMINALS, NONE, USER } from "../core-ts/combined/kernel/layout.ts"
import { OpenFlag } from "../core-ts/files/src/store.ts"
import { PTY_MAJOR } from "../core-ts/terminals/kernel/tty.ts"
import { PTMX } from "../core-ts/terminals/terminal-calls.ts"
import { directoryOf, OPEN_DIRS, TEMPORARY } from "../late/start-names.ts"
import {
  DEVICE_LINKS,
  DEVICE_PAGES,
  DEVICES,
  type ImageEntry,
  type SystemImage,
  TERMINALS,
  TTY_GROUP,
} from "../late/system-image.ts"
import type { FilesInRust } from "./files-in-rust.ts"
import { ListsInRust, type Patient, type Refused } from "./lists-in-rust.ts"
import { Making, type Order, type Owner } from "./making.ts"
import type { PageCore } from "./page.ts"
import { ActsAs } from "./shared-numbers.ts"

const OF_USER: Owner = { uid: USER, gid: USER }
const OF_TERMINALS: Owner = { uid: 0, gid: TTY_GROUP }
const Mode = { USUAL: 0o755, DEVICE: 0o666, CLOSED: 0 } as const
const LISTED = OpenFlag.READ | OpenFlag.DIRECTORY

const directory = (path: string, isNeeded = false): Order => ({
  kind: Making.DIRECTORY,
  path,
  isNeeded,
})
const device = (
  path: string,
  number: number,
  mode: number = Mode.DEVICE,
  owner?: Owner,
): Order => ({
  kind: Making.DEVICE,
  path,
  device: number,
  mode,
  ...(owner && { owner }),
})

/** Programs may write there. A link stays, and what it names is made. */
const openDirectories = (): Order[] =>
  OPEN_DIRS.map((path): Order => ({
    kind: Making.DIRECTORY,
    path,
    isNeeded: true,
    owner: OF_USER,
  })).concat({ kind: Making.ATTRIBUTES, ...TEMPORARY })
/** Volumes that no disk has, and that are made anew each time. */
const volumes = (): Order[] => [
  { kind: Making.MOUNT, path: "/dev", mode: Mode.USUAL, pages: DEVICE_PAGES },
  { kind: Making.MOUNT, path: "/proc", mode: Mode.USUAL, pages: 0, isComputed: true },
]
/** What is in `/dev`. */
export function devices(): Order[] {
  const usual = Object.entries(DEVICES).map(([name, number]) => device(`/dev/${name}`, number))
  const links = Object.entries(DEVICE_LINKS).map(([name, target]): Order => ({
    kind: Making.LINK,
    path: `/dev/${name}`,
    target,
  }))
  // Every number has a name from the start. One that no terminal has can't be opened.
  const names = Array.from({ length: MAX_TERMINALS }, (_, i) =>
    device(`${TERMINALS}/${i}`, PTY_MAJOR + i),
  )
  return usual.concat(
    links,
    [
      device("/dev/ptmx", PTMX, Mode.DEVICE, OF_TERMINALS),
      device("/dev/tty", Device.TTY, Mode.DEVICE, OF_TERMINALS),
      directory(TERMINALS),
      // This one is for the system alone, which has no use for it.
      device(`${TERMINALS}/ptmx`, PTMX, Mode.CLOSED),
    ],
    names,
  )
}
const programs = (entries: readonly ImageEntry[]): Order[] =>
  entries.flatMap(({ paths, size, source }) =>
    paths.flatMap((path): Order[] => [
      directory(directoryOf(path), true),
      { kind: Making.LATER, path, mode: Mode.USUAL, size, source, isOfImage: true },
    ]),
  )
/** All that a system begins with. */
export const listOf = ({ entries }: SystemImage): Order[] =>
  [directory("/dev"), directory("/proc")].concat(
    openDirectories(),
    volumes(),
    devices(),
    programs(entries),
  )

export class ImageInRust {
  private readonly lists: ListsInRust
  constructor(
    private readonly core: PageCore,
    private readonly own: FilesInRust,
  ) {
    this.lists = new ListsInRust(core)
  }

  async install(
    files: Patient & { readonly isDurable: boolean },
    image: SystemImage,
    over?: AbortSignal,
  ): Promise<Refused | undefined> {
    const refused = await this.lists.make(files, listOf(image), over)
    // Files in memory are new with each start.
    if (refused || !files.isDurable) return refused
    return this.dropFormer(files, image, over)
  }
  /** Programs of an older image that this one doesn't have go. What a program has written to since is no longer one of them. */
  private async dropFormer(
    files: Patient,
    image: SystemImage,
    over?: AbortSignal,
  ): Promise<Refused | undefined> {
    const paths = new Set(image.entries.flatMap((entry) => entry.paths))
    for (const path of new Set(Array.from(paths, directoryOf))) {
      const names: string[] = []
      const errno = await this.list(files, path, names, over)
      if (errno < 0) return { path, errno }
      const others = names.map((name) => `${path}/${name}`).filter((each) => !paths.has(each))
      const refused = await this.dropAll(files, image, others, over)
      if (refused) return refused
    }
    return undefined
  }
  /** The names in a directory. The directory stays open while the disk brings them. */
  private async list(
    files: Patient,
    path: string,
    names: string[],
    over?: AbortSignal,
  ): Promise<number> {
    const { own } = this
    const step = (work: () => number | undefined): Promise<number> =>
      files.patient(() => {
        over?.throwIfAborted()
        return this.core.sure(work())
      })
    const handle = await step(() => own.open(path, LISTED, 0, { acts: ActsAs.Itself }))
    if (handle < 0) return handle
    try {
      return await step(() => {
        names.length = 0
        return own.readdir(handle, (name) => {
          if (name !== "." && name !== "..") names.push(name)
        })
      })
    } finally {
      await files.patient(() => this.core.sure(own.close(handle)))
    }
  }
  private async dropAll(
    files: Patient,
    image: SystemImage,
    paths: readonly string[],
    over?: AbortSignal,
  ): Promise<Refused | undefined> {
    for (const path of paths) {
      const errno = await files.patient(() => {
        over?.throwIfAborted()
        return this.drop(path, image)
      })
      if (errno < 0) return { path, errno }
    }
    return undefined
  }
  /** Takes the name away when it is still the one of the program that this has seen. */
  private drop(path: string, image: SystemImage): number {
    const { own } = this
    const facts = own.look(path)
    if (facts === undefined || typeof facts === "number") return this.core.sure(facts)
    const { stat, isOfImage } = facts
    const isElsewhere = stat !== undefined && stat.aux !== 0
    if (!isOfImage || !isElsewhere || image.find(stat.source) !== NONE) return 0
    const asSeen = { acts: ActsAs.Itself, expected: stat, unchanged: stat, changed: stat }
    const errno = this.core.sure(own.unlink(path, asSeen))
    // Somebody has changed it since the look, so this looks again.
    return errno === -Errno.AGAIN || errno === -Errno.NOENT ? BLOCK : errno
  }
}
