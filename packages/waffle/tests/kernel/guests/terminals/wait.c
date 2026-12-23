/* Waiting for many things. Usage: wait WHAT [ARGS]. The same program runs on both kernels. */
#include "test.h"
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/signalfd.h>
#include <sys/timerfd.h>

static int watch(int epoll, int op, int fd, uint32_t events) {
  struct epoll_event event = {.events = events, .data.fd = fd};
  return epoll_ctl(epoll, op, fd, &event);
}
/* The descriptor that has news, with its bits above, or 0 when the time is up. */
static int next(int epoll, int ms) {
  struct epoll_event event;
  int n = epoll_wait(epoll, &event, 1, ms);
  return n == 1 ? (int)(event.events << 8) | event.data.fd : n;
}
#define NEWS(fd, bits) (((bits) << 8) | (fd))

static void levels(void) {
  int pipes[2], epoll = epoll_create1(0);
  char byte;
  IS(pipe(pipes), 0);
  IS(watch(epoll, EPOLL_CTL_ADD, pipes[0], EPOLLIN), 0);
  FAILS(watch(epoll, EPOLL_CTL_ADD, pipes[0], EPOLLIN), EEXIST);
  IS(next(epoll, 0), 0);
  write(pipes[1], "ab", 2);
  IS(next(epoll, 0), NEWS(pipes[0], EPOLLIN));
  IS(next(epoll, 0), NEWS(pipes[0], EPOLLIN));
  read(pipes[0], &byte, 1);
  IS(next(epoll, 0), NEWS(pipes[0], EPOLLIN));
  read(pipes[0], &byte, 1);
  IS(next(epoll, 0), 0);
  /* Told once for each change. */
  IS(watch(epoll, EPOLL_CTL_MOD, pipes[0], EPOLLIN | EPOLLET), 0);
  write(pipes[1], "a", 1);
  IS(next(epoll, 0), NEWS(pipes[0], EPOLLIN));
  IS(next(epoll, 0), 0);
  write(pipes[1], "b", 1);
  IS(next(epoll, 0), NEWS(pipes[0], EPOLLIN));
  IS(next(epoll, 0), 0);
  /* Told once, until it is asked for again. */
  IS(watch(epoll, EPOLL_CTL_MOD, pipes[0], EPOLLIN | EPOLLONESHOT), 0);
  IS(next(epoll, 0), NEWS(pipes[0], EPOLLIN));
  write(pipes[1], "c", 1);
  IS(next(epoll, 0), 0);
  IS(watch(epoll, EPOLL_CTL_MOD, pipes[0], EPOLLIN), 0);
  IS(next(epoll, 0), NEWS(pipes[0], EPOLLIN));
  IS(watch(epoll, EPOLL_CTL_DEL, pipes[0], 0), 0);
  FAILS(watch(epoll, EPOLL_CTL_DEL, pipes[0], 0), ENOENT);
  IS(next(epoll, 0), 0);
  /* The end of the last writer. */
  IS(watch(epoll, EPOLL_CTL_ADD, pipes[0], EPOLLIN), 0);
  char rest_[8];
  read(pipes[0], rest_, 8);
  close(pipes[1]);
  IS(next(epoll, 0) & 0xff, pipes[0]);
  IS((next(epoll, 0) >> 8) & EPOLLHUP, EPOLLHUP);
  close(pipes[0]);
  IS(next(epoll, 0), 0);
  FAILS(watch(epoll, EPOLL_CTL_ADD, epoll, EPOLLIN), EINVAL);
  FAILS(watch(epoll, EPOLL_CTL_ADD, 99, EPOLLIN), EBADF);
  close(epoll);
}
/* A closed descriptor is watched for as long as another one has the same open file. */
static void copies(void) {
  int pipes[2], epoll = epoll_create1(0);
  pipe(pipes);
  int copy = dup(pipes[0]);
  IS(watch(epoll, EPOLL_CTL_ADD, pipes[0], EPOLLIN), 0);
  close(pipes[0]);
  write(pipes[1], "a", 1);
  IS(next(epoll, 0), NEWS(pipes[0], EPOLLIN));
  close(copy);
  IS(next(epoll, 0), 0);
  close(pipes[1]);
  close(epoll);
}
static void nested(void) {
  int pipes[2], inner = epoll_create1(0), outer = epoll_create1(0);
  pipe(pipes);
  IS(watch(inner, EPOLL_CTL_ADD, pipes[0], EPOLLIN), 0);
  IS(watch(outer, EPOLL_CTL_ADD, inner, EPOLLIN), 0);
  FAILS(watch(inner, EPOLL_CTL_ADD, outer, EPOLLIN), ELOOP);
  IS(next(outer, 0), 0);
  pid_t child = fork();
  if (child == 0) {
    rest(30);
    write(pipes[1], "a", 1);
    _exit(0);
  }
  IS(next(outer, 5000), NEWS(inner, EPOLLIN));
  IS(readable(outer, 0), POLLIN);
  waitpid(child, 0, 0);
  close(pipes[0]);
  close(pipes[1]);
  close(inner);
  close(outer);
}
static void events(void) {
  uint64_t value = 3;
  int event = eventfd(0, EFD_NONBLOCK), epoll = epoll_create1(0);
  FAILS(read(event, &value, 8), EAGAIN);
  value = 3;
  IS(write(event, &value, 8), 8);
  IS(write(event, &value, 8), 8);
  IS(readable(event, 0), POLLIN);
  IS(read(event, &value, 8), 8);
  IS(value, 6);
  value = UINT64_MAX;
  FAILS(write(event, &value, 8), EINVAL);
  FAILS(read(event, &value, 4), EINVAL);
  value = UINT64_MAX - 1;
  IS(write(event, &value, 8), 8);
  value = 1;
  FAILS(write(event, &value, 8), EAGAIN);
  close(event);
  event = eventfd(2, EFD_SEMAPHORE | EFD_NONBLOCK);
  IS(read(event, &value, 8), 8);
  IS(value, 1);
  IS(read(event, &value, 8), 8);
  FAILS(read(event, &value, 8), EAGAIN);
  close(event);
  /* Wakes another process that waits for it. */
  event = eventfd(0, 0);
  IS(watch(epoll, EPOLL_CTL_ADD, event, EPOLLIN | EPOLLET), 0);
  pid_t child = fork();
  if (child == 0) {
    value = 5;
    rest(30);
    write(event, &value, 8);
    _exit(0);
  }
  IS(next(epoll, 5000), NEWS(event, EPOLLIN));
  IS(read(event, &value, 8), 8);
  IS(value, 5);
  waitpid(child, 0, 0);
  close(event);
  close(epoll);
}
static void timers(void) {
  uint64_t ticks = 0;
  int timer = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK), epoll = epoll_create1(0);
  struct itimerspec set = {.it_value = {0, 40000000}}, left;
  double start = now();
  IS(timerfd_settime(timer, 0, &set, 0), 0);
  IS(timerfd_gettime(timer, &left), 0);
  IS(left.it_value.tv_sec == 0 && left.it_value.tv_nsec > 0 && left.it_value.tv_nsec <= 40000000, 1);
  FAILS(read(timer, &ticks, 8), EAGAIN);
  IS(readable(timer, 5000), POLLIN);
  IS(now() - start >= 39, 1);
  IS(read(timer, &ticks, 8), 8);
  IS(ticks, 1);
  IS(readable(timer, 0), 0);
  /* It repeats, and counts what nobody read. */
  set.it_interval.tv_nsec = 20000000;
  set.it_value.tv_nsec = 20000000;
  IS(timerfd_settime(timer, 0, &set, 0), 0);
  IS(watch(epoll, EPOLL_CTL_ADD, timer, EPOLLIN), 0);
  IS(next(epoll, 5000), NEWS(timer, EPOLLIN));
  rest(70);
  IS(read(timer, &ticks, 8), 8);
  IS(ticks >= 3 && ticks < 1000, 1);
  /* A moment that is over. */
  struct timespec moment;
  clock_gettime(CLOCK_MONOTONIC, &moment);
  struct itimerspec at = {.it_value = moment};
  IS(timerfd_settime(timer, TFD_TIMER_ABSTIME, &at, &left), 0);
  IS(left.it_interval.tv_nsec, 20000000);
  IS(next(epoll, 5000), NEWS(timer, EPOLLIN));
  struct itimerspec off = {0};
  IS(timerfd_settime(timer, 0, &off, 0), 0);
  IS(next(epoll, 30), 0);
  /* A child waits in `read`, and the timer is set only then. */
  close(timer);
  timer = timerfd_create(CLOCK_REALTIME, 0);
  pid_t child = fork();
  if (child == 0) _exit(read(timer, &ticks, 8) == 8 && ticks == 1 ? 0 : 1);
  rest(30);
  struct itimerspec soon = {.it_value = {0, 20000000}};
  IS(timerfd_settime(timer, 0, &soon, 0), 0);
  int status = -1;
  IS(waitpid(child, &status, 0), child);
  IS(status, 0);
  close(timer);
  close(epoll);
}
static void signals(void) {
  sigset_t set, old;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  sigaddset(&set, SIGCHLD);
  sigprocmask(SIG_BLOCK, &set, &old);
  int file = signalfd(-1, &set, SFD_NONBLOCK), epoll = epoll_create1(0);
  struct signalfd_siginfo info;
  FAILS(read(file, &info, sizeof info), EAGAIN);
  IS(watch(epoll, EPOLL_CTL_ADD, file, EPOLLIN), 0);
  IS(next(epoll, 0), 0);
  kill(getpid(), SIGUSR1);
  IS(next(epoll, 0), NEWS(file, EPOLLIN));
  IS(read(file, &info, sizeof info), sizeof info);
  IS(info.ssi_signo, SIGUSR1);
  IS(next(epoll, 0), 0);
  pid_t child = fork();
  if (child == 0) {
    rest(30);
    _exit(7);
  }
  IS(next(epoll, 5000), NEWS(file, EPOLLIN));
  IS(read(file, &info, sizeof info), sizeof info);
  IS(info.ssi_signo, SIGCHLD);
  int status = 0;
  IS(waitpid(child, &status, WNOHANG), child);
  IS(WEXITSTATUS(status), 7);
  FAILS(read(file, &info, sizeof info), EAGAIN);
  close(file);
  close(epoll);
  sigprocmask(SIG_SETMASK, &old, 0);
}
/* A stopped child gets two signals and goes on. One that ends it comes before the handler of the other. */
static void leave(int signal) {
  (void)signal;
  _exit(42);
}
static void order(int first, int second, int wanted) {
  int status = -1;
  pid_t child = fork();
  if (child == 0) {
    signal(SIGUSR1, leave);
    raise(SIGSTOP);
    _exit(43);
  }
  IS(waitpid(child, &status, WUNTRACED), child);
  IS(WIFSTOPPED(status), 1);
  // Nothing happens to it before it goes on, however long that takes.
  kill(child, first);
  rest(5);
  kill(child, second);
  rest(5);
  IS(waitpid(child, &status, WNOHANG), 0);
  kill(child, SIGCONT);
  IS(waitpid(child, &status, 0), child);
  IS(WIFSIGNALED(status) ? WTERMSIG(status) : -WEXITSTATUS(status), wanted);
}
/* A handler for going on has run before the call returns that stopped the program. */
static volatile sig_atomic_t went;
static void on(int signal) {
  (void)signal;
  went = 1;
}
static void continued(void) {
  int status = -1;
  pid_t child = fork();
  if (child == 0) {
    signal(SIGCONT, on);
    kill(getpid(), SIGSTOP);
    _exit(went);
  }
  IS(waitpid(child, &status, WUNTRACED), child);
  IS(WIFSTOPPED(status), 1);
  kill(child, SIGCONT);
  IS(waitpid(child, &status, 0), child);
  IS(WEXITSTATUS(status), 1);
}
/* No handler of a stopped program runs, also when the program was waiting. */
static int heard[2];
static void hear(int signal) {
  (void)signal;
  write(heard[1], "h", 1);
}
static void stopped(void) {
  int status = -1;
  char byte;
  pipe(heard);
  pid_t child = fork();
  if (child == 0) {
    signal(SIGUSR1, hear);
    write(heard[1], "r", 1);
    for (;;) pause();
  }
  IS(read(heard[0], &byte, 1), 1);
  rest(5);
  kill(child, SIGSTOP);
  kill(child, SIGUSR1);
  IS(waitpid(child, &status, WUNTRACED), child);
  IS(readable(heard[0], 30), 0);
  kill(child, SIGCONT);
  IS(readable(heard[0], 2000), POLLIN);
  kill(child, SIGKILL);
  IS(waitpid(child, &status, 0), child);
  close(heard[0]);
  close(heard[1]);
}
/* A wait with a signal mask of its own, ended by a handler that waits with other masks. */
static int within;
static void inner(int signal) {
  struct timespec none = {0, 0}, most = {2, 0};
  struct epoll_event found;
  sigset_t open;
  (void)signal;
  int epoll = epoll_create1(0);
  epoll_wait(epoll, &found, 1, 0);
  close(epoll);
  ppoll(0, 0, &none, 0);
  // Only this mask lets it in.
  kill(getpid(), SIGUSR2);
  sigemptyset(&open);
  went = 0;
  errno = 0;
  within = ppoll(0, 0, &most, &open) < 0 && errno == EINTR && went;
}
enum { PPOLL, EPOLL, SUSPEND, WAYS };
static int masked(int way, const sigset_t *open) {
  struct timespec most = {2, 0};
  struct epoll_event found;
  if (way == PPOLL) return ppoll(0, 0, &most, open);
  if (way == SUSPEND) return sigsuspend(open);
  int epoll = epoll_create1(0), result = epoll_pwait(epoll, &found, 1, 2000, open), error = errno;
  close(epoll);
  errno = error;
  return result;
}
static void masks(void) {
  sigset_t set, open, old, after;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR2);
  open = set;
  sigaddset(&set, SIGUSR1);
  sigprocmask(SIG_BLOCK, &set, &old);
  signal(SIGUSR1, inner);
  signal(SIGUSR2, on);
  for (int way = 0; way < WAYS; way++) {
    within = 0;
    kill(getpid(), SIGUSR1);
    FAILS(masked(way, &open), EINTR);
    IS(within, 1);
    sigprocmask(SIG_BLOCK, 0, &after);
    IS(sigismember(&after, SIGUSR1), 1);
    IS(sigismember(&after, SIGUSR2), 1);
  }
  signal(SIGUSR1, SIG_DFL);
  signal(SIGUSR2, SIG_DFL);
  sigprocmask(SIG_SETMASK, &old, 0);
}
/* A pipe, a timer, an event and the end of a child at once, with `poll` and with `epoll`. */
static void mixed(void) {
  sigset_t set, old;
  sigemptyset(&set);
  sigaddset(&set, SIGCHLD);
  sigprocmask(SIG_BLOCK, &set, &old);
  int pipes[2], epoll = epoll_create1(0), file = signalfd(-1, &set, SFD_NONBLOCK), event = eventfd(0, EFD_NONBLOCK), timer = timerfd_create(CLOCK_MONOTONIC, 0);
  pipe(pipes);
  struct itimerspec soon = {.it_value = {0, 60000000}};
  timerfd_settime(timer, 0, &soon, 0);
  pid_t child = fork();
  if (child == 0) {
    uint64_t one = 1;
    rest(15);
    write(pipes[1], "a", 1);
    rest(15);
    write(event, &one, 8);
    rest(60);
    _exit(0);
  }
  struct pollfd all[4] = {{pipes[0], POLLIN, 0}, {event, POLLIN, 0}, {timer, POLLIN, 0}, {file, POLLIN, 0}};
  int order[4], count = 0;
  for (int i = 0; i < 4; i++) watch(epoll, EPOLL_CTL_ADD, all[i].fd, EPOLLIN);
  while (count < 4) {
    if (poll(all, 4, 5000) <= 0) break;
    int found = next(epoll, 0) & 0xff;
    for (int i = 0; i < 4; i++) {
      if (!all[i].revents) continue;
      IS(found, all[i].fd);
      order[count++] = i;
      watch(epoll, EPOLL_CTL_DEL, all[i].fd, 0);
      all[i].fd = -1;
    }
  }
  IS(count, 4);
  for (int i = 0; i < count; i++) IS(order[i], i);
  waitpid(child, 0, 0);
  sigprocmask(SIG_SETMASK, &old, 0);
}

/* N processes in a circle pass one byte on, each asleep until it comes. A lost wake-up would stop them. */
static int circle(int count, int rounds, const char *how) {
  int first[2], from, last;
  pipe(first);
  from = first[0];
  last = first[1];
  int use = strcmp(how, "epoll") == 0 ? 2 : strcmp(how, "poll") == 0;
  for (int i = 0; i < count; i++) {
    int pipes[2];
    if (pipe(pipes)) return perror("pipe"), 1;
    pid_t child = fork();
    if (child < 0) return perror("fork"), 1;
    if (child == 0) {
      char byte;
      int epoll = -1;
      close(pipes[0]);
      close(last);
      if (use == 2) watch(epoll = epoll_create1(0), EPOLL_CTL_ADD, from, EPOLLIN | EPOLLET);
      for (;;) {
        if (use == 1) readable(from, -1);
        if (use == 2) next(epoll, -1);
        if (read(from, &byte, 1) != 1) _exit(0);
        write(pipes[1], &byte, 1);
      }
    }
    close(from);
    close(pipes[1]);
    from = pipes[0];
  }
  char byte = 'x';
  write(last, &byte, 1);
  IS(readable(from, 20000), POLLIN);
  read(from, &byte, 1);
  double start = now(), worst = 0;
  for (int i = 0; i < rounds; i++) {
    double at = now();
    write(last, &byte, 1);
    if (!(readable(from, 20000) & POLLIN)) return printf("round %d never came back\n", i), 1;
    read(from, &byte, 1);
    if (now() - at > worst) worst = now() - at;
  }
  double each = (now() - start) / rounds / (count + 1);
  close(last);
  close(from);
  while (wait(0) > 0) {}
  printf("%d processes, %s: %.2f us per hop, slowest round %.2f ms\n", count, how, each * 1000, worst);
  return failed;
}
/* COUNT processes sleep on something that never happens, and two others pass a byte to and fro. */
static int sleepers(int count, int rounds) {
  int never[2], go[2], back[2];
  pipe(never);
  pipe(go);
  pipe(back);
  for (int i = 0; i < count; i++) {
    pid_t child = fork();
    if (child < 0) return printf("only %d processes\n", i), 1;
    if (child > 0) continue;
    close(never[1]);
    readable(never[0], -1);
    _exit(0);
  }
  char byte = 0;
  if (fork() == 0) {
    close(go[1]);
    close(never[1]);
    while (read(go[0], &byte, 1) == 1) write(back[1], &byte, 1);
    _exit(0);
  }
  double start = 0;
  for (int i = -rounds / 10; i < rounds; i++) {
    if (i == 0) start = now();
    write(go[1], &byte, 1);
    read(back[0], &byte, 1);
  }
  printf("%d asleep: %.2f us a round trip\n", count, (now() - start) / rounds * 1000);
  close(go[1]);
  close(never[1]);
  while (wait(0) > 0) {}
  return 0;
}
/* One wait with news on one of COUNT descriptors. */
static int many(int count, int rounds, const char *how) {
  int epoll = epoll_create1(0), use = strcmp(how, "epoll") == 0;
  struct pollfd *all = calloc(count, sizeof *all);
  uint64_t value = 1;
  for (int i = 0; i < count; i++) {
    all[i].fd = eventfd(0, 0);
    if (all[i].fd < 0) return printf("only %d\n", i), 1;
    all[i].events = POLLIN;
    if (use) watch(epoll, EPOLL_CTL_ADD, all[i].fd, EPOLLIN);
  }
  double start = now();
  for (int i = 0; i < rounds; i++) {
    int fd = all[i % count].fd;
    write(fd, &value, 8);
    int found = use ? next(epoll, -1) & 0xff : poll(all, count, -1);
    if (use && found != fd) return printf("BAD %d, not %d\n", found, fd), 1;
    read(fd, &value, 8);
  }
  printf("%s on %d: %.2f us\n", how, count, (now() - start) / rounds * 1000);
  return 0;
}
static int number(char **args, int at, int other) { return args[1] && args[2] && (at == 2 || args[3]) ? atoi(args[at]) : other; }

int main(int count, char **args) {
  setvbuf(stdout, 0, _IOLBF, 0);
  const char *what = count > 1 ? args[1] : "test";
  if (!strcmp(what, "circle")) return circle(number(args, 2, 8), number(args, 3, 1000), count > 4 ? args[4] : "read");
  if (!strcmp(what, "sleepers")) return sleepers(number(args, 2, 10), number(args, 3, 2000));
  if (!strcmp(what, "many")) return many(number(args, 2, 10), number(args, 3, 2000), count > 4 ? args[4] : "epoll");
  levels();
  copies();
  nested();
  events();
  timers();
  signals();
  mixed();
  order(SIGHUP, SIGSEGV, SIGSEGV);
  order(SIGTERM, SIGSYS, SIGSYS);
  order(SIGUSR1, SIGTERM, SIGTERM);
  order(SIGTERM, SIGHUP, SIGHUP);
  order(SIGSEGV, SIGHUP, SIGSEGV);
  continued();
  stopped();
  masks();
  return finish("wait");
}
