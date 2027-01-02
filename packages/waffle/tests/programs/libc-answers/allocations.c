/* Each thread hands its blocks to the next one to check and free. */
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { THREADS = 4, BLOCKS = 512 };
static unsigned char *blocks[THREADS][BLOCKS];
static pthread_barrier_t together;

static void *exchange(void *argument) {
  int me = *(int *)argument;
  pthread_barrier_wait(&together);
  for (int i = 0; i < BLOCKS; i++) {
    unsigned char *block = malloc(i + 1);
    if (!block) _Exit(1);
    blocks[me][i] = memset(block, me + i, i + 1);
  }
  pthread_barrier_wait(&together);
  int other = (me + 1) % THREADS;
  for (int i = 0; i < BLOCKS; i++) {
    unsigned char *block = blocks[other][i];
    for (int j = 0; j <= i; j++)
      if (block[j] != (unsigned char)(other + i)) _Exit(2);
    free(block);
  }
  return NULL;
}

int main(void) {
  pthread_t threads[THREADS];
  int ids[THREADS];
  if (pthread_barrier_init(&together, NULL, THREADS)) return 3;
  for (int i = 0; i < THREADS; i++) {
    ids[i] = i;
    if (pthread_create(&threads[i], NULL, exchange, &ids[i])) return 4;
  }
  for (int i = 0; i < THREADS; i++)
    if (pthread_join(threads[i], NULL)) return 5;
  pthread_barrier_destroy(&together);
  printf("checked and freed %d blocks\n", THREADS * BLOCKS);
  return 0;
}
