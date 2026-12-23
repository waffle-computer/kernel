/* What happens to signals that come while a process is stopped, and what a stop and SIGCONT do to each other. */
#include "common.h"
#include <signal.h>

enum { ALIVE = 7 };
struct job {
  pid_t pid;
  int says, hold;
};
static volatile sig_atomic_t runs;
static void count(int signal) { runs++; }

/* A child in a group of its own, or in another's. It has done `prepare` when this returns, and does `work` in the end. */
static struct job start(pid_t group, void (*prepare)(void), void (*work)(int says, int hold)) {
  int says[2], hold[2];
  pipe(says);
  pipe(hold);
  pid_t pid = checked(fork());
  if (pid == 0) {
    close(says[0]);
    close(hold[1]);
    setpgid(0, group);
    if (prepare) prepare();
    tell(says[1], 'r');
    work(says[1], hold[0]);
    _exit(ALIVE);
  }
  close(says[1]);
  close(hold[0]);
  hear(says[0]);
  return (struct job){pid, says[0], hold[1]};
}
/* The end of `hold`, or a signal. */
static void waits(int says, int hold) { hear(hold); }
static const char *finish(struct job job) {
  close(job.hold);
  const char *news = news_of(job.pid);
  close(job.says);
  return news;
}
static void stop(struct job job) {
  send_to(job.pid, SIGSTOP);
  printf("%s, ", stop_of(job.pid));
}
/* It only looks, so the number stays ours. */
static int has_ended(pid_t pid) {
  siginfo_t info = {0};
  waitid(P_PID, pid, &info, WEXITED | WNOHANG | WNOWAIT);
  return info.si_pid == pid;
}

/* The same whichever comes first. */
static void lowest_ends_it(void) {
  const int orders[2][2] = {{SIGXCPU, SIGTERM}, {SIGTERM, SIGXCPU}};
  for (int order = 0; order < 2; order++) {
    struct job job = start(0, NULL, waits);
    stop(job);
    send_to(job.pid, orders[order][0]);
    send_to(job.pid, orders[order][1]);
    rest(20);
    printf("it ends while it is stopped: %d, ", has_ended(job.pid));
    send_to(job.pid, SIGCONT);
    puts(finish(job));
  }
}
static void faults_go_first(void) {
  const int faults[] = {SIGILL, SIGTRAP, SIGBUS, SIGFPE, SIGSEGV, SIGSYS};
  for (int at = 0; at < 6; at++) {
    struct job job = start(0, NULL, waits);
    stop(job);
    send_to(job.pid, SIGHUP);
    send_to(job.pid, faults[at]);
    send_to(job.pid, SIGCONT);
    puts(finish(job));
  }
}
static void block_all(void) {
  sigset_t set;
  sigfillset(&set);
  sigprocmask(SIG_SETMASK, &set, NULL);
}
/* Nor does SIGSTOP, for a process that blocks everything. */
static void kill_does_not_wait(void (*prepare)(void)) {
  struct job job = start(0, prepare, waits);
  stop(job);
  send_to(job.pid, SIGUSR2);
  send_to(job.pid, SIGKILL);
  puts(news_of(job.pid));
  close(job.hold);
  close(job.says);
}

static void block_term(void) {
  sigset_t set = set_of(SIGTERM);
  sigprocmask(SIG_BLOCK, &set, NULL);
}
static void unblock_term(int says, int hold) {
  hear(hold);
  tell(says, is_pending(SIGTERM) ? 'p' : 'n');
  sigset_t set = set_of(SIGTERM);
  sigprocmask(SIG_UNBLOCK, &set, NULL);
}
static void each_has_its_own_mask(void) {
  struct job one = start(0, NULL, waits);
  struct job other = start(one.pid, block_term, unblock_term);
  send_to_group(one.pid, SIGSTOP);
  printf("%s, ", stop_of(one.pid));
  printf("%s, ", stop_of(other.pid));
  send_to_group(one.pid, SIGTERM);
  send_to_group(one.pid, SIGCONT);
  printf("%s, ", news_of(one.pid));
  printf("the other %s, ", continued(other.pid));
  tell(other.hold, 'g');
  printf("%c, ", hear(other.says));
  puts(finish(other));
  close(one.hold);
  close(one.says);
}

/* What is pending in the program itself, where nothing stops because all is blocked. */
static void they_drop_each_other(void) {
  pid_t child = checked(fork());
  if (child != 0) {
    news_of(child);
    return;
  }
  sigset_t set = both_of(SIGCONT, SIGTSTP);
  sigaddset(&set, SIGTTIN);
  sigaddset(&set, SIGUSR1);
  sigprocmask(SIG_BLOCK, &set, NULL);
  kill(getpid(), SIGUSR1);
  const int sent[] = {SIGCONT, SIGTSTP, SIGTTIN, SIGCONT};
  for (int at = 0; at < 4; at++) {
    kill(getpid(), sent[at]);
    printf("after %d: CONT %d, TSTP %d, TTIN %d, USR1 %d\n", sent[at], is_pending(SIGCONT), is_pending(SIGTSTP),
           is_pending(SIGTTIN), is_pending(SIGUSR1));
  }
  _exit(0);
}

static void block_two(void) {
  sigset_t set = both_of(SIGCONT, SIGCHLD);
  sigprocmask(SIG_BLOCK, &set, NULL);
  signal(SIGUSR1, SIG_IGN);
  signal(SIGUSR2, count);
}
static void tell_pending(int says, int hold) {
  hear(hold);
  const int asked[] = {SIGCONT, SIGCHLD, SIGTSTP, SIGTTOU, SIGUSR1, SIGUSR2, SIGWINCH};
  for (int at = 0; at < 7; at++) tell(says, is_pending(asked[at]) ? '1' : '0');
  tell(says, '0' + runs);
}
static void what_a_stopped_process_keeps(void) {
  struct job job = start(0, block_two, tell_pending);
  send_to(job.pid, SIGCONT);
  stop(job);
  const int sent[] = {SIGSTOP, SIGTSTP, SIGTTOU, SIGCHLD, SIGUSR2, SIGWINCH, SIGUSR1};
  for (int at = 0; at < 7; at++) send_to(job.pid, sent[at]);
  send_to(job.pid, SIGCONT);
  tell(job.hold, 'g');
  printf("pending CONT %c", hear(job.says));
  const char *const names[] = {"CHLD", "TSTP", "TTOU", "USR1", "USR2", "WINCH"};
  for (int at = 0; at < 6; at++) printf(", %s %c", names[at], hear(job.says));
  printf(", USR2 handled %c, ", hear(job.says));
  puts(finish(job));
}

static void leave(int signal) { _exit(5); }
static void leave_at_usr1(void) { signal(SIGUSR1, leave); }
static volatile uint64_t turns;
static int turns_line;
static void tell_turns(int signal) {
  uint64_t now = turns;
  write(turns_line, &now, sizeof now);
}
static void compute(int says, int hold) {
  for (;;) turns++;
}
static void compute_and_tell(int says, int hold) {
  turns_line = says;
  signal(SIGUSR1, tell_turns);
  tell(says, 'c');
  compute(says, hold);
}
static uint64_t turns_of(struct job job) {
  uint64_t now = 0;
  send_to(job.pid, SIGUSR1);
  read(job.says, &now, sizeof now);
  return now;
}
/*
 * The loop makes no turns while it is stopped. A try compares them with what it made before in half the time. When this
 * program doesn't run for a while the numbers say nothing, so there are several tries. A loop that goes on fails them all.
 */
static int holds_still(struct job job) {
  enum { TRIES = 10, RUNS_MS = 50, STOPS_MS = 200 };
  for (int at = 0; at < TRIES; at++) {
    uint64_t first = turns_of(job);
    rest(RUNS_MS);
    uint64_t before = turns_of(job);
    send_to(job.pid, SIGSTOP);
    stop_of(job.pid);
    rest(STOPS_MS);
    send_to(job.pid, SIGCONT);
    continued(job.pid);
    if (turns_of(job) - before < before - first) return 1;
  }
  return 0;
}
static int goes_on(struct job job) {
  uint64_t before = turns_of(job);
  rest(20);
  return turns_of(job) > before;
}
/* Its handler ends the program, but not before SIGCONT. */
static void no_handler_runs(void (*work)(int says, int hold)) {
  struct job job = start(0, leave_at_usr1, work);
  stop(job);
  send_to(job.pid, SIGUSR1);
  printf("ends while it is stopped: %d, ", comes(job.says, 100));
  send_to(job.pid, SIGCONT);
  puts(news_of(job.pid));
  close(job.hold);
  close(job.says);
}
static void a_loop_without_calls(void) {
  struct job job = start(0, NULL, compute_and_tell);
  hear(job.says);
  for (int round = 0; round < 2; round++) {
    printf("it holds still %d, ", holds_still(job));
    printf("it goes on %d, ", goes_on(job));
  }
  stop(job);
  send_to(job.pid, SIGCONT);
  printf("%s, ", continued(job.pid));
  stop(job);
  send_to(job.pid, SIGKILL);
  puts(finish(job));
}

int main(void) {
  begin();
  pid_t leader = checked(fork());
  if (leader != 0) {
    waitpid(leader, NULL, 0);
    return 0;
  }
  setsid();
  puts("the lowest signal ends it");
  lowest_ends_it();
  puts("a signal for a fault goes before SIGHUP");
  faults_go_first();
  puts("SIGKILL doesn't wait");
  kill_does_not_wait(NULL);
  kill_does_not_wait(block_all);
  puts("a group whose members have their own masks");
  each_has_its_own_mask();
  puts("a stop drops SIGCONT, and SIGCONT drops the stops");
  they_drop_each_other();
  puts("what a stopped process keeps");
  what_a_stopped_process_keeps();
  puts("no handler runs while it is stopped, in a wait and in a loop without calls");
  no_handler_runs(waits);
  no_handler_runs(compute);
  puts("a loop without calls");
  a_loop_without_calls();
  return 0;
}
