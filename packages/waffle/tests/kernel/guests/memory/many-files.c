// Makes many files, a hundred in a directory, or reads them back: `many-files make|check COUNT BYTES`.
// Each says which one it is, in every word.
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static unsigned words[1 << 16];

int main(int count_of_arguments, char **arguments) {
  if (count_of_arguments != 4) return 2;
  const int makes = strcmp(arguments[1], "make") == 0;
  const unsigned count = atoi(arguments[2]);
  const size_t bytes = atoi(arguments[3]);
  unsigned wrong = 0;
  for (unsigned i = 0; i < count; i++) {
    char path[64];
    snprintf(path, sizeof path, "d%u", i / 100);
    if (makes && i % 100 == 0 && mkdir(path, 0755) != 0) return perror(path), 1;
    snprintf(path, sizeof path, "d%u/f%u", i / 100, i);
    const int file = open(path, makes ? O_CREAT | O_WRONLY : O_RDONLY, 0644);
    if (file < 0) return printf("%u files, then ", i), perror("open"), 1;
    if (makes) for (size_t at = 0; at < bytes / 4; at++) words[at] = i;
    const ssize_t done = makes ? write(file, words, bytes) : read(file, words, sizeof words);
    if (done != (ssize_t)bytes) return printf("%u files, then ", i), perror("contents"), 1;
    for (size_t at = 0; at < bytes / 4; at++) if (words[at] != i) { wrong++; break; }
    close(file);
  }
  printf("%u files, %u wrong\n", count, wrong);
  return wrong != 0;
}
