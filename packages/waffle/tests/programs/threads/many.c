/* As many threads as a process may have: they wait together, get signals, and leave their places when the process ends or goes on. */
#include "common.h"
#include "futex.h"
#include <dirent.h>
#include <limits.h>
#include <pthread.h>
#include <signal.h>

extern char **environ;
static char SELF[] = "/tests/threads/many";
enum { MANY = 128, ROUNDS = 3, STATUS = 7, ROOM = 64 * KIB };
static pthread_t threads[MANY + 1];
static int running;
static atomic_int ready, handled;

/*
 * Every stack is from `malloc`. In WebKit before 327337@main a memory may not grow while other threads begin
 * (https://bugs.webkit.org/show_bug.cgi?id=330591), so it grows to what they need before that.
 */
static void make_room(void) {
  pthread_attr_t attr;
  size_t stack;
  pthread_attr_init(&attr);
  pthread_attr_getstacksize(&attr, &stack);
  pthread_attr_destroy(&attr);
#ifdef __wasm__
  static void *volatile heap;
  heap = malloc(MANY * (stack + ROOM));
  if (heap == NULL) give_up("malloc");
  free(heap);
#endif
}
/* Starts threads until there are `MANY`, or one more than that when `is_more`. Answers why it has stopped. */
static const char *fill_with(void *(*work)(void *), int is_more) {
  while (running < MANY + is_more) {
    int error = pthread_create(&threads[running], NULL, work, (void *)(intptr_t)running);
    if (error != 0) return error_name(error);
    running++;
  }
  return "no limit";
}
static void all_of(void *(*work)(void *)) {
  fill_with(work, 0);
  if (running != MANY) give_up("pthread_create");
}
static void join_all(void) {
  while (running > 0) pthread_join(threads[--running], NULL);
}

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER, all_here = PTHREAD_COND_INITIALIZER;
static int turn, arrived;
static void *waits_for_turns(void *arg) {
  pthread_mutex_lock(&lock);
  for (int seen = 0; seen < ROUNDS; seen++) {
    if (++arrived == MANY) pthread_cond_signal(&all_here);
    while (turn == seen) pthread_cond_wait(&changed, &lock);
  }
  pthread_mutex_unlock(&lock);
  return arg;
}
static int next_turn(void) {
  pthread_mutex_lock(&lock);
  while (arrived < MANY) pthread_cond_wait(&all_here, &lock);
  int waited = arrived;
  arrived = 0;
  turn++;
  pthread_cond_broadcast(&changed);
  pthread_mutex_unlock(&lock);
  return waited;
}
static void *waits_on_word(void *arg) {
  return wait_32(&narrow, 0, FOREVER) == WOKEN ? arg : NULL;
}
/* Some may not have begun to wait, so it wakes until it has woken all. The word stays, so none wakes by itself. */
static int wake_all(void) {
  int woken = 0;
  for (int64_t end = now_ms() + PATIENCE_MS; woken < MANY && now_ms() < end; rest(1)) woken += wake(&narrow, INT_MAX);
  return woken;
}
static int in_status(void) {
  FILE *status = fopen("/proc/self/status", "r");
  char line[256];
  int count = -1;
  while (status && fgets(line, sizeof line, status)) sscanf(line, "Threads: %d", &count);
  if (status) fclose(status);
  return count;
}
static int in_proc(void) {
  DIR *folder = opendir("/proc/self/task");
  if (folder == NULL) give_up("/proc/self/task");
  int count = 0;
  for (struct dirent *entry; (entry = readdir(folder)) != NULL;) count += entry->d_name[0] != '.';
  closedir(folder);
  return count;
}
static void waits(void) {
  all_of(waits_for_turns);
  int first = next_turn(), second = next_turn(), third = next_turn();
  printf("all wait and all go on: %d, %d, %d\n", first, second, third);
  join_all();
  all_of(waits_on_word);
  printf("threads in /proc: %d, in the status: %d\n", in_proc(), in_status());
  int woken = wake_all();
  join_all();
  printf("woken from one word: %d, and then nobody waits there: %d\n", woken, wake(&narrow, INT_MAX));
  /* On Linux one that was joined can still be there for a moment. */
  for (int at = 0; at < PATIENCE_MS && in_proc() > 1; at++) rest(1);
  printf("and when they have ended: %d, in the status: %d\n", in_proc(), in_status());
}

static int bytes[2];
static void *reads_one(void *arg) {
  char byte;
  ready++;
  if (read(bytes[0], &byte, 1) == 1) handled++;
  return arg;
}
/* One write is for all of them, and nobody writes again. */
static void reads(void) {
  char text[MANY] = {0};
  must(pipe(bytes), "pipe");
  all_of(reads_one);
  until(&ready, MANY);
  rest(100);
  printf("read before the write: %d\n", (int)handled);
  must(write(bytes[1], text, sizeof text), "write");
  join_all();
  printf("read after it: %d\n", (int)handled);
}

static void counts(int signal) { handled++; }
static void *pauses(void *arg) {
  for (ready++;;) pause();
  return arg;
}
static void *hears_once(void *arg) {
  sigset_t set, old;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  pthread_sigmask(SIG_BLOCK, &set, &old);
  ready++;
  sigsuspend(&old);
  return arg;
}
static void signals(void) {
  signal(SIGUSR1, counts);
  all_of(hears_once);
  until(&ready, MANY);
  for (int at = 0; at < MANY; at++) pthread_kill(threads[at], SIGUSR1);
  join_all();
  printf("each has run its handler once: %d\n", (int)handled);
  int line[2], status;
  must(pipe(line), "pipe");
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    ready = 0;
    all_of(pauses);
    until(&ready, MANY);
    tell(line[1], 'r');
    for (;;) pause();
  }
  close(line[1]);
  if (hear(line[0]) != 'r') give_up("the child");
  send_to(child, SIGSTOP);
  must(waitpid(child, &status, WUNTRACED), "waitpid");
  printf("%s, ", WIFSTOPPED(status) ? "stopped" : "not stopped");
  send_to(child, SIGCONT);
  must(waitpid(child, &status, WCONTINUED), "waitpid");
  printf("%s, ", WIFCONTINUED(status) ? "continued" : "not continued");
  send_to(child, SIGTERM);
  puts(end_of(child));
}

static void *exits(void *arg) {
  until(&ready, MANY - 1);
  _exit(STATUS);
  return arg;
}
static void *replaces(void *arg) {
  until(&ready, MANY - 1);
  execve(SELF, (char *[]){SELF, "exit", "exec", NULL}, environ);
  give_up("exec");
  return NULL;
}
/* The last of its threads ends all others. */
static void leave(void *(*last)(void *), const char *how) {
  while (running < MANY - 1) threads[running++] = start(pauses, NULL);
  if (how) printf("%s: %d threads, ", how, running + 1), fflush(stdout);
  start(last, NULL);
  for (;;) pause();
}
static void ends(void) {
  for (int round = 0; round < 2 * ROUNDS; round++) {
    int is_exec = round >= ROUNDS;
    pid_t child = must(fork(), "fork");
    if (child == 0) leave(is_exec ? replaces : exits, is_exec ? NULL : "exit");
    puts(end_of(child));
  }
}

/* Three programs that take what they get. */
struct filler {
  pid_t child;
  int down[2], up[2];
};
struct filled {
  int count;
  char why[16];
};
static struct filler start_filler(void) {
  struct filler made;
  must(pipe(made.down), "pipe");
  must(pipe(made.up), "pipe");
  made.child = must(fork(), "fork");
  if (made.child != 0) return made;
  close(made.down[1]);
  while (hear(made.down[0]) != 0) {
    struct filled filled = {0};
    snprintf(filled.why, sizeof filled.why, "%s", fill_with(pauses, 1));
    filled.count = running;
    must(write(made.up[1], &filled, sizeof filled), "write");
  }
  _exit(0);
}
static struct filled fill_one(struct filler *of) {
  struct filled filled = {0};
  tell(of->down[1], 'g');
  must(read(of->up[0], &filled, sizeof filled), "read");
  return filled;
}
static void full(void) {
  struct filler first = start_filler(), second = start_filler(), third = start_filler();
  struct filled filled = fill_one(&first);
  printf("the first: %d, then %s\n", filled.count, filled.why);
  filled = fill_one(&second);
  printf("the second: %d, then %s\n", filled.count, filled.why);
  filled = fill_one(&third);
  printf("the third: %s, then %s\n", filled.count > 0 && filled.count < MANY ? "some" : "none or all", filled.why);
  send_to(first.child, SIGKILL);
  end_of(first.child);
  filled = fill_one(&third);
  printf("one has ended, and the third has: %d, then %s\n", filled.count, filled.why);
  send_to(second.child, SIGKILL);
  send_to(third.child, SIGKILL);
  end_of(second.child);
  end_of(third.child);
}

int main(int count, char **args) {
  begin();
  make_room();
  const char *scene = args[1];
  if (strcmp(scene, "waits") == 0) waits();
  if (strcmp(scene, "reads") == 0) reads();
  if (strcmp(scene, "signals") == 0) signals();
  if (strcmp(scene, "ends") == 0) ends();
  if (strcmp(scene, "exit") == 0) leave(exits, args[2]);
  if (strcmp(scene, "full") == 0) full();
  return 0;
}
