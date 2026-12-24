/*
 * While a program forks, it keeps its stack in its own memory. A stray pointer can break it there, and then the program
 * cannot go on. Comes after the `common.h` of a folder.
 */
static inline void break_saved_stack(void) {
#ifdef __wasm__
  extern __attribute__((visibility("hidden"))) unsigned char __waffle_fork_arena[];
  enum { HEADER_BYTES = 32, ROOM_AT = 8 };
  /* How much room the first piece has. The next fork saves the stack there again. */
  *(volatile unsigned *)(__waffle_fork_arena + HEADER_BYTES + ROOM_AT) = 0;
#endif
}
/* Whether everybody ends that `work` starts, and whoever does it. All of them have the other end of a pipe. */
static inline void say_whether_all_end(void (*work)(void)) {
  int held[2];
  pipe(held);
  pid_t child = fork();
  if (child < 0) give_up("fork");
  if (child == 0) {
    close(held[0]);
    work();
    _exit(0);
  }
  close(held[1]);
  puts(comes(held[0], PATIENCE_MS) ? "all have ended" : "somebody is left");
}
