# Jellyfin Comments & Ratings

Adds an always-open **Comments & Ratings** section to the bottom of every movie,
series, season and episode page in the Jellyfin web app:

- 1–5 star ratings, with the average shown at the top
- comments, with **replies** (one level; replying to a reply joins the same conversation and @mentions the person)
- spoiler marking (blurred until clicked)
- edit and delete your own comments; admins can delete any comment
- Arabic and other right-to-left text shown correctly

Every comment also saves what it was about (title, show, season and episode number, year and poster), and
the service has a **history page** at its own address (e.g. `https://comments.rexfightme.vip/`). Any Jellyfin
user signs in there with their Jellyfin account and sees all comments, newest first, with search and filters
(shows or movies, person, rated only, one title). They only see comments on titles they're allowed to watch. The
password is checked by Jellyfin and never stored; the page keeps a 30-day sign-in cookie.

It has these parts:

| Part | What it is |
|---|---|
| `service/` | A tiny Python API (standard library only) in Docker. Stores comments in SQLite and checks every request against Jellyfin: who the user is, whether they're an admin, and whether they can see that item. |
| `web/comments.js` | The page script, added through the **JavaScript Injector** plugin. |
| `web/anime-info.js` | A second page script: MyAnimeList scores and a next-episode countdown on anime pages. |

## Deploy the service (Portainer)

1. Build the image from `service/` (Portainer → Images → Build a new image → upload a tar of `service/`,
   name it `jellyfin-comments:latest`), or let a Git-based stack build it from `docker-compose.yml`.
2. Create a stack from `docker-compose.yml`. Check `JELLYFIN_URL` points at your Jellyfin.
3. Open `http://<server>:8097/health`. It should say `{"ok": true}`.

Comments are kept in the `comments-data` Docker volume (`/data/comments.db`).

## Add the page script

Dashboard → JS Injector → **Add Script**, name it "Comments & Ratings", paste `web/comments.js`, tick
**Enabled**, Save, then refresh the browser.

By default the script calls the service at the same host as Jellyfin on port **8097**. If users reach
Jellyfin through a domain or reverse proxy, expose the service there too and set the address at the top
of the script (`window.JF_COMMENTS_URL`, or edit the `API` line).

## Anime scores and countdown

Add `web/anime-info.js` in JS Injector the same way, named "Anime info". Shows are matched by the AniDB or
AniList ID Jellyfin already has for them, or else by exact Japanese title and year; anything that can't be
matched keeps its usual rating.

- **Countdown**: works by itself, using AniList's air times. A show's page also covers its later seasons.
- **MyAnimeList score** (shows and seasons): the service asks MyAnimeList's official API, which needs a free
  client ID. Create one at `https://myanimelist.net/apiconfig`, then add it to the Portainer stack as the
  environment variable `MAL_CLIENT_ID` and update the stack. Scores are kept for 12 hours. Without the ID,
  Jellyfin's own rating stays.

## API

All requests send the user's Jellyfin token in the `X-Jellyfin-Token` header.

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/health` | | |
| GET | `/items/{itemId}/comments` | | conversations (newest first) with replies, rating summary, and `me` |
| POST | `/items/{itemId}/comments` | `{body, rating?, spoiler?, parentId?}` | replies never carry a rating |
| PATCH | `/comments/{id}` | `{body?, rating?, spoiler?}` | own comments only |
| DELETE | `/comments/{id}` | | own comments, or any comment for admins; removes replies too |
| GET | `/` | | the history page |
| POST | `/api/login` | `{username, password}` | signs in through Jellyfin, sets the session cookie |
| POST | `/api/logout` | | ends the session (and the Jellyfin session it opened) |
| GET | `/api/me` | | who is signed in, and the public Jellyfin address |
| GET | `/api/history` | | `?offset&limit&q&kind=shows\|movies&user&title&rated=1`; cookie or token |
| GET | `/mal/{animeId}` | | MyAnimeList `{score, votes}`; score is null when there isn't one yet |
| GET | `/img/{itemId}` | | the item's poster, passed through from Jellyfin |

Limits: 4000 characters per comment, 6 posts a minute and 60 an hour per user.

## Tests

```bash
python tests/test_service.py
```

Runs the service against a fake Jellyfin and checks sign-in, item access, posting, replies, ratings,
editing, deleting, permissions and rate limits.

`python tests/demo.py` runs a fake Jellyfin with sample comments; open `http://127.0.0.1:18097/` and sign in
as `demo` / `demo` to try the history page.

`tests/ui-test.html` shows the comment section on a stand-in page with a stand-in service. Serve the
project folder (`python -m http.server 8099`) and open `http://127.0.0.1:8099/tests/ui-test.html`.

## Extras

`extras/` holds the other JS Injector scripts running on this server, kept here for safekeeping:

- `subtitle-size.js`: subtitle size and position controls in the player (**Aa** button, `[ ]`, Shift+↑/↓)
- `pause-screen.js`: the pause screen shown after a video is paused for 30 seconds

## Limits

- Only the Jellyfin **web app and desktop app** show the section. The phone and TV apps don't run
  injected scripts.
- If Jellyfin is served over HTTPS, the service must be too, or browsers will block it.
