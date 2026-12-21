"""Builds portainer-stack.yml: a self-contained stack for Portainer's Web editor.

The service code is embedded in an environment variable and run on the stock
python image, so nothing has to be built or downloaded from GitHub.
Run this again whenever service/server.py changes.
"""
import pathlib

root = pathlib.Path(__file__).resolve().parent.parent
code = (root / "service" / "server.py").read_text(encoding="utf-8")
# Compose treats "$" as a variable; "$$" is a literal dollar sign
code = code.replace("$", "$$")
indented = "\n".join(("        " + line) if line else "" for line in code.splitlines())

stack = f"""# Jellyfin Comments & Ratings: paste into Portainer > Stacks > Add stack > Web editor.
# Generated from service/server.py by tools/make_portainer_stack.py; edit those, not this.
services:
  jellyfin-comments:
    image: python:3.12-alpine
    container_name: jellyfin-comments
    restart: unless-stopped
    command: ["python", "-c", "import os; exec(compile(os.environ['APP_CODE'], 'server.py', 'exec'))"]
    environment:
      # Where this container reaches Jellyfin
      JELLYFIN_URL: http://192.168.100.17:8096
      DB_PATH: /data/comments.db
      PORT: "8097"
      PYTHONUNBUFFERED: "1"
      APP_CODE: |
{indented}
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
