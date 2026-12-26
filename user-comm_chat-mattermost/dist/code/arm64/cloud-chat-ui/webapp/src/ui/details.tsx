// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/details.tsx
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2243 Channel details, the mock's fourth screen: "# name", folder path and health, quick buttons, tabs, the key/value table and the
// posts-per-hour chart. Shown in the right-hand sidebar (which is the whole page on a phone width).

import {channelDescription, channelFeeds, channelGroup, channelTopics, lastItemAt, placeFields} from '../lib/info';
import {shortName} from '../lib/rows';
import {movesFromPreferences, treePaths} from '../lib/tree';
import {chatPrefs, displayName, teammateId, treeOf} from '../lib/model';

import {api, copy, ensureStats, figures, history, isStarred, leaveChannel, setMuted, subscribe, toggleStar} from './api';
import {chatUrl} from './menus';
import {React} from './common';

const SEV_TEXT: Record<string, string> = {error: 'error', warn: 'warning', ok: 'healthy', info: 'info', quiet: 'quiet'};

let chosen: string | null = null;
const listeners = new Set<() => void>();
export function setDetailsChannel(id: string | null) {
    chosen = id;
    listeners.forEach((fn) => fn());
}

// each subscribed feed, asked from this client: its newest item and whether it could be read at all (never guessed)
function useFeedStates(urls: string[]) {
    const [states, setStates] = React.useState({});
    React.useEffect(() => {
        let live = true;
        const set = (url: string, text: string) => live && setStates((old: any) => ({...old, [url]: text}));
        urls.forEach(async (url) => {
            try {
                const r = await fetch(url, {cache: 'no-store'});
                if (!r.ok) {
                    set(url, `HTTP ${r.status}`);
                    return;
                }
                const at = lastItemAt(await r.text());
                set(url, at ? `ok · last item ${new Date(at).toLocaleString()}` : 'ok · no items');
            } catch {
                set(url, 'not readable from this client');
            }
        });
        return () => {
            live = false;
        };
    }, [urls.join(' ')]);
    return states as Record<string, string>;
}

export function Details() {
    const {useStore, useSelector} = (window as any).ReactRedux;
    const store = useStore();
    const currentId = useSelector((s: any) => s.entities.channels.currentChannelId);
    useSelector((s: any) => s.entities.preferences.myPreferences);
    useSelector((s: any) => s.entities.channels.myMembers);
    const [, redraw] = React.useState(0);
    const [tab, setTab] = React.useState('about');
    const [data, setData] = React.useState({members: [], pinned: [], files: [], creator: '', count: 0});
    const id = chosen || currentId;
    const feedStates = useFeedStates(channelFeeds(chatPrefs(store.getState()), store.getState().entities.channels.channels[id]?.name));

    React.useEffect(() => {
        const fn = () => redraw((n: number) => n + 1);
        listeners.add(fn);
        const off = subscribe(fn);
        return () => {
            listeners.delete(fn);
            off();
        };
    }, []);
    // a channel switch shows the new channel (not the first mount: the panel was opened for the chosen one)
    const was = React.useRef(currentId);
    React.useEffect(() => {
        if (was.current !== currentId) {
            was.current = currentId;
            setDetailsChannel(null);
        }
    }, [currentId]);

    React.useEffect(() => {
        let live = true;
        const state = store.getState();
        const channel = state.entities.channels.channels[id];
        if (!channel) {
            return undefined;
        }
        ensureStats([{id, lastPostAt: channel.last_post_at}]);
        const teamId = state.entities.teams.currentTeamId;
        const or = (p: Promise<any>, d: any) => p.catch(() => d);
        Promise.all([
            or(api('GET', `/users?in_channel=${id}&per_page=200`), []),
            or(api('GET', `/channels/${id}/pinned`), {order: [], posts: {}}),
            or(api('POST', `/teams/${teamId}/files/search`, {terms: `in:${channel.name}`, is_or_search: false, page: 0, per_page: 60}), {order: [], file_infos: {}}),
            or(channel.creator_id ? api('GET', `/users/${channel.creator_id}`) : Promise.resolve(null), null),
            or(api('GET', `/channels/${id}/stats`), {member_count: 0}),
        ]).then(([members, pinned, files, creator, stats]) => {
            if (live) {
                setData({members, pinned: pinned.order.map((i: string) => pinned.posts[i]), files: files.order.map((i: string) => files.file_infos[i]), creator: creator?.username || '', count: stats.member_count});
            }
        });
        return () => {
            live = false;
        };
    }, [id]);

    const state = store.getState();
    const channel = state.entities.channels.channels[id];
    if (!channel) {
        return null;
    }
    const prefs = chatPrefs(state);
    const tree = treeOf(prefs);
    const moved = tree && movesFromPreferences(prefs).get(id);
    const movedPath = moved ? treePaths(tree!.nodes).find((p) => p[p.length - 1].id === moved) : undefined;
    const group = movedPath ? movedPath.map((n) => n.label).join(' › ') : tree ? channelGroup(tree, channel.name) : '';
    const feeds = channelFeeds(prefs, channel.name);
    const stats = figures().known.get(id)?.stats;
    const member = state.entities.channels.myMembers[id];
    const muted = member?.notify_props?.mark_unread === 'mention';
    const starred = isStarred(state, id);
    const isDM = channel.type === 'D';
    const display = displayName(state, channel);
    const url = chatUrl(state, channel.name);
    const bots = data.members.filter((m: any) => m.is_bot).length;
    const created = [channel.create_at ? new Date(channel.create_at).toDateString().slice(4) : '', data.creator && `by ${data.creator}`].filter(Boolean).join(' · ');
    const place = placeFields(group ? group.split(' › ') : []);
    const topics = channelTopics(prefs, channel.name);
    const subscribers = data.members.map((m: any) => `@${m.username}`).join(', ');
    const peak = Math.max(1, ...(stats?.hours || []));
    const plus = stats?.capped ? '+' : '';
    const team = state.entities.teams.teams[state.entities.teams.currentTeamId]?.name;
    const project = group ? ` (project ${place.project})` : '';

    const row = (key: string, label: string, value: string) => (
        <div
            key={key}
            className='c3-kvrow'
            data-testid={`channel_info.c3.${key}`}
            title='Copy'
            onClick={() => value && copy(value)}
        >
            <span className='k'>{label}</span>
            <span className={`v${value.startsWith('http') ? ' c3-link' : ''}`}>{value || 'not set'}</span>
        </div>
    );
    const rss = [...Array(Math.max(2, feeds.length))].flatMap((_, i) => [
        row(`rss${i + 1}`, `RSS URL ${i + 1}`, feeds[i] || ''),
        row(`rss${i + 1}_state`, `RSS ${i + 1} state`, feeds[i] ? feedStates[feeds[i]] || 'asking…' : ''),
    ]);
    const open = (post: any) => history().push(`/${team}/pl/${post.id}`);

    let body;
    if (tab === 'about') {
        body = (
            <>
                <div className='c3-kv'>
                    {row('name', 'Name', channel.name)}
                    {row('display', 'Display', display)}
                    {row('group', 'Group', group ? group + project : '')}
                    {row('project', 'Project', place.project)}
                    {row('category1', 'Category 1', place.category1)}
                    {row('category2', 'Category 2', place.category2)}
                    {row('category3', 'Category 3', place.category3)}
                    {row('description', 'Description', channelDescription(channel.purpose))}
                    {row('purpose', 'Purpose', channel.purpose || '')}
                    {row('header', 'Header', channel.header || '')}
                    {row('created', 'Date created', created)}
                    {row('creator', 'Creator', data.creator)}
                    {row('id', 'ID', channel.id)}
                    {row('url', 'Chat URL', url)}
                    {row('subscribers', 'Subscribers', data.count ? `${data.count} members${bots ? ` · ${bots} bots` : ''}` : '')}
                    {row('subscriber_list', 'Subscriber list', subscribers)}
                    {rss}
                    {row('topic', 'Notify topic', topics.join(', '))}
                    {row('pinned', 'Pinned messages', String(data.pinned.length))}
                    {row('files', 'Files', String(data.files.length))}
                    {row('routing', 'Routing', '')}
                    {row('notify', 'Notify', member ? `mobile ${member.notify_props?.push || 'default'} · muted ${muted ? 'yes' : 'no'}` : '')}
                </div>
                <div className='c3-chart' data-testid='channel_info.c3.chart'>
                    {'Posts per hour, last 24 h (red = errors) · '}
                    {stats ? `${stats.posts24}${plus} posts · ${stats.errors24}${plus} errors · last ${stats.lastAt ? new Date(stats.lastAt).toTimeString().slice(0, 5) : '-'}` : '-'}
                    <div className='c3-bars'>
                        {(stats?.hours || []).map((n: number, h: number) => (
                            <span
                                key={h}
                                className={stats!.errorHours[h] ? 'e' : ''}
                                style={{height: n ? Math.max(3, (40 * n) / peak) : 1}}
                            />
                        ))}
                    </div>
                </div>
            </>
        );
    } else if (tab === 'members') {
        body = <div className='c3-kv'>{data.members.map((m: any) => <div key={m.id} className='c3-kvrow' onClick={() => history().push(`/${team}/messages/@${m.username}`)}><span className='v'>{`@${m.username}${m.is_bot ? ' · bot' : ''}`}</span></div>)}</div>;
    } else if (tab === 'feeds') {
        body = <div className='c3-kv'>{rss}</div>;
    } else if (tab === 'pinned') {
        body = <div className='c3-kv'>{data.pinned.length ? data.pinned.map((p: any) => <div key={p.id} className='c3-kvrow' onClick={() => open(p)}><span className='v'>{p.message}</span></div>) : <div className='c3-kvrow'><span className='v'>{'No pinned posts'}</span></div>}</div>;
    } else if (tab === 'files') {
        body = <div className='c3-kv'>{data.files.length ? data.files.map((f: any) => <div key={f.id} className='c3-kvrow'><span className='v'><a href={`${(window as any).basename || ''}/api/v4/files/${f.id}`} target='_blank' rel='noreferrer'>{f.name}</a></span></div>) : <div className='c3-kvrow'><span className='v'>{'No files'}</span></div>}</div>;
    } else {
        // the stock dialogs stay the place to change things: these open them from the channel header
        const header = (id_: string) => {
            (document.getElementById('channelHeaderDropdownButton') || document.querySelector('[id^="channelHeaderDropdown"]') as any)?.click();
            setTimeout(() => (document.getElementById(id_) as HTMLElement | null)?.click(), 100);
        };
        body = (
            <div className='c3-kv'>
                <div className='c3-kvrow' onClick={() => header('channelSettings')}><span className='v'>{'Channel settings'}</span></div>
                <div className='c3-kvrow' onClick={() => header('channelNotificationPreferences')}><span className='v'>{'Notification preferences'}</span></div>
                <div
                    className='c3-kvrow c3-destructive'
                    data-testid='channel_info.leave'
                    onClick={() => window.confirm(`Leave ${display}?`) && leaveChannel(store, id)}
                >
                    <span className='v'>{'Leave channel'}</span>
                </div>
            </div>
        );
    }

    const tabs: Array<[string, string]> = [['about', 'About'], ...(isDM ? [] : [['members', `Members ${data.count}`] as [string, string]]), ['feeds', `Feeds ${feeds.length}`], ['pinned', `Pinned ${data.pinned.length}`], ['files', `Files ${data.files.length}`], ['settings', 'Settings']];
    const button = (icon: string, label: string, action: () => void) => <button type='button' onClick={action}><b>{icon}</b>{label}</button>;
    const teammate = isDM ? state.entities.users.profiles[teammateId(channel.name, state.entities.users.currentUserId)]?.username : '';

    return (
        <div className='c3-det' data-testid='c3-details'>
            <h2 data-testid='channel_info.c3.title'>{`# ${isDM ? teammate : group ? shortName(display) : display}`}</h2>
            <div className='c3-detpath'>{[group, stats && `● ${SEV_TEXT[stats.sev]}`].filter(Boolean).join(' · ') || '-'}</div>
            <div className='c3-btns'>
                {button(starred ? '★' : '☆', starred ? 'Unstar' : 'Star', () => toggleStar(store, id, tree))}
                {button(muted ? '🔔' : '🔕', muted ? 'Unmute' : 'Mute', () => setMuted(store, [id], !muted))}
                {button('👤+', 'Add', () => (window as any).WebappUtils.modals && store.dispatch((window as any).WebappUtils.modals.openModal({modalId: (window as any).WebappUtils.modals.ModalIdentifiers.CHANNEL_INVITE, dialogType: (window as any).Components.ChannelInviteModal, dialogProps: {channel}})))}
                {button('🔗', 'Link', () => copy(url))}
                {button('📡', 'RSS', () => feeds[0] && copy(feeds[0]))}
            </div>
            <div className='c3-tabs'>
                {tabs.map(([key, label]) => <button key={key} type='button' className={tab === key ? 'c3-on' : ''} data-testid={`channel_info.tab.${key}`} onClick={() => setTab(key)}>{label}</button>)}
            </div>
            {body}
        </div>
    );
}
