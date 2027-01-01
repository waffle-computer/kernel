---
"@waffle-os/runtime": patch
---

In rare cases two new files could share their contents: what a program wrote to one of them was then in the other too. This could also happen to saved files, and nothing reported an error. It took one of three things just before:

- One program deleted or replaced a file whose contents were still loading, while another program asked for it. This could also stop the whole runtime with "Broken kernel table: unreadable inode". Now the other program looks again and finds the new file, or none.
- In Node, a mounted folder of the computer was unmounted while a program opened a file in it. Now the program hears that the folder is gone (`ENOENT`).
- The names of a directory came from the disk and were given back at once, for example because the tables were full, while the page took hold of a file there that was still loading. Now the page waits until the names are there.

The kernel also looks out for this itself now. If a new file, or one that is being opened, is about to get a place in its tables that is still in use, it stops with a message instead. Places for names and for the pages of contents have no such check. And when it can't read a file, the message says why: "free inode" or "unfinished inode".
