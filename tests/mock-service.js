// In-page stand-in for the comments service, mirroring service/server.py's API.
(function () {
    const BASE = 'http://mock-comments';
    window.JF_COMMENTS_URL = BASE;
    const store = { next: 1, rows: [] };
    window.__mockStore = store;
    const realFetch = window.fetch.bind(window);
    const now = () => Math.floor(Date.now() / 1000);
    const me = () => ({ id: window.ApiClient.getCurrentUserId(), name: 'ali', admin: true });
    const json = (status, data) => new Response(data == null ? null : JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
    // a comment from someone else so replies and permissions can be seen
    store.rows.push({ id: store.next++, itemId: null, parentId: null, userId: 'f'.repeat(32), userName: 'Maraheen', rating: 4,
        body: 'الموسم الأول كان ممتاز، خصوصاً الحلقات الأخيرة!', spoiler: false, createdAt: now() - 7200, editedAt: null });
    store.rows.push({ id: store.next++, itemId: null, parentId: null, userId: 'e'.repeat(32), userName: 'Sara', rating: 2,
        body: 'The ending was a letdown, the main character just gives up.', spoiler: true, createdAt: now() - 3600, editedAt: null });
    window.fetch = async (url, opts = {}) => {
        if (typeof url !== 'string' || !url.startsWith(BASE)) return realFetch(url, opts);
        const path = url.slice(BASE.length);
        const method = opts.method || 'GET';
        const body = opts.body ? JSON.parse(opts.body) : {};
        let m;
        if ((m = /^\/items\/([0-9a-f]{32})\/comments$/.exec(path))) {
            const itemId = m[1];
            store.rows.forEach((r) => { if (r.itemId == null) r.itemId = itemId; });
            if (method === 'GET') {
                const rows = store.rows.filter((r) => r.itemId === itemId).sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
                const top = rows.filter((r) => r.parentId == null).map((r) => Object.assign({}, r, { replies: rows.filter((x) => x.parentId === r.id) })).reverse();
                const latest = {};
                [...top].reverse().forEach((c) => { if (c.rating) latest[c.userId] = c.rating; });
                const ratings = Object.values(latest);
                return json(200, { comments: top, me: me(), summary: { ratingCount: ratings.length,
                    ratingAverage: ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : null, commentCount: rows.length } });
            }
            if (method === 'POST') {
                let parentId = body.parentId ?? null;
                if (parentId != null) { const p = store.rows.find((r) => r.id === parentId); parentId = p.parentId || p.id; }
                const row = { id: store.next++, itemId, parentId, userId: me().id, userName: me().name, rating: parentId ? null : (body.rating ?? null),
                    body: body.body, spoiler: !!body.spoiler, createdAt: now(), editedAt: null };
                store.rows.push(row);
                return json(201, row);
            }
        }
        if ((m = /^\/comments\/(\d+)$/.exec(path))) {
            const row = store.rows.find((r) => r.id === +m[1]);
            if (!row) return json(404, { error: 'comment not found' });
            if (method === 'PATCH') { Object.assign(row, { body: body.body, spoiler: !!body.spoiler, editedAt: now() }); if ('rating' in body && row.parentId == null) row.rating = body.rating; return json(200, row); }
            if (method === 'DELETE') { store.rows = store.rows.filter((r) => r.id !== row.id && r.parentId !== row.id); return json(204, null); }
        }
        return json(404, { error: 'not found' });
    };
})();
