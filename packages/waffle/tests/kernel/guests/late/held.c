// Calls that wait for the disk while another thread gives their descriptor to another file. Usage: held FILE OTHER MS
// They go on with the file that they began with. Whoever runs this takes the disk away MS / 2 after the start.
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define PAGE 4096
// Each way has a page of its own that is not in memory, and changes or reads only the middle of it.
#define PAGE_OF(way) ((way) * 40 + 20)
#define MIDDLE 1000
#define LENGTH 3
#define TEXT "new"

static long by_write(int fd, char *bytes) { return write(fd, bytes, LENGTH); }
static long by_pwrite(int fd, char *bytes) { return pwrite(fd, bytes, LENGTH, lseek(fd, 0, SEEK_CUR)); }
static long by_read(int fd, char *bytes) { return read(fd, bytes, LENGTH); }
static long by_pread(int fd, char *bytes) { return pread(fd, bytes, LENGTH, lseek(fd, 0, SEEK_CUR)); }
// Longer than it was: what the last page has behind the end has to become empty.
static off_t longer;
static long by_truncate(int fd, char *bytes) { return ftruncate(fd, longer); }

struct way {
  const char *name;
  long (*call)(int fd, char *bytes);
  int changes, moves;
};
static const struct way ways[] = {
  {"write", by_write, 1, 1}, {"pwrite", by_pwrite, 1, 0}, {"read", by_read, 0, 1}, {"pread", by_pread, 0, 0}, {"ftruncate", by_truncate, 0, 0},
};
#define WAYS (int)(sizeof ways / sizeof *ways)
struct caller {
  const struct way *way;
  // `own` stays the first file. `fd` is given to the other one.
  int fd, own, error;
  long result;
  char bytes[LENGTH + 1];
  atomic_int is_over;
};
static struct caller callers[WAYS];

static void nap(int ms) { nanosleep(&(struct timespec){ms / 1000, ms % 1000 * 1000000L}, NULL); }
static void *calls(void *argument) {
  struct caller *caller = argument;
  caller->result = caller->way->call(caller->fd, caller->bytes);
  caller->error = errno;
  atomic_store(&caller->is_over, 1);
  return NULL;
}
static off_t place_of(int way) { return (off_t)PAGE_OF(way) * PAGE + MIDDLE; }

int main(int argc, char **argv) {
  if (argc < 4) return 2;
  int other = open(argv[2], O_RDWR), ms = atoi(argv[3]), waited = 0, wrong = 0;
  off_t size = lseek(other, 0, SEEK_END);
  pthread_t threads[WAYS];
  for (int i = 0; i < WAYS; i++) {
    struct caller *caller = &callers[i];
    caller->way = &ways[i];
    caller->fd = open(argv[1], O_RDWR);
    caller->own = dup(caller->fd);
    if (caller->fd < 0 || other < 0) return perror(argv[1]), 1;
    longer = lseek(caller->fd, 0, SEEK_END) + 3 * PAGE;
    lseek(caller->fd, place_of(i), SEEK_SET);
    strcpy(caller->bytes, ways[i].changes ? TEXT : "???");
  }
  lseek(other, MIDDLE, SEEK_SET);
  nap(ms);
  for (int i = 0; i < WAYS; i++) if (pthread_create(&threads[i], NULL, calls, &callers[i])) return perror("pthread_create"), 1;
  nap(ms / 2);
  for (int i = 0; i < WAYS; i++) {
    waited += !atomic_load(&callers[i].is_over);
    dup2(other, callers[i].fd);
  }
  for (int i = 0; i < WAYS; i++) pthread_join(threads[i], NULL);
  for (int i = 0; i < WAYS; i++) {
    struct caller *caller = &callers[i];
    char there[LENGTH + 1] = "";
    pread(caller->own, there, LENGTH, place_of(i));
    int is_right = caller->result == (ways[i].call == by_truncate ? 0 : LENGTH);
    is_right &= ways[i].changes ? !strcmp(there, TEXT) : ways[i].call == by_truncate || !strcmp(there, caller->bytes);
    is_right &= lseek(caller->own, 0, SEEK_CUR) == place_of(i) + (ways[i].moves ? LENGTH : 0);
    if (is_right) continue;
    wrong++;
    printf("%s: %ld (%s), \"%s\" in the file, at %lld instead of %lld\n", ways[i].name, caller->result, strerror(caller->error), there,
      (long long)lseek(caller->own, 0, SEEK_CUR), (long long)place_of(i));
  }
  if (lseek(callers[0].own, 0, SEEK_END) != longer) wrong++, puts("the file has not become longer");
  // The other file has nothing new, and its position is where it was.
  if (lseek(other, 0, SEEK_CUR) != MIDDLE) wrong++, puts("the other file's position moved");
  if (lseek(other, 0, SEEK_END) != size) wrong++, puts("the other file has another size");
  char bytes[PAGE];
  lseek(other, 0, SEEK_SET);
  for (long n; (n = read(other, bytes, sizeof bytes)) > 0;)
    for (long i = 0; i < n; i++) if (bytes[i] != 'o') return puts("the other file was changed"), 1;
  printf("%d of %d waited, %d wrong\n", waited, WAYS, wrong);
  return wrong;
}
