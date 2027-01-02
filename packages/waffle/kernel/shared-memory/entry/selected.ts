import type { GuestImport } from "../../abi/imports.ts"

const [MODULE, NAME] = ["runtime_fs", "mmap_shared"]

/** Whether a program can map files. Only one with a shared memory can, and all others have no part in this. */
export const mapsFiles = (wanted: readonly GuestImport[], isShared: boolean): boolean =>
  isShared && wanted.some(({ module, name }) => module === MODULE && name === NAME)
