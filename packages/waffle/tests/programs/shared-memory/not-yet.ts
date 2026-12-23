import type { Case } from "../case.ts"

/** For cases that need what this folder is about. This file goes when the new kernel has it. */
export const notYet = (one: Case): Case => ({
  ...one,
  fails: { ...one.fails, new: "neither memory files nor /dev/shm yet" },
})
