/*
 * Programs that call themselves until the stack is used up. No function here keeps anything in memory, so that in
 * WebAssembly the engine's own stack ends first. The depth differs from run to run, so the stack also ends inside of calls.
 */
#include "common.h"
#include <signal.h>

/* `limit` never changes, but the compiler can't know it. */
static volatile int sink, limit;
static int null_fd;

__attribute__((noinline)) static int plain(int depth) {
  if (limit < 0) return 0;
  int below = plain(depth + 1);
  sink += below;
  return below ^ depth;
}
__attribute__((noinline)) static int asking(int depth) {
  if (limit < 0) return 0;
  sink += getppid();
  int below = asking(depth + 1);
  sink += below;
  return below ^ depth;
}
__attribute__((noinline)) static int writing(int depth) {
  if (limit < 0) return 0;
  sink += (int)write(null_fd, "x", 1);
  int below = writing(depth + 1);
  sink += below;
  return below ^ depth;
}
__attribute__((noinline)) static int opening(int depth) {
  if (limit < 0) return 0;
  sink += close(open("/dev/null", O_RDONLY));
  int below = opening(depth + 1);
  sink += below;
  return below ^ depth;
}
__attribute__((noinline)) static int failing(int depth) {
  if (limit < 0) return 0;
  sink += close(-1);
  int below = failing(depth + 1);
  sink += below;
  return below ^ depth;
}
static void on_signal(int signal) {
  (void)signal;
  if (write(1, "the handler ran\n", 16) != 16) _exit(1);
}

int main(int count, char **args) {
  begin();
  no_core();
  null_fd = (int)must(open("/dev/null", O_WRONLY), "open");
  const char *way = count > 1 ? args[1] : "plain", *more = count > 2 ? args[2] : "";
  if (strcmp(more, "handler") == 0) signal(SIGSEGV, on_signal);
  if (strcmp(more, "ignored") == 0) signal(SIGSEGV, SIG_IGN);
  if (strcmp(more, "fork") == 0) {
    pid_t child = checked(fork());
    if (child != 0) {
      printf("the child %s, and its parent goes on\n", end_of(child));
      return 0;
    }
  }
  puts("it begins");
  int depth = limit;
  if (strcmp(way, "asking") == 0) sink = asking(depth);
  else if (strcmp(way, "writing") == 0) sink = writing(depth);
  else if (strcmp(way, "opening") == 0) sink = opening(depth);
  else if (strcmp(way, "failing") == 0) sink = failing(depth);
  else sink = plain(depth);
  puts("it came back");
  return 0;
}
