/*
 * Which thread gets a signal of the process, and when the default action of one that is blocked happens. The first
 * argument is the scene, the others are signals.
 */
#include "threads.h"
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <sys/time.h>

static sigset_t chosen;
static int signals[4], amount;
static pthread_t main_thread;
static struct helper helper;

static void block(void) { pthread_sigmask(SIG_BLOCK, &chosen, NULL); }
static void unblock(void) { pthread_sigmask(SIG_UNBLOCK, &chosen, NULL); }
static void send_process(void) {
  for (int at = 0; at < amount; at++) kill(getpid(), signals[at]);
}
static void say_pending(const char *when) {
  printf("%s:", when);
  for (int at = 0; at < amount; at++) printf(" %d %s", signals[at], is_pending(signals[at]) ? "waits" : "doesn't wait");
  puts("");
}

static atomic_int runs, in_main, sender, detail, value;
static void record(int signal, siginfo_t *info, void *context) {
  if (pthread_equal(pthread_self(), main_thread)) in_main++;
  sender = info->si_pid;
  value = info->si_code == SI_QUEUE ? info->si_int : 0;
  detail = info->si_code == CLD_EXITED ? info->si_status : 0;
  runs++;
}
static void catch(int signal) {
  struct sigaction action = {.sa_sigaction = record, .sa_flags = SA_SIGINFO | SA_RESTART};
  sigemptyset(&action.sa_mask);
  sigaction(signal, &action, NULL);
}
/* A call, so that the thread has seen what was sent before it. `ask` shows that it is over. */
static void look(void) { usleep(500); }
static void say_runs(int wanted) {
  becomes(&runs, wanted);
  printf("handled %d, in the first thread %d\n", runs, in_main);
}

/* Both threads block them all, and the process has them all. */
static void all_wait(void) {
  block();
  begin_helper(&helper);
  send_process();
  say_pending("blocked by both");
}
static void main_lets_through(void) {
  all_wait();
  unblock();
}
static void thread_lets_through(void) {
  all_wait();
  ask(&helper, unblock);
}
static void sent_to_thread(void) {
  block();
  begin_helper(&helper);
  for (int at = 0; at < amount; at++) pthread_kill(helper.thread, signals[at]);
  say_pending("the first thread sees");
  ask(&helper, unblock);
}
/* The first signal is for the process, the second one for the thread. */
static void own_first(void) {
  block();
  kill(getpid(), signals[0]);
  pthread_kill(pthread_self(), signals[1]);
  say_pending("both sent");
  unblock();
}
/* The same beside a second thread, which blocks them too. */
static void own_first_of_two(void) {
  block();
  begin_helper(&helper);
  own_first();
}
/* Nobody looks after the group of a session's leader, so SIGTSTP can't stop it. */
static void alone(void) {
  setsid();
  thread_lets_through();
}
static void only_main_blocks(void) {
  begin_helper(&helper);
  block();
  send_process();
  /* A stop comes to this thread by way of the other one. */
  ask(&helper, look);
  say_pending("blocked by one of two");
}
/* The handler says itself when it runs. */
static void say_where(int signal) {
  puts(pthread_equal(pthread_self(), main_thread) ? "handled in the first thread" : "handled in the second thread");
  runs++;
}
/* The last signal has a handler. */
static void caught(void) {
  handle(signals[amount - 1], say_where, 0, SA_RESTART);
  thread_lets_through();
  becomes(&runs, 1);
}
/* For `watch -l`. */
static void held(void) {
  signal(SIGHUP, SIG_IGN);
  all_wait();
  ask(&helper, unblock);
  tell(3, 'x');
  _exit(0);
}
static void tell_line(int signal) {
  tell(3, 'h');
  _exit(0);
}
/* The first signal has a handler, so it shows itself that it is the one that acts. */
static void held_caught(void) {
  handle(signals[0], tell_line, 0, SA_RESTART);
  signal(SIGHUP, SIG_IGN);
  thread_lets_through();
  for (;;) pause();
}
static pid_t start_child(void) {
  extern char **environ;
  char *args[] = {"sh", "-c", "exit 3", NULL};
  pid_t child;
  started(posix_spawn(&child, "/bin/sh", NULL, NULL, args, environ));
  return child;
}
/* A child's end, and the helper is the only one that lets SIGCHLD through. */
static void of_a_child(void) {
  catch(SIGCHLD);
  begin_helper(&helper);
  sigset_t set = set_of(SIGCHLD);
  pthread_sigmask(SIG_BLOCK, &set, NULL);
  pid_t child = start_child();
  say_runs(1);
  printf("from the child %d, which exited with %d\n", sender == child, detail);
  waitpid(child, NULL, 0);
}

/* The first thread blocks them and the helper doesn't. What is sent to the first thread stays there. */
static void stays_with_main(void) {
  for (int at = 0; at < amount; at++) catch(signals[at]);
  begin_helper(&helper);
  block();
  for (int at = 0; at < amount; at++) {
    pthread_kill(main_thread, signals[at]);
    say_pending("sent to the first thread");
  }
  ask(&helper, look);
  printf("handled meanwhile %d\n", runs);
  unblock();
  say_runs(1);
}
/* The helper sends them, and its own wait for them gets nothing: they are the first thread's alone. */
static void send_to_main(void) {
  struct timespec soon = {0, 20 * MS_NS};
  for (int at = 0; at < amount; at++) pthread_kill(main_thread, signals[at]);
  int result = sigtimedwait(&chosen, NULL, &soon);
  if (result > 0) printf("the second thread takes %d\n", result);
  else printf("the second thread gets nothing: %s\n", error_name(errno));
}
static void second_sends(void) {
  for (int at = 0; at < amount; at++) catch(signals[at]);
  block();
  begin_helper(&helper);
  ask(&helper, send_to_main);
  say_pending("the first thread has");
  printf("handled meanwhile %d\n", runs);
  unblock();
  say_runs(1);
}
static void raise_all(void) {
  for (int at = 0; at < amount; at++) raise(signals[at]);
}
static void raised_by_main(void) {
  for (int at = 0; at < amount; at++) catch(signals[at]);
  begin_helper(&helper);
  block();
  raise_all();
  say_pending("raised by the first thread");
  ask(&helper, look);
  printf("handled meanwhile %d\n", runs);
  unblock();
  say_runs(amount);
}
static void raised_by_thread(void) {
  begin_helper(&helper);
  ask(&helper, raise_all);
}
/* An ignored signal goes as soon as one thread would take it. A handler that comes later never sees it. */
static void ignored(void) {
  if (signals[0] == SIGUSR1) signal(SIGUSR1, SIG_IGN);
  begin_helper(&helper);
  block();
  send_process();
  /* On Linux it goes when the helper has looked at it. */
  ask(&helper, look);
  say_pending("blocked by one of two");
  catch(signals[0]);
  unblock();
  look();
  ask(&helper, look);
  printf("handled %d\n", runs);
}
static void take_all(void) {
  struct timespec none = {0, 0};
  int first = sigtimedwait(&chosen, NULL, &none);
  int second = sigtimedwait(&chosen, NULL, &none);
  printf("the thread takes %d, then %s\n", first, second < 0 ? error_name(errno) : "another");
}
static void ignored_by_all(void) {
  signal(signals[0], SIG_IGN);
  all_wait();
  ask(&helper, take_all);
}
/* The stop of the process is dropped, and the one that the first thread sent itself stays. */
static void alone_with_own(void) {
  setsid();
  begin_helper(&helper);
  block();
  pthread_kill(main_thread, signals[0]);
  kill(getpid(), signals[0]);
  /* The helper drops it now, and must not find the handler. */
  ask(&helper, look);
  catch(signals[0]);
  ask(&helper, look);
  printf("handled meanwhile %d, ", runs);
  say_pending("in the first thread");
  unblock();
  say_runs(1);
}
/* Three helpers. The first one that would take the signal ends, then the second one does. */
static struct helper others[2];
static atomic_int takers[3];
static void count_taker(int signal) {
  for (int at = 0; at < 2; at++)
    if (pthread_equal(pthread_self(), others[at].thread)) takers[at]++;
  if (pthread_equal(pthread_self(), helper.thread)) takers[2]++;
  runs++;
}
static void next_takes_it(void) {
  signal(SIGUSR1, count_taker);
  sigaddset(&chosen, SIGUSR1);
  begin_helper(&others[0]);
  begin_helper(&others[1]);
  block();
  begin_helper(&helper);
  kill(getpid(), SIGUSR1);
  becomes(&runs, 1);
  end_helper(&others[0]);
  kill(getpid(), SIGUSR1);
  becomes(&runs, 2);
  end_helper(&others[1]);
  kill(getpid(), SIGUSR1);
  ask(&helper, look);
  printf("the first two took %d, the one that blocks it %d, pending %d\n", takers[0] + takers[1], takers[2],
         is_pending(SIGUSR1));
  ask(&helper, unblock);
  printf("then the last one took %d\n", takers[2]);
}
/*
 * The signal comes while a thread that lets it through ends, a little earlier or later each round. If it isn't handled
 * there, the helper has to take it.
 */
static atomic_int is_ending;
static void *ends_soon(void *arg) {
  is_ending = 1;
  for (volatile int turns = (int)(intptr_t)arg; turns > 0; turns--) continue;
  return NULL;
}
static void taker_ends(void) {
  enum { ROUNDS = 40, STEP = 200 };
  signal(SIGUSR1, count_taker);
  begin_helper(&helper);
  int lost = 0;
  for (int round = 0; round < ROUNDS && lost == 0; round++) {
    pthread_t thread;
    is_ending = 0;
    sigset_t set = set_of(SIGUSR1);
    pthread_create(&thread, NULL, ends_soon, (void *)(intptr_t)(round * STEP));
    pthread_sigmask(SIG_BLOCK, &set, NULL);
    while (!is_ending) continue;
    kill(getpid(), SIGUSR1);
    pthread_join(thread, NULL);
    lost = !becomes(&runs, round + 1);
    pthread_sigmask(SIG_UNBLOCK, &set, NULL);
  }
  printf("handled %d of %d\n", runs, ROUNDS);
}
/* The signal waits for the process before it has a handler, and its default would do nothing. */
static void late_handler(void) {
  all_wait();
  catch(signals[0]);
  ask(&helper, unblock);
  say_runs(1);
}
static void queued_for_another(void) {
  catch(SIGUSR1);
  begin_helper(&helper);
  sigset_t set = set_of(SIGUSR1);
  pthread_sigmask(SIG_BLOCK, &set, NULL);
  union sigval sent = {.sival_int = 42};
  sigqueue(getpid(), SIGUSR1, sent);
  say_runs(1);
  printf("its value is %d, its own %d, pending %d\n", value, sender == getpid(), is_pending(SIGUSR1));
}
static void of_a_timer(void) {
  catch(SIGALRM);
  begin_helper(&helper);
  sigset_t set = set_of(SIGALRM);
  pthread_sigmask(SIG_BLOCK, &set, NULL);
  struct itimerval soon = {.it_value = {0, 1000}};
  setitimer(ITIMER_REAL, &soon, NULL);
  say_runs(1);
}
/* `sigtimedwait` in the second thread. */
static void waits_in_thread(void) {
  struct timespec soon = {0, 20 * MS_NS}, long_time = {PATIENCE_MS / 1000, 0};
  siginfo_t info;
  int result = sigtimedwait(&chosen, NULL, &soon);
  printf("nothing comes: %s\n", result < 0 ? error_name(errno) : "a signal");
  start_child();
  result = sigwaitinfo(&chosen, &info);
  printf("%d, an exit %d, with %d\n", result, info.si_code == CLD_EXITED, info.si_status);
  atomic_store(&sender, 1);
  result = sigtimedwait(&chosen, NULL, &long_time);
  printf("a handler for another signal: %s, handled %d\n", result < 0 ? error_name(errno) : "a signal", runs > 0);
  atomic_store(&sender, 2);
}
static void send_often(void) {
  while (sender == 0) usleep(500);
  while (sender != 2) {
    pthread_kill(helper.thread, SIGUSR2);
    usleep(2000);
  }
}
static void waiting(void) {
  sigaddset(&chosen, SIGCHLD);
  signal(SIGUSR2, count_taker);
  block();
  begin_helper(&helper);
  helper.work = waits_in_thread;
  send_often();
  while (helper.work) usleep(500);
}
/* A wait takes the thread's own signal first, and then the one of the process, which has a lower number. */
static void take_both(void) {
  struct timespec soon = {0, 20 * MS_NS};
  for (int at = 0; at < 3; at++) {
    int result = sigtimedwait(&chosen, NULL, &soon);
    if (result > 0) printf("it takes %d\n", result);
    else printf("then %s\n", error_name(errno));
  }
}
static void own_wait(void) {
  block();
  begin_helper(&helper);
  kill(getpid(), signals[0]);
  pthread_kill(helper.thread, signals[1]);
  ask(&helper, take_both);
}
/* A wait in the second thread for what was sent to the first one alone. */
static void take_soon(void) {
  struct timespec soon = {0, 20 * MS_NS};
  int result = sigtimedwait(&chosen, NULL, &soon);
  if (result > 0) printf("it takes %d\n", result);
  else printf("nothing comes: %s\n", error_name(errno));
}
static void not_theirs(void) {
  for (int at = 0; at < amount; at++) catch(signals[at]);
  block();
  begin_helper(&helper);
  for (int at = 0; at < amount; at++) pthread_kill(main_thread, signals[at]);
  ask(&helper, take_soon);
  /* Then it has one of its own, with the same number. */
  pthread_kill(helper.thread, signals[0]);
  ask(&helper, take_soon);
  ask(&helper, take_soon);
  unblock();
  say_runs(amount);
}
/* Each one comes as the wait begins, a little earlier or later each round. Both threads block it. */
enum { WAITS = 100 };
static atomic_int begins, taken, is_over;
static void wait_often(void) {
  struct timespec patience = {PATIENCE_MS / 1000, 0};
  for (int round = 1; round <= WAITS; round++) {
    begins = round;
    time_t before = time(NULL);
    if (sigtimedwait(&chosen, NULL, &patience) != signals[0]) break;
    /* It found the signal only as its time was up: nothing had woken it. */
    if (time(NULL) - before > PATIENCE_MS / 2000) break;
    taken = round;
  }
  is_over = 1;
}
static void waits_often(void) {
  block();
  begin_helper(&helper);
  helper.work = wait_often;
  for (int round = 1; round <= WAITS && !is_over; round++) {
    while (begins < round && !is_over) continue;
    for (volatile int turns = round * 50; turns > 0; turns--) continue;
    kill(getpid(), signals[0]);
    while (taken < round && !is_over) usleep(100);
  }
  while (helper.work) usleep(500);
  printf("taken %d of %d\n", taken, WAITS);
}
/* Handlers and actions belong to the process, whichever thread sets them. */
static void set_handler(void) { catch(SIGUSR1); }
static void set_ignored(void) { signal(SIGUSR1, SIG_IGN); }
static void of_the_process(void) {
  begin_helper(&helper);
  ask(&helper, set_handler);
  raise(SIGUSR1);
  printf("the first thread uses the handler of the other: %d\n", in_main);
  ask(&helper, set_ignored);
  raise(SIGUSR1);
  printf("then it ignores it: %d\n", runs);
}
static void on_abort(int signal) { puts("the handler of SIGABRT returns"); }
static void thread_aborts(void) {
  signal(SIGABRT, on_abort);
  begin_helper(&helper);
  ask(&helper, abort);
}

static const struct {
  const char *name;
  void (*run)(void);
} scenes[] = {
    {"main", main_lets_through}, {"thread", thread_lets_through}, {"to-thread", sent_to_thread},
    {"own", own_first},          {"alone", alone},                {"one-blocks", only_main_blocks},
    {"caught", caught},          {"held", held},                  {"child", of_a_child},
    {"to-main", stays_with_main}, {"main-raises", raised_by_main}, {"thread-raises", raised_by_thread},
    {"ignored", ignored},        {"all-ignore", ignored_by_all},  {"alone-own", alone_with_own},
    {"next", next_takes_it},     {"timer", of_a_timer},           {"wait", waiting},
    {"actions", of_the_process}, {"abort", thread_aborts}, {"queued", queued_for_another},
    {"own-wait", own_wait},      {"held-caught", held_caught},   {"taker-ends", taker_ends},
    {"not-theirs", not_theirs},  {"wait-often", waits_often}, {"late-handler", late_handler},
    {"own-of-two", own_first_of_two}, {"second-sends", second_sends},
};

int main(int count, char **args) {
  begin();
  main_thread = pthread_self();
  sigemptyset(&chosen);
  for (int at = 2; at < count; at++) {
    signals[amount] = atoi(args[at]);
    sigaddset(&chosen, signals[amount++]);
  }
  for (size_t at = 0; at < sizeof scenes / sizeof *scenes; at++)
    if (strcmp(args[1], scenes[at].name) == 0) scenes[at].run();
  puts("it goes on");
  if (helper.thread) end_helper(&helper);
  return 0;
}
