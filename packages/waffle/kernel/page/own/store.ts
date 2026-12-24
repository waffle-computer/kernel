/** The page's own calls to the file store. It acts as root, and waits for the disk and for the lock without sleeping. */
import {
  type Files,
  FileType,
  newStat,
  OpenFlag,
  type PageFiles,
  ROOT_INO,
  StoreErrno as Errno,
} from "../../core.ts"
import { KernelError } from "./process.ts"

/** So much is read or written in one go, so that others get the lock in between. */
const STEP = 256 * 1024
const NEW_FILE = 0o644

export class PageStore {
  constructor(
    private readonly files: Files,
    /** The same calls in Rust, as far as they are there. */
    private readonly inRust: () => PageFiles | undefined = () => undefined,
  ) {}

  /** `work` is done again until it need not wait. Its errno is thrown, with `path` in the text. */
  private async act(path: string, work: (files: Files) => number): Promise<number> {
    const { files } = this
    const result = await files.patient(() => {
      files.actFor(0, 0)
      return work(files)
    })
    if (result < 0) throw new KernelError(-result, path)
    return result
  }
  /** The whole file, as it was in one moment if it has at most `STEP` bytes. */
  async read(path: string): Promise<Uint8Array<ArrayBuffer>> {
    const handle = await this.act(path, (files) => files.open(ROOT_INO, path, OpenFlag.READ, 0))
    try {
      const size = await this.act(path, (files) => files.size(handle))
      const bytes = new Uint8Array(size)
      let at = 0
      while (at < size) {
        const count = await this.act(path, (files) =>
          files.read(handle, bytes.subarray(at, at + STEP), at),
        )
        // Somebody has cut it off meanwhile.
        if (count === 0) return bytes.slice(0, at)
        at += count
      }
      return bytes
    } finally {
      await this.act(path, (files) => files.close(handle))
    }
  }
  /** Creates or replaces a file. Its directory must be there. */
  async write(path: string, bytes: Uint8Array): Promise<void> {
    const flags = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.TRUNC
    const handle = await this.act(path, (files) => files.open(ROOT_INO, path, flags, NEW_FILE))
    try {
      for (let at = 0; at < bytes.length;)
        at += await this.act(path, (files) =>
          files.write(handle, bytes.subarray(at, at + STEP), at),
        )
    } finally {
      await this.act(path, (files) => files.close(handle))
    }
  }
  /** A directory with all that it is in. */
  async makeDirs(path: string): Promise<void> {
    await this.act(path, (files) => files.makeDirs(path))
  }
  /** One file, link or empty directory. False when there is none. */
  async remove(path: string): Promise<boolean> {
    const stat = newStat()
    const result = await this.files.patient(() => {
      const { files } = this
      files.actFor(0, 0)
      const errno =
        this.inRust()?.stat(path, false, stat) ?? files.stat(ROOT_INO, path, false, stat)
      if (errno < 0) return errno
      return stat.type === FileType.DIR ? files.rmdir(ROOT_INO, path) : files.unlink(ROOT_INO, path)
    })
    if (result === -Errno.NOENT) return false
    if (result < 0) throw new KernelError(-result, path)
    return true
  }
}
