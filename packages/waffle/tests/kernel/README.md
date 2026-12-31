# Tests of the kernel

One command runs them all, in Bun and in browsers. Start it in `packages/waffle`:

```sh
bun tests/kernel/run.ts SUITE ENGINE [KERNEL] [CASE]...

bun tests/kernel/run.ts programs linux,bun new pipes/        # one folder, in seconds
bun tests/kernel/run.ts programs browsers new pipes/         # the same in Chromium, Firefox and WebKit
bun tests/kernel/run.ts threads firefox new "opfs: git"      # one suite, one engine, some cases
```

- `linux` runs a case on this computer's own Linux. It shows whether the case expects the right thing.
- `new` is the kernel in this package, and what runs when you name none. `today` is the one before it. See [The kernel before this one](#the-kernel-before-this-one).
- A case runs when its name has one of your words in it.
- `--times 10` runs everything ten times, to find cases that are only right most of the time.
- `--known-seconds 5` ends each case that is known to fail after five seconds, as a whole, and names those that it ended. CI runs so. When you repair something slow, leave it out: then such a case has as long as before, and you see that it is right now.
- `change` instead of a suite stands for all that CI runs on every change, `night` for the longer ones, and `all` for both.
- Without arguments the command lists all suites, with their engines.
- It prints what was wrong and what was expected. It ends with 0 only if everything was right.
- In all suites but `speed` the kernel checks who has its lock. When a page says `lock misused`, the case that ran is wrong, whatever it answers. A misuse while no case ran, or in a case that never came to its end, is a wrong result of its own that says where it was, also when the run was stopped. In Safari the runner asks a page for its errors only at the end of a part. So there the place is always the last case, and what a page said before it was loaded again is lost.

It needs the WASI SDK as the program builds do (`WASI_SDK_PATH`), `bwrap` for `linux`, and Playwright's browsers. Programs of the pinned release are downloaded once, so the first run needs the network.

Some suites test what today's C library can't ask for, such as `vfork`. They leave those cases out and say so, unless `WAFFLE_TEST_NEW_LIBRARY` names a folder with `programs-all/` and `sysroot/` of the new one.

The unit tests in the folders beside this file run with `bun test`. Some of them start real programs. They are left out until variables name the programs, and in CI that is an error. This gets the programs, for which it needs the network:

```sh
export $(bun tests/kernel/fetch-programs.ts)
bun test tests/kernel
```

## A new case

Each folder in `tests/programs/` is found by itself. There is no list to add it to. Take a folder that only you write in.

**A script** goes into `tests/programs/YOURS/cases.ts`. More files called `WHAT.cases.ts` are fine.

```ts
import { type Case, lines, PROMPT } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "head ends the program that writes to it",
    script: "seq 1 100000 | head -n 2; echo status $?",
    out: lines(1, 2, "status 0"),
  },
  {
    name: "a file with input",
    files: { "names.txt": "b\na\n" },
    input: "c\n",
    script: "cat names.txt - | sort; exit 4",
    out: lines("a", "b", "c"),
    status: 4,
  },
  {
    name: "Ctrl-C ends cat",
    async talk(terminal) {
      await terminal.see(PROMPT)
      await terminal.type("cat\n")
      await terminal.type("\x03")
      await terminal.see(PROMPT)
    },
  },
]
export default cases
```

**A C program** goes beside it, as `NAME.c`. It is the command `NAME` for the scripts of this folder. With a file `NAME.expected` it is a case by itself, which prints exactly that and ends with 0. See `tests/programs/pipes/pipe-ends.c`.

- `NAME.WHAT.library.c` is a library of the program `NAME`. Both become one module, as the kernel joins them, and on Linux the library is a shared object. See `tests/programs/linking/`.
- Every case begins with an empty `/work` and an empty `/tmp`, as an ordinary user.
- Print facts, not times, process numbers or addresses.
- In Bun the new kernel has one thread. Cases with threads run on it only in browsers. The runner sees that by the headers of the C program that a command starts, also behind `command`, `exec`, `env` and `watch`. For another program, such as Python, or one that a program starts, say `threads: true`.
- Two threads may share a core for as long as a case lasts, and then they never do anything at once. A case doesn't fail for that. It writes a line to its error output that begins with `not tested: `, and the runner shows it. See `descriptors/helper.h`.
- One program may check many small things and print a line for each. That is faster than many programs.
- Say `isLarge: true` for a case that fills a GiB of memory. A run has only one such case at a time, however many parts it runs side by side.
- All fields are in `tests/programs/case.ts`.

**Then**

1. Run it on `linux`. If it is wrong there, the case is wrong.
2. Run it in `bun`, and at the end in `browsers`, with `--times 3`.
3. If the kernel fails it, write down why: `fails: { new: "no statfs yet" }`. The case still runs, and the run fails as soon as it passes, so that the note goes away. In CI it has five seconds for that, and one that takes longer is only named in the summary. With `typescript` in place of `new` it fails only with the core in TypeScript, because Rust does it. If the core in TypeScript fails it only in some runs, no reason fits: write `onlyInRust: "…"` instead, and the case runs only with the core in Rust.
4. See it fail once: break the kernel where the case looks, run it, and put the kernel back.

## A call in both versions of the core

While the kernel's core exists in TypeScript and in Rust, two suites try both. `contract` writes down what each call has to do. `compare` makes the same calls on both. TypeScript is the measure, so nobody writes down what is right. A case is a line in one of the files `compare/*-cases.ts`. A new file with cases needs a line in `compare/cases.ts`.

```ts
"rename a file onto another": {
  prepare: (p) => open(p.as(OWNER), "/open/a"),
  call: (p) => p.call("path_rename", CWD, "/open/a", CWD, "/open/b"),
},
```

`p.call` takes the name of any import in `kernel/lane/shapes.ts` and its arguments. Texts and results get their place in the program's memory by themselves. What only the host asks for is on `p.kernel`.

Each case runs as it is, with a shared memory and with a disk. Both answers must be the same, and so must the program's memory, all tables, what is in the pipes and who was woken. Then the Worker ends at each step of the call, in both versions, and another Worker clears up. Rust may leave only tables that TypeScript can leave too. `isLost` is for the end of a process: there the other Worker ends all programs of the lost one.

```sh
bun scripts/build-kernel.ts /tmp/core                                           # the Rust modules, as they are and for tests
LAB_CORE_MODULES=/tmp/core bun tests/kernel/run.ts compare bun "onto another"   # some cases, in seconds
LAB_CORE_MODULES=/tmp/core bun tests/kernel/run.ts contract,compare bun,browsers   # everything
LAB_CORE_MODULES=/tmp/core bun tests/kernel/run.ts core-scripts bun                # the scripts in `core/`, for Rust alone
bun tests/kernel/run.ts scripts webkit                                            # uses the packaged core
bun tests/kernel/run.ts host-calls bun                                            # source Bun and generated Node entry points
```

- Use lengths and numbers that are not round. A mistake with the last byte of an odd length stays hidden behind even ones.
- `the preparations differ already` means that a call in `prepare` is wrong, and not the one that is tried.
- A case sees no other Worker that changes something during the call.
- `unlikeTypeScript` says why the TypeScript core does something else in a case, because it keeps its faults until it goes. The suite fails when both do the same. The written answer has what Rust does.
- `notInRust` marks a case that Rust leaves to TypeScript. Such a case only shows that nothing is left behind by that. Take the mark away when you port the call. The suite fails when a mark is missing, and when one is no longer true.
- A call that has to wait can't tell who answered it. Look at the module yourself there.

When the TypeScript core goes, `compare/compare.ts`, `hosts/compare.ts`, `suites/compare.ts` and `unlikeTypeScript` go with it. The cases stay, with their written answers.

## What a call answers, in words

Each case of `compare/` also has a written answer in `compare/answers/`, and the suite `written` runs it on the core in Rust alone. An answer says what somebody could tell who sees the whole system:

```
rename a file onto another
  path_rename → 0
  /open: entries 8 → 7, next place 11 → 12, written then → now, changed then → now
  /open/a is gone
  /open/b: size 1 → 4096, holds 1 × 1 → 4096 × 0, changed then → now, place 6 → 11
```

- `then` is when the case was prepared, and `now` is when its call came. Changes of one call follow each other by a nanosecond, so `now + 2 ns` is the third one.
- A call in `prepare` that answers a mistake stops the case. Only room may run out there, for files as for bytes, and a call may have to wait.
- `changes nothing` is written too, so a result that got lost is no answer.
- `wakes` says who may go on. After a Worker was lost that is everybody, also the rows of the table that nobody has.
- Only what differs is told of a run with threads or with a disk, with `-` and `+`.
- The Worker also ends at each step of the call. Everything is then as before the call or as after it. A line `may stop with` tells what else can be left, and `or also` what comes to that at a later step.
- Before the call, after it and after each stop the rules of the tables hold.

**An answer has a second half, which leaves nothing out.** The lines are a choice, and a wrong byte can stand where no line looks. So `compare/answers/digests.txt` has every word by which `compare` compares two systems, taken from the same functions, `Side.seen` and `Side.left`. A digest stands for one part of the system in which a moment isn't like the one before:

```
rename a file onto another
  after: calls #478d02c8, memory #d8c34efe, files #356286a0, names #fc8a90a0
  with a disk, after: calls #478d02c8, memory #d8c34efe, files #a802f97e, names #b993a28d, woken #d9ffbd6d
```

- `before` is what the preparation has made of the world with which each case begins. `every case begins with` comes first in the file and has that world.
- `after` is what the call has changed. `calls` are all calls in their order, with what each answered and all of the program's memory behind it, so the length of each result counts too.
- `stopped before` and `stopped after` are there only when whoever looks after a Worker that has ended leaves something else than what was there before the call or after it. Each state between has its own line.
- Another way has a line only where it isn't like the first.
- `runs only: with threads` names the ways in which the case runs, when that isn't all of them. `stopped between: not compared` is there for a case with `isInPieces`. So a case that suddenly does less has another answer.

A failure names the way, the moment and the part, and says some of the words that this part has now, such as `process 5 SavedMask 0: 0 → 63`. What neither suite compares has its reason in `comparable` of `compare/side.ts` and in `compared-tables.ts`. `written.test.ts` changes a word of every kind of row in turn, and fails unless the digest is another one just when `compare` finds that word.

**No test writes an answer.** For a new case, or when a call does something else on purpose:

```sh
LAB_CORE_MODULES=/tmp/core bun tests/kernel/compare/write-answers.ts "onto another"   # some cases
LAB_CORE_MODULES=/tmp/core bun tests/kernel/compare/write-answers.ts --side-by-side 16   # everything
bun tests/kernel/run.ts on-linux linux                                                # what Linux says to them
```

The command says for each case what it has changed. Read that, or the diff: is each line what the case should show? It also names the cases that show the same lines and have other digests, and says which words those are. All cases begin with the same world. When that is another one, the command says so, and only a run without words writes it, because the digests of every case are against it. It also asks Linux, so it needs what `on-linux` needs. It doesn't write a case for which the two cores differ, or for which Linux does something else and the case doesn't say why, and names those at the end.

**Linux is the measure.** The suite `on-linux` makes the same calls on the Linux of your computer, as programs in a place where they have only the files of the test, and compares every answer, file, process and descriptor that both can tell. It needs a C compiler, `setpriv`, `unshare` and `newuidmap`, which some systems have in a package called `uidmap`. It needs no core. More than half of the cases run there. The others need what Linux doesn't have or the sandbox can't do, such as a lost Worker, a thread or `fd_statfs`. A case for which Linux does something else says why, with `unlikeLinux: "…"`, and its answer says it too. The suite fails when that reason is missing, and when it is no longer needed. Where Linux doesn't do the same each time, `linuxVaries` names what may differ: how many bytes a terminal takes at most, or which entries of a directory a list may have that goes on from a place or has no room for all. Those have to be there whole, each once and with its own type and length. Linux has to make the same calls wherever a case has a reason, and nothing else may differ. What only one of the two can tell is in `compare/linux/in-common.ts`, each with its reason, and a part of an answer that is not listed there counts as a difference.

## File orders and mounts

Run these commands from `packages/waffle`. Choose an empty directory for the built modules.

```sh
export LAB_CORE_MODULES="$PWD/.build/order-core"
bun scripts/build-kernel.ts "$LAB_CORE_MODULES"
LAB_CORE=rust bun tests/kernel/core/making.ts
LAB_CORE=rust bun tests/kernel/core/volumes.ts
```

Each line in `core/answers/making.txt` gives the seed, step, kind of order, result, stop index, tree digest and digest of the changed table words. The fixed cases use `start` as their seed. `volumes.txt` records the seed, step, operation, result and table digest. A dash means no word changed. A dot marks an order whose implementations take different intermediate steps, so only the result and tree are compared.

The first 40 seeds for orders and 60 for mounts have recorded answers. Later seeds still run the other checks. To replay seed 21 alone, run `LAB_CORE=rust bun tests/kernel/core/making.ts 1 21`. A mismatch reports the seed and step and shows changes to the words or tree.

After an intentional change to the results or table layout, regenerate both histories and inspect the diff.

```sh
bun tests/kernel/core/write-order-answers.ts
git diff -- tests/kernel/core/answers/{making,volumes}.txt
```

The writer runs each operation on the same starting tables in TypeScript and Rust. It compares the results, tree lines and applicable word changes before writing either file. Any disagreement stops the command. The tests themselves only read the answers.

### Recorded paths under `/proc`

Run the following commands from `packages/waffle` with `LAB_CORE_MODULES` set as above.
The first replays all 60 seeds and reports every changed step, including its request,
answer and any changed words. It exits with a failure if it finds differences. The
second also prints a particular step even if it still matches. Seeds start at one
and steps at zero.

```sh
bun tests/kernel/core/write-proc-answers.ts
bun tests/kernel/core/write-proc-answers.ts --show 1 235
```

Each line of `core/answers/proc-names.txt` holds one seed. A `!` marks a step that
restores the tables after checking the result. The writer keeps these decisions.
It needs the existing file and refuses to replace it if the step count changes.
A digest cannot show the old answer. Run the same `--show` command on the previous
commit with its own built modules to read it.

Check the reported changes against the explicit cases in `proc-linux.ts`,
`proc-paths.ts` and `proc-links.ts` and against Linux where possible. Once the
new results are understood, write them and check that replay agrees.

```sh
bun tests/kernel/core/write-proc-answers.ts --write
git diff -- tests/kernel/core/answers/proc-names.txt
LAB_CORE=rust bun tests/kernel/core/proc-names.ts
```

## Random programs

The ordinary and instrumented Rust builds start each seed at the same fixed time. After each step the tests compare the calls dispatched, replies, handled signals, wakeups and complete memories of the surviving programs. They compare the tables and run consistency checks every 16 steps, starting at step zero, and at the end of the run.

For the 200 recorded seeds, one digest covers each complete interval of 100 steps through step 999. Other seeds and longer runs keep the live comparisons. A shorter replay checks every complete recorded interval it reaches. A failure names the seed and interval.

Use the modules built above. From `packages/waffle`, inspect a seed in `together`, `files`, `shared`, `terminals` or `disk`. For example, this shows the rename at step 874 of disk seed 3.

```sh
bun tests/kernel/core/hard-tests.ts histories --show disk 3
```

Each step shows the calls that ran, the host result, the programs' replies and handled signals, the slots whose wake words moved, guest memory digests by slot and the table digests. A save lists only the calls its write callback actually ran. Use the same command on an earlier revision with its modules to see its answers. A digest alone cannot recover them.

The memory digest covers the whole guest buffer after a call starts or resumes, including output written before a wait. The live comparison also checks idle guests. The record samples kernel, file store and file watch words on the regular 16-step schedule and at step 999. Extra table checks during diagnosis do not change the record.

The history identifies nonzero kernel words by table, row and offset within the row. Appending a zero field to each row leaves the history of later tables unchanged.

The table comparison and history ignore queue timestamps, command start times, lock diagnostics and even sequence counters. The disk cases also ignore timing counters, unused name bytes, free rows and completed load requests. The disk test reopens saved volumes and checks file data and metadata. Ordinary data blocks and pipe contents outside the tables are checked through the calls that read them. See `compared-tables.ts` and `core/beside-disk.ts` for the fields and `core/recorded-steps.test.ts` for examples.

Run the first command below to print every changed interval across all 200 seeds. After checking the changes against the corresponding examples, use the second command to replace `core/answers/together.ts`. Both commands compare the builds. A disagreement prevents the write.

```sh
bun tests/kernel/core/hard-tests.ts histories
bun tests/kernel/core/hard-tests.ts histories --write
```

## Safari

`safari` as the engine runs the same suites in the real browser, one part at a time and only on the new kernel. Today's doesn't start there under WebDriver. `tabs`, `takeover`, `crash` and `faults` need Playwright and are left out. Only the browser has to be on a Mac. The runner, the builds and the pages can stay on another computer, with a tunnel between them.

1. On the Mac, start `safaridriver -p 4444`. "Allow remote automation" must be on in Safari's developer settings.
2. From the other computer: `ssh -L 4444:127.0.0.1:4444 -R 8123:127.0.0.1:8123 MAC`.
3. `WAFFLE_TEST_WEBDRIVER=http://127.0.0.1:4444 WAFFLE_TEST_PAGE_PORT=8123 bun tests/kernel/run.ts programs safari`

`WAFFLE_TEST_CAPABILITIES` is what WebDriver has to give, as JSON. For an iPhone in the simulator:

```json
{
  "browserName": "Safari",
  "platformName": "iOS",
  "safari:useSimulator": true,
  "safari:deviceUDID": "THE SIMULATOR'S"
}
```

## In CI

- **On every change:** `change`, on the new kernel, in all three browsers and Bun. In one browser that is about half an hour of work. Chromium and Firefox have a job each, where three parts run at a time. WebKit and Bun together take twice as long, so they have two jobs with a half each, `--share 1/2` and `--share 2/2`. There two parts already keep all processors busy. A suite is in one half as a whole. `runner/suite-seconds.ts` says how long each takes, so that both halves end at about the same time, and a new suite needs no line there.
- **Not in CI yet:** `night` with the core in TypeScript, which is `takeover`, `contract`, `core-scripts`, `compare`, `forks` and `foreign-long`, and `change` with `--times 3`.
- **When something of the core changes:** `contract`, `core-scripts`, `compare` and `written` in Bun and `on-linux`, as many parts at a time as there are processors. Beside them the simulator runs with the core in Rust. The tests of Workers and apps run on the checked build, and so do the other files that need its steps. The package tests and the browser jobs use the packaged build.
- **What no test comes to:** in Bun, `core-scripts` and the parts of `contract` that stop or count look at each store of the Rust core. With `LAB_REACHED` they write down which lines they came to, and `core/listed.ts` then names the lines that change the tables and that nobody came to.
- **Never on `today`.** Linux says what is right.
- A runner with four processors runs one part at a time when nothing is said. Give it `--side-by-side 2`.
- **When a browser crashes:** the case ends with that as soon as it is seen. The failed job's step "Show where browsers crashed" has the reason, the registers and the stacks, with places in the browser's libraries that are the same in each run. They come from the dump, which is not kept.

## The kernel before this one

`today` in place of `new` runs `programs` and `c-programs` on the old kernel, `both` on the two of them. Ask for it only to compare speed, or for a case that Linux can't answer. A case that it fails says so with `fails: { today: "…" }`.

It isn't in this repository any more. `runner/today.ts` names the last commit that has it, and takes everything from a checkout of that commit: the kernel, its page, the C library and the released programs. The first run that asks for it makes the checkout, in about half a minute. It needs that commit in this clone, the network and Rust. The checkout is kept in `.build/test-kernels`, or in the folder that `WAFFLE_TEST_KERNELS` names, so that several clones can share it.

## A new suite

A suite is a file in `suites/` and a line in `runner/suites.ts`. `suites/threads.ts` is a short one. A page of the new kernel does what `KernelPage` offers, and `call` reaches every operation of the test page.

## What one call costs

The suite `costs` times the calls that programs make most, in both versions of the core, and prints nanoseconds. `core/two-builds.ts` does the same in Bun for two builds of the core in Rust. A new call is a line in `core/costs.ts`.

```sh
LAB_CORE_MODULES=/tmp/core bun tests/kernel/run.ts costs chromium           # TypeScript beside Rust
bun tests/kernel/core/two-builds.ts /tmp/before /tmp/after                  # two folders of `build-kernel.ts`
```

A Wasm program makes the calls, as in a system. Don't time a call from JavaScript: turning its arguments into those of a program can take longer than the call. In a page the program is on a stack that the browser can put aside, and from there the way to JavaScript is longer, above all in Firefox.

## How fast it is

The suite `speed` compares two commits. A change on the path of a command or of a file call needs it.

```sh
bun tests/kernel/run.ts speed chromium new before=COMMIT                    # a commit, and this checkout as it is
bun tests/kernel/run.ts speed chromium new before=COMMIT after=COMMIT       # two commits
bun tests/kernel/run.ts speed chromium new before=COMMIT clear stat         # only rows with one of these words
bun tests/kernel/run.ts speed chromium new before=COMMIT long --minutes 60  # finds smaller losses
bun tests/kernel/run.ts speed chromium new before=today                     # is a row slower than on today's kernel?
```

| Form  | Finds a loss of | Ends within                                  |
| ----- | --------------- | -------------------------------------------- |
| short | 10%             | 5 minutes for each engine                    |
| long  | 3%              | an hour for each engine, often in 35 minutes |

It prints this. Here an older commit is compared with a newer one:

```text
speed in chromium, new kernel: COMMIT before, here after, in version 159.0.8154.6
                        before    after       CPU time           time  rounds                      would see
first prompt            290 ms   308 ms  1.057 ± 0.013  1.057 ± 0.013      12  slower                   6.8%
clear, new page         845 µs   851 µs  1.033 ± 0.021  1.002 ± 0.017      22  no difference seen       9.9%
cat, new page           670 µs   653 µs  1.045 ± 0.022  1.030 ± 0.021      38  no difference seen       9.8%
clear                  98.1 µs   110 µs  1.135 ± 0.021  1.145 ± 0.022      19  slower                   9.5%
pipeline of four        755 µs   817 µs  1.068 ± 0.020  1.067 ± 0.021      16  no difference seen       9.6%
cp -r, 200 files       5.31 ms  5.53 ms  1.026 ± 0.012  1.021 ± 0.016      12  no difference seen       6.5%
grep -r, 200 files     1.54 ms  1.51 ms  0.994 ± 0.020  0.997 ± 0.020      27  no difference seen       9.8%
stat                    156 ns   158 ns  1.016 ± 0.013  1.026 ± 0.012      12  no difference seen       7.0%
small read              295 ns   290 ns  1.029 ± 0.020  1.029 ± 0.020      21  no difference seen      10.0%
git status, 200 files  1.58 ms  1.64 ms  1.049 ± 0.011  1.052 ± 0.020      12  slower                   5.6%
shell loop             3.07 µs  2.93 µs  1.001 ± 0.014  1.001 ± 0.013      12  no difference seen       7.6%
154 s, load 9 to 18
```

- **before, after:** the CPU time that all Workers use for one turn, such as one `clear` or one `stat`. The first prompt is the time from the page's address to the prompt.
- **CPU time:** how many times as long as before, with the standard error. 1.100 is a loss of 10%.
- **time:** the same for the time that passes. It scatters more, but waiting is in it too.
- **The word:** `slower`, `faster` or `no difference seen`. It is `slower` when one of the two ratios is surely above 1.
- **would see:** the smallest loss that these rounds find nine times out of ten. A smaller one can still be there.

The run ends with 1 if a row is slower. With equal kernels, one row in about 400 is called slower, so one run in about 40 has such a row. If a row surprises you, run it once more alone, with its name after the commit.

**How it works.** Both kernels are built from their commits. Two new ones get the same programs, those of this checkout. In each round both open a new page, in two browsers, and measure the same row at the same moment. So other work on the machine meets both. After each round the browsers change sides. A row is left out of further rounds once it is known well enough, whichever side is faster.

**To know before you use it**

- Compare ratios of one run. Never compare the times of two runs.
- The rows are in `speed/rows.ts`. Those with "new page" are the first commands of a page, before the browser has compiled the kernel well. The others come after 1,200 commands.
- The three engines differ. A change on a hot path needs all three.
- A machine with other work is fine, but every row then needs more rounds. If the time is over first, the last line names the rows that are not known well enough.
- The commit must be in this clone and must have this runner. A branch that exists only on your computer has no name in a copy of the checkout elsewhere, so give the hash.
- With `before=today` all rows count the time that passes, and the old kernel gets fewer turns. It runs its own programs, so a difference may come from them.
- `raw=FILE` keeps the times of every round.

## What it leaves behind

Nothing. A run keeps everything in one folder, `wk-XXXXXX` in the temporary directory or in `STORAGE_SCRATCH_ROOT`. It ends its browsers and removes the folder when it is done, on an error and on a signal. A run that is stopped still shows every failure until then, and names each case that was under way as interrupted. Of a part that was through and only closing it shows the last lines of the log. When its time was over, the logs of the parts with a failure or an interruption, and of those that were only closing, stay in the folder until the next run. That run removes them, as it does with the folder of a run that ended by `kill -9`. It knows its own dead folders by a lock in them, and touches no others. `run.test.ts` checks all this.
