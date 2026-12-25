// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/test/servers.test.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2405 server records and what a status dot says.

import {browserServer, dot, record, urlsOf} from '../src/lib/servers';

const server = record({id: 'c', name: 'Chat', mesh: 'chat.mesh.example.com', public: 'https://chat.example.com/x'})!;

describe('server records', () => {
    it('normalises the URLs and keeps every edited field', () => {
        expect(server).toEqual({id: 'c', name: 'Chat', mesh: 'https://chat.mesh.example.com', public: 'https://chat.example.com', route: 'auto', notify: true, login: ''});
        expect(record({...server, route: 'public', notify: false, login: ' me '})).toEqual({...server, route: 'public', notify: false, login: 'me'});
        expect(record({name: 'x', public: 'ftp://no'})).toBeNull();
        expect(record({public: 'x.example.com', route: 'mesh'})!.route).toBe('auto');
    });

    it('tries mesh first, then public', () => {
        expect(urlsOf(server)).toEqual([server.mesh, server.public]);
        expect(urlsOf({...server, route: 'public'})).toEqual([server.public]);
    });

    it('is down only when every route in use was asked and failed', () => {
        expect(dot(server, {[server.mesh]: {ok: false}, [server.public]: {ok: false}})).toBe('down');
        expect(dot(server, {[server.mesh]: {ok: false}, [server.public]: {ok: true}})).toBe('up');
        expect(dot(server, {[server.mesh]: {ok: false}, [server.public]: {ok: null}})).toBe('unknown');
        expect(dot(server, {[server.mesh]: {ok: false}})).toBe('unknown');
        expect(dot(server, {})).toBe('unknown');
    });

    it('a browser knows the server it is on', () => {
        expect(browserServer('https://chat.example.com', 'https://chat.example.com', 'C')).toMatchObject({mesh: '', public: 'https://chat.example.com'});
        expect(browserServer('https://chat.mesh.example.com', 'https://chat.example.com', 'C')).toMatchObject({mesh: 'https://chat.mesh.example.com', public: 'https://chat.example.com'});
    });
});
