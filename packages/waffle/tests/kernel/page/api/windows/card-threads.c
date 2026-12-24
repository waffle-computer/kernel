/* Like card.c with a second thread. "+STEP" is for that one, and "&STEP" too, but then the first goes on. "join" waits for it. */
#include "card-steps.h"
#include <pthread.h>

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
  if (pthread_create(&thread, NULL, second, NULL)) return 1;
  for (int i = 1; i < argc; i++) {
    const char *what = argv[i];
    if (!strcmp(what, "exec")) {
      argv[i] = argv[0];
      execv("/usr/bin/card", argv + i);
      return 1;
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
