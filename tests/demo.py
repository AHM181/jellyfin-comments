"""Local demo: fake Jellyfin + the comments service with sample comments.

    python tests/demo.py
    open http://127.0.0.1:18097/  and sign in as  demo / demo

Stops by itself after 15 minutes.
"""
import json, os, subprocess, sys, tempfile, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
USERS = {
    "tok-demo": {"Id": "a" * 32, "Name": "ali", "Policy": {"IsAdministrator": True}},
    "tok-sara": {"Id": "b" * 32, "Name": "Sara", "Policy": {"IsAdministrator": False}},
    "tok-maraheen": {"Id": "c" * 32, "Name": "Maraheen", "Policy": {"IsAdministrator": False}},
}
SHOW = "9" * 32
ITEMS = {
    "1" * 32: {"Id": "1" * 32, "Name": "Because There's Someone He Likes", "Type": "Episode", "SeriesId": SHOW,
               "SeriesName": "Ranma1/2 (2024)", "ParentIndexNumber": 1, "IndexNumber": 3, "ImageTags": {"Primary": "x"}},
    "4" * 32: {"Id": "4" * 32, "Name": "Season 1", "Type": "Season", "SeriesId": SHOW, "SeriesName": "Ranma1/2 (2024)",
               "IndexNumber": 1, "ImageTags": {}},
    "3" * 32: {"Id": "3" * 32, "Name": "Spirited Away", "Type": "Movie", "ProductionYear": 2001, "ImageTags": {"Primary": "y"}},
    "5" * 32: {"Id": "5" * 32, "Name": "Arcane", "Type": "Series", "ProductionYear": 2021, "ImageTags": {"Primary": "z"}},
}
COLORS = {SHOW: b"#c2410c", "3" * 32: b"#0e7490", "5" * 32: b"#7c3aed"}


class FakeJellyfin(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, status, body=b"", ctype="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if "/Images/Primary" in self.path:
            item = self.path.split("/Items/")[1].split("/")[0]
            color = COLORS.get(item, b"#444")
            svg = (b'<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><rect width="200" height="300" fill="'
                   + color + b'"/></svg>')
            return self.reply(200, svg, "image/svg+xml")
        token = self.headers.get("Authorization", "").split('Token="')[-1].rstrip('"')
        if token not in USERS:
            return self.reply(401)
        if self.path == "/Users/Me":
            return self.reply(200, json.dumps(USERS[token]).encode())
        item = self.path.split("/Items/")[-1].split("?")[0]
        if item in ITEMS:
            return self.reply(200, json.dumps(ITEMS[item]).encode())
        return self.reply(404)

    def do_POST(self):
        if self.path == "/Users/AuthenticateByName":
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if data.get("Username") == "demo" and data.get("Pw") == "demo":
                return self.reply(200, json.dumps({"AccessToken": "tok-demo"}).encode())
            return self.reply(401)
        return self.reply(204)


jf = ThreadingHTTPServer(("127.0.0.1", 18096), FakeJellyfin)
threading.Thread(target=jf.serve_forever, daemon=True).start()
db = os.path.join(tempfile.mkdtemp(), "demo.db")
proc = subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "..", "service", "server.py")],
                        env=dict(os.environ, JELLYFIN_URL="http://127.0.0.1:18096", JELLYFIN_PUBLIC_URL="http://127.0.0.1:8096",
                                 DB_PATH=db, PORT="18097"))
time.sleep(1.5)


def post(token, item, body, **extra):
    req = urllib.request.Request("http://127.0.0.1:18097/items/%s/comments" % item, method="POST",
                                 data=json.dumps(dict(body=body, **extra)).encode(),
                                 headers={"X-Jellyfin-Token": token, "Content-Type": "application/json"})
    return json.loads(urllib.request.urlopen(req).read())


c1 = post("tok-maraheen", "4" * 32, "الموسم الأول كان ممتاز، خصوصاً الحلقات الأخيرة!", rating=4)
post("tok-sara", "1" * 32, "The ending of this episode was a letdown, he just gives up.", rating=2, spoiler=True)
post("tok-demo", "4" * 32, "متفق معك!", parentId=c1["id"])
post("tok-sara", "3" * 32, "Still the best Ghibli movie. The soundtrack!", rating=5)
post("tok-demo", "5" * 32, "Season 2 animation is unreal.", rating=5)
print("demo ready: http://127.0.0.1:18097/  (demo / demo)", flush=True)
try:
    time.sleep(15 * 60)
finally:
    proc.terminate()
    jf.shutdown()
