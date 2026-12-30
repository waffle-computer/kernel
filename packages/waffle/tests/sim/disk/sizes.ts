import {
  FIRST_PROCESS_LOAD,
  kernelLayout,
  type KernelLayout,
} from "../../../kernel/tables/memory.ts"
import { layoutOf, type Sizes, WRITE_PAGES } from "../../../kernel/tables/store.ts"

const INODES = 128
/** What a symbolic link says takes many of these. */
const DENTRIES = 8192
export const HANDLES = 16
/** The smallest one. The store needs to know from it how many processes there can be. */
const KERNEL = kernelLayout({ processes: 32, pipes: 16, blocks: 32 })

/** Of a small volume, with the tables of files from `base` on, in words. Without one they are alone in their memory. */
export const volumeLayout = (size: number | Sizes, base = 0): KernelLayout => ({
  ...KERNEL,
  ...layoutOf(
    {
      ...(typeof size === "number"
        ? { inodes: INODES, dentries: DENTRIES, handles: HANDLES, pages: size }
        : size),
      loads: FIRST_PROCESS_LOAD + KERNEL.processes,
    },
    base,
  ),
})
/** Behind the tables of a kernel. */
export const joinedLayout = (size: number | Sizes): KernelLayout => volumeLayout(size, KERNEL.base)


/** A simulated program writes at most this much in one call, on either core. */
export const pagesPerWrite = ({ pages }: Sizes): number => Math.min(WRITE_PAGES, pages >> 4)
