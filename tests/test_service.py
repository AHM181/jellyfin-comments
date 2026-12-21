"""Runs the comments service against a fake Jellyfin and checks the API end to end."""
import json, os, subprocess, sys, tempfile, threading, time, urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SERVICE = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "service", "server.py")
USERS = {
    "tokencarol": {"Id": "d" * 32, "Name": "Carol", "Policy": {"IsAdministrator": False}},
    "tokenalice": {"Id": "a" * 32, "Name": "Alice", "Policy": {"IsAdministrator": False}},
    "tokenbob": {"Id": "b" * 32, "Name": "Bob", "Policy": {"IsAdministrator": False}},
    "tokenadmin": {"Id": "c" * 32, "Name": "Admin", "Policy": {"IsAdministrator": True}},
}
VISIBLE = "1" * 32
HIDDEN = "2" * 32


class FakeJellyfin(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        token = self.headers.get("Authorization", "").split('Token="')[-1].rstrip('"')
        user = USERS.get(token)
        if not user:
            self.send_response(401); self.end_headers(); return
        if self.path == "/Users/Me":
            body = json.dumps(user).encode()
        elif self.path.startswith("/Items/" + VISIBLE):
            body = b'{"Id":"x"}'
        else:
            self.send_response(404); self.end_headers(); return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


jf = ThreadingHTTPServer(("127.0.0.1", 18096), FakeJellyfin)
threading.Thread(target=jf.serve_forever, daemon=True).start()

tmp = tempfile.mkdtemp()
env = dict(os.environ, JELLYFIN_URL="http://127.0.0.1:18096", DB_PATH=os.path.join(tmp, "c.db"), PORT="18097")
proc = subprocess.Popen([sys.executable, "-I", SERVICE], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
BASE = "http://127.0.0.1:18097"


def call(method, path, token=None, data=None):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(data).encode() if data is not None else None)
    if token:
        req.add_header("X-Jellyfin-Token", token)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            raw = r.read()
            return r.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        raw = e.read()
        return e.code, json.loads(raw) if raw else None


failures = []


def check(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  -> " + str(detail)))
    if not cond:
        failures.append(name)


try:
    for _ in range(50):
        try:
            if call("GET", "/health")[0] == 200:
                break
        except Exception:
            time.sleep(0.1)

    s, _ = call("GET", f"/items/{VISIBLE}/comments")
    check("no token -> 401", s == 401, s)
    s, _ = call("GET", f"/items/{VISIBLE}/comments", "badtoken")
    check("bad token -> 401", s == 401, s)
    s, _ = call("GET", f"/items/{HIDDEN}/comments", "tokenalice")
    check("hidden item -> 404", s == 404, s)
    s, _ = call("GET", "/items/notanid/comments", "tokenalice")
    check("bad item id -> 400", s == 400, s)

    s, a1 = call("POST", f"/items/{VISIBLE}/comments", "tokenalice", {"body": "Great season!", "rating": 5})
    check("alice posts rated comment", s == 201 and a1["rating"] == 5 and a1["userName"] == "Alice", (s, a1))
    s, b1 = call("POST", f"/items/{VISIBLE}/comments", "tokenbob", {"body": "It was ok", "rating": 3, "spoiler": True})
    check("bob posts spoiler comment", s == 201 and b1["spoiler"] is True, (s, b1))
    s, r1 = call("POST", f"/items/{VISIBLE}/comments", "tokenbob", {"body": "Agreed", "parentId": a1["id"], "rating": 4})
    check("reply has no rating", s == 201 and r1["parentId"] == a1["id"] and r1["rating"] is None, (s, r1))
    s, r2 = call("POST", f"/items/{VISIBLE}/comments", "tokenalice", {"body": "reply to reply", "parentId": r1["id"]})
    check("reply to reply joins the same thread", s == 201 and r2["parentId"] == a1["id"], (s, r2))
    s, _ = call("POST", f"/items/{VISIBLE}/comments", "tokenalice", {"body": "   "})
    check("empty comment rejected", s == 400, s)
    s, _ = call("POST", f"/items/{VISIBLE}/comments", "tokenalice", {"body": "x", "rating": 9})
    check("rating 9 rejected", s == 400, s)
    s, _ = call("POST", f"/items/{VISIBLE}/comments", "tokenalice", {"body": "x" * 4001})
    check("too long rejected", s == 400, s)
    s, _ = call("POST", f"/items/{HIDDEN}/comments", "tokenalice", {"body": "sneaky"})
    check("cannot post on hidden item", s == 404, s)

    s, res = call("GET", f"/items/{VISIBLE}/comments", "tokenalice")
    top = res["comments"]
    check("list: 2 conversations, newest first", s == 200 and [c["userName"] for c in top] == ["Bob", "Alice"], top)
    check("list: alice thread has 2 replies", len(top[1]["replies"]) == 2, top[1]["replies"])
    check("summary average 4.0 from 2 ratings", res["summary"]["ratingAverage"] == 4.0 and res["summary"]["ratingCount"] == 2, res["summary"])
    check("summary counts all 4 comments", res["summary"]["commentCount"] == 4, res["summary"])
    check("me is alice, not admin", res["me"]["name"] == "Alice" and res["me"]["admin"] is False, res["me"])

    s, _ = call("PATCH", f"/comments/{b1['id']}", "tokenalice", {"body": "hacked"})
    check("cannot edit someone else's comment", s == 403, s)
    s, e1 = call("PATCH", f"/comments/{a1['id']}", "tokenalice", {"body": "Great season, edited", "rating": 4})
    check("edit own comment", s == 200 and e1["editedAt"] and e1["rating"] == 4, (s, e1))
    s, _ = call("DELETE", f"/comments/{b1['id']}", "tokenalice")
    check("cannot delete someone else's comment", s == 403, s)
    s, _ = call("DELETE", f"/comments/{b1['id']}", "tokenadmin")
    check("admin deletes any comment", s == 204, s)
    s, _ = call("DELETE", f"/comments/{a1['id']}", "tokenalice")
    check("delete own comment", s == 204, s)
    s, res = call("GET", f"/items/{VISIBLE}/comments", "tokenbob")
    check("deleting a comment removes its replies", res["summary"]["commentCount"] == 0, res)

    codes = [call("POST", f"/items/{VISIBLE}/comments", "tokencarol", {"body": f"spam {i}"})[0] for i in range(8)]
    check("rate limit kicks in after 6 per minute", codes == [201] * 6 + [429] * 2, codes)

    s, _ = call("OPTIONS", f"/items/{VISIBLE}/comments")
    check("CORS preflight ok", s == 204, s)
finally:
    proc.terminate()
    jf.shutdown()

print("\n%d failure(s)" % len(failures))
sys.exit(1 if failures else 0)
