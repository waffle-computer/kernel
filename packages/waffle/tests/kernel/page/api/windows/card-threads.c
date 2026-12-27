/* Like card.c with a second thread. "+STEP" is for that one, and "&STEP" too, but then the first goes on. "join" waits for it.
   "leave" makes it end from a signal handler. "rounds N" goes on with this program N times while the second thread opens the card. */
#include "card-steps.h"
#include <pthread.h>
#include <signal.h>

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
/* What the second thread does now, or NULL when it has nothing to do. */
static const char *job;
static int32_t result;

static void *second(void *unused) {
  (void)unused;
  for (;;) {
    pthread_mutex_lock(&lock);
    while (!job) pthread_cond_wait(&changed, &lock);
    const char *what = job;
    pthread_mutex_unlock(&lock);
    int is_last = !strcmp(what, "end");
    int32_t answer = is_last ? 0 : step(what);
    pthread_mutex_lock(&lock);
    result = answer;
    job = NULL;
    pthread_cond_broadcast(&changed);
    pthread_mutex_unlock(&lock);
    if (is_last) return NULL;
  }
}
static void begin(const char *what) {
  pthread_mutex_lock(&lock);
  job = what;
  pthread_cond_broadcast(&changed);
  pthread_mutex_unlock(&lock);
}
static void leave(int signal) { (void)signal; pthread_exit(NULL); }
static int32_t made_to_leave(pthread_t thread) {
  struct sigaction action = {0};
  action.sa_handler = leave;
  sigaction(SIGUSR1, &action, NULL);
  int error = pthread_kill(thread, SIGUSR1);
  return error ? error : pthread_join(thread, NULL);
}

static volatile int reopened;
static void *reopening(void *unused) {
  uint32_t own;
  (void)unused;
  for (;;) {
    if (gpu_open(0, &own)) continue;
    gpu_close(own);
    __atomic_add_fetch(&reopened, 1, __ATOMIC_SEQ_CST);
  }
}
/* Each program finds the card free, whatever a thread of the last one was doing with it. */
static int rounds(int left) {
  char next[16];
  char *argv[] = {"card-threads", "rounds", next, NULL};
  pthread_t thread;
  int32_t status = open_card();
  if (status || left == 0) { printf("rounds %d, open %d\n", left, status); return 0; }
  if (gpu_close(connection) || pthread_create(&thread, NULL, reopening, NULL)) return 1;
  while (__atomic_load_n(&reopened, __ATOMIC_SEQ_CST) <= left % 3) usleep(100 * (left % 7));
  snprintf(next, sizeof(next), "%d", left - 1);
  execv("/usr/bin/card-threads", argv);
  return 1;
}
static int32_t finished(void) {
  pthread_mutex_lock(&lock);
  while (job) pthread_cond_wait(&changed, &lock);
  int32_t answer = result;
  pthread_mutex_unlock(&lock);
  return answer;
}
int main(int argc, char **argv) {
  pthread_t thread;
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (argc == 3 && !strcmp(argv[1], "rounds")) return rounds(atoi(argv[2]));
  if (pthread_create(&thread, NULL, second, NULL)) return 1;
  for (int i = 1; i < argc; i++) {
    const char *what = argv[i];
    if (!strcmp(what, "exec")) {
      argv[i] = argv[0];
      execv("/usr/bin/card", argv + i);
      return 1;
    }
    if (!strcmp(what, "leave")) {
      printf("leave %d\n", made_to_leave(thread));
      continue;
    }
    if (what[0] == '&') {
      begin(what + 1);
      continue;
    }
    if (what[0] == '+') begin(what + 1);
    int is_mine = what[0] != '+' && strcmp(what, "join");
    int32_t answer = is_mine ? step(what) : finished();
    if (!strcmp(what, "+end")) pthread_join(thread, NULL);
    printf("%s %d\n", what, answer);
  }
  return 0;
}
