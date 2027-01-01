# Join a program with its libraries

Some programs come as a core and one or more libraries. A JavaScript runtime with a choice of
engines is one: the core is the same file for all of them, and each engine is a library.
`linkedSource` makes one program of such parts. It loads them when the program first runs and joins
them into a single Wasm module, so the kernel starts, stops and signals it like any other program.

It needs runtime 0.0.213 or later. Runtime 0.0.212 had `prepareLinkPlan` instead, and
[a table at the end](#coming-from-preparelinkplan) says what became of it. See
[the linking reference](../linking.md) for the inputs.

## Build the parts

The core is an ordinary command. It also has a function that gives each library its memory. This one
lets a library register the function that evaluates a text:

```c
/* core.c */
#include <stdio.h>
#include <stdlib.h>

/* Each library gets its memory here, once. */
void *library_memory(size_t size, size_t alignment) {
  if (alignment < sizeof(void *)) alignment = sizeof(void *);
  return aligned_alloc(alignment, (size + alignment - 1) / alignment * alignment);
}

static int (*evaluate)(const char *text);
void engine_register(int (*function)(const char *text)) { evaluate = function; }

int main(int count, char **words) {
  if (count < 2 || !evaluate) return 2;
  printf("%d\n", evaluate(words[1]));
  return 0;
}
```

The library is compiled with `-fPIC` and uses whatever the core exports. This engine can only add:

```c
/* adder.c */
#include <stdlib.h>

void engine_register(int (*function)(const char *text));

static int evaluate(const char *text) {
  int sum = 0;
  for (char *end; *text; text = *end ? end + 1 : end) sum += strtol(text, &end, 10);
  return sum;
}
__attribute__((constructor)) static void construct(void) { engine_register(evaluate); }
```

Build both with the [C sysroot](../wasi-libc.md#build-and-link):

```sh
CC="$WASI_SDK_PATH/bin/clang --target=wasm32-wasip1 --sysroot=$PATCHED_SYSROOT -O2"

$CC core.c -o core.wasm -Wl,--export-table,--export=library_memory \
  -Wl,--export=engine_register,--export=strtol,--export=__stack_pointer

$CC -fPIC -c adder.c -o adder.o
"$WASI_SDK_PATH/bin/wasm-ld" --shared --experimental-pic --no-entry --allow-undefined \
  --import-memory=env,memory --import-table --export=__wasm_call_ctors adder.o -o adder.wasm
```

The core has to export every name that a library uses and doesn't define itself, here
`engine_register`, `strtol` and the stack pointer. A library doesn't see the names of another library.
It can import functions of the kernel, such as those of `wasi_snapshot_preview1`, without the core.

Publish both files as the linker wrote them. A `prepared` receipt describes the bytes of one finished
program, and this one is only made in the page.

## Install the program

```ts
import { createRuntime } from "@waffle-os/runtime";
import { defineProgramPackage, linkedSource } from "@waffle-os/runtime/programs";

const part = (url: URL) => async (signal: AbortSignal) => {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${url} answered with status ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

const adder = defineProgramPackage({
  name: "adder",
  programs: [
    {
      path: "/usr/bin/adder",
      source: linkedSource({
        core: {
          id: "core",
          source: part(new URL("./core.wasm", import.meta.url)),
          initializeMemory: [],
          initialize: [],
        },
        libraries: [
          {
            id: "adder",
            source: part(new URL("./adder.wasm", import.meta.url)),
            initializeMemory: [],
            initialize: ["__wasm_call_ctors"],
          },
        ],
        reserve: "library_memory",
      }),
    },
  ],
});

const runtime = createRuntime({ programs: { onDemand: [adder] } });
const { stdout } = await runtime.run("/usr/bin/adder", ["1+2+39"]);
console.log(new TextDecoder().decode(stdout.bytes)); // 42
```

`registerProgram(path, { source: linkedSource({ … }) })` works too. A `source` can also be the bytes
themselves. For a second engine, install a second program with the same core and another library.

## Say what has to be called first

Nobody can guess which exports of a part have to run before `main`, so the plan lists them. All of
them take nothing and return nothing. When the program starts, this happens in order:

1. The core's `initializeMemory`, then its `initialize`.
2. For each library in turn: `reserve(bytes, alignment)` gives it memory, which is cleared. Its data goes
   there. Then its own `initializeMemory` and `initialize` run.
3. The core's `_start`.

`_start` from the C library calls the core's own constructors, which is why the core above lists
nothing. If yours doesn't do that, export `__wasm_call_ctors` and put it into the core's `initialize`.

`initializeMemory` is for a library whose data is passive, as `wasm-ld` writes it for some builds. Name
the function that copies the data, and after it the one that applies the relocations:

```ts
const stages = {
  initializeMemory: ["engine_initialize_memory", "engine_apply_data_relocs"],
  initialize: ["engine_call_ctors", "engine_register"],
} satisfies Pick<import("@waffle-os/runtime/programs").LinkedMember, "initializeMemory" | "initialize">
```

A library with ordinary data and an export `__wasm_apply_data_relocs` doesn't list that one. It is
called without being named.

`reserve` answers a multiple of the alignment, or 0 when there is no memory left. The program then
ends before `main`. A library keeps its memory until the program ends.

## Signals need no help

The kernel adds its own checks to every function and loop of the joined program, the library's too. A
library that computes forever can be ended, shares its Worker with other programs, and can wait for a
pipe. It doesn't have to call anything for that. A part that looks for signals by itself still works.

## When it doesn't start

The program ends with `EIO` when one of its parts doesn't load, isn't valid Wasm or doesn't fit the
others. A shell says "I/O error", and its status is 126. The next start loads all parts again.

To see why, install with `installPrograms` in place of the `onDemand` option.
`onLoad` gets the reason. That is the error your own function threw, or one with the `code` `"ENOEXEC"`
and a message that begins with `link` and the `id` of the part:

| Message                                                                     | What to do                                                    |
| --------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `link adder: unresolved required function env.strtol`                       | Export the function from the core.                            |
| `link adder: GOT.func.strtol requires a core or same-side function export`  | The same. The library takes the address of the function.      |
| `link adder: env.__stack_pointer requires a core mutable i32 global export` | Link the core with `--export=__stack_pointer`.                |
| `link adder: passive data requires declared memory stages`                  | Name the function that copies the data in `initializeMemory`. |
| `link core: exports no function library_memory`                             | Export the function that the plan names as `reserve`.         |
| `link core: this core runs only in a memory group`                          | Link the core without `-pie`.                                 |

```ts
import { installPrograms } from "@waffle-os/runtime/programs"

await installPrograms(runtime, [adder], {
  onLoad: (program, state) => {
    if (state.kind === "error") console.error(program.path, state.error);
  },
});
```

## What it costs

The page joins the parts on first use. The kernel prepares and compiles the
result like any program without a receipt.

While it joins them, the page holds the parts, what the browser compiles from them and the joined
program at the same time. That's the moment to look at if an iPhone runs out of memory.

Stack traces keep the names of the core's functions, but not those of a library. The core's go too if a
library imports a function of the kernel that the core doesn't import, because then all of them get
other numbers. Import the function in the core as well to keep them.

## Limits

- A program with libraries can't `fork`. It can start other programs with `posix_spawn`.
- It can't have threads, a second memory or exception tags.
- The libraries are fixed. There is no `dlopen`.
- If the core changes its table while it starts, a library that takes the address of a core function
  may get the function that was there before.

## Coming from `prepareLinkPlan`

| Before                                                                                                       | Now                                                                                   |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `prepareLinkPlan(plan)`, then `module: plan.entryModule` and `linkPlan: plan.shared` in the Worker's request | `source: linkedSource(plan)`                                                          |
| An adapter, `linkedWorkerHooks()` and `instantiateLinkPlan` in your own Worker                               | Nothing. It runs in the kernel's Workers.                                             |
| `cooperative: true` and `checkpoint` for each part                                                           | Leave them out.                                                                       |
| `initializeMemory`, `initialize`, `reserve` and `id`                                                         | The same.                                                                             |
| The hook `instantiated`, which reads the core's data before the constructors                                 | Do that in a function of the core, and name it last in the core's `initializeMemory`. |
| `plan.memberModule(id)` for checks of your own                                                               | Compile the part yourself in its `source` function, before you return its bytes.      |
