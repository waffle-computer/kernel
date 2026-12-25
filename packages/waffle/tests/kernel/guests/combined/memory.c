/* What a program finds in its memory, and what one leaves behind that keeps to no rule. */
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

enum { PAGE = 65536, DIRT = 0xa5, NEAR = 4096, TOO_MANY = 60000, WORDS = 1024 };
extern unsigned char __stack_high, __data_end;
_Noreturn void leave(int) __attribute__((import_module("wasi_snapshot_preview1"), import_name("proc_exit")));

static uint32_t given[WORDS] = {0x600d, 0x600d}, empty[WORDS];

static size_t size(void) { return __builtin_wasm_memory_size(0); }
/* Where the first byte is that is not zero, or `end`. The compiler may not know that address 0 is not an object. */
static size_t dirty(size_t from, size_t end) {
  __asm__("" : "+r"(from));
  for (; from < end; from++)
    if (*(volatile unsigned char *)from) return from;
  return end;
}
static void spoil(size_t from, size_t end) {
  __asm__("" : "+r"(from));
  for (; from < end; from++)
    *(volatile unsigned char *)from = DIRT;
}
/* Grow by `pages`, look for something that is not zero, and leave dirt behind. */
static const char *grow(size_t pages) {
  size_t before = size();
  if (__builtin_wasm_memory_grow(0, pages) != before) return "no memory";
  if (size() != before + pages) return "another size";
  if (dirty(before * PAGE, size() * PAGE) != size() * PAGE) return "dirt";
  spoil(before * PAGE, size() * PAGE);
  return "zeros";
}
/* A child has a size of its own, and leaves nothing behind for its parent. */
static int child(size_t pages) {
  size_t before = size();
  pid_t pid = fork();
  if (pid == 0) _exit(strcmp(grow(pages), "zeros") != 0);
  int status = -1;
  waitpid(pid, &status, 0);
  printf("child %d, parent %s, %s\n", status, size() == before ? "as before" : "grown", grow(pages));
  return 0;
}
static int refused(void) {
  size_t before = size();
  int right = __builtin_wasm_memory_grow(0, TOO_MANY) == SIZE_MAX && __builtin_wasm_memory_grow(0, SIZE_MAX) == SIZE_MAX;
  puts(right && size() == before ? "refused" : "wrong");
  return 0;
}
/* What a new program must find: an unused stack, and its variables as they were compiled. */
static int clean(void) {
  size_t frame = (size_t)__builtin_frame_address(0) - NEAR, at = dirty(0, frame);
  if (at != frame) return printf("dirt in the stack at %zu\n", at);
  if (given[0] != 0x600d || given[1] != 0x600d || given[2] || dirty((size_t)empty, (size_t)(empty + WORDS)) != (size_t)(empty + WORDS))
    return printf("other variables\n");
  given[0] = empty[0] = 1;
  puts("clean");
  return 0;
}
/* Write everywhere but into the frames that are in use, also far below the stack pointer, and go. */
static int stray(const char *how) {
  int trap = !strcmp(how, "trap"), killed = !strcmp(how, "kill");
  __builtin_wasm_memory_grow(0, 3);
  spoil(0, (size_t)__builtin_frame_address(0) - NEAR);
  spoil((size_t)&__stack_high, size() * PAGE);
  if (trap) __builtin_trap();
  if (killed) kill(getpid(), SIGKILL);
  leave(3);
}
/* Write behind the end of its own memory, where one that ran before may have left room. Without that room it traps. */
static int beyond(size_t pages) {
  size_t end = size() * PAGE;
  spoil(end, end + pages * PAGE);
  leave(4);
}
/* Takes `pages` and asks for a fork, or for the program in `file`, until somebody ends it. Says once why it gets none. */
static int insist(size_t pages, char *file) {
  if (strcmp(grow(pages), "zeros")) return 2;
  for (int refused = 0;; refused++) {
    pid_t child = file ? execl(file, file, NULL) : fork();
    if (child == 0) _exit(0);
    if (child > 0) return puts("there was room") < 0;
    if (refused > 0) continue;
    puts(strerror(errno));
    fflush(stdout);
  }
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "", *arg = argc > 2 ? argv[2] : "";
  if (!strcmp(what, "size")) return printf("%zu\n", size()) < 0;
  if (!strcmp(what, "grow")) return puts(grow((size_t)atol(arg))) < 0;
  if (!strcmp(what, "child")) return child((size_t)atol(arg));
  if (!strcmp(what, "refused")) return refused();
  if (!strcmp(what, "clean")) return clean();
  if (!strcmp(what, "stray")) return stray(arg);
  if (!strcmp(what, "beyond")) return beyond((size_t)atol(arg));
  if (!strcmp(what, "insist")) return insist((size_t)atol(arg), argc > 3 ? argv[3] : NULL);
  return 64;
}
