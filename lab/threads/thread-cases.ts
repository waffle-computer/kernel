/** What the test guest `threads` prints on a system that does as POSIX says. */
import type { Cases } from "../combined/check.ts"

const own = (name: string, out: string, status = 0): Cases[number] => [`threads ${name}`, out, status]

/** The number of the process and the word "ready" come in either order. */
const FIRST_TWO = "read pid; read other; [ $pid = ready ] && pid=$other;"
/** What calls of all kinds answer whose descriptor is closed while they wait. */
const WAITED = "pipe 1, end of a pipe 0, event 8, timer 8, socket 1, server 0, lock 0, epoll 1, terminal 3, "

/** The long writes of `moves-cut` take less than a usual turn on a quick computer, and in one Worker nobody else runs in the middle then. */
export const SHORT_TURNS = { sliceMs: 0.1 }

export const THREAD_CASES: Cases = [
  own("join", "sum 140, own variable of the first thread 0\n"),
  own("mutex", "counted 80000\n"),
  own("turns 500", "500 rounds\n"),
  own("late", "Operation timed out, after a while\n"),
  own("grow", "12582912 bytes, wrote 1048576\n"),
  own("first-leaves", "the last thread, joined with 0\n"),
  own("leave", "", 7),
  own("leave-first", "", 5),
  ["threads replace | (read a one; read b two; [ $one = $two ] && echo same $a $b)", "same process replaced\n"],
  [`(threads wait-for-kill & echo $!; wait $!; echo $? >&2) 2>/tmp/status | (${FIRST_TWO} kill -TERM $pid; echo sent); grep -v Terminated /tmp/status`, "sent\n143\n"],
  own("process-signal", "handled 1 time, in the second thread\n"),
  own("pending-signal", "handled 0, then 1\n"),
  own("thread-signal | sort", "in the second thread\nread: Interrupted system call\nsent: 0\n"),
  ["threads signal-thread | (read pid; sleep 0.05; kill -USR1 $pid; read got; echo $got; sleep 0.05; kill -TERM $pid; cat)", "took 10\ntook 15\nboth threads are done\n"],
  own("signal-in-wait", "handled 3\ngot the lock\n"),
  own("fork", "0 wrong children\nthe others went on\n"),
  own("fork-first", "0 wrong children\nthe others went on\n"),
  own("fork-twice", "status 42, value 0\n"),
  own("fork-together", "0 wrong children\n"),
  own("fork-exec", "from a child\nstatus 0\n"),
  own("masked-poll", "ready, handled 0\nInterrupted system call, handled 1\nlate, handled 1, still blocked\n"),
  own("cpu", "own small, process large\n"),
  own("stopped", "speaks 1\nstopped 1 by 19, silent 1\ncontinued 1, speaks 1\nsilent 1, ended 0\nended by 15\nended by 9\n"),
  own("seeks", "0 lost\n"),
  own("closes", "0 files with foreign bytes\n"),
  own("closes-socket", "0 sockets with foreign bytes\n"),
  own("others", "flock 0, record 0, once more 0, terminal 0, rows 0, timer 1, event 5, epoll 1, socket s, end of the pipe 0\n"),
  own("waits-closed", `${WAITED}closed\n${WAITED}number given out again\n`),
  own("writes-closed", "wrote 200001, 200001 came, 0 in the other file\n"),
  own("moves-cut", "write cut, 0 wrong\npwrite cut, 0 wrong\n"),
  own("waits-handled", "the other file, Interrupted system call, handled 2\n"),
  own("numbers-of-child", "errors 0, first 1, second 1, cancelled\n".repeat(2)),
  own("notes", "lock of 10 from 0\nterminal 2\nsocket 3\nspawn 0, open ok\n"),
  own("limit", "128 threads, then Resource temporarily unavailable\n"),
]
