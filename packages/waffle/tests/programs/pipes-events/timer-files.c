/* timerfd and eventfd: what their descriptors keep, and times that lie far ahead. */
#include "common.h"
#include <signal.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/timerfd.h>

enum { MONTH_S = 30 * 24 * 3600, DAY_S = 24 * 3600 };
static char self[64];

static struct itimerspec times(int first_ms, int every_ms) {
  return (struct itimerspec){.it_value = {first_ms / 1000, first_ms % 1000 * MS_NS},
                             .it_interval = {every_ms / 1000, every_ms % 1000 * MS_NS}};
}
static int new_timer(int first_ms, int every_ms, int flags) {
  int fd = sure(timerfd_create(CLOCK_MONOTONIC, flags), "timerfd_create");
  struct itimerspec time = times(first_ms, every_ms);
  sure(timerfd_settime(fd, 0, &time, NULL), "timerfd_settime");
  return fd;
}
/* What a timer or a counter has, or the error. */
static const char *number(int fd) {
  static char text[2][24];
  static int turn;
  uint64_t value;
  if (read(fd, &value, sizeof value) != sizeof value) return error_name(errno);
  char *to = text[turn++ % 2];
  snprintf(to, sizeof *text, "%llu", (unsigned long long)value);
  return to;
}
static int is_zero(struct timespec time) { return time.tv_sec == 0 && time.tv_nsec == 0; }

static void ticks(void) {
  struct itimerspec old, now, later = times(60000, 0);
  int fd = new_timer(5, 5, TFD_NONBLOCK);
  ready(fd, POLLIN, PATIENCE_MS);
  rest(12);
  sure(timerfd_settime(fd, 0, &later, &old), "timerfd_settime");
  printf("the old time: every 5 ms: %d, less than that left: %d\n", old.it_interval.tv_nsec == 5 * MS_NS,
         old.it_value.tv_sec == 0 && old.it_value.tv_nsec <= 5 * MS_NS && !is_zero(old.it_value));
  printf("a new time forgets the ticks: %s\n", number(fd));
  now = times(1, 0);
  sure(timerfd_settime(fd, 0, &now, NULL), "timerfd_settime");
  do timerfd_gettime(fd, &now);
  while (!is_zero(now.it_value));
  /* On Linux it can say 0 a moment before there is something to read. */
  ready(fd, POLLIN, PATIENCE_MS);
  printf("once: %s", number(fd));
  printf(", then %s\n", number(fd));
  now = times(0, 7);
  sure(timerfd_settime(fd, 0, &now, NULL), "timerfd_settime");
  timerfd_gettime(fd, &now);
  printf("switched off: time left %d, every 7 ms still there: %d\n", !is_zero(now.it_value),
         now.it_interval.tv_nsec == 7 * MS_NS);
  printf("and it doesn't ring: %d\n", ready(fd, POLLIN, 20));
}

/* One waits in a read, and another one asks for the time left at the moment when it is over. */
static void asked_at_the_end(void) {
  enum { ROUNDS = 20 };
  int up[2], right = 0;
  sure(pipe(up), "pipe");
  for (int round = 0; round < ROUNDS; round++) {
    int fd = new_timer(4, 0, 0);
    pid_t child = checked(fork());
    if (child == 0) {
      tell(up[1], 'r');
      _exit(strcmp(number(fd), "1") != 0);
    }
    struct itimerspec left;
    hear(up[0]);
    do timerfd_gettime(fd, &left);
    while (!is_zero(left.it_value));
    right += strcmp(news_of(child), "exited with 0") == 0;
    close(fd);
  }
  printf("%d of %d\n", right, ROUNDS);
}

/* A number that gets another meaning, and what a copy of the old one still has. */
static void copies(void) {
  int ends[2];
  sure(pipe(ends), "pipe");
  put(ends[1], "text");
  int counter = sure(eventfd(3, EFD_NONBLOCK), "eventfd");
  int timer = new_timer(1, 0, 0);
  int counter_copy = dup(counter), timer_copy = dup(timer);
  dup2(ends[0], counter);
  dup2(counter_copy, timer);
  printf("the first number reads %s\n", take(counter));
  printf("the timer's number reads %s, and its copy %s\n", number(timer), number(timer_copy));
  printf("nothing is left: %s\n", number(counter_copy));
}

static void after_exec(int amount, char **args) {
  int counter = atoi(args[0]), timer = atoi(args[1]), closed = atoi(args[2]);
  uint64_t four = 4;
  printf("the closed one: %s\n", number(closed));
  printf("the timer rings: %s\n", number(timer));
  write(counter, &four, sizeof four);
  /* It ends with both open. */
}
static void across_exec(void) {
  char numbers[3][12];
  int counter = sure(eventfd(1, EFD_NONBLOCK), "eventfd");
  int timer = new_timer(5, 0, 0), closed = new_timer(1, 0, TFD_CLOEXEC);
  snprintf(numbers[0], sizeof *numbers, "%d", counter);
  snprintf(numbers[1], sizeof *numbers, "%d", timer);
  snprintf(numbers[2], sizeof *numbers, "%d", closed);
  pid_t child = checked(fork());
  if (child == 0) {
    execl(self, self, "after-exec", numbers[0], numbers[1], numbers[2], NULL);
    _exit(99);
  }
  printf("%s\n", news_of(child));
  printf("the parent's counter: %s\n", number(counter));
  struct itimerspec again = times(1, 0);
  sure(timerfd_settime(timer, 0, &again, NULL), "timerfd_settime");
  printf("the parent's timer: %s, and the one that was closed there: %s\n", number(timer), number(closed));
}

/* Sent over a socket that nobody reads. What was sent goes with the socket, and only that. */
static void send_file(int socket, int fd) {
  char byte = 'x';
  struct iovec text = {&byte, 1};
  union {
    char bytes[CMSG_SPACE(sizeof(int))];
    struct cmsghdr head;
  } extra;
  struct msghdr message = {.msg_iov = &text, .msg_iovlen = 1, .msg_control = extra.bytes, .msg_controllen = sizeof extra.bytes};
  memset(&extra, 0, sizeof extra);
  struct cmsghdr *head = CMSG_FIRSTHDR(&message);
  head->cmsg_level = SOL_SOCKET;
  head->cmsg_type = SCM_RIGHTS;
  head->cmsg_len = CMSG_LEN(sizeof fd);
  memcpy(CMSG_DATA(head), &fd, sizeof fd);
  sure(sendmsg(socket, &message, 0), "sendmsg");
}
static void discarded(void) {
  int pair[2], ends[2];
  uint64_t two = 2;
  sure(socketpair(AF_UNIX, SOCK_STREAM, 0, pair), "socketpair");
  sure(pipe2(ends, O_NONBLOCK), "pipe");
  int counter = sure(eventfd(1, EFD_NONBLOCK), "eventfd"), timer = new_timer(1, 0, 0);
  send_file(pair[0], counter);
  send_file(pair[0], timer);
  send_file(pair[0], ends[1]);
  close(ends[1]);
  printf("on its way the pipe's end is open: %s\n", take(ends[0]));
  close(pair[0]);
  close(pair[1]);
  printf("then it is closed: %s\n", take(ends[0]));
  write(counter, &two, sizeof two);
  printf("the counter: %s, the timer: %s\n", number(counter), number(timer));
}

/* A month is more milliseconds than 31 bits hold. */
static void far_ahead(void) {
  struct itimerspec month = {.it_value = {MONTH_S, 0}}, left;
  struct itimerval alarm_time = {.it_value = {MONTH_S, 0}}, alarm_left;
  sigset_t set = set_of(SIGALRM);
  sigprocmask(SIG_BLOCK, &set, NULL);
  int fd = new_timer(1, 0, TFD_NONBLOCK);
  sure(timerfd_settime(fd, 0, &month, NULL), "timerfd_settime");
  sure(setitimer(ITIMER_REAL, &alarm_time, NULL), "setitimer");
  printf("the file rings: %d\n", ready(fd, POLLIN, 50));
  sigpending(&set);
  printf("the alarm rings: %d\n", sigismember(&set, SIGALRM));
  timerfd_gettime(fd, &left);
  getitimer(ITIMER_REAL, &alarm_left);
  printf("more than 29 days are left: %d %d\n", left.it_value.tv_sec > MONTH_S - DAY_S,
         alarm_left.it_value.tv_sec > MONTH_S - DAY_S);
}

/* An alarm goes on across an exec, and rings in the new program. */
static void on_alarm(int signal) { puts("the alarm of the old program rings"); }
static void alarm_rings(void) {
  sigset_t none = set_of(0);
  handle(SIGALRM, on_alarm, 0);
  sigsuspend(&none);
}
static void alarm_over_exec(void) {
  struct itimerval soon = {.it_value = {0, 30000}};
  sigset_t set = set_of(SIGALRM);
  sigprocmask(SIG_BLOCK, &set, NULL);
  sure(setitimer(ITIMER_REAL, &soon, NULL), "setitimer");
  execl(self, self, "alarm-rings", NULL);
  give_up("exec");
}

/* An alarm that rings while the process is stopped does its work when the process goes on, before anything else. */
static int volatile rang;
static void ring(int signal) { rang = 1; }
static void alarm_at_stop(int is_handled) {
  int up[2], status = 0;
  sure(pipe(up), "pipe");
  pid_t child = checked(fork());
  if (child == 0) {
    struct itimerval soon = {.it_value = {0, 300000}};
    if (is_handled) handle(SIGALRM, ring, SA_RESTART);
    setitimer(ITIMER_REAL, &soon, NULL);
    raise(SIGSTOP);
    printf("it goes on, the alarm rang: %d\n", rang);
    _exit(0);
  }
  const char *news = news_of(child);
  printf("%s\n", news);
  if (strncmp(news, "stopped", 7) != 0) return;
  rest(400);
  printf("it is still stopped: %d\n", waitpid(child, &status, WNOHANG | WUNTRACED) == 0);
  send_to(child, SIGCONT);
  printf("%s\n", news_of(child));
}
static void alarm_and_stop(void) {
  alarm_at_stop(1);
  alarm_at_stop(0);
}

/* Somebody waits already when the timer gets a time that comes sooner. */
static const char *waits_for(int fd, int way) {
  struct epoll_event event = {.events = EPOLLIN};
  if (way == 1) ready(fd, POLLIN, -1);
  if (way == 2) {
    int events = sure(epoll_create1(0), "epoll_create1");
    sure(epoll_ctl(events, EPOLL_CTL_ADD, fd, &event), "epoll_ctl");
    sure(epoll_wait(events, &event, 1, -1), "epoll_wait");
  }
  return number(fd);
}
static void sooner(void) {
  static const char *const ways[] = {"read", "poll", "epoll"};
  int up[2];
  sure(pipe(up), "pipe");
  for (int way = 0; way < 3; way++) {
    int fd = new_timer(DAY_S * 1000, 0, 0);
    pid_t child = checked(fork());
    if (child == 0) {
      tell(up[1], 'r');
      printf("%s: %s\n", ways[way], waits_for(fd, way));
      tell(up[1], 'w');
      _exit(0);
    }
    struct itimerspec soon = times(30, 0);
    hear(up[0]);
    rest(AT_REST_MS);
    sure(timerfd_settime(fd, 0, &soon, NULL), "timerfd_settime");
    printf("%s\n", news_when_woken(child, up[0]));
    close(fd);
  }
}

/* The end of a sleep stays where it was when a stop comes between. */
static long now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return now.tv_sec * 1000 + now.tv_nsec / MS_NS;
}
static int sleeps_on(void) {
  enum { SLEEP_MS = 2000 };
  int up[2];
  sure(pipe(up), "pipe");
  const long begin_ = now_ms();
  pid_t child = checked(fork());
  if (child == 0) {
    struct timespec time = {SLEEP_MS / 1000, 0};
    tell(up[1], 'r');
    _exit(clock_nanosleep(CLOCK_MONOTONIC, 0, &time, NULL));
  }
  hear(up[0]);
  rest(AT_REST_MS);
  send_to(child, SIGSTOP);
  if (strncmp(news_of(child), "stopped", 7) != 0) give_up("the stop");
  while (now_ms() < begin_ + SLEEP_MS + 100) rest(10);
  const long goes_on = now_ms();
  send_to(child, SIGCONT);
  const int is_right = strcmp(news_of(child), "exited with 0") == 0;
  return is_right && now_ms() - goes_on < SLEEP_MS * 3 / 4;
}
/* The stop can come before the sleep when the machine is busy. A sleep that begins anew fails each time. */
static void sleep_and_stop(void) {
  enum { TRIES = 3 };
  int goes_on = 0;
  for (int turn = 0; turn < TRIES && !goes_on; turn++) goes_on = sleeps_on();
  printf("it ends in time, without a new beginning: %d\n", goes_on);
}

/* Many timers, each with a time of its own that is hours away. What watches one of them changes none of the others. */
enum { TIMERS = 12, HOUR_S = 3600 };
static int keep_times(const int *timers) {
  struct itimerspec left;
  int right = 0;
  for (int at = 0; at < TIMERS; at++) {
    const int hours = at + 2;
    sure(timerfd_gettime(timers[at], &left), "timerfd_gettime");
    right += left.it_value.tv_sec >= (hours - 1) * HOUR_S && left.it_value.tv_sec <= hours * HOUR_S &&
             left.it_interval.tv_sec == hours * HOUR_S && ready(timers[at], POLLIN, 0) == 0;
  }
  return right;
}
static void neighbours(void) {
  int timers[TIMERS];
  struct epoll_event event = {.events = EPOLLIN};
  for (int at = 0; at < TIMERS; at++) timers[at] = new_timer((at + 2) * HOUR_S * 1000, (at + 2) * HOUR_S * 1000, 0);
  int events = sure(epoll_create1(0), "epoll_create1");
  printf("before: %d of %d\n", keep_times(timers), TIMERS);
  sure(epoll_ctl(events, EPOLL_CTL_ADD, timers[0], &event), "epoll_ctl");
  printf("one is watched: %d of %d\n", keep_times(timers), TIMERS);
  for (int at = 1; at < TIMERS; at++) sure(epoll_ctl(events, EPOLL_CTL_ADD, timers[at], &event), "epoll_ctl");
  printf("all are watched: %d of %d, and %d ring\n", keep_times(timers), TIMERS, epoll_wait(events, &event, 1, 0));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"ticks", ticks},
      {"asked-at-the-end", asked_at_the_end},
      {"copies", copies},
      {"across-exec", across_exec},
      {"discarded", discarded},
      {"far-ahead", far_ahead},
      {"alarm-rings", alarm_rings},
      {"alarm-over-exec", alarm_over_exec},
      {"alarm-and-stop", alarm_and_stop},
      {"sleep-and-stop", sleep_and_stop},
      {"sooner", sooner},
      {"neighbours", neighbours},
  };
  begin();
  strcpy(self, path_of(args[0]));
  if (count == 5) {
    after_exec(3, args + 2);
    return 0;
  }
  return PLAY(scenes, args[1]);
}
