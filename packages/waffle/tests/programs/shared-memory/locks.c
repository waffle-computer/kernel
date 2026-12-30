/* Locks of the C library in memory that several processes have. */
#define _GNU_SOURCE
#define WAFFLE_SHARED_MAPPINGS
#include <pthread.h>
#include <semaphore.h>
#include <signal.h>
#include <sys/mman.h>
#include <time.h>

#include "other.h"
/* `fork(` stands here because the runner looks for it. */
#define PROCESSES 3
#define ADDS 2000
#define ITEMS 200

struct shared {
  pthread_mutex_t mutex;
  pthread_cond_t changed;
  sem_t full, empty;
  int sum;
  int has;
  int items;
};
static struct shared *shared_memory(int robust) {
  struct shared *all = (struct shared *)SHARED(memory_file(1), 1);
  pthread_mutexattr_t of_mutex;
  pthread_condattr_t of_condition;
  MUST(pthread_mutexattr_init(&of_mutex) == 0 && pthread_condattr_init(&of_condition) == 0);
  MUST(pthread_mutexattr_setpshared(&of_mutex, PTHREAD_PROCESS_SHARED) == 0);
  MUST(pthread_condattr_setpshared(&of_condition, PTHREAD_PROCESS_SHARED) == 0);
  if (robust) {
    int error = pthread_mutexattr_setrobust(&of_mutex, PTHREAD_MUTEX_ROBUST);
    if (error != 0) printf("no robust mutex: %s\n", error_name(error));
  }
  MUST(pthread_mutex_init(&all->mutex, &of_mutex) == 0);
  MUST(pthread_cond_init(&all->changed, &of_condition) == 0);
  MUST(sem_init(&all->full, 1, 0) == 0 && sem_init(&all->empty, 1, 1) == 0);
  return all;
}
static struct timespec in_ms(int ms) {
  struct timespec at;
  clock_gettime(CLOCK_REALTIME, &at);
  at.tv_nsec += ms % 1000 * 1000000L;
  at.tv_sec += ms / 1000 + at.tv_nsec / 1000000000L;
  at.tv_nsec %= 1000000000L;
  return at;
}

/* A mutex that knows its owner takes nobody else for it, also if both are the first thread of their process. */
static int holds(struct other me, void *with) {
  pthread_mutex_t *mutex = with;
  MUST(pthread_mutex_lock(mutex) == 0 && pthread_mutex_lock(mutex) == 0);
  tell(me.out);
  hear(me.in);
  MUST(pthread_mutex_unlock(mutex) == 0);
  tell(me.out);
  hear(me.in);
  return pthread_mutex_unlock(mutex);
}
static void recursive(void) {
  pthread_mutex_t *mutex = (pthread_mutex_t *)SHARED(memory_file(1), 1);
  pthread_mutexattr_t about;
  MUST(pthread_mutexattr_init(&about) == 0);
  MUST(pthread_mutexattr_setpshared(&about, PTHREAD_PROCESS_SHARED) == 0);
  MUST(pthread_mutexattr_settype(&about, PTHREAD_MUTEX_RECURSIVE) == 0);
  MUST(pthread_mutex_init(mutex, &about) == 0);
  struct other child = start(holds, mutex);
  hear(child.in);
  printf("while the other one has it twice: %s\n", error_name(pthread_mutex_trylock(mutex)));
  tell(child.out);
  hear(child.in);
  printf("once: %s\n", error_name(pthread_mutex_trylock(mutex)));
  printf("give back what the other one has: %s\n", error_name(pthread_mutex_unlock(mutex)));
  tell(child.out);
  printf("child: %s\n", ending(&child));
  printf("no more: %s\n", error_name(pthread_mutex_trylock(mutex)));
}

/* A plain sum, which only the lock keeps right. */
static int adds(struct other me, void *with) {
  struct shared *all = with;
  hear(me.in);
  for (int i = 0; i < ADDS; i++) {
    MUST(pthread_mutex_lock(&all->mutex) == 0);
    all->sum++;
    MUST(pthread_mutex_unlock(&all->mutex) == 0);
  }
  return 0;
}
static void mutex(void) {
  struct shared *all = shared_memory(0);
  struct other children[PROCESSES];
  for (int i = 0; i < PROCESSES; i++) children[i] = start(adds, all);
  for (int i = 0; i < PROCESSES; i++) tell(children[i].out);
  for (int i = 0; i < PROCESSES; i++) printf("child: %s\n", ending(&children[i]));
  printf("%d of %d\n", all->sum, PROCESSES * ADDS);
}

/* Items go from one process to another through one place, with two semaphores. */
static int takes(struct other me, void *with) {
  struct shared *all = with;
  int wrong = 0;
  (void)me;
  for (int i = 0; i < ITEMS; i++) {
    MUST(sem_wait(&all->full) == 0);
    wrong += all->has != i;
    MUST(sem_post(&all->empty) == 0);
  }
  return wrong != 0;
}
static void semaphore(void) {
  struct shared *all = shared_memory(0);
  struct other child = start(takes, all);
  for (int i = 0; i < ITEMS; i++) {
    MUST(sem_wait(&all->empty) == 0);
    all->has = i;
    MUST(sem_post(&all->full) == 0);
  }
  printf("child: %s\n", ending(&child));
  int full = -1, empty = -1;
  MUST(sem_getvalue(&all->full, &full) == 0 && sem_getvalue(&all->empty, &empty) == 0);
  printf("afterwards: %d, %d\n", full, empty);
}

static void limits(void) {
  struct shared *all = shared_memory(0);
  struct timespec at = in_ms(30);
  printf("a semaphore that nobody posts: %s\n", outcome(sem_timedwait(&all->full, &at) == 0));
  printf("without waiting: %s\n", outcome(sem_trywait(&all->full) == 0));
  MUST(pthread_mutex_lock(&all->mutex) == 0);
  at = in_ms(30);
  printf("a condition: %s\n",
         error_name(pthread_cond_timedwait(&all->changed, &all->mutex, &at)));
  MUST(pthread_mutex_unlock(&all->mutex) == 0);
}

/* Two processes wait for a condition, and one call wakes both. */
static int waits(struct other me, void *with) {
  struct shared *all = with;
  MUST(pthread_mutex_lock(&all->mutex) == 0);
  all->items++;
  /* From here on it can only be reached while it waits, because it has the lock until then. */
  tell(me.out);
  while (all->has == 0) MUST(pthread_cond_wait(&all->changed, &all->mutex) == 0);
  all->items--;
  MUST(pthread_mutex_unlock(&all->mutex) == 0);
  return 0;
}
static void condition(void) {
  struct shared *all = shared_memory(0);
  struct other two[2];
  for (int i = 0; i < 2; i++) {
    two[i] = start(waits, all);
    hear(two[i].in);
  }
  MUST(pthread_mutex_lock(&all->mutex) == 0);
  printf("waiting: %d\n", all->items);
  all->has = 1;
  MUST(pthread_cond_broadcast(&all->changed) == 0);
  MUST(pthread_mutex_unlock(&all->mutex) == 0);
  for (int i = 0; i < 2; i++) printf("child: %s\n", ending(&two[i]));
  printf("left: %d\n", all->items);
}

/* A process is ended while it has the lock, and another one is told. */
static int dies_with_lock(struct other me, void *with) {
  struct shared *all = with;
  MUST(pthread_mutex_lock(&all->mutex) == 0);
  all->has = 1;
  tell(me.out);
  hear(me.in);
  return 0;
}
static void robust(int waits_already) {
  struct shared *all = shared_memory(1);
  struct other child = start(dies_with_lock, all);
  hear(child.in);
  printf("while the other one has it: %s\n", error_name(pthread_mutex_trylock(&all->mutex)));
  if (!waits_already) {
    MUST(kill(child.pid, SIGKILL) == 0);
    printf("child: %s\n", ending(&child));
  } else {
    tell(child.out);
  }
  printf("the lock: %s\n", error_name(pthread_mutex_lock(&all->mutex)));
  printf("what it was about can be put right: %d, %s\n", all->has,
         error_name(pthread_mutex_consistent(&all->mutex)));
  MUST(pthread_mutex_unlock(&all->mutex) == 0);
  printf("and then it is a lock again: %s\n", error_name(pthread_mutex_lock(&all->mutex)));
  if (waits_already) printf("child: %s\n", ending(&child));
}
static void robust_killed(void) { robust(0); }
static void robust_exits(void) { robust(1); }

int main(int argc, char **argv) {
  static const struct scene scenes[] = {
      {"recursive", recursive}, {"mutex", mutex},         {"semaphore", semaphore},     {"limits", limits},
      {"condition", condition}, {"robust", robust_killed},    {"robust-exit", robust_exits},
  };
  return PLAY(scenes, argc, argv);
}
