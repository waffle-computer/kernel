/** How many processors programs hear of. `nproc`, the pools of threads and `/proc` have to agree. */
const MOST = 16
export const processors = (): number => Math.min(MOST, navigator.hardwareConcurrency || 1)
