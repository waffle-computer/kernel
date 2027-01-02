/* A program that converts file names must be able to open the right file. */
#include <errno.h>
#include <iconv.h>
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
  if (argc != 2) return 1;
  int japanese = strcmp(argv[1], "CP932") == 0;
  char windows[] = "\x87\x40\x87\x8a\xfb\xfc.txt"; /* ①㈱髙.txt */
  char utf8[] = "café.txt";
  char *input = japanese ? windows : utf8;
  iconv_t conversion = iconv_open(japanese ? "UTF-8" : "ASCII", japanese ? "CP932" : "UTF-8");
  if (conversion == (iconv_t)-1) return 2;
  char name[64] = {0}, *output = name;
  size_t left = strlen(input), room = sizeof name - 1;
  size_t result = iconv(conversion, &input, &left, &output, &room);
  if (result == (size_t)-1 && errno == EILSEQ) {
    printf("EILSEQ after %s, left: %s\n", name, input);
    strcpy(output, input);
  }
  iconv_close(conversion);
  FILE *file = fopen(name, "r");
  if (!file) return 3;
  printf("%s: %c\n", name, getc(file));
  return fclose(file);
}
