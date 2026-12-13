# Plans

Working plans for the agents and people who build Waffle. These files are not user documentation. `AGENTS.md` sends agent lanes here for the owning plan, so the folder keeps its path. The public docs and the README do not link to it.

Live plans: `001-vfs-family.md` (approved, in progress) and `browser-runtime.md` (boundaries overview plus two merged admission repairs). A finished plan becomes an ADR in `docs/adr/`, a public doc, or gets deleted.

Threaded programs run on the default launcher, with browser CI coverage documented in
[Run the Runtime thread fixture](../docs/threads-runtime-runner.md).
[Toolchain research and prior-art references](wasi-threads-references.md) keeps the background
notes. Physical iPhone qualification remains follow-up work.

Approved (owner, 2026-11-02): [Guest graphics](guest-graphics.md), an overview of three plans that
let a WASI guest open a window and draw with WebGPU: [windows, input and a winit backend](guest-windows.md),
the [WebGPU bridge](gpu-bridge.md) and a [wgpu backend](wgpu-backend.md). It also records where
the guest Rust crates live (outside this repository) and what Horizon, the first consumer, needs.
The WebGPU bridge is active since 2026-11-06; its [implementation design](gpu-bridge-implementation.md)
holds the slices. Windows and the wgpu backend stay scheduled later.

Approved, preserved for later (owner, 2026-11-04): [Vite 8 in the playground](vite8-playground.md).

Approved, scheduled later (owner, 2026-11-16): [A live shell on the landing page](site-live-shell.md).

Approved, scheduled later: [Right-size shared-memory defaults](reservation-defaults-later.md), moved from `docs/` after the VFS kernel cutover.

Approved (2026-12-05): [Git stash follow-ups](git-stash.md), one fix PR each, compared with native Git.

Approved (2026-12-10, revised 2026-12-11): [FIFO and socket file types in uutils programs](uutils-fifo-filetype.md), so `ls -l`, `ls -F`, `find -type p` and `find -type s` see FIFOs and sockets.

[FIFO ends across processes](fifo-ends-across-processes.md) was approved on 2026-12-10.
Inheritance and staged `addopen` are covered. Bash redirection and the `mkfifo` utility remain.

[Device descriptors](device-mark.md) now retain their character type across threads and processes. The plan records the separate positional write gap.

[Procfs follow-ups](procfs-linux-gaps.md) (approved 2026-12-11) track the unreleased libc
thread-name wrappers, the limits of `cpuinfo` and upstream build blockers for `ps` and `pgrep`.

[Shared libc follow-ups](shared-libc-followups.md): renaming the shared startup object (idea), and linking the process surface with the profile (approved 2026-12-11).

Approved, scheduled after the threads launcher: [Call-scoped description holds](call-scoped-description-holds.md), so a call keeps the description its descriptor named when another thread replaces it mid-call.

Approved, scheduled after the threads launcher: [Thread image Worker prewarm and kill latency](thread-worker-prewarm.md), measuring a thread create in browsers, keeping one loaded Worker ready for thread images, and profiling kill-to-exit of a threaded process.

Approved (2026-12-11): [Node host follow-ups](node-host.md), multiple host directories, external changes and workload qualification.

Approved [endpoint slot follow-ups](endpoint-slot-followups.md) cover remaining lane costs, endpoint
transfer limits and delayed reports for missing notices. Exact spawn already batches file
actions, and a sibling's attach wait handles fatal signals and job stops.

Approved, scheduled later (owner, 2026-12-03): [Library adoption](library-adoption.md), terminal behavior from `line-discipline` and a disk image import and export tool. It also records the packet networking, Preview 2 and source-line ideas, and why `tcpip.js` was rejected.

Idea: [UDP over WebTransport datagrams](udp-over-webtransport.md), deferred until a real-time UDP program needs it.
