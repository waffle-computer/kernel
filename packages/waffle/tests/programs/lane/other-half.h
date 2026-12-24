/*
 * What the programs of this folder share. They wait for another process in every way there is, and start it with
 * posix_spawn: a program that runs JavaScript has a Worker of its own, and no fork.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;
/* More than fits into 128 KiB, and no multiple of anything. */
#define LARGE 300007
/*
 * Most often long enough for the other side to be asleep, because a call that has to wait takes another way. What is
 * printed must not depend on it: both sides may be late, so whoever has to come second waits until it is told.
 */
#ifndef A_WHILE
#define A_WHILE 60
#endif

static const char *self;
static char large[LARGE], copy[LARGE];

/* Every run keeps its names in a folder of its own, because two may run at once. The other half starts there too. */
static char folder[] = "/tmp/lane-XXXXXX";
static void enter_folder(void) {
  if (!mkdtemp(folder) || chdir(folder)) perror(folder), exit(1);
}
/* It has to be empty by then. */
static void leave_folder(void) {
  if (chdir("/") || rmdir(folder)) perror(folder), exit(1);
}
static void rest(int ms) {
  struct timespec left = {ms / 1000, (ms % 1000) * 1000000L};
  while (nanosleep(&left, &left) && errno == EINTR) {}
}
/* The other half: this program with a role, and a word for it. */
static pid_t start(const char *role, const char *word) {
  pid_t pid;
  char *arguments[] = {(char *)self, (char *)role, (char *)word, NULL};
  fflush(stdout);
  int error = posix_spawnp(&pid, self, NULL, NULL, arguments, environ);
  if (error) printf("cannot start %s: %s\n", role, strerror(error)), exit(1);
  return pid;
}
static pid_t start_with(const char *role, int number) {
  char word[16];
  snprintf(word, sizeof word, "%d", number);
  return start(role, word);
}
/* Says how the other half ended. */
static void ended(pid_t pid) {
  int status = -1;
  while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
  if (WIFEXITED(status)) printf("the other half: exit %d\n", WEXITSTATUS(status));
  else printf("the other half: signal %d\n", WTERMSIG(status));
}
/* C libraries describe errors in words of their own. */
static const struct { int number; const char *name; } ERRORS[] = {
  {EADDRINUSE, "EADDRINUSE"}, {EAGAIN, "EAGAIN"}, {EBADF, "EBADF"}, {EEXIST, "EEXIST"}, {EINTR, "EINTR"}, {EINVAL, "EINVAL"},
  {EMSGSIZE, "EMSGSIZE"}, {ENOENT, "ENOENT"}, {ENOSYS, "ENOSYS"}, {ENOTSOCK, "ENOTSOCK"}, {ENXIO, "ENXIO"}, {EPIPE, "EPIPE"},
};
static const char *name_of(int error) {
  for (size_t i = 0; i < sizeof ERRORS / sizeof *ERRORS; i++)
    if (ERRORS[i].number == error) return ERRORS[i].name;
  return strerror(error);
}
/* Prints a result, with the error when there is one. */
static void say(const char *what, long result) {
  int error = errno;
  if (result < 0) printf("%s: %s\n", what, name_of(error));
  else printf("%s: %ld\n", what, result);
}
static void fill(char *bytes, size_t length) {
  for (size_t i = 0; i < length; i++) bytes[i] = (char)(i * 7 + (i >> 8));
}
/* How many bytes from the start on are as `fill` makes them. */
static long right(const char *bytes, size_t length) {
  size_t i = 0;
  while (i < length && bytes[i] == (char)(i * 7 + (i >> 8))) i++;
  return (long)i;
}
static volatile sig_atomic_t handled;
static void count(int signal) {
  (void)signal;
  handled++;
}
static void handle(int signal, void (*handler)(int), int flags) {
  struct sigaction action = {.sa_handler = handler, .sa_flags = flags};
  sigaction(signal, &action, NULL);
}
/* Has the other half send a signal to this process in a while. For one that is blocked or ignored until the call, which then can't miss it. */
static pid_t signal_soon(int signal) {
  char word[32];
  snprintf(word, sizeof word, "%d %d", (int)getpid(), signal);
  return start("signal", word);
}
/* For a call that a handler ends: the first signal can come before the call, so it is sent again and again until `quiet`. */
static pid_t keep_signalling(int signal) {
  char word[32];
  snprintf(word, sizeof word, "%d %d", (int)getpid(), signal);
  return start("signals", word);
}
/* None comes after this. */
static void quiet(pid_t sender) {
  kill(sender, SIGKILL);
  while (waitpid(sender, NULL, 0) < 0 && errno == EINTR) {}
}
static int send_signal(const char *role, const char *word) {
  int pid, signal;
  if (sscanf(word, "%d %d", &pid, &signal) != 2) return 2;
  int error;
  do {
    rest(A_WHILE);
    error = kill(pid, signal);
  } while (!error && !strcmp(role, "signals"));
  return error != 0;
}
