/* What the programs of this folder have in common. It comes first in each of them. */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

/*
 * `AT_REST_MS`: a call that waits has begun by then, as a rule. No case may be wrong when it hasn't.
 * `MEETING_MS`: how long two threads try to run at once. The runner ends a case that is known to fail after 30 seconds.
 */
enum { PATIENCE_MS = 10000, AT_REST_MS = 30, MEETING_MS = 10000, MS_NS = 1000000 };

/* Whole lines go out at once, so a fork copies none. */
static inline void begin(void) { setvbuf(stdout, NULL, _IOLBF, 0); }

/*
 * A number that no fork gave is -1, and a signal for -1 goes to everything that the user may signal. So every fork and
 * spawn goes through `checked` or `started`, and every signal for another process through `send_to`.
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
/* For what a case needs before it looks at anything. */
static inline int need(int result, const char *what) {
  if (result < 0) give_up(what);
  return result;
}

static inline void rest(int ms) {
  struct timespec time = {ms / 1000, ms % 1000 * MS_NS};
  while (nanosleep(&time, &time) != 0 && errno == EINTR) continue;
}

static inline long long clock_ms(void) {
  struct timespec time;
  clock_gettime(CLOCK_MONOTONIC, &time);
  return time.tv_sec * 1000LL + time.tv_nsec / MS_NS;
}

/* The C libraries word their messages differently. */
static inline const char *error_name(int error) {
  static const struct {
    int error;
    const char *name;
  } known[] = {
      {EACCES, "EACCES"},   {EAGAIN, "EAGAIN"},   {EBADF, "EBADF"},       {ECHILD, "ECHILD"},   {EDEADLK, "EDEADLK"},
      {EEXIST, "EEXIST"},   {EFAULT, "EFAULT"},   {EINTR, "EINTR"},       {EINVAL, "EINVAL"},   {EISDIR, "EISDIR"},
      {ELOOP, "ELOOP"},     {EMFILE, "EMFILE"},   {ENOENT, "ENOENT"},     {ENOLCK, "ENOLCK"},   {ENOSYS, "ENOSYS"},
      {ENOTDIR, "ENOTDIR"}, {ENOTTY, "ENOTTY"},   {ENXIO, "ENXIO"},       {EPERM, "EPERM"},     {EPIPE, "EPIPE"},
      {ERANGE, "ERANGE"},   {ESPIPE, "ESPIPE"},   {EOVERFLOW, "EOVERFLOW"}, {ENOTSUP, "ENOTSUP"}, {ENOBUFS, "ENOBUFS"},
      {ENOTSOCK, "ENOTSOCK"}, {EXDEV, "EXDEV"},   {ECONNREFUSED, "ECONNREFUSED"},
#ifdef ETOOMANYREFS
      {ETOOMANYREFS, "ETOOMANYREFS"},
#endif
  };
  for (size_t at = 0; at < sizeof known / sizeof *known; at++)
    if (known[at].error == error) return known[at].name;
  return strerror(error);
}
/* What a call answered: `ok`, or its error. */
static inline const char *said(long long result) { return result < 0 ? error_name(errno) : "ok"; }
static inline void say(const char *what, long long result) {
  const char *answer = said(result);
  printf("%s: %s\n", what, answer);
}

static inline const char *outcome(int status) {
  static char text[32];
  if (WIFSTOPPED(status)) snprintf(text, sizeof text, "stopped by %d", WSTOPSIG(status));
  else if (WIFSIGNALED(status)) snprintf(text, sizeof text, "ended by %d", WTERMSIG(status));
  else if (WIFEXITED(status)) snprintf(text, sizeof text, "exited with %d", WEXITSTATUS(status));
  else snprintf(text, sizeof text, "continued");
  return text;
}
/* The next thing that happens to a child. */
static inline const char *news_of(pid_t pid, int options) {
  int status = 0;
  while (waitpid(pid, &status, options) < 0)
    if (errno != EINTR) return error_name(errno);
  return outcome(status);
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

/* A new file with this text. */
static inline void make(const char *name, const char *text) {
  int fd = need(open(name, O_WRONLY | O_CREAT | O_TRUNC, 0644), name);
  need(write(fd, text, strlen(text)), name);
  close(fd);
}
/* What a descriptor gives from where it is, and what a file has. */
static inline const char *rest_of(int fd) {
  static char text[256];
  ssize_t count = read(fd, text, sizeof text - 1);
  if (count < 0) return error_name(errno);
  text[count] = 0;
  return text;
}
static inline const char *text_of(const char *name) {
  int fd = open(name, O_RDONLY);
  if (fd < 0) return error_name(errno);
  const char *text = rest_of(fd);
  close(fd);
  return text;
}
static inline long long at(int fd) { return lseek(fd, 0, SEEK_CUR); }
static inline int is_open(int fd) { return fcntl(fd, F_GETFD) >= 0; }
/* How many of the first numbers are open. */
static inline int count_open(void) {
  int count = 0;
  for (int fd = 0; fd < 256; fd++) count += is_open(fd);
  return count;
}

/* One part of a program, chosen by its argument. */
struct scene {
  const char *name;
  void (*play)(void);
};
static inline int play(const struct scene *scenes, size_t count, const char *name) {
  begin();
  for (size_t each = 0; each < count; each++) {
    if (!name || strcmp(scenes[each].name, name) != 0) continue;
    scenes[each].play();
    fflush(stdout);
    return 0;
  }
  printf("no such scene\n");
  return 99;
}
#define PLAY(scenes, name) play(scenes, sizeof scenes / sizeof *scenes, name)
