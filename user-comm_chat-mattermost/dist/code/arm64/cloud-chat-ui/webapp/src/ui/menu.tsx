// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/menu.tsx
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// The one menu of the sidebar (channel row, folder, category header): the mock's sheet at the bottom on a phone, at the pointer on
// desktop. A press that starts outside it, Esc and Back close it; the row underneath never receives that press.

import {React} from './common';

export type Item = {id: string; icon: string; text: string; action: () => void; group?: string; destructive?: boolean; indent?: number};
export type Sheet = {title: string; tile: string; subtitle?: string; state?: string[]; stats?: Array<[string, string]>; items: Item[]; grid?: boolean; x: number; y: number};

let sheet: Sheet | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export function openSheet(next: Sheet) {
    const was = sheet;
    sheet = next;
    if (!was && !window.history.state?.c3menu) {
        window.history.pushState({...window.history.state, c3menu: true}, '');
    }
    emit();
}

export function closeSheet(fromBack = false) {
    if (!sheet) {
        return;
    }
    sheet = null;
    emit();
    if (!fromBack && window.history.state?.c3menu) {
        window.history.back();
    }
}

export function MenuRoot() {
    const [, redraw] = React.useState(0);
    const down = React.useRef(false);
    const box = React.useRef(null);
    React.useEffect(() => {
        const fn = () => redraw((n: number) => n + 1);
        listeners.add(fn);
        const key = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && sheet) {
                e.stopPropagation();
                e.preventDefault();
                closeSheet();
            }
        };
        const back = () => closeSheet(true);
        window.addEventListener('keydown', key, true);
        window.addEventListener('popstate', back);
        return () => {
            listeners.delete(fn);
            window.removeEventListener('keydown', key, true);
            window.removeEventListener('popstate', back);
        };
    }, []);
    React.useLayoutEffect(() => {
        const el = box.current as any;
        if (!el || !sheet) {
            return;
        }
        if (window.innerWidth > 768) {
            const r = el.getBoundingClientRect();
            el.style.left = `${Math.max(8, Math.min(sheet.x, window.innerWidth - r.width - 8))}px`;
            el.style.top = `${Math.max(8, Math.min(sheet.y, window.innerHeight - r.height - 8))}px`;
        } else {
            el.style.left = '';
            el.style.top = '';
        }
    });
    if (!sheet) {
        return null;
    }
    const s = sheet;
    const groups: Item[][] = [];
    for (const item of s.items) {
        const last = groups[groups.length - 1];
        if (last && last[0].group === item.group) {
            last.push(item);
        } else {
            groups.push([item]);
        }
    }
    const stop = (e: any) => {
        e.preventDefault();
        e.stopPropagation();
    };
    return (
        <div
            className='c3-overlay'
            data-testid='c3-menu-overlay'
            onPointerDown={(e: any) => {
                down.current = e.target === e.currentTarget;
                e.stopPropagation();
            }}
            onClick={(e: any) => {
                e.stopPropagation();
                if (e.target === e.currentTarget && down.current) {
                    closeSheet();
                }
                down.current = false;
            }}
            onContextMenu={stop}
        >
            <div
                className='c3-sheet'
                role='menu'
                data-testid='channel_menu'
                ref={box}
            >
                <div className='c3-grab'/>
                <div className='c3-sh-head'>
                    <div className='c3-tile'>{s.tile}</div>
                    <div>
                        <div className='c3-sh-title'>{s.title}</div>
                        <div className='c3-sh-sub'>{s.subtitle}</div>
                    </div>
                </div>
                {s.state && <div className='c3-state'>{s.state.map((v) => <span key={v}>{v}</span>)}</div>}
                {s.stats && <div className='c3-stats'>{s.stats.map(([v, k]) => <div key={k}><b>{v}</b>{k}</div>)}</div>}
                <div className='c3-scroll'>
                    {groups.map((g) => (
                        <div
                            key={g[0].id}
                            className={`c3-acts${s.grid ? ' c3-grid' : ''}`}
                        >
                            {g.map((item) => (
                                <button
                                    key={item.id}
                                    type='button'
                                    role='menuitem'
                                    className={`c3-act${item.destructive ? ' c3-destructive' : ''}`}
                                    data-testid={`channel_menu.${item.id}`}
                                    style={item.indent ? {paddingLeft: 14 + (item.indent * 14)} : undefined}
                                    onClick={(e: any) => {
                                        stop(e);
                                        const was = sheet;
                                        item.action();
                                        // an action that opened the next sheet (move to folder) keeps it
                                        if (sheet === was) {
                                            closeSheet();
                                        }
                                    }}
                                >
                                    <span className='c3-ico'>{item.icon}</span>{item.text}
                                </button>
                            ))}
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}
