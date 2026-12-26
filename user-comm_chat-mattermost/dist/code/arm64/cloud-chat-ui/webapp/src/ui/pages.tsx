// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/pages.tsx
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2405 Your servers, one server's full page (editable, real status) and Profile (with Servers, Stats and the phone app's settings).

import {categoriesOf, chatPrefs, treeOf} from '../lib/model';
import {movesFromPreferences, parseCollapsed, treePaths, PREF_CATEGORY, PREF_COLLAPSED} from '../lib/tree';
import {dot, routeOf, urlsOf, type Server} from '../lib/servers';
import {unreadGroups, unreadProjects, type UnreadGroup} from '../lib/unread';

import {api, base, figures, history, openChannel, savePref} from './api';
import {React} from './common';
import {closeAll, onPop, openPage, closePage, topPage, subscribePages, Form, PageFrame} from './overlay';
import {hasShell, post, probe, probes, removeServer, saveServer, servers, shellState, subscribeShell} from './shell';

export const useRedraw = () => {
    const [, redraw] = React.useState(0);
    React.useEffect(() => {
        const fn = () => redraw((n: number) => n + 1);
        const offs = [subscribePages(fn), subscribeShell(fn)];
        const timer = setInterval(fn, 5000);
        return () => {
            offs.forEach((off) => off());
            clearInterval(timer);
        };
    }, []);
};

export const siteServers = (store: any) => {
    const c = store.getState().entities.general.config;
    return servers(c.SiteURL, c.SiteName || 'Mattermost');
};
export const activeId = (list: Server[]) => shellState()?.active.id || list[0]?.id;
export const activeUrl = () => shellState()?.active.url || window.location.origin;
const at = (ms?: number) => (ms ? new Date(ms).toLocaleTimeString() : '-');

/** Probes every route once when it first shows, and again on request. */
export function useProbes(list: Server[]) {
    const urls = [...new Set(list.flatMap((s) => [s.mesh, s.public]).filter(Boolean))].join(' ');
    React.useEffect(() => {
        urls.split(' ').filter(Boolean).forEach(probe);
    }, [urls]);
}

export function ServerList({store}: {store: any}) {
    const list = siteServers(store);
    useProbes(list);
    const add = () => openPage({kind: 'form', title: 'Add a server', fields: [{key: 'name', label: 'Display name', value: ''}, {key: 'mesh', label: 'Mesh URL', value: ''}, {key: 'public', label: 'Public URL', value: ''}], submit: (v) => (saveServer(v, list) ? null : 'Give at least one server address')});
    return (
        <>
            {list.map((s) => {
                const state = dot(s, probes);
                const {route, ms} = routeOf(s, probes, s.id === activeId(list) ? activeUrl() : undefined);
                return (
                    <button type='button' key={s.id} className='c3-srow' data-testid={`server.${s.id}`} data-status={state} onClick={() => openPage({kind: 'server', id: s.id})}>
                        <span className={`c3-dot c3-${state}`} title={state}/>
                        <span><b>{s.name}</b><i>{urlsOf(s).map((u) => u.split('://')[1]).join(' · ')}</i><i data-testid={`server.route.${s.id}`}>{`${route} route · ${ms === undefined ? 'latency unknown' : `${ms} ms`}`}</i></span>
                        <span className='c3-tag'>{s.id === activeId(list) ? 'in use' : state}</span>
                    </button>
                );
            })}
            <button type='button' className='c3-primary' data-testid='server.add' onClick={add}>{'+ Add a server'}</button>
        </>
    );
}

function ServerPage({store, id}: {store: any; id: string}) {
    const list = siteServers(store);
    const server = list.find((s) => s.id === id);
    const [draft, setDraft] = React.useState(server);
    const [saved, setSaved] = React.useState('');
    const [plugin, setPlugin] = React.useState(null);
    const current = id === activeId(list);
    useProbes(server ? [server] : []);
    React.useEffect(() => {
        setDraft(server);
    }, [JSON.stringify(server)]);
    React.useEffect(() => {
        if (current) {
            api('GET', '/plugins/webapp').then((all: any[]) => setPlugin(all.find((p) => p.id === 'cloud-chat-ui')?.version || 'not enabled')).catch((e) => setPlugin(`unknown: ${e.message}`));
        }
    }, [current]);
    if (!server || !draft) {
        return <p>{'This server was removed.'}</p>;
    }
    const state = store.getState();
    const me = state.entities.users.profiles[state.entities.users.currentUserId];
    const socket = state.websocket || {};
    const rows: Array<[string, string, string]> = [];
    for (const [route, url] of [['mesh', server.mesh], ['public', server.public]]) {
        const p = url ? probes[url] : undefined;
        const text = !url ? 'not set' : !p ? 'asking…' : p.ok ? `reachable in ${p.ms} ms` : p.ok === null ? 'unknown' : `unreachable after ${p.ms} ms`;
        rows.push([`${route}`, `${route} route`, text + (p?.error ? `: ${p.error}` : '')]);
    }
    const version = urlsOf(server).map((u) => probes[u]?.version).find(Boolean) || (current ? state.entities.general.config.Version : '');
    const elsewhere = 'sign in on this server to read it';
    rows.push(
        ['route', 'Route in use', current ? `${activeUrl() === server.mesh ? 'mesh' : activeUrl() === server.public ? 'public' : 'other'} · ${activeUrl()}` : 'not the server in use'],
        ['version', 'Mattermost', version || 'unknown'],
        ['plugin', 'cloud-chat-ui', current ? (plugin ? `${plugin}${/^\d/.test(plugin) ? ' · enabled' : ''}` : 'asking…') : elsewhere],
        ['websocket', 'Websocket', current ? (socket.connected ? `connected since ${at(socket.lastConnectAt)}` : `disconnected since ${at(socket.lastDisconnectAt)}`) : elsewhere],
        ['sync', 'Last sync', current ? at(figures().syncedAt) : elsewhere],
        ['user', 'Logged in', current && me ? `${me.username} (${me.email || 'no email'})` : elsewhere],
    );
    if (shellState()) {
        rows.push(['tunnel', 'Phone tunnel', shellState()!.tunnel ? 'a VPN is up' : 'no VPN: mesh names do not resolve']);
    }
    const field = (key: keyof Server, label: string) => (
        <label className='c3-field'>
            {label}
            <input data-testid={`server.field.${key}`} value={draft[key] as string} onChange={(e: any) => setDraft({...draft, [key]: e.target.value})}/>
        </label>
    );
    const submit = (e: any) => {
        e.preventDefault();
        setSaved(saveServer(draft, list) ? 'Saved' : 'Give at least one server address');
    };
    return (
        <>
            <div className='c3-kv'>
                {rows.map(([key, label, value]) => (
                    <div key={key} className='c3-kvrow' data-testid={`server.status.${key}`}><span className='k'>{label}</span><span className='v'>{value}</span></div>
                ))}
            </div>
            <button type='button' className='c3-primary' data-testid='server.check' onClick={() => [server.mesh, server.public].filter(Boolean).forEach(probe)}>{'Check again'}</button>
            <form onSubmit={submit}>
                {field('name', 'Display name')}
                {field('mesh', 'Mesh URL')}
                {field('public', 'Public URL')}
                <label className='c3-field'>
                    {'Default route'}
                    <select data-testid='server.field.route' value={draft.route} onChange={(e: any) => setDraft({...draft, route: e.target.value})}>
                        <option value='auto'>{'Mesh first, public fallback'}</option>
                        <option value='mesh'>{'Mesh only'}</option>
                        <option value='public'>{'Public only'}</option>
                    </select>
                </label>
                <label className='c3-check-row'>
                    <input type='checkbox' data-testid='server.field.notify' checked={draft.notify} onChange={(e: any) => setDraft({...draft, notify: e.target.checked})}/>
                    {'Notifications from this server on the phone'}
                </label>
                {field('login', 'Login identity (used for the automatic sign-in)')}
                <button type='submit' className='c3-primary' data-testid='server.save'>{'Save'}</button>
                <span role='status' data-testid='server.saved'>{saved}</span>
            </form>
            {current && <button type='button' className='c3-link' data-testid='server.notification_settings' onClick={() => store.dispatch((window as any).WebappUtils.openUserSettings({isContentProductSettings: true}))}>{'Account notification settings'}</button>}
            {!current && hasShell() && <button type='button' className='c3-primary' data-testid='server.use' onClick={() => post({type: 'useServer', id})}>{'Use this server'}</button>}
            {!current && !hasShell() && <a className='c3-link' href={urlsOf(server)[0]}>{'Open this server'}</a>}
            {list.length > 1 && !current && (
                <button type='button' className='c3-destructive' data-testid='server.remove' onClick={() => window.confirm(`Remove ${server.name}?`) && (removeServer(id, list), closePage())}>{'Remove server'}</button>
            )}
        </>
    );
}

/** Horizontal bars in one hue with the count on each, grouped by folder, largest first; the same figures as a table. */
export function Stats({store}: {store: any}) {
    const [table, setTable] = React.useState(false);
    const state = store.getState();
    const prefs = chatPrefs(state);
    const groups = unreadGroups(categoriesOf(state), treeOf(prefs), movesFromPreferences(prefs));
    const projects = unreadProjects(groups);
    const max = Math.max(1, ...projects.map((p) => p.count));
    const open = (id: string) => {
        closeAll(() => openChannel(store, id));
    };
    const openGroup = (g: UnreadGroup) => {
        const collapsed = parseCollapsed(prefs.find((p) => p.name === PREF_COLLAPSED)?.value);
        const path = treePaths(treeOf(prefs)?.nodes).find((p) => p[p.length - 1].id === g.id) || [];
        path.forEach((n) => collapsed.delete(n.id));
        if (g.kind === 'folder') {
            savePref(store, PREF_CATEGORY, PREF_COLLAPSED, JSON.stringify([...collapsed].sort()));
        }
        closeAll(() => {
            store.dispatch({type: 'OPEN_LHS'});
            setTimeout(() => document.querySelector(g.kind === 'folder' ? `[data-testid="tree_folder.${g.id}"]` : `[data-category="${g.id}"]`)?.scrollIntoView({block: 'start'}), 300);
        });
    };
    const bar = (key: string, label: string, count: number, onClick: () => void, child?: boolean) => (
        <button type='button' key={key} className={`c3-bar${child ? ' c3-child' : ''}`} data-testid={`stats.${key}`} data-count={count} onClick={onClick}>
            <span className='l'>{label}</span>
            <span className='t'><span style={{width: `${Math.max(2, Math.round((count / max) * 100))}%`}}/></span>
            <span className='n'>{count}</span>
        </button>
    );
    return (
        <section data-testid='c3-stats'>
            <h3>{'Stats'}<button type='button' data-testid='stats.toggle' onClick={() => setTable(!table)}>{table ? 'Chart' : 'Table'}</button></h3>
            {!groups.length && <p>{'No unread messages.'}</p>}
            {table && groups.length > 0 && (
                <table className='c3-table' data-testid='stats.table'>
                    <thead><tr><th>{'Project'}</th><th>{'Category'}</th><th>{'Channel'}</th><th>{'Unread'}</th></tr></thead>
                    <tbody>{projects.flatMap((p) => p.groups.flatMap((g) => g.channels.map((c) => <tr key={c.id}><td>{p.label}</td><td>{g.label}</td><td>{c.name}</td><td>{c.count}</td></tr>)))}</tbody>
                </table>
            )}
            {!table && projects.map((p) => (
                <div key={p.label} data-testid='stats.projectblock'>
                    {bar(`project.${p.label}`, p.label, p.count, () => openGroup(p.groups[0]))}
                    {p.groups.map((g) => (
                        <div key={g.id}>
                            {bar(`group.${g.id}`, g.label, g.count, () => openGroup(g), true)}
                            {g.channels.map((c) => bar(`channel.${c.id}`, c.name, c.count, () => open(c.id), true))}
                        </div>
                    ))}
                </div>
            ))}
        </section>
    );
}

function Profile({store}: {store: any}) {
    const state = store.getState();
    const me = state.entities.users.profiles[state.entities.users.currentUserId];
    const status = state.entities.users.statuses?.[me?.id] || 'offline';
    const shell = shellState();
    const settings = (isContentProductSettings: boolean) => store.dispatch((window as any).WebappUtils.openUserSettings({isContentProductSettings}));
    const setStatus = (value: string) => api('PUT', `/users/${me.id}/status`, {user_id: me.id, status: value});
    const custom = () => openPage({kind: 'form', title: 'Custom status', fields: [{key: 'emoji', label: 'Emoji name', value: 'speech_balloon'}, {key: 'text', label: 'Status text (empty clears it)', value: ''}], submit: async (v) => {
        try {
            await api(v.text ? 'PUT' : 'DELETE', `/users/${me.id}/status/custom`, v.text ? {emoji: v.emoji, text: v.text} : undefined);
            return null;
        } catch (e: any) {
            return e.message;
        }
    }});
    const logout = async () => {
        if (window.confirm('Log out?')) {
            await api('POST', '/users/logout', {});
            window.location.assign(`${base()}/login`);
        }
    };
    return (
        <>
            <div className='c3-me'>
                <img alt='' src={`${base()}/api/v4/users/${me?.id}/image`}/>
                <span><b>{me?.username}</b><i>{status}</i></span>
            </div>
            <div className='c3-btns' role='group' aria-label='Status'>
                {['online', 'away', 'dnd', 'offline'].map((v) => <button type='button' key={v} data-testid={`profile.status.${v}`} onClick={() => setStatus(v)}>{v}</button>)}
            </div>
            <button type='button' className='c3-item' data-testid='profile.custom_status' onClick={custom}>{'Set a custom status'}</button>
            <button type='button' className='c3-item' data-testid='profile.your_profile' onClick={() => settings(false)}>{'Your profile'}</button>
            <button type='button' className='c3-item' data-testid='profile.settings' onClick={() => settings(true)}>{'Settings'}</button>
            <button type='button' className='c3-item c3-destructive' data-testid='profile.logout' onClick={logout}>{'Log out'}</button>
            <section data-testid='profile.servers'>
                <h3>{'Servers'}</h3>
                <ServerList store={store}/>
            </section>
            <Stats store={store}/>
            {shell && (
                <section data-testid='profile.phone'>
                    <h3>{'Phone app'}</h3>
                    <button type='button' className='c3-item' data-testid='phone.lock' onClick={() => post({type: 'lock', on: !shell.lock})}>{`App lock (fingerprint or PIN): ${shell.lock ? 'on' : 'off'}`}</button>
                    <button type='button' className='c3-item' data-testid='phone.settings' onClick={() => post({type: 'configs', page: 'general'})}>{'App settings: permissions, storage, battery, logs'}</button>
                    <button type='button' className='c3-item' data-testid='phone.about' onClick={() => post({type: 'configs', page: 'about'})}>{'About and updates'}</button>
                </section>
            )}
        </>
    );
}

export function Pages() {
    const store = (window as any).ReactRedux.useStore();
    useRedraw();
    React.useEffect(() => {
        const pop = (e: PopStateEvent) => onPop(e.state);
        const key = (e: KeyboardEvent) => e.key === 'Escape' && topPage() && !document.querySelector('.c3-overlay') && closePage();
        window.addEventListener('popstate', pop);
        window.addEventListener('keydown', key);
        return () => {
            window.removeEventListener('popstate', pop);
            window.removeEventListener('keydown', key);
        };
    }, []);
    const page = topPage();
    if (!page) {
        return null;
    }
    if (page.kind === 'form') {
        return <Form key={page.title} page={page}/>;
    }
    if (page.kind === 'server') {
        const name = siteServers(store).find((s) => s.id === page.id)?.name || page.id;
        return <PageFrame title={name} testid='c3-server-page'><ServerPage key={page.id} store={store} id={page.id}/></PageFrame>;
    }
    if (page.kind === 'servers') {
        return <PageFrame title='Your servers' testid='c3-servers'><ServerList store={store}/></PageFrame>;
    }
    return <PageFrame title='You' testid='c3-profile'><Profile store={store}/></PageFrame>;
}
