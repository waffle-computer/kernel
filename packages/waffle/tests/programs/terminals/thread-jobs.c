/*
 * A thread of a job in the background holds SIGTTIN and SIGTTOU back. Its own calls are decided by its own mask, and the
 * signals that others of the process cause go to the thread that takes them, whenever that is.
 */
#include "common.h"
#include <pthread.h>
#include <stdatomic.h>

static pid_t copy(void) { return fork(); }

static atomic_int ttins, conts, goes_on, reading;
static void on_ttin(int signal) { ttins++; }
static void on_cont(int signal) { conts++; }
static pthread_t begun(void *(*work)(void *)) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, work, NULL) != 0) give_up("pthread_create");
  return thread;
}
static void hold_in_thread(int signal, int how) {
  sigset_t set = set_of(signal);
  pthread_sigmask(how, &set, NULL);
}

/* Its read fails, its write goes through, and no signal is sent. */
static void *deaf(void *none) {
  hold_in_thread(SIGTTIN, SIG_BLOCK);
  hold_in_thread(SIGTTOU, SIG_BLOCK);
  say(got(slave));
  say(put(slave, "x"));
  return NULL;
}
static void with_a_deaf_thread(void) {
  handle(SIGTTIN, on_ttin, 0);
  pthread_join(begun(deaf), NULL);
  say(ttins == 0 ? "no SIGTTIN" : "SIGTTIN");
  /* The first thread doesn't hold it back, so for its own read the signal comes. */
  say(got(slave));
  say(ttins == 1 ? "SIGTTIN" : "no SIGTTIN");
}
static void deaf_there(void) {
  local_modes(slave, TOSTOP, 0);
  struct job job = start(with_a_deaf_thread, OWN_GROUP);
  printf("the thread: read %s", said(job));
  printf(", write %s", said(job));
  printf(", %s\n", said(job));
  printf("the first thread: read %s", said(job));
  printf(", %s\n", said(job));
  puts(end_of(job));
}
static void deaf_thread(void) { in_session(deaf_there); }

/* The first thread writes in the background with TOSTOP. That a second one is deaf doesn't help it. */
static void *deaf_and_waits(void *none) {
  hold_in_thread(SIGTTOU, SIG_BLOCK);
  goes_on = 1;
  while (goes_on == 1) rest(1);
  return NULL;
}
static void writes_beside(void) {
  pthread_t thread = begun(deaf_and_waits);
  while (!goes_on) rest(1);
  say("writes");
  say(put(slave, "x"));
  goes_on = 2;
  pthread_join(thread, NULL);
}
static void stopped_there(void) {
  local_modes(slave, TOSTOP, 0);
  struct job job = start(writes_beside, OWN_GROUP);
  printf("%s, ", said(job));
  printf("%s\n", stop_of(job.pid));
  printf("so far %s\n", left_in(master));
  to_foreground(job.pid);
  send_to_group(job.pid, SIGCONT);
  printf("%s", said(job));
  printf(", %s", exactly(master, 1));
  printf(", %s\n", end_of(job));
}
static void stopped(void) { in_session(stopped_there); }

/* Both read. A handler that runs in one of them ends only the read of that one. */
static void *reads(void *none) {
  hold_in_thread(SIGCONT, SIG_UNBLOCK);
  reading = gettid();
  say(got(slave));
  return NULL;
}
static int other_end;
static void *reads_other(void *none) {
  reading = gettid();
  say(got(other_end));
  return NULL;
}
static pthread_t begun_to_read(void *(*work)(void *)) {
  reading = 0;
  pthread_t thread = begun(work);
  while (!reading) rest(1);
  char stat[64];
  snprintf(stat, sizeof stat, "/proc/self/task/%d/stat", (int)reading);
  until_asleep(stat);
  return thread;
}
static void two_reads(void) {
  open_pair();
  other_end = slave;
  int line[2];
  if (pipe(line) != 0) give_up("pipe");
  up = line[1];
  int other_master = master;
  open_pair();
  handle(SIGCONT, on_cont, 0);
  hold_in_thread(SIGCONT, SIG_BLOCK);
  pthread_t one = begun_to_read(reads), two = begun_to_read(reads_other);
  pthread_kill(one, SIGCONT);
  printf("the one that takes it: %s", line_within(line[0], PATIENCE_MS));
  printf(", handler %d\n", conts);
  printf("the other one says %s\n", line_within(line[0], QUIET_MS));
  put(other_master, "line\n");
  printf("then %s\n", line_within(line[0], PATIENCE_MS));
  pthread_join(one, NULL);
  pthread_join(two, NULL);
}

/* A stop holds every thread. After SIGCONT the read of the second one still waits, and gets the line. */
static void *reads_on(void *none) {
  say("reads");
  say(got(slave));
  return NULL;
}
static void has_a_reader(void) { pthread_join(begun(reads_on), NULL); }
static void parked_there(void) {
  struct job job = start_in_front(has_a_reader);
  until_in(job, "reads");
  rest(AT_REST_MS);
  send_to_group(job.pid, SIGSTOP);
  printf("%s\n", stop_of(job.pid));
  put(master, "line\n");
  printf("it says %s\n", murmur(job));
  send_to_group(job.pid, SIGCONT);
  printf("then %s\n", said(job));
  puts(end_of(job));
}
static void parked(void) { in_session(parked_there); }

/*
 * The second thread makes call after call that only the foreground may make. The first one is busy, and may take the signal for one
 * of them and handle it before the second one waits. No call may wait for ever then.
 */
enum { ROUNDS = 10000, BUSY_CALLS = 100, STUCK_MS = 5000 };
static atomic_int rounds;
static char way;
static void on_stop(int signal) {}
static void calls_once(const struct termios *modes) {
  char byte = 'x';
  if (way == 'r') read(slave, &byte, 1);
  if (way == 'w') write(slave, &byte, 1);
  if (way == 'c') tcsetattr(slave, TCSANOW, modes);
}
static void *goes_round(void *none) {
  struct termios modes;
  tcgetattr(slave, &modes);
  for (; rounds < ROUNDS; rounds++) calls_once(&modes);
  return NULL;
}
static void is_busy_beside(void) {
  handle(way == 'r' ? SIGTTIN : SIGTTOU, on_stop, 0);
  begun(goes_round);
  for (int seen = 0, since = now_ms(); rounds < ROUNDS && now_ms() - since < STUCK_MS;) {
    for (int at = 0; at < BUSY_CALLS; at++) getppid();
    if (rounds == seen) continue;
    seen = rounds;
    since = now_ms();
  }
  say(rounds == ROUNDS ? "each call ends" : "one never ends");
}
static void raced_there(void) {
  enum { ALL_MS = 60000 };
  local_modes(slave, TOSTOP, 0);
  for (const char *ways = "rwc"; *ways; ways++) {
    way = *ways;
    struct job job = start(is_busy_beside, OWN_GROUP);
    printf("%s: ", way == 'r' ? "reads" : way == 'w' ? "writes" : "changes");
    printf("%s, ", line_within(job.from, ALL_MS));
    puts(end_of(job));
  }
}
static void raced(void) { in_session(raced_there); }

int main(int count, char **args) {
  static const struct scene scenes[] = {{"deaf", deaf_thread}, {"stopped", stopped}, {"two-reads", two_reads}, {"parked", parked}, {"raced", raced}, {0}};
  return play(count, args, scenes);
}
