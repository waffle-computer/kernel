/* What the programs of this folder have in common. */
#include <dirent.h>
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
#ifdef __linux__
#include <sys/prctl.h>
#endif

enum { PATIENCE_MS = 10000, LIFE_S = 60, MS_NS = 1000000, FAULT = 97, NO_CHILD = 98, TEXT = 8192 };

/* Whole lines go out at once, so a fork copies none. */
static inline void begin(void) { setvbuf(stdout, NULL, _IOLBF, 0); }
/* For a program that a signal shall end: on Linux it leaves no core file. */
static inline void no_core(void) {
#ifdef __linux__
  prctl(PR_SET_DUMPABLE, 0);
#endif
}

static inline const char *error_name(int error) {
  static const struct {
    int error;
    const char *name;
  } known[] = {
      {0, "ok"},           {EACCES, "EACCES"},   {EAGAIN, "EAGAIN"},   {EBADF, "EBADF"},     {ECHILD, "ECHILD"},
      {EEXIST, "EEXIST"},  {EFAULT, "EFAULT"},   {EINTR, "EINTR"},     {EINVAL, "EINVAL"},   {EIO, "EIO"},
      {EISDIR, "EISDIR"},  {ELOOP, "ELOOP"},     {ENOENT, "ENOENT"},   {ENOEXEC, "ENOEXEC"}, {ENOMEM, "ENOMEM"},
      {ENOSYS, "ENOSYS"},
      {ENOTDIR, "ENOTDIR"}, {ENXIO, "ENXIO"},    {EPERM, "EPERM"},     {EPIPE, "EPIPE"},     {EROFS, "EROFS"},
      {ESRCH, "ESRCH"},    {ENAMETOOLONG, "ENAMETOOLONG"},
  };
  for (size_t at = 0; at < sizeof known / sizeof *known; at++)
    if (known[at].error == error) return known[at].name;
  return strerror(error);
}
/* What a call says that answers -1 for an error. */
static inline const char *answer(long result) { return error_name(result < 0 ? errno : 0); }

static inline void give_up(const char *what) {
  printf("%s: %s\n", what, strerror(errno));
  fflush(stdout);
  _exit(NO_CHILD);
}
static inline long must(long result, const char *what) {
  if (result < 0) give_up(what);
  return result;
}
/* A number that no fork gave is -1, and a signal for -1 goes to everything. So every fork and spawn goes through these. */
static inline pid_t checked(pid_t child) { return (pid_t)must(child, "fork"); }
static inline void started(int error) {
  errno = error;
  if (error != 0) give_up("posix_spawn");
}
static inline int send_to(pid_t pid, int signal) {
  if (pid <= 1) give_up("a signal for no process");
  return kill(pid, signal);
}

/* The path of a program of this folder. A shell gives a program only its name. */
static inline char *path_of(const char *name) {
  static char path[96];
  const char *base = strrchr(name, '/');
  snprintf(path, sizeof path, "/tests/processes/%s", base ? base + 1 : name);
  return path;
}

/* For a program that never waits: it ends by itself when the one that should end it is gone. */
static inline void not_forever(void) { alarm(LIFE_S); }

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
static inline const char *news(pid_t pid, int options) {
  int status = 0;
  while (waitpid(pid, &status, options) < 0)
    if (errno != EINTR) return error_name(errno);
  return outcome(status);
}
static inline const char *end_of(pid_t pid) { return news(pid, 0); }
/* It has ended, and its parent has not collected it yet. */
static inline void until_zombie(pid_t pid) {
  siginfo_t info = {0};
  must(waitid(P_PID, (id_t)pid, &info, WEXITED | WNOWAIT), "waitid");
}

static inline void two_ends(int line[2]) { must(pipe(line), "pipe"); }
static inline void tell(int fd, char what) {
  if (write(fd, &what, 1) != 1) give_up("tell");
}
/* The next byte, or 0 at the end. */
static inline char hear(int fd) {
  char what = 0;
  ssize_t count;
  while ((count = read(fd, &what, 1)) < 0 && errno == EINTR) continue;
  return count == 1 ? what : 0;
}
/* Waits for a byte that must come. */
static inline void expect(int fd, char wanted) {
  char what = hear(fd);
  if (what == wanted) return;
  printf("it says %d in place of %c\n", what, wanted);
  fflush(stdout);
  _exit(FAULT);
}

/* Reads until the end, and answers how much. The text ends with a 0. */
static inline ssize_t read_all(int fd, char *text, size_t size) {
  size_t length = 0;
  while (length < size - 1) {
    ssize_t count = read(fd, text + length, size - 1 - length);
    if (count < 0) return -1;
    if (count == 0) break;
    length += (size_t)count;
  }
  text[length] = 0;
  return (ssize_t)length;
}
static inline ssize_t read_path(const char *path, char *text, size_t size) {
  text[0] = 0;
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  ssize_t length = read_all(fd, text, size);
  int error = errno;
  close(fd);
  errno = error;
  return length;
}
static inline void write_path(const char *path, const char *text, mode_t mode) {
  int fd = (int)must(open(path, O_WRONLY | O_CREAT | O_TRUNC, mode), path);
  if (write(fd, text, strlen(text)) != (ssize_t)strlen(text)) give_up(path);
  close(fd);
  must(chmod(path, mode), path);
}

/* `/proc/PID/NAME`. Four of them may be in use at once. */
static inline char *proc_path(pid_t pid, const char *name) {
  static char paths[4][96];
  static int next;
  char *path = paths[next++ % 4];
  snprintf(path, sizeof paths[0], "/proc/%d/%s", (int)pid, name);
  return path;
}
/* The rest of the line that begins with `label`, without its end. */
static inline const char *field_of(const char *text, const char *label) {
  static char fields[4][160];
  static int next;
  char *field = fields[next++ % 4];
  size_t size = strlen(label);
  field[0] = 0;
  for (const char *line = text; line; line = strchr(line, '\n')) {
    if (*line == '\n') line++;
    if (strncmp(line, label, size) != 0) continue;
    snprintf(field, sizeof fields[0], "%.*s", (int)strcspn(line + size, "\n"), line + size);
    return field;
  }
  return "nothing";
}
/* The letter for what a process or thread does, or 0 when its `stat` can't be read. */
static inline char state_at(const char *path) {
  static char text[TEXT];
  if (read_path(path, text, sizeof text) <= 0) return 0;
  char *end = strrchr(text, ')');
  return end ? end[2] : 0;
}
static inline long long now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return now.tv_sec * 1000LL + now.tv_nsec / MS_NS;
}
/* Looks until it is in this state. Nothing tells a program when another one has begun to wait. */
static inline char state_until(const char *path, char wanted) {
  char state = 0;
  long long end = now_ms() + PATIENCE_MS;
  while ((state = state_at(path)) != wanted && now_ms() < end) rest(1);
  return state;
}

/* The descriptors above the usual three, up to 20, as text. */
static inline const char *open_ones(void) {
  static char text[96];
  size_t length = 0;
  text[0] = 0;
  for (int fd = 3; fd < 20; fd++)
    if (fcntl(fd, F_GETFD) >= 0) length += (size_t)snprintf(text + length, sizeof text - length, " %d", fd);
  return text[0] ? text : " none";
}
static inline void close_others(void) {
  for (int fd = 3; fd < 20; fd++) close(fd);
}

struct scene {
  const char *name;
  void (*play)(char **args);
};
static inline int play(const struct scene *scenes, char **args) {
  begin();
  for (; scenes->name; scenes++)
    if (args[1] && strcmp(scenes->name, args[1]) == 0) return scenes->play(args + 2), 0;
  puts("no such scene");
  return 1;
}
