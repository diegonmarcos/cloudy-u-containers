"""#2498 push-relay.py: fleet devices go to ntfy, every other device to the upstream push server, unchanged. No network.
Run: python3 -I test-push-relay.py"""
import importlib.util, json, os, sys, unittest

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("push_relay", os.path.join(HERE, "push-relay.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

TOPIC = "up" + "A1b2" * 10


class RelayTests(unittest.TestCase):
    def setUp(self):
        self.sent = []

    def run_relay(self, push, path="/api/v1/send_push", status=200):
        def post(url, body, timeout=15):
            self.sent.append((url, body))
            return status, b'{"status":"OK"}'
        raw = json.dumps(push).encode() if isinstance(push, dict) else push
        code, body = m.relay(path, raw, "http://ntfy:1", "https://up.invalid/", post)
        return code, json.loads(body), raw

    def test_fleet_device_is_published_to_its_topic(self):
        code, resp, _ = self.run_relay({"platform": "fleet_ntfy", "device_id": TOPIC, "type": "message", "message": "x" * 5000,
                                        "channel_id": "c1", "post_id": "p1", "sender_name": "ana", "ack_id": "a"})
        self.assertEqual((code, resp["status"]), (200, "OK"))
        url, body = self.sent[0]
        self.assertEqual(url, "http://ntfy:1/")
        published = json.loads(body)
        self.assertEqual(published["topic"], TOPIC)
        data = json.loads(published["message"])
        self.assertEqual(sorted(data), ["channel_id", "message", "post_id", "sender_name", "type"])
        self.assertEqual(len(data["message"]), m.MAX_TEXT)

    def test_other_devices_go_upstream_byte_for_byte(self):
        for platform in ("android_rn", "apple_rn", ""):
            self.sent = []
            _, _, raw = self.run_relay({"platform": platform, "device_id": "fcm-token", "message": "m", "signature": "s"})
            self.assertEqual(self.sent, [("https://up.invalid/api/v1/send_push", raw)])
        self.sent = []
        _, _, raw = self.run_relay({"platform": "android_rn", "id": "ack1"}, "/api/v1/ack")
        self.assertEqual(self.sent, [("https://up.invalid/api/v1/ack", raw)])

    def test_a_topic_that_is_not_the_apps_is_refused(self):
        for bad in ("c3_obsv_health", "up-short", TOPIC + ",other", ""):
            _, resp, _ = self.run_relay({"platform": "fleet_ntfy", "device_id": bad, "message": "m"})
            self.assertEqual(resp["status"], "REMOVE", bad)
        self.assertEqual(self.sent, [])

    def test_failures_are_reported_not_swallowed(self):
        _, resp, _ = self.run_relay({"platform": "fleet_ntfy", "device_id": TOPIC}, status=429)
        self.assertEqual(resp["status"], "FAIL")
        code, resp, _ = self.run_relay(b"not json")
        self.assertEqual((code, resp["status"]), (400, "FAIL"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
