#!/usr/bin/env python3
import sys; sys.stdout.reconfigure(line_buffering=True)
"""
GitHub RSS to ntfy bridge
Fetches GitHub activity feeds and routes to categorized ntfy topics
"""
import json
import time
import hashlib
import re
import urllib.request
import urllib.error
import xml.etree.ElementTree as ET
from pathlib import Path
from datetime import datetime

NTFY_URL = 'http://ntfy:8090'
STATE_FILE = '/var/cache/ntfy/github-seen.json'
CHECK_INTERVAL = 300  # 5 minutes

# Topic routing based on event type
TOPIC_COMMITS = 'dev_commits'
TOPIC_PRS = 'alert_resolve'
TOPIC_OTHER = 'alert_resolve'
# the from-<topic> tag of an event published to the control topic (alert_resolve takes no untagged post)
ORIGINS = {'pr': 'dev_pull-requests', 'release': 'dev_releases'}

# GitHub feeds to monitor
GITHUB_FEEDS = [
    {
        'name': 'diegonmarcos activity',
        'url': 'https://github.com/diegonmarcos.atom',
        'icon': 'octocat'
    },
]


def classify_event(title):
    """Classify GitHub event by title pattern and return (topic, event_type).

    #2117 P4: the public Atom feed titles a push "<user> pushed <repo>" (no "to"), so the old
    'pushed to' test missed every push and they all reached dev_releases as [OTHER]. Patterns
    below match the current titles; pull requests are tested before the generic opened/closed.
    """
    t = title.lower()
    if re.search(r'\bpushed\b', t) or 'committed' in t:
        return TOPIC_COMMITS, 'push'
    if re.search(r'\b(created|deleted) (a )?branch\b', t):
        return TOPIC_COMMITS, 'branch'
    if 'pull request' in t or re.search(r'\bmerged\b', t):
        return TOPIC_PRS, 'pr'
    if 'released' in t or 'tagged' in t or re.search(r'\b(created|deleted) (a )?tag\b', t):
        return TOPIC_OTHER, 'release'
    if 'issue' in t or 'opened' in t or 'closed' in t or 'commented' in t:
        return TOPIC_OTHER, 'issue'
    if 'forked' in t or 'starred' in t or 'watched' in t or 'started watching' in t:
        return TOPIC_OTHER, 'social'
    if 'created a repository' in t or re.search(r'\bmade \S+ public\b', t):
        return TOPIC_OTHER, 'repo'
    return TOPIC_OTHER, 'other'


def load_seen():
    try:
        return json.loads(Path(STATE_FILE).read_text())
    except:
        return {}

def save_seen(seen):
    Path(STATE_FILE).write_text(json.dumps(seen))

def send_ntfy(topic, title, message, priority='default', tags=None, click=None, mirror_all=True):
    data = message.encode('utf-8')
    headers = {
        'Title': title[:250],
        'Priority': priority,
    }
    if tags:
        headers['Tags'] = ','.join(tags)
    if click:
        headers['Click'] = click

    req = urllib.request.Request(
        f'{NTFY_URL}/{topic}',
        data=data,
        headers=headers,
        method='POST'
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            ok = resp.status == 200
        # Also publish to universal inbox
        if ok and mirror_all and topic == TOPIC_COMMITS:
            all_req = urllib.request.Request(
                f'{NTFY_URL}/all',
                data=data,
                headers={**headers, 'Tags': ','.join((tags or []) + [topic])},
                method='POST'
            )
            try:
                urllib.request.urlopen(all_req, timeout=5)
            except Exception:
                pass
        return ok
    except Exception as e:
        print(f'ntfy error: {e}')
        return False

def fetch_feed(url):
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'ntfy-rss-bridge/1.0'})
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.read().decode('utf-8')
    except Exception as e:
        print(f'Feed fetch error: {e}')
        return None

def strip_html(text):
    """Remove HTML tags from text"""
    if not text:
        return ''
    text = re.sub(r'<[^>]+>', '', text)
    text = text.replace('&amp;', '&').replace('&lt;', '<').replace('&gt;', '>').replace('&quot;', '"')
    text = ' '.join(text.split())
    return text

def parse_atom_feed(xml_content):
    entries = []
    try:
        root = ET.fromstring(xml_content)
        ns = {'atom': 'http://www.w3.org/2005/Atom'}
        for entry in root.findall('.//atom:entry', ns):
            title = entry.find('atom:title', ns)
            link = entry.find('atom:link', ns)
            updated = entry.find('atom:updated', ns)
            content = entry.find('atom:content', ns)

            content_text = ''
            if content is not None:
                content_text = ''.join(content.itertext())
                content_text = strip_html(content_text)[:200]

            # #2243 the event's own atom id: every push to a repo has the same title, so a title hash dropped all but the first
            event_id = entry.find('atom:id', ns)
            key = event_id.text if event_id is not None and event_id.text else (title.text if title is not None else '')

            entries.append({
                'id': hashlib.md5(key.encode()).hexdigest()[:12],
                'title': title.text if title is not None else 'No title',
                'link': link.get('href') if link is not None else '',
                'updated': updated.text if updated is not None else '',
                'content': content_text
            })
    except Exception as e:
        print(f'Parse error: {e}')
    return entries[:10]  # Only latest 10

def main():
    print('GitHub RSS to ntfy bridge starting...')
    print(f'Monitoring {len(GITHUB_FEEDS)} feeds')
    print(f'Routing to: {TOPIC_COMMITS}, {TOPIC_PRS}, {TOPIC_OTHER}')

    seen = load_seen()

    while True:
        for feed in GITHUB_FEEDS:
            print(f'Checking: {feed["name"]}')
            xml_content = fetch_feed(feed['url'])
            if not xml_content:
                continue

            entries = parse_atom_feed(xml_content)
            feed_key = hashlib.md5(feed['url'].encode()).hexdigest()[:8]

            for entry in entries:
                entry_key = f'{feed_key}:{entry["id"]}'
                if entry_key in seen:
                    continue

                # Classify and route
                topic, event_type = classify_event(entry['title'])

                # #2243 pushes come from the commits API now (infra-obs_dagu dev_commits-feed): the public feed stopped
                # on 2026-12-26, and posting them here too would double every push if it resumes.
                if topic == TOPIC_COMMITS:
                    seen[entry_key] = time.time()
                    continue

                # Build repo name from link
                repo = ''
                if entry['link']:
                    parts = entry['link'].replace('https://github.com/', '').split('/')
                    if len(parts) >= 2:
                        repo = f"{parts[0]}/{parts[1]}"

                # Detailed message with link
                msg_parts = []
                if repo:
                    msg_parts.append(f"Repo: {repo}")
                if entry['content']:
                    msg_parts.append(entry['content'])
                msg_parts.append(f"Link: {entry['link']}")
                message = '\n'.join(msg_parts)

                tag_map = {
                    'push': 'arrow_up',
                    'branch': 'herb',
                    'pr': 'twisted_rightwards_arrows',
                    'release': 'package',
                    'issue': 'exclamation',
                    'social': 'star',
                    'repo': 'new',
                    'other': 'octocat',
                }
                tags = [tag_map.get(event_type, 'octocat'), feed.get('icon', 'octocat')]
                if topic != TOPIC_COMMITS:
                    tags.append('from-' + ORIGINS.get(event_type, 'ci_repos-commits'))

                if send_ntfy(
                    topic=topic,
                    title=f"[{event_type.upper()}] {entry['title'][:100]}",
                    message=message,
                    priority='default',
                    tags=tags,
                    click=entry['link']
                ):
                    print(f'Sent [{event_type}] -> {topic}: {entry["title"][:50]}...')
                    seen[entry_key] = time.time()

        # Cleanup old entries (older than 7 days)
        cutoff = time.time() - (7 * 24 * 3600)
        seen = {k: v for k, v in seen.items() if v > cutoff}
        save_seen(seen)

        time.sleep(CHECK_INTERVAL)

if __name__ == '__main__':
    main()
