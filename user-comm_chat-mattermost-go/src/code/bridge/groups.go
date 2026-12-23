package bridge

import (
	"bytes"
	"encoding/json"
	"sort"
	"strings"
	"unicode/utf8"
)

// ---- Cloud Chat Groups (#2082), port of ensure_groups() in ntfy-bridge.py -------------------------------------------

// GroupMarkerPrefix starts the ONE marker line appended to a topic channel's purpose.
const GroupMarkerPrefix = "cloud-chat-group:"

// PurposeMaxRunes is Mattermost's model.ChannelPurposeMaxRunes.
const PurposeMaxRunes = 250

// ChatGroups is build.json#chat_groups as passed in MM_CHAT_GROUPS.
type ChatGroups struct {
	Version int         `json:"version"`
	Groups  []ChatGroup `json:"groups"`
	DMs     []DMDecl    `json:"dms"`
}

// DMDecl maps a Telegram private chat to the Cloud Chat direct message between a bot and the owner.
type DMDecl struct {
	TelegramChatID string `json:"telegram_chat_id"`
	Bot            string `json:"bot"`
	User           string `json:"user"` // "$MM_ADMIN_USERNAME" = the owner account the bridge runs as
}

// ChatGroup is one group: a set of topic channels (or, for catch_all, existing channels).
type ChatGroup struct {
	Slug         string     `json:"slug"`
	Name         string     `json:"name"`
	Icon         string     `json:"icon"`
	AggregateAll bool       `json:"aggregate_all"`
	CatchAll     bool       `json:"catch_all"`
	Telegram     *TgMapping `json:"telegram"`
	Bots         []string   `json:"bots"`
	Topics       []Topic    `json:"topics"`
}

// TgMapping ties a group to one Telegram forum chat.
type TgMapping struct {
	ChatID        string `json:"chat_id"`
	UnknownThread string `json:"unknown_thread"`
}

// Topic is one topic of a group.
type Topic struct {
	Slug           string  `json:"slug"`
	Channel        string  `json:"channel"`
	Label          string  `json:"label"`
	Order          int     `json:"order"`
	General        bool    `json:"general"`
	Pinned         bool    `json:"pinned"`
	Icon           *string `json:"icon"`
	Purpose        string  `json:"purpose"`
	TelegramThread *int64  `json:"telegram_thread"`
	// #2215 the declared channel of a topic (c3-bot-<n>-<topic>), its former names (renamed in place) and its display name.
	Display        string   `json:"display"`
	LegacyChannels []string `json:"legacy_channels"`
}

func (g ChatGroup) topicName(t Topic) string {
	if g.CatchAll || t.Channel != "" {
		return t.Channel
	}
	return g.Slug + "--" + t.Slug
}

// TopicName is the channel name of topic t of group g (the declared channel, else <group>--<topic>).
func TopicName(g ChatGroup, t Topic) string { return g.topicName(t) }

func (t Topic) display() string {
	if t.Display != "" {
		return t.Display
	}
	return t.Label
}

// renameLegacyTopic renames a topic channel still under a former name (t.LegacyChannels) in place to its declared name: same
// channel id, posts, members and filing (#2215). Only when the declared name does not exist yet. Returns the channel or nil.
func (b *Bridge) renameLegacyTopic(h Headers, existing map[string]obj, name string, t Topic) (obj, error) {
	for _, old := range t.LegacyChannels {
		ch := existing[old]
		if ch == nil {
			continue
		}
		r, err := b.mm("PUT", "/channels/"+s(ch["id"])+"/patch", h, obj{"name": name, "display_name": t.display()})
		if err != nil {
			return nil, err
		}
		if r.OK() {
			cv, err := r.JSON()
			if err != nil {
				return nil, err
			}
			delete(existing, old)
			existing[name] = o(cv)
			b.logf("Renamed group channel %s -> %s (in place, history kept; channel id %s -> %s, msgs %v -> %v)", old, name,
				s(ch["id"]), s(o(cv)["id"]), ch["total_msg_count"], o(cv)["total_msg_count"])
			return o(cv), nil
		}
		b.logf("Failed to rename group channel %s -> %s: %s", old, name, trunc(r.Text(), 100))
		return nil, nil
	}
	return nil, nil
}

// GroupMarker is the marker line for one topic; the key order is part of the contract (Python emits the same).
func GroupMarker(g ChatGroup, t Topic) string {
	key := t.Slug
	if key == "" {
		key = t.Channel
	}
	icon := ""
	if t.Icon != nil {
		icon = *t.Icon
	}
	m := struct {
		V   int    `json:"v"`
		G   string `json:"g"`
		GN  string `json:"gn"`
		T   string `json:"t"`
		L   string `json:"l"`
		O   int    `json:"o"`
		I   string `json:"i"`
		Pin bool   `json:"pin"`
		Gen bool   `json:"gen"`
		CA  bool   `json:"ca"`
	}{1, g.Slug, g.Name, key, t.Label, t.Order, icon, t.Pinned, t.General, g.CatchAll}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(m)
	return GroupMarkerPrefix + strings.TrimSuffix(buf.String(), "\n")
}

// PurposeWithMarker keeps the existing purpose text, drops any previous marker line and appends the new one.
func PurposeWithMarker(purpose, marker, def string) string {
	var keep []string
	for _, l := range strings.Split(purpose, "\n") {
		if !strings.HasPrefix(l, GroupMarkerPrefix) {
			keep = append(keep, l)
		}
	}
	text := strings.TrimSpace(strings.Join(keep, "\n"))
	if text == "" {
		text = def
	}
	if text == "" {
		return marker
	}
	return text + "\n" + marker
}

func (b *Bridge) syncGroupCategory(h Headers, userID, teamID, name string, ids []string) error {
	r, err := b.mm("GET", catPath(userID, teamID), h, nil)
	if err != nil {
		return err
	}
	if !r.OK() {
		b.logf("Failed to get sidebar categories for %s: %s", userID, trunc(r.Text(), 100))
		return nil
	}
	v, err := r.JSON()
	if err != nil {
		return err
	}
	var cat, channelsCat obj
	for _, c := range list(o(v)["categories"]) {
		x := o(c)
		if cat == nil && s(x["display_name"]) == name {
			cat = x
		}
		if channelsCat == nil && s(x["type"]) == "channels" {
			channelsCat = x
		}
	}
	wanted := stringSet(ids)
	if channelsCat != nil {
		cur := strList(channelsCat["channel_ids"])
		cleaned := []string{}
		for _, id := range cur {
			if !wanted[id] {
				cleaned = append(cleaned, id)
			}
		}
		if len(cleaned) != len(cur) {
			dn := strDefault(channelsCat, "display_name", "Channels")
			if _, err := b.mm("PUT", catPath(userID, teamID)+"/"+s(channelsCat["id"]), h, obj{"id": channelsCat["id"], "user_id": userID, "team_id": teamID, "display_name": dn, "type": "channels", "channel_ids": cleaned}); err != nil {
				return err
			}
		}
	}
	body := obj{"user_id": userID, "team_id": teamID, "display_name": name, "type": "custom", "channel_ids": ids}
	if cat != nil {
		cur := strList(cat["channel_ids"])
		if len(cur) == len(ids) && strings.Join(cur, "\x00") == strings.Join(ids, "\x00") {
			return nil
		}
		body["id"] = cat["id"]
		r, err = b.mm("PUT", catPath(userID, teamID)+"/"+s(cat["id"]), h, body)
	} else {
		r, err = b.mm("POST", catPath(userID, teamID), h, body)
	}
	if err != nil {
		return err
	}
	if r.OK() {
		b.logf("Group sidebar category %q synced for %s (%d channels)", name, userID, len(ids))
	} else {
		b.logf("Failed to sync group category %q: %s", name, trunc(r.Text(), 100))
	}
	return nil
}

// EnsureGroups creates and marks every topic channel of every group, adds bots and accounts as members and gives each
// account a sidebar category per group. A catch_all group only marks existing channels. A second run issues no write.
func (b *Bridge) EnsureGroups(h Headers, userID, teamID string) error {
	groups := b.Cfg.ChatGroups.Groups
	if len(groups) == 0 {
		b.logf("No chat_groups declared — skipping ensure_groups")
		return nil
	}
	r, err := b.mm("GET", "/teams/"+teamID+"/channels?per_page=200", h, nil)
	if err != nil {
		return err
	}
	if !r.OK() {
		b.logf("ensure_groups: cannot list channels: %s", trunc(r.Text(), 100))
		return nil
	}
	v, err := r.JSON()
	if err != nil {
		return err
	}
	existing := map[string]obj{}
	for _, c := range list(b.moreChannelPages(h, teamID, v)) {
		existing[s(o(c)["name"])] = o(c)
	}
	accounts := []string{userID}
	for _, info := range ClaudeUsers {
		r, err := b.mm("GET", "/users/username/"+info.Username, h, nil)
		if err != nil {
			return err
		}
		if r.OK() {
			if u, err := r.JSON(); err == nil {
				accounts = append(accounts, s(o(u)["id"]))
			}
		}
	}
	for _, g := range groups {
		var botIDs []string
		if !g.CatchAll {
			for _, bot := range g.Bots {
				r, err := b.mm("GET", "/users/username/"+bot, h, nil)
				if err != nil {
					return err
				}
				if r.OK() {
					if u, err := r.JSON(); err == nil {
						botIDs = append(botIDs, s(o(u)["id"]))
					}
				} else {
					b.logf("Group %s: bot %s not found", g.Slug, bot)
				}
			}
		}
		topics := append([]Topic{}, g.Topics...)
		sort.SliceStable(topics, func(i, j int) bool { return topics[i].Order < topics[j].Order })
		var ids []string
		for _, t := range topics {
			name := g.topicName(t)
			marker := GroupMarker(g, t)
			ch := existing[name]
			if ch == nil && !g.CatchAll {
				rc, err := b.renameLegacyTopic(h, existing, name, t)
				if err != nil {
					return err
				}
				ch = rc
			} else if ch != nil && !g.CatchAll {
				var left []string
				for _, old := range t.LegacyChannels {
					if existing[old] != nil {
						left = append(left, old)
					}
				}
				if len(left) > 0 {
					b.logf("Group %s: %s exists, its former channel %s is left alone (never overwritten)", g.Slug, name, strings.Join(left, ", "))
				}
			}
			if ch == nil && g.CatchAll {
				b.logf("Group %s: channel %s does not exist — not created (catch_all only marks)", g.Slug, name)
				continue
			}
			if ch == nil {
				r, err := b.mm("POST", "/channels", h, obj{"team_id": teamID, "name": name, "display_name": t.display(), "purpose": PurposeWithMarker("", marker, t.Purpose), "type": "O"})
				if err != nil {
					return err
				}
				if !r.OK() {
					b.logf("Failed to create group channel %s: %s", name, trunc(r.Text(), 100))
					continue
				}
				cv, err := r.JSON()
				if err != nil {
					return err
				}
				ch = o(cv)
				b.logf("Created group channel: %s", name)
			} else {
				if t.Display != "" && !g.CatchAll && s(ch["display_name"]) != t.Display {
					r, err := b.mm("PUT", "/channels/"+s(ch["id"])+"/patch", h, obj{"display_name": t.Display})
					if err != nil {
						return err
					}
					if r.OK() {
						nc := obj{}
						for k, v := range ch {
							nc[k] = v
						}
						nc["display_name"] = t.Display
						ch = nc
						b.logf("Group channel %s display -> %s", name, t.Display)
					} else {
						b.logf("Failed to set the display name of %s: %s", name, trunc(r.Text(), 100))
					}
				}
				cur := s(ch["purpose"])
				want := PurposeWithMarker(cur, marker, t.Purpose)
				if utf8.RuneCountInString(want) > PurposeMaxRunes {
					b.logf("Group channel %s: purpose + marker is %d runes (> %d) — left unmarked", name, utf8.RuneCountInString(want), PurposeMaxRunes)
				} else if want != cur {
					r, err := b.mm("PUT", "/channels/"+s(ch["id"])+"/patch", h, obj{"purpose": want})
					if err != nil {
						return err
					}
					if r.OK() {
						b.logf("Marked group channel: %s", name)
					} else {
						b.logf("Failed to mark %s: %s", name, trunc(r.Text(), 100))
					}
				}
			}
			b.setGroupChannel(name, s(ch["id"]))
			ids = append(ids, s(ch["id"]))
			if g.CatchAll {
				continue
			}
			r, err := b.mm("GET", "/channels/"+s(ch["id"])+"/members?per_page=200", h, nil)
			if err != nil {
				return err
			}
			members := map[string]bool{}
			if r.OK() {
				if mv, err := r.JSON(); err == nil {
					for _, m := range list(mv) {
						members[s(o(m)["user_id"])] = true
					}
				}
			}
			for _, uid := range append(append([]string{}, botIDs...), accounts...) {
				if members[uid] {
					continue
				}
				r, err := b.mm("POST", "/channels/"+s(ch["id"])+"/members", h, obj{"user_id": uid})
				if err != nil {
					return err
				}
				if !r.OK() {
					b.logf("Failed to add %s to %s: %s", uid, name, trunc(r.Text(), 100))
				}
			}
		}
		if !g.CatchAll && len(ids) > 0 {
			for _, uid := range accounts {
				if err := b.syncGroupCategory(h, uid, teamID, g.Name, ids); err != nil {
					return err
				}
			}
		}
	}
	b.logf("Chat groups ensured (%d groups)", len(groups))
	return nil
}

// SetPublisher gives /c3/publish its identity: the c3-bot bearer (posts are made as c3-bot) and the team id.
func (b *Bridge) SetPublisher(botToken, teamID string) {
	b.gmu.Lock()
	defer b.gmu.Unlock()
	if botToken != "" {
		b.botHeaders = auth(botToken)
	}
	if teamID != "" {
		b.teamID = teamID
	}
}

// ForgetGroupChannels drops the channel-id cache so the next publish resolves the channel by name (tests).
func (b *Bridge) ForgetGroupChannels() {
	b.gmu.Lock()
	defer b.gmu.Unlock()
	b.groupIDs = nil
}
