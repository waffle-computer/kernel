/** What holds between a `vfork` parent and its child. All was taken from the same program on Linux. */
import type { Script } from "./file-cases.ts"

export const VFORK_CASES: readonly Script[] = [
  ["vforks shares", "variable 1, block there, stack kept, status 3\n"],
  ["vforks waits", "child\nparent\nlate\nstatus 2\n"],
  ["vforks fails", "ENOENT, status 127\n"],
  ["vforks killed", "child -9, killer 0\n"],
  ["vforks ended", "child -15, killer 0\n"],
  ["vforks orphan", "parent -9, child alive, then 0\n"],
  ["vforks signals", "0 before, 1 after, in the parent, status 0\n"],
  ["vforks nested", "late\nstatus 25\n"],
  ["vforks many", "300 of 300\n"],
  // The shell uses `vfork` for every simple command, also for one that cannot start or has to be compiled first.
  [
    "nothing 2>/dev/null; echo $?; /tmp 2>/dev/null; echo $?; cp /usr/bin/clear new; ./new >/dev/null; echo $?; rm new",
    "127\n126\n0\n",
  ],
  [
    "x=1; x=2 clear >/dev/null; echo $x; PATH=/none clear 2>/dev/null; echo $? $PATH | wc -w",
    "1\n2\n",
  ],
]
