// The launcher injects signals at reserve or publication for the ordered cases.
#include <pthread.h>

static char trace[5];
static size_t traced;
static sig_atomic_t hits_at_completion;
static const char parent_order[] = "BApq";
static const char child_order[] = "BAcd";

static void record_hook(char event) {
  check(traced < sizeof trace - 1, "repeated atfork hook");
  trace[traced++] = event;
  trace[traced] = '\0';
}

static void prepare_a(void) { record_hook('A'); }
static void prepare_b(void) { record_hook('B'); }
static void parent_a(void) {
  hits_at_completion = hits;
  record_hook('p');
}
static void parent_b(void) {
  record_hook('q');
  errno = EDOM; // A returning failure must restore the actual fork errno.
}
static void child_a(void) {
  hits_at_completion = hits;
  record_hook('c');
}
static void child_b(void) { record_hook('d'); }

static void register_hooks(void) {
  check(pthread_atfork(prepare_a, parent_a, child_a) == 0, "register first hook");
  check(pthread_atfork(prepare_b, parent_b, child_b) == 0, "register second hook");
}

static pid_t checked_hooks(void) {
  traced = 0;
  pid_t pid = start_child();
  check(strcmp(trace, pid ? parent_order : child_order) == 0, "atfork order");
  return pid;
}

static void successful_hooks(void) {
  pid_t pid = checked_hooks();
  if (!pid)
    _exit(0);
  expect_exit(pid, 0);
}

static void hooks(void) {
  register_hooks();
  successful_hooks();
}

static void check_released(int ends[2]) {
  check(close(ends[1]) == 0, "drop last parent writer");
  check(fcntl(ends[0], F_SETFL, O_NONBLOCK) == 0, "nonblocking rollback reader");
  expect_eof(ends[0]);
  check(close(ends[0]) == 0, "close rollback reader");
}

static void refused_fork(int expected) {
  // Leave both pipes untouched so staging can fail mapping the second pipe
  // after inheriting the first writer.
  int first[2], second[2];
  check(pipe(first) == 0 && pipe(second) == 0, "rollback pipes");
  pid_t pid = fork();
  check(pid == -1 && errno == expected, "fork refusal and errno");
  check(strcmp(trace, parent_order) == 0, "refusal hook order");
  check_released(first);
  check(write(second[1], "P", 1) == 1, "parent writer after rollback");
  expect_bytes(second[0], "P");
  check_released(second);
  no_children();
}

static void stopped_abort(void) {
  register_hooks();
  refused_fork(EAGAIN);
}

static void stale_ready(void) {
  stopped_abort();
  successful_hooks();
}

static void raise_in_callback(void) {
  check(hits == 0 && raise(SIGUSR1) == 0 && hits == 1,
        "SIGUSR1 not handled synchronously in callback");
}

static void callback_raise(void) {
  install_usr1(count_usr1);
  check(pthread_atfork(NULL, raise_in_callback, raise_in_callback) == 0,
        "register callback raise");
  pid_t pid = start_child();
  check(hits == 1, "callback did not run once");
  if (!pid)
    _exit(0);
  expect_exit(pid, 0);
}

static void restart(int deliverable) {
  install_usr1(count_usr1);
  register_hooks();
  if (!deliverable) {
    change_mask(SIG_BLOCK, SIGUSR1);
    check(raise(SIGUSR1) == 0, "block before reserve");
    expect_pending(SIGUSR1, 1);
  }
  pid_t pid = checked_hooks();
  check(hits_at_completion == deliverable && hits == deliverable,
        "signal did not precede the successful capture");
  expect_pending(SIGUSR1, !deliverable && pid != 0);
  if (!pid)
    _exit(0);
  change_mask(SIG_UNBLOCK, SIGUSR1);
  check(hits == 1, "pending signal did not dispatch exactly once");
  expect_exit(pid, 0);
}

static void blocked_restart(void) { restart(0); }

static sigjmp_buf resume_after_signal;

static void escape_fork(int signo) { siglongjmp(resume_after_signal, signo); }

static void atfork_escape(void) {
  install_usr1(escape_fork);
  register_hooks();
  // A SIGUSR1 queued during the first staging escapes in the parent, after
  // publication and unlock but before any completion hook can run.
  if (sigsetjmp(resume_after_signal, 1) == 0) {
    pid_t pid = checked_hooks();
    check(!pid, "missing pending handler at fork completion");
    _exit(27);
  }
  check(strcmp(trace, "BA") == 0, "escape outside completion boundary");
  int status;
  check(waitpid(-1, &status, 0) > 0 && WIFEXITED(status) && WEXITSTATUS(status) == 27,
        "reap child after escape");
  successful_hooks();
}

static void group_cut(int late) {
  install_usr1(count_usr1);
  register_hooks();
  pid_t group = getpid();
  check(setpgid(0, 0) == 0 && getpgrp() == group, "isolate process group");
  int done[2];
  check(pipe(done) == 0, "group checkpoint");
  pid_t pid = checked_hooks();
  check(getpgrp() == group, "inherited process group");
  int expected = late || pid != 0;
  check(hits_at_completion == expected, "group delivery before completion");
  if (!pid) {
    check(hits == expected && write(done[1], "C", 1) == 1, "child group count");
    _exit(0);
  }
  check(close(done[1]) == 0, "close checkpoint writer");
  expect_bytes(done[0], "C");
  expect_exit(pid, 0);
  check(hits == 1, "parent group count");
}
