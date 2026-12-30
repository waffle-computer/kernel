/** Puts contents into a file that waits for them. */
import type { WorkerCalls, WorkerKernel } from "../worker/task/binding.ts"
import { NO_PROGRAM, NO_THREAD, Unfinished } from "../worker/task/unfinished.ts"

/** 0, also when the file waits for them no longer, or a negative errno. The file keeps waiting then. */
export function fillWaiting(
  { core }: Pick<WorkerKernel, "core">,
  files: WorkerCalls["files"],
  row: number,
  source: Int32Array,
  bytes: Uint8Array,
): Promise<number> {
  if (!core) {
    if (!("fillContents" in files)) throw new Error("missing file core")
    return files.patient(() => files.fillContents(row, source, bytes))
  }
  // The same call goes on where it was when the disk has made room.
  const by = new Unfinished(NO_THREAD)
  by.filling = { row, file: files.identityOf(row), program: NO_PROGRAM, first: 0 }
  return files.patient(() => core.bring(by, { bytes, source }), by)
}
