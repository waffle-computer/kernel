/*
 * While a program forks, it keeps its stack in its own memory. A stray pointer can break it there, and then the program
 * cannot go on.
 */
static inline void break_saved_stack(void) {
#ifdef __wasm__
  extern __attribute__((visibility("hidden"))) unsigned char __waffle_fork_arena[];
  enum { HEADER_BYTES = 32, ROOM_AT = 8 };
  /* How much room the first piece has. The next fork saves the stack there again. */
  *(volatile unsigned *)(__waffle_fork_arena + HEADER_BYTES + ROOM_AT) = 0;
#endif
}
