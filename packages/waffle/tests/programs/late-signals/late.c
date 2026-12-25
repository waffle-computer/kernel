/*
 * A signal that has come for a thread runs its handler before the next call of that thread can hold it back. In each
 * scene the thread holds it back in another way, as soon as it knows that the signal is sent. Everybody else blocks it.
 */
#define _GNU_SOURCE
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/select.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

enum { ROUNDS = 200, PATIENCE_MS = 5000, STEP = 40 };
/*
 * Linux interrupts a thread on another processor a few microseconds after `kill` has returned, so there it gets these turns
 * of a loop. In a browser nothing interrupts a thread. There the turns would only give it time to look for signals by
 * itself, and no scene would show what the call does.
 */
#ifdef __linux__
enum { MOMENT = 200000 };
#else
enum { MOMENT = 0 };
#endif
static atomic_int is_ready, is_sent, runs;
static void on_signal(int signal) {
  (void)signal;
  runs++;
}
static void on_end(int signal) { (void)signal; }

static sigset_t set_of(int signal) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, signal);
  return set;
}
static void change(int how) {
  sigset_t set = set_of(SIGUSR1);
  pthread_sigmask(how, &set, NULL);
}
static void spin(int turns) {
  for (volatile int left = turns; left > 0; left--) continue;
}
static int becomes(atomic_int *value, int wanted) {
  for (int waited = 0; waited < PATIENCE_MS; waited++) {
    if (*value == wanted) return 1;
    usleep(1000);
  }
  return 0;
}

static void ends(void) {}
static void blocks(void) { change(SIG_BLOCK); }
static void blocks_all(void) {
  sigset_t set;
  sigfillset(&set);
  pthread_sigmask(SIG_SETMASK, &set, NULL);
}
static void ignores(void) { signal(SIGUSR1, SIG_IGN); }
/* Only SIGUSR2 ends these waits. */
static sigset_t all_but_the_end(void) {
  sigset_t set;
  sigfillset(&set);
  sigdelset(&set, SIGUSR2);
  return set;
}
static void suspends(void) {
  sigset_t set = all_but_the_end();
  sigsuspend(&set);
}
static void polls(void) {
  sigset_t set = all_but_the_end();
  ppoll(NULL, 0, NULL, &set);
}
static void selects(void) {
  sigset_t set = all_but_the_end();
  pselect(0, NULL, NULL, NULL, NULL, &set);
}
static void waits_for_events(void) {
  sigset_t set = all_but_the_end();
  struct epoll_event event;
  int events = epoll_create1(0);
  epoll_pwait(events, &event, 1, -1, &set);
  close(events);
}

static const struct {
  const char *name;
  void (*hold)(void);
  int is_wait;
} ways[] = {
    {"ends", ends, 0},         {"blocks", blocks, 0}, {"blocks-all", blocks_all, 0}, {"ignores", ignores, 0},
    {"suspends", suspends, 1}, {"polls", polls, 1},   {"selects", selects, 1},       {"waits-for-events", waits_for_events, 1},
};
static void *take(void *hold) {
  change(SIG_UNBLOCK);
  is_ready = 1;
  while (!is_sent) continue;
  spin(MOMENT);
  ((void (*)(void))(intptr_t)hold)();
  return NULL;
}
static int is_late(void (*hold)(void), int is_wait) {
  pthread_t thread;
  is_ready = is_sent = runs = 0;
  signal(SIGUSR1, on_signal);
  pthread_create(&thread, NULL, take, (void *)(intptr_t)hold);
  while (!is_ready) sched_yield();
  kill(getpid(), SIGUSR1);
  is_sent = 1;
  int in_time = !is_wait || becomes(&runs, 1);
  if (is_wait) pthread_kill(thread, SIGUSR2);
  pthread_join(thread, NULL);
  int late = !in_time || !runs;
  change(SIG_UNBLOCK);
  change(SIG_BLOCK);
  return late;
}
static int hold(const char *name) {
  size_t at = 0;
  while (at < sizeof ways / sizeof *ways && strcmp(ways[at].name, name) != 0) at++;
  if (at == sizeof ways / sizeof *ways) return 2;
  int late = 0;
  for (int round = 0; round < ROUNDS && !(late && ways[at].is_wait); round++) late += is_late(ways[at].hold, ways[at].is_wait);
  printf("late %d\n", late);
  return 0;
}

/* The handler makes a call like the one that it runs before. Each of the two has an event of its own. */
enum { OUTER = 1, INNER = 77 };
static int inner, inner_event;
static void on_events(int signal) {
  sigset_t set = all_but_the_end();
  struct epoll_event event = {.data.fd = 0};
  epoll_pwait(inner, &event, 1, PATIENCE_MS, &set);
  inner_event = event.data.fd;
  on_signal(signal);
}
static int with_event(int number) {
  int ends_of[2], events = epoll_create1(0);
  struct epoll_event event = {.events = EPOLLIN, .data.fd = number};
  pipe(ends_of);
  write(ends_of[1], "a", 1);
  epoll_ctl(events, EPOLL_CTL_ADD, ends_of[0], &event);
  return events;
}
static void *sends(void *unused) {
  (void)unused;
  while (!is_ready) continue;
  kill(getpid(), SIGUSR1);
  is_sent = 1;
  return NULL;
}
static int events_inside(void) {
  int wrong = 0, outer = with_event(OUTER);
  sigset_t set = all_but_the_end();
  inner = with_event(INNER);
  signal(SIGUSR1, on_events);
  for (int round = 0; round < ROUNDS; round++) {
    pthread_t thread;
    struct epoll_event event = {.data.fd = 0};
    is_ready = is_sent = runs = inner_event = 0;
    pthread_create(&thread, NULL, sends, NULL);
    change(SIG_UNBLOCK);
    is_ready = 1;
    while (!is_sent) continue;
    spin(MOMENT);
    int found = epoll_pwait(outer, &event, 1, PATIENCE_MS, &set);
    wrong += found != 1 || event.data.fd != OUTER || inner_event != INNER || runs != 1;
    change(SIG_BLOCK);
    pthread_join(thread, NULL);
  }
  printf("wrong %d\n", wrong);
  return 0;
}

/*
 * `blocks` once more, with a stop for the process while the thread computes. The thread's next call has to find the stop. A
 * program looks for signals in its loops too, so here is none.
 */
#define TEN(x) x x x x x x x x x x
static volatile uint64_t number = 3;
static __attribute__((noinline)) void work(void) {
  uint64_t value = number, divisor = number;
  TEN(TEN(TEN(value = (value ^ 0x9e3779b97f4a7c15u) / divisor + 1;)))
  number = value | 1;
}
/*
 * On a busy computer the stop may come when the thread has made its call already. Nobody can see that afterwards: the call may
 * be over, and the thread stopped on its way out. So a round counts only when the stop was there before the call began. The
 * thread notes when it begins to compute. It makes `STEPS` divisions, each with the result of the one before, and no
 * processor needs less than a nanosecond for one. Its parent notes when it has sent everything.
 */
enum { WORKS = 3000, STEPS = WORKS * 1000, LEAST_US = STEPS / 1000, STOPS = 30, MOST_STOPS = 1000 };
enum { FROM_PARENT = 10, TO_PARENT = 11 };
struct sent {
  int64_t from, to;
};
static int64_t began;
static int64_t now_us(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (int64_t)now.tv_sec * 1000000 + now.tv_nsec / 1000;
}
static void *computes(void *unused) {
  (void)unused;
  change(SIG_UNBLOCK);
  write(TO_PARENT, "a", 1);
  began = now_us();
  TEN(TEN(TEN(work(); work(); work();)))
  change(SIG_BLOCK);
  return NULL;
}
static int is_stopped(void) {
  int late = 0, counted = 0, round = 0;
  signal(SIGUSR1, on_signal);
  for (; round < MOST_STOPS && counted < STOPS; round++) {
    pthread_t thread;
    struct sent sent;
    runs = 0;
    pthread_create(&thread, NULL, computes, NULL);
    pthread_join(thread, NULL);
    if (read(FROM_PARENT, &sent, sizeof sent) != sizeof sent) return 3;
    int is_late = !runs;
    change(SIG_UNBLOCK);
    change(SIG_BLOCK);
    if (sent.from < began || sent.to > began + LEAST_US) continue;
    counted++;
    late += is_late;
  }
  if (counted < STOPS) printf("only %d of %d rounds count\n", counted, round);
  printf("late %d\n", late);
  return 0;
}
/*
 * Looks again and again and never waits. In a browser a new thread may get the Worker of a program that waits, and this one
 * could send nothing while the thread computes there.
 */
static int has_begun(int from_child) {
  struct pollfd child = {.fd = from_child, .events = POLLIN};
  char byte;
  while (poll(&child, 1, 0) == 0) continue;
  return read(from_child, &byte, 1) == 1;
}
/* Sends a signal and a stop in each round, one before the other, and lets the other process go on once all of it stands still. */
static int stops(char *name, int is_stop_first) {
  extern char **environ;
  char *words[] = {name, "is-stopped", NULL};
  int to_child[2], from_child[2], status;
  pid_t child;
  pipe(to_child);
  pipe(from_child);
  dup2(to_child[0], FROM_PARENT);
  dup2(from_child[1], TO_PARENT);
  if (posix_spawnp(&child, name, NULL, NULL, words, environ) != 0) return 3;
  close(FROM_PARENT);
  close(TO_PARENT);
  close(from_child[1]);
  while (has_begun(from_child[0])) {
    struct sent sent = {.from = now_us()};
    if (!is_stop_first) kill(child, SIGUSR1);
    kill(child, SIGSTOP);
    sent.to = now_us();
    waitpid(child, &status, WUNTRACED);
    if (is_stop_first) kill(child, SIGUSR1);
    kill(child, SIGCONT);
    write(to_child[1], &sent, sizeof sent);
  }
  waitpid(child, &status, 0);
  return WEXITSTATUS(status);
}

/* The first thread ends, and the second one goes on. */
static void *looks(void *unused) {
  (void)unused;
  while (!is_ready) continue;
  kill(getpid(), SIGUSR1);
  is_sent = 1;
  int is_late = !becomes(&runs, 1);
  printf("late %d\n", is_late);
  exit(is_late);
}
static int first_ends(void) {
  pthread_t thread;
  signal(SIGUSR1, on_signal);
  pthread_create(&thread, NULL, looks, NULL);
  change(SIG_UNBLOCK);
  is_ready = 1;
  while (!is_sent) continue;
  spin(MOMENT);
  pthread_exit(NULL);
}

/* The signal has come, and then the program ends or another one takes its place. */
static void on_last(int signal) {
  (void)signal;
  write(STDOUT_FILENO, "handled\n", 8);
}
static int last(char *name, const char *way) {
  pthread_t thread;
  char *next[] = {name, "nothing", NULL};
  signal(SIGUSR1, on_last);
  pthread_create(&thread, NULL, sends, NULL);
  change(SIG_UNBLOCK);
  is_ready = 1;
  while (!is_sent) continue;
  spin(MOMENT);
  if (strcmp(way, "exits") == 0) _exit(0);
  if (strcmp(way, "becomes-another") == 0) execvp(name, next);
  return 0;
}

/*
 * Two threads let the signal through. One of them waits, and the other one, which would take it, ends or blocks it at
 * about the time when it comes. Then the one that waits has to take it.
 */
static int turns, is_blocked_only;
static void *leaves(void *unused) {
  (void)unused;
  is_ready = 1;
  spin(turns);
  if (is_blocked_only) change(SIG_BLOCK);
  return NULL;
}
static void *sleeps(void *end) {
  char byte;
  is_ready = 1;
  read((int)(intptr_t)end, &byte, 1);
  return NULL;
}
static int passes_on(int blocked_only) {
  int ends_of[2], round = 0, lost = 0;
  pthread_t sleeper, taker;
  is_blocked_only = blocked_only;
  struct sigaction action = {.sa_handler = on_signal, .sa_flags = SA_RESTART};
  sigaction(SIGUSR1, &action, NULL);
  change(SIG_UNBLOCK);
  pipe(ends_of);
  pthread_create(&sleeper, NULL, sleeps, (void *)(intptr_t)ends_of[0]);
  while (!is_ready) sched_yield();
  for (; round < ROUNDS && !lost; round++) {
    turns = round * STEP;
    is_ready = 0;
    change(SIG_UNBLOCK);
    pthread_create(&taker, NULL, leaves, NULL);
    change(SIG_BLOCK);
    while (!is_ready) continue;
    kill(getpid(), SIGUSR1);
    lost = !becomes(&runs, round + 1);
    pthread_join(taker, NULL);
  }
  printf("handled %d of %d\n", runs, round);
  close(ends_of[1]);
  pthread_join(sleeper, NULL);
  return 0;
}

int main(int count, char **words) {
  if (count != 2) return 2;
  if (strcmp(words[1], "nothing") == 0) return 0;
  if (strcmp(words[1], "first-ends") == 0) return first_ends();
  if (strcmp(words[1], "passes-on-at-end") == 0) return passes_on(0);
  if (strcmp(words[1], "passes-on") == 0) return passes_on(1);
  if (strcmp(words[1], "stops") == 0) return stops(words[0], 0);
  if (strcmp(words[1], "stops-first") == 0) return stops(words[0], 1);
  signal(SIGUSR2, on_end);
  sigset_t set = set_of(SIGUSR1);
  sigaddset(&set, SIGUSR2);
  pthread_sigmask(SIG_BLOCK, &set, NULL);
  if (strcmp(words[1], "events-inside") == 0) return events_inside();
  if (strcmp(words[1], "exits") == 0 || strcmp(words[1], "returns") == 0 || strcmp(words[1], "becomes-another") == 0)
    return last(words[0], words[1]);
  if (strcmp(words[1], "is-stopped") == 0) return is_stopped();
  return hold(words[1]);
}
