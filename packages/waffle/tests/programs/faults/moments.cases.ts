/** The same at different moments of a program's life. */
import { type Case, lines } from "../case.ts"

const CHILD_FAULTED = "status 4"
/** A fault is SIGSEGV on Linux, and here a status of 1. So each says only whether there was one. */
const reads = (when: string, name: string, first = "fault"): Case => ({
  name: `a read far outside the memory ${name}`,
  script: `wild ${when} 2>/dev/null; s=$?; case $s in 1 | 139) echo fault ;; *) echo status $s ;; esac; echo goes on | cat`,
  out: lines(first, "goes on"),
})

const cases: readonly Case[] = [
  reads("at-once", "ends the program"),
  reads("after-a-wait", "after a wait ends the program"),
  reads("in-a-handler", "in a signal handler ends the program"),
  reads("in-a-handler-while-it-waits", "in a handler that ends a wait does too"),
  reads("in-the-parent", "after a fork ends the parent"),
  reads("after-its-child", "when its child is over ends the parent"),
  reads("in-a-child", "in a child ends the child", CHILD_FAULTED),
  reads("in-a-grandchild", "in a child of a child ends that", CHILD_FAULTED),
  reads("after-a-child-that-did", "after a child that did the same ends the parent"),
]
export default cases
