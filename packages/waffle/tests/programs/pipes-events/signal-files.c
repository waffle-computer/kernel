/* signalfd in a program with two threads. A thread sees what waits for the process and for itself, and no more. */
#include "common.h"
#include <pthread.h>
#include <signal.h>
#include <sys/epoll.h>
#include <sys/signalfd.h>

enum { SHORT_MS = 30 };
static int go[2], done[2];
static int file;
static pthread_t first_thread, second_thread;

static sigset_t both_of(int first, int second) {
  sigset_t set = set_of(first);
  sigaddset(&set, second);
  return set;
}
/* The second thread does what it is asked for. The first one waits for the answer. */
static int (*volatile work)(void);
static int volatile result;
static void *serve(void *none) {
  while (hear(go[0]) == 'g') {
    result = work();
    tell(done[1], 'd');
  }
  return NULL;
}
static int ask(int (*what)(void)) {
  work = what;
  tell(go[1], 'g');
  hear(done[0]);
  return result;
}
static int new_file(const sigset_t *mask) { return sure(signalfd(-1, mask, SFD_NONBLOCK), "signalfd"); }
static int sees(void) { return ready(file, POLLIN, 0) == POLLIN; }
static int took(void) {
  struct signalfd_siginfo info;
  return read(file, &info, sizeof info) == sizeof info ? (int)info.ssi_signo : -errno;
}
static void send_first(void) { pthread_kill(first_thread, SIGUSR1); }

static void who_sees(void) {
  const sigset_t mask = set_of(SIGUSR1);
  file = new_file(&mask);
  printf("nothing: %d %d\n", sees(), ask(sees));
  send_to(getpid(), SIGUSR1);
  printf("for the process: %d %d\n", sees(), ask(sees));
  printf("the second thread takes it: %d\n", ask(took) == SIGUSR1);
  printf("then: %d %d\n", sees(), ask(sees));
  send_first();
  printf("for the first thread: %d %d\n", sees(), ask(sees));
  printf("the second one gets EAGAIN: %d\n", ask(took) == -EAGAIN);
  printf("the first one takes it: %d\n", took() == SIGUSR1);
  send_first();
  printf("never to write: %d\n", ready(file, POLLOUT, 0));
}

/* The mask changes all the time, and each look is right about what doesn't change. */
static int volatile is_over, changes;
static int switch_masks(void) {
  const sigset_t masks[2] = {both_of(SIGUSR1, SIGHUP), both_of(SIGUSR1, SIGTERM)};
  for (; !is_over; changes++) sure(signalfd(file, &masks[changes % 2], 0), "signalfd");
  return 0;
}
static void new_masks(void) {
  enum { LOOKS = 3000, CHANGES = 1000 };
  const sigset_t mask = set_of(SIGUSR1), other = set_of(SIGHUP);
  file = new_file(&mask);
  int missed = 0, wrong = 0;
  for (int is_pending = 0; is_pending < 2; is_pending++) {
    /* SIGUSR2 waits all the time, and no mask has it. */
    send_to(getpid(), is_pending ? SIGUSR1 : SIGUSR2);
    is_over = changes = 0;
    work = switch_masks;
    tell(go[1], 'g');
    /* The other thread begins when it likes, so its changes count too. */
    for (int look = 0; look < LOOKS || changes < CHANGES; look++) {
      if (is_pending) missed += !sees();
      else wrong += sees();
    }
    is_over = 1;
    hear(done[0]);
  }
  printf("missed %d, wrong %d\n", missed, wrong);
  signalfd(file, &other, 0);
  printf("with another mask: %d\n", sees());
  signalfd(file, &mask, 0);
  printf("with the old one: %d\n", sees());
}

/* The second thread waits already for a signal that the mask doesn't have yet. */
static int volatile is_by_poll;
static int waits_and_takes(void) {
  tell(done[1], 'r');
  if (is_by_poll) ready(file, POLLIN, -1);
  return took();
}
static void mask_wakes(void) {
  const sigset_t mask = set_of(SIGUSR1), other = set_of(SIGUSR2);
  alarm(PATIENCE_MS / 1000);
  for (is_by_poll = 0; is_by_poll < 2; is_by_poll++) {
    file = sure(signalfd(-1, &other, 0), "signalfd");
    send_to(getpid(), SIGUSR1);
    work = waits_and_takes;
    tell(go[1], 'g');
    hear(done[0]);
    rest(AT_REST_MS);
    sure(signalfd(file, &mask, 0), "signalfd");
    hear(done[0]);
    printf("%s: %d\n", is_by_poll ? "poll" : "read", result == SIGUSR1);
  }
}

static int events, inner;
static int wait_events(void) {
  struct epoll_event event;
  return epoll_wait(events, &event, 1, SHORT_MS);
}
static void once(void) {
  const sigset_t mask = set_of(SIGUSR1);
  file = new_file(&mask);
  events = sure(epoll_create1(0), "epoll_create1");
  struct epoll_event event = {.events = EPOLLIN | EPOLLONESHOT};
  sure(epoll_ctl(events, EPOLL_CTL_ADD, file, &event), "epoll_ctl");
  printf("nothing: %d\n", ask(wait_events));
  send_to(getpid(), SIGUSR1);
  printf("the second thread hears of it: %d\n", ask(wait_events));
  printf("nobody hears again: %d %d\n", wait_events(), ask(wait_events));
  epoll_ctl(events, EPOLL_CTL_MOD, file, &event);
  printf("after a MOD the first one hears: %d\n", wait_events());
  printf("it still waits: %d\n", took() == SIGUSR1);
}

/* The first thread waits already when the second one adds a file that is ready. */
static int how, what;
static void *add_late(void *none) {
  struct epoll_event event = {.events = EPOLLIN};
  rest(AT_REST_MS);
  epoll_ctl(events, how, what, &event);
  return NULL;
}
static void wait_for(const char *name) {
  pthread_t thread;
  struct epoll_event event;
  errno = pthread_create(&thread, NULL, add_late, NULL);
  if (errno != 0) give_up("pthread_create");
  printf("%s: %d\n", name, epoll_wait(events, &event, 1, PATIENCE_MS));
  pthread_join(thread, NULL);
}
static void added_late(void) {
  const sigset_t mask = set_of(SIGUSR1);
  struct epoll_event event = {.events = EPOLLIN}, none = {.events = 0};
  file = new_file(&mask);
  events = sure(epoll_create1(0), "epoll_create1");
  inner = sure(epoll_create1(0), "epoll_create1");
  send_to(getpid(), SIGUSR1);
  how = EPOLL_CTL_ADD;
  what = file;
  wait_for("added");
  epoll_ctl(events, EPOLL_CTL_MOD, file, &none);
  how = EPOLL_CTL_MOD;
  wait_for("changed");
  epoll_ctl(events, EPOLL_CTL_DEL, file, NULL);
  epoll_ctl(inner, EPOLL_CTL_ADD, file, &event);
  how = EPOLL_CTL_ADD;
  what = inner;
  wait_for("added with another epoll between");
}

/* An epoll watches the first of many files. New masks of the others change nothing for it, and it changes none of them. */
enum { FILES = 8 };
static int files[FILES];
static int wait_for_first(void) {
  struct epoll_event event;
  tell(done[1], 'r');
  return epoll_wait(events, &event, 1, -1);
}
static int see_their_own(void) {
  static const int signals[] = {SIGUSR1, SIGUSR2};
  int right = 0;
  for (int at = 1; at < FILES; at++) {
    struct signalfd_siginfo info;
    const int signal = signals[at % 2], other = signals[(at + 1) % 2];
    file = files[at];
    send_to(getpid(), other);
    int is_right = !sees();
    send_to(getpid(), signal);
    is_right &= sees() && read(file, &info, sizeof info) == sizeof info && (int)info.ssi_signo == signal && !sees();
    const sigset_t left = set_of(other);
    sigtimedwait(&left, NULL, &(struct timespec){0});
    right += is_right;
  }
  return right;
}
static void neighbours(void) {
  const sigset_t masks[2] = {set_of(SIGUSR1), set_of(SIGUSR2)}, none = set_of(SIGHUP);
  struct epoll_event event = {.events = EPOLLIN};
  alarm(PATIENCE_MS / 1000);
  for (int at = 0; at < FILES; at++) files[at] = new_file(&none);
  events = sure(epoll_create1(0), "epoll_create1");
  sure(epoll_ctl(events, EPOLL_CTL_ADD, files[0], &event), "epoll_ctl");
  for (int at = 1; at < FILES; at++) sure(signalfd(files[at], &masks[at % 2], 0), "signalfd");
  printf("the others see their own signals: %d of %d\n", see_their_own(), FILES - 1);
  send_to(getpid(), SIGUSR1);
  work = wait_for_first;
  tell(go[1], 'g');
  hear(done[0]);
  rest(AT_REST_MS);
  sure(signalfd(files[0], &masks[0], 0), "signalfd");
  hear(done[0]);
  printf("a new mask of the first wakes whoever waits: %d\n", result);
}

/* A wait of the second thread that fails gives back the mask of that thread, not the one of the first. */
static int fail_there(void) {
  const sigset_t own = both_of(SIGUSR2, SIGUSR1), other = set_of(SIGHUP);
  struct epoll_event event;
  sigset_t left;
  pthread_sigmask(SIG_SETMASK, &own, NULL);
  int is_error = epoll_pwait(77, &event, 1, 0, &other) == -1 && errno == EBADF;
  is_error &= epoll_pwait(events, &event, 1, 0, &other) == 0;
  pthread_sigmask(SIG_BLOCK, NULL, &left);
  return is_error * 1000 + sigismember(&left, SIGUSR2) * 100 + sigismember(&left, SIGUSR1) * 10 + sigismember(&left, SIGHUP);
}
static void own_mask(void) {
  sigset_t mine = both_of(SIGUSR1, SIGTERM);
  events = sure(epoll_create1(0), "epoll_create1");
  pthread_sigmask(SIG_SETMASK, &mine, NULL);
  printf("the second thread: %d\n", ask(fail_there));
  pthread_sigmask(SIG_BLOCK, NULL, &mine);
  printf("the first one: SIGTERM %d, SIGUSR2 %d, SIGHUP %d\n", sigismember(&mine, SIGTERM), sigismember(&mine, SIGUSR2),
         sigismember(&mine, SIGHUP));
}

/* Both threads block the signal, and only the wait of the second one lets it in. */
static int volatile second_handled, first_handled;
static void note(int signal) {
  if (pthread_equal(pthread_self(), first_thread)) first_handled++;
  else second_handled++;
}
static int wait_open(void) {
  const sigset_t none = set_of(0);
  const struct timespec time = {PATIENCE_MS / 1000, 0};
  tell(done[1], 'r');
  return ppoll(NULL, 0, &time, &none) == -1 && errno == EINTR;
}
static void let_in(void) {
  handle(SIGUSR1, note, 0);
  for (int is_for_thread = 0; is_for_thread < 2; is_for_thread++) {
    first_handled = second_handled = 0;
    work = wait_open;
    tell(go[1], 'g');
    hear(done[0]);
    rest(AT_REST_MS);
    if (is_for_thread) pthread_kill(second_thread, SIGUSR1);
    else send_to(getpid(), SIGUSR1);
    hear(done[0]);
    printf("for the %s: the wait ends %d, handled there %d, and here %d\n", is_for_thread ? "thread" : "process", result,
           second_handled, first_handled);
  }
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"who-sees", who_sees}, {"new-masks", new_masks}, {"once", once}, {"added-late", added_late}, {"own-mask", own_mask},
      {"let-in", let_in}, {"mask-wakes", mask_wakes}, {"neighbours", neighbours},
  };
  begin();
  const sigset_t mask = both_of(SIGUSR1, SIGUSR2);
  pthread_sigmask(SIG_BLOCK, &mask, NULL);
  first_thread = pthread_self();
  sure(pipe(go), "pipe");
  sure(pipe(done), "pipe");
  errno = pthread_create(&second_thread, NULL, serve, NULL);
  if (errno != 0) give_up("pthread_create");
  int status = PLAY(scenes, args[1]);
  tell(go[1], 'e');
  pthread_join(second_thread, NULL);
  return status;
}
