import { join } from "node:path"

const PACKAGE = join(import.meta.dir, "..", "..", "..")

/** A source file of the volume's own code, where a defect can be planted. */
export const diskFile = (name: string): string => join(PACKAGE, "store", "disk", name)
/** One of the kernel, such as its page's side. */
export const kernelFile = (...path: readonly string[]): string => join(PACKAGE, "kernel", ...path)
