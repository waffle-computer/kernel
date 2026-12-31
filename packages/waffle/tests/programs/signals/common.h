/* What the programs of this folder have in common. */
#ifndef SIGNALS_COMMON_H
#define SIGNALS_COMMON_H
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif

/* `AT_REST_MS`: a wait has begun by then, as a rule. No case may be wrong when it hasn't. */
enum { PATIENCE_MS = 10000, AT_REST_MS = 20, MS_NS = 1000000 };

/* Whole lines go out at once, so a fork copies none. A signal that ends a program leaves no core file on Linux. */
static inline void begin(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
#ifdef __linux__
  prctl(PR_SET_DUMPABLE, 0);
#endif
}

/*
 * A number that no fork gave is -1, and a signal for -1 goes to everything that the user may signal. So every fork and
 * spawn goes through `checked` or `started`, and every signal for another process through `send_to` or `send_to_group`.
 */
static inline void give_up(const char *what) {
  printf("%s: %s\n", what, strerror(errno));
  fflush(stdout);
  _exit(98);
}
static inline pid_t checked(pid_t child) {
  if (child < 0) give_up("fork");
  return child;
}
static inline void started(int error) {
  errno = error;
  if (error != 0) give_up("posix_spawn");
}
static inline int send_to(pid_t pid, int signal) {
  if (pid <= 1) give_up("a signal for no process");
  return kill(pid, signal);
}
static inline int send_to_group(pid_t group, int signal) {
  if (group <= 1) give_up("a signal for no group");
  return kill(-group, signal);
}

/* The path of a program of this folder, for `exec`. A shell gives a program only its name. */
static inline char *path_of(const char *name) {
  static char path[64];
  const char *base = strrchr(name, '/');
  snprintf(path, sizeof path, "/tests/signals/%s", base ? base + 1 : name);
  return path;
}

static inline void rest(int ms) {
  struct timespec time = {ms / 1000, ms % 1000 * MS_NS};
  while (nanosleep(&time, &time) != 0 && errno == EINTR) continue;
}

/* The C libraries word their messages differently. */
static inline const char *error_name(int error) {
  static const struct {
    int error;
    const char *name;
  } known[] = {
      {EACCES, "EACCES"}, {EAGAIN, "EAGAIN"}, {EBADF, "EBADF"},   {ECHILD, "ECHILD"}, {EFAULT, "EFAULT"}, {EINTR, "EINTR"},
      {EINVAL, "EINVAL"}, {ENOENT, "ENOENT"}, {ENOEXEC, "ENOEXEC"}, {ENOSYS, "ENOSYS"}, {EPERM, "EPERM"},   {EPIPE, "EPIPE"},
      {ESRCH, "ESRCH"},
  };
  for (size_t at = 0; at < sizeof known / sizeof *known; at++)
    if (known[at].error == error) return known[at].name;
  return strerror(error);
}

static inline const char *outcome(int status) {
  static char text[32];
  if (WIFSTOPPED(status)) snprintf(text, sizeof text, "stopped by %d", WSTOPSIG(status));
  else if (WIFSIGNALED(status)) snprintf(text, sizeof text, "ended by %d", WTERMSIG(status));
  else if (WIFEXITED(status)) snprintf(text, sizeof text, "exited with %d", WEXITSTATUS(status));
  else snprintf(text, sizeof text, "continued");
  return text;
}
/* Waits until the child stops or ends. */
static inline const char *news_of(pid_t pid) {
  int status = 0;
  while (waitpid(pid, &status, WUNTRACED) < 0)
    if (errno != EINTR) return error_name(errno);
  return outcome(status);
}

static inline int is_stop(const char *news) { return strncmp(news, "stopped", 7) == 0; }
/*
 * The same for a child that was sent a stop. If it has ended instead, its number is no longer ours, so nothing may be
 * sent to it any more.
 */
static inline const char *stop_of(pid_t pid) {
  const char *news = news_of(pid);
  if (is_stop(news)) return news;
  printf("no stop, but %s\n", news);
  fflush(stdout);
  _exit(97);
}
/*
 * The same for a child that was sent SIGCONT: `waitpid` tells of an end here too. A child may wait for its parent then, so
 * this doesn't wait forever for news that a wrong kernel never sends.
 */
static inline const char *continued(pid_t pid) {
  int status = 0;
  pid_t who = 0;
  for (int waited = 0; waited < PATIENCE_MS && who == 0; waited++) {
    who = waitpid(pid, &status, WCONTINUED | WNOHANG);
    if (who < 0 && errno == EINTR) who = 0;
    if (who == 0) rest(1);
  }
  if (who == pid && WIFCONTINUED(status)) return "continued";
  if (who == 0) puts("nobody hears that it goes on");
  else printf("it doesn't go on, but %s\n", who == pid ? outcome(status) : error_name(errno));
  fflush(stdout);
  _exit(97);
}
/* It stays stopped until somebody continues it. */
static inline void stays_stopped(pid_t pid, int ms) {
  int status = 0;
  for (int waited = 0; waited < ms; waited++) {
    if (waitpid(pid, &status, WNOHANG | WUNTRACED | WCONTINUED) == pid) {
      printf("before SIGCONT it is %s\n", outcome(status));
      fflush(stdout);
      _exit(97);
    }
    rest(1);
  }
}

static inline void tell(int fd, char what) { write(fd, &what, 1); }
/* The next byte, or 0 at the end. */
static inline char hear(int fd) {
  char what = 0;
  ssize_t count;
  while ((count = read(fd, &what, 1)) < 0 && errno == EINTR) continue;
  return count == 1 ? what : 0;
}
/* Whether something comes, or the end of the pipe, within this time. */
static inline int comes(int fd, int ms) {
  struct pollfd wait = {fd, POLLIN, 0};
  return poll(&wait, 1, ms) > 0;
}

static inline sigset_t set_of(int signal) {
  sigset_t set;
  sigemptyset(&set);
  if (signal != 0) sigaddset(&set, signal);
  return set;
}
static inline sigset_t both_of(int first, int second) {
  sigset_t set = set_of(first);
  sigaddset(&set, second);
  return set;
}
static inline int is_pending(int signal) {
  sigset_t set;
  sigpending(&set);
  return sigismember(&set, signal);
}
/* With `mask` every other signal waits until the handler is over, so the order of the handlers is the one of delivery. */
static inline void handle(int signal, void (*handler)(int), int mask, int flags) {
  struct sigaction action = {.sa_handler = handler, .sa_flags = flags};
  if (mask) sigfillset(&action.sa_mask);
  else sigemptyset(&action.sa_mask);
  sigaction(signal, &action, NULL);
}
#endif
