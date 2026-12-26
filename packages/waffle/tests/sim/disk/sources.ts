import { join } from "node:path"

const PACKAGE = join(import.meta.dir, "..", "..", "..")
const CORE = join(PACKAGE, "kernel", "core-ts")

/** A source file of the volume's own code, where a defect can be planted. */
export const diskFile = (name: string): string => join(PACKAGE, "store", "disk", name)
/** One of the kernel, such as its page's side. */
export const kernelFile = (...path: readonly string[]): string => join(PACKAGE, "kernel", ...path)
/** One of the kernel's core. */
export const coreFile = (...path: readonly string[]): string => join(CORE, ...path)
/** One of the tables of files in shared memory, which are part of the core. */
export const tableFile = (name: string): string => coreFile("files", "src", "shared", name)
