# 004. Load the process service on first spawn

Superseded. The [shared kernel](../architecture.md) starts the first
program Worker with the runtime. The rest of this record describes the
previous kernel.

Date: 2026-10-17

## Context

Many pages need only a filesystem. The process supervisor, executable registry and process table are most of the runtime's code. A guest that blocks still needs a pid before the page has imported any of that code.

## Decision

The supervisor, registry and table are dynamically imported on the first spawn. Small leaves that a blocked guest needs earlier, the identity allocator, typed outcomes and signal state, load up front and must not import the service barrel. A first-spawn stub reserves the pid synchronously and shares one delayed activation promise. `AGENTS.md` makes the rule permanent: do not load the process implementation before the first spawn.

## Alternatives considered

- **Load everything with `createRuntime()`.** Every page pays for processes, including pages that never spawn. This is the simpler design and the one the size gates prevent.
- **Precreate workers before process use.** This would charge filesystem-only pages for process startup. After the first worker launch, the broker instead precreates at most two unused workers across all URLs. Workers are single-use; compiled modules retain the existing per-registration and bounded content caches.

## Consequences

- `runtime.processes()` is asynchronous, and registering a program or adapter does not activate the service.
- Identity allocation lives in shared memory so a blocked guest can reserve a pid before activation.
- [Bundle measurements](../benchmarks/#bundle-sizes) distinguish the core entry from the first spawn.
