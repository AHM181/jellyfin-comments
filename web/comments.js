// Jellyfin comments & ratings (for the JavaScript Injector plugin)
// Adds an always-open "Comments & Ratings" section at the bottom of every
// movie, series, season and episode page: rating summary, conversations with
// replies, and a box to write a new comment with an optional 1-5 star rating.
// Talks to the jellyfin-comments Docker service (see docker-compose.yml).
(function () {
    'use strict';
    if (window.__jfCommentsLoaded) return;
    window.__jfCommentsLoaded = true;

    // Where the comments service is, depending on the address Jellyfin was opened with.
    // A secure (https) page can only call a secure service, so the public domain
    // gets its own Cloudflare address; on the home network it's the VM's port 8097.
    const SERVICE_FOR_HOST = {
        'jellyfin.rexfightme.vip': 'https://comments.rexfightme.vip'
    };
    const API = window.JF_COMMENTS_URL || SERVICE_FOR_HOST[location.hostname] ||
        `${location.protocol}//${location.hostname}:8097`;
    const MAX_CHARS = 4000;

    // ---------------------------------------------------------------- styles
    const css = document.createElement('style');
    css.textContent = `
.jfc { margin: 2.5em 0 1.5em; padding-top: 2em; border-top: 1px solid rgba(255,255,255,.1); font-size: 1.15em; box-sizing: border-box; width: 100%; }
.jfc-head { display: flex; flex-direction: column; align-items: center; text-align: center; gap: .35em; margin-bottom: 1.6em; }
.jfc-head h2 { margin: 0; font-size: 1.8em; }
.jfc-summary { opacity: .8; font-size: 1em; }
.jfc-summary .jfc-gold { color: #f5c518; font-weight: 600; }
.jfc-all { font-size: .85em; color: #00a4dc; text-decoration: none; }
.jfc-all:hover { text-decoration: underline; }
.jfc-list { display: flex; flex-direction: column; gap: 1.1em; margin-bottom: 1.6em; }
.jfc-empty, .jfc-note { opacity: .65; padding: .6em 0; }
.jfc-c { display: flex; gap: .8em; }
.jfc-av { flex: 0 0 auto; width: 3em; height: 3em; border-radius: 50%; object-fit: cover;
  background: #3a3a3a; display: flex; align-items: center; justify-content: center; font-weight: 700; color: #fff; }
.jfc-replies .jfc-av { width: 2.1em; height: 2.1em; font-size: .85em; }
.jfc-main { flex: 1 1 auto; min-width: 0; }
.jfc-meta { display: flex; flex-wrap: wrap; align-items: center; gap: .15em .6em; font-size: .9em; }
.jfc-name { font-weight: 600; }
.jfc-time { opacity: .55; }
.jfc-stars { color: #f5c518; letter-spacing: .05em; }
.jfc-body { margin: .3em 0 .25em; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.5; unicode-bidi: plaintext; }
.jfc-spoiler { position: relative; cursor: pointer; border-radius: .3em; }
.jfc-spoiler .jfc-text { filter: blur(6px); user-select: none; }
.jfc-spoiler::after { content: attr(data-label); position: absolute; inset: 0; display: flex; align-items: center;
  justify-content: center; font-size: .85em; font-weight: 600; background: rgba(0,0,0,.35); border-radius: .3em; }
.jfc-actions { display: flex; gap: 1em; font-size: .85em; }
.jfc-link { background: none; border: 0; padding: 0; color: inherit; opacity: .6; cursor: pointer; font: inherit; }
.jfc-link:hover, .jfc-link:focus-visible { opacity: 1; text-decoration: underline; }
.jfc-link.jfc-danger:hover { color: #ff6b6b; }
.jfc-replies { margin-top: .8em; padding-left: 1em; border-left: 2px solid rgba(255,255,255,.12);
  display: flex; flex-direction: column; gap: .8em; }
.jfc-form { display: flex; flex-direction: column; gap: .55em; margin-top: .6em; }
.jfc-compose { background: rgba(255,255,255,.04); border: 1px solid rgba(255,255,255,.1); border-radius: .6em; padding: 1em; }
.jfc-compose-title { font-weight: 600; margin-bottom: .2em; }
.jfc-form textarea { width: 100%; box-sizing: border-box; min-height: 5.5em; resize: vertical; padding: .7em .8em;
  border-radius: .4em; border: 1px solid rgba(255,255,255,.18); background: rgba(0,0,0,.35); color: inherit;
  font: inherit; line-height: 1.45; unicode-bidi: plaintext; }
.jfc-form textarea:focus { outline: none; border-color: #00a4dc; }
.jfc-row { display: flex; flex-wrap: wrap; align-items: center; gap: .6em 1.2em; }
.jfc-row .jfc-grow { flex: 1 1 auto; }
.jfc-pick { display: inline-flex; align-items: center; gap: .1em; }
.jfc-pick button { background: none; border: 0; padding: 0 .05em; font-size: 1.5em; line-height: 1; cursor: pointer;
  color: rgba(255,255,255,.3); }
.jfc-pick button.on { color: #f5c518; }
.jfc-pick-label { font-size: .85em; opacity: .65; margin-right: .4em; }
.jfc-check { display: inline-flex; align-items: center; gap: .4em; font-size: .9em; cursor: pointer; opacity: .85; }
.jfc-count { font-size: .8em; opacity: .5; }
.jfc-btn { border: 0; border-radius: .35em; padding: .55em 1.2em; font: inherit; font-weight: 600; cursor: pointer;
  background: #00a4dc; color: #fff; }
.jfc-btn:disabled { opacity: .5; cursor: default; }
.jfc-btn.jfc-plain { background: rgba(255,255,255,.12); }
.jfc-err { color: #ff8a8a; font-size: .9em; }
`;
    document.head.appendChild(css);

    // ---------------------------------------------------------------- helpers
    function h(tag, props, ...children) {
        const el = document.createElement(tag);
        for (const [k, v] of Object.entries(props || {})) {
            if (v == null || v === false) continue;
            if (k === 'class') el.className = v;
            else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
            else if (k === 'text') el.textContent = v;
            else el.setAttribute(k, v === true ? '' : v);
        }
        for (const c of children.flat()) if (c != null && c !== false) el.append(c);
        return el;
    }

    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    function ago(seconds) {
        const diff = seconds - Date.now() / 1000;
        const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
        for (const [unit, size] of units) {
            if (Math.abs(diff) >= size) return rtf.format(Math.round(diff / size), unit);
        }
        return rtf.format(0, 'second') === 'now' ? 'just now' : rtf.format(0, 'second');
    }

    const starText = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);

    async function api(method, path, body) {
        const client = window.ApiClient;
        const token = client && client.accessToken && client.accessToken();
        const res = await fetch(API + path, {
            method,
            headers: Object.assign({ 'X-Jellyfin-Token': token || '' }, body ? { 'Content-Type': 'application/json' } : {}),
            body: body ? JSON.stringify(body) : undefined
        });
        const data = res.status === 204 ? null : await res.json().catch(() => null);
        if (!res.ok) throw new Error((data && data.error) || `Error ${res.status}`);
        return data;
    }

    function avatar(userId, name) {
        const client = window.ApiClient;
        const fallback = () => h('div', { class: 'jfc-av', text: (name || '?').trim().charAt(0).toUpperCase() });
        if (!client) return fallback();
        const img = h('img', { class: 'jfc-av', alt: '', loading: 'lazy',
            src: client.getUrl(`Users/${userId}/Images/Primary`, { height: 96, quality: 90 }) });
        img.addEventListener('error', () => img.replaceWith(fallback()));
        return img;
    }

    // Typing in our boxes must not trigger Jellyfin or plugin keyboard shortcuts
    function guardKeys(el, onSubmit) {
        el.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && onSubmit) { e.preventDefault(); onSubmit(); }
        });
        el.addEventListener('keyup', (e) => e.stopPropagation());
        el.addEventListener('keypress', (e) => e.stopPropagation());
        return el;
    }

    function starPicker(initial) {
        let value = initial || null;
        const buttons = [1, 2, 3, 4, 5].map((n) => h('button', {
            type: 'button', title: `${n} star${n > 1 ? 's' : ''}`, 'aria-label': `${n} stars`, text: '★',
            onclick: () => { value = value === n ? null : n; paint(); }
        }));
        const label = h('span', { class: 'jfc-pick-label' });
        const paint = () => {
            buttons.forEach((b, i) => b.classList.toggle('on', value != null && i < value));
            label.textContent = value ? `Your rating: ${value}/5` : 'Rate it (optional)';
        };
        paint();
        return { el: h('span', { class: 'jfc-pick' }, label, buttons), get: () => value };
    }

    // A comment form used for new comments, replies and edits
    function commentForm({ withRating, initial, placeholder, submitLabel, onSubmit, onCancel, autofocus }) {
        const text = guardKeys(h('textarea', { maxlength: MAX_CHARS, placeholder, dir: 'auto' }), () => submit());
        text.value = (initial && initial.body) || '';
        const stars = withRating ? starPicker(initial && initial.rating) : null;
        const spoiler = h('input', { type: 'checkbox' });
        spoiler.checked = !!(initial && initial.spoiler);
        const count = h('span', { class: 'jfc-count' });
        const err = h('div', { class: 'jfc-err' });
        const btn = h('button', { class: 'jfc-btn', type: 'button', text: submitLabel, onclick: () => submit() });
        const updateCount = () => { count.textContent = text.value.length > MAX_CHARS - 500 ? `${text.value.length}/${MAX_CHARS}` : ''; };
        text.addEventListener('input', updateCount);
        updateCount();

        async function submit() {
            const body = text.value.trim();
            if (!body) { err.textContent = 'Write something first.'; text.focus(); return; }
            btn.disabled = true; err.textContent = '';
            try {
                await onSubmit({ body, rating: stars ? stars.get() : undefined, spoiler: spoiler.checked });
            } catch (e) {
                err.textContent = e.message || 'Something went wrong.';
                btn.disabled = false;
            }
        }

        const form = h('div', { class: 'jfc-form' },
            stars && stars.el,
            text,
            h('div', { class: 'jfc-row' },
                h('label', { class: 'jfc-check' }, spoiler, 'Contains spoilers'),
                h('span', { class: 'jfc-grow' }),
                count,
                onCancel && h('button', { class: 'jfc-btn jfc-plain', type: 'button', text: 'Cancel', onclick: onCancel }),
                btn),
            err);
        if (autofocus) setTimeout(() => { text.focus(); text.setSelectionRange(text.value.length, text.value.length); }, 0);
        return form;
    }

    // ---------------------------------------------------------------- rendering
    function renderComment(c, ctx, thread) {
        const isReply = c.parentId != null;
        const mine = ctx.me && c.userId === ctx.me.id;
        const canDelete = mine || (ctx.me && ctx.me.admin);

        const text = h('span', { class: 'jfc-text', text: c.body });
        const body = h('div', { class: 'jfc-body', dir: 'auto' }, text);
        if (c.spoiler) {
            body.classList.add('jfc-spoiler');
            body.setAttribute('data-label', 'Spoiler, click to show');
            body.title = 'Click to show';
            body.addEventListener('click', () => { body.classList.remove('jfc-spoiler'); body.removeAttribute('title'); }, { once: true });
        }

        const main = h('div', { class: 'jfc-main' });
        const slot = h('div');
        const actions = h('div', { class: 'jfc-actions' },
            h('button', { class: 'jfc-link', type: 'button', text: 'Reply', onclick: () => thread.open(isReply ? c.userName : null) }),
            mine && h('button', { class: 'jfc-link', type: 'button', text: 'Edit', onclick: () => {
                const form = commentForm({
                    withRating: !isReply, initial: c, submitLabel: 'Save', autofocus: true,
                    onCancel: () => { form.replaceWith(body); actions.hidden = false; },
                    onSubmit: async (v) => {
                        const patch = { body: v.body, spoiler: v.spoiler };
                        if (!isReply) patch.rating = v.rating;
                        await api('PATCH', `/comments/${c.id}`, patch);
                        ctx.reload();
                    }
                });
                body.replaceWith(form);
                actions.hidden = true;
            } }),
            canDelete && h('button', { class: 'jfc-link jfc-danger', type: 'button', text: 'Delete', onclick: async () => {
                const extra = !isReply && c.replies && c.replies.length ? ` Its ${c.replies.length} repl${c.replies.length > 1 ? 'ies' : 'y'} will be deleted too.` : '';
                if (!confirm(`Delete this comment?${extra}`)) return;
                try { await api('DELETE', `/comments/${c.id}`); ctx.reload(); } catch (e) { alert(e.message); }
            } }));

        main.append(
            h('div', { class: 'jfc-meta' },
                h('span', { class: 'jfc-name', text: c.userName }),
                c.rating && h('span', { class: 'jfc-stars', title: `${c.rating}/5`, text: starText(c.rating) }),
                h('span', { class: 'jfc-time', title: new Date(c.createdAt * 1000).toLocaleString(), text: ago(c.createdAt) + (c.editedAt ? ' · edited' : '') })),
            body, actions, slot);
        return { el: h('div', { class: 'jfc-c' }, avatar(c.userId, c.userName), main), main };
    }

    function renderThread(c, ctx) {
        const thread = {}; // .open(mention) is set below; Reply buttons in this conversation call it
        const top = renderComment(c, ctx, thread);
        const replies = h('div', { class: 'jfc-replies' });
        for (const r of c.replies) replies.append(renderComment(r, ctx, thread).el);
        const replySlot = h('div');
        replies.append(replySlot);
        if (!c.replies.length) replies.hidden = true;
        top.main.append(replies);
        thread.open = (mention) => {
            replies.hidden = false;
            replySlot.replaceChildren(commentForm({
                withRating: false, autofocus: true, submitLabel: 'Reply',
                placeholder: `Reply to ${c.userName}…`,
                initial: mention ? { body: `@${mention} ` } : null,
                onCancel: () => { replySlot.replaceChildren(); if (!c.replies.length) replies.hidden = true; },
                onSubmit: async (v) => {
                    await api('POST', `/items/${ctx.itemId}/comments`, { body: v.body, spoiler: v.spoiler, parentId: c.id });
                    ctx.reload();
                }
            }));
        };
        return top.el;
    }

    async function load(section, itemId) {
        const token = section.dataset.loadToken = String(Math.random());
        const summary = section.querySelector('.jfc-summary');
        const list = section.querySelector('.jfc-list');
        const compose = section.querySelector('.jfc-compose');
        let data;
        try {
            data = await api('GET', `/items/${itemId}/comments`);
        } catch (e) {
            if (section.dataset.loadToken !== token) return;
            list.replaceChildren(h('div', { class: 'jfc-note', text: e instanceof TypeError
                ? "Comments aren't available right now (the comments service can't be reached)."
                : `Comments couldn't load: ${e.message}` }));
            compose.hidden = true;
            return;
        }
        if (section.dataset.loadToken !== token) return;

        const s = data.summary;
        summary.replaceChildren(
            s.ratingCount ? h('span', null, h('span', { class: 'jfc-gold', text: `★ ${s.ratingAverage.toFixed(1)}` }),
                ` from ${s.ratingCount} rating${s.ratingCount > 1 ? 's' : ''} · `) : '',
            `${s.commentCount} comment${s.commentCount === 1 ? '' : 's'}`);

        const ctx = { itemId, me: data.me, reload: () => load(section, itemId) };
        const items = data.comments.map((c) => renderThread(c, ctx));
        list.replaceChildren(...(items.length ? items : [h('div', { class: 'jfc-empty', text: 'No comments yet. Be the first!' })]));

        compose.hidden = false;
        compose.replaceChildren(
            h('div', { class: 'jfc-compose-title', text: 'Write a comment' }),
            commentForm({
                withRating: true, submitLabel: 'Post', placeholder: 'What did you think?',
                onSubmit: async (v) => {
                    await api('POST', `/items/${itemId}/comments`, { body: v.body, rating: v.rating, spoiler: v.spoiler });
                    load(section, itemId);
                }
            }));
    }

    // ---------------------------------------------------------------- placement
    const SUPPORTED = new Set(['Movie', 'Series', 'Season', 'Episode', 'Video', 'MusicVideo']);
    const typeCache = {};

    function currentItemId() {
        const m = /^#\/details\?(.*)$/.exec(location.hash);
        if (!m) return null;
        const id = new URLSearchParams(m[1]).get('id');
        return id && /^[0-9a-f]{32}$/i.test(id) ? id.toLowerCase() : null;
    }

    async function itemType(id) {
        if (!typeCache[id]) {
            const client = window.ApiClient;
            typeCache[id] = client.getItem(client.getCurrentUserId(), id).then((it) => it.Type).catch(() => null);
        }
        return typeCache[id];
    }

    // Full width, right above Cast & Crew (the page's secondary container);
    // at the bottom if a page has no such container.
    function place(container, section) {
        const castAndMore = container.querySelector(':scope > .detailPageSecondaryContainer');
        if (castAndMore) {
            if (section.nextElementSibling !== castAndMore) container.insertBefore(section, castAndMore);
        } else if (container.lastElementChild !== section) {
            container.append(section);
        }
    }

    let busy = false;
    async function ensure() {
        if (busy) return;
        const id = currentItemId();
        const page = document.querySelector('.page.itemDetailPage:not(.hide)');
        const container = page && page.querySelector('.detailPageWrapperContainer');
        if (!id || !container || !window.ApiClient || !window.ApiClient.getCurrentUserId()) return;

        let section = container.querySelector(':scope > .jfc');
        if (section && section.dataset.itemId === id) {
            place(container, section); // Jellyfin may have re-rendered around it
            return;
        }
        busy = true;
        try {
            const type = await itemType(id);
            if (currentItemId() !== id) return;
            if (!SUPPORTED.has(type)) { if (section) section.remove(); return; }
            if (section) section.remove();
            section = h('div', { class: 'jfc verticalSection detailVerticalSection padded-left padded-right' },
                h('div', { class: 'jfc-head' },
                    h('h2', { class: 'sectionTitle', text: 'Comments & Ratings' }),
                    h('span', { class: 'jfc-summary' }),
                    h('a', { class: 'jfc-all', href: API + '/', target: '_blank', rel: 'noopener', text: 'See all comments ↗' })),
                h('div', { class: 'jfc-list' }, h('div', { class: 'jfc-note', text: 'Loading comments…' })),
                h('div', { class: 'jfc-compose', hidden: true }));
            section.dataset.itemId = id;
            place(container, section);
            load(section, id);
        } finally {
            busy = false;
        }
    }

    let queued = false;
    const schedule = () => {
        if (queued) return;
        queued = true;
        setTimeout(() => { queued = false; ensure(); }, 50);
    };
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('hashchange', schedule);
    schedule();
})();
