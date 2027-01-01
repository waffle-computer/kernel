/* What a program finds in its memory, and what one leaves behind that keeps to no rule. */
#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

enum { PAGE = 65536, DIRT = 0xa5, NEAR = 4096, TOO_MANY = 60000, WORDS = 1024, LINES = 100 };
/* A parent without room waits three seconds before it ends, and its child can only fork again after that. */
enum { FORKS = 3 };
/* A child that is over when its parent goes on is gone by then. */
enum { LOOKS = 100, LOOK_US = 10000 };
/* In seconds, and later than the limit of the cases that end the loop. A full computer can need three minutes for them. */
enum { LONGEST_S = 480 };
enum { ENTER_VFORK = 0x406, EXIT_VFORK = 7 };
extern unsigned char __stack_high, __data_end;
_Noreturn void leave(int) __attribute__((import_module("wasi_snapshot_preview1"), import_name("proc_exit")));
int32_t __waffle_rp_signal(int32_t, int32_t) __attribute__((import_module("runtime_proc"), import_name("signal")));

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
/* A `vfork` of which the kernel hears before it is asked for room. With today's C library it is a `fork`. */
static pid_t borrow(void) {
  __waffle_rp_signal(0, ENTER_VFORK);
  pid_t child = vfork();
  if (child != 0) __waffle_rp_signal(0, EXIT_VFORK);
  return child;
}
/* Asks for the program in `file`, or for a fork, until somebody ends it. Says each time why it gets none. */
static int insist(char *file, int borrows) {
  for (;;) {
    pid_t child = -1;
    if (file) execl(file, file, NULL);
    else child = borrows ? borrow() : fork();
    if (child == 0) _exit(0);
    if (child > 0) return puts("there was room") < 0;
    puts(strerror(errno));
    fflush(stdout);
  }
}
/*
 * Asks for the program in `file` without a rest, until somebody ends it. Says only the first time why it gets none. When nobody
 * ends it, an alarm does.
 */
static int repeat(char *file, int spawns) {
  char *none[] = {file, NULL};
  alarm(LONGEST_S);
  for (int said = 0;; said = 1) {
    pid_t child;
    int error = spawns ? posix_spawn(&child, file, NULL, NULL, none, none + 1) : (execv(file, none), errno);
    if (!error) return puts("there was room") < 0;
    if (said) continue;
    puts(strerror(error));
    fflush(stdout);
  }
}
/* A child of a signal handler gets a memory of its own also after `vfork`. */
static void insists(int signal) {
  (void)signal;
  exit(insist(NULL, 1));
}
static int handle(void) {
  signal(SIGUSR1, insists);
  return raise(SIGUSR1);
}
static volatile sig_atomic_t forked;
static void forks(int signal) {
  (void)signal;
  pid_t child = fork();
  if (child == 0) _exit(0);
  forked = child > 0 && waitpid(child, NULL, 0) == child;
}
/* Forks in a signal handler, says so, and stays until there is a file `stop`. */
static int stay(void) {
  signal(SIGUSR1, forks);
  raise(SIGUSR1);
  puts(forked ? "forked" : "refused");
  fflush(stdout);
  while (access("stop", F_OK)) usleep(1000);
  return 0;
}
/* Asks for the program in `file`, or for a fork, again and again. */
static int nags(char *file) {
  for (;;) {
    if (file) execl(file, file, NULL);
    else if (fork() == 0) _exit(0);
  }
}
/* So does each of its children, but only once. */
static int heirs(char *file) {
  for (;;) {
    pid_t child = fork();
    if (child == 0) _exit(execl(file, file, NULL));
    if (child < 0 || waitpid(child, NULL, 0) != child) return 1;
  }
}
/* Its child begins in the memory of the parent, who rests a moment and wants to end it then. */
static int outlast(int (*asks)(char *), char *file) {
  int status = 0;
  pid_t child = fork();
  if (child == 0) _exit(asks(file));
  usleep(1000);
  if (child < 0 || kill(child, SIGKILL) || waitpid(child, &status, 0) != child) return 1;
  return puts(WIFSIGNALED(status) ? "ended it" : "it ended before") < 0;
}
/*
 * A parent of the chain goes on, so there was room. That is right when its child is over. Otherwise nobody is left without a memory:
 * the child would only be refused the next fork, again and again.
 */
static int finds_room(pid_t child) {
  for (int looks = 0; looks < LOOKS; looks++) {
    if (waitpid(child, NULL, WNOHANG) != 0) return 0;
    usleep(LOOK_US);
  }
  kill(child, SIGKILL);
  waitpid(child, NULL, 0);
  return puts("there was room") < 0;
}
/* Each child goes on for its parent. It rests a moment, so the parent needs a memory of its own. The last one sees a file `stop`. */
static int chain(void) {
  for (int forks = 0; forks < FORKS || access("stop", F_OK);) {
    pid_t child = fork();
    if (child > 0) return finds_room(child);
    if (child == 0) {
      forks++;
      puts("forked");
      fflush(stdout);
    }
    usleep(1000);
  }
  return puts("the last one") < 0;
}
/* Others write lines to `file`. Tells how many short rests end between two of them, at most. So many are `enough`. */
static int rests(const char *file, int enough) {
  struct stat is = {0};
  int most = 0, rested = 0;
  for (int lines = 0; most < enough && lines < LINES;) {
    off_t was = is.st_size;
    usleep(1);
    if (stat(file, &is)) return 1;
    int isNew = is.st_size != was;
    lines += isNew;
    rested = isNew ? 0 : rested + 1;
    if (rested > most) most = rested;
  }
  return printf("%d\n", most) < 0;
}
static double now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return now.tv_sec * 1e3 + now.tv_nsec / 1e6;
}
/*
 * Others write lines of `length` bytes to `file`, and wait before each. Whether this program goes on meanwhile: between two of
 * them it never stands still for `ms`. Once is enough, because at other times the computer may be busy with something else.
 */
static int goes_on(const char *file, int length, double ms) {
  struct stat is;
  if (stat(file, &is)) return 1;
  double before = now_ms(), longest = 0;
  /* What was before the first line is not known. */
  for (int lines = -1; lines < LINES;) {
    off_t had = is.st_size / length;
    usleep(1);
    if (stat(file, &is)) return 1;
    double now = now_ms();
    if (now - before > longest) longest = now - before;
    before = now;
    if (is.st_size / length == had) continue;
    if (lines++ >= 0 && longest < ms) return puts("goes on") < 0;
    longest = 0;
  }
  return puts("stands still") < 0;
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
  if (!strcmp(what, "rests")) return rests(arg, argc > 3 ? atoi(argv[3]) : 1);
  if (!strcmp(what, "goes-on")) return argc > 4 ? goes_on(arg, atoi(argv[3]), atof(argv[4])) : 64;
  if (strcmp(grow((size_t)atol(arg)), "zeros")) return 2;
  if (!strcmp(what, "insist")) return insist(argc > 3 ? argv[3] : NULL, 0);
  if (!strcmp(what, "repeat")) return repeat(argv[3], argc > 4);
  if (!strcmp(what, "handle")) return handle();
  if (!strcmp(what, "stay")) return stay();
  if (!strcmp(what, "chain")) return chain();
  if (!strcmp(what, "nags")) return outlast(nags, argc > 3 ? argv[3] : NULL);
  if (!strcmp(what, "heirs")) return outlast(heirs, argv[3]);
  return 64;
}
