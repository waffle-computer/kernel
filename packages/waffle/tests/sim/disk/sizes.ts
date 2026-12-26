import { FIRST_PROCESS_LOAD, kernelLayout, layoutOf, type KernelLayout } from "../../kernel/core.ts"

const INODES = 128
/** What a symbolic link says takes many of these. */
const DENTRIES = 8192
export const HANDLES = 16
/** The smallest one. The store needs to know from it how many processes there can be. */
const KERNEL = kernelLayout({ processes: 32, pipes: 16, blocks: 32 })

/** Of a small volume, with the tables of files from `base` on, in words. Without one they are alone in their memory. */
export const volumeLayout = (pages: number, base = 0): KernelLayout => ({
  ...KERNEL,
  ...layoutOf(
    {
      inodes: INODES,
      dentries: DENTRIES,
      handles: HANDLES,
      pages,
      loads: FIRST_PROCESS_LOAD + KERNEL.processes,
    },
    base,
  ),
})
/** Behind the tables of a kernel. */
export const joinedLayout = (pages: number): KernelLayout => volumeLayout(pages, KERNEL.base)
