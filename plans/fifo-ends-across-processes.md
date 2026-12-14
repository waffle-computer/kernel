# FIFO command checks

Run both Bash redirections on Bun and in Chromium, Firefox and WebKit Workers.

- Verify that `cat < fifo` reads the writer's bytes.
- Run `exec 3<fifo; child` and verify that the child reads through fd 3.

The `posix-modes` fixture calls `mkfifo(3)` directly. When the command ships,
create the FIFO with `mkfifo` and repeat the same checks on each host.
