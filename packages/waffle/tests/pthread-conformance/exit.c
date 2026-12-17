#define _GNU_SOURCE
#include "fixture.h"
#include <limits.h>
#include <spawn.h>
#include <sys/wait.h>
#include <semaphore.h>
#include <signal.h>
#include <stdint.h>

enum { exit_value = 128, repeats = 8 };
static int token, order, passes;
static pthread_key_t key;
static void (*volatile quit)(void *) = pthread_exit;

static void *leave(void *value) {
  quit(value);
  say("unreachable tail\n");
  _exit(2);
}

static void returns(void) {
  void *values[] = {&token, NULL, (void *)(uintptr_t)exit_value};
  for (size_t i = 0; i < sizeof values / sizeof *values; ++i)
    REQUIRE(join(start(leave, values[i])) == values[i]);
  say("parent joined pointer, null and 128\n");
}

static void record(void *arg) { order = order * 10 + *(int *)arg; }

static void destroy(void *arg) {
  REQUIRE(order == 21 && arg == &token && pthread_getspecific(key) == NULL);
  ++passes;
  REQUIRE(pthread_setspecific(key, arg) == 0);
}

__attribute__((noinline)) static void inner(void) {
  int second = 2;
  pthread_cleanup_push(record, &second);
  pthread_exit(&token);
  pthread_cleanup_pop(0);
}

static void *nested(void *arg) {
  int first = 1;
  REQUIRE(pthread_setspecific(key, arg) == 0);
  pthread_cleanup_push(record, &first);
  inner();
  pthread_cleanup_pop(0);
  return NULL;
}

static void handlers(void) {
  REQUIRE(pthread_key_create(&key, destroy) == 0);
  REQUIRE(join(start(nested, &token)) == &token);
  REQUIRE(order == 21 && passes == PTHREAD_DESTRUCTOR_ITERATIONS);
  REQUIRE(pthread_key_delete(key) == 0);
  say("order %d passes %d\n", order, passes);
}

static sem_t ready, done;
static void completed(void *arg) { REQUIRE(sem_post(arg) == 0); }

static void *detaching(void *arg) {
  REQUIRE(sem_wait(&ready) == 0);
  pthread_cleanup_push(completed, &done);
  pthread_exit(arg);
  pthread_cleanup_pop(0);
  return NULL;
}

static void detach(const char *mode) {
  REQUIRE(!sem_init(&ready, 0, 0) && !sem_init(&done, 0, 0));
  pthread_attr_t attr;
  REQUIRE(!pthread_attr_init(&attr));
  if (!strcmp(mode, "pre"))
    REQUIRE(!pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED));
  pthread_t thread;
  REQUIRE(!pthread_create(&thread, &attr, detaching, &token));
  REQUIRE(!pthread_attr_destroy(&attr));
  if (!strcmp(mode, "before")) REQUIRE(!pthread_detach(thread));
  REQUIRE(!sem_post(&ready) && !sem_wait(&done));
  if (!strcmp(mode, "after")) {
    // Wait for removal from the live task list, beyond the final cleanup handler.
    char name[16];
    int rc;
    do { rc = pthread_getname_np(thread, name, sizeof name); } while (!rc);
    REQUIRE(rc == ESRCH || rc == ENOENT);
    REQUIRE(!pthread_detach(thread));
  }
  for (int i = 0; i < repeats; ++i) REQUIRE(join(start(leave, &token)) == &token);
  say("detach %s then %d joins\n", mode, repeats);
}

static pthread_t main_id;
static void finish(void) { say("atexit\n"); }
static void retired(void *arg) {
  REQUIRE(arg == &token);
  order = 1;
  say("main cleanup\n");
}

static void *survive(void *arg) {
  REQUIRE(join(main_id) == &token && order == 1);
  REQUIRE(join(start(leave, arg)) == arg);
  REQUIRE(!pthread_detach(pthread_self()));
  say("survivor\n");
  pthread_exit(arg);
}

static void main_exit(int alone) {
  REQUIRE(!atexit(finish));
  REQUIRE(fputs("flushed", stdout) >= 0);
  main_id = pthread_self();
  if (!alone) start(survive, &token);
  pthread_cleanup_push(retired, &token);
  pthread_exit(&token);
  pthread_cleanup_pop(0);
}

static int release_fd;
static void forbidden(int sig) { _exit(sig); }

static void *parked(void *arg) {
  REQUIRE(join(main_id) == &token);
  REQUIRE(!kill(getpid(), SIGSTOP));
  char c;
  REQUIRE(read(release_fd, &c, 1) == 1 && c == 'x');
  say("resumed\n");
  return arg;
}

static void control(char *program, int terminate) {
  int gate[2], status;
  REQUIRE(!pipe(gate));
  char descriptor[16];
  snprintf(descriptor, sizeof descriptor, "%d", gate[0]);
  char *args[] = {program, "park", descriptor, NULL};
  char *env[] = {NULL};
  pid_t child;
  REQUIRE(!posix_spawn(&child, program, NULL, NULL, args, env));
  REQUIRE(waitpid(child, &status, WUNTRACED) == child);
  REQUIRE(WIFSTOPPED(status) && WSTOPSIG(status) == SIGSTOP);
  say("parked\n");
#ifdef __wasi__
  // Only the original main image can dispatch this handler. It has retired.
  REQUIRE(!kill(child, SIGUSR1));
#endif
  if (terminate) {
    REQUIRE(!kill(child, SIGKILL));
    REQUIRE(waitpid(child, &status, 0) == child);
    REQUIRE(WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL);
    return;
  }
  REQUIRE(!kill(child, SIGCONT));
  REQUIRE(waitpid(child, &status, WCONTINUED) == child && WIFCONTINUED(status));
  REQUIRE(write(gate[1], "x", 1) == 1);
  REQUIRE(waitpid(child, &status, 0) == child);
  REQUIRE(WIFEXITED(status) && WEXITSTATUS(status) == 0);
}

static sem_t leaving, never;

static sigset_t term(void) {
  sigset_t set;
  REQUIRE(!sigemptyset(&set) && !sigaddset(&set, SIGTERM));
  return set;
}

static void *sends_term(void *arg) {
  sigset_t set = term();
  REQUIRE(!pthread_sigmask(SIG_UNBLOCK, &set, NULL));
  while (sem_wait(&leaving)) REQUIRE(errno == EINTR);
  REQUIRE(!kill(getpid(), SIGTERM));
  for (;;) sem_wait(&never);
  return arg;
}

// Main blocks SIGTERM and leaves; the worker does not block it, so its default
// ends the process.
static void default_child(void) {
  sigset_t set = term();
  REQUIRE(!pthread_sigmask(SIG_BLOCK, &set, NULL));
  REQUIRE(!sem_init(&leaving, 0, 0) && !sem_init(&never, 0, 0));
  start(sends_term, &token);
  REQUIRE(!sem_post(&leaving));
  pthread_exit(NULL);
}

static void default_acts(char *program) {
  char *args[] = {program, "default-child", NULL};
  char *env[] = {NULL};
  pid_t child;
  int status;
  REQUIRE(!posix_spawn(&child, program, NULL, NULL, args, env));
  REQUIRE(waitpid(child, &status, 0) == child && WIFSIGNALED(status));
  say("child ended by signal %d\n", WTERMSIG(status));
}

#ifdef __wasi__
static void recursive(void *arg) {
  say("recursive\n");
  pthread_exit(arg);
}

static void *reenter(void *arg) {
  pthread_cleanup_push(recursive, arg);
  pthread_exit(NULL);
  pthread_cleanup_pop(0);
  return NULL;
}

#endif

int main(int argc, char **argv) {
  REQUIRE(argc >= 2);
  if (!strcmp(argv[1], "park")) {
    REQUIRE(argc == 3 && signal(SIGUSR1, forbidden) != SIG_ERR);
    main_id = pthread_self();
    release_fd = atoi(argv[2]);
    start(parked, &token);
    pthread_exit(&token);
  }
  const char *mode = argv[1];
  if (!strcmp(mode, "default-child")) default_child();
  if (!strcmp(mode, "default")) default_acts(argv[0]);
  else if (!strcmp(mode, "values")) returns();
  else if (!strcmp(mode, "handlers")) handlers();
  else if (!strcmp(mode, "pre") || !strcmp(mode, "before") || !strcmp(mode, "after")) detach(mode);
  else if (!strcmp(mode, "alone") || !strcmp(mode, "peer")) main_exit(!strcmp(mode, "alone"));
  else if (!strcmp(mode, "kill") || !strcmp(mode, "resume")) control(argv[0], !strcmp(mode, "kill"));
#ifdef __wasi__
  else if (!strcmp(mode, "recursive")) join(start(reenter, &token));
#endif
  return 0;
}
