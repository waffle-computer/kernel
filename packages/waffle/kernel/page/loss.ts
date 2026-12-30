/** What a page says when its volume is gone for good. */
import { fileState } from "../../store/disk/disk-hold.ts"
import {
  OPFS_VFS,
  type OwnerLoss,
  OwnerLossReason,
  VfsError,
  VfsErrorCode,
} from "../../vfs/runtime-error.ts"
import { FileState } from "../tables/store.ts"
import type { DiskTrouble } from "./disk-messages.ts"
import type { PageFiles } from "./page-files.ts"

const REASONS: Partial<Readonly<Record<FileState, OwnerLossReason>>> = {
  [FileState.CHANGED]: OwnerLossReason.Superseded,
  [FileState.CLEARED]: OwnerLossReason.StorageLost,
}
const LOSSES: Readonly<Record<OwnerLossReason, string>> = {
  [OwnerLossReason.Superseded]: "Another owner has taken the workspace, or written to it",
  [OwnerLossReason.StorageLost]: "The site's data was cleared, and the workspace with it",
  [OwnerLossReason.Fault]: "The storage of the workspace has failed",
}
/** Why the volume is gone, now that its Worker is. */
export function lossOf(w: Int32Array, trouble?: DiskTrouble): OwnerLoss {
  const reason = REASONS[fileState(w)] ?? OwnerLossReason.Fault
  return { reason, message: trouble?.message ?? LOSSES[reason] }
}
export const lostError = (message: string): VfsError =>
  new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, message)

type Marked = Pick<PageFiles, "isLost" | "isDurable" | "mustBeWhole" | "w">
/**
 * The end of the disk Worker is marked here before the page hears of it. Files that were only in memory are nobody's workspace, so
 * their calls fail as with any broken disk.
 */
export const hasLostVolume = ({
  isLost,
  isDurable,
}: Pick<Marked, "isLost" | "isDurable">): boolean => isLost && isDurable
/** What is still in memory is no file of the page any more. */
export function mustHaveVolume(files: Marked): void {
  const isLost = hasLostVolume(files)
  // The disk Worker is gone after a broken table too, but that is no lost volume. It notes the table before its end, so this looks for
  // the note last.
  files.mustBeWhole()
  if (isLost) throw lostError(lossOf(files.w).message)
}
