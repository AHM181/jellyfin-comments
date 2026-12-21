// Jellyfin subtitle size and position control (for the JavaScript Injector plugin)
// Adds an "Aa" button to the video player and keyboard shortcuts:
//   ]  bigger          [  smaller          \  normal size
//   Shift+↑  higher    Shift+↓  lower
// Works on text subtitles (SRT, VTT, embedded text). Styled ASS/SSA and
// image-based (PGS/VobSub) subtitles are drawn as pictures and can't be changed.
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

    function applyStyle() {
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
        const label = document.querySelector('.subSizePanel .subSizeValue');
        if (label) label.textContent = scale === null ? '100%' : Math.round(scale * 100) + '%';
        const posLabel = document.querySelector('.subSizePanel .subPosValue');
        if (posLabel) posLabel.textContent = posText();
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

    document.addEventListener('keydown', (e) => {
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
        e.stopPropagation();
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

    function addButton() {
        const subBtn = document.querySelector('.videoOsdBottom .btnSubtitles');
        if (!subBtn || subBtn.parentElement.querySelector('.subSizeWrap')) return;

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
        addButton();
    }).observe(document.body, { childList: true, subtree: true });

    ensureCustomStyling();
    hookEnhanced();
    applyStyle();
})();
