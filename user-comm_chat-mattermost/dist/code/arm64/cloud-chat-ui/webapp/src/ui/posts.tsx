// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/posts.tsx
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2087 polls and #2243 check lists as their own post types. The post props are the storage and the bridge is the only writer: a press
// is the standard interactive-message call, so the vote reaches its sender (Telegram relay, session poll-answer route).

import {barFraction, myChoices, parseC3Poll, percent, pollActionIds, showResults, tally, totalVoters, votePresses, withMyVote} from '../lib/poll';
import {canAdd, canMark, doneCount, parseC3CheckList} from '../lib/checklist';

import {api} from './api';
import {React} from './common';

const useMe = () => (window as any).ReactRedux.useSelector((s: any) => s.entities.users.profiles[s.entities.users.currentUserId]?.username || '');

export async function press(store: any, postId: string, actionId: string) {
    const r = await api('POST', `/posts/${postId}/actions/${actionId}`, {});
    if (r?.trigger_id) {
        store.dispatch({type: 'RECEIVED_DIALOG_TRIGGER_ID', data: r.trigger_id});
    }
}

export function Poll({post}: {post: any}) {
    const username = useMe();
    const store = (window as any).ReactRedux.useStore();
    const parsed = parseC3Poll(post.props);
    const actionIds = pollActionIds(post.props);
    // what I voted before the server's edit comes back; the edit (new props) replaces it
    const [mine, setMine] = React.useState(null);
    const [ticked_, setTicked] = React.useState(null);
    React.useEffect(() => {
        setMine(null);
        setTicked(null);
    }, [post.props]);
    if (!parsed) {
        return <div>{post.message}</div>;
    }
    const poll = mine ? withMyVote(parsed, username, mine) : parsed;
    const counts = tally(poll);
    const total = totalVoters(poll);
    const results = showResults(poll, username);
    const now = myChoices(poll, username);
    const ticked: number[] = ticked_ || now;

    const send = async (choices: number[]) => {
        const presses = votePresses(parsed, username, choices);
        setMine(choices);
        setTicked(null);
        try {
            // one after the other: the bridge applies each toggle to the latest post
            for (const i of presses) {
                await press(store, post.id, actionIds[i]);
            }
        } catch {
            setMine(null);
        }
    };
    const tap = (i: number) => {
        if (poll.closed) {
            return;
        }
        if (poll.multiple) {
            setTicked(ticked.includes(i) ? ticked.filter((x) => x !== i) : [...ticked, i]);
        } else {
            send(now.includes(i) ? [] : [i]);
        }
    };
    const changed = [...ticked].sort((a, b) => a - b).join() !== now.join();

    return (
        <div className='c3-poll' data-testid={`c3_poll.${post.id}`}>
            <div className='c3-q'>{poll.question}</div>
            <div className='c3-muted'>{(poll.multiple ? 'Multiple-choice poll' : 'Poll') + (poll.closed ? ' · Closed' : '')}</div>
            {poll.options.map((option, i) => (
                <button
                    key={`${i}-${option}`}
                    type='button'
                    className='c3-opt'
                    disabled={poll.closed}
                    data-testid={`c3_poll.option.${i}`}
                    onClick={() => tap(i)}
                >
                    <span className='c3-mark'>{results ? `${percent(counts[i], total)}%` : <span className={`c3-circle${poll.multiple ? ' c3-square' : ''}${ticked.includes(i) ? ' c3-ticked' : ''}`}/>}</span>
                    <span className='c3-optbody'>
                        <span>{option}</span>
                        {results && <span className='c3-track'><span style={{width: `${Math.round(barFraction(counts[i], counts) * 100)}%`}}/></span>}
                        {results && counts[i] > 0 && <span className='c3-muted' data-testid={`c3_poll.voters.${i}`}>{(poll.votes[String(i)] || []).join(', ')}</span>}
                    </span>
                    <span className='c3-check'>{results && (poll.multiple ? ticked : now).includes(i) ? '✓' : ''}</span>
                </button>
            ))}
            {poll.multiple && !poll.closed && changed && (
                <button type='button' className='c3-vote' data-testid='c3_poll.vote' onClick={() => send([...ticked].sort((a, b) => a - b))}>{'Vote'}</button>
            )}
            <div className='c3-muted' data-testid='c3_poll.total'>{total === 0 ? 'No votes' : total === 1 ? '1 vote' : `${total} votes`}</div>
        </div>
    );
}

export function CheckList({post}: {post: any}) {
    const username = useMe();
    const store = (window as any).ReactRedux.useStore();
    const list = parseC3CheckList(post.props);
    const ids: string[] = post.props?.attachments?.[0]?.actions?.map((a: any) => a.id) || [];
    if (!list) {
        return <div>{post.message}</div>;
    }
    const markable = canMark(list, username);
    const action = (name: string) => press(store, post.id, ids.includes(name) ? name : '');

    return (
        <div className='c3-poll' data-testid={`c3_checklist.${post.id}`}>
            <div className='c3-q'>{list.title}</div>
            <div className='c3-muted'>{`Check list by ${list.createdBy}`}</div>
            {list.tasks.map((task) => (
                <button
                    key={task.id}
                    type='button'
                    role='checkbox'
                    aria-checked={Boolean(task.doneBy)}
                    className='c3-opt'
                    disabled={!markable}
                    data-testid={`c3_checklist.task.${task.id}`}
                    onClick={() => action(`task${task.id}`)}
                >
                    <span className='c3-mark'><span className={`c3-circle c3-square${task.doneBy ? ' c3-ticked' : ''}`}>{task.doneBy ? '✓' : ''}</span></span>
                    <span className='c3-optbody'>
                        <span>{task.text}</span>
                        {task.doneBy && <span className='c3-muted' data-testid={`c3_checklist.who.${task.id}`}>{task.doneBy}</span>}
                    </span>
                </button>
            ))}
            {canAdd(list, username) && <button type='button' className='c3-add' data-testid='c3_checklist.add' onClick={() => action('addtask')}>{'Add a task'}</button>}
            <div className='c3-muted' data-testid='c3_checklist.done'>{`${doneCount(list)} of ${list.tasks.length} completed`}</div>
        </div>
    );
}
