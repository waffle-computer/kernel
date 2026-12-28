/** Erases a volume, but only one that no start can open. For the disk Worker, which has nothing else to do then. */
import { Trouble, VolumeError } from "../../store/disk/damage.ts"
import { SiteCleared } from "../../store/disk/disk-file.ts"
import type { OpenFile } from "../../store/disk/disk-loop.ts"
import { Errno } from "../../vfs/errno.ts"
import { VfsErrorCode as Code } from "../../vfs/shared/error-code.ts"
import { kernelLayout, newMemory } from "../core.ts"
import { Busy } from "./disk-messages.ts"
import { mountVolume } from "./disk-mount.ts"
import type { openThere } from "./disk-open.ts"
import { ToldFile } from "./disk-progress.ts"
import { DiskRefusal } from "./disk-trouble.ts"

/** The volume opens in tables of its own, in which nobody works. */
const SMALL = { processes: 32, pipes: 16, blocks: 32, pages: 64 }

/** A volume's file for whoever only looks. When opening the volume changes the length of the file, that is only said to have happened. */
class LookedAt extends ToldFile {
  private size: number
  constructor(file: OpenFile, moved: () => void) {
    super(file, moved)
    this.size = file.getSize()
  }
  override read(into: Uint8Array, { at }: { at: number }): number {
    const count = Math.max(0, Math.min(into.length, this.size - at))
    const got = super.read(into.subarray(0, count), { at })
    into.fill(0, got, count)
    return count
  }
  override write(): never {
    throw new Error("nothing may be written to this volume")
  }
  override truncate(size: number): void {
    this.size = size
  }
  override getSize(): number {
    return this.size
  }
  override async reopen(): Promise<boolean> {
    const isThere = await super.reopen()
    if (isThere) this.size = this.file.getSize()
    return isThere
  }
}

/** Resolves when a start would call the volume damaged. Rejects with why it has to stay: it opens, or nobody can tell. */
async function insistOnDamage(
  file: OpenFile,
  programs: readonly string[],
  moved: () => void,
): Promise<void> {
  const at = kernelLayout(SMALL)
  try {
    await mountVolume(newMemory(at), at, new LookedAt(file, moved), programs)
  } catch (error) {
    if (error instanceof VolumeError && error.trouble === Trouble.DAMAGED) return
    throw error
  }
  throw new DiskRefusal({
    errno: Errno.EINVAL,
    message: "The volume can be opened, so it was not erased",
  })
}

export async function eraseVolume(
  name: string,
  programs: readonly string[],
  handoffTimeoutMs: number,
  open: ReturnType<typeof openThere>,
  moved = (): void => {},
): Promise<void> {
  const patience = { onBusy: Busy.Error, reloadGraceMs: 0, handoffTimeoutMs, onRetry: moved }
  const { file, giveBack } = await open(name, patience, moved).catch(sayBusy)
  if (file) {
    await insistOnDamage(file, programs, moved)
    // Chromium (159 and 161 at least) can stay for good inside the call that closes a file from before a clear.
    if (!(await file.isSiteKept())) throw new SiteCleared()
    file.close()
    await file.remove()
  }
  await giveBack()
}
/** A start says who has the volume. This call has always had an errno for that. */
function sayBusy(error: unknown): never {
  if (!(error instanceof DiskRefusal)) throw error
  const { trouble } = error
  if (!("code" in trouble) || trouble.code !== Code.WorkspaceBusy) throw error
  throw new DiskRefusal({ errno: Errno.EBUSY, message: trouble.message })
}
