"""#2232: only other revisions of a declared, already downloaded model are deleted; build.json pins both and compose passes the pins."""
import json
import os
import sys
import unittest
from types import SimpleNamespace as NS

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, ".."))
import modelcache  # noqa: E402


def cache(**repos):
    return NS(repos=[NS(repo_id=k.replace("_", "/", 1), revisions=[NS(commit_hash=h) for h in v]) for k, v in repos.items()])


class Stale(unittest.TestCase):
    def test_other_revisions_of_a_pinned_model_go(self):
        self.assertEqual(modelcache.stale_revisions(cache(a_m=["old", "new"]), {"a/m": "new"}), ["old"])

    def test_nothing_goes_before_the_pin_is_on_disk(self):
        self.assertEqual(modelcache.stale_revisions(cache(a_m=["old"]), {"a/m": "new"}), [])

    def test_undeclared_models_are_left_alone(self):
        self.assertEqual(modelcache.stale_revisions(cache(x_y=["1", "2"]), {"a/m": "new"}), [])


class Declaration(unittest.TestCase):
    def test_both_models_are_pinned_and_passed_through(self):
        root = os.path.join(HERE, "..", "..", "..")
        models = json.load(open(os.path.join(root, "build.json")))["models"]
        compose = open(os.path.join(root, "src", "compose.nix")).read()
        main = open(os.path.join(HERE, "..", "main.py")).read()
        for key, env in (("embed_revision", "EMBED_REVISION"), ("rerank_revision", "RERANK_REVISION")):
            self.assertRegex(models[key], r"^[0-9a-f]{40}$")
            self.assertIn("%s = m.%s;" % (env, key), " ".join(compose.split()))
            self.assertIn(env, main)
        self.assertIn("delete_revisions", main)


if __name__ == "__main__":
    unittest.main()
