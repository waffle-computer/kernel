/** Signals: what they do, when their handlers run, and which thread gets them. Most cases are C programs beside this. */
import { type Case, lines } from "../case.ts"

/** What `watch` says of a program that a signal ended. A shell only shows a number that the program could exit with too. */
const endedBy = (signal: number): string => `ended by ${signal}`
const WAIT = (signals: readonly number[]): string =>
  signals.map((signal) => ` ${signal} waits`).join("")

/** Both threads block the signals, and then one of them lets all through at once. Which one ends the program? */
const PAIRS = [
  { first: 1, second: 11, winner: 11 },
  { first: 31, second: 15, winner: 31 },
  { first: 31, second: 11, winner: 11 },
  { first: 15, second: 1, winner: 1 },
] as const
const SCENES = [
  { scene: "main", who: "the first thread lets", said: "blocked by both" },
  { scene: "thread", who: "a second thread lets", said: "blocked by both" },
  // They are for the second thread alone, so the first one doesn't see them.
  { scene: "to-thread", who: "a second thread lets its own", said: undefined },
] as const
const fatal = SCENES.flatMap(({ scene, who, said }) =>
  PAIRS.map(({ first, second, winner }): Case => {
    const seen = said
      ? `${said}:${WAIT([first, second])}`
      : `the first thread sees: ${first} doesn't wait ${second} doesn't wait`
    return {
      name: `${who} ${first} and ${second} through`,
      script: `watch routing ${scene} ${first} ${second}`,
      out: lines(seen, endedBy(winner)),
    }
  }),
)

/** Each call gives its answer although a handler runs during it, and none runs late. */
const WHILE_CALLING = lines(
  "stat: 0 , late 0",
  "stat of nothing: -1 ENOENT, late 0",
  "access: 0 , late 0",
  "statvfs: 0 , late 0",
  "open: 0 , late 0",
  "fstat: 0 , late 0",
  "close: 0 , late 0",
  "close of a closed one: -1 EBADF, late 0",
  "clock_gettime: 0 , late 0",
  "getpid: 0 , late 0",
  "getpgid: 0 , late 0",
  "pipe: 0 , late 0",
  "close of the pipe: 0 , late 0",
  "dup: 0 , late 0",
  "close of the copy: 0 , late 0",
  "sigprocmask that looks: 0 , late 0",
  "sigpending: 0 , late 0",
  "waitpid without children: -1 ECHILD, late 0",
  "execv of nothing: -1 ENOENT, late 0",
  "posix_spawn of nothing: -1 ENOENT, late 0",
  "each call had to let a handler run: 1",
)

/**
 * What `group-forks` sends to a whole group while one of it forks. Each comes at many moments, some of them inside a `fork`. The core in
 * TypeScript runs only the two that are right at every moment there: an ignored signal does nothing, and one for the parent alone
 * never goes to its child.
 */
const missesSome = "of a signal that comes while a child is made, that child hears nothing there"
const goesOn = "one of a group that is killed while a child is made can still say something there"
const byChance =
  "right there only by chance: a stop that comes before the child has its own group is for good"
const groupForks = [
  { scene: "default", about: "SIGTERM ends every process of a group", onlyInRust: missesSome },
  { scene: "kill", about: "SIGKILL ends every process of a group", onlyInRust: goesOn },
  { scene: "handler", about: "each process handles SIGTERM once", onlyInRust: missesSome },
  { scene: "ignored", about: "nobody minds an ignored SIGTERM" },
  { scene: "stop", about: "SIGSTOP stops every process of a group", onlyInRust: missesSome },
  {
    scene: "continues",
    about: "each process handles SIGCONT once after SIGSTOP",
    onlyInRust: missesSome,
  },
  { scene: "alone", about: "a child doesn't hear of a SIGTERM for its parent alone" },
  {
    scene: "spawn",
    about: "SIGTERM ends every process that posix_spawn starts",
    onlyInRust: missesSome,
  },
  {
    scene: "own-group",
    about: "no child in a group of its own stays stopped",
    onlyInRust: byChance,
  },
  {
    scene: "own-session",
    about: "no child in a session of its own stays stopped",
    onlyInRust: byChance,
  },
].map(({ scene, about, onlyInRust }): Case => ({
  name: `${about}, while one of them makes children`,
  script: `group-forks ${scene}`,
  out: lines("everybody got it once"),
  limitMs: 120_000,
  ...(onlyInRust && { onlyInRust }),
}))

/** What each signal from 1 to 31 does to a program, when it comes in one of four ways. */
const ALL = Array.from({ length: 31 }, (_, at) => at + 1)
const STOPS: readonly number[] = [19, 20, 21, 22]
const QUIET: readonly number[] = [17, 18, 23, 28]
/** Nobody can handle or ignore these. */
const FIXED: readonly number[] = [9, 19]
const [WENT_ON, HANDLED] = ["exited with 7", "exited with 8"]
function byDefault(signal: number): string {
  if (QUIET.includes(signal)) return WENT_ON
  return `${STOPS.includes(signal) ? "stopped" : "ended"} by ${signal}`
}
const WAYS = [
  { way: "sent", about: "another process sends", does: byDefault },
  { way: "raised", about: "a program raises", does: byDefault },
  { way: "handled", about: "has a handler", does: () => HANDLED },
  { way: "ignored", about: "is ignored", does: () => WENT_ON },
] as const
/** Why some cases with threads fail on the new kernel. */
const ONLY_THREAD = "what the only thread sends itself counts as sent to the process"
const WITH_THREADS = "with a second thread a signal ends a stopped process at once"
const LATER = "a handler runs in the next loop or wait, not when an ordinary call returns"
const SLOW_MS = 120_000
const everySignal = WAYS.map(({ way, about, does }): Case => ({
  name: `each signal that ${about}`,
  script: `defaults ${way}`,
  out: lines(...ALL.map((each) => `${each}: ${(FIXED.includes(each) ? byDefault : does)(each)}`)),
  limitMs: SLOW_MS,
}))

const REALTIME = Array.from({ length: 30 }, (_, at) => at + 35)

const LEADER = lines(
  "the job is there: 1, the first thread is gone: 1",
  "the job hears something: 0",
  "exited with 0",
  "then it hears h",
  "then it ends: 1",
)
const KEEPS = "a signal that waits stays when it becomes ignored"
const LOWEST = "it takes the lowest, whoever it was sent to"
/** What `child-flags` says when nothing is left of the flags for SIGCHLD that the program before it had. */
const NO_CHILD_FLAGS = lines(
  "SIGCHLD: default, flags 0",
  "a child: exited with 3",
  "another one: stopped by 19, SIGCHLD waits: 1",
)
const KEEPS_FLAGS = "the next program keeps the flags for SIGCHLD"
/** To ignore it isn't a flag. That stays, and takes the children away. */
const STILL_IGNORED = lines("SIGCHLD: ignored, flags 0", "a child: ECHILD")
const childFlags = [
  { way: "child-flags exec", starts: "exec starts" },
  { way: "child-flags spawn", starts: "posix_spawn starts" },
  { way: "child-flags-by-thread", starts: "a second thread starts with exec" },
].flatMap(({ way, starts }): readonly Case[] => [
  {
    name: `a program that ${starts} can wait for its children after SA_NOCLDWAIT`,
    script: `${way} wait`,
    out: NO_CHILD_FLAGS,
    fails: { typescript: KEEPS_FLAGS },
  },
  {
    name: `a program that ${starts} hears of stops after SA_NOCLDSTOP`,
    script: `${way} stop`,
    out: NO_CHILD_FLAGS,
    fails: { typescript: KEEPS_FLAGS },
  },
  {
    name: `a program that ${starts} has no children to wait for when SIGCHLD was ignored`,
    script: `${way} ignored`,
    out: STILL_IGNORED,
  },
])
const cases: readonly Case[] = fatal.concat(everySignal, childFlags, groupForks, [
  {
    name: "a parent that ignores SIGCHLD isn't sent one, though it blocks it too",
    script: "ignored-child",
    out: lines(
      "stopped by 19: SIGCHLD waits: 0",
      "continued: SIGCHLD waits: 0",
      "ECHILD: SIGCHLD waits: 0",
    ),
    fails: { typescript: "it finds the signal waiting" },
  },
  {
    name: "of several signals the lowest comes first, and each once",
    script: "pending order",
    out: lines("the lowest first, and each once: 2 13 15"),
  },
  // docs/host-abi.md: `claim_signal` takes the lowest. Linux takes SIGSEGV and its like first.
  {
    name: "a signal for a fault waits its turn when it has a handler",
    script: "pending faults",
    out: lines("both have a handler: 1 31"),
    fails: { linux: "it takes signals for faults first" },
  },
  {
    name: "what the first thread sent itself comes before what the process got",
    script: "pending own",
    out: lines("the second one to itself: 15 1"),
    fails: { today: LOWEST, typescript: LOWEST },
  },
  {
    name: "the same signal waits once for the thread and once for the process",
    script: "pending two-sets",
    out: lines("one for the thread and one for the process: 10 10"),
    fails: { typescript: "with one thread it keeps only one of both" },
  },
  {
    name: "ignoring a signal drops it although it is blocked",
    script: "pending ignore",
    out: lines("pending 1, then ignored 0", "ignoring a blocked signal drops both: nothing"),
    fails: { typescript: KEEPS },
  },
  {
    name: "an ignored signal waits while it is blocked, and goes when it is let through",
    script: "pending unblock",
    out: lines(
      "ignored but blocked: pending 1",
      "unblocking an ignored signal: nothing",
      "pending 0",
      "and a later handler sees: nothing",
    ),
  },
  {
    name: "a default that does nothing drops what waits",
    script: "pending default",
    out: lines(
      ...QUIET.flatMap((each) => [`${each} after its default is back: pending 0`, "then: nothing"]),
    ),
    fails: { typescript: KEEPS },
  },
  {
    name: "a default that ends the program keeps what waits",
    script: "pending keep",
    out: lines("a default that ends keeps it: pending 1", "ended by 15"),
  },
  {
    name: "a handler for one time leaves the second signal to the default",
    script: "pending once",
    out: lines("the first one: 10", "the second one: ended by 10"),
  },
  {
    name: "a handler keeps out of the locals of a function that it interrupts",
    script: "keeps-locals",
    out: lines("locals: kept", "locals aligned to 128: kept"),
    fails: { new: "the C library's dispatcher writes right below the stack pointer" },
  },
  {
    name: "a handler that jumps out leaves the stack as deep as it was",
    script: "keeps-locals jumps",
    out: lines("every jump left the stack as deep as before"),
  },
  {
    name: "each change of the mask, and one that isn't there",
    script: "pending mask",
    out: lines(
      "all of INT, QUIT, KILL and STOP: done, blocked: 1 1 0 0",
      "without INT: done, blocked: 0 1 0 0",
      "INT too: done, blocked: 1 1 0 0",
      "only QUIT: done, blocked: 0 1 0 0",
      "a change that isn't there: EINVAL, blocked: 0 1 0 0",
    ),
  },
  {
    // docs/host-abi.md: a signal's number is checked before the process is looked for. BSD does the same.
    name: "a wrong signal for nobody",
    script: "kill-zero nobody",
    out: lines("a wrong signal for nobody: EINVAL"),
    fails: { linux: "Linux looks for the process first and says ESRCH" },
  },
  {
    name: "a program may signal its parent and its siblings",
    script: "relatives",
    out: lines(
      "0 to its parent: sent",
      "0 to its sibling: sent",
      "SIGUSR1 to its parent: sent",
      "SIGTERM to its sibling: sent",
      "exited with 0",
      "ended by 15",
    ),
    fails: { today: "docs/host-abi.md: only itself and those that it started" },
  },
  {
    name: "a thread's own signal ends the program before one of the process",
    script: "watch routing own 31 15",
    out: lines(`both sent:${WAIT([31, 15])}`, endedBy(15)),
    fails: { typescript: "it takes a SIGSYS of the process first" },
  },
  {
    // With one thread the new kernel counts both as sent to the process, so only this case shows the order alone.
    name: "the same beside a second thread",
    script: "watch routing own-of-two 31 15",
    out: lines(`both sent:${WAIT([31, 15])}`, endedBy(15)),
    fails: { typescript: "it takes a SIGSYS of the process first" },
  },
  {
    name: "a signal that every thread blocks waits, and acts when one lets it through",
    script: "watch routing thread 15",
    out: lines("blocked by both: 15 waits", endedBy(15)),
  },
  {
    name: "a signal that one thread blocks and another doesn't acts at once",
    script: "watch routing one-blocks 15",
    out: lines(endedBy(15)),
  },
  {
    name: "a stop signal that one thread blocks and another doesn't stops the process",
    script: "watch routing one-blocks 20",
    out: lines(
      "stopped by 20",
      "blocked by one of two: 20 doesn't wait",
      "it goes on",
      "exited with 0",
    ),
  },
  {
    name: "a fatal signal let through with a stop waits for SIGCONT",
    script: "watch routing thread 24 20",
    out: lines(`blocked by both:${WAIT([24, 20])}`, "stopped by 20", "ended by 24"),
    fails: { typescript: WITH_THREADS },
  },
  {
    name: "of two stops let through together the lower one stops, and SIGCONT drops the other",
    script: "watch routing thread 21 20",
    out: lines(`blocked by both:${WAIT([21, 20])}`, "stopped by 20", "it goes on", "exited with 0"),
  },
  {
    name: "a handler of a signal let through with a stop runs after the stop",
    script: "watch routing caught 20 12",
    out: lines(
      `blocked by both:${WAIT([20, 12])}`,
      "stopped by 20",
      "handled in the second thread",
      "it goes on",
      "exited with 0",
    ),
  },
  {
    name: "a stop that nobody would end is dropped, and the next signal acts",
    script: "watch -s routing alone 24 20",
    out: lines(`blocked by both:${WAIT([24, 20])}`, endedBy(24)),
  },
  {
    name: "a stopped process whose parent leaves goes on, and the signal that waited ends it",
    script: "watch -l routing held 24 20",
    out: lines(`blocked by both:${WAIT([24, 20])}`, "stopped by 20", "ended by 24"),
    fails: { typescript: WITH_THREADS },
  },
  {
    name: "a stopped process whose parent leaves goes on, and the signal that waited runs its handler",
    script: "watch -l routing held-caught 24 20",
    out: lines(`blocked by both:${WAIT([24, 20])}`, "stopped by 20", "it says h", "exited with 0"),
  },
  {
    name: "the end of a child reaches the thread that lets SIGCHLD through",
    script: "routing child",
    out: lines(
      "handled 1, in the first thread 0",
      "from the child 1, which exited with 3",
      "it goes on",
    ),
  },
  {
    name: "a signal of the process that waits when a second thread starts a program ends the new one",
    script: "watch exec-by-thread fatal",
    out: lines(
      "the old program has: TERM 1, TSTP 1",
      "the new program has: TERM 1, TSTP 1",
      endedBy(15),
    ),
  },
  {
    name: "a stop that waits when a second thread starts a program stops the new one",
    script: "watch exec-by-thread stop",
    out: lines(
      "the old program has: TERM 0, TSTP 1",
      "the new program has: TERM 0, TSTP 1",
      "stopped by 20",
      "it goes on",
      "exited with 0",
    ),
  },
  {
    name: "a handler doesn't reach the program that a second thread starts, but its signal does",
    script: "watch exec-by-thread caught",
    out: lines(
      "the old program has: TERM 1, TSTP 1",
      "the new program has: TERM 1, TSTP 1",
      endedBy(15),
    ),
  },
  {
    name: "signals of the first thread alone go when a second one starts a program",
    script: "watch exec-by-thread own",
    out: lines(
      "the old program has: TERM 1, TSTP 1",
      "the new program has: TERM 0, TSTP 0",
      "it goes on",
      "exited with 0",
    ),
  },
  {
    name: "a signal for the first thread alone stays there while it blocks it",
    script: "routing to-main 10",
    out: lines(
      "sent to the first thread: 10 waits",
      "handled meanwhile 0",
      "handled 1, in the first thread 1",
      "it goes on",
    ),
  },
  {
    name: "a stop and SIGCONT for the first thread alone drop each other and stay there",
    script: "routing to-main 20 18",
    out: lines(
      "sent to the first thread: 20 waits 18 doesn't wait",
      "sent to the first thread: 20 doesn't wait 18 waits",
      "handled meanwhile 0",
      "handled 1, in the first thread 1",
      "it goes on",
    ),
  },
  {
    name: "a second thread sends the first one a stop and SIGCONT, and its own wait gets neither",
    script: "routing second-sends 20 18",
    out: lines(
      "the second thread gets nothing: EAGAIN",
      "the first thread has: 20 doesn't wait 18 waits",
      "handled meanwhile 0",
      "handled 1, in the first thread 1",
      "it goes on",
    ),
  },
  {
    name: "what the first thread raises and blocks stays there, a SIGCHLD and a stop too",
    script: "routing main-raises 10 17 20",
    out: lines(
      "raised by the first thread: 10 waits 17 waits 20 waits",
      "handled meanwhile 0",
      "handled 3, in the first thread 3",
      "it goes on",
    ),
  },
  {
    name: "a second thread that raises a stop stops the process",
    script: "watch routing thread-raises 20; watch routing thread-raises 15",
    out: lines("stopped by 20", "it goes on", "exited with 0", "ended by 15"),
  },
  {
    name: "an ignored signal goes once one thread would take it",
    script: "for signal in 10 17 28 23 18; do routing ignored $signal; done",
    out: lines(
      "blocked by one of two: 10 doesn't wait",
      "handled 0",
      "it goes on",
      "blocked by one of two: 17 doesn't wait",
      "handled 0",
      "it goes on",
      "blocked by one of two: 28 doesn't wait",
      "handled 0",
      "it goes on",
      "blocked by one of two: 23 doesn't wait",
      "handled 0",
      "it goes on",
      "blocked by one of two: 18 doesn't wait",
      "handled 0",
      "it goes on",
    ),
  },
  {
    name: "an ignored signal that every thread blocks waits for sigtimedwait",
    script: "routing all-ignore 10",
    out: lines("blocked by both: 10 waits", "the thread takes 10, then EAGAIN", "it goes on"),
  },
  {
    name: "a stop that is dropped leaves the one that the first thread has for itself",
    script: "watch -s routing alone-own 20",
    out: lines(
      "handled meanwhile 0, in the first thread: 20 waits",
      "handled 1, in the first thread 1",
      "it goes on",
      "exited with 0",
    ),
  },
  {
    name: "a signal that comes while a thread ends isn't lost",
    script: "routing taker-ends",
    out: lines("handled 40 of 40", "it goes on"),
  },
  {
    name: "the next thread takes a signal when the first that would is gone",
    script: "routing next",
    out: lines(
      "the first two took 2, the one that blocks it 0, pending 1",
      "then the last one took 1",
      "it goes on",
    ),
  },
  {
    name: "a signal that waited before it had a handler reaches the thread that lets it through",
    script: "routing late-handler 28",
    out: lines("blocked by both: 28 waits", "handled 1, in the first thread 0", "it goes on"),
  },
  {
    name: "a timer's signal reaches the thread that lets it through",
    script: "routing timer",
    out: lines("handled 1, in the first thread 0", "it goes on"),
  },
  {
    name: "a value sent with sigqueue reaches the thread that lets the signal through",
    script: "routing queued",
    out: lines(
      "handled 1, in the first thread 0",
      "its value is 42, its own 1, pending 0",
      "it goes on",
    ),
    fails: { new: "sigqueue is missing" },
  },
  {
    name: "sigtimedwait in a second thread",
    script: "routing wait",
    out: lines(
      "nothing comes: EAGAIN",
      "17, an exit 1, with 3",
      "a handler for another signal: EINTR, handled 1",
      "it goes on",
    ),
  },
  {
    name: "a wait in a second thread takes its own signal first, then the one of the process",
    script: "routing own-wait 10 12",
    out: lines("it takes 12", "it takes 10", "then EAGAIN", "it goes on"),
    fails: { typescript: "it takes the lowest number, whoever got it" },
  },
  {
    name: "a wait in a second thread takes only its own signal, not the one of the first",
    script: "routing not-theirs 10 18",
    out: lines(
      "nothing comes: EAGAIN",
      "it takes 10",
      "nothing comes: EAGAIN",
      "handled 2, in the first thread 2",
      "it goes on",
    ),
  },
  {
    name: "no signal is lost that comes as a second thread begins to wait",
    script: "routing wait-often 10",
    out: lines("taken 100 of 100", "it goes on"),
  },
  {
    name: "handlers belong to the process, whichever thread sets them",
    script: "routing actions",
    out: lines(
      "the first thread uses the handler of the other: 1",
      "then it ignores it: 1",
      "it goes on",
    ),
  },
  {
    name: "a second thread that aborts runs the handler first",
    script: "watch routing abort",
    out: lines("the handler of SIGABRT returns", endedBy(6)),
    fails: { today: "only an abort of the first thread runs the handler" },
  },
  {
    name: "a job hears SIGHUP when the leader of its session ends",
    script: "leader alone",
    out: LEADER,
    fails: { today: "the job hears no SIGHUP, against docs/host-abi.md" },
  },
  {
    name: "it hears nothing when only the leader's first thread ends",
    script: "leader",
    out: LEADER,
    fails: { today: "the job hears no SIGHUP, against docs/host-abi.md" },
  },
  {
    name: "while-calling",
    script: "while-calling",
    out: WHILE_CALLING,
    fails: { new: LATER },
  },
  {
    name: "a second thread makes the calls while signals come",
    script: "while-calling thread",
    out: WHILE_CALLING,
    fails: { new: LATER },
  },
  {
    name: "a program goes on when a signal comes in the middle of malloc",
    script: "while-allocating",
    out: lines("heard all, not allocated: 0"),
  },
  {
    name: "a timer's signal has its value",
    script: "timers wait",
    out: lines("14, from a timer 1, with 42, rung too often 0"),
    fails: { new: "the timers of POSIX are missing" },
  },
  {
    name: "a stop from a timer is dropped with the one beside it",
    script: "watch -s timers alone",
    out: lines("pending 0", "handled later 0", "exited with 0"),
    fails: { new: "the timers of POSIX are missing" },
  },
  {
    name: "SIGCONT drops a stop from a timer too",
    script: "watch timers job",
    out: lines("stopped by 20", "pending 0", "handled later 0", "exited with 0"),
    fails: { new: "the timers of POSIX are missing" },
  },
  {
    name: "of two stops the second one goes when the parent leaves, also the one of a timer",
    script: "watch -l timers orphan",
    out: lines("stopped by 20", "it says p", "it says n", "it says 0", "exited with 0"),
    fails: { new: "the timers of POSIX are missing" },
  },
  {
    name: "of two stops the second one goes when the parent leaves",
    script: "watch -l timers orphan-plain",
    out: lines("stopped by 20", "it says p", "it says n", "it says 0", "exited with 0"),
  },
  {
    name: "what is pending for a thread, for the process and from timers",
    script: `program=$(command -v main-pending)
for mode in separate shared exec-process timers withdrawn ignored; do echo $mode; $program $mode; done`,
    out: lines(
      "separate",
      "pending 1",
      "delivered 2",
      "tkill 0",
      "queue 42",
      "shared",
      "thread pending 1",
      "thread took queue 42",
      "thread pending 0",
      "thread again 0",
      "main pending 1",
      "delivered 1",
      "tkill 0",
      "exec-process",
      "after pending 1",
      "after delivered 1",
      "timers",
      "delivered 3",
      "user 0",
      "timer 1",
      "timer 2",
      "withdrawn",
      "disarmed 0 pending 0",
      "overrun 0",
      "rearmed 0 pending 0",
      "deleted 0 pending 0",
      "left queue 42",
      "more 0",
      "ignored",
      "took timer 1",
      "pending 1",
      "unblocked pending 0",
      "ignored pending 0",
    ),
    fails: { new: "sigqueue and the timers of POSIX are missing" },
  },
  {
    name: "what waits for the first thread stays when it starts a program itself",
    script: "$(command -v main-pending) exec-main",
    out: lines("after pending 1", "after delivered 1"),
  },
  {
    name: "what pthread_kill sent to the only thread goes when a later one starts a program",
    script: "$(command -v main-pending) exec-thread",
    out: lines("after pending 0", "after delivered 0"),
    fails: { typescript: ONLY_THREAD },
  },
  {
    name: "SIGPIPE and raise name the program itself as the sender",
    script: "main-pending written",
    out: lines("blocked 2", "user own 1", "tkill own 1", "user own 1"),
    fails: { new: "they name nobody, and raise looks like kill" },
  },
  {
    name: "a stop that waited holds as soon as the program lets it through",
    script: "stop-at-once waits",
    out: lines("stopped 100 of 100"),
  },
  {
    name: "one thread takes the process's signal, and a ready descriptor goes before it",
    script:
      "for mode in any unblock wait raise ready; do echo $mode; main-signals $mode; done; main-sigwait",
    out: lines(
      "any",
      "handled on worker",
      "unblock",
      "pending in main 1",
      "handled on worker",
      "wait",
      "worker waited for 10, code 0",
      "raise",
      "pending in main 1 1",
      "SIGCHLD ran on main, SIGTSTP ran on main",
      "ready",
      "poll 0: 1 ready, 1 handled",
      "poll -1: 1 ready, 2 handled",
      "select 0: 1 ready, 3 handled",
      "select -1: 1 ready, 4 handled",
      "epoll_wait 0: 1 ready, 5 handled",
      "epoll_wait -1: 1 ready, 6 handled",
      "waited for SIGUSR1: 1, SIGTERM pending: 1",
    ),
  },
  {
    name: "masks, handlers, exec and abort",
    script: `guest=$(command -v main-guest)
for mode in blocked-default blocked-handler abort-plain abort-blocked abort-ignored abort-handler \\
  spawn exec-ignore reset-handler stop-query exec-mask-usr1 exec-mask-int exec-mask-chld
do echo $mode; watch $guest $mode; done`,
    out: lines(
      "blocked-default",
      "survived",
      "pending 1",
      "ended by 2",
      "blocked-handler",
      "held 0 pending 1",
      "delivered 1 pending 0",
      "exited with 0",
      "abort-plain",
      "ended by 6",
      "abort-blocked",
      "ended by 6",
      "abort-ignored",
      "ended by 6",
      "abort-handler",
      "handler",
      "ended by 6",
      "spawn",
      "child usr2 1 term 0",
      "child ended -15",
      "exited with 0",
      "exec-ignore",
      "inherited ignore",
      "still ignored 0",
      "exited with 0",
      "reset-handler",
      "handler",
      "reset 1",
      "exited with 0",
      "stop-query",
      "query 0 default 1",
      "set -1 einval 1",
      "exited with 0",
      "exec-mask-usr1",
      "default 1 blocked 1 pending 1",
      "ended by 10",
      "exec-mask-int",
      "default 1 blocked 1 pending 1",
      "ended by 2",
      "exec-mask-chld",
      "default 1 blocked 1 pending 1",
      "unblocked pending 0",
      "exited with 0",
    ),
  },
  {
    name: "what a change of handler does to a signal that waits",
    script: "main-guest disposition-change",
    out: lines(
      "term pending 1",
      "term after ignore 0",
      "usr2 after default 1",
      "usr2 handled 1",
      "chld pending 1",
      "chld after default 0",
      "handled 1",
    ),
    fails: { typescript: KEEPS },
  },
  {
    name: "the first signal without a name of its own",
    script: "watch main-guest first-realtime",
    out: lines("add 0 full 32 0 33 0 35 1", "pending 1", "del 0 member 0", "ended by 35"),
    fails: { new: "signals 33 to 64 are missing" },
  },
  {
    name: "signals 35 to 64 end a program",
    script: "realtime",
    out: lines(
      ...REALTIME.map((each) => `${each} raised: ended by ${each}, sent: ended by ${each}`),
      "a stopped one ends by the lowest",
      "stopped by 19",
      "ended by 15",
    ),
    fails: { new: "signals 33 to 64 are missing" },
    limitMs: SLOW_MS,
  },
  {
    // docs/host-abi.md: one of each waits, and it keeps its first value.
    name: "of signals 35 to 64 one of each waits too",
    script: "realtime queue",
    out: lines("40 and 41 with the values 1 to 3 give 40=1 41=1"),
    fails: { new: "signals 33 to 64 are missing", linux: "all of them wait" },
  },
  {
    name: "a signal ends a sleep of any length, and what is left is never negative",
    script: "long-sleep",
    out: lines(
      "a hundred years: EINTR, what is left is right",
      "a thousand years: EINTR, what is left is right",
      "the most seconds that there are: EINTR, what is left is right",
    ),
  },
  {
    name: "a file that is no program",
    script: "start-errors text",
    out: lines("a file that is no program: ENOEXEC"),
    fails: { today: "it says EACCES, against docs/host-abi.md" },
  },
  {
    // docs/host-abi.md: only what a `sigqueue`, a thread or a child sends has a sender.
    name: "sigwaitinfo says that a signal came from kill, but not who sent it",
    script: "sigwait sender",
    out: lines("10 sent with kill: 1, by the parent: 0", "exited with 0"),
    fails: { linux: "it names the sender" },
  },
  {
    name: "a stop with a handler waits while the program starts another one, and stops that",
    script: "watch -c own-exec",
    out: lines(
      "a program that isn't there: -1 ENOENT",
      "the old one: handler 1, blocked 1, pending 1",
      "the new program: handler 0, blocked 1, pending 1",
      "stopped by 20",
      "continued",
      "exited with 42",
    ),
  },
  {
    // docs/host-abi.md: `exec` keeps the signal and drops the value.
    name: "a signal from sigqueue has no value any more in the next program",
    script: "queued exec",
    out: lines("in the new program", "pending 1", "it is: 12 without a value"),
    fails: { new: "sigqueue is missing", linux: "the value stays" },
  },
  {
    name: "sigqueue: a signal that brings a value",
    script: "queued",
    out: lines(
      "nothing to itself: sent",
      "nothing to nobody: ESRCH",
      "its group: ESRCH",
      "everybody: ESRCH",
      "a group: ESRCH",
      "a wrong signal to its group: ESRCH",
      "a wrong signal: EINVAL",
      "a handler gets 77, queued 1, its own 1",
      "the first one stays: 10 with 1, its own 1",
      "and the second is dropped: EAGAIN",
      "kill: 10 without a value",
      "ignoring it drops the value: EAGAIN",
      "the next one has its own: 10 with 4, its own 1",
      "40 is ignored: pending 0, the next one: 40 with -9, its own 1",
      "a pointer arrives: 1, its user 1",
      "signalfd: whole 1, 12 with -5, queued 1, its own 1, its user 1",
      "its pointer has the same bits: 1, pending after it 0",
      "a child gets 6, from its parent 1",
      "ended by 15",
    ),
    fails: { new: "sigqueue is missing" },
  },
  {
    name: "the record for a handler keeps within the 24 bytes of older programs",
    script: "main-siginfo",
    out: lines(
      "handler: signal=10 code=0 value=0 overwritten=0",
      "handler: signal=10 code=-1 value=41 overwritten=0",
      "sigtimedwait: signal=12 code=0 value=0 overwritten=0",
      "sigtimedwait: signal=12 code=-1 value=41 overwritten=0",
    ),
    fails: { linux: "it calls the kernel's imports itself", new: "sigqueue is missing" },
  },
])
export default cases
