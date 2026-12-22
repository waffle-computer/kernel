/** What the test guest `threads` prints on a system that does as POSIX says. */
import type { Cases } from "../combined/check.ts"

const own = (name: string, out: string, status = 0): Cases[number] => [`threads ${name}`, out, status]

export const THREAD_CASES: Cases = [
  own("join", "sum 140, own variable of the first thread 0\n"),
  own("mutex", "counted 80000\n"),
  own("turns 500", "500 rounds\n"),
  own("late", "Connection timed out, after a while\n"),
  own("grow", "12582912 bytes, wrote 1048576\n"),
  own("first-leaves", "the last thread, joined with 0\n"),
  own("leave", "", 7),
  own("leave-first", "", 5),
  ["threads replace | (read a one; read b two; [ $one = $two ] && echo same $a $b)", "same process replaced\n"],
  ["threads wait-for-kill | (read line; echo $line; pkill_=1); echo $?", "ready\n0\n"],
  ["(threads wait-for-kill & echo $!; wait $!; echo $? >&2) 2>/tmp/status | (read pid; read line; kill -TERM $pid; echo $line); cat /tmp/status", "ready\n143\n"],
  own("process-signal", "handled 1 time, in the second thread\n"),
  own("pending-signal", "handled 0, then 1\n"),
  own("thread-signal", "read: Interrupted system call\nsent: 0\nin the second thread\n"),
  own("signal-in-wait", "handled 3\ngot the lock\n"),
  own("fork", "0 wrong children\nthe others went on\n"),
  own("fork-first", "0 wrong children\nthe others went on\n"),
  own("fork-exec", "from a child\nstatus 0\n"),
  own("cpu", "own small, process large\n"),
  own("limit", "32 threads, then Resource temporarily unavailable\n"),
]
