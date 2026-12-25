/* A program whose threads write to a file until somebody ends it, each its own letter. */
#include <fcntl.h>
#include <pthread.h>
#include <unistd.h>

#define THREADS 4

static int file;

static void *tick(void *letter) {
  while (write(file, letter, 1) == 1) usleep(1000);
  return NULL;
}
int main(int argc, char **argv) {
  static char letters[] = "abcd";
  pthread_t threads[THREADS];
  if (argc != 2) return 2;
  file = open(argv[1], O_WRONLY | O_CREAT | O_APPEND, 0644);
  if (file < 0) return 1;
  for (int i = 0; i < THREADS; i++)
    if (pthread_create(&threads[i], NULL, tick, &letters[i]) != 0) return 1;
  for (int i = 0; i < THREADS; i++) pthread_join(threads[i], NULL);
  return 0;
}
