// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/server/seed/main.go
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// Command seed is the image's entrypoint (#2339): it puts the plugin bundle into the file store, then becomes the server.
// The server installs every bundle of the file store at start and removes anything else found in its plugins directory; a
// prepackaged bundle must be signed by a key it trusts, an unsigned one in the file store loads when signatures are off.
package main

import (
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

const (
	bundle = "/mattermost/c3/cloud-chat-ui.tar.gz"
	store  = "data/plugins" // the local file store, relative to the server's working directory
)

// seed copies src into dir through a temporary file, so the server never reads half a bundle.
func seed(src, dir string) error {
	b, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	dst := filepath.Join(dir, filepath.Base(src))
	if err := os.WriteFile(dst+".tmp", b, 0o640); err != nil {
		return err
	}
	return os.Rename(dst+".tmp", dst)
}

func main() {
	src := bundle
	if v := os.Getenv("C3_PLUGIN_BUNDLE"); v != "" {
		src = v
	}
	// chat stays up without the UI plugin: a failed copy is logged, not fatal
	if err := seed(src, store); err != nil {
		log.Printf("cloud-chat-ui: bundle not placed in the file store: %v", err)
	}
	if len(os.Args) < 2 {
		log.Fatal("usage: seed <command> [args]")
	}
	path, err := exec.LookPath(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	log.Fatal(syscall.Exec(path, os.Args[1:], os.Environ()))
}
