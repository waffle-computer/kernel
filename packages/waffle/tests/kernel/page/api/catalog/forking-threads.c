/*
 * A program with threads that starts children, which begin in its memory. `forking-threads TIMES WAY...` says for each way how many
 * of so many children have ended as they should, one after another, and why the first one could not begin.
 */
#include <errno.h>
#include <pthread.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

enum { ENDS = 7, LOST = 77 };
extern char **environ;
static volatile int number;
static char *const NEXT[] = {"/usr/bin/dash", "-c", ":", NULL};

/* `vfork` of the C library is a `fork` when a program has threads. The kernel has another one, and this is how a program asks for it. */
enum { ENTER_VFORK = 6 | 0x400, LEAVE = 8 };
#define CALL(module, name) __attribute__((import_module(module), import_name(name)))
CALL("runtime_proc", "signal") extern int32_t proc_signal(int32_t signal, int32_t mode);
CALL("runtime_proc", "fork_reserve") extern int32_t proc_fork_reserve(void);
CALL("runtime_proc", "fork_resume") extern int32_t proc_fork_resume(void);
/* Both have their names from the library, whose `fork` uses them too. A program may have this import only once. */
CALL("wafflify", "suspend") extern int32_t __wafflify_suspend(int32_t arena, int32_t length);
extern unsigned char __waffle_fork_arena[1 << 16];

static pid_t borrow(void) {
  proc_signal(0, ENTER_VFORK);
  int32_t result = proc_fork_reserve();
  if (result >= 0) {
    __wafflify_suspend((int32_t)(uintptr_t)__waffle_fork_arena, sizeof __waffle_fork_arena);
    result = proc_fork_resume();
  }
  proc_signal(0, LEAVE);
  errno = result < 0 ? -result : 0;
  return result < 0 ? -1 : result;
}

static void *nothing(void *unused) { return unused; }
static int status_of(pid_t child) {
  int status = 0;
  if (child < 0) return -1;
  if (waitpid(child, &status, 0) != child) return LOST;
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
/* The child reads what its parent writes later, and doesn't see what that has changed since. */
static int waits(void) {
  int ends[2];
  char byte = 0;
  if (pipe(ends)) return LOST;
  number = 1;
  pid_t child = fork();
  if (child == 0) {
    close(ends[1]);
    _exit(read(ends[0], &byte, 1) == 1 && number == 1 ? 0 : LOST);
  }
  int why = errno;
  number = 2;
  if (child > 0 && write(ends[1], &byte, 1) != 1) return LOST;
  close(ends[0]);
  close(ends[1]);
  errno = why;
  return status_of(child);
}
static int starts(void) {
  pid_t child = fork();
  if (child == 0) _exit(execve(NEXT[0], NEXT, environ));
  return status_of(child);
}
static int spawns(void) {
  pid_t child = -1;
  errno = posix_spawn(&child, NEXT[0], NULL, NULL, NEXT, environ);
  return status_of(errno ? -1 : child);
}
static int borrows(void) {
  number = 1;
  pid_t child = borrow();
  if (child == 0) {
    number = 2;
    _exit(0);
  }
  int status = status_of(child);
  return status == 0 && number != 2 ? LOST : status;
}
static const struct {
  const char *name;
  int (*make)(void);
} WAYS[] = {{"waits", waits}, {"starts", starts}, {"spawns", spawns}, {"borrows", borrows}};

static void try(const char *name, int times) {
  int right = 0, status = 0, why = 0;
  for (size_t at = 0; at < sizeof WAYS / sizeof *WAYS; at++) {
    if (strcmp(WAYS[at].name, name)) continue;
    while (right < times && (status = WAYS[at].make()) == 0) right++;
    why = errno;
  }
  printf("%s: %d", name, right);
  if (status > 0) printf(", then one ended with %d", status);
  if (status < 0) printf(", then %s", why == ENOMEM ? "ENOMEM" : strerror(why));
  puts("");
  fflush(stdout);
}
int main(int count, char **args) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, nothing, NULL) || pthread_join(thread, NULL)) return ENDS;
  for (int at = 2; at < count; at++) try(args[at], atoi(args[1]));
  puts("it goes on");
  return 0;
}
