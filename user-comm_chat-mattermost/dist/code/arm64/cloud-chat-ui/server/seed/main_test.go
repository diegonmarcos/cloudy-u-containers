// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/server/seed/main_test.go
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSeed(t *testing.T) {
	src := filepath.Join(t.TempDir(), "cloud-chat-ui.tar.gz")
	dir := filepath.Join(t.TempDir(), "data", "plugins")
	for _, content := range []string{"v1", "v2"} {
		if err := os.WriteFile(src, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := seed(src, dir); err != nil {
			t.Fatal(err)
		}
		got, err := os.ReadFile(filepath.Join(dir, "cloud-chat-ui.tar.gz"))
		if err != nil || string(got) != content {
			t.Fatalf("got %q %v, want %q", got, err, content)
		}
	}
	if seed(filepath.Join(dir, "absent"), dir) == nil {
		t.Fatal("a missing bundle must be an error")
	}
}
