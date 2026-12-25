// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/server/plugin_test.go
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

package main

import (
	"testing"

	"github.com/mattermost/mattermost/server/public/model"
)

func post(prop string) *model.Post {
	p := &model.Post{Message: "m"}
	if prop != "" {
		p.AddProp(prop, map[string]any{"v": 1})
	}
	return p
}

func TestMark(t *testing.T) {
	for prop, want := range map[string]any{"c3_poll": pollType, "c3_checklist": checklistType, "": nil, "other": nil} {
		got := mark(post(prop))
		if got.GetProp("type") != want {
			t.Errorf("%q: props.type = %v, want %v", prop, got.GetProp("type"), want)
		}
		if got.Type != "" {
			t.Errorf("%q: post.Type changed to %q", prop, got.Type)
		}
	}
}

func TestHooks(t *testing.T) {
	p := &Plugin{}
	posted, reject := p.MessageWillBePosted(nil, post("c3_poll"))
	if reject != "" || posted.GetProp("type") != pollType {
		t.Fatalf("posted: %q %v", reject, posted.GetProp("type"))
	}
	updated, reject := p.MessageWillBeUpdated(nil, post("c3_checklist"), post(""))
	if reject != "" || updated.GetProp("type") != checklistType {
		t.Fatalf("updated: %q %v", reject, updated.GetProp("type"))
	}
}
