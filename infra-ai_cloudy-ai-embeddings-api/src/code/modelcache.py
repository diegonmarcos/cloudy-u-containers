"""Which cached Hugging Face revisions to delete (#2232): every revision of a declared model other than its pinned one. Pure, stdlib only."""


def stale_revisions(cache_info, pins):
    """[cache_info] is huggingface_hub.scan_cache_dir(); [pins] maps a model id to its pinned commit.

    A model whose pinned commit is not in the cache keeps everything (nothing is deleted before the replacement is on disk), and a
    model that is not declared is never touched.
    """
    out = []
    for repo in cache_info.repos:
        pin = pins.get(repo.repo_id)
        hashes = [r.commit_hash for r in repo.revisions]
        if pin and pin in hashes:
            out += [h for h in hashes if h != pin]
    return sorted(out)
