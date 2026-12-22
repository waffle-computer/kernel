import type { VfsEngine } from "../../vfs/engine.js"
import type { RetainedDirRef } from "../../vfs/engine-helpers.js"
import { OfdResourceKind, ProcessFdTable } from "../../vfs/kernel/ofd.js"
import { openInStagedNamespace } from "../../vfs/kernel/staged-open.js"
import { ROOT_CALLER } from "../../vfs/types.js"

/** Open `path` as a spawn's file action does and return the kind of what it opened. */
export async function stagedKind(
  engine: VfsEngine,
  path: string,
  cwd?: RetainedDirRef,
): Promise<string> {
  const opened = await openInStagedNamespace(
    {
      engine,
      caller: ROOT_CALLER,
      cwd,
      fds: new ProcessFdTable(undefined, { lockOwnerPid: 1 }),
      guestFds: new Map(),
      virtualOfds: new Map(),
      hasMachineId: false,
      pinRegistry: undefined,
      onLastFdClosed: undefined,
      onLastRef: undefined,
    },
    {
      path,
      options: { access: "read" },
      nonBlock: false,
      rights: 0xffff_ffffn,
      wasiRightsBase: 0xffff_ffffn,
      wasiRightsInheriting: 0xffff_ffffn,
    },
    false,
  )
  if ("fifo" in opened) throw new Error("unexpected fifo")
  const { resource } = opened.ofd
  if (resource.kind !== OfdResourceKind.VFS) throw new Error("unexpected device")
  const { kind } = await resource.file.stat()
  await resource.file.close()
  return kind
}
