// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/overlay.tsx
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// The full pages over the web client (servers, one server, profile, a small form). Opening one adds a history entry, so Back, Esc and
// the close button all leave it the same way; a menu sheet opened above keeps its own entry.

import {React} from './common';

export type Field = {key: string; label: string; value: string};
export type Page = {kind: 'servers'} | {kind: 'profile'} | {kind: 'server'; id: string} | {kind: 'form'; title: string; fields: Field[]; submit: (values: Record<string, string>) => Promise<string | null> | string | null};

// Each open page has a key, and each history entry names the keys open at that point: Back closes what its entry does not name (an
// entry left by an earlier load of the page names none of these).
let stack: Array<{key: string; page: Page}> = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export const topPage = () => stack[stack.length - 1]?.page;
export const subscribePages = (fn: () => void) => {
    listeners.add(fn);
    return () => {
        listeners.delete(fn);
    };
};

export function openPage(page: Page) {
    stack = [...stack, {key: `${Date.now()}.${Math.random()}`, page}];
    window.history.pushState({...window.history.state, c3menu: false, c3pages: stack.map((p) => p.key)}, '');
    emit();
}

export const closePage = () => window.history.back();

export function onPop(state: any) {
    const open: string[] = state?.c3pages || [];
    const kept = stack.filter((p) => open.includes(p.key));
    if (kept.length < stack.length) {
        stack = kept;
        emit();
    }
}

/** Leaves every page at once; [then] runs when history has gone back (going to a channel before that would be undone by it). */
export function closeAll(then: () => void) {
    const depth = stack.length;
    if (!depth) {
        then();
        return;
    }
    stack = [];
    emit();
    window.addEventListener('popstate', () => setTimeout(then), {once: true});
    window.history.go(-depth);
}

export function PageFrame({title, testid, children}: {title: string; testid: string; children: any}) {
    return (
        <div className='c3-page' data-testid={testid}>
            <div className='c3-ph'>
                <button type='button' data-testid='c3-page-close' title='Back' onClick={closePage}>{'←'}</button>
                <b>{title}</b>
            </div>
            <div className='c3-pb'>{children}</div>
        </div>
    );
}

export function Form({page}: {page: Extract<Page, {kind: 'form'}>}) {
    const [values, setValues] = React.useState(Object.fromEntries(page.fields.map((f) => [f.key, f.value])));
    const [error, setError] = React.useState('');
    const send = async (e: any) => {
        e.preventDefault();
        const failed = await page.submit(values);
        if (failed) {
            setError(failed);
        } else {
            closePage();
        }
    };
    return (
        <PageFrame title={page.title} testid='c3-form'>
            <form onSubmit={send}>
                {page.fields.map((f) => (
                    <label key={f.key} className='c3-field'>
                        {f.label}
                        <input data-testid={`c3-form.${f.key}`} value={values[f.key]} onChange={(e: any) => setValues({...values, [f.key]: e.target.value})}/>
                    </label>
                ))}
                {error && <div className='c3-err' role='alert'>{error}</div>}
                <button type='submit' className='c3-primary' data-testid='c3-form.save'>{'Save'}</button>
            </form>
        </PageFrame>
    );
}
