/* What `timer_create` makes: far times, stops, exec, and signals that are dropped with their timer. */
#include "common.h"
#include <limits.h>
#include <signal.h>

enum { MONTH_S = 30 * 24 * 3600, DAY_S = 24 * 3600 };
static char self[64];
static int volatile runs;
static void count_run(int signal) { runs++; }

static timer_t make(int signal, int value) {
  struct sigevent event = {.sigev_notify = signal ? SIGEV_SIGNAL : SIGEV_NONE, .sigev_signo = signal};
  event.sigev_value.sival_int = value;
  timer_t timer;
  sure(timer_create(CLOCK_MONOTONIC, &event, &timer), "timer_create");
  return timer;
}
static void set(timer_t timer, long seconds, long ns, long every_ns) {
  struct itimerspec time = {.it_value = {seconds, ns}, .it_interval = {0, every_ns}};
  sure(timer_settime(timer, 0, &time, NULL), "timer_settime");
}
/* A timer that rings once has no time left when it has rung. */
static void ring(timer_t timer) {
  struct itimerspec left;
  set(timer, 0, MS_NS, 0);
  do {
    rest(1);
    timer_gettime(timer, &left);
  } while (left.it_value.tv_nsec != 0 || left.it_value.tv_sec != 0);
}
static int is_pending(int signal) {
  sigset_t set;
  sigpending(&set);
  return sigismember(&set, signal);
}
static void block(int how, int signal) {
  sigset_t set = set_of(signal);
  sigprocmask(how, &set, NULL);
}

static void far_ahead(void) {
  struct itimerspec left;
  block(SIG_BLOCK, SIGUSR1);
  timer_t timer = make(SIGUSR1, 0);
  set(timer, MONTH_S, 0, 0);
  rest(50);
  timer_gettime(timer, &left);
  printf("it rings: %d, more than 29 days are left: %d\n", is_pending(SIGUSR1), left.it_value.tv_sec > MONTH_S - DAY_S);
}

/* Every nanosecond, for longer than an int can count. */
static void too_often(void) {
  sigset_t chosen = set_of(SIGUSR1);
  siginfo_t info;
  block(SIG_BLOCK, SIGUSR1);
  timer_t timer = make(SIGUSR1, 0);
  set(timer, 0, 1, 1);
  rest(2500);
  int result = sigwaitinfo(&chosen, &info);
  printf("it came: %d, as often as can be said: %d %d\n", result == SIGUSR1, info.si_overrun == INT_MAX,
         timer_getoverrun(timer) == INT_MAX);
}

/* An exec ends the timers, and with them the signals that wait because of them. */
static void after_exec(void) {
  printf("SIGTERM waits: %d\n", is_pending(SIGTERM));
  block(SIG_UNBLOCK, SIGTERM);
  puts("the new program goes on");
}
static void exec_ends_them(void) {
  block(SIG_BLOCK, SIGTERM);
  timer_t timer = make(SIGTERM, 0);
  ring(timer);
  printf("SIGTERM waits: %d\n", is_pending(SIGTERM));
  execl(self, self, "after-exec", NULL);
  give_up("exec");
}

/* It rings while the process is stopped, and does its work before the process goes on. */
static void at_stop(int is_handled) {
  int status = 0;
  pid_t child = checked(fork());
  if (child == 0) {
    if (is_handled) handle(SIGUSR1, count_run, SA_RESTART);
    timer_t timer = make(is_handled ? SIGUSR1 : SIGTERM, 0);
    set(timer, 0, 300 * MS_NS, 0);
    raise(SIGSTOP);
    printf("it goes on, the timer rang: %d\n", runs);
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
static void stops(void) {
  at_stop(1);
  at_stop(0);
}

/* What nobody wants is dropped, unless it is blocked. A new time and the end of the timer drop it too. */
static void dropped(void) {
  signal(SIGUSR1, SIG_IGN);
  timer_t timer = make(SIGUSR1, 0);
  ring(timer);
  block(SIG_BLOCK, SIGUSR1);
  printf("ignored: %d\n", is_pending(SIGUSR1));
  ring(timer);
  handle(SIGUSR1, count_run, 0);
  block(SIG_UNBLOCK, SIGUSR1);
  printf("ignored and blocked, then handled: %d\n", runs);
  block(SIG_BLOCK, SIGUSR1);
  ring(timer);
  set(timer, 0, 0, 0);
  block(SIG_UNBLOCK, SIGUSR1);
  printf("after a new time: %d\n", runs - 1);
  block(SIG_BLOCK, SIGUSR1);
  ring(timer);
  timer_delete(timer);
  block(SIG_UNBLOCK, SIGUSR1);
  printf("after its end: %d\n", runs - 1);
}

/* A stop drops a SIGCONT that waits, and SIGCONT a stop. */
static void stop_and_go(void) {
  handle(SIGCONT, count_run, 0);
  handle(SIGTSTP, count_run, 0);
  block(SIG_BLOCK, SIGCONT);
  block(SIG_BLOCK, SIGTSTP);
  timer_t stop = make(SIGTSTP, 0), go = make(SIGCONT, 0);
  ring(go);
  ring(stop);
  printf("SIGCONT waits %d, SIGTSTP waits %d\n", is_pending(SIGCONT), is_pending(SIGTSTP));
  ring(go);
  printf("SIGCONT waits %d, SIGTSTP waits %d\n", is_pending(SIGCONT), is_pending(SIGTSTP));
}

/* Signals with one number come one by one in the order in which they were sent. One from `kill` is dropped when one waits. */
static void print_next(void) {
  const sigset_t chosen = set_of(SIGUSR1);
  const struct timespec none = {0};
  siginfo_t info;
  if (sigtimedwait(&chosen, &info, &none) != SIGUSR1) printf(" nothing;");
  else if (info.si_code == SI_TIMER) printf(" timer %d, too late %d;", info.si_value.sival_int, info.si_overrun > 0);
  else printf(" %s;", info.si_code == SI_USER ? "kill" : "something else");
}
static void with_kill(void) {
  block(SIG_BLOCK, SIGUSR1);
  timer_t often = make(SIGUSR1, 77), once = make(SIGUSR1, 88);
  send_to(getpid(), SIGUSR1);
  set(often, 0, MS_NS, MS_NS);
  rest(20);
  ring(once);
  printf("kill first:");
  for (int each = 0; each < 3; each++) print_next();
  set(often, 0, 0, 0);
  ring(once);
  send_to(getpid(), SIGUSR1);
  printf("\nkill last:");
  for (int each = 0; each < 3; each++) print_next();
  puts("");
}

/* A timer with SIGCONT ends the stop of its own process, whatever the process does with that signal. */
static void go_on(void) {
  for (int is_ignored = 0; is_ignored < 2; is_ignored++) {
    pid_t child = checked(fork());
    if (child == 0) {
      if (is_ignored) signal(SIGCONT, SIG_IGN);
      else handle(SIGCONT, count_run, 0);
      block(SIG_BLOCK, SIGCONT);
      set(make(SIGCONT, 0), 0, 200 * MS_NS, 0);
      raise(SIGSTOP);
      block(SIG_UNBLOCK, SIGCONT);
      printf("it goes on, the handler ran: %d\n", runs);
      _exit(0);
    }
    printf("%s\n", news_of(child));
    printf("%s\n", news_of(child));
  }
}

/* The signal waits, and only then the process gives up its handler. */
static void given_up(int signal_) {
  pid_t child = checked(fork());
  if (child == 0) {
    handle(signal_, count_run, 0);
    block(SIG_BLOCK, signal_);
    ring(make(signal_, 0));
    signal(signal_, SIG_DFL);
    block(SIG_UNBLOCK, signal_);
    puts("it is still there");
    _exit(0);
  }
  const char *news = news_of(child);
  printf("%s\n", news);
  if (strncmp(news, "stopped", 7) != 0) return;
  send_to(child, SIGCONT);
  printf("%s\n", news_of(child));
}
static void no_handler_any_more(void) {
  /* SIGTSTP only stops a group of processes that somebody outside of it looks after, in the same session. */
  pid_t in_between = checked(fork());
  if (in_between == 0) {
    setsid();
    pid_t group = checked(fork());
    if (group == 0) {
      setpgid(0, 0);
      given_up(SIGUSR1);
      given_up(SIGTSTP);
      _exit(0);
    }
    news_of(group);
    _exit(0);
  }
  news_of(in_between);
}

static void deadly(void) {
  pid_t child = checked(fork());
  if (child == 0) {
    block(SIG_BLOCK, SIGTERM);
    ring(make(SIGTERM, 0));
    puts("it waits");
    block(SIG_UNBLOCK, SIGTERM);
    puts("it is still there");
    _exit(0);
  }
  printf("%s\n", news_of(child));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"far-ahead", far_ahead}, {"too-often", too_often}, {"after-exec", after_exec},   {"exec", exec_ends_them},
      {"stops", stops},         {"dropped", dropped},     {"stop-and-go", stop_and_go}, {"deadly", deadly},
      {"with-kill", with_kill}, {"go-on", go_on},         {"given-up", no_handler_any_more},
  };
  begin();
  strcpy(self, path_of(args[0]));
  return PLAY(scenes, args[1]);
}
