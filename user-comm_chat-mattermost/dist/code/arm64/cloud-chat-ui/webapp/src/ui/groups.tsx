// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/groups.tsx
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2082 Groups in the web client: inside a topic channel the left topic rail (All, the pinned topic, one per topic, New Topic); All is
// every topic's posts merged by time, read only. Add a Group makes the group's General topic.

import {ALL_TOPIC_ID, buildGroups, checkGroupName, checkTopicLabel, newGroupTopic, newTopicOfGroup, parseGroupMarker, purposeWithMarker, railItems, type Group} from '../lib/group';
import {crtEnabled, unreadOf} from '../lib/model';

import {api, history, openChannel} from './api';
import {React} from './common';
import {openPage} from './overlay';
import {CheckList, Poll} from './posts';

const RAIL = 76;
const FEED_LIMIT = 200;

const myGroups = (state: any): Group[] => {
    const teamId = state.entities.teams.currentTeamId;
    const mine = Object.values(state.entities.channels.channels as Record<string, any>).filter((c) => c.team_id === teamId && state.entities.channels.myMembers[c.id] && !c.delete_at);
    return buildGroups(mine.map((c) => ({channelId: c.id, purpose: c.purpose || ''})));
};

async function createTopic(store: any, channelName: string, displayName: string, marker: string): Promise<string | null> {
    const purpose = purposeWithMarker('', marker);
    if (!purpose) {
        return 'The name is too long';
    }
    try {
        const teamId = store.getState().entities.teams.currentTeamId;
        const channel = await api('POST', '/channels', {team_id: teamId, name: channelName, display_name: displayName, type: 'O', purpose});
        store.dispatch({type: 'RECEIVED_CHANNEL', data: channel});
        setTimeout(() => history().push(`/${store.getState().entities.teams.teams[teamId]?.name}/channels/${channel.name}`), 500);
        return null;
    } catch (e: any) {
        return e.message;
    }
}

const REASONS: Record<string, string> = {empty: 'Give it a name', too_long: 'The name is too long', taken: 'That name is taken', marker_too_long: 'The name is too long'};

export function addGroup(store: any) {
    openPage({
        kind: 'form',
        title: 'Add a Group',
        fields: [{key: 'name', label: 'Group name', value: ''}],
        submit: (v) => {
            const groups = myGroups(store.getState());
            const check = checkGroupName(v.name, groups.map((g) => g.name));
            if (!check.ok) {
                return REASONS[check.reason];
            }
            const t = newGroupTopic(v.name, groups.map((g) => g.slug));
            return createTopic(store, t.channelName, t.displayName, t.marker);
        },
    });
}

function newTopic(store: any, group: Group) {
    openPage({
        kind: 'form',
        title: 'New Topic',
        fields: [{key: 'label', label: `Topic of ${group.name}`, value: ''}, {key: 'icon', label: 'Icon (an emoji, optional)', value: ''}],
        submit: (v) => {
            const check = checkTopicLabel(v.label, group.topics.map((t) => t.l));
            if (!check.ok) {
                return REASONS[check.reason];
            }
            const t = newTopicOfGroup(group, v.label, v.icon);
            return createTopic(store, t.channelName, t.displayName, t.marker);
        },
    });
}

function FeedPost({post, channel, team, user}: {post: any; channel: string; team: string; user: string}) {
    const utils = (window as any).PostUtils;
    let body: any = post.message;
    if (post.props?.c3_poll) {
        body = <Poll post={post}/>;
    } else if (post.props?.c3_checklist) {
        body = <CheckList post={post}/>;
    } else if (utils) {
        body = utils.messageHtmlToComponent(utils.formatText(post.message));
    }
    const attachments = (post.props?.attachments || []).map((a: any) => a.text || a.fallback).filter(Boolean).join('\n');
    return (
        <div className='c3-fp' data-testid={`feed.post.${post.id}`}>
            <button type='button' onClick={() => history().push(`/${team}/pl/${post.id}`)}><b>{user}</b>{` · ${channel} · ${new Date(post.create_at).toLocaleString()}`}</button>
            <div>{body}</div>
            {!post.props?.c3_poll && !post.props?.c3_checklist && attachments && <div>{attachments}</div>}
            {post.file_ids?.length > 0 && <button type='button' className='c3-link' onClick={() => history().push(`/${team}/pl/${post.id}`)}>{`📎 ${post.file_ids.length}`}</button>}
        </div>
    );
}

function AllFeed({store, ids, stamp}: {store: any; ids: string[]; stamp: number}) {
    const [posts, setPosts] = React.useState(null);
    React.useEffect(() => {
        let live = true;
        Promise.all(ids.map((id) => api('GET', `/channels/${id}/posts?per_page=60`).catch(() => ({posts: {}})))).then(async (pages) => {
            const crt = crtEnabled(store.getState());
            const all = pages.flatMap((p: any) => Object.values(p.posts || {}) as any[]).filter((p) => !p.delete_at && !p.type?.startsWith('system_') && !(crt && p.root_id));
            const shown = all.sort((a, b) => a.create_at - b.create_at).slice(-FEED_LIMIT);
            const known = store.getState().entities.users.profiles;
            const missing = [...new Set(shown.map((p) => p.user_id))].filter((id) => !known[id as string]);
            const extra = missing.length ? await api('POST', '/users/ids', missing) : [];
            const names = Object.fromEntries([...Object.values(known), ...extra].map((u: any) => [u.id, u.username]));
            if (live) {
                setPosts(shown.map((p) => ({...p, user: names[p.user_id] || ''})));
            }
        });
        return () => {
            live = false;
        };
    }, [ids.join(','), stamp]);
    const state = store.getState();
    const team = state.entities.teams.teams[state.entities.teams.currentTeamId]?.name;
    return (
        <>
            <div className='c3-feed-list'>
                {posts === null ? <p>{'Loading…'}</p> : posts.map((p: any) => <FeedPost key={p.id} post={p} user={p.user} team={team} channel={state.entities.channels.channels[p.channel_id]?.display_name || ''}/>)}
            </div>
            <p className='c3-feed-hint'>{'Pick a topic to write.'}</p>
        </>
    );
}

export function GroupRail() {
    const {useStore, useSelector} = (window as any).ReactRedux;
    const store = useStore();
    const channels = useSelector((s: any) => s.entities.channels);
    const currentId = channels.currentChannelId;
    const marker = parseGroupMarker(channels.channels[currentId]?.purpose);
    const [all, setAll] = React.useState(false);
    const [box, setBox] = React.useState(null);
    React.useEffect(() => setAll(false), [currentId]);
    React.useEffect(() => {
        if (!marker) {
            return undefined;
        }
        const measure = () => {
            const r = document.getElementById('app-content')?.getBoundingClientRect();
            // the All feed starts under the channel header, which is drawn above it
            const under = Math.max(r?.top || 0, document.getElementById('channel-header')?.getBoundingClientRect().bottom || 0);
            setBox((old: any) => (!r ? null : old && old.left === r.left && old.top === r.top && old.width === r.width && old.height === r.height && old.under === under ? old : {left: r.left, top: r.top, width: r.width, height: r.height, under}));
        };
        document.body.classList.add('c3-railed');
        measure();
        const timer = setInterval(measure, 500);
        return () => {
            clearInterval(timer);
            document.body.classList.remove('c3-railed');
        };
    }, [Boolean(marker)]);
    const group = marker && myGroups(store.getState()).find((g) => g.slug === marker.g);
    if (!group || !box) {
        return null;
    }
    const state = store.getState();
    const crt = crtEnabled(state);
    const status = Object.fromEntries(group.topics.map((t) => {
        const {unread, mentions} = unreadOf(state, t.channelId, crt);
        return [t.channelId, {unread: unread > 0, mentions, archived: Boolean(channels.channels[t.channelId]?.delete_at)}];
    }));
    const ids = group.topics.map((t) => t.channelId);
    const selected = all ? ALL_TOPIC_ID : currentId;
    const pick = (id: string) => {
        setAll(id === ALL_TOPIC_ID);
        if (id !== ALL_TOPIC_ID && id !== currentId) {
            openChannel(store, id);
        }
    };
    return (
        <>
            <div className='c3-rail' data-testid='c3_groups.rail' style={{left: box.left, top: box.top, height: box.height}}>
                <div className='c3-rail-name' data-testid='c3_groups.rail.group_name'>{group.name}</div>
                {railItems(group, status).map((item) => (
                    <button type='button' key={item.id} className={selected === item.id ? 'c3-on' : ''} data-testid={`c3_groups.rail.item.${item.id}`} onClick={() => pick(item.id)}>
                        <span className='g'>{item.id === ALL_TOPIC_ID ? '☰' : item.icon || '#'}</span>
                        {item.mentions > 0 ? <span className='c3-pill c3-alert'>{item.mentions}</span> : item.unread && <span className='d'/>}
                        <span>{item.pinned ? `📌 ${item.label}` : item.label}</span>
                    </button>
                ))}
                <button type='button' data-testid='c3_groups.rail.new_topic' onClick={() => newTopic(store, group)}><span className='g'>{'+'}</span><span>{'New Topic'}</span></button>
            </div>
            {all && (
                <div className='c3-feed' data-testid='c3_groups.all_feed' style={{left: box.left + RAIL, top: box.under, width: box.width - RAIL, height: box.top + box.height - box.under}}>
                    <AllFeed store={store} ids={ids} stamp={Math.max(0, ...ids.map((id) => channels.channels[id]?.last_post_at || 0))}/>
                </div>
            )}
        </>
    );
}
