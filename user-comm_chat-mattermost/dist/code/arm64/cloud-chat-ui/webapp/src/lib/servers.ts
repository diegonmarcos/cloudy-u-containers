// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/lib/servers.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2405 a server record and what its status says. The same shape the shell keeps (Servers.kt). Pure.

export type Route = 'auto' | 'mesh' | 'public';
export type Server = {id: string; name: string; mesh: string; public: string; route: Route; notify: boolean; login: string};

/** One real answer of one route; ok null = it could not be asked (which is not the same as down). */
export type Probe = {ok: boolean | null; ms?: number; version?: string; error?: string};

export function serverUrl(input: string): string {
    const text = (input || '').trim();
    if (!text) {
        return '';
    }
    try {
        const u = new URL(text.includes('://') ? text : `https://${text}`);
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : '';
    } catch {
        return '';
    }
}

/** An edited form as a record, or null when neither URL is one. */
export function record(input: Partial<Server>): Server | null {
    const mesh = serverUrl(input.mesh || '');
    const pub = serverUrl(input.public || '');
    const first = mesh || pub;
    if (!first) {
        return null;
    }
    const host = first.split('://')[1];
    const route = (input.route === 'mesh' && mesh) || (input.route === 'public' && pub) ? input.route as Route : 'auto';
    return {id: input.id || host, name: (input.name || '').trim() || host, mesh, public: pub, route, notify: input.notify !== false, login: (input.login || '').trim()};
}

export const urlsOf = (s: Server) => (s.route === 'mesh' ? [s.mesh] : s.route === 'public' ? [s.public] : [s.mesh, s.public]).filter(Boolean);

/** Green when a route in use answers, red only when every one was asked and failed, else unknown. */
export function dot(s: Server, probes: Record<string, Probe | undefined>): 'up' | 'down' | 'unknown' {
    const answers = urlsOf(s).map((u) => probes[u]?.ok);
    if (answers.includes(true)) {
        return 'up';
    }
    return answers.length && answers.every((a) => a === false) ? 'down' : 'unknown';
}

/** What a browser knows without the shell: the server it is on. */
export function browserServer(origin: string, siteUrl: string, siteName: string): Server {
    const onMesh = new URL(origin).hostname.includes('.mesh.');
    return record({name: siteName, mesh: onMesh ? origin : '', public: onMesh ? siteUrl : origin})!;
}

/** The route a server is reached by, and how long its probe took. The server in use says the route it really is on; another one says
 *  the first of its routes that answered. */
export function routeOf(s: Server, probes: Record<string, Probe | undefined>, inUse?: string): {route: string; ms?: number} {
    const url = (inUse && [s.mesh, s.public].includes(inUse) ? inUse : urlsOf(s).find((u) => probes[u]?.ok)) || '';
    const route = url ? (url === s.mesh ? 'mesh' : 'public') : s.route === 'auto' ? [s.mesh && 'mesh', s.public && 'public'].filter(Boolean).join('/') : s.route;
    return {route, ms: probes[url]?.ok ? probes[url]!.ms : undefined};
}
