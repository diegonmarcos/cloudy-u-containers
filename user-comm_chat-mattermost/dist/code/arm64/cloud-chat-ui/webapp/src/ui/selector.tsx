// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/selector.tsx
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2457 the server selector at the top of the left pane (phone and desktop): every server with its status dot and route. A tap on
// another server switches to it; a tap on the one in use, or on ›, opens its server page.

import {dot, routeOf, urlsOf, type Server} from '../lib/servers';

import {React} from './common';
import {openPage} from './overlay';
import {activeId, activeUrl, siteServers, useProbes, useRedraw} from './pages';
import {hasShell, post, probes} from './shell';

export function ServerSelector({store}: {store: any}) {
    useRedraw();
    const list = siteServers(store);
    useProbes(list);
    const current = activeId(list);
    const page = (s: Server) => openPage({kind: 'server', id: s.id});
    const tap = (s: Server) => {
        if (s.id === current) {
            page(s);
        } else if (hasShell()) {
            post({type: 'useServer', id: s.id});
        } else {
            window.location.assign(urlsOf(s)[0]);
        }
    };
    return (
        <div className='c3-servers' data-testid='c3-server-selector'>
            {list.map((s) => {
                const state = dot(s, probes);
                const {route, ms} = routeOf(s, probes, s.id === current ? activeUrl() : undefined);
                return (
                    <div key={s.id} className={`c3-srv${s.id === current ? ' c3-on' : ''}`}>
                        <button type='button' data-testid={`selector.${s.id}`} data-status={state} title={s.id === current ? 'In use: open its page' : 'Switch to this server'} onClick={() => tap(s)}>
                            <span className={`c3-dot c3-${state}`}/>
                            <b>{s.name}</b>
                            <i>{ms === undefined ? route : `${route} · ${ms} ms`}</i>
                        </button>
                        <button type='button' data-testid={`selector.page.${s.id}`} title='Server page' onClick={() => page(s)}>{'›'}</button>
                    </div>
                );
            })}
        </div>
    );
}
