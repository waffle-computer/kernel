import { join } from "node:path"

/** A file of the page's side of the kernel, where a fault can be planted. */
export const pageFile = (name: string): string =>
  join(import.meta.dir, "../../../kernel/page", name)
/** The same of the volume. */
export const storeFile = (name: string): string =>
  join(import.meta.dir, "../../../store/disk", name)
