# Shared libc process calls

The command profile links `waffle-process.o` once, including when fork is enabled.
Waffle serves pipes, descriptor duplication and close-on-exec through the process service.
The Node runner emulates PID 42, keeps descriptors close-on-exec, and returns `ENOTSUP`
for pipes and duplication. Libc translates unsupported `F_DUPFD` requests to `EINVAL`
and falls back to Preview 1 polling for sleep. The reference cases live in
`tools/program-wasi-command.test.ts` and the libc descriptor fixtures.
