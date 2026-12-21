"""Comments and ratings service for Jellyfin.

A tiny HTTP API (Python standard library only) that stores comments, replies
and 1-5 star ratings per Jellyfin item in SQLite. Every request is checked
against Jellyfin itself: the browser sends the user's Jellyfin token, and the
service asks Jellyfin who that is and whether they can see the item.

Environment:
  JELLYFIN_URL  where this container can reach Jellyfin (default http://jellyfin:8096)
  DB_PATH       SQLite file (default /data/comments.db)
  PORT          listen port (default 8097)
"""
import json
import os
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

JELLYFIN_URL = os.environ.get("JELLYFIN_URL", "http://jellyfin:8096").rstrip("/")
DB_PATH = os.environ.get("DB_PATH", "/data/comments.db")
PORT = int(os.environ.get("PORT", "8097"))

MAX_BODY_CHARS = 4000
MAX_REQUEST_BYTES = 32 * 1024
RATE_PER_MINUTE = 6
RATE_PER_HOUR = 60
AUTH_CACHE_SECONDS = 300
ACCESS_CACHE_SECONDS = 600

ITEM_ID_RE = re.compile(r"^[0-9a-fA-F]{32}$")

# ---------------------------------------------------------------- database

db_lock = threading.Lock()
os.makedirs(os.path.dirname(DB_PATH) or ".", exist_ok=True)
db = sqlite3.connect(DB_PATH, check_same_thread=False)
db.row_factory = sqlite3.Row
db.execute("PRAGMA journal_mode=WAL")
db.execute("PRAGMA foreign_keys=ON")
db.executescript(
    """
    CREATE TABLE IF NOT EXISTS comments (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id    TEXT NOT NULL,
        parent_id  INTEGER REFERENCES comments(id) ON DELETE CASCADE,
        user_id    TEXT NOT NULL,
        user_name  TEXT NOT NULL,
        rating     INTEGER,
        body       TEXT NOT NULL,
        spoiler    INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        edited_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_comments_item ON comments(item_id);
    CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments(parent_id);
    """
)
db.commit()


def query(sql, args=()):
    with db_lock:
        return db.execute(sql, args).fetchall()


def execute(sql, args=()):
    with db_lock:
        cur = db.execute(sql, args)
        db.commit()
        return cur


# ---------------------------------------------------------------- jellyfin

auth_cache = {}    # token -> (expires, user)
access_cache = {}  # (user_id, item_id) -> (expires, allowed)
cache_lock = threading.Lock()


def jellyfin_get(path, token):
    req = urllib.request.Request(
        JELLYFIN_URL + path,
        headers={"Authorization": 'MediaBrowser Token="%s"' % token, "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read() or b"null")
    except urllib.error.HTTPError as e:
        return e.code, None


def current_user(token):
    if not token or len(token) > 200 or not re.match(r"^[A-Za-z0-9\-_.]+$", token):
        return None
    now = time.time()
    with cache_lock:
        hit = auth_cache.get(token)
        if hit and hit[0] > now:
            return hit[1]
    status, data = jellyfin_get("/Users/Me", token)
    if status != 200 or not data:
        return None
    user = {
        "id": data["Id"].replace("-", ""),
        "name": data.get("Name") or "User",
        "admin": bool((data.get("Policy") or {}).get("IsAdministrator")),
    }
    with cache_lock:
        auth_cache[token] = (now + AUTH_CACHE_SECONDS, user)
    return user


def can_see_item(user, token, item_id):
    key = (user["id"], item_id)
    now = time.time()
    with cache_lock:
        hit = access_cache.get(key)
        if hit and hit[0] > now:
            return hit[1]
    status, _ = jellyfin_get("/Items/%s?userId=%s" % (item_id, user["id"]), token)
    allowed = status == 200
    with cache_lock:
        access_cache[key] = (now + ACCESS_CACHE_SECONDS, allowed)
    return allowed


# ---------------------------------------------------------------- rate limit

post_times = {}  # user_id -> [timestamps]
rate_lock = threading.Lock()


def rate_limited(user_id):
    now = time.time()
    with rate_lock:
        times = [t for t in post_times.get(user_id, []) if t > now - 3600]
        if len([t for t in times if t > now - 60]) >= RATE_PER_MINUTE or len(times) >= RATE_PER_HOUR:
            post_times[user_id] = times
            return True
        times.append(now)
        post_times[user_id] = times
        return False


# ---------------------------------------------------------------- helpers

def to_json(row):
    return {
        "id": row["id"],
        "itemId": row["item_id"],
        "parentId": row["parent_id"],
        "userId": row["user_id"],
        "userName": row["user_name"],
        "rating": row["rating"],
        "body": row["body"],
        "spoiler": bool(row["spoiler"]),
        "createdAt": row["created_at"],
        "editedAt": row["edited_at"],
    }


def clean_body(value):
    if not isinstance(value, str):
        return None
    value = value.replace("\r\n", "\n").strip()
    if not value or len(value) > MAX_BODY_CHARS:
        return None
    return value


def clean_rating(value):
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 5:
        raise ValueError("rating must be 1-5")
    return value


def item_comments(item_id):
    rows = query("SELECT * FROM comments WHERE item_id = ? ORDER BY created_at, id", (item_id,))
    top, replies = [], {}
    for row in rows:
        c = to_json(row)
        if c["parentId"] is None:
            c["replies"] = []
            top.append(c)
        else:
            replies.setdefault(c["parentId"], []).append(c)
    for c in top:
        c["replies"] = replies.get(c["id"], [])
    top.reverse()  # newest conversations first

    # Average of each user's most recent rating, so posting twice doesn't count twice
    latest = {}
    for c in sorted(top, key=lambda c: (c["createdAt"], c["id"])):
        if c["rating"]:
            latest[c["userId"]] = c["rating"]
    ratings = list(latest.values())
    summary = {
        "ratingCount": len(ratings),
        "ratingAverage": round(sum(ratings) / len(ratings), 2) if ratings else None,
        "commentCount": len(rows),
    }
    return {"comments": top, "summary": summary}


# ---------------------------------------------------------------- http

class Handler(BaseHTTPRequestHandler):
    server_version = "JellyfinComments/1.0"

    def log_message(self, fmt, *args):
        print("%s %s" % (self.address_string(), fmt % args), flush=True)

    def send(self, status, payload=None):
        body = b"" if payload is None else json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Jellyfin-Token")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "600")
        if payload is not None:
            self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def error(self, status, message):
        self.send(status, {"error": message})

    def read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_REQUEST_BYTES:
            raise ValueError("request too large")
        raw = self.rfile.read(length) if length else b"{}"
        data = json.loads(raw.decode("utf-8") or "{}")
        if not isinstance(data, dict):
            raise ValueError("expected a JSON object")
        return data

    def auth(self):
        token = self.headers.get("X-Jellyfin-Token", "")
        user = current_user(token)
        if not user:
            self.error(401, "not signed in to Jellyfin")
        return user, token

    def do_OPTIONS(self):
        self.send(204)

    def do_GET(self):
        url = urlparse(self.path)
        parts = [p for p in url.path.split("/") if p]
        if parts == ["health"]:
            return self.send(200, {"ok": True})
        if len(parts) == 3 and parts[0] == "items" and parts[2] == "comments":
            item_id = parts[1].lower()
            if not ITEM_ID_RE.match(item_id):
                return self.error(400, "bad item id")
            user, token = self.auth()
            if not user:
                return
            if not can_see_item(user, token, item_id):
                return self.error(404, "item not found")
            result = item_comments(item_id)
            result["me"] = user
            return self.send(200, result)
        return self.error(404, "not found")

    def do_POST(self):
        parts = [p for p in urlparse(self.path).path.split("/") if p]
        if not (len(parts) == 3 and parts[0] == "items" and parts[2] == "comments"):
            return self.error(404, "not found")
        item_id = parts[1].lower()
        if not ITEM_ID_RE.match(item_id):
            return self.error(400, "bad item id")
        user, token = self.auth()
        if not user:
            return
        if not can_see_item(user, token, item_id):
            return self.error(404, "item not found")
        try:
            data = self.read_json()
            body = clean_body(data.get("body"))
            if body is None:
                return self.error(400, "comment must be 1-%d characters" % MAX_BODY_CHARS)
            rating = clean_rating(data.get("rating"))
        except (ValueError, json.JSONDecodeError) as e:
            return self.error(400, str(e))

        parent_id = data.get("parentId")
        if parent_id is not None:
            rows = query("SELECT id, item_id, parent_id FROM comments WHERE id = ?", (parent_id,))
            if not rows or rows[0]["item_id"] != item_id:
                return self.error(400, "the comment you replied to no longer exists")
            # One level of replies: a reply to a reply joins the same conversation
            parent_id = rows[0]["parent_id"] or rows[0]["id"]
            rating = None

        if rate_limited(user["id"]):
            return self.error(429, "slow down a little, then try again")

        cur = execute(
            "INSERT INTO comments (item_id, parent_id, user_id, user_name, rating, body, spoiler, created_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (item_id, parent_id, user["id"], user["name"], rating, body, 1 if data.get("spoiler") else 0, int(time.time())),
        )
        row = query("SELECT * FROM comments WHERE id = ?", (cur.lastrowid,))[0]
        return self.send(201, to_json(row))

    def do_PATCH(self):
        parts = [p for p in urlparse(self.path).path.split("/") if p]
        if not (len(parts) == 2 and parts[0] == "comments" and parts[1].isdigit()):
            return self.error(404, "not found")
        user, _ = self.auth()
        if not user:
            return
        rows = query("SELECT * FROM comments WHERE id = ?", (int(parts[1]),))
        if not rows:
            return self.error(404, "comment not found")
        row = rows[0]
        if row["user_id"] != user["id"]:
            return self.error(403, "you can only edit your own comments")
        try:
            data = self.read_json()
            body = clean_body(data.get("body", row["body"]))
            if body is None:
                return self.error(400, "comment must be 1-%d characters" % MAX_BODY_CHARS)
            rating = row["rating"]
            if "rating" in data and row["parent_id"] is None:
                rating = clean_rating(data.get("rating"))
        except (ValueError, json.JSONDecodeError) as e:
            return self.error(400, str(e))
        spoiler = 1 if data.get("spoiler", bool(row["spoiler"])) else 0
        execute(
            "UPDATE comments SET body = ?, rating = ?, spoiler = ?, edited_at = ? WHERE id = ?",
            (body, rating, spoiler, int(time.time()), row["id"]),
        )
        return self.send(200, to_json(query("SELECT * FROM comments WHERE id = ?", (row["id"],))[0]))

    def do_DELETE(self):
        parts = [p for p in urlparse(self.path).path.split("/") if p]
        if not (len(parts) == 2 and parts[0] == "comments" and parts[1].isdigit()):
            return self.error(404, "not found")
        user, _ = self.auth()
        if not user:
            return
        rows = query("SELECT * FROM comments WHERE id = ?", (int(parts[1]),))
        if not rows:
            return self.error(404, "comment not found")
        if rows[0]["user_id"] != user["id"] and not user["admin"]:
            return self.error(403, "you can only delete your own comments")
        execute("DELETE FROM comments WHERE id = ?", (rows[0]["id"],))
        return self.send(204)


if __name__ == "__main__":
    print("Jellyfin comments service on port %d, Jellyfin at %s, database %s" % (PORT, JELLYFIN_URL, DB_PATH), flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
