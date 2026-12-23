/** Signals, pipes and memory of processes, with what POSIX asks for. */
import type { Script } from "./file-cases.ts"

export const PROC_CASES: readonly Script[] = [
  ["proc room 1 1", "written\n"],
  ["proc room 100 99", "still waiting\n"],
  ["proc room 100 100", "written\n"],
  ["proc room 4096 4096", "written\n"],
  ["proc room 20000 4096", "still waiting\n"],
  ["proc children 40", "40 collected, 0 nested\n"],
  ["for n in 5 5 1 20 5; do memory grow $n; done", "zeros\n".repeat(5)],
  ["a=$(memory size); memory grow 9; b=$(memory size); [ $a = $b ] && echo same", "zeros\nsame\n"],
  ["memory child 6; memory child 2", "child 0, parent as before, zeros\n".repeat(2)],
  ["memory refused; memory grow 2", "refused\nzeros\n"],
  ["memory clean; memory clean", "clean\nclean\n"],
  [
    "for how in exit trap kill; do memory stray $how 2>/dev/null; echo $?; memory clean; memory grow 5; done",
    "3\nclean\nzeros\n1\nclean\nzeros\n137\nclean\nzeros\n",
  ],
]
