# Development

How to build, check and change Waffle. For using it, start with [Getting started](getting-started.md).

The repository root is a private Bun workspace. `packages/waffle` contains
`@waffle-os/runtime`. Browser and Bun imports resolve to TypeScript. Node
imports resolve to generated files. See [architecture](architecture.md).

## Set up

You need [Bun](https://bun.sh) and the Rust toolchain pinned in `rust-toolchain.toml`. Building wafflify for WebAssembly and the kernel's core in Rust also need `rustup target add wasm32-unknown-unknown`. CI uses Bun 1.4.4. From the repository root:

```sh
bun install --frozen-lockfile
bun install --cwd site --frozen-lockfile
bun run prepare:package
```

`bun run prepare:package` writes the Node entry points under `packages/waffle/dist/`. `packages/waffle/dist/` is ignored, and CI fails if `git ls-files packages/waffle/dist` lists anything.

## Check your change

Run the local checks from the repository root. [Quality gates](quality.md) explains which checks CI selects for a change.

```sh
bun run quality
bun run test
bun run size
```

- `bun run quality` runs lint, format check, three TypeScript configurations, the landing site's type check, unused-code detection, duplicate detection and the probes that prove each gate fails when it should. [Quality gates](quality.md) lists what each one covers.
- `bun run test` runs the unit tests and gives each test 30 s, unless it sets its own limit, before it counts as hung. CI uses the same limit. To run one file, pass its path: `bun test packages/waffle/tests/runtime-size.test.ts`. The limit is the same then, because both `bunfig.toml` load `packages/waffle/scripts/hang-cap.ts`.
- `bun run size` measures what a page loads of the runtime. Bun builds minified browser ESM, and JavaScript is measured with gzip level 9.
- `bun run size:gpu` measures the gzip sizes of the display owner, split display service (static dependency closure without lazy WebGPU replay), GPU guest, and full display/GPU service bundles. CI combines the four measurements in the core job summary and compares each result with the pull request merge base.
- `bun run --cwd packages/waffle format` rewrites files that `bun run format:check` rejects. The formatter covers every page in `docs/`, so run it after editing Markdown.
- `bun run test:ci` checks which paths trigger which CI jobs.
- `bun run check:tools` and `bun run test:tools` type-check and run the kernel tool and release script tests (`scripts/runtime-release.test.ts`, `scripts/npm-release-archive.test.ts`, `tools/node-scripts.test.ts`, `tools/linked-artifacts.test.ts`, `tools/program-build-tools*.test.ts`, `tools/wafflify-measure.test.ts`, and `tools/program-release.test.ts`).
- `bun run test:program-sdk` runs the provisioned program SDK tests (optimizer, name-section stripping, derivation, Wafflify CLI, and WASI command harness) with `WASI_SDK_PATH` and `WASM_OPT`.

Upstream WASI program recipes (`coreutils`, `findutils`, `grep`, `ripgrep`, `sed`, `awk`, `diffutils`, `jq`, `tar`, `git-wasi`, and `python`) live in [`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes), which consumes `@waffle-os/runtime/tooling` and the static `wafflify` CLI.

### Replay a property test

Tests import fast-check from `@shaulavo/standards/dist/fast-check.js`. Run the failing file with
the same lockfile, for example `bun test tools/waffle-sim/tests/campaign.test.ts`. Each property
has a fixed seed. To jump to the reduced case, temporarily set `seed` and `path` in that test's
`fc.assert` options to the values in the failure report and add `endOnFailure: true`. Keep the
generator and its other options unchanged. Once you understand the failure, save the case as
a regression test and remove the replay options.

### Simulate crashes from a seed

`tools/waffle-sim/` runs shipped TypeScript inside one Bun process on a virtual clock. Every page
and Worker gets its own module state and only the browser globals on `allowlist.ts`. A 64-bit seed
decides the workload, the order of events, the delays and the faults, so one seed always gives the
same run. A test that calls `testSeeds` plays the first of its seeds once more in another process and
compares the hashes. When they differ, something of the machine or of the process got into the run,
such as a path or an address.

The suites in `packages/waffle/tests/sim/disk/` have the file store's volume, which is one file on disk
(`packages/waffle/store/disk/`):

- `disk` runs programs in one or more tabs while the disk loses, tears and refuses writes. It compares
  every mount with a model. `cases.ts` has the histories that somebody wrote down. Most of them name what a
  fault or the end of a tab is to hit, such as the flush of a new tree's root record. `aims.ts` tells that
  from the bytes, so a new kind of block has to be added there. What an `fsync` has called saved has to be
  there after a power cut. `doubt.ts` has the one exception: a block that a failed flush has lost, and that the
  device does not give any more. It may be missing when the page had heard of the doubt before that answer,
  and until it is written again or another file has it. For a block that the same mount has written, the `fsync` has to fail instead.
  `heard.ts` lists what programs and the page hear in those cases.
- `disk-order` has a disk that says a flush is done and still loses it. `disk-torn` and
  `disk-torn-order` tear root records.
- `disk-late` and its variants have one volume on such a disk, with a second power cut, an ended Worker
  or a volume that is nearly full.
- `disk-turns` and its variants have three tabs that take the volume from each other. `disk-roots` has
  the two root records alone.
- `disk-fixed` and `disk-left-out` are short histories, most of them with every power cut that matters.
  Some have a full volume, and one a page that has no time to answer the disk Worker.

The suite `tabs` in `packages/waffle/tests/sim/tabs/` has up to four tabs that share a workspace. They are
hidden, stopped, kept for the way back, closed and ended, and the site's data is cleared. Each page has the
kernel's own presence, start, parking and end, and each disk Worker its own locks, files and loop. The tables
and the programs are missing, and what is saved is one record. The rules in `rules.ts` ask the browser's lock
who has the volume, and never the page. Two things that Chromium before 161 does aren't there: it deletes new
files when a page from before a clear closes its old ones, and it refuses all files when somebody asks for the
site's folder while such an old file is still open. `cases.ts` has short histories of what was wrong once and
of planted faults. Where something has to happen within a few milliseconds, `written.ts` says how long
everything takes and moves one step or one message, so that no history depends on a certain seed.

`disk/known.ts` lists what is wrong in the volume and not repaired yet. A test fails as soon as one of those
is gone, so that the repair takes it off the list.

```sh
bun run sim --seeds 0..99 --jobs 2          # search a range of seeds
bun run sim --suite disk --seed 0x40        # repeat one seed
bun run sim --suite disk-late --mutant freed-block-used-at-once   # plant a fault that has to be found
bun run sim --trace failure.min.jsonl       # repeat a recorded run, event for event
bun run test:sim                            # the simulator's own tests and all suites, as CI runs them
bun run sim:long --jobs 4                   # what takes too long for CI, see below
```

A failure names the promise that broke. The command prints two traces: the run of the seed, and
the smallest case that fails in the same way. `--trace` stops at the first line that differs. The
top line names the build, so a trace only replays on the code that made it. Its seed and input still
show the case after the code changes.

A campaign also fails when a declared check never ran or a declared rare state was never reached.

When a program needs another browser global, add it to `allowlist.ts` together with its simulated
version. Never let a program reach the host.

### Simulate threads from a seed

The page and its Workers share memory, and some code only goes wrong when one of them comes between two
steps of another. `tools/waffle-sim/threads/` looks for that. Each actor is a real thread on real shared
memory, but they go on one at a time. Before it reads or writes that memory, an actor asks a scheduler, which
may let another one go on, hold this one up, or end it. Sleeps, wakes, timers, messages and the clock come
from the scheduler too, so a seed gives the same run again. The end of this section says which accesses the
scheduler does not notice.

The suites in `packages/waffle/tests/sim/lock/` have the kernel's lock:

- `lock-turns` has writers that release the lock between steps. It checks that Workers mark the lock
  before they sleep, that a release wakes a waiter and that the page retries without blocking. A writer
  can win the lock again before a waiter runs. Each sleeper checks again after at most 50 ms of sleep.
- `lock-lives` gives the same few process numbers to one Worker after the other. Some of them end in the
  middle of a change, and the page undoes what they leave half done. For others only the call breaks down, as
  with a full stack, or a change of the page throws halfway. Then the lock has to be free again at once, with
  nothing changed.
  A Worker that was told to stop may go on until it is ended. In half of the runs it asks whether it was told so
  before it tidies up, as the kernel's host does after a broken call. If it was, it leaves everything to the
  page, also the lock, and the rules notice when it still changes the tables or tidies up all the same. In the
  other runs it tidies up without asking, as the kernel does when a change breaks down in what follows it. It
  may also want to free files that nothing names any more. It must not change the tables beside somebody else
  then. In some runs even its end is an error that its code can catch. WebKit was not seen to do that, but the
  lock has to hold all the same.

Neither suite checks when a call of the page gives up that has a time limit.

Some mistakes need several threads at one certain step each, and hardly any seed brings that about. For those,
`orders.ts` beside each suite writes the orders down. In `lock/turns/` somebody ends or stands still in the
middle of a long write, at one step after the other. In `lock/lives/` a Worker wins the lock once more after
it was told to stop, while another one waits. Or it is the only one, and leaves the lock taken for good in a
system that the page has given up. That list is short, and `test:sim` goes through it to the end. In three
more lists such a Worker still tidies up or frees files, and the page or another Worker goes on in the middle
of that. In another list a Worker ends before each access of its change, and the page stands still before each
access until it has the lock, while another Worker asks for it. That list is short too, and `test:sim:rust`
goes through it, because seeds hardly ever find one of the faults planted in Rust. In one more the end of that
Worker is an error that its code catches, so it tidies up by itself. Both commands go through that list,
because few seeds come to it. The long lists take minutes. `test:sim` uses some of them to find planted
faults, and `sim:long` goes through all of them to the end.

The suites in `packages/waffle/tests/sim/parts/` have one part of the kernel each, on its real tables:

- `mask` has a thread that holds a signal back and lets it in again, several times, while another process
  sends it that signal once. `mask/orders.ts` lets each of the two go on in the middle of the other one's calls.
- `fork-signals` has a process that forks, while another one sends a signal to it or to its whole group. The
  signal ends the process, stops it, has a handler or is held back. A child has to get what comes for the
  group from the moment its parent began `fork`, and once. A parent that has to end makes no child. In
  `fork-signals/orders.ts` the signal comes at each step of the change that makes the child. The child can also
  come from `posix_spawn` with a group of its own. When its parent's group is stopped and goes on, that child
  must not stay stopped. This suite is only for the core in Rust.
- `families` has a parent with one to three children. It waits for one of them, for any of them or for a
  group, also with `WNOHANG`. Some children exit by themselves, others get a signal. One may leave a child
  of its own for process 1 to collect. The parent can ignore SIGCHLD, handle it or block it until later.
  The checks know the family from the start and follow the order in which calls give back the lock. They
  check each answer, including each decision to sleep. Every wait has to finish.
  In `families/orders.ts` a child ends between the parent's last look and its sleep, or a Worker ends
  before each access of `exit` and the page buries it. In one order a grandchild ends first. Process 1
  sleeps in a wait for any child and must wake when it inherits the dead grandchild.
  In another family the parent waits for a stop, sends SIGCONT and waits for the child to continue.
  After each wait it asks again with `WNOHANG`. It must get an empty answer. With one child and a
  handler, it also checks for SIGCHLD after each change, before the next can happen.
  In a process with two threads, a signal comes as the only thread that lets it in blocks it and leaves.
  If the sender was through before the call began, that thread has to handle
  it first. Otherwise the other thread can still take it when it lets it in. Or that one sleeps until the
  signal comes, as in `sigwait`, and has to be woken when the first one leaves without it. Between them they
  must handle each signal exactly once.
- `fast-calls` has Workers that copy and close descriptors, while the page ends one of them or gives up all.
  In some runs a call breaks down halfway, and what tidies up after it may break down too.
  `fast/orders.ts` ends that one before each access of a call, or lets it go on after it was told to stop,
  while another one takes the lock over from it.
- `pipe` has writers, readers, and a process that takes the blocks of empty pipes. Its checks know from the
  scheduler where each call has put its bytes, so they can say what every reader has to get, and whether
  somebody sleeps on although there are bytes or room for it. Whenever somebody gives the lock back, the pipe
  has to have as much room as it says. In `pipe/orders.ts` one goes on in the middle of the other one's
  calls: a reader and a writer, also one that never waits, or a writer and whoever takes the pipe's block. In
  one more list the pipe gets a block while a writer waits for room. In some runs all readers leave and
  writers have to hear of that, or a process ends in the middle of a call and the page takes back what it had
  begun. In others the page is one of the readers. With the core in Rust it copies long pieces from the ring
  by itself, without the lock, and then asks whether they were still there. An end of the pipe can also be
  open with `O_NONBLOCK` from the start. Then a call there may not sleep, and may only be turned away when
  nothing goes.
- `fifo` has processes that open a named pipe to read, write or do both, with and without `O_NONBLOCK`.
  They send pairs of bytes, close and open again. A Worker may end in any call. The simulator sees which
  files the processes hold at each committed change. Two ends that were open together on the same inode
  have met, even if one closes before the other runs again. The checks remember that visit without looking
  at the FIFO's open counts. They also check the bytes, end of input, `EPIPE`, and `ENXIO` for a nonblocking
  writer without a reader. In `fifo/orders.ts` the other end comes and goes, or a Worker ends, at each
  access of an open. In one order a reader sleeps in `open`, somebody removes the name and makes another
  FIFO there, and a writer opens the new one. The first reader must still be waiting when the page ends it.
  An `O_RDWR` open wakes a waiting reader in one order and a waiting writer in another. A separate order
  sends a signal to a waiting reader and its handler interrupts the call.
- `epoll` has a program that adds, changes or drops one watch of an epoll, or reads the bytes that all
  watches wait for. Its parent has to hear of what there was before, or of what there is after that. One of
  the two may end in the middle. `epoll/orders.ts` ends the program before each access of every change, and
  in one list the parent before each access while it waits for news.
- `file-locks` has programs that lock files and bytes of them, wait for each other, and end with what they
  have. They also close a second descriptor of a file, which costs a process its own locks there. In some
  runs three or four of them wait for each other in a circle, and one has to be refused. In
  `file-locks/orders.ts` two of them want each other's bytes, or one ends before each access of its calls
  while another one waits.
- `kept-files` has a process with two threads. One reads from a descriptor or writes to it, and the other one
  closes that descriptor meanwhile or puts another pipe there. A call has to stay with the pipe that it began
  with, and that pipe has to stay open for as long as the call needs it, and no longer. In some runs one thread
  ends the process while the other one sleeps in a call, and that one has to leave then. `kept-files/orders.ts`
  changes the descriptor at each access of a call.
- `terminal` has programs that print and one that reads, a shell that changes the settings, somebody who
  types, and signals. Its checks work out from the terminal's row what the page has to show and what the
  reader has to get. `terminal/orders.ts` ends a writer before each access of its calls, also while it does
  the page's work, or ends the shell. In other lists somebody stands still with the lock while the page
  types, so that a key stops the output while it has no room, also with the key that interrupts right behind
  it, or that one comes just before the shell throws the input away. In one list the shell does that while a
  program waits for the rest of its keys, and in another it asks for whole lines then, and a short line
  comes. In one more the page types more than the terminal has room for, and the reader ends while it makes
  room for the rest, or the shell throws away what is there. The page looks by itself only every two seconds
  here, so the rules notice when nobody tells it of the room, apart from the known fault below. Another list
  lets the time of a `read` run out, also while keys come one by one, or are not for it yet, or when it
  finds them only as it goes on. There somebody also stands still while they wake the reader for another
  reason, so whoever has the next key finds nobody waiting. Or they end before they have woken it, and the
  page has to do that, in some orders just after it has buried another Worker. Two more lists are short. In
  one of them another key comes just after the `read` has taken some. In the other the time of a `read` is
  over while it waits for the lock, and the shell throws the last key away before it tries again. In the
  last one the page shuts the terminal while the shell has the lock and is about to throw something away,
  also when the last key stops the output.

Some things do not happen in these suites yet:

- `mask`: only one signal comes, so nobody checks in which order two of them are handled.
- `families`: one thread waits for children. Nobody changes group after the start, replaces a program or
  reuses a process number. The calls go straight to the core. The suite does not run a guest handler or
  check how the guest restarts a call after one. A thread puts its signals off with the two calls that the
  kernel's host makes for that, but the host itself does not run here. When several children exit or
  the parent blocks SIGCHLD, the suite lets several reports become one.
- `fast-calls`: a copy never takes the place of an open descriptor, and none is marked to close with the next
  `exec`. Nobody closes the last descriptor of a file.
- `pipe`: at most one process ends in the middle of a call, and none both reads and writes.
- `fifo`: each process has one thread and at most one descriptor. Nobody duplicates a descriptor or polls
  it. Writes fit in the small ring. Only `open` can be interrupted by a handler, and the program never
  restarts it. No peer arrives in a run with a signal, so nobody checks which wins when both arrive.
- `epoll`: no watched file is closed or replaced, nobody hears of a hangup, and all watches wait for bytes
  in a pipe. A parent that ends in the middle of its call has asked for only one event.
- `file-locks`: no program opens a file twice, and none closes its last descriptor of one before it ends.
- `kept-files`: only one thread makes calls that can sleep, and nobody ends without leaving by itself.
- `terminal`: one program reads at most, and it always waits for what is typed. Only one list of orders types
  more than the terminal has room for, and no random plan does. No program has a handler for the signal of a
  new size, so nobody checks that it comes. Nobody checks either whether the group in front is told when the
  shell ends after the page has shut the terminal. Of the time limit of a `read` the checks see that the call
  does not come back too early, and that it does come back, but not how late. A `read` that waits has to hear
  at once of more keys. When the Worker that should tell it has ended, that counts only from when the page has
  buried that one, and nobody checks how soon the page does. When a Worker hears that it has to stop, nothing
  tidies up after the call that was cut short.

On the core in TypeScript, `families` knows of one wrong answer. A parent asks with `WSTOPPED | WNOHANG`
about a child that has already ended. It gets an empty answer although there can be no more stops.
`parts/families/known.ts` names this case. The core in Rust gives `ECHILD`, as Linux does.

Three faults are known at a terminal, all on the core in TypeScript. `parts/terminal/known.ts` names them.
The first two are about a `read` with a least count and a time limit:

- The shell throws the input away while the call waits for more keys. When the time is over, the call answers
  0, which means the end of the input. While the terminal is open, the checks let a 0 pass only when input was
  thrown away during the call, the call has lasted at least as long as its time limit, and there was nothing
  that it could take.
- The shell asks for whole lines while the call waits. Then one line ends the call, although it is shorter
  than the least count. The checks let a line do that on this core only. Any other short answer needs a reason
  on both cores: the time limit is over since the program last got keys or saw new ones, the program was
  stopped, or the terminal is shut.
- A Worker makes room for the rest of a long paste, and ends before it has told the page. Nobody else tells
  it then, so the paste goes on only when the page looks by itself. The checks let the page type late after
  such an end on this core only.

The same lock checks apply to these suites. At the end of each run, `brokenRules` in
`packages/waffle/tests/kernel/audit/rules.ts` combines the kernel and file checks with the
additional rules in `packages/waffle/tests/kernel/audit/isolation.ts`. `test:sim` runs the short lists of orders and
`sim:long` runs them all.

The commands above run these suites too, for example `bun run sim --suite lock-turns --seed 0x40`.

A suite's program exports a `Subject`, see `tests/sim/threads.ts`: what each actor does, what to write down
when an atomic operation changes a word, and the checks that read these notes after the run. Its suite draws
the plans, and lists the few lines that differ from the code that ships, such as how often a Worker looks at
the lock before it sleeps. When most steps of a run would be plain reads of words that the suite tests nothing
about, `isQuiet` names those words. A plain read or write of one of them is no step, so nobody comes in there.
Two rules keep the checks honest:

- Compare what a program says with what the scheduler has seen. Code under test that says it has the lock
  proves nothing. The same goes for its marks: a mark that is gone does not show that nobody waits.
- Plant a fault beside each exception in a check. If the exception were wider, that fault would pass, or only
  another check would find it.

The scheduler lets one access happen after the other, in the order of the program. It says nothing about
engines and processors that move plain reads and writes, and nothing about bugs in an engine.

The simulator rewrites a program so that `a[i]` is a step when `a` is shared memory, also in `a?.[i]`,
`a?.b[i]`, `a[i] += 1` or a default. Without an `a`, `a?.b[i]` reads neither the field nor `i`, as in the language.
Some forms can't be rewritten, such as `a[i] ||= 1`, `a?.b.c[i]` and `const { 5: x } = a`, and are refused when
the program is built. A `DataView` on shared memory offers only `getUint32` of a whole word, at an address
that is a multiple of four and with `true` for little-endian. That is one step, like a read of an `Int32Array`. Its other
reads and all its writes are refused when they run. `fill`, `slice` and `set` copy in two steps, so others may find them
half done. Nobody ends between the two, and nobody's code is cut off there, as in a browser. `copyWithin`,
and `set` from shared memory to shared memory, first read in two steps and then write in two. Other functions
that go through a whole array, such as `indexOf` and `Object.values`, are refused when they run. Other ways
to reach shared memory go past the scheduler unnoticed. These are known, and there may be more:

- `a["5"]` and `const { "5": x } = a`
- `{ ...a }` and `const { ...rest } = a`
- `Object.getOwnPropertyDescriptor(a, 5)` and `Object.defineProperty(a, 5, { value: 1 })`
- `f.apply(null, a)`, and a method of some other array that is called on `a`
- `a.toLocaleString()`, `new Blob([a])`, `new Response(a)` and `new TextEncoder().encodeInto(text, a)`

### Simulate threads with the core in Rust

Each of these suites is there once more, with the same rules: `lock-lives-in-rust`, `lock-turns-in-rust`,
`mask-in-rust`, `fast-calls-in-rust`, `pipe-in-rust`, `fifo-in-rust`, `epoll-in-rust`, `file-locks-in-rust`,
`families-in-rust`, `kept-files-in-rust` and `terminal-in-rust`. All but the first have the same plans too.
The Workers and the page make their changes with the [core in Rust](adr/014-rust-for-the-kernel-core.md).
In `lock-turns-in-rust` the writers, the waiters and the page all change the pair of words in Rust. The page has
the host that ships, `RustPageOwner`, and also tells a Worker to stop, takes the lock from one that has ended
and buries it with calls of that core. TypeScript only waits for the lock and asks again. The lists of orders are
there too, with `-in-rust` behind their names. All of them need the compiler from `rust-toolchain.toml`, so they run
by name only:

```sh
bun run sim --suite lock-lives-in-rust --seed 0x40
bun packages/waffle/tests/sim/try-orders.ts last-win-in-rust
bun run test:sim:rust                       # what the CI job of the core runs
bun run sim:long --only in-rust --jobs 4    # many more seeds, and all lists
```

One more suite is only there, `socket-in-rust`. Up to two servers share a listener with a short queue, at a name
or at a port of the same computer, and up to three clients connect to it. Both sides of each connection write,
read, shut down and close, in any order. A server may lengthen the queue or shut the listener down. Any of these
sockets can be open with `O_NONBLOCK`, and one process can end in the middle of a call. The rules have a model of
sockets, `parts/socket/model.ts`, that was written from Linux. The scheduler sees every store in the rows of open
files, sockets and pipes, and the moment at which a change can't be taken back any more. At that moment the rules
make the same call on the model. So they know what the call has to answer, which connection an `accept` gets,
which bytes a reader has to find, and who sleeps although its call could go on. A long `write` into an empty
connection goes through a block of its own if it can get one, as in a program, and the rules know how many
bytes go in with either kind of step. `parts/socket/orders.ts` lets two of the processes come in the middle of
each other's calls, or ends one before each of its accesses. The model follows the kernel for nonblocking TCP connections.
A connection completes immediately when the listener has room and returns `EAGAIN` while the queue is full.
Linux returns `EINPROGRESS` in both cases.

In `lock-lives-in-rust` Workers use files in another way. They open and free them with the calls of a process,
which take more accesses, so its plans cut such a call off later. A call that breaks down after its change
doesn't say there which handle it has opened. That one may stay open until its Worker ends. Once the Worker has
tidied up, the rules allow that for no other handle. Two planted faults of `lock-lives` have no counterpart,
`kept-handle-stays-open` and `kept-handle-closed-without-the-lock`, because no call in Rust makes a handle that
only it knows of. What a call keeps meanwhile is a file, and `kept-file-stays-open` is the fault for that. Most
of the others that are missing change code in TypeScript that runs with both cores, such as waiting for the
lock and asking whether to stop. `rust/planted.ts` names each of them with its reason.

One more list is only there, `ends-after-stop-in-rust`. A call of a Worker hears that it has to stop and gives
the lock back, another one wins it again, and the browser ends the Worker at that point. A Worker that asks
first leaves that lock to the page. So the rules look whether the lock is free when a call hears that it has to
stop. When the Worker says so later, it may only have a lock with which one of its calls was cut off. In the
same orders they have to find a Worker that keeps the lock, and one that takes it once more.

`crates/kernel/pauses` puts a call before each access in the finished module, and `threads/wasm.ts` in the
simulator makes a step of it. For `memory.copy` and `memory.fill` the call comes instead of the instruction,
and makes the copy in two halves, so that others may find it half done. One build contains all the faults
that `tests/sim/rust/planted.ts` plants in the Rust module. A run with a fault selects it at startup.
The faults in `rust/typescript-faults.ts` change the suite programs instead.

A page or Worker with the core in Rust has no other core that could make a call. When an answer is missing, the
Worker's host in `kernel/core/host` and the page's in `kernel/core/page-in-rust.ts` throw, and a call to the
page's files can also end with an error number. The module still has two answers for a call that it
doesn't make by itself, `NOT_HERE` and `FROM_PAGE`, and here each of them fails the run, also where a host would
go on. A Worker that was told to stop is the exception. Its program
may be gone with all its open files, so its call only says that it has to stop. `tests/sim/rust/core.ts` lists
the calls for which the same number means something else.

On a page or Worker using Rust, including a waiter in `lock-turns-in-rust`, the guard lets TypeScript
take the mutex only while `awaitLock` waits for it. A nonblocking attempt, a takeover or a read under the
lock fails the run too. A page that has given up its system may skip a pending change without taking the
lock. The fast calls in TypeScript take the lock past the guard, so `fastCallsOf` refuses them to a page on Rust.
Direct writes to shared memory bypass these checks.

A run that finds nothing says less there than the words "the core passes" would:

- A copy or a fill has one place where others come in between, however long it is, and nobody ends there, as
  with a copy in TypeScript.
- In the suites of the lock a Worker changes two words. In `lock-lives-in-rust` some of these changes also
  close files. Most of the others come right after the same change was refused once. Functions that are there
  for tests make them. Besides that Workers open, write, empty and free files, and the page tells Workers to
  stop, clears away what they leave, and gives up the system. How the undo log keeps readers of files out isn't
  tested.
- A call that breaks down may leave a turn that is still to be counted. Nothing checks what becomes of it.
- The other suites cover `read` and `write` at a pipe, opening and replacing a FIFO, `epoll_ctl` and
  `epoll_pwait` for one end of a pipe, file locks, `dup`, `close` and the end of a thread or process.
  In `families-in-rust` a parent waits for one child, any child or a group, also with `WNOHANG`.
  Programs send signals to processes and groups. A thread can hold back a signal, handle it or wait
  for it with `sigwait`. At a socket programs use `socket`, `listen`, `accept`, `connect`, `read`, `write`,
  `shutdown` and `close`. At a terminal they use `read`, `write`, `poll` for room and the `ioctl` calls
  that put a group in front, change the settings and throw input or output away. They also take blocks
  and give them back, and the page clears away one program or gives up the system.
  The files of a volume have suites of their own, see below. The rest of the kernel has no suite on this core.
- What is there when a run begins, such as processes, pipes, files, an epoll or a terminal, is made by calls of
  the same core. Nobody else has a turn then, no planted fault counts, and the rules only look at what
  follows. TypeScript still writes the empty tables before that and the word that says in which Worker a
  program runs, and it reads the tables for the rules after the run. As long as there are two cores,
  `tests/sim/rust/scenes.sim.ts` compares the memory with which 40 runs of each suite begin that both have, and
  names the words that may differ.
- `socket-in-rust` has one listener on one computer, and one thread in each program with one connection at a
  time. There are no datagrams, options, time limits, signals, names in folders or other computers, and nobody
  polls a socket or shares a connection. Programs use `read` and `write`, and never `recv` or `send`. Of the
  tables only the one of pipes is ever full. How many bytes find room in a pipe is what the kernel says, and so
  is whether a long write gets a block of its own. When a process ends in the middle of a call, the page wakes
  everybody, so such a run doesn't show whether the lost one had to wake somebody.
- No program has the other side of a terminal, and none makes a session or a group while others run.
- At a terminal only a `write` never waits. A program has one thread except in `kept-files-in-rust` and
  some runs of `mask-in-rust` and `families-in-rust`. In the mask suite a second thread holds all signals
  back. In the family suite one thread leaves while the other waits for a signal or lets it in.
- Nobody has a program, so the part of the core that stands beside programs is not there. `rust/program.ts`
  does for these calls what that part does: it moves the bytes, waits, makes a call again, and asks after a
  change of the mask whether a handler has to run. `rust/at-terminal.ts` does it for a terminal, where a program
  looks before each try whether a signal has stopped or ended it. In `fifo-in-rust` the program asks for a signal
  before and after sleep in `open`. It gives up the file and returns `EINTR` when it claims one. The only
  time limit is that of a `read` at a terminal. All bytes come from one place, and the range of a lock counts
  from the start of the file. A fault in the real part would not show.
- TypeScript still marks a lost disk Worker and handles waits for the lock.
  Whoever waits for the lock and finds that a broken call of its own still has it puts
  that right there. The page also takes the lock from a Worker that it has told to stop. When `awaitLock` gives
  the lock back, the page looks after terminal notes at once, but a Worker leaves them for the next try in Rust
  where the real host would handle them in TypeScript.

### Simulate a volume with the core in Rust

Most suites of the disk are there once more too: `disk-in-rust`, `disk-prompt-in-rust`, `disk-order-in-rust`,
`disk-torn-in-rust` and `disk-torn-order-in-rust`. They have the same requests, faults and rules. The programs
make their calls with the core in Rust, in a module that is built as the one for a page, with the part beside
programs in it. Only the number of looks at a lock that is taken is smaller, as in all suites on that core. The
disk Worker has an instance of that module too, as in such a page, and the programs can have a turn each time it
gives the lock back. Its files, its log and its tree are TypeScript, and so are most of the planted faults.

`tests/sim/disk/calls.ts` lists what a program can ask of either core. In `calls-in-typescript.ts` and
`rust/volume-calls.ts` are the two that answer. A call in Rust goes through `PageCore`, because the disk Worker
has the same thread here, and nobody could sleep until it answers. Rust creates the page's process. The mutex
of the page and that of the disk Worker have the same guard as in the thread suites.

The volume does not show all that this core has to do, so `rust/call-watch.ts` looks at each call too:

- The core makes the call by itself. A call that it does not make fails the run, and so does an error in
  the module, also when the disk Worker takes it for one of its file and goes on. It may leave a write of more
  than 8 KiB, which then becomes a short one, but only when few pages are free or the disk is full. And it never
  answers `EAGAIN`, but asks for what the call needs.
- It wakes the disk Worker when it asks for a page, a name or a save, and with the first change after a rest.
  Here the disk Worker is called and does not sleep, so nothing else would show that.

What these suites do not see:

- The disk Worker and programs take turns only between two calls, or where the disk Worker gives the lock back.
  Nobody comes in between inside a call in Rust, also where that gives the lock back.
- A program can be ended between two steps only as it empties or cuts a long file, and the page as it makes
  another program of one.
- Whether the disk Worker would really hear that it is woken: only the word that it waits on is looked at.
- Files whose contents are not in the volume yet come from a list that the core in Rust makes, as the page's
  programs and time zones do. For a pending file in one of its folders the page still writes that row in
  TypeScript, and nothing here does the same.

### Run the simulator for hours

`bun run sim:long` is for a new version of the volume, of its lock, of the kernel's lock or of a part of the
kernel that has a suite. It runs many more seeds than `test:sim`, all lists of orders, pairs of torn root
records, and the fixed cases of the disk again with one more crash or failure at each of the first 100
steps. `--list` prints the parts. It stops at the first failure and prints the seed or the case, and the
command that repeats it.

The pairs of torn root records, the refused writes and that last list of about 950,000 points run on either core.
`tests/sim/disk/sweep-list.ts` and `disk/torn-pair-list.ts` are the lists, and `sweep.ts` and `torn-pairs.ts` in `disk/`
and `rust/` run them with one core each. With the core in Rust the parts have `in-rust` behind their names, and
`--only in-rust` takes them too. In Rust the points take 40 to 100 hours of processor time, depending on the
computer, and the other two lists about two and a half. Some points fail for faults of the store that are known.
`disk/known-points.ts` lists each with the exact way it fails. It is a failure too when such a point passes, fails in
another way, or isn't there any more because its turn has fewer steps. The runs that only count the steps have to pass as well.

To go on past a failure, run the program itself with `--all`:

```sh
BUN_JSC_useWasmFastMemory=0 bun packages/waffle/tests/sim/rust/sweep.ts --all --part 0/4
```

The seeds begin at a number from the hash of the commit, so a new commit gets new ones and a repeated
run gets the same. `--seed` chooses another number, `--only` runs some of the parts, and `--seconds 60`
gives each a minute. A list with a known length that the clock stops says `cut off after N of M`. A search
of orders doesn't know its length and says `N orders, and not all of them`. The last line of the run
says `complete` or `cut off`, with the number of parts that went through all they have. Being cut off is a success
only with `--seconds`. Without it, a list that ends early has failed.

### Plant a fault

Every suite lists faults that it has to find, as a piece of the code and what replaces it. When a
change touches such a line, the suite says that it cannot find the text. Write the new line into the
list in the same commit. `test:sim` plants all of them but two of the disk that show in too few seeds.
`sim:long` plants those, see `disk/long.ts`.

## Run the browser suites

Install the Playwright engines once:

```sh
bunx playwright install chromium firefox webkit
```

### The kernel

One command runs the kernel's tests in Bun and in browsers. It needs wasi-sdk 35.

```sh
cd packages/waffle
export WASI_SDK_PATH=/absolute/wasi-sdk-35
bun tests/kernel/run.ts change browsers new      # what CI runs on every change
bun tests/kernel/run.ts programs bun new pipes/  # one folder of programs, in seconds
```

[Its README](../packages/waffle/tests/kernel/README.md) lists the suites and shows how to add a case.

### Windows, sound and media

`bun run test:browser` runs the suites of the display, the graphics card, sound, media and the page
runner. It needs no fixtures. The unit tests of the compiled graphics guest do, and skip themselves
without them:

```sh
export GPU_FIXTURE_DIR=$(mktemp -d)/gpu
bun packages/waffle/tooling/build-gpu-fixture.ts "$GPU_FIXTURE_DIR"
bun test packages/waffle/tests/gpu-*fixture*.test.ts
```

Remove the temporary directory after the tests finish. The browser runners remove their profiles
themselves. To store them on disk, set `STORAGE_SCRATCH_ROOT` to a short, writable directory. On
Linux, keep the resolved path within 27 bytes for the full matrix.

Reporter controls prepare their shared framework bootstrap once, then run Chromium and WebKit in
separate serial commands. Each command keeps the ten-minute supervisor limit. An outer interruption
fails the control even when an expected negative failure was already present.

### Run the bootstrap arrival controls

The no-guest bootstrap arrival controls run with
`bun packages/waffle/tests/bootstrap-arrival-browser-runner.ts webkit` and in the serial portion
of the CI runtime job. A held arrival response must settle before the native driver admits observation
and the next navigation. Missing arrival and real transport failure remain startup failures.

## Inspect and prepare WebAssembly

[Inspect and prepare WebAssembly with Wafflify](contributor/wafflify.md)
covers admission reports, continuation transforms, interrupt profiles and
receipts. For guest builds, see the [Rust SDK](sdk/rust.md) and
[Wayland SDK](sdk/wayland.md).

## Where things live

| Path                                                  | Holds                                                                                                                           |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `packages/waffle/kernel/`                             | The kernel: system calls, threads, terminals, sockets, and in `kernel/page/` the page's side of it.                             |
| `packages/waffle/store/`                              | The volume on disk: its log, tree, checkpoints and rescue.                                                                      |
| `packages/waffle/kernel/core-ts/`                     | The kernel's core in TypeScript, until the Rust core replaces it. Only `kernel/core.ts` and `kernel/core-install.ts` import it. |
| `lab/`                                                | Older test pages and cases of the kernel, which its test runner starts.                                                         |
| `packages/waffle/core/`, `proc/` and `vfs/`           | Shared parts: errno, intrinsics, timezones, the workspace archive, memory helpers.                                              |
| `packages/waffle/browser/`                            | Service Workers, display, graphics card, sound and media. `browser/net/` has the network code.                                  |
| `packages/waffle/interrupt/`                          | Interrupt admission, rewriting and supervised atomic waits.                                                                     |
| `packages/waffle/index.ts`                            | The package entry with `createRuntime()`, which `kernel/page/api/` implements.                                                  |
| `packages/waffle/tests/`                              | Unit tests, browser runners and fixtures.                                                                                       |
| `packages/waffle/testing/`                            | The published `./testing/*` helpers and the files they need. `tests/` is never published.                                       |
| `packages/waffle/tooling/`                            | Size gate, quality probes, benchmark and storage tooling.                                                                       |
| `crates/kernel/`                                      | The kernel's core in Rust ([ADR 014](adr/014-rust-for-the-kernel-core.md)). Only tests load it so far.                          |
| `crates/wafflify/`                                    | [Wafflify](contributor/wafflify.md) shares the Rust transform between the native CLI and the Wasm build.                        |
| `packages/waffle-relay/`                              | Relay client and native server.                                                                                                 |
| `packages/waffle/browser/display/` and `browser/gpu/` | Display service, shared pixels and WebGPU bridge.                                                                               |
| `tools/rust-sdk/` and `tools/wayland-sdk/`            | Guest toolchains and conformance tests.                                                                                         |
| `tools/waffle-sim/`                                   | The [simulator](#simulate-crashes-from-a-seed), and in `origin/` the browser models unit tests share.                           |
| `site/`                                               | The landing page. It has its own `package.json` and [README](../site/README.md).                                                |
| `docs/`                                               | These docs. [The index](README.md) maps them by kind.                                                                           |

## Change the docs

Run `bun run check:docs`, `bun run format:check` and `bun run test:ci` after a docs change. Public pages live in `docs/` and never link into `.internal/` or `plans/`. Several source files point at a doc path, so check with `grep -rn "docs/" --include='*.ts' .` before you move or rename a page.

## Changesets

A pull request that changes a file `@waffle-os/runtime` or `@waffle-os/relay` publishes must add a
changeset. Run `bunx changeset`, pick each changed package, choose `patch`, and describe the change
for its users. The Version Packages pull request turns those files into the changelogs.

If the change releases nothing a user could notice, run `bunx changeset --empty` instead. It adds a
changeset holding only `---` and `---`, which releases nothing and records that the pull request
chose not to.

CI enforces this in the Core job with `tools/ci-changeset-check.ts`. It packs both packages at the
pull request's merge base and head with `bun pm pack --dry-run`, the packer the release uses, so
each package's `files` field, `.npmignore` and Bun's always-included files decide what counts as
published. Tests, fixtures, `crates/`, `scripts/` and docs outside a package never count, and
neither does `tools/`, except the program tools the runtime's prepare step copies into its
published `tooling/program/` (`programToolSources` in
`packages/waffle/tooling/program-tools-package.ts`). A change to one of those counts as a change to
the runtime. A `package.json` edit that only changes `version` passes, so the Version Packages pull
request passes. Run the check locally with `bun tools/ci-changeset-check.ts origin/main HEAD`.

The check reads tracked files, not build output. The relay's `scripts/build.ts` produces its
published `dist/` but is not published itself, so a change to that build script alone is not
caught; add the changeset by hand.

## Pack the runtime

`bun run pack` writes the npm archive to `packages/waffle/.build/pack`. The release does the same
work and adds the commit it was built from.

The package's TypeScript differs from the repository's. `scripts/packed-source/` rewrites a copy of
it so an app's bundler can drop more:

- **Constants.** `Op.RETIRE` becomes its value when `Op` is a module-level table frozen where it is
  declared, `const Op = Object.freeze({ ... })`, and holds only plain names with constant values. It
  may spread another such table. Any other table stays as it is in Git. `as const` freezes nothing.
  A read that would run before its table exists now gives the value instead of throwing.
- **Unused tables.** An `Object.freeze` call that is the whole initializer of a module-level `const`
  is marked removable when running it can have no effect and cannot throw.

Compilers drop an import that nothing reads, so a constant is written in only when its import is safe
to skip. The packer reads only this repository's source to decide that. An import is safe to skip
when everything it loads comes from static imports of shipped files or of modules built into Node
and Bun, and none of it:

- is listed in `sideEffects`;
- awaits while it loads;
- has an `import()` anywhere;
- uses `node:module`.

Anything else stays as it is in Git, and so does a read in syntax the rewrite does not know. A module
that changes state while it loads must be listed in `sideEffects`. If it is not, any bundler may
drop it.

Packing prints what it left and why. To make a table eligible, freeze it.

The rewrite never adds or removes a line or changes a name, so a stack trace from the packaged
TypeScript shows the names and lines of the repository at that release's tag. Only columns move.

Packing fails when:

- the rewritten source does not type-check;
- `sideEffects` has a pattern, such as `./core/*.ts`, that could cover a shipped file. List each file;
- a shipped module names `require` or spells it as a string or template literal, because packing does
  not follow what it loads. A method of that name is fine. A name put together at run time is not
  found: the packer reads only this repository's reviewed source;
- a shipped module does more with the global `Object` than read or call `Object.name`, writes a
  member called `freeze`, or spells `Object` or `freeze` in a string. A frozen table is constant
  only while `Object.freeze` is the built-in one. Chromium has an event called `freeze`, so
  `target.addEventListener("freeze", …)` is fine.

`prepare.ts` then builds the Node output from the rewritten files.

Unit tests run on the repository's source. To run any test command against the packed package,
outside the repository:

```sh
cd packages/waffle
bun scripts/test-installed.ts bun scripts/test-browser.ts --engine chromium --filter audio-browser
```

Each check that installs the package packs its own copy. Set `RUNTIME_ARCHIVE` to use an archive you
already have, as CI does with the one its shared artifacts job packs.

## Release the runtime

Cut a patch release from a clean checkout with `bun run release:version` (`standards release prepare`). It audits the Changesets release plan, versions `@waffle-os/runtime` and `@waffle-os/relay` together, updates the changelogs and `bun.lock`, and verifies the resulting tree against `HEAD`. Commit the result on a branch and open a pull request targeting `main`.

Merge the pull request after **Complete CI gate** passes. When the merge parent already passed full CI on `main`, the release PR and merge commit qualify for the fast release smoke gate; otherwise CI falls back to normal path-filtered checks. Other pull requests can merge while the release PR runs CI, but if a new applicable changeset merges to `main` after preparing the release PR, regenerate the release PR with `bun run release:version` before merging so the consumed changesets match the actual merge parent.

[Main CI](../.github/workflows/ci-main.yml) checks both package versions before queuing
the shared CI workflow. Version changes, uncertain comparisons and explicit reruns
bypass the ordinary push queue. A replaced parent supplies no release evidence.
When the parent lacks proof, the release commit gets [normal CI](quality.md#which-checks-run)
and Release waits up to 90 minutes for its exact push run.

On a versioned push to `main`, `.github/workflows/release.yml` runs six least-privilege jobs:

1. `qualify` verifies the release plan and CI evidence (skipping CI polling when the merge parent already proved full CI, or waiting for exact-SHA push CI otherwise).
2. `pack` restores the verified `wafflify.wasm` and `wafflify-prepare.wasm` artifacts and the kernel's `kernel.wasm` and `kernel-lanes.wasm`, builds and checks both archives once (the runtime's from [rewritten source](#pack-the-runtime)), runs `tarball-smoke.ts`, `pack-check.ts`, and `standards publint` on both tarballs, and uploads an immutable SHA-256-bound manifest artifact plus the retained runtime pack.
3. `publish` downloads the artifact by ID in an isolated job (`id-token: write`), validates every tarball without executing repository code, and submits missing versions to npm with provenance.
4. `tag` verifies npm registry metadata, archive digests, and SLSA v1 provenance before creating the Git tags and GitHub releases (keeping `@waffle-os/relay@<version>` as a draft until binaries attach).
5. `build-binaries` runs in parallel with `publish` and `tag`, building the static musl relay binaries and `wafflify` CLI and smoke-testing them against the retained runtime tarball.
6. `attach-binaries` downloads the verified binary assets by ID, uploads missing or incomplete assets via the GitHub REST API, verifies every asset digest, and publishes the `@waffle-os/relay@<version>` draft release.

To recover an interrupted release after `main` has moved on, use **Re-run failed jobs** on the original Release run for that release commit so `GITHUB_SHA` and the retained artifact IDs stay intact. If the cache entry of `wafflify.wasm` or of the kernel's core was evicted, dispatch `ci.yml` on current `main` (or rerun the original Main CI producer run if the inputs of that module changed since the release commit, as those of the core often do, because dispatching current `main` repopulates only its own cache key), then rerun the failed jobs on the original Release run. Manual `workflow_dispatch` on `release.yml` evaluates and repairs only the current `main` tip.

From a clean checkout, pack and verify candidate archives without publishing:

```sh
bun scripts/publish-runtime.ts --pack-dir "$OUTPUT"
bun scripts/publish-runtime.ts --verify-dir "$OUTPUT"
```

The output contains `runtime/runtime-<version>.tgz`, `relay/relay-<version>.tgz`, and
`runtime-release.json`. The receipt records the archive digests and the digest of each packed
`package.json`, including its `gitHead` stamp. The runtime archive includes prepared Node
modules, source and browser worker entries, and licenses.
