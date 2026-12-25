/* A program whose threads add to one number. With an argument it waits for the end of its input before it has any. */
#include <pthread.h>
#include <stdio.h>

#define THREADS 4
#define TIMES 1000

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static long sum;

static void *add(void *unused) {
  (void)unused;
  for (int i = 0; i < TIMES; i++) {
    pthread_mutex_lock(&lock);
    sum++;
    pthread_mutex_unlock(&lock);
  }
  return NULL;
}
int main(int count, char **arguments) {
  (void)arguments;
  while (count > 1 && getchar() != EOF) continue;
  pthread_t threads[THREADS];
  for (int i = 0; i < THREADS; i++)
    if (pthread_create(&threads[i], NULL, add, NULL) != 0) return 1;
  for (int i = 0; i < THREADS; i++) pthread_join(threads[i], NULL);
  printf("%ld\n", sum);
  return 0;
}
