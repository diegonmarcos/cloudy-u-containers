// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/server/plugin.go
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// Command plugin is the server half of Cloud Chat UI (#2339). Polls and check lists are stored in their post's props and written only
// by the bridge (which forwards a vote to its sender); this half marks those posts with the post type the web client draws them by,
// without touching post.Type (the RN app reads the props as before).
package main

import (
	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/plugin"
)

const (
	pollType      = "custom_c3_poll"
	checklistType = "custom_c3_checklist"
)

type Plugin struct {
	plugin.MattermostPlugin
}

// mark sets props.type on a poll or check list post; other posts are returned untouched.
func mark(post *model.Post) *model.Post {
	kind := ""
	switch {
	case post.GetProp("c3_poll") != nil:
		kind = pollType
	case post.GetProp("c3_checklist") != nil:
		kind = checklistType
	default:
		return post
	}
	out := post.Clone()
	out.AddProp("type", kind)
	return out
}

func (p *Plugin) MessageWillBePosted(_ *plugin.Context, post *model.Post) (*model.Post, string) {
	return mark(post), ""
}

func (p *Plugin) MessageWillBeUpdated(_ *plugin.Context, newPost, _ *model.Post) (*model.Post, string) {
	return mark(newPost), ""
}

func main() {
	plugin.ClientMain(&Plugin{})
}
