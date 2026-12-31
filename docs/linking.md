# Link a program with its libraries

Use [the build and installation guide](guides/link-libraries.md) for a working
C example. `linkedSource` from `@waffle-os/runtime/programs` returns a
loader you can pass to a package or `registerProgram`.

## Inputs

A `LinkedProgram` contains one `core`, an ordered array of `libraries`
and the name of the core's `reserve` function. It takes a byte count and an
alignment and returns the address of the library's memory. Zero means failure.

Each `LinkedMember` has an `id`, a `source` and two ordered lists of exports,
`initializeMemory` and `initialize`. Use empty arrays when no calls are needed.
The source can be a `Uint8Array` or a function that takes an `AbortSignal`
and returns bytes or a promise of bytes.

## Loading and cancellation

The loader snapshots the lists and byte arrays when you call `linkedSource`.
On first use it requests all parts together. If one fails, it signals the
other loaders to stop. Pass the signal through to fetch. The loader joins
the parts into one Wasm module before the kernel runs it.

## Supported emitted profile

Use an ordinary command as the core and position-independent libraries.
The core exports the functions and globals its libraries need. A library
cannot depend on a sibling library's exports. The set of libraries is fixed.
There is no `dlopen`. See [limits](guides/link-libraries.md#limits) and
[link errors](guides/link-libraries.md#when-it-doesnt-start).
