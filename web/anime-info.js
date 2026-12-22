// Anime info (for the JavaScript Injector plugin)
// On anime pages in Jellyfin:
//   - shows and seasons get their MyAnimeList score instead of the usual rating
//   - shows that are still airing get a live countdown to the next episode
// Air times come from AniList. Scores come from MyAnimeList through the
// jellyfin-comments Docker service, which needs MAL_CLIENT_ID set; without it
// the usual rating stays. Anything that isn't anime is left alone.
(function () {
    'use strict';
    if (window.__jfAnimeInfoLoaded) return;
    window.__jfAnimeInfoLoaded = true;

    // Same addresses as comments.js
    const SERVICE_FOR_HOST = {
        'jellyfin.rexfightme.vip': 'https://comments.rexfightme.vip'
    };
    const API = window.JF_COMMENTS_URL || SERVICE_FOR_HOST[location.hostname] ||
        `${location.protocol}//${location.hostname}:8097`;
    const HOUR = 3600e3;
    const MAX_SEQUEL_STEPS = 8;

    const css = document.createElement('style');
    css.textContent = `
.jfa-scored .starRatingContainer, .jfa-scored .mediaInfoCriticRating { display: none !important; }
.jfa-mal { display: inline-flex; align-items: center; gap: .4em; color: inherit; text-decoration: none; font-weight: 600; }
.jfa-mal b { background: #2e51a2; color: #fff; font-size: .75em; padding: .15em .45em; border-radius: .25em; letter-spacing: .03em; }
.jfa-next { display: flex; flex-wrap: wrap; align-items: center; gap: .3em .9em; width: fit-content; max-width: 100%; box-sizing: border-box;
  margin: 0 0 1.2em; padding: .6em 1em; border-radius: .5em; background: rgba(0,0,0,.45); border: 1px solid rgba(255,255,255,.14); }
.jfa-ep { font-weight: 600; }
.jfa-time { font-size: 1.3em; font-weight: 700; color: #4fc3f7; font-variant-numeric: tabular-nums; white-space: nowrap; }
.jfa-date { opacity: .7; font-size: .9em; }
`;
    document.head.appendChild(css);

    // ---------------------------------------------------------------- lookups
    // Remembers answers in this browser; works without storage too
    async function cached(key, fetcher, expiresFor) {
        try {
            const hit = JSON.parse(localStorage.getItem('jfa-' + key));
            if (hit && hit.expires > Date.now()) return hit.value;
        } catch (e) { /* fetch it again */ }
        const value = await fetcher();
        try {
            localStorage.setItem('jfa-' + key, JSON.stringify({ value, expires: expiresFor(value) }));
        } catch (e) { /* storage full or blocked */ }
        return value;
    }

    async function getJson(url, options) {
        const res = await fetch(url, options);
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`${url}: ${res.status}`);
        return res.json();
    }

    async function askAniList(query, variables) {
        const res = await getJson('https://graphql.anilist.co', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ query, variables })
        });
        return (res && res.data.Page.media) || [];
    }

    // By title, for shows without a usable ID: only an exact title from the same year counts
    async function findByTitle(item) {
        const plain = (s) => (s || '').toLowerCase().replace(/\(\d{4}\)\s*$/, '').replace(/[^\p{L}\p{N}]/gu, '');
        for (const title of new Set([item.OriginalTitle, item.Name])) {
            if (!plain(title) || !item.ProductionYear) continue;
            const found = await askAniList(`query ($s: String) { Page(perPage: 10) { media(search: $s, type: ANIME) {
                id idMal startDate { year } title { romaji english native } synonyms } } }`,
                { s: title.replace(/\(\d{4}\)\s*$/, '').trim() });
            const match = found.find((m) => m.idMal && Math.abs(m.startDate.year - item.ProductionYear) <= 1 &&
                [m.title.native, m.title.romaji, m.title.english, ...m.synonyms].some((x) => plain(x) === plain(title)));
            if (match) return { mal: match.idMal, anilist: match.id };
        }
        return null;
    }

    // { mal, anilist } for a Jellyfin show or season; both null when it isn't anime.
    // AniDB goes first: each season has its own AniDB ID here.
    function animeIds(item) {
        return cached(`ids-${item.Id}`, async () => {
            const p = item.ProviderIds || {};
            const source = p.AniDB ? `anidb_id=${p.AniDB}` : p.AniList ? `anilist_id=${p.AniList}` : null;
            if (source) {
                const data = await getJson(`https://api.ani.zip/mappings?${encodeURI(source)}`);
                const m = (data && data.mappings) || {};
                if (m.mal_id) return { mal: m.mal_id, anilist: m.anilist_id || Number(p.AniList) || null };
            }
            if (p.AniList) {
                const [m] = await askAniList('query ($id: Int) { Page { media(id: $id, type: ANIME) { id idMal } } }',
                    { id: Number(p.AniList) });
                if (m) return { mal: m.idMal, anilist: m.id };
            }
            if (item.Type === 'Season') {
                // A first season without its own entry is the show's entry
                return item.IndexNumber === 1 ? animeIds(await jellyfinItem(item.SeriesId)) : { mal: null, anilist: null };
            }
            const isAnime = source || /[\u3040-\u30ff\u4e00-\u9fff]/.test(item.OriginalTitle || '');
            return (isAnime && await findByTitle(item)) || { mal: null, anilist: null };
        }, (v) => Date.now() + (v.mal ? 30 * 24 : 24) * HOUR);
    }

    const jellyfinItem = (id) => window.ApiClient.getItem(window.ApiClient.getCurrentUserId(), id);

    const AIRING_QUERY = `query ($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids, type: ANIME) {
        id title { english romaji } nextAiringEpisode { airingAt episode }
        relations { edges { relationType node { id type } } } } } }`;

    // The next episode of this entry; for a whole show, also of the seasons that follow it
    function nextEpisode(anilistId, followSequels) {
        return cached(`next-${followSequels ? 'show' : 'season'}-${anilistId}`, async () => {
            const seen = new Set([anilistId]);
            let ids = [anilistId];
            let best = null;
            for (let step = 0; ids.length && step < MAX_SEQUEL_STEPS; step++) {
                const media = await askAniList(AIRING_QUERY, { ids });
                ids = [];
                for (const m of media) {
                    const n = m.nextAiringEpisode;
                    if (n && (!best || n.airingAt < best.airingAt)) {
                        best = { airingAt: n.airingAt, episode: n.episode,
                            title: m.id === anilistId ? null : m.title.english || m.title.romaji };
                    }
                    if (!followSequels) continue;
                    for (const { relationType, node } of m.relations.edges) {
                        if (relationType === 'SEQUEL' && node.type === 'ANIME' && !seen.has(node.id)) {
                            seen.add(node.id);
                            ids.push(node.id);
                        }
                    }
                }
                if (best) break; // the season airing now, not ones after it
            }
            return best;
        }, (v) => Math.min(Date.now() + (v ? 1 : 6) * HOUR, v ? v.airingAt * 1000 : Infinity));
    }

    function malScore(malId) {
        return getJson(`${API}/mal/${malId}`, { headers: { 'X-Jellyfin-Token': window.ApiClient.accessToken() || '' } });
    }

    // ---------------------------------------------------------------- rendering
    function el(tag, className, text) {
        const node = document.createElement(tag);
        node.className = className;
        if (text) node.textContent = text;
        return node;
    }

    function scoreBadge(malId, score) {
        const a = el('a', 'mediaInfoItem jfa-mal');
        a.href = `https://myanimelist.net/anime/${malId}`;
        a.target = '_blank';
        a.rel = 'noopener';
        a.title = score.votes ? `MyAnimeList score from ${score.votes.toLocaleString()} votes` : 'MyAnimeList score';
        const label = document.createElement('b');
        label.textContent = 'MAL';
        a.append(label, score.score ? `★ ${score.score.toFixed(2)}` : 'No score yet');
        return a;
    }

    function timeLeft(airingAt) {
        const s = Math.floor(airingAt - Date.now() / 1000);
        if (s <= 0) return 'Out now';
        const two = (n) => String(n).padStart(2, '0');
        const days = Math.floor(s / 86400);
        return `${days ? days + 'd ' : ''}${two(Math.floor(s / 3600) % 24)}h ${two(Math.floor(s / 60) % 60)}m ${two(s % 60)}s`;
    }

    function countdown(next) {
        const box = el('div', 'jfa-next');
        const time = el('span', 'jfa-time', timeLeft(next.airingAt));
        box.append(
            el('span', 'jfa-ep', `${next.title ? next.title + ' · ' : ''}Episode ${next.episode}`),
            time,
            el('span', 'jfa-date', new Date(next.airingAt * 1000).toLocaleString(undefined,
                { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })));
        // Changing the text node's data doesn't wake the page observers every second
        const timer = setInterval(() => {
            if (!box.isConnected) return clearInterval(timer);
            time.firstChild.data = timeLeft(next.airingAt);
        }, 1000);
        return box;
    }

    // ---------------------------------------------------------------- placement
    const infoFor = {}; // item id -> { malId, score, next }, filled in as answers arrive

    function currentItemId() {
        const m = /^#\/details\?(.*)$/.exec(location.hash);
        const id = m && new URLSearchParams(m[1]).get('id');
        return id && /^[0-9a-f]{32}$/i.test(id) ? id.toLowerCase() : null;
    }

    async function load(id) {
        const info = infoFor[id] = {};
        try {
            const item = await jellyfinItem(id);
            if (item.Type !== 'Series' && item.Type !== 'Season') return;
            if (item.Type === 'Season' && !item.IndexNumber) return; // specials
            const ids = await animeIds(item);
            await Promise.all([
                ids.mal && malScore(ids.mal).then((score) => { info.malId = ids.mal; info.score = score; }),
                ids.anilist && nextEpisode(ids.anilist, item.Type === 'Series').then((next) => { info.next = next; })
            ]);
        } catch (e) {
            console.warn('[anime-info]', e);
            setTimeout(() => { delete infoFor[id]; }, 60e3); // a site was busy: try again on the next visit
        } finally {
            schedule();
        }
    }

    function ensure() {
        const id = currentItemId();
        const page = document.querySelector('.page.itemDetailPage:not(.hide)');
        const row = page && page.querySelector('.itemMiscInfo-primary');
        if (!id || !row || !window.ApiClient || !window.ApiClient.getCurrentUserId()) return;
        if (!infoFor[id]) load(id);
        const { malId, score, next } = infoFor[id];

        // Jellyfin reuses the page for other items, so clear what belongs to another one
        for (const old of page.querySelectorAll('.jfa-mal, .jfa-next')) {
            if (old.dataset.itemId !== id) old.remove();
        }
        row.classList.toggle('jfa-scored', !!score);
        if (score && !row.querySelector('.jfa-mal')) {
            const badge = scoreBadge(malId, score);
            badge.dataset.itemId = id;
            row.append(badge);
        }
        const content = page.querySelector('.detailPagePrimaryContent');
        if (next && content && !page.querySelector('.jfa-next')) {
            const box = countdown(next);
            box.dataset.itemId = id;
            content.prepend(box); // full width above the description, also on phones
        }
    }

    let queued = false;
    function schedule() {
        if (queued) return;
        queued = true;
        setTimeout(() => { queued = false; ensure(); }, 50);
    }
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('hashchange', schedule);
    schedule();
})();
