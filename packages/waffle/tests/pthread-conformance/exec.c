#define _GNU_SOURCE
#include "fixture.h"
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>

#ifdef __wasi__
// The pinned libc has no pthread_kill. Main's local ID is 1, and the worker, the first thread
// after it, has 2.
enum { main_thread = 1, worker_id = 2 };
__attribute__((import_module("runtime_proc"), import_name("thread_kill"))) int
thread_kill(int thread, int signal);
static int signal_worker(pthread_t worker, int signal) { return thread_kill(worker_id, signal); }
static int signal_main(int signal) { return thread_kill(main_thread, signal); }
#else
static int signal_worker(pthread_t worker, int signal) { return pthread_kill(worker, signal); }
static int signal_main(int signal) { return pthread_kill(pthread_self(), signal); }
#endif

// A secondary thread replaces the program. The new image starts with that thread's signal state.
static const struct { int signal; const char *name; } signals[] = {
  {SIGHUP, "HUP"}, {SIGUSR1, "USR1"}, {SIGUSR2, "USR2"}, {SIGTERM, "TERM"},
};
enum { signal_count = sizeof signals / sizeof *signals };

static char *program;
static pthread_t main_id;
static atomic_int sent;
static atomic_int raises;

static sigset_t set_of(int first, int second) {
  sigset_t set;
  REQUIRE(!sigemptyset(&set) && !sigaddset(&set, first) && !sigaddset(&set, second));
  return set;
}

static void set_mask(sigset_t set) { REQUIRE(!pthread_sigmask(SIG_SETMASK, &set, NULL)); }

static void block_all(void) {
  sigset_t set;
  REQUIRE(!sigfillset(&set));
  set_mask(set);
}

static void handled(int signal) { say("handled %d\n", signal == SIGUSR1 ? 1 : 2); }

static void replace_with(char *mode) {
  char *args[] = {program, mode, NULL};
  char *env[] = {NULL};
  execve(program, args, env);
  say("exec failed %d\n", errno);
  _exit(1);
}

static void replace(void) { replace_with("after"); }

static const char *action(int signal) {
  struct sigaction current;
  REQUIRE(!sigaction(signal, NULL, &current));
  if (current.sa_handler == SIG_IGN) return "ignored";
  return current.sa_handler == SIG_DFL ? "default" : "caught";
}

static void after(void) {
  sigset_t mask, pending, none;
  REQUIRE(!pthread_sigmask(SIG_BLOCK, NULL, &mask) && !sigpending(&pending));
  for (int i = 0; i < signal_count; ++i)
    say("%s: blocked %d pending %d %s\n", signals[i].name, sigismember(&mask, signals[i].signal),
        sigismember(&pending, signals[i].signal), action(signals[i].signal));
  REQUIRE(signal(SIGUSR1, handled) != SIG_ERR && signal(SIGUSR2, handled) != SIG_ERR);
  REQUIRE(!sigemptyset(&none));
  set_mask(none);
  say("unblocked\n");
}

static void *with_own_mask(void *arg) {
  set_mask(set_of(SIGUSR2, SIGTERM));
  replace();
  return arg;
}

static void *after_main(void *arg) {
  set_mask(set_of(SIGUSR2, SIGTERM));
  join(main_id);
  replace();
  return arg;
}

static void *with_pending(void *arg) {
  set_mask(set_of(SIGUSR1, SIGUSR2));
  REQUIRE(!kill(getpid(), SIGUSR1) && !signal_worker(pthread_self(), SIGUSR2));
  replace();
  return arg;
}

static void *with_handler_due(void *arg) {
  while (!atomic_load(&sent)) {}
  // Linux runs the handler as this call returns, whatever the timing of the send.
  getppid();
  replace();
  return arg;
}

static void *after_raises(void *rounds) {
  while (atomic_load(&raises) < *(int *)rounds) {}
  replace_with("clean");
  return rounds;
}

static void ignored_here(int signal) { (void)signal; }

// Main raises a caught signal without pause until its thread replaces the program. Whatever main
// raised is main's own, so the new program must not die from one whose handler had not run yet.
static void raise_until_replaced(int rounds) {
  REQUIRE(signal(SIGUSR1, ignored_here) != SIG_ERR);
  start(after_raises, &rounds);
  for (;;) {
    raise(SIGUSR1);
    atomic_fetch_add(&raises, 1);
  }
}

// Main raises without pause and exits if a raise fails, until its thread replaces the program.
// The exec stops main, so main must never see it as a failed raise or end the process instead.
// The signal is ignored, so one left over cannot end the new program.
static void exit_on_refused_raise(int rounds) {
  REQUIRE(signal(SIGUSR1, SIG_IGN) != SIG_ERR);
  start(after_raises, &rounds);
  for (;;) {
    if (raise(SIGUSR1)) _exit(3);
    atomic_fetch_add(&raises, 1);
  }
}

// One program may miss the moment, so run enough of them, with the exec after 1 to 6 raises.
enum { raced_programs = 24, most_rounds = 6 };

static void race_with_exec(char *mode) {
  char *env[] = {NULL};
  for (int i = 0; i < raced_programs; ++i) {
    char rounds[12];
    snprintf(rounds, sizeof rounds, "%d", 1 + i % most_rounds);
    char *args[] = {program, mode, rounds, NULL};
    pid_t pid;
    int status;
    REQUIRE(posix_spawn(&pid, program, NULL, NULL, args, env) == 0);
    REQUIRE(waitpid(pid, &status, 0) == pid);
    if (status) say("program %d: signal %d exit %d\n", i, WTERMSIG(status), WEXITSTATUS(status));
  }
  say("raced %d\n", raced_programs);
}

int main(int argc, char **argv) {
  REQUIRE(argc >= 2);
  program = argv[0];
  main_id = pthread_self();
  const char *mode = argv[1];
  if (!strcmp(mode, "after")) {
    after();
    return 0;
  }
  if (!strcmp(mode, "clean")) return 0;
  if (!strcmp(mode, "raised")) {
    race_with_exec("raising");
    return 0;
  }
  if (!strcmp(mode, "raising")) {
    REQUIRE(argc == 3);
    raise_until_replaced(atoi(argv[2]));
  }
  if (!strcmp(mode, "refused")) {
    race_with_exec("exit-on-refusal");
    return 0;
  }
  if (!strcmp(mode, "exit-on-refusal")) {
    REQUIRE(argc == 3);
    exit_on_refused_raise(atoi(argv[2]));
  } else if (!strcmp(mode, "mask")) {
    // The new program's mask is neither this one nor empty.
    set_mask(set_of(SIGHUP, SIGUSR1));
    start(with_own_mask, NULL);
  } else if (!strcmp(mode, "left")) {
    start(after_main, NULL);
    block_all();
    pthread_exit(NULL);
  } else if (!strcmp(mode, "pending")) {
    REQUIRE(signal(SIGUSR1, handled) != SIG_ERR);
    set_mask(set_of(SIGUSR1, SIGTERM));
    // Pending on main alone, so it ends with main. The worker leaves it unblocked.
    REQUIRE(!signal_main(SIGTERM));
    start(with_pending, NULL);
  } else if (!strcmp(mode, "actions")) {
    REQUIRE(signal(SIGHUP, handled) != SIG_ERR && signal(SIGTERM, SIG_IGN) != SIG_ERR);
    start(with_own_mask, NULL);
  } else if (!strcmp(mode, "due")) {
    REQUIRE(signal(SIGUSR1, handled) != SIG_ERR);
    REQUIRE(!signal_worker(start(with_handler_due, NULL), SIGUSR1));
    atomic_store(&sent, 1);
  }
  for (;;) pause();
}
