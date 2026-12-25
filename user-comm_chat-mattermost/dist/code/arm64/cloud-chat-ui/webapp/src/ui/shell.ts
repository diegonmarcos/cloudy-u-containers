// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/shell.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// The phone shell's side of the page (window.c3Native, MainActivity.kt): its state, the server records it keeps and real probes of
// routes. In a browser there is no shell: the records live in localStorage and only this origin can be asked for certain.

import {browserServer, record, type Probe, type Server} from '../lib/servers';

const KEY = 'c3_servers';
const w = () => window as any;

export type ShellState = {lock: boolean; share: string; active: {id: string; url: string; route: string}; tunnel: boolean; servers: Server[]};

let state: ShellState | null = null;
export const probes: Record<string, Probe | undefined> = {};
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());
export const subscribeShell = (fn: () => void) => {
    listeners.add(fn);
    return () => {
        listeners.delete(fn);
    };
};

export const hasShell = () => Boolean(w().c3Native);
export const shellState = () => state;
export const post = (message: Record<string, unknown>) => w().c3Native?.postMessage(JSON.stringify(message));

export function onShellMessage(data: string, onShare: (text: string) => void) {
    const m = JSON.parse(data);
    if (m.type === 'state') {
        const fresh = m.share && m.share !== state?.share;
        state = m;
        if (fresh) {
            onShare(m.share);
        }
    } else if (m.type === 'probe') {
        probes[m.url] = {ok: m.ok, ms: m.ms, version: m.version, error: m.error};
    }
    emit();
}

export function startShell(onShare: (text: string) => void) {
    if (!hasShell()) {
        return;
    }
    w().c3Native.onmessage = (e: {data: string}) => onShellMessage(e.data, onShare);
    post({type: 'ready'});
}

export function servers(siteUrl: string, siteName: string): Server[] {
    if (state) {
        return state.servers;
    }
    const here = browserServer(window.location.origin, siteUrl || window.location.origin, siteName);
    let saved: Server[] = [];
    try {
        saved = JSON.parse(window.localStorage.getItem(KEY) || '[]');
    } catch {
        saved = [];
    }
    return [saved.find((s) => s.id === here.id) || here, ...saved.filter((s) => s.id !== here.id)];
}

function store(list: Server[]) {
    window.localStorage.setItem(KEY, JSON.stringify(list));
    emit();
}

/** False when the form holds no usable URL. */
export function saveServer(input: Partial<Server>, all: Server[]): boolean {
    const next = record(input);
    if (!next) {
        return false;
    }
    if (state) {
        post({type: 'saveServer', server: next});
    } else {
        store([...all.filter((s) => s.id !== next.id), next]);
    }
    return true;
}

export function removeServer(id: string, all: Server[]) {
    if (state) {
        post({type: 'removeServer', id});
    } else {
        store(all.filter((s) => s.id !== id));
    }
}

/** Asks one route: the shell from the phone, else this browser (another origin may refuse to be read: unknown, not down). */
export async function probe(url: string) {
    if (state) {
        post({type: 'probe', url});
        return;
    }
    const started = Date.now();
    const same = url === window.location.origin;
    try {
        const r = await fetch(`${url}/api/v4/system/ping`, {cache: 'no-store'});
        const body = await r.json();
        const version = (r.headers.get('X-Version-Id') || '').split('.').slice(0, 3).join('.');
        probes[url] = {ok: r.ok && body.status === 'OK', ms: Date.now() - started, version, error: r.ok ? '' : `HTTP ${r.status}`};
    } catch (e: any) {
        probes[url] = same ? {ok: false, ms: Date.now() - started, error: String(e?.message || e)} : {ok: null, error: `this browser cannot ask ${url}: ${e?.message || e}`};
    }
    emit();
}
