"""Runs the comments service against a fake Jellyfin and checks the API end to end."""
import json, os, sqlite3, subprocess, sys, tempfile, threading, time, urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SERVICE = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "service", "server.py")
USERS = {
    "tokencarol": {"Id": "d" * 32, "Name": "Carol", "Policy": {"IsAdministrator": False}},
    "tokenalice": {"Id": "a" * 32, "Name": "Alice", "Policy": {"IsAdministrator": False}},
    "tokenbob": {"Id": "b" * 32, "Name": "Bob", "Policy": {"IsAdministrator": False}},
    "tokenadmin": {"Id": "c" * 32, "Name": "Admin", "Policy": {"IsAdministrator": True}},
}
PASSWORDS = {"alice": ("pw-alice", "tokenalice")}
VISIBLE = "1" * 32   # an episode
MOVIE = "3" * 32     # a movie
SERIES = "9" * 32
HIDDEN = "2" * 32    # exists, but nobody may see it
ITEMS = {
    VISIBLE: {"Id": VISIBLE, "Name": "Pilot", "Type": "Episode", "SeriesId": SERIES, "SeriesName": "Ranma 1/2",
              "ParentIndexNumber": 1, "IndexNumber": 3, "ProductionYear": 2024, "ImageTags": {"Primary": "x"}},
    MOVIE: {"Id": MOVIE, "Name": "Spirited Away", "Type": "Movie", "ProductionYear": 2001, "ImageTags": {"Primary": "y"}},
}
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 20


class FakeJellyfin(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, status, body=b"", ctype="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def user(self):
        token = self.headers.get("Authorization", "").split('Token="')[-1].rstrip('"')
        return USERS.get(token)

    def do_GET(self):
        if "/Images/Primary" in self.path:
            return self.reply(200, PNG, "image/png")
        user = self.user()
        if not user:
            return self.reply(401)
        if self.path == "/Users/Me":
            return self.reply(200, json.dumps(user).encode())
        item_id = self.path.split("/Items/")[-1].split("?")[0]
        if self.path.startswith("/Items/") and item_id in ITEMS:
            return self.reply(200, json.dumps(ITEMS[item_id]).encode())
        return self.reply(404)

    def do_POST(self):
        if self.path == "/Users/AuthenticateByName":
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            entry = PASSWORDS.get(data.get("Username", "").lower())
            if not entry or entry[0] != data.get("Pw") or 'DeviceId="jfc-' not in self.headers.get("Authorization", ""):
                return self.reply(401)
            return self.reply(200, json.dumps({"AccessToken": entry[1], "User": USERS[entry[1]]}).encode())
        if self.path == "/Sessions/Logout":
            return self.reply(204)
        return self.reply(404)


mal_calls = []
MAL_DOWN = threading.Event()


class FakeMal(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        mal_calls.append(self.path)
        anime = self.path.split("/anime/")[1].split("?")[0]
        status, data = 200, {"52991": {"id": 52991, "mean": 9.24, "num_scoring_users": 900}, "7": {"id": 7}}.get(anime)
        if self.headers.get("X-MAL-CLIENT-ID") != "test-client":
            status = 403
        elif MAL_DOWN.is_set():
            status = 500
        elif data is None:
            status = 404
        body = json.dumps(data or {}).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


mal = ThreadingHTTPServer(("127.0.0.1", 18098), FakeMal)
threading.Thread(target=mal.serve_forever, daemon=True).start()
jf = ThreadingHTTPServer(("127.0.0.1", 18096), FakeJellyfin)
threading.Thread(target=jf.serve_forever, daemon=True).start()

tmp = tempfile.mkdtemp()
DB = os.path.join(tmp, "c.db")
env = dict(os.environ, JELLYFIN_URL="http://127.0.0.1:18096", JELLYFIN_PUBLIC_URL="https://jf.example", DB_PATH=DB, PORT="18097",
           MAL_CLIENT_ID="test-client", MAL_API_URL="http://127.0.0.1:18098")
proc = subprocess.Popen([sys.executable, "-I", SERVICE], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
BASE = "http://127.0.0.1:18097"


def call(method, path, token=None, data=None, cookie=None, raw=False):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(data).encode() if data is not None else None)
    if token:
        req.add_header("X-Jellyfin-Token", token)
    if cookie:
        req.add_header("Cookie", cookie)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            body = r.read()
            if raw:
                return r.status, body, r.headers
            return r.status, json.loads(body) if body else None
    except urllib.error.HTTPError as e:
        body = e.read()
        if raw:
            return e.code, body, e.headers
        return e.code, json.loads(body) if body else None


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

    # ---- comments API (used by the Jellyfin page)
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
    check("comment stores what it's about", a1.get("item", {}).get("seriesName") == "Ranma 1/2"
          and a1["item"]["seasonNumber"] == 1 and a1["item"]["episodeNumber"] == 3 and a1["item"]["posterId"] == SERIES, a1)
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

    # ---- history
    s, m1 = call("POST", f"/items/{MOVIE}/comments", "tokenbob", {"body": "Classic.", "rating": 5})
    check("movie comment stores title and year", s == 201 and m1["item"]["name"] == "Spirited Away" and m1["item"]["year"] == 2001, m1)
    # Comments from before item details were saved, and on an item nobody can see now
    con = sqlite3.connect(DB)
    con.execute("INSERT INTO comments (item_id, user_id, user_name, body, spoiler, created_at) VALUES (?,?,?,?,0,?)",
                (MOVIE, "b" * 32, "Bob", "old comment without details", int(time.time()) - 86400))
    con.execute("INSERT INTO comments (item_id, user_id, user_name, body, spoiler, created_at) VALUES (?,?,?,?,0,?)",
                (HIDDEN, "b" * 32, "Bob", "secret show comment", int(time.time())))
    con.commit()
    con.close()

    s, h = call("GET", "/api/history", "tokenalice")
    bodies = [c["body"] for c in h["comments"]]
    check("history lists visible comments newest first", s == 200 and bodies[0] == "Classic." and "secret show comment" not in bodies, bodies)
    check("history includes replies with who they answer", any(c["body"] == "Agreed" and c["parentUserName"] == "Alice" for c in h["comments"]), h["comments"])
    old = [c for c in h["comments"] if c["body"] == "old comment without details"]
    check("old comments get their details filled in", old and old[0]["item"]["name"] == "Spirited Away", old)
    con = sqlite3.connect(DB)
    filled = con.execute("SELECT item_name FROM comments WHERE body = 'old comment without details'").fetchone()[0]
    con.close()
    check("filled-in details are saved", filled == "Spirited Away", filled)
    check("history totals and people", h["totals"]["comments"] == 7 and {p["name"] for p in h["people"]} == {"Alice", "Bob"}, (h["totals"], h["people"]))
    s, h = call("GET", "/api/history?kind=movies", "tokenalice")
    check("filter: movies only", {c["itemId"] for c in h["comments"]} == {MOVIE}, [c["itemId"] for c in h["comments"]])
    s, h = call("GET", f"/api/history?title={SERIES}", "tokenalice")
    check("filter: one show (by series)", len(h["comments"]) == 4 and {c["itemId"] for c in h["comments"]} == {VISIBLE}, len(h["comments"]))
    s, h = call("GET", "/api/history?user=" + "b" * 32, "tokenalice")
    check("filter: one person", {c["userName"] for c in h["comments"]} == {"Bob"}, [c["userName"] for c in h["comments"]])
    s, h = call("GET", "/api/history?q=classic", "tokenalice")
    check("search text", [c["body"] for c in h["comments"]] == ["Classic."], [c["body"] for c in h["comments"]])
    s, h = call("GET", "/api/history?q=spirited", "tokenalice")
    check("search by title", len(h["comments"]) == 2, [c["body"] for c in h["comments"]])
    s, h = call("GET", "/api/history?rated=1", "tokenalice")
    check("filter: rated only", all(c["rating"] for c in h["comments"]) and len(h["comments"]) == 3, [c["rating"] for c in h["comments"]])
    s, p1 = call("GET", "/api/history?limit=2", "tokenalice")
    s, p2 = call("GET", f"/api/history?limit=2&offset={p1['nextOffset']}", "tokenalice")
    check("paging continues without repeats", p1["nextOffset"] and not {c["id"] for c in p1["comments"]} & {c["id"] for c in p2["comments"]}, (p1["nextOffset"], p2.get("nextOffset")))
    s, hall = call("GET", "/api/history?limit=50", "tokenalice")
    check("last page has no next", hall["nextOffset"] is None, hall["nextOffset"])
    s, _ = call("GET", "/api/history")
    check("history needs sign-in", s == 401, s)

    # ---- sign in on the history page
    s, body, headers = call("GET", "/", raw=True)
    check("history page is served", s == 200 and b"Comments" in body and "text/html" in headers["Content-Type"], s)
    s, _ = call("POST", "/api/login", data={"username": "alice", "password": "wrong"})
    check("wrong password -> 401", s == 401, s)
    s, body, headers = call("POST", "/api/login", data={"username": "Alice", "password": "pw-alice"}, raw=True)
    cookies = headers.get_all("Set-Cookie") or []
    session = next((c.split(";")[0] for c in cookies if c.startswith("jfc_session=")), None)
    check("sign in sets an HttpOnly session cookie", s == 200 and session and any("HttpOnly" in c for c in cookies), (s, cookies))
    check("sign in returns the public Jellyfin address", json.loads(body)["jellyfinUrl"] == "https://jf.example", body)
    s, me = call("GET", "/api/me", cookie=session)
    check("cookie signs you in", s == 200 and me["user"]["name"] == "Alice", (s, me))
    s, h = call("GET", "/api/history", cookie=session)
    check("history works with the cookie", s == 200 and len(h["comments"]) > 0, s)
    s, _ = call("POST", f"/items/{VISIBLE}/comments", cookie=session, data={"body": "via cookie"})
    check("cookie can't be used to post comments", s == 401, s)
    s, _ = call("POST", "/api/logout", cookie=session)
    s2, _ = call("GET", "/api/me", cookie=session)
    check("sign out ends the session", s == 200 and s2 == 401, (s, s2))

    s, body, headers = call("GET", f"/img/{SERIES}", raw=True)
    check("poster passes through", s == 200 and body == PNG and headers["Content-Type"] == "image/png", (s, headers.get("Content-Type")))

    # ---- MyAnimeList scores
    s, _ = call("GET", "/mal/52991")
    check("score needs sign-in", s == 401 and not mal_calls, (s, mal_calls))
    s, m = call("GET", "/mal/52991", "tokenalice")
    check("score comes from MyAnimeList", s == 200 and m == {"score": 9.24, "votes": 900}, (s, m))
    call("GET", "/mal/52991", "tokenbob")
    check("score is cached", len(mal_calls) == 1, mal_calls)
    s, m = call("GET", "/mal/7", "tokenalice")
    check("anime without a score yet", s == 200 and m["score"] is None, (s, m))
    s, _ = call("GET", "/mal/404", "tokenalice")
    check("unknown anime -> 404", s == 404, s)
    MAL_DOWN.set()
    s, _ = call("GET", "/mal/8", "tokenalice")
    check("MyAnimeList down -> 502", s == 502, s)
    con = sqlite3.connect(DB)
    con.execute("UPDATE mal_scores SET fetched_at = 0")
    con.commit()
    con.close()
    s, m = call("GET", "/mal/52991", "tokenalice")
    check("old score is used while MyAnimeList is down", s == 200 and m["score"] == 9.24, (s, m))
    s, _ = call("GET", "/mal/../x", "tokenalice")
    check("bad anime id -> 404", s == 404, s)

    # ---- deleting and limits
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
    codes = [call("POST", "/api/login", data={"username": "nobody", "password": "x"})[0] for _ in range(10)]
    check("sign-in attempts are limited", 429 in codes, codes)

    s, _ = call("OPTIONS", f"/items/{VISIBLE}/comments")
    check("CORS preflight ok", s == 204, s)
finally:
    proc.terminate()
    jf.shutdown()

print("\n%d failure(s)" % len(failures))
sys.exit(1 if failures else 0)
