import { objectFreeze } from "../intrinsics/core.ts"

/** The `operation` of each runtime process request a guest posts to its page. */
export const ProcOperation = objectFreeze({
  EXEC: "exec",
  EXEC_WITHDRAW: "exec-withdraw",
  EXEC_ABANDON: "exec-abandon",
  SIGNAL: "signal",
  EXIT: "exit",
  REAP_JOB: "reap-job",
  REAP_PROCESS: "reap-process",
  EXEC_ACCESS: "exec-access",
  EXEC_ACCESS_CANCEL: "exec-access-cancel",
  FORK_EXEC_RESOLVE: "fork-exec-resolve",
})
