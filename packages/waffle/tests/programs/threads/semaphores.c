/* Named semaphores: the count is in a file that every process sees, and one can be closed while a thread waits. */
#include "common.h"
#include <pthread.h>
#include <semaphore.h>
#include <signal.h>

static const char *const NAME = "/waffle-count", *const FILE_OF_IT = "/dev/shm/sem.waffle-count";
static sem_t *semaphore;
static atomic_int begins;

static sem_t *open_it(int count) {
  sem_t *opened = sem_open(NAME, O_CREAT, 0600, count);
  if (opened == SEM_FAILED) give_up("sem_open");
  return opened;
}
static const char *in_file(void) {
  uint32_t count = 0;
  int fd = must(open(FILE_OF_IT, O_RDONLY), "open");
  must(read(fd, &count, sizeof count), "read");
  close(fd);
  return answer(count);
}
static const char *value(void) {
  int count = -1;
  must(sem_getvalue(semaphore, &count), "sem_getvalue");
  return answer(count);
}
static void counts(void) {
  semaphore = open_it(3);
  printf("in its file: %s, ", in_file());
  must(sem_wait(semaphore), "sem_wait");
  printf("after a wait: %s\n", in_file());
  pid_t child = must(fork(), "fork");
  if (child == 0) {
    /* Opened again, it is the one that is there. */
    sem_t *again = open_it(9);
    must(sem_wait(again), "sem_wait");
    must(sem_wait(again), "sem_wait");
    printf("one more in another process: %s, ", answer(sem_trywait(again)));
    must(sem_post(again), "sem_post");
    printf("its own first one: %s, in the file: %s\n", value(), in_file());
    fflush(stdout);
    _exit(0);
  }
  puts(end_of(child));
  printf("the parent sees: %s, in the file: %s, ", value(), in_file());
  printf("unlink: %s, and it still works: %s\n", answer(sem_unlink(NAME)), answer(sem_trywait(semaphore)));
}
static void *waits(void *arg) {
  begins = 1;
  printf("the wait: %s\n", answer(sem_wait(semaphore)));
  return NULL;
}
static void closed(void) {
  semaphore = open_it(0);
  pthread_t thread = start(waits, NULL);
  until(&begins, 1);
  rest(AT_REST_MS);
  printf("close: %s\n", answer(sem_close(semaphore)));
  pthread_join(thread, NULL);
}

int main(int count, char **args) {
  begin();
  sem_unlink(NAME);
  if (strcmp(args[1], "counts") == 0) counts();
  if (strcmp(args[1], "closed") == 0) closed();
  sem_unlink(NAME);
  return 0;
}
