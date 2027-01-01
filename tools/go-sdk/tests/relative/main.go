// Relative works in a folder whose path no longer leads there: first the folder
// above may not be searched, then the folder itself is gone. Relative paths start
// at the folder and not at its name, so both are fine. The same lines come out on
// Linux and on Waffle.
package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"time"
)

func main() {
	top := os.Args[1]
	say("mkdir", os.MkdirAll(top+"/up/in", 0o755))
	say("write", os.WriteFile(top+"/up/in/file", nil, 0o644))
	say("chdir", os.Chdir(top+"/up/in"))

	say("close the folder above", os.Chmod(top+"/up", 0))
	say("stat by the whole path", errorOnly(os.Stat(top+"/up/in/file")))
	say("chmod", os.Chmod("file", 0o600))
	say("mkdir", os.Mkdir("folder", 0o750))
	say("rename", os.Rename("file", "folder/file"))
	say("link", os.Link("folder/file", "second"))
	say("symlink", os.Symlink("folder/file", "link"))
	say("chmod through the link", os.Chmod("link", 0o640))
	say("chtimes", os.Chtimes("second", time.Unix(1, 0), time.Unix(2, 0)))
	target, err := os.Readlink("link")
	say("readlink "+target, err)
	for _, name := range []string{"folder", "folder/file", "link", "second", "."} {
		show(name)
	}
	info, err := os.Stat("second")
	if err == nil {
		fmt.Println("changed at", info.ModTime().Unix())
	}
	say("stat ..", errorOnly(os.Stat("..")))
	say("stat ../in", errorOnly(os.Stat("../in")))
	for _, name := range []string{"second", "link", "folder/file", "folder"} {
		say("remove "+name, os.Remove(name))
	}

	say("open the folder above", os.Chmod(top+"/up", 0o755))
	say("remove the folder", os.Remove(top+"/up/in"))
	show(".")
	show("..")
	say("chmod .", os.Chmod(".", 0o700))
	show(".")
	say("chmod ..", os.Chmod("..", 0o711))
	show(top + "/up")
	say("mkdir", os.Mkdir("folder", 0o755))
	say("stat ../in", errorOnly(os.Stat("../in")))
}

func errorOnly(_ fs.FileInfo, err error) error { return err }

func show(name string) {
	info, err := os.Lstat(name)
	if err != nil {
		say("lstat "+name, err)
		return
	}
	fmt.Println("mode of", filepath.Base(name), info.Mode())
}

// say leaves out the path, and the system's own words.
func say(what string, err error) {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		fmt.Println(what+":", "not there")
	case errors.Is(err, fs.ErrPermission):
		fmt.Println(what+":", "not allowed")
	default:
		fmt.Println(what+":", err)
	}
}
