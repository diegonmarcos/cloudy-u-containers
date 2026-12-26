// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/sidebar.tsx
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// The dense sidebar of the approved mock: header totals, toolbar, filter chips, column heads, the folder tree with unlimited nesting
// among Favorites / custom categories / direct messages, the sync footer and the phone tab bar.

import {categoriesOf, chatPrefs, prefValue, treeOf, teammateId} from '../lib/model';
import {shortName} from '../lib/rows';
import {view} from '../lib/view';
import {parseCollapsed, toggledCollapsed, treePaths, PREF_CATEGORY, PREF_COLLAPSED} from '../lib/tree';

import {api, ensureStats, figures, history, openChannel, savePref, subscribe} from './api';
import {categorySheet, channelSheet, folderSheet} from './menus';
import {Columns, React, pressable} from './common';
import {addGroup} from './groups';
import {openPage} from './overlay';
import {ServerSelector} from './selector';
import {GROUP_TYPE, groupKey} from '../lib/grouped';

import type {Filter} from '../lib/types';

const CHIPS: Array<[Filter, string, string]> = [['all', 'All', 'channels'], ['unread', 'Unread', 'unread'], ['errors', 'Errors', 'errors'], ['mentions', '@', 'mentions'], ['muted', 'Muted', 'muted'], ['feeds', 'Feeds', 'feeds']];
const click = (label: string) => (document.querySelector(`[aria-label="${label}"]`) as HTMLElement | null)?.click();

export function makeSidebar(details: (id: string) => void) {
    return function Sidebar() {
        const {useStore, useSelector} = (window as any).ReactRedux;
        const store = useStore();
        // the slices the rows are made of
        const channels = useSelector((s: any) => s.entities.channels);
        const cats = useSelector((s: any) => s.entities.channelCategories);
        const preferences = useSelector((s: any) => s.entities.preferences.myPreferences);
        const users = useSelector((s: any) => s.entities.users.profiles);
        const teamId = useSelector((s: any) => s.entities.teams.currentTeamId);
        const [filter, setFilter] = React.useState('all' as Filter);
        const [, redraw] = React.useState(0);
        React.useEffect(() => {
            const off = subscribe(() => redraw((n: number) => n + 1));
            const timer = setInterval(() => redraw((n: number) => n + 1), 30000);
            return () => {
                off();
                clearInterval(timer);
            };
        }, []);
        const state = store.getState();
        const categories = React.useMemo(() => categoriesOf(store.getState()), [channels, cats, preferences, users, teamId]);
        React.useEffect(() => {
            ensureStats(categories.flatMap((c: any) => c.sortedChannels.map((ch: any) => ({id: ch.id, lastPostAt: c.lastPostAts.get(ch.id)}))));
        }, [categories]);
        const prefs = chatPrefs(state);
        const tree = treeOf(prefs);
        const {known, syncedAt} = figures();
        const unreadsOnTop = prefValue(state, 'sidebar_settings', 'show_unread_section') === 'true';
        const {items, totals} = view(categories, prefs, tree, filter, known, unreadsOnTop, Date.now());
        const errors1h = totals.errors1h;
        const paths = new Map(treePaths(tree?.nodes).map((p) => [p[p.length - 1].id, p.map((n) => n.label).join(' › ')]));
        const collapsed = parseCollapsed(prefs.find((p) => p.name === PREF_COLLAPSED)?.value);
        const team = state.entities.teams.teams[teamId]?.name;
        const indent = (n: number) => ({paddingLeft: 6 + (n * 12)});

        const rows = items.map((item: any, i: number) => {
            if (item.type === 'unreads_header') {
                return <div key='unreads' className='c3-row c3-fold c3-un' style={indent(0)}><span className='c3-car'/><span className='c3-nm'>{'UNREADS'}</span></div>;
            }
            if (item.type === 'folder') {
                const r = item.row;
                const note = [r?.subfolders, r?.byActivity && '⇅ activity', r?.errorsOnly && '⚑ errors only'].filter(Boolean).join(' ');
                const figs = r || {count: item.count, unread: item.unreadCount, mentions: item.mentions, alert: item.mentions > 0, age: '-'};
                return (
                    <div key={`f-${item.nodeId}`}>
                        <div
                            className={`c3-row c3-fold${item.unread ? ' c3-un' : ''}`}
                            style={indent(item.indent)}
                            role='treeitem'
                            tabIndex={0}
                            aria-expanded={!item.collapsed}
                            data-testid={`tree_folder.${item.nodeId}`}
                            data-depth={item.depth}
                            {...pressable(
                                () => savePref(store, PREF_CATEGORY, PREF_COLLAPSED, toggledCollapsed(collapsed, item.nodeId)),
                                (x, y) => folderSheet(store, {nodeId: item.nodeId, label: item.breadcrumb || item.label, path: paths.get(item.nodeId) || item.label, channelIds: item.channelIds, row: r}, x, y),
                            )}
                        >
                            <span className='c3-car'>{item.collapsed ? '▸' : '▾'}</span>
                            <span className='c3-nm'>{item.breadcrumb || item.label}{note && <span className='c3-path'>{note}</span>}</span>
                            <Columns row={figs}/>
                        </div>
                        {r?.preview && <div className='c3-prev' style={{paddingLeft: 24 + (item.indent * 12)}}>{r.preview}</div>}
                    </div>
                );
            }
            if (item.type === 'header') {
                const ids = categories.find((c: any) => c.category.id === item.categoryId)?.sortedChannels.map((c: any) => c.id) || [];
                const name = item.category.displayName;
                const listed = ids.length ? ids : items.filter((x: any) => x.type === 'channel' && x.categoryId === item.categoryId).map((x: any) => x.channelId);
                const unread = items.filter((x: any) => x.type === 'channel' && x.categoryId === item.categoryId).reduce((n: number, x: any) => n + (x.row?.unread || 0), 0);
                return (
                    <div
                        key={`h-${item.categoryId}`}
                        className={`c3-row c3-fold${unread ? ' c3-un' : ''}`}
                        style={indent(0)}
                        role='treeitem'
                        tabIndex={0}
                        data-testid={`category.${item.category.type}`}
                        data-category={item.categoryId}
                        {...pressable(
                            () => {
                                // a group heading is not a server category: its fold is a preference
                                if (item.category.type === GROUP_TYPE) {
                                    savePref(store, PREF_CATEGORY, PREF_COLLAPSED, toggledCollapsed(collapsed, groupKey(item.categoryId.split(':')[1])));
                                    return;
                                }
                                const cat = {...state.entities.channelCategories.byId[item.categoryId], collapsed: !item.category.collapsed};
                                store.dispatch({type: 'RECEIVED_CATEGORY', data: cat});
                                api('PUT', `/users/${state.entities.users.currentUserId}/teams/${teamId}/channels/categories/${item.categoryId}`, cat);
                            },
                            (x, y) => categorySheet(store, name, listed, x, y),
                        )}
                    >
                        <span className='c3-car'>{item.category.collapsed ? '▸' : '▾'}</span>
                        <span className='c3-nm'>{name}</span>
                        <Columns row={{count: listed.length, unread, mentions: 0, age: ''}}/>
                    </div>
                );
            }
            const ch = channels.channels[item.channelId];
            const r = item.row;
            const muted = channels.myMembers[item.channelId]?.notify_props?.mark_unread === 'mention';
            const other = ch.type === 'D' ? users[teammateId(ch.name, state.entities.users.currentUserId)]?.username : '';
            const name = item.depth === undefined ? (other || item.channel.displayName) : (r?.name || shortName(item.channel.displayName));
            const active = channels.currentChannelId === item.channelId;
            return (
                <div key={`c-${item.categoryId}-${item.channelId}-${i}`}>
                    <div
                        className={`c3-row c3-ch${r?.unread || r?.mentions ? ' c3-un' : ''}${active ? ' c3-active' : ''}${muted ? ' c3-mute' : ''}`}
                        style={indent(item.indent ?? 1)}
                        role='treeitem'
                        tabIndex={0}
                        data-testid={`channel.${ch.name}`}
                        onKeyDown={(e: any) => e.key === 'Enter' && openChannel(store, item.channelId)}
                        {...pressable(() => openChannel(store, item.channelId), (x, y) => channelSheet(store, item.channelId, x, y, details))}
                    >
                        <span className='c3-car'/>
                        <span className='c3-sym'>{ch.type === 'D' ? '@' : ch.type === 'G' ? '&' : ch.type === 'P' ? '🔒' : '#'}</span>
                        <span className='c3-nm'>{name}{muted && ' 🔕'}</span>
                        <Columns row={r || {unread: 0, mentions: 0, age: '-'}}/>
                    </div>
                    {r?.preview && <div className='c3-prev' style={{paddingLeft: 30 + ((item.indent ?? 1) * 12)}}>{r.preview}</div>}
                </div>
            );
        });

        const scrollTo = (selector: string) => document.querySelector(`.c3-list ${selector}`)?.scrollIntoView({block: 'start'});
        return (
            <div
                className='c3-side'
                data-testid='c3-sidebar'
            >
                <ServerSelector store={store}/>
                <div className='c3-totals' data-testid='c3_slack.header_totals'>
                    <button type='button' className='c3-servers-icon' data-testid='c3-servers-icon' title='Your servers' onClick={() => openPage({kind: 'servers'})}>{'▤'}</button>
                    <span><b>{totals.channels}</b>{' ch · '}<b>{totals.unread}</b>{' unread · '}<b>{errors1h}</b>{' errors 1h · '}<b>{totals.mentions}</b>{' @'}</span>
                </div>
                <div className='c3-tools'>
                    <button type='button' className='c3-jump' data-testid='c3-jump' onClick={() => document.getElementById('SidebarChannelNavigatorButton')?.click()}>{'Jump to… (⌘K)'}</button>
                    <button type='button' title='Add a Group' data-testid='c3_groups.add_group' onClick={() => addGroup(store)}>{'+'}</button>
                    <button type='button' title='You: profile, servers, stats' data-testid='c3-you' onClick={() => openPage({kind: 'profile'})}>{'☺'}</button>
                    <button type='button' title='Recent mentions' onClick={() => click('Recent mentions')}>{'@'}</button>
                    <button type='button' title='Threads' onClick={() => history().push(`/${team}/threads`)}>{'⌗'}</button>
                    <button type='button' title='Saved messages' onClick={() => click('Saved messages')}>{'🔖'}</button>
                    <button type='button' title='Settings' onClick={() => store.dispatch((window as any).WebappUtils.openUserSettings({isContentProductSettings: true}))}>{'⚙'}</button>
                </div>
                <div className='c3-chips'>
                    {CHIPS.map(([id, label, key]) => (
                        <button
                            key={id}
                            type='button'
                            className={`c3-chip${filter === id ? ' c3-on' : ''}`}
                            data-testid={`chip.${id}`}
                            onClick={() => setFilter(id)}
                        >
                            {label}<i>{(totals as any)[key]}</i>
                        </button>
                    ))}
                </div>
                <div className='c3-colh'><span className='c1'>{'Folder / channel'}</span><span className='c2'>{'ch'}</span><span className='c3'>{'unread'}</span><span className='c4'>{'last'}</span></div>
                <div className='c3-list' role='tree'>{rows}</div>
                <div className='c3-foot' data-testid='c3_slack.footer'>
                    <span>{syncedAt ? `synced ${new Date(syncedAt).toTimeString().slice(0, 8)} · cache ${Math.max(0, Math.round((Date.now() - syncedAt) / 1000))} s` : 'synced -'}</span>
                    <span>{`tree v${totals.tree ?? '-'}`}</span>
                </div>
                <div className='c3-tabbar'>
                    <button type='button' className='c3-on' onClick={() => scrollTo('.c3-row')}><b>{'⌂'}</b>{'Home'}</button>
                    <button type='button' onClick={() => scrollTo('[data-testid="category.direct_messages"]')}><b>{'✉'}</b>{'DMs'}</button>
                    <button type='button' onClick={() => click('Recent mentions')}><b>{'🔔'}</b>{'Activity'}{totals.mentions > 0 && <span className='c3-pill c3-alert'>{totals.mentions}</span>}</button>
                    <button type='button' data-testid='c3-tab-you' onClick={() => openPage({kind: 'profile'})}><b>{'☺'}</b>{'You'}</button>
                </div>
            </div>
        );
    };
}
