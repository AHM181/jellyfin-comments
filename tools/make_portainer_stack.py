"""Builds portainer-stack.yml: a self-contained stack for Portainer's Web editor.

The service code and the history page are embedded in environment variables and
run on the stock python image, so nothing has to be built or downloaded from GitHub.
Run this again whenever service/server.py or service/history.html changes.
"""
import pathlib

root = pathlib.Path(__file__).resolve().parent.parent


def block(path):
    text = (root / path).read_text(encoding="utf-8")
    # Compose treats "$" as a variable; "$$" is a literal dollar sign
    text = text.replace("$", "$$")
    return "\n".join(("        " + line) if line else "" for line in text.splitlines())


stack = f"""# Jellyfin Comments & Ratings: paste into Portainer > Stacks > Add stack > Web editor.
# Generated from service/ by tools/make_portainer_stack.py; edit those files, not this.
services:
  jellyfin-comments:
    image: python:3.12-alpine
    container_name: jellyfin-comments
    restart: unless-stopped
    command: ["python", "-c", "import os; exec(compile(os.environ['APP_CODE'], 'server.py', 'exec'))"]
    environment:
      # Where this container reaches Jellyfin
      JELLYFIN_URL: http://192.168.100.17:8096
      # Address people open Jellyfin with, for "Open in Jellyfin" links on the history page
      JELLYFIN_PUBLIC_URL: https://jellyfin.rexfightme.vip
      # MyAnimeList API client ID (myanimelist.net/apiconfig), for anime scores
      MAL_CLIENT_ID: "${{MAL_CLIENT_ID:-}}"
      DB_PATH: /data/comments.db
      PORT: "8097"
      PYTHONUNBUFFERED: "1"
      APP_CODE: |
{block("service/server.py")}
      HISTORY_HTML: |
{block("service/history.html")}
    ports:
      - "8097:8097"
    volumes:
      - comments-data:/data
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:8097/health"]
      interval: 30s
      timeout: 5s
      retries: 3

volumes:
  comments-data:
"""
(root / "portainer-stack.yml").write_text(stack, encoding="utf-8", newline="\n")
print("wrote portainer-stack.yml (%d lines)" % stack.count("\n"))
