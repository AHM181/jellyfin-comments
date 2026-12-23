// Jellyfin subtitle size and position control (for the JavaScript Injector plugin)
// Adds an "Aa" button to the video player and keyboard shortcuts:
//   ]  bigger          [  smaller          \  normal size
//   Shift+↑  higher    Shift+↓  lower
// Works on text subtitles (SRT, VTT, embedded text) and styled ASS/SSA ones.
// Image-based (PGS/VobSub) subtitles are pictures and can't be changed.
// Plays along with the Jellyfin Enhanced plugin: the size here multiplies the
// size picked in Jellyfin Enhanced's subtitle settings.
(function () {
    'use strict';
    if (window.__subSizeLoaded) return;
    window.__subSizeLoaded = true;

    const KEY = 'subtitleSizeScale';
    const STEP = 0.1, MIN = 0.5, MAX = 3;
    const BASE_VH = 4.5; // roughly Jellyfin's "Normal" size, as % of screen height

    // Position = how far down the screen the bottom of the subtitles sits (%)
    const POS_KEY = 'subtitlePositionPct';
    const POS_DEFAULT = 92, POS_MIN = 40, POS_MAX = 98, POS_STEP = 2;

    let scale = null; // null = normal size
    let pos = POS_DEFAULT;
    try {
        const saved = parseFloat(localStorage.getItem(KEY));
        if (saved >= MIN && saved <= MAX) scale = saved;
        const savedPos = parseFloat(localStorage.getItem(POS_KEY));
        if (savedPos >= POS_MIN && savedPos <= POS_MAX) pos = savedPos;
    } catch (e) { /* storage blocked */ }

    // Chrome-based browsers ignore size changes on their built-in subtitle display,
    // so have Jellyfin draw subtitles itself (Settings > Subtitles > Subtitle styling: Custom).
    // Jellyfin keeps this setting per user, under "<userId>-localplayersubtitleappearance3".
    let customSetFor = null;
    function ensureCustomStyling() {
        const userId = window.ApiClient && window.ApiClient.getCurrentUserId && window.ApiClient.getCurrentUserId();
        if (!userId || customSetFor === userId) return;
        customSetFor = userId;
        try {
            const key = userId + '-localplayersubtitleappearance3';
            const appearance = JSON.parse(localStorage.getItem(key) || '{}');
            if (appearance.subtitleStyling !== 'Custom') {
                appearance.subtitleStyling = 'Custom';
                localStorage.setItem(key, JSON.stringify(appearance));
            }
        } catch (e) { /* storage blocked */ }
    }

    // Jellyfin Enhanced re-applies its own inline subtitle size and position
    // constantly, so hook the function it uses and scale its size instead of
    // fighting it. Its position comes from currentSettings, which we set in memory.
    function enhanced() {
        const je = window.JellyfinEnhanced;
        return je && typeof je.applySubtitleStyles === 'function' ? je : null;
    }
    function hookEnhanced() {
        const je = enhanced();
        if (!je || je.applySubtitleStyles.__subSize) return;
        const original = je.applySubtitleStyles;
        const hooked = function (textColor, bgColor, fontSize, ...rest) {
            if (scale !== null && typeof fontSize === 'number') fontSize = +(fontSize * scale).toFixed(3);
            if (je.currentSettings) je.currentSettings.subtitleVerticalPosition = pos;
            return original.call(this, textColor, bgColor, fontSize, ...rest);
        };
        hooked.__subSize = true;
        je.applySubtitleStyles = hooked;
        if (je.currentSettings) je.currentSettings.subtitleVerticalPosition = pos;
        if (document.querySelector('video')) je.applySavedStylesWhenReady?.();
    }
    function enhancedActive() {
        const je = enhanced();
        return !!(je && je.currentSettings && !je.currentSettings.disableCustomSubtitleStyles);
    }

    const style = document.createElement('style');
    style.id = 'subtitle-size-override';

    // ---- Styled ASS/SSA subtitles ----
    // Jellyfin draws these on a canvas from a worker, out of CSS's reach. So send
    // that worker an edited copy of the subtitle file. Only spoken lines change:
    // signs placed at an exact spot on the picture stay as they are.
    const ASS_TAG = '__subsize';

    // Old SSA numbering: 1-3 bottom, 5-7 top, 9-11 middle. ASS: 1-3, 7-9, 4-6.
    const fromSsaAlign = (a) => (a >= 9 ? a - 5 : a >= 5 ? a + 2 : a);

    function editAss(text, factor, up) { // up = share of the screen height to move up
        const lines = text.split(/\r?\n/);
        const header = (name) => {
            const line = lines.find(l => l.toLowerCase().startsWith(name.toLowerCase() + ':'));
            return line ? parseFloat(line.slice(name.length + 1)) || 0 : 0;
        };
        const resX = header('PlayResX');
        const height = header('PlayResY') || (resX ? resX * 3 / 4 : 288);
        const shift = up * height;
        const maxMargin = height * 0.2; // further up than this is a sign, not speech
        const num = (n) => String(+n.toFixed(2));
        const fieldsOf = (line) => line.slice(line.indexOf(':') + 1).split(',').map(s => s.trim());
        const cleanName = (s) => s.trim().replace(/^\*+/, '');
        const moved = (margin) => String(Math.max(0, Math.round(margin + shift)));

        const styles = {};
        const out = [];
        let section = '', styleCols = [], eventCols = [];
        for (const line of lines) {
            const head = line.match(/^\s*\[(.+?)\]/);
            if (head) section = head[1].toLowerCase();
            const inStyles = /^v4\+? styles/.test(section);

            if (inStyles && /^Format:/i.test(line)) styleCols = fieldsOf(line).map(s => s.toLowerCase());
            else if (section === 'events' && /^Format:/i.test(line)) eventCols = fieldsOf(line).map(s => s.toLowerCase());
            else if (inStyles && /^Style:/i.test(line)) {
                const values = fieldsOf(line);
                const at = (name) => styleCols.indexOf(name);
                const name = cleanName(values[at('name')] || '');
                let align = parseInt(values[at('alignment')], 10) || 2;
                if (!section.includes('+')) align = fromSsaAlign(align);
                const margin = parseFloat(values[at('marginv')]) || 0;
                styles[name] = { align, margin };
                out.push(line);

                // A resized copy for the spoken lines; signs keep the original style
                values[at('name')] = name + ASS_TAG;
                for (const col of ['fontsize', 'outline', 'shadow']) {
                    if (at(col) >= 0) values[at(col)] = num((parseFloat(values[at(col)]) || 0) * factor);
                }
                if (align <= 3 && at('marginv') >= 0) values[at('marginv')] = moved(margin);
                out.push('Style: ' + values.join(','));
                continue;
            } else if (section === 'events' && /^Dialogue:/i.test(line)) {
                out.push(editLine(line));
                continue;
            }
            out.push(line);
        }
        return out.join('\n');

        function editLine(line) {
            const parts = line.slice(line.indexOf(':') + 1).split(',');
            const textAt = eventCols.length - 1; // the text comes last and may contain commas
            const styleAt = eventCols.indexOf('style'), marginAt = eventCols.indexOf('marginv');
            if (styleAt < 0 || parts.length <= textAt) return line;
            let body = parts.slice(textAt).join(',');
            let name = cleanName(parts[styleAt]);
            if (!styles[name]) name = 'Default';
            const style = styles[name];
            if (!style || /\\(pos|move|org|i?clip)\s*\(|\\p[1-9]/.test(body)) return line;

            const an = body.match(/\\an([1-9])/), a = body.match(/\\a(\d+)/);
            const align = an ? +an[1] : a ? fromSsaAlign(+a[1]) : style.align;
            const own = marginAt >= 0 ? parseFloat(parts[marginAt]) || 0 : 0;
            if ((align >= 4 && align <= 6) || (own || style.margin) > maxMargin) return line;

            parts[styleAt] = name + ASS_TAG;
            if (marginAt >= 0) {
                // 0 means "use the style's margin", so never write a plain 0 by accident
                if (align <= 3 && (own || style.align > 3)) parts[marginAt] = String(Math.max(1, +moved(own || style.margin)));
                else if (align > 3 && !own && style.align <= 3) parts[marginAt] = String(Math.max(1, Math.round(style.margin)));
            }
            body = body.replace(/\{[^}]*\}/g, tags => tags
                .replace(/\\fs(\d+(?:\.\d+)?)/g, (m, size) => '\\fs' + num(size * factor))
                .replace(/\\r([^\\}]+)/g, (m, other) => styles[cleanName(other)] ? '\\r' + cleanName(other) + ASS_TAG : m));
            return line.slice(0, line.indexOf(':') + 1) + parts.slice(0, textAt).concat(body).join(',');
        }
    }

    let ass = null; // the running renderer: { worker, post, url, content, ready, edited, redraw }
    let assTimer;

    function applyAss() {
        clearTimeout(assTimer);
        assTimer = setTimeout(async () => {
            const cur = ass;
            const normal = scale === null && pos === POS_DEFAULT;
            if (!cur || !cur.ready || (normal && !cur.edited)) return;
            try {
                if (cur.content == null) {
                    const res = await fetch(cur.url);
                    if (!res.ok) throw new Error('HTTP ' + res.status);
                    cur.content = await res.text();
                }
                if (cur !== ass) return; // another video or track started meanwhile
                const content = scale === null && pos === POS_DEFAULT ? cur.content
                    : editAss(cur.content, scale || 1, (POS_DEFAULT - pos) / 100);
                cur.edited = true;
                cur.post({ target: 'set-track', content });
                // The next minutes are already drawn at the old size. The renderer only
                // drops those when its size changes, so shrink it and put it back. Even
                // then it keeps the next few seconds, counted from the video's time, so
                // show it a time long before the start while it shrinks.
                const canvas = document.querySelector('.libassjs-canvas');
                const video = document.querySelector('video.htmlvideoplayer');
                if (canvas && canvas.width && video) {
                    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => -1e6 });
                    try {
                        cur.worker.dispatchEvent(new MessageEvent('message', { data: {
                            target: 'canvas', op: 'resize',
                            width: Math.ceil(canvas.width / 2), height: Math.ceil(canvas.height / 2)
                        } }));
                    } finally { delete video.currentTime; }
                    window.dispatchEvent(new Event('resize'));
                    if (cur.redraw) cur.redraw(); // forget the line on screen too
                }
            } catch (e) { console.warn('Subtitle size: could not change the ASS subtitles', e); }
        }, 150);
    }

    // Notice when Jellyfin starts its ASS renderer
    function watchAss(worker) {
        const post = worker.postMessage.bind(worker);
        const cur = { worker, post, url: null, content: null, ready: false, edited: false, redraw: null };

        // The renderer sets itself up between creating its worker and the first
        // 'worker-init' message. Catch its "video was seeked" step on the way: that
        // makes it redraw the current line.
        const listen = EventTarget.prototype.addEventListener;
        const stopListening = () => { EventTarget.prototype.addEventListener = listen; };
        EventTarget.prototype.addEventListener = function (type, fn, ...rest) {
            if (type === 'seeked' && this instanceof HTMLVideoElement) cur.redraw = fn;
            return listen.call(this, type, fn, ...rest);
        };
        queueMicrotask(stopListening);

        worker.postMessage = function (msg, ...rest) {
            if (msg && msg.target === 'worker-init') {
                stopListening();
                cur.url = msg.subUrl;
                cur.content = msg.subContent || null;
                ass = cur;
            } else if (msg && (msg.target === 'set-track' || msg.target === 'set-track-by-url')) {
                cur.url = msg.url || null;
                cur.content = msg.content || null;
                cur.edited = false;
                applyAss();
            } else if (msg && (msg.target === 'destroy' || msg.target === 'free-track')) {
                if (ass === cur) ass = null;
            }
            return post(msg, ...rest);
        };
        worker.addEventListener('message', (e) => {
            // Its first drawn frame means the subtitle file is loaded
            if (!cur.ready && e.data && e.data.target === 'canvas') {
                cur.ready = true;
                applyAss();
            }
        });
    }
    if (window.Worker) {
        window.Worker = new Proxy(window.Worker, {
            construct(target, args, newTarget) {
                const worker = Reflect.construct(target, args, newTarget);
                if (/subtitles-octopus/.test(String(args[0]))) watchAss(worker);
                return worker;
            }
        });
    }

    function applyStyle() {
        applyAss();
        let text = '';
        if (!enhancedActive()) {
            if (scale !== null) {
                const size = `calc(${BASE_VH}vh * ${scale.toFixed(2)})`;
                // Native text tracks are styled with ".htmlvideoplayer::cue {...!important}",
                // so a more specific selector is needed to win. The custom subtitle
                // element gets inline styles, which !important in a stylesheet beats.
                text +=
                    `video.htmlvideoplayer::cue { font-size: ${size} !important; }\n` +
                    `.videoSubtitles .videoSubtitlesInner, .videoSubtitles .videoSecondarySubtitlesInner { font-size: ${size} !important; }\n`;
            }
            text += `.videoSubtitles { top: auto !important; bottom: ${100 - pos}% !important; }`;
        }
        style.textContent = text;
        if (!style.isConnected) document.head.appendChild(style);
        if (enhancedActive()) {
            enhanced().currentSettings.subtitleVerticalPosition = pos;
            if (document.querySelector('video')) enhanced().applySavedStylesWhenReady?.();
        }
        document.querySelectorAll('.subSizePanel .subSizeValue').forEach(el => {
            el.textContent = scale === null ? '100%' : Math.round(scale * 100) + '%';
        });
        document.querySelectorAll('.subSizePanel .subPosValue').forEach(el => { el.textContent = posText(); });
    }

    const posText = () => (100 - pos) + '% up';

    function save() {
        try {
            if (scale === null) localStorage.removeItem(KEY);
            else localStorage.setItem(KEY, String(scale));
            if (pos === POS_DEFAULT) localStorage.removeItem(POS_KEY);
            else localStorage.setItem(POS_KEY, String(pos));
        } catch (e) { /* storage blocked */ }
    }

    let toastTimer;
    function toast(text) {
        let el = document.getElementById('subSizeToast');
        if (!el) {
            el = document.createElement('div');
            el.id = 'subSizeToast';
            el.style.cssText = 'position:fixed;top:12%;left:50%;transform:translateX(-50%);z-index:99999;' +
                'background:rgba(0,0,0,.75);color:#fff;padding:.5em 1.1em;border-radius:.4em;' +
                'font-size:1.2em;pointer-events:none;transition:opacity .3s;';
            document.body.appendChild(el);
        }
        el.textContent = text;
        el.style.opacity = '1';
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { el.style.opacity = '0'; }, 1200);
    }

    function change(delta) {
        const current = scale === null ? 1 : scale;
        scale = Math.min(MAX, Math.max(MIN, Math.round((current + delta) * 10) / 10));
        if (scale === 1) scale = null;
        save();
        applyStyle();
        toast('Subtitles ' + Math.round((scale || 1) * 100) + '%');
    }

    function reset() {
        scale = null;
        save();
        applyStyle();
        toast('Subtitles 100%');
    }

    // up = positive delta moves subtitles higher on screen
    function move(delta) {
        pos = Math.min(POS_MAX, Math.max(POS_MIN, pos - delta));
        save();
        applyStyle();
        toast('Subtitle position: ' + posText());
    }

    function resetPos() {
        pos = POS_DEFAULT;
        save();
        applyStyle();
        toast('Subtitle position: ' + posText());
    }

    function playerOpen() {
        return !!document.querySelector('.videoPlayerContainer:not(.hide) video, video.htmlvideoplayer');
    }

    // Listen on window, ahead of Jellyfin Enhanced: it uses [ and ] for subtitle
    // timing, so without this each press would also shift the subtitles by 0.1 s.
    window.addEventListener('keydown', (e) => {
        if (!playerOpen() || e.ctrlKey || e.altKey || e.metaKey) return;
        const t = e.target;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
        if (e.key === ']') change(STEP);
        else if (e.key === '[') change(-STEP);
        else if (e.key === '\\') reset();
        else if (e.shiftKey && e.key === 'ArrowUp') move(POS_STEP);
        else if (e.shiftKey && e.key === 'ArrowDown') move(-POS_STEP);
        else return;
        e.preventDefault();
        e.stopImmediatePropagation();
    }, true);

    // ---- On-screen button in the player controls ----
    const panelCss = document.createElement('style');
    panelCss.textContent =
        '.subSizeWrap{position:relative;display:inline-flex}' +
        '.subSizeBtn .subSizeIcon{font-weight:700;font-size:1.1em;font-family:inherit;line-height:1}' +
        '.subSizePanel{position:absolute;bottom:110%;left:50%;transform:translateX(-50%);display:flex;' +
        'flex-direction:column;gap:.35em;background:rgba(20,20,20,.95);border-radius:.5em;padding:.45em .55em;' +
        'white-space:nowrap;z-index:10}' +
        '.subSizePanel.hide{display:none}' +
        '.subSizePanel .subSizeRow{display:flex;align-items:center;gap:.3em}' +
        '.subSizePanel .subSizeLabel{min-width:4.6em;color:#aaa;font-size:.9em}' +
        '.subSizePanel button{background:#333;color:#fff;border:0;border-radius:.3em;min-width:2.2em;' +
        'height:2.2em;font-size:1em;cursor:pointer}' +
        '.subSizePanel button:hover,.subSizePanel button:focus{background:#00a4dc}' +
        '.subSizePanel .subSizeValue,.subSizePanel .subPosValue{min-width:4.2em;text-align:center;color:#fff}';
    document.head.appendChild(panelCss);

    // Jellyfin keeps the previous video's controls in the page, hidden, so there
    // can be several sets: each one needs its button.
    function addButtons() {
        document.querySelectorAll('.videoOsdBottom .btnSubtitles').forEach(addButton);
    }
    function addButton(subBtn) {
        if (subBtn.parentElement.querySelector('.subSizeWrap')) return;

        const wrap = document.createElement('div');
        wrap.className = 'subSizeWrap';
        wrap.innerHTML =
            '<button is="paper-icon-button-light" class="autoSize paper-icon-button-light subSizeBtn" title="Subtitle size and position">' +
            '<span class="subSizeIcon" aria-hidden="true">Aa</span></button>' +
            '<div class="subSizePanel hide">' +
            '<div class="subSizeRow"><span class="subSizeLabel">Size</span>' +
            '<button type="button" data-act="down" title="Smaller ( [ )">A−</button>' +
            '<span class="subSizeValue"></span>' +
            '<button type="button" data-act="up" title="Bigger ( ] )">A+</button>' +
            '<button type="button" data-act="reset" title="Normal size ( \\ )">↺</button></div>' +
            '<div class="subSizeRow"><span class="subSizeLabel">Position</span>' +
            '<button type="button" data-act="lower" title="Lower ( Shift+↓ )">▼</button>' +
            '<span class="subPosValue"></span>' +
            '<button type="button" data-act="higher" title="Higher ( Shift+↑ )">▲</button>' +
            '<button type="button" data-act="resetpos" title="Default position">↺</button></div>' +
            '</div>';
        subBtn.insertAdjacentElement('afterend', wrap);

        const panel = wrap.querySelector('.subSizePanel');
        wrap.querySelector('.subSizeBtn').addEventListener('click', (e) => {
            e.stopPropagation();
            panel.classList.toggle('hide');
        });
        panel.addEventListener('click', (e) => {
            e.stopPropagation();
            const act = e.target.closest('button')?.dataset.act;
            if (act === 'up') change(STEP);
            else if (act === 'down') change(-STEP);
            else if (act === 'reset') reset();
            else if (act === 'higher') move(POS_STEP);
            else if (act === 'lower') move(-POS_STEP);
            else if (act === 'resetpos') resetPos();
        });
        applyStyle();
    }

    // Close the panel when clicking elsewhere
    document.addEventListener('click', () => {
        document.querySelectorAll('.subSizePanel:not(.hide)').forEach(p => p.classList.add('hide'));
    });

    // Jellyfin is a single-page app: watch for sign-in, other plugins loading,
    // and the player controls appearing
    new MutationObserver(() => {
        ensureCustomStyling();
        hookEnhanced();
        addButtons();
    }).observe(document.body, { childList: true, subtree: true });

    ensureCustomStyling();
    hookEnhanced();
    applyStyle();
})();
