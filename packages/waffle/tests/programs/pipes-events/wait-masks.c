/* Waits that have a mask of signals of their own. */
#include "common.h"
#include <setjmp.h>
#include <signal.h>
#include <sys/epoll.h>
#include <sys/select.h>
#include <sys/time.h>

enum way { PPOLL, EPOLL_PWAIT, SIGSUSPEND, WAYS };
static const char *const names[WAYS] = {"ppoll", "epoll_pwait", "sigsuspend"};
static int ends[2], events;
static volatile sig_atomic_t runs;
static sigjmp_buf back;

static int wait_with(enum way way, const sigset_t *mask, int ms) {
  struct pollfd one = {ends[0], POLLIN, 0};
  struct epoll_event event;
  struct timespec time = {ms / 1000, ms % 1000 * MS_NS};
  if (way == PPOLL) return ppoll(&one, 1, &time, mask);
  if (way == EPOLL_PWAIT) return epoll_pwait(events, &event, 1, ms, mask);
  return sigsuspend(mask);
}
static void open_ends(void) {
  sure(pipe(ends), "pipe");
  events = sure(epoll_create1(0), "epoll_create1");
  struct epoll_event event = {.events = EPOLLIN};
  sure(epoll_ctl(events, EPOLL_CTL_ADD, ends[0], &event), "epoll_ctl");
}
static int is_in(int signal, int how) {
  sigset_t set;
  if (how == 'p') sigpending(&set);
  else sigprocmask(SIG_BLOCK, NULL, &set);
  return sigismember(&set, signal);
}
static int is_blocked(int signal) { return is_in(signal, 'b'); }
static int is_pending(int signal) { return is_in(signal, 'p'); }
static void block_only(int signal) {
  sigset_t set = set_of(signal);
  sigprocmask(SIG_SETMASK, &set, NULL);
}
static void count(int signal) { runs++; }
static const char *found(int result) {
  static char text[16];
  if (result < 0) return error_name(errno);
  snprintf(text, sizeof text, "%d", result);
  return text;
}

/* A jump out of the handler leaves the wait's mask, and the handler's own signal, as they are. The next wait works. */
static void leave(int signal) { siglongjmp(back, 1); }
static void jump(void) {
  open_ends();
  handle(SIGUSR1, leave, 0);
  for (enum way way = 0; way < WAYS; way++) {
    const sigset_t mask = set_of(SIGHUP);
    block_only(SIGUSR1);
    raise(SIGUSR1);
    if (sigsetjmp(back, 0) == 0) {
      printf("%s came back with %s\n", names[way], found(wait_with(way, &mask, PATIENCE_MS)));
      continue;
    }
    printf("%s: SIGHUP %d, SIGUSR1 %d, SIGUSR1 waits %d\n", names[way], is_blocked(SIGHUP), is_blocked(SIGUSR1),
           is_pending(SIGUSR1));
    if (way == SIGSUSPEND) continue;
    printf("  nothing there: %s", found(wait_with(way, NULL, 0)));
    put(ends[1], "x");
    printf(", then %s\n", found(wait_with(way, NULL, PATIENCE_MS)));
    take(ends[0]);
  }
}

/* What is ready comes first. The signal, which only the wait would let in, goes on waiting. */
static void ready_first(void) {
  open_ends();
  handle(SIGUSR1, count, 0);
  const sigset_t mask = set_of(0);
  for (enum way way = 0; way < SIGSUSPEND; way++) {
    runs = 0;
    block_only(SIGUSR1);
    raise(SIGUSR1);
    put(ends[1], "x");
    printf("%s: %s", names[way], found(wait_with(way, &mask, PATIENCE_MS)));
    printf(", handled %d, it waits %d\n", runs, is_pending(SIGUSR1));
    take(ends[0]);
    printf("  nothing ready: %s", found(wait_with(way, &mask, PATIENCE_MS)));
    printf(", handled %d, it waits %d, blocked %d\n", runs, is_pending(SIGUSR1), is_blocked(SIGUSR1));
  }
}

/* Without any time, ppoll lets the signal in too, and epoll_pwait doesn't look for one. */
static void no_time(void) {
  open_ends();
  handle(SIGUSR1, count, 0);
  const sigset_t mask = set_of(0);
  for (enum way way = 0; way < SIGSUSPEND; way++) {
    runs = 0;
    block_only(SIGUSR1);
    raise(SIGUSR1);
    printf("%s: %s", names[way], found(wait_with(way, &mask, 0)));
    printf(", handled %d, it waits %d, blocked %d\n", runs, is_pending(SIGUSR1), is_blocked(SIGUSR1));
    /* With the least time, both do. */
    printf("  a moment later: %s", found(wait_with(way, &mask, 1)));
    printf(", handled %d\n", runs);
  }
}

/* Without a mask, both happen: the wait tells what is ready, and the handler has run. */
static void no_mask(void) {
  enum { TURNS = 30, MUCH = 32 << 20 };
  static char block[MUCH];
  const struct itimerval soon = {.it_value = {0, 1000}};
  int right[SIGSUSPEND] = {0};
  open_ends();
  handle(SIGALRM, count, SA_RESTART);
  put(ends[1], "x");
  runs = 0;
  for (int turn = 0; turn < TURNS * SIGSUSPEND; turn++) {
    /* The alarm rings meanwhile. This is neither a call nor a loop, so where handlers run only there, it waits when the wait begins. */
    setitimer(ITIMER_REAL, &soon, NULL);
    memset(block, turn, sizeof block);
    right[turn % SIGSUSPEND] += wait_with(turn % SIGSUSPEND, NULL, turn % 4 < 2 ? 0 : PATIENCE_MS) == 1;
    for (int each = 0; runs <= turn && each < PATIENCE_MS; each++) rest(1);
  }
  for (enum way way = 0; way < SIGSUSPEND; way++) printf("%s: ready %d of %d\n", names[way], right[way], TURNS);
  printf("handled: %d, and all was written: %d\n", runs, block[MUCH - 1] == TURNS * SIGSUSPEND - 1);
}

/* A wait that fails gives the mask back, and lets nothing in. */
static void after(const char *what, int result) {
  const char *error = found(result);
  printf("%s: %s, handled %d, it waits %d, blocked %d and %d\n", what, error, runs, is_pending(SIGUSR1),
         is_blocked(SIGUSR1), is_blocked(SIGHUP));
}
static void failures(void) {
  open_ends();
  handle(SIGUSR1, count, 0);
  const sigset_t mask = set_of(SIGHUP);
  struct epoll_event event;
  struct pollfd one = {ends[0], POLLIN, 0};
  struct timespec wrong = {0, -1};
  void *nowhere = (void *)-8;
  block_only(SIGUSR1);
  raise(SIGUSR1);
  put(ends[1], "x");
  after("no descriptor", epoll_pwait(77, &event, 1, 0, &mask));
  after("another kind", epoll_pwait(ends[0], &event, 1, 0, &mask));
  after("room for none", epoll_pwait(events, &event, 0, 0, &mask));
  after("events nowhere", epoll_pwait(events, nowhere, 1, 0, &mask));
  after("a wrong time", ppoll(&one, 1, &wrong, &mask));
}

/* A signal that does nothing doesn't end the wait. */
static void nothing_happens(void) {
  int up[2];
  sure(pipe(up), "pipe");
  open_ends();
  for (enum way way = 0; way < SIGSUSPEND; way++) {
    pid_t child = checked(fork());
    if (child == 0) {
      const sigset_t mask = set_of(SIGHUP);
      signal(SIGUSR2, SIG_IGN);
      tell(up[1], 'r');
      printf("%s: %s\n", names[way], found(wait_with(way, &mask, PATIENCE_MS)));
      _exit(0);
    }
    hear(up[0]);
    for (int each = 0; each < 3; each++) {
      rest(AT_REST_MS / 2);
      send_to(child, SIGWINCH);
      send_to(child, SIGUSR2);
    }
    put(ends[1], "x");
    printf("%s\n", news_of(child));
    take(ends[0]);
  }
}

/* Another process sends the signal during the wait. The wait's mask says whether it comes in, also while the handler runs. */
static volatile sig_atomic_t was_blocked;
static void look(int signal) {
  runs++;
  was_blocked = is_blocked(SIGUSR2);
}
static void during(int is_let_in) {
  int up[2];
  sure(pipe(up), "pipe");
  for (enum way way = 0; way < SIGSUSPEND; way++) {
    pid_t child = checked(fork());
    if (child == 0) {
      const sigset_t mask = set_of(is_let_in ? 0 : SIGUSR1);
      sigset_t before = set_of(SIGUSR2);
      if (is_let_in) sigaddset(&before, SIGUSR1);
      sigprocmask(SIG_SETMASK, &before, NULL);
      tell(up[1], 'r');
      printf("%s: %s", names[way], found(wait_with(way, &mask, PATIENCE_MS)));
      printf(", handled %d with SIGUSR2 %d, then %d\n", runs, was_blocked, is_blocked(SIGUSR2));
      _exit(0);
    }
    hear(up[0]);
    rest(AT_REST_MS);
    send_to(child, SIGUSR1);
    rest(AT_REST_MS);
    if (!is_let_in) put(ends[1], "x");
    news_of(child);
    if (!is_let_in) take(ends[0]);
  }
}
static void from_outside(void) {
  open_ends();
  handle(SIGUSR1, look, 0);
  puts("let in");
  during(1);
  puts("kept out until the wait is over");
  during(0);
}

/*
 * A signal that nobody handles, and that only the wait kept out, ends the process before the wait has told anything. What
 * it does afterwards would be seen: it needs no other wait for it.
 */
static int wait_by(int way, const sigset_t *mask) {
  if (way < SIGSUSPEND) return wait_with(way, mask, PATIENCE_MS);
  fd_set set;
  struct timespec time = {PATIENCE_MS / 1000, 0};
  FD_ZERO(&set);
  FD_SET(ends[0], &set);
  return pselect(ends[0] + 1, &set, NULL, NULL, &time, mask);
}
static void deadly(void) {
  int up[2];
  sure(pipe(up), "pipe");
  open_ends();
  for (int way = 0; way <= SIGSUSPEND; way++) {
    pid_t child = checked(fork());
    if (child == 0) {
      const sigset_t mask = set_of(SIGUSR1);
      tell(up[1], 'r');
      printf("it goes on with %s\n", found(wait_by(way, &mask)));
      _exit(0);
    }
    hear(up[0]);
    rest(AT_REST_MS);
    send_to(child, SIGUSR1);
    rest(AT_REST_MS);
    put(ends[1], "x");
    printf("%s: %s\n", way < SIGSUSPEND ? names[way] : "pselect", news_of(child));
    take(ends[0]);
  }
}

int main(int count_, char **args) {
  static const struct scene scenes[] = {
      {"jump", jump},         {"ready-first", ready_first},         {"no-mask", no_mask},
      {"failures", failures}, {"nothing-happens", nothing_happens},
      {"no-time", no_time},   {"from-outside", from_outside},       {"deadly", deadly},
  };
  begin();
  return PLAY(scenes, args[1]);
}
