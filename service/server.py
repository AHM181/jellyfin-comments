"""Comments and ratings service for Jellyfin.

A tiny HTTP API (Python standard library only) that stores comments, replies
and 1-5 star ratings per Jellyfin item in SQLite, together with what was
commented on (title, show, season, episode, year). Every request is checked
against Jellyfin itself: who the user is and whether they can see the item.

Two ways in:
  * the Jellyfin page script sends the user's token in X-Jellyfin-Token
  * the history page (GET /) signs in with a Jellyfin username and password;
    the password goes straight to Jellyfin and only the resulting session is kept

Environment:
  JELLYFIN_URL         where this container can reach Jellyfin (default http://jellyfin:8096)
  JELLYFIN_PUBLIC_URL  address people open Jellyfin with, for "Open in Jellyfin" links
                       (default: the history page's host on port 8096)
  DB_PATH              SQLite file (default /data/comments.db)
  PORT                 listen port (default 8097)
  MAL_CLIENT_ID        MyAnimeList API client ID, for anime scores (optional)
  HISTORY_HTML         history page, used when history.html isn't next to this file
"""
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlparse

JELLYFIN_URL = os.environ.get("JELLYFIN_URL", "http://jellyfin:8096").rstrip("/")
JELLYFIN_PUBLIC_URL = os.environ.get("JELLYFIN_PUBLIC_URL", "").rstrip("/")
DB_PATH = os.environ.get("DB_PATH", "/data/comments.db")
PORT = int(os.environ.get("PORT", "8097"))
MAL_CLIENT_ID = os.environ.get("MAL_CLIENT_ID", "").strip()
MAL_API_URL = os.environ.get("MAL_API_URL", "https://api.myanimelist.net/v2").rstrip("/")

MAX_BODY_CHARS = 4000
MAX_REQUEST_BYTES = 32 * 1024
RATE_PER_MINUTE = 6
RATE_PER_HOUR = 60
LOGIN_ATTEMPTS_PER_5_MIN = 10
AUTH_CACHE_SECONDS = 300
ACCESS_CACHE_SECONDS = 600
SESSION_DAYS = 30
MAL_CACHE_SECONDS = 12 * 3600
HISTORY_PAGE_MAX = 50

ITEM_ID_RE = re.compile(r"^[0-9a-fA-F]{32}$")
SESSION_COOKIE = "jfc_session"
DEVICE_COOKIE = "jfc_device"

try:
    # In the Portainer stack the code runs from an environment variable, with no __file__
    with open(os.path.join(os.path.dirname(os.path.abspath(globals().get("__file__", ""))), "history.html"),
              encoding="utf-8") as f:
        HISTORY_HTML = f.read()
except OSError:
    HISTORY_HTML = os.environ.get("HISTORY_HTML", "<h1>History page missing</h1>")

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
    CREATE INDEX IF NOT EXISTS idx_comments_created ON comments(created_at);
    CREATE TABLE IF NOT EXISTS sessions (
        id         TEXT PRIMARY KEY,
        token      TEXT NOT NULL,
        user_id    TEXT NOT NULL,
        created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mal_scores (
        id         INTEGER PRIMARY KEY,
        score      REAL,
        votes      INTEGER,
        fetched_at INTEGER NOT NULL
    );
    """
)
# What was commented on; added after the first release, so add the columns if missing
ITEM_COLUMNS = {
    "item_name": "TEXT", "item_type": "TEXT", "series_id": "TEXT", "series_name": "TEXT",
    "season_number": "INTEGER", "episode_number": "INTEGER", "item_year": "INTEGER", "poster_id": "TEXT",
}
existing = {row["name"] for row in db.execute("PRAGMA table_info(comments)")}
for column, kind in ITEM_COLUMNS.items():
    if column not in existing:
        db.execute("ALTER TABLE comments ADD COLUMN %s %s" % (column, kind))
db.execute("CREATE INDEX IF NOT EXISTS idx_comments_series ON comments(series_id)")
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
access_cache = {}  # (user_id, item_id) -> (expires, item info or None)
cache_lock = threading.Lock()


def jellyfin_request(method, path, token=None, body=None, auth_header=None):
    headers = {"Accept": "application/json"}
    if auth_header:
        headers["Authorization"] = auth_header
    elif token:
        headers["Authorization"] = 'MediaBrowser Token="%s"' % token
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(JELLYFIN_URL + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            raw = resp.read()
            return resp.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        return e.code, None
    except (urllib.error.URLError, TimeoutError, OSError):
        return 502, None


def current_user(token):
    if not token or len(token) > 200 or not re.match(r"^[A-Za-z0-9\-_.]+$", token):
        return None
    now = time.time()
    with cache_lock:
        hit = auth_cache.get(token)
        if hit and hit[0] > now:
            return hit[1]
    status, data = jellyfin_request("GET", "/Users/Me", token)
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


def item_info(data):
    """The parts of a Jellyfin item worth keeping with a comment."""
    kind = data.get("Type")
    info = {
        "item_name": data.get("Name"),
        "item_type": kind,
        "series_id": (data.get("SeriesId") or "").replace("-", "") or None,
        "series_name": data.get("SeriesName"),
        "season_number": None,
        "episode_number": None,
        "item_year": data.get("ProductionYear"),
        "poster_id": None,
    }
    if kind == "Episode":
        info["season_number"] = data.get("ParentIndexNumber")
        info["episode_number"] = data.get("IndexNumber")
    elif kind == "Season":
        info["season_number"] = data.get("IndexNumber")
    # Posters: episodes and seasons use the show's poster
    if kind in ("Episode", "Season") and info["series_id"]:
        info["poster_id"] = info["series_id"]
    elif (data.get("ImageTags") or {}).get("Primary"):
        info["poster_id"] = (data.get("Id") or "").replace("-", "") or None
    return info


def visible_item(user, token, item_id):
    """The item's info if this user may see it, else None (cached)."""
    key = (user["id"], item_id)
    now = time.time()
    with cache_lock:
        hit = access_cache.get(key)
        if hit and hit[0] > now:
            return hit[1]
    status, data = jellyfin_request("GET", "/Items/%s?userId=%s" % (item_id, user["id"]), token)
    info = item_info(data) if status == 200 and data else None
    if status in (200, 404, 400):  # don't cache Jellyfin being unreachable
        with cache_lock:
            access_cache[key] = (now + ACCESS_CACHE_SECONDS, info)
    return info


# ---------------------------------------------------------------- myanimelist

def mal_score(mal_id):
    """(status, score) of an anime on MyAnimeList; an old score is better than none."""
    rows = query("SELECT * FROM mal_scores WHERE id = ?", (mal_id,))
    saved = {"score": rows[0]["score"], "votes": rows[0]["votes"]} if rows else None
    if saved and rows[0]["fetched_at"] > time.time() - MAL_CACHE_SECONDS:
        return 200, saved
    if not MAL_CLIENT_ID:
        return (200, saved) if saved else (503, None)
    req = urllib.request.Request("%s/anime/%d?fields=mean,num_scoring_users" % (MAL_API_URL, mal_id),
                                 headers={"X-MAL-CLIENT-ID": MAL_CLIENT_ID})
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return 404, None
        print("MyAnimeList answered %d" % e.code, flush=True)
        return (200, saved) if saved else (502, None)
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return (200, saved) if saved else (502, None)
    score = {"score": data.get("mean"), "votes": data.get("num_scoring_users")}
    execute("INSERT OR REPLACE INTO mal_scores (id, score, votes, fetched_at) VALUES (?, ?, ?, ?)",
            (mal_id, score["score"], score["votes"], int(time.time())))
    return 200, score


# ---------------------------------------------------------------- rate limits

post_times = {}   # user_id -> [timestamps]
login_times = {}  # client ip -> [timestamps]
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


def login_limited(ip):
    now = time.time()
    with rate_lock:
        times = [t for t in login_times.get(ip, []) if t > now - 300]
        limited = len(times) >= LOGIN_ATTEMPTS_PER_5_MIN
        if not limited:
            times.append(now)
        login_times[ip] = times
        return limited


# ---------------------------------------------------------------- helpers

def to_json(row):
    c = {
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
    keys = row.keys()
    if "item_name" in keys:
        c["item"] = {
            "name": row["item_name"], "type": row["item_type"], "seriesId": row["series_id"],
            "seriesName": row["series_name"], "seasonNumber": row["season_number"],
            "episodeNumber": row["episode_number"], "year": row["item_year"], "posterId": row["poster_id"],
        }
    return c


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
        c.pop("item", None)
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


def save_item_info(item_id, info):
    execute(
        "UPDATE comments SET item_name = ?, item_type = ?, series_id = ?, series_name = ?, season_number = ?,"
        " episode_number = ?, item_year = ?, poster_id = ? WHERE item_id = ?",
        (info["item_name"], info["item_type"], info["series_id"], info["series_name"], info["season_number"],
         info["episode_number"], info["item_year"], info["poster_id"], item_id),
    )


def history(user, token, params):
    """Newest comments across everything this user can see, with filters."""
    def param(name):
        return (params.get(name) or [""])[0].strip()

    try:
        offset = max(0, int(param("offset") or 0))
        limit = min(HISTORY_PAGE_MAX, max(1, int(param("limit") or 30)))
    except ValueError:
        offset, limit = 0, 30

    where, args = [], []
    text = param("q")[:100]
    if text:
        like = "%" + text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        where.append("(c.body LIKE ? ESCAPE '\\' OR c.item_name LIKE ? ESCAPE '\\' OR c.series_name LIKE ? ESCAPE '\\'"
                     " OR c.user_name LIKE ? ESCAPE '\\')")
        args += [like] * 4
    if ITEM_ID_RE.match(param("user")):
        where.append("c.user_id = ?")
        args.append(param("user").lower())
    title = param("title").lower()
    if ITEM_ID_RE.match(title):
        where.append("(c.item_id = ? OR c.series_id = ?)")
        args += [title, title]
    kind = param("kind")
    if kind == "movies":
        where.append("c.item_type IN ('Movie', 'Video')")
    elif kind == "shows":
        where.append("c.item_type IN ('Series', 'Season', 'Episode')")
    if param("rated") == "1":
        where.append("c.rating IS NOT NULL")

    sql = ("SELECT c.*, p.user_name AS parent_user_name,"
           " (SELECT COUNT(*) FROM comments r WHERE r.parent_id = c.id) AS reply_count"
           " FROM comments c LEFT JOIN comments p ON p.id = c.parent_id")
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY c.created_at DESC, c.id DESC LIMIT ? OFFSET ?"

    # Walk forward in batches, skipping items this user can't see, until the page is full
    results, cursor, more = [], offset, True
    while len(results) < limit and more:
        rows = query(sql, args + [200, cursor])
        consumed = 0
        for row in rows:
            consumed += 1
            cursor += 1
            info = visible_item(user, token, row["item_id"])
            if info is None:
                continue
            c = to_json(row)
            if row["item_name"] is None and info.get("item_name"):
                save_item_info(row["item_id"], info)  # fill in comments made before details were saved
                c["item"] = {
                    "name": info["item_name"], "type": info["item_type"], "seriesId": info["series_id"],
                    "seriesName": info["series_name"], "seasonNumber": info["season_number"],
                    "episodeNumber": info["episode_number"], "year": info["item_year"], "posterId": info["poster_id"],
                }
            c["parentUserName"] = row["parent_user_name"]
            c["replyCount"] = row["reply_count"]
            results.append(c)
            if len(results) >= limit:
                break
        if len(rows) < 200 and consumed == len(rows):
            more = False  # read everything that matches

    totals = query(
        "SELECT COUNT(*) AS comments, COUNT(rating) AS ratings, COUNT(DISTINCT user_id) AS people,"
        " COUNT(DISTINCT COALESCE(series_id, item_id)) AS titles FROM comments")[0]
    people = query("SELECT user_id, MAX(user_name) AS user_name, COUNT(*) AS n FROM comments"
                   " GROUP BY user_id ORDER BY n DESC")
    return {
        "comments": results,
        "nextOffset": cursor if more else None,
        "totals": dict(totals),
        "people": [{"id": p["user_id"], "name": p["user_name"], "count": p["n"]} for p in people],
    }


# ---------------------------------------------------------------- http

class Handler(BaseHTTPRequestHandler):
    server_version = "JellyfinComments/2.0"

    def log_message(self, fmt, *args):
        print("%s %s" % (self.client_ip(), fmt % args), flush=True)

    # -- plumbing

    def client_ip(self):
        return self.headers.get("CF-Connecting-IP") or self.headers.get("X-Forwarded-For", "").split(",")[0].strip() \
            or self.client_address[0]

    def is_https(self):
        return self.headers.get("X-Forwarded-Proto") == "https" or '"https"' in self.headers.get("CF-Visitor", "")

    def cookies(self):
        jar = {}
        for part in self.headers.get("Cookie", "").split(";"):
            if "=" in part:
                k, v = part.split("=", 1)
                jar[k.strip()] = v.strip()
        return jar

    def cookie_header(self, name, value, max_age):
        parts = ["%s=%s" % (name, value), "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=%d" % max_age]
        if self.is_https():
            parts.append("Secure")
        return "; ".join(parts)

    def send(self, status, payload=None, extra_headers=()):
        body = b"" if payload is None else json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Jellyfin-Token")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Cache-Control", "no-store")
        for k, v in extra_headers:
            self.send_header(k, v)
        if payload is not None:
            self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_raw(self, status, body, content_type, extra_headers=()):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for k, v in extra_headers:
            self.send_header(k, v)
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

    def auth(self, allow_cookie=False):
        """(user, token) from the X-Jellyfin-Token header, or the history page's session cookie."""
        token = self.headers.get("X-Jellyfin-Token", "")
        if not token and allow_cookie:
            sid = self.cookies().get(SESSION_COOKIE, "")
            if sid:
                rows = query("SELECT token, created_at FROM sessions WHERE id = ?", (sid,))
                if rows and rows[0]["created_at"] > time.time() - SESSION_DAYS * 86400:
                    token = rows[0]["token"]
        user = current_user(token)
        if not user:
            self.error(401, "not signed in to Jellyfin")
        return user, token

    def public_jellyfin_url(self):
        if JELLYFIN_PUBLIC_URL:
            return JELLYFIN_PUBLIC_URL
        host = (self.headers.get("Host") or "localhost").split(":")[0]
        return "http://%s:8096" % host

    # -- routes

    def do_OPTIONS(self):
        self.send(204)

    def do_GET(self):
        url = urlparse(self.path)
        parts = [p for p in url.path.split("/") if p]
        if not parts:
            return self.send_raw(200, HISTORY_HTML.encode("utf-8"), "text/html; charset=utf-8",
                                 [("Cache-Control", "no-cache")])
        if parts == ["health"]:
            return self.send(200, {"ok": True})
        if len(parts) == 2 and parts[0] == "img" and ITEM_ID_RE.match(parts[1]):
            return self.poster(parts[1].lower())
        if parts == ["api", "me"]:
            user, _ = self.auth(allow_cookie=True)
            if user:
                self.send(200, {"user": user, "jellyfinUrl": self.public_jellyfin_url()})
            return
        if parts == ["api", "history"]:
            user, token = self.auth(allow_cookie=True)
            if user:
                self.send(200, history(user, token, parse_qs(url.query)))
            return
        if len(parts) == 2 and parts[0] == "mal" and re.match(r"^[0-9]{1,8}$", parts[1]):
            user, _ = self.auth()
            if not user:
                return
            status, score = mal_score(int(parts[1]))
            if score is None:
                return self.error(status, "no MyAnimeList score available")
            return self.send(200, score)
        if len(parts) == 3 and parts[0] == "items" and parts[2] == "comments":
            item_id = parts[1].lower()
            if not ITEM_ID_RE.match(item_id):
                return self.error(400, "bad item id")
            user, token = self.auth()
            if not user:
                return
            if visible_item(user, token, item_id) is None:
                return self.error(404, "item not found")
            result = item_comments(item_id)
            result["me"] = user
            return self.send(200, result)
        return self.error(404, "not found")

    def poster(self, item_id):
        req = urllib.request.Request(
            "%s/Items/%s/Images/Primary?fillWidth=240&quality=85" % (JELLYFIN_URL, quote(item_id)))
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                body = resp.read()
                kind = resp.headers.get("Content-Type", "image/jpeg")
        except (urllib.error.URLError, TimeoutError, OSError):
            return self.send_raw(404, b"", "text/plain")
        if not kind.startswith("image/"):
            return self.send_raw(404, b"", "text/plain")
        return self.send_raw(200, body, kind, [("Cache-Control", "public, max-age=86400")])

    def do_POST(self):
        parts = [p for p in urlparse(self.path).path.split("/") if p]
        if parts == ["api", "login"]:
            return self.login()
        if parts == ["api", "logout"]:
            return self.logout()
        if not (len(parts) == 3 and parts[0] == "items" and parts[2] == "comments"):
            return self.error(404, "not found")
        item_id = parts[1].lower()
        if not ITEM_ID_RE.match(item_id):
            return self.error(400, "bad item id")
        user, token = self.auth()
        if not user:
            return
        info = visible_item(user, token, item_id)
        if info is None:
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
            "INSERT INTO comments (item_id, parent_id, user_id, user_name, rating, body, spoiler, created_at,"
            " item_name, item_type, series_id, series_name, season_number, episode_number, item_year, poster_id)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (item_id, parent_id, user["id"], user["name"], rating, body, 1 if data.get("spoiler") else 0,
             int(time.time()), info["item_name"], info["item_type"], info["series_id"], info["series_name"],
             info["season_number"], info["episode_number"], info["item_year"], info["poster_id"]),
        )
        row = query("SELECT * FROM comments WHERE id = ?", (cur.lastrowid,))[0]
        return self.send(201, to_json(row))

    def login(self):
        if login_limited(self.client_ip()):
            return self.error(429, "too many sign-in attempts, try again in a few minutes")
        try:
            data = self.read_json()
        except (ValueError, json.JSONDecodeError) as e:
            return self.error(400, str(e))
        username = data.get("username")
        password = data.get("password") or ""
        if not isinstance(username, str) or not username.strip() or not isinstance(password, str):
            return self.error(400, "enter your Jellyfin username and password")
        device = self.cookies().get(DEVICE_COOKIE, "")
        if not re.match(r"^[A-Za-z0-9_-]{16,64}$", device):
            device = secrets.token_urlsafe(16)
        header = ('MediaBrowser Client="Comments history", Device="Web browser", DeviceId="jfc-%s", Version="2.0"'
                  % device)
        status, result = jellyfin_request("POST", "/Users/AuthenticateByName",
                                          body={"Username": username.strip(), "Pw": password}, auth_header=header)
        if status == 502:
            return self.error(502, "can't reach Jellyfin right now")
        if status != 200 or not result or not result.get("AccessToken"):
            return self.error(401, "wrong username or password")
        token = result["AccessToken"]
        user = current_user(token)
        if not user:
            return self.error(401, "wrong username or password")
        sid = secrets.token_urlsafe(32)
        execute("DELETE FROM sessions WHERE created_at < ?", (int(time.time()) - SESSION_DAYS * 86400,))
        execute("INSERT INTO sessions (id, token, user_id, created_at) VALUES (?, ?, ?, ?)",
                (sid, token, user["id"], int(time.time())))
        self.send(200, {"user": user, "jellyfinUrl": self.public_jellyfin_url()}, [
            ("Set-Cookie", self.cookie_header(SESSION_COOKIE, sid, SESSION_DAYS * 86400)),
            ("Set-Cookie", self.cookie_header(DEVICE_COOKIE, device, 365 * 86400)),
        ])

    def logout(self):
        sid = self.cookies().get(SESSION_COOKIE, "")
        if sid:
            rows = query("SELECT token FROM sessions WHERE id = ?", (sid,))
            if rows:
                jellyfin_request("POST", "/Sessions/Logout", rows[0]["token"])
                with cache_lock:
                    auth_cache.pop(rows[0]["token"], None)
            execute("DELETE FROM sessions WHERE id = ?", (sid,))
        self.send(200, {"ok": True}, [("Set-Cookie", self.cookie_header(SESSION_COOKIE, "", 0))])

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
