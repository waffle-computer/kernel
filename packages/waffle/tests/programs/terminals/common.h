/*
 * What the programs of this folder have in common: a pair of terminal ends, a session on it, jobs in process groups, and
 * a way to hear from them. Each program is started with the name of one of its scenes.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif

/*
 * `AT_REST_MS`: a wait has begun by then, as a rule, where nobody can see it. `QUIET_MS`: something that shouldn't come
 * would have come by then, as a rule. No case may be wrong when it takes longer. `TAKING_MS`: a read that takes bytes as
 * they come has them by then, also on a busy machine.
 */
enum { PATIENCE_MS = 10000, TAKING_MS = 2000, AT_REST_MS = 50, QUIET_MS = 100, MS_NS = 1000000 };
enum { TEXT_BYTES = 1024, TEXTS = 16, LONG_TEXT = 200 };

/* Each program says itself how it forks, because the build looks for that in its own text. */
static pid_t copy(void);

/* A number that no fork gave is -1, and a signal for -1 goes to everything that the user may signal. */
static inline void give_up(const char *what) {
  printf("%s: %s\n", what, strerror(errno));
  fflush(stdout);
  _exit(98);
}
static inline pid_t checked(pid_t child) {
  if (child < 0) give_up("fork");
  return child;
}
static inline int send_to(pid_t pid, int signal) {
  if (pid <= 1) give_up("a signal for no process");
  return kill(pid, signal);
}
static inline int send_to_group(pid_t group, int signal) {
  if (group <= 1) give_up("a signal for no group");
  return kill(-group, signal);
}
static inline char *path_of(const char *name) {
  static char path[64];
  const char *base = strrchr(name, '/');
  snprintf(path, sizeof path, "/tests/terminals/%s", base ? base + 1 : name);
  return path;
}

static inline void rest(int ms) {
  struct timespec time = {ms / 1000, ms % 1000 * MS_NS};
  while (nanosleep(&time, &time) != 0 && errno == EINTR) continue;
}
static inline int now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (int)(now.tv_sec % 1000000 * 1000 + now.tv_nsec / MS_NS);
}
/* Until a process, or one thread of this one, waits, or has stopped or ended. Where no file tells, it gets some time. */
static inline void until_asleep(const char *stat) {
  for (int end = now_ms() + PATIENCE_MS; now_ms() < end; rest(1)) {
    char text[256] = "";
    int fd = open(stat, O_RDONLY | O_CLOEXEC);
    if (fd < 0) break;
    ssize_t count = read(fd, text, sizeof text - 1);
    close(fd);
    const char *name_end = count > 0 ? strrchr(text, ')') : NULL;
    if (!name_end) break;
    if (strchr("STZ", name_end[2])) return;
  }
  rest(AT_REST_MS);
}
static inline void until_waits(pid_t pid) {
  char stat[32];
  snprintf(stat, sizeof stat, "/proc/%d/stat", pid);
  until_asleep(stat);
}

/* Texts that live long enough for one `printf`. */
static inline char *text(void) {
  static char texts[TEXTS][TEXT_BYTES];
  static int at;
  return texts[at++ % TEXTS];
}
/* The C libraries word their messages differently. */
static inline const char *error_name(int error) {
  static const struct {
    int error;
    const char *name;
  } known[] = {
      {0, "ok"},          {EACCES, "EACCES"}, {EAGAIN, "EAGAIN"}, {EBADF, "EBADF"},   {EBUSY, "EBUSY"},     {ECHILD, "ECHILD"},
      {EEXIST, "EEXIST"}, {EFAULT, "EFAULT"}, {EINTR, "EINTR"},   {EINVAL, "EINVAL"}, {EIO, "EIO"},         {ELOOP, "ELOOP"},
      {EMFILE, "EMFILE"}, {ENOENT, "ENOENT"}, {ENOSPC, "ENOSPC"}, {ENOSYS, "ENOSYS"}, {ENOTDIR, "ENOTDIR"}, {ENOTTY, "ENOTTY"},
      {ENXIO, "ENXIO"},   {EPERM, "EPERM"},   {EROFS, "EROFS"},   {ESPIPE, "ESPIPE"}, {ESRCH, "ESRCH"},
  };
  for (size_t at = 0; at < sizeof known / sizeof *known; at++)
    if (known[at].error == error) return known[at].name;
  return strerror(error);
}
/* What a call without another answer than 0 said. */
static inline const char *did(int answer) { return error_name(answer < 0 ? errno : 0); }

/* Bytes as one could write them in C, or only how many when they are a lot. */
static inline char *quoted(const char *bytes, ssize_t count) {
  char *all = text();
  if (count > LONG_TEXT) {
    snprintf(all, TEXT_BYTES, "%zd bytes", count);
    return all;
  }
  char *end = all;
  *end++ = '"';
  for (ssize_t at = 0; at < count; at++) {
    unsigned char byte = bytes[at];
    if (byte == '\n') end += sprintf(end, "\\n");
    else if (byte == '\r') end += sprintf(end, "\\r");
    else if (isprint(byte)) *end++ = byte;
    else end += sprintf(end, "\\x%02x", byte);
  }
  strcpy(end, "\"");
  return all;
}
/* What one `read` gives. */
static inline const char *got_up_to(int fd, size_t most) {
  static char bytes[65536];
  ssize_t count = read(fd, bytes, most);
  if (count < 0) return error_name(errno);
  return count == 0 ? "the end" : quoted(bytes, count);
}
static inline const char *got(int fd) { return got_up_to(fd, 256); }
/* The same, unless there is nothing to read. */
static inline const char *left_in(int fd) {
  struct pollfd ask = {fd, POLLIN, 0};
  return poll(&ask, 1, 0) > 0 ? got(fd) : "nothing";
}
static inline const char *put(int fd, const char *bytes) {
  ssize_t count = write(fd, bytes, strlen(bytes));
  if (count < 0) return error_name(errno);
  return count == (ssize_t)strlen(bytes) ? "ok" : "a part";
}
static inline const char *names_of_events(int events) {
  static const struct {
    int event;
    const char *name;
  } known[] = {{POLLIN, "in "}, {POLLOUT, "out "}, {POLLHUP, "hup "}, {POLLERR, "err "}, {POLLNVAL, "nval "}};
  char *all = text();
  *all = 0;
  for (size_t at = 0; at < sizeof known / sizeof *known; at++)
    if (events & known[at].event) strcat(all, known[at].name);
  if (*all) all[strlen(all) - 1] = 0;
  return all;
}
/* Which of the events there are. */
static inline const char *events_of(int fd, int events, int ms) {
  struct pollfd ask = {fd, (short)events, 0};
  int count = poll(&ask, 1, ms);
  if (count < 0) return error_name(errno);
  return count == 0 ? "nothing" : names_of_events(ask.revents);
}

/* How a child ended or stopped. */
static inline const char *outcome(int status) {
  char *all = text();
  if (WIFSTOPPED(status)) snprintf(all, TEXT_BYTES, "stopped by %d", WSTOPSIG(status));
  else if (WIFSIGNALED(status)) snprintf(all, TEXT_BYTES, "ended by %d", WTERMSIG(status));
  else if (WIFEXITED(status)) snprintf(all, TEXT_BYTES, "exited with %d", WEXITSTATUS(status));
  else snprintf(all, TEXT_BYTES, "continued");
  return all;
}
static const char *const NO_NEWS = "nothing";
static inline const char *news_with(pid_t pid, int flags) {
  int status = 0, end = now_ms() + PATIENCE_MS;
  for (pid_t who; (who = waitpid(pid, &status, flags | WNOHANG)) != pid; rest(1)) {
    if (who < 0 && errno != EINTR) return error_name(errno);
    if (now_ms() > end) return NO_NEWS;
  }
  return outcome(status);
}
static inline const char *news_of(pid_t pid) { return news_with(pid, WUNTRACED); }
/* A child that has ended has given its number back, so nothing may be sent to it any more. One that says nothing is there. */
static inline const char *stop_of(pid_t pid) {
  const char *news = news_of(pid);
  if (strncmp(news, "stopped", 7) == 0) return news;
  printf("no stop, but %s\n", news);
  fflush(stdout);
  _exit(97);
}

/* One pair at a time. Neither end becomes the terminal of a session by being opened here. */
static int master = -1, slave = -1;
static char slave_name[32];
static inline int another_slave(int flags) {
  int fd = open(slave_name, O_NOCTTY | flags);
  if (fd < 0) give_up("open the terminal");
  return fd;
}
static inline void open_pair(void) {
  master = posix_openpt(O_RDWR | O_NOCTTY);
  if (master < 0 || grantpt(master) != 0 || unlockpt(master) != 0) give_up("open a pair");
  snprintf(slave_name, sizeof slave_name, "%s", ptsname(master));
  slave = another_slave(O_RDWR);
}
static inline void close_pair(void) {
  if (master >= 0) close(master);
  if (slave >= 0) close(slave);
  master = slave = -1;
}
/* Changes flags of the local modes. */
static inline void local_modes(int fd, tcflag_t on, tcflag_t off) {
  struct termios modes;
  if (tcgetattr(fd, &modes) != 0) give_up("tcgetattr");
  modes.c_lflag = (modes.c_lflag | on) & ~off;
  if (tcsetattr(fd, TCSANOW, &modes) != 0) give_up("tcsetattr");
}
static inline void flow_keys(int fd, int on) {
  struct termios modes;
  tcgetattr(fd, &modes);
  if (on) modes.c_iflag |= IXON;
  else modes.c_iflag &= ~IXON;
  tcsetattr(fd, TCSANOW, &modes);
}
static inline struct termios raw_modes(int fd, int min, int time) {
  struct termios modes;
  if (tcgetattr(fd, &modes) != 0) give_up("tcgetattr");
  cfmakeraw(&modes);
  modes.c_cc[VMIN] = (cc_t)min;
  modes.c_cc[VTIME] = (cc_t)time;
  return modes;
}
static inline void make_raw(int fd, int min, int time) {
  struct termios modes = raw_modes(fd, min, time);
  if (tcsetattr(fd, TCSANOW, &modes) != 0) give_up("tcsetattr");
}
static inline int count_in(int fd) {
  int count = -1;
  return ioctl(fd, FIONREAD, &count) == 0 ? count : -1;
}
/* What is typed takes a moment to arrive on Linux. */
static inline void until_holds(int fd, int count) {
  for (int end = now_ms() + PATIENCE_MS; count_in(fd) != count; rest(1)) {
    if (now_ms() > end) {
      printf("it holds %d bytes, not %d\n", count_in(fd), count);
      fflush(stdout);
      _exit(96);
    }
  }
}
/*
 * Writes until nothing more fits, and answers how much that was. Linux moves output on to the master's side a moment
 * later, which makes room again, so it has to stay full for a while.
 */
static inline int fill_up(void) {
  static char many[4096];
  int own = another_slave(O_WRONLY | O_NONBLOCK), all = 0;
  memset(many, 'x', sizeof many);
  for (int quiet = 0; quiet < AT_REST_MS; quiet++) {
    ssize_t count = write(own, many, sizeof many);
    if (count <= 0) count = write(own, many, 1);
    if (count > 0) quiet = 0;
    if (count > 0) all += (int)count;
    else rest(1);
  }
  close(own);
  return all;
}
/* Until as much as this can be read, and then exactly this. */
static inline const char *exactly(int fd, size_t wanted) {
  char bytes[LONG_TEXT + 1];
  size_t count = 0;
  while (count < wanted) {
    struct pollfd ask = {fd, POLLIN, 0};
    if (poll(&ask, 1, PATIENCE_MS) <= 0) break;
    ssize_t more = read(fd, bytes + count, wanted - count);
    if (more <= 0) break;
    count += (size_t)more;
  }
  return quoted(bytes, (ssize_t)count);
}

/*
 * Types into a terminal that echoes, and goes on when a read that waits has taken it. A kernel may also leave the bytes
 * where they are until the read has enough, so this ends after a while.
 */
static inline void type_echoed(const char *bytes) {
  put(master, bytes);
  exactly(master, strlen(bytes));
  for (int end = now_ms() + TAKING_MS; count_in(slave) > 0 && now_ms() < end;) rest(1);
}

/* A job reports to whoever started it in lines, and hears single bytes from there. */
struct job {
  pid_t pid;
  int from, to;
};
enum { OWN_GROUP = 0, SAME_GROUP = -1 };
static int up = -1, down = -1;
/* A job has the slave, but the master only when this is set, so that others can hang up. */
static int lends_master;
static int waits_for_front;
static inline void hear(void);
static inline struct job start(void (*work)(void), pid_t group) {
  int said[2], heard[2];
  if (pipe(said) != 0 || pipe(heard) != 0) give_up("pipe");
  fflush(stdout);
  pid_t pid = checked(copy());
  if (pid == 0) {
    close(said[0]);
    close(heard[1]);
    if (!lends_master) close(master);
    if (!lends_master) master = -1;
    up = said[1];
    down = heard[0];
    if (group != SAME_GROUP && setpgid(0, group) != 0) give_up("setpgid");
    if (waits_for_front) hear();
    work();
    fflush(stdout);
    _exit(0);
  }
  if (group != SAME_GROUP) setpgid(pid, group);
  close(said[1]);
  close(heard[0]);
  return (struct job){pid, said[0], heard[1]};
}
/* A handler may call this. */
static inline void say(const char *what) {
  char line[TEXT_BYTES];
  size_t length = strlen(what);
  memcpy(line, what, length);
  line[length] = '\n';
  write(up, line, length + 1);
}
static inline const char *line_within(int fd, int ms) {
  char *line = text();
  for (size_t at = 0; at < TEXT_BYTES - 1; at++) {
    struct pollfd ask = {fd, POLLIN, 0};
    int count = 0;
    while ((count = poll(&ask, 1, ms)) < 0 && errno == EINTR) continue;
    line[at] = 0;
    if (count == 0) return "nothing";
    ssize_t more;
    while ((more = read(fd, line + at, 1)) < 0 && errno == EINTR) continue;
    if (more <= 0) return "no more";
    if (line[at] != '\n') continue;
    line[at] = 0;
    return line;
  }
  return "too much";
}
static inline const char *said(struct job job) { return line_within(job.from, PATIENCE_MS); }
/* What it says in a time in which it should say nothing. */
static inline const char *murmur(struct job job) { return line_within(job.from, QUIET_MS); }
static inline void tell(struct job job) {
  if (write(job.to, "g", 1) != 1) give_up("tell a job");
}
/* Waits for the word of whoever started it, and leaves when that one is gone. */
static inline void hear(void) {
  char what;
  ssize_t count;
  while ((count = read(down, &what, 1)) < 0 && errno == EINTR) continue;
  if (count != 1) _exit(95);
}
/* Until the job has said this and then waits. */
static inline void until_in(struct job job, const char *what) {
  const char *line = said(job);
  if (strcmp(line, what) != 0) {
    printf("it said %s, not %s\n", line, what);
    fflush(stdout);
    _exit(94);
  }
  until_waits(job.pid);
}
/* One that doesn't end by itself is ended, so that the lines after it still show something. */
static inline const char *end_of(struct job job) {
  close(job.from);
  close(job.to);
  const char *news = news_with(job.pid, 0);
  if (news != NO_NEWS) return news;
  send_to(job.pid, SIGKILL);
  news_with(job.pid, 0);
  return "it had to be killed";
}

/* A new session whose terminal is a new pair. Its leader is in the foreground, and alone has the master. */
static inline void in_session(void (*work)(void)) {
  open_pair();
  fflush(stdout);
  pid_t leader = checked(copy());
  if (leader == 0) {
    if (setsid() < 0 || ioctl(slave, TIOCSCTTY, 0) != 0) give_up("a new session");
    work();
    fflush(stdout);
    _exit(0);
  }
  close_pair();
  int status = 0;
  while (waitpid(leader, &status, WUNTRACED) < 0 && errno == EINTR) continue;
  if (status != 0) printf("the leader %s\n", outcome(status));
}
/* Any process of the session may do this, and isn't stopped for it. */
static inline void to_foreground(pid_t group) {
  sigset_t only, before;
  sigemptyset(&only);
  sigaddset(&only, SIGTTOU);
  sigprocmask(SIG_BLOCK, &only, &before);
  if (tcsetpgrp(slave, group) != 0) give_up("tcsetpgrp");
  sigprocmask(SIG_SETMASK, &before, NULL);
}

/* A job of its own that begins when it is in the foreground. */
static inline struct job start_in_front(void (*work)(void)) {
  waits_for_front = 1;
  struct job job = start(work, OWN_GROUP);
  waits_for_front = 0;
  to_foreground(job.pid);
  tell(job);
  return job;
}

static inline void handle(int signal, void (*handler)(int), int flags) {
  struct sigaction action = {.sa_handler = handler, .sa_flags = flags};
  sigemptyset(&action.sa_mask);
  sigaction(signal, &action, NULL);
}
static inline sigset_t set_of(int signal) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, signal);
  return set;
}
static inline void hold(int signal) {
  sigset_t set = set_of(signal);
  sigprocmask(SIG_BLOCK, &set, NULL);
}
static inline int is_pending(int signal) {
  sigset_t set;
  sigpending(&set);
  return sigismember(&set, signal);
}

struct scene {
  const char *name;
  void (*run)(void);
};
/* Whole lines go out at once, so a fork copies none. A signal that ends a program leaves no core file on Linux. */
static inline int play(int count, char **args, const struct scene *scenes) {
  setvbuf(stdout, NULL, _IOLBF, 0);
#ifdef __linux__
  prctl(PR_SET_DUMPABLE, 0);
#endif
  for (; scenes->name; scenes++) {
    if (count < 2 || strcmp(scenes->name, args[1]) != 0) continue;
    scenes->run();
    return 0;
  }
  puts("no such scene");
  return 99;
}
