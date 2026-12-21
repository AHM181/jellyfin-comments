// Jellyfin pause screen (for the JavaScript Injector plugin)
// Replaces Jellyfin Enhanced's pause screen with a cleaner one: sharp backdrop,
// logo or big title, season/episode, description (falls back to the show's
// description), progress, time left and a clock. Click or press any key to resume.
(function () {
    'use strict';
    if (window.__pauseScreenLoaded) return;
    window.__pauseScreenLoaded = true;

    const DELAY_MS = 30000;// how long the video must stay paused before the screen shows

    const css = document.createElement('style');
    css.textContent = `
#pause-screen-overlay { display: none !important; } /* Jellyfin Enhanced's version */
#ps2 { position: fixed; inset: 0; z-index: 99990; color: #fff; overflow: hidden; cursor: pointer;
  font-family: inherit; opacity: 0; transition: opacity .6s ease; background: #000; }
#ps2.ps2-show { opacity: 1; }
#ps2 .ps2-bg { position: absolute; inset: -3%; background-size: cover; background-position: center;
  transform: scale(1); }
#ps2.ps2-show .ps2-bg { animation: ps2-drift 40s ease-in-out infinite alternate; }
@keyframes ps2-drift { from { transform: scale(1) translate(0, 0); } to { transform: scale(1.08) translate(-1.5%, -1%); } }
#ps2 .ps2-shade { position: absolute; inset: 0;
  background: linear-gradient(90deg, rgba(0,0,0,.92) 0%, rgba(0,0,0,.75) 35%, rgba(0,0,0,.25) 70%, rgba(0,0,0,.1) 100%),
              linear-gradient(0deg, rgba(0,0,0,.85) 0%, rgba(0,0,0,0) 45%); }
#ps2 .ps2-clock { position: absolute; top: 4vh; right: 4vw; text-align: right; text-shadow: 0 2px 12px #000; }
#ps2 .ps2-time { font-size: clamp(28px, 5vw, 72px); font-weight: 300; line-height: 1; letter-spacing: .02em; }
#ps2 .ps2-date { font-size: clamp(12px, 1.2vw, 18px); opacity: .75; margin-top: .4em; }
#ps2 .ps2-main { position: absolute; left: 5vw; bottom: 9vh; width: min(46vw, 760px); }
#ps2 .ps2-paused { display: inline-flex; align-items: center; gap: .5em; font-size: clamp(11px, 1vw, 15px);
  letter-spacing: .25em; text-transform: uppercase; opacity: .7; margin-bottom: 2.2vh; }
#ps2 .ps2-paused i { width: .7em; height: .9em; border-left: .22em solid #fff; border-right: .22em solid #fff; }
#ps2 .ps2-logo { display: block; max-width: 100%; max-height: 18vh; margin-bottom: 2.5vh;
  filter: drop-shadow(0 4px 18px rgba(0,0,0,.7)); }
#ps2 .ps2-title { font-size: clamp(28px, 4.2vw, 68px); font-weight: 700; line-height: 1.05; margin: 0 0 2vh;
  text-shadow: 0 4px 20px rgba(0,0,0,.6); }
#ps2 .ps2-meta { display: flex; flex-wrap: wrap; align-items: center; gap: .4em .9em;
  font-size: clamp(13px, 1.25vw, 20px); opacity: .85; margin-bottom: 1.2vh; }
#ps2 .ps2-meta .ps2-tag { border: 1px solid rgba(255,255,255,.5); border-radius: .25em; padding: 0 .4em; font-size: .85em; }
#ps2 .ps2-ep { font-size: clamp(18px, 2vw, 32px); font-weight: 600; margin-bottom: 1.6vh; }
#ps2 .ps2-plot { font-size: clamp(13px, 1.15vw, 19px); line-height: 1.55; opacity: .85; margin-bottom: 3vh;
  display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
#ps2 .ps2-bar { height: 4px; border-radius: 2px; background: rgba(255,255,255,.2); overflow: hidden; }
#ps2 .ps2-bar div { height: 100%; background: #00a4dc; border-radius: 2px; }
#ps2 .ps2-progress { display: flex; justify-content: space-between; gap: 1em; margin-top: 1vh;
  font-size: clamp(12px, 1vw, 16px); opacity: .75; }
#ps2 .ps2-hint { position: absolute; right: 4vw; bottom: 4vh; font-size: clamp(11px, .95vw, 14px); opacity: .5; }
@media (max-width: 700px) {
  #ps2 .ps2-main { width: auto; right: 5vw; }
  #ps2 .ps2-shade { background: linear-gradient(0deg, rgba(0,0,0,.95) 0%, rgba(0,0,0,.6) 60%, rgba(0,0,0,.3) 100%); }
  #ps2 .ps2-hint { display: none; }
}`;
    document.head.appendChild(css);

    let timer = null, clockTimer = null, overlay = null, showing = false, token = 0;

    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    const pad = (n) => String(n).padStart(2, '0');
    function fmt(ticks) {
        const s = Math.max(0, Math.floor(ticks / 1e7));
        const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
        return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
    }
    const clockText = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

    function img(id, type, tag, maxWidth) {
        return window.ApiClient.getScaledImageUrl(id, { type, tag, maxWidth, quality: 90 });
    }

    async function loadInfo() {
        const api = window.ApiClient;
        const userId = api.getCurrentUserId();
        const sessions = await api.getJSON(api.getUrl('Sessions', { deviceId: api.deviceId() }));
        const session = sessions && sessions.find((s) => s.NowPlayingItem);
        if (!session) return null;
        const item = await api.getItem(userId, session.NowPlayingItem.Id);
        const series = item.SeriesId ? await api.getItem(userId, item.SeriesId).catch(() => null) : null;

        // Backdrop: the item's own, then the show's, then the episode thumbnail
        let backdrop = null;
        if (item.BackdropImageTags?.length) backdrop = img(item.Id, 'Backdrop', item.BackdropImageTags[0], 1920);
        else if (item.ParentBackdropItemId && item.ParentBackdropImageTags?.length) backdrop = img(item.ParentBackdropItemId, 'Backdrop', item.ParentBackdropImageTags[0], 1920);
        else if (item.ImageTags?.Thumb) backdrop = img(item.Id, 'Thumb', item.ImageTags.Thumb, 1920);
        else if (item.ImageTags?.Primary) backdrop = img(item.Id, 'Primary', item.ImageTags.Primary, 1920);

        let logo = null;
        if (item.ImageTags?.Logo) logo = img(item.Id, 'Logo', item.ImageTags.Logo, 800);
        else if (item.ParentLogoItemId && item.ParentLogoImageTag) logo = img(item.ParentLogoItemId, 'Logo', item.ParentLogoImageTag, 800);

        const isEpisode = item.Type === 'Episode';
        const pos = session.PlayState?.PositionTicks || 0;
        const total = item.RunTimeTicks || session.NowPlayingItem.RunTimeTicks || 0;
        return {
            backdrop, logo, isEpisode,
            title: isEpisode ? (item.SeriesName || series?.Name) : item.Name,
            episodeLine: isEpisode
                ? [item.ParentIndexNumber != null ? `S${item.ParentIndexNumber}` : '', item.IndexNumber != null ? `E${item.IndexNumber}` : '']
                    .filter(Boolean).join(' · ') + (item.Name ? ` — ${item.Name}` : '')
                : '',
            year: item.ProductionYear || series?.ProductionYear,
            rating: item.OfficialRating || series?.OfficialRating,
            community: item.CommunityRating || series?.CommunityRating,
            genres: (item.Genres?.length ? item.Genres : series?.Genres || []).slice(0, 3),
            plot: item.Overview || series?.Overview || '',
            pos, total
        };
    }

    function render(info) {
        const now = new Date();
        const left = Math.max(0, info.total - info.pos);
        const ends = new Date(now.getTime() + left / 1e4);
        const pct = info.total ? Math.min(100, (info.pos / info.total) * 100) : 0;
        const meta = [
            info.year ? `<span>${esc(info.year)}</span>` : '',
            info.rating ? `<span class="ps2-tag">${esc(info.rating)}</span>` : '',
            info.community ? `<span>★ ${esc(Number(info.community).toFixed(1))}</span>` : '',
            info.genres.length ? `<span>${esc(info.genres.join(', '))}</span>` : ''
        ].join('');

        overlay.innerHTML = `
<div class="ps2-bg" style="${info.backdrop ? `background-image:url('${esc(info.backdrop)}')` : ''}"></div>
<div class="ps2-shade"></div>
<div class="ps2-clock"><div class="ps2-time">${esc(clockText(now))}</div>
  <div class="ps2-date">${esc(now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }))}</div></div>
<div class="ps2-main">
  <div class="ps2-paused"><i></i>Paused</div>
  ${info.logo ? `<img class="ps2-logo" alt="" src="${esc(info.logo)}">` : `<h1 class="ps2-title">${esc(info.title)}</h1>`}
  ${meta ? `<div class="ps2-meta">${meta}</div>` : ''}
  ${info.episodeLine ? `<div class="ps2-ep">${esc(info.episodeLine)}</div>` : ''}
  ${info.plot ? `<div class="ps2-plot">${esc(info.plot)}</div>` : ''}
  ${info.total ? `<div class="ps2-bar"><div style="width:${pct.toFixed(1)}%"></div></div>
  <div class="ps2-progress"><span>${fmt(info.pos)} / ${fmt(info.total)}</span>
    <span>${Math.ceil(left / 6e8)} min left · ends at ${esc(clockText(ends))}</span></div>` : ''}
</div>
<div class="ps2-hint">Click or press any key to resume</div>`;

        // A missing logo image falls back to the title text
        const logoEl = overlay.querySelector('.ps2-logo');
        if (logoEl) logoEl.onerror = () => logoEl.replaceWith(Object.assign(document.createElement('h1'), { className: 'ps2-title', textContent: info.title }));
    }

    async function show() {
        const mine = ++token;
        let info;
        try { info = await loadInfo(); } catch (e) { return; }
        const video = currentVideo();
        if (!info || mine !== token || !video || !video.paused) return;

        overlay = document.createElement('div');
        overlay.id = 'ps2';
        render(info);
        document.body.appendChild(overlay);
        requestAnimationFrame(() => overlay && overlay.classList.add('ps2-show'));
        showing = true;

        overlay.addEventListener('click', (e) => { e.stopPropagation(); resume(); });
        clockTimer = setInterval(() => {
            const now = new Date();
            const t = overlay && overlay.querySelector('.ps2-time');
            if (t) t.textContent = clockText(now);
            // keep "ends at" correct while paused
            const p = overlay && overlay.querySelector('.ps2-progress span:last-child');
            if (p && info.total) p.textContent = `${Math.ceil((info.total - info.pos) / 6e8)} min left · ends at ${clockText(new Date(now.getTime() + (info.total - info.pos) / 1e4))}`;
        }, 15000);
    }

    function hide() {
        token++;
        clearTimeout(timer);
        clearInterval(clockTimer);
        timer = null;
        if (overlay) {
            const el = overlay;
            overlay = null;
            el.classList.remove('ps2-show');
            setTimeout(() => el.remove(), 600);
        }
        showing = false;
    }

    function resume() {
        const video = currentVideo();
        hide();
        if (video && video.paused) {
            // use Jellyfin's own play/pause button so its state stays in sync
            const btn = document.querySelector('.videoOsdBottom .btnPause');
            if (btn) btn.click(); else video.play();
        }
    }

    function currentVideo() {
        return document.querySelector('video.htmlvideoplayer');
    }

    // Media events don't bubble, but a capturing listener on the document still sees them
    document.addEventListener('pause', (e) => {
        if (!(e.target instanceof HTMLVideoElement) || !e.target.classList.contains('htmlvideoplayer')) return;
        if (e.target.ended) return;
        clearTimeout(timer);
        timer = setTimeout(show, DELAY_MS);
    }, true);
    for (const type of ['play', 'playing', 'emptied', 'ended']) {
        document.addEventListener(type, (e) => {
            if (e.target instanceof HTMLVideoElement) hide();
        }, true);
    }

    document.addEventListener('keydown', (e) => {
        if (!showing) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Escape' || e.key === 'Backspace') hide(); else resume();
    }, true);

    // Leaving the player page
    window.addEventListener('hashchange', () => { if (!/#\/video/.test(location.hash)) hide(); });
})();
