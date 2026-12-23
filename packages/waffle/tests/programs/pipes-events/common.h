/* What the programs of this folder have in common. */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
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

static inline const char *error_name(int error) {
  static const struct {
    int error;
    const char *name;
  } known[] = {
      {EAGAIN, "EAGAIN"}, {EBADF, "EBADF"},   {ECHILD, "ECHILD"}, {EFAULT, "EFAULT"}, {EINTR, "EINTR"},
      {EINVAL, "EINVAL"}, {ENOENT, "ENOENT"}, {ENOSYS, "ENOSYS"}, {ENXIO, "ENXIO"},   {EPIPE, "EPIPE"},
      {ESRCH, "ESRCH"},   {ENOTDIR, "ENOTDIR"}, {ENAMETOOLONG, "ENAMETOOLONG"},
      {EPERM, "EPERM"},   {EEXIST, "EEXIST"},   {ELOOP, "ELOOP"},
  };
  for (size_t at = 0; at < sizeof known / sizeof *known; at++)
    if (known[at].error == error) return known[at].name;
  return strerror(error);
}

/*
 * A number that no fork gave is -1, and a signal for -1 goes to everything that the user may signal. So every fork and
 * spawn goes through `checked` or `started`, and every signal for another process through `send_to`.
 */
static inline void give_up(const char *what) {
  printf("%s: %s\n", what, error_name(errno));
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
/* For calls that a case needs and isn't about. */
static inline int sure(int result, const char *what) {
  if (result < 0) give_up(what);
  return result;
}

/* The path of a program of this folder. A shell gives a program only its name. */
static inline char *path_of(const char *name) {
  static char path[64];
  const char *base = strrchr(name, '/');
  snprintf(path, sizeof path, "/tests/pipes-events/%s", base ? base + 1 : name);
  return path;
}

static inline void rest(int ms) {
  struct timespec time = {ms / 1000, ms % 1000 * MS_NS};
  while (nanosleep(&time, &time) != 0 && errno == EINTR) continue;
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

static inline void tell(int fd, char what) { sure(write(fd, &what, 1), "tell"); }
/* The next byte, or 0 at the end. */
static inline char hear(int fd) {
  char what = 0;
  ssize_t count;
  while ((count = read(fd, &what, 1)) < 0 && errno == EINTR) continue;
  return count == 1 ? what : 0;
}
/* What is ready within this time, as `poll` says it. */
static inline int ready(int fd, int events, int ms) {
  struct pollfd wait = {fd, events, 0};
  int count;
  while ((count = poll(&wait, 1, ms)) < 0 && errno == EINTR) continue;
  return count > 0 ? wait.revents : 0;
}
static inline int comes(int fd, int ms) { return ready(fd, POLLIN, ms) != 0; }

/*
 * For a child that something has to wake, and that tells `fd` when it goes on. One that sleeps on is killed. It has no
 * alarm of its own, because that would wake it too, and then nobody would notice.
 */
static inline const char *news_when_woken(pid_t child, int fd) {
  if (!comes(fd, PATIENCE_MS)) send_to(child, SIGKILL);
  else hear(fd);
  return news_of(child);
}

static inline void waits(int fd, int does_wait) {
  int flags = sure(fcntl(fd, F_GETFL), "F_GETFL");
  sure(fcntl(fd, F_SETFL, does_wait ? flags & ~O_NONBLOCK : flags | O_NONBLOCK), "F_SETFL");
}
/* What a read or write answered: its text, its count or its error. */
static inline const char *said(ssize_t count, const char *text) {
  static char answers[4][64];
  static int turn;
  char *to = answers[turn++ % 4];
  if (count < 0) return error_name(errno);
  if (text == NULL || count == 0) snprintf(to, sizeof *answers, "%zd", count);
  else snprintf(to, sizeof *answers, "%.*s", (int)count, text);
  return to;
}
static inline const char *take(int fd) {
  static char text[48];
  return said(read(fd, text, sizeof text - 1), text);
}
static inline const char *put(int fd, const char *text) { return said(write(fd, text, strlen(text)), NULL); }

static inline sigset_t set_of(int signal) {
  sigset_t set;
  sigemptyset(&set);
  if (signal != 0) sigaddset(&set, signal);
  return set;
}
static inline void handle(int signal, void (*handler)(int), int flags) {
  struct sigaction action = {.sa_handler = handler, .sa_flags = flags};
  sigemptyset(&action.sa_mask);
  sigaction(signal, &action, NULL);
}
/* Scenes of a program, chosen by its first argument. */
struct scene {
  const char *name;
  void (*play)(void);
};
static inline int play(const struct scene *scenes, size_t count, const char *name) {
  for (size_t at = 0; at < count; at++) {
    if (name == NULL || strcmp(scenes[at].name, name) != 0) continue;
    scenes[at].play();
    return 0;
  }
  printf("no scene %s\n", name ? name : "");
  return 2;
}
#define PLAY(scenes, name) play(scenes, sizeof(scenes) / sizeof *(scenes), name)
