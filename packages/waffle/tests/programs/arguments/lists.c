/* The longest lists of arguments and environment that a new program can get, and lists that are one byte longer. */
#include "common.h"
#include <spawn.h>
#include <stdint.h>
#include <sys/resource.h>
#include "../../../kernel/abi/generated/waffle_limits.h"

enum { POINTER = sizeof(char *), WHOLE = 0, CHANGED = 3, NO_START = 4, HASH_AT = 2, FIRST = 3, SHORT = 8 };
static char self[256];
/* Linux counts the path of the program too. */
static size_t path_bytes;

/* On Linux the limit is a quarter of the stack's. This is the usual stack, and it makes the limit the same. */
static void same_limit(void) {
#ifndef __wasi__
  struct rlimit stack;
  must(getrlimit(RLIMIT_STACK, &stack), "getrlimit");
  stack.rlim_cur = 4 * (rlim_t)WAFFLE_ARG_MAX;
  must(setrlimit(RLIMIT_STACK, &stack), "setrlimit");
  path_bytes = strlen(self) + 1;
#endif
}

static uint32_t hash_of(char *const *list, uint32_t hash) {
  for (; *list; list++)
    for (const char *at = *list;; at++) {
      hash = (hash ^ (unsigned char)*at) * 16777619u;
      if (!*at) break;
    }
  return hash;
}
static uint32_t hash_both(char *const *argv, char *const *envp) { return hash_of(envp, hash_of(argv + FIRST, 2166136261u)); }

static void *room(size_t count, size_t size) {
  void *at = calloc(count, size);
  if (!at) give_up("calloc");
  return at;
}
/* A string that takes up so many bytes with its NUL. */
static char *text(size_t bytes) {
  static unsigned made;
  char *at = room(bytes, 1);
  memset(at, 'a' + made++ % 26, bytes - 1);
  return at;
}

static void put_error(int error) { printf("%s\n", error == E2BIG ? "E2BIG" : error_name(error)); }
static void ended(pid_t child) {
  int status;
  must(waitpid(child, &status, 0), "waitpid");
  if (status == 0) printf("whole\n");
  else if (!WIFEXITED(status) || WEXITSTATUS(status) != NO_START) printf("changed, status %x\n", (unsigned)status);
}
static void by_execve(char **argv, char **envp) {
  fflush(stdout);
  pid_t child = checked(fork());
  if (child == 0) {
    execve(self, argv, envp);
    put_error(errno);
    fflush(stdout);
    _exit(NO_START);
  }
  ended(child);
}
static void by_spawn(char **argv, char **envp) {
  pid_t child;
  int error = posix_spawn(&child, self, NULL, NULL, argv, envp);
  if (error) put_error(error);
  else ended(child);
}
static void start(const char *what, char **argv, char **envp) {
  char hash[9];
  snprintf(hash, sizeof hash, "%08x", (unsigned)hash_both(argv, envp));
  argv[HASH_AT] = hash;
  printf("%s, execve: ", what);
  by_execve(argv, envp);
  printf("%s, posix_spawn: ", what);
  by_spawn(argv, envp);
}

/* Both lists together take up `total` bytes, and each string at most `most`. Every other one is in the environment. */
static void fill(const char *what, size_t total, size_t most) {
  size_t count = total / (most + POINTER) + 2;
  char **argv = room(count / 2 + FIRST + 2, sizeof *argv), **envp = room(count / 2 + 2, sizeof *envp);
  argv[0] = "lists";
  argv[1] = "arrived";
  size_t left = total - path_bytes - sizeof "lists" - sizeof "arrived" - sizeof "01234567" - FIRST * POINTER;
  for (size_t i = 0; left > 0; i++) {
    /* The last one needs room for its pointer and its NUL. */
    size_t next = left <= most + POINTER ? left : most + POINTER;
    if (next < left && left - next < POINTER + 1) next = left - (POINTER + 1);
    if (i % 2) envp[i / 2] = text(next - POINTER);
    else argv[FIRST + i / 2] = text(next - POINTER);
    left -= next;
  }
  start(what, argv, envp);
}
static void one(const char *what, size_t bytes) {
  char *argv[] = {"lists", "arrived", NULL, text(bytes), NULL}, *envp[] = {NULL};
  char *plain[] = {"lists", "arrived", NULL, NULL}, *entry[] = {text(bytes), NULL};
  char line[64];
  snprintf(line, sizeof line, "an argument %s", what);
  start(line, argv, envp);
  snprintf(line, sizeof line, "an entry %s", what);
  start(line, plain, entry);
}

int main(int count, char **args) {
  begin();
  extern char **environ;
  if (count >= FIRST && !strcmp(args[1], "arrived"))
    return strtoul(args[HASH_AT], NULL, 16) == hash_both(args, environ) ? WHOLE : CHANGED;
  must(readlink("/proc/self/exe", self, sizeof self - 1), "readlink");
  same_limit();
  if (count > 1 && !strcmp(args[1], "reported")) {
    printf("%ld\n", sysconf(_SC_ARG_MAX));
    return 0;
  }
  one("of the most bytes", WAFFLE_ARG_STRING_MAX);
  one("of one more", WAFFLE_ARG_STRING_MAX + 1);
  fill("long strings of the most bytes", WAFFLE_ARG_MAX, WAFFLE_ARG_STRING_MAX);
  fill("long strings of one more", WAFFLE_ARG_MAX + 1, WAFFLE_ARG_STRING_MAX);
  fill("short strings of the most bytes", WAFFLE_ARG_MAX, SHORT);
  fill("short strings of one more", WAFFLE_ARG_MAX + 1, SHORT);
  return 0;
}
