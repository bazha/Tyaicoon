// SPDX-License-Identifier: GPL-3.0-or-later
// Scripts and style sheets that did not load. No imports: this is inlined into the page (vite.config.js), because it has to
// work when nothing else does.
//
// For a moment after a release some of the host's locations still answer 404 for the new files, and a browser may keep that
// answer for as long as the host's headers say. The browser loads scripts by itself, so nobody can ask it to go past its cache.
// But fetch() can, and what it brings replaces the kept answer: the files are fetched here until all of them arrive, then the
// page is loaded again. Nothing is downloaded that the browser holds in good order.
//
// needed: the files of the page itself (its script, what that imports, its styles). others: scripts loaded later, workers, fonts,
// looked at only in the browser's cache. words: {updating, slow, reload}.
const KEY = 'vt-asset-guard-v1';
export const HEAL_WAITS_S = [0, 2, 3, 5, 5, 5, 10, 10, 15, 15, 20], SLOW_S = 60, SWEEP_S = 8, MOST_RELOADS = 3;
// Before each new try of one style sheet. Then the visitor decides.
export const STYLE_WAITS_S = [0, 1, 3, 8, 20];

export function guardAssets(win, {needed, others, words}) {
  const {document: page} = win;
  let healing = null, box = null;
  const pause = seconds => new Promise(resolve => win.setTimeout(resolve, 1000 * seconds));
  const reloads = () => { try { return JSON.parse(win.sessionStorage.getItem(KEY)) ?? {}; } catch { return {}; } };

  function say(text, button) {
    if (!page.body) return;
    if (!box) {
      box = page.createElement('div');
      box.id = 'asset-guard';
      box.setAttribute('role', 'alert');
      // Styled here: the style sheet may be what is missing.
      box.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:99;box-sizing:border-box;width:max-content;max-width:calc(100% - 32px);'
        + 'padding:14px 18px;border-radius:10px;background:#fffdf7;color:#26302c;font:16px/1.4 system-ui,sans-serif;box-shadow:0 2px 14px #0004;text-align:center';
      page.body.append(box);
    }
    box.textContent = text;
    if (!button) return;
    const again = page.createElement('button');
    again.type = 'button';
    again.textContent = words.reload;
    again.style.cssText = 'display:block;margin:10px auto 0;padding:9px 18px;border:0;border-radius:8px;background:#26302c;color:#fff;font:inherit;cursor:pointer';
    again.addEventListener('click', () => { again.disabled = true; repair().then(() => win.location.reload()); });
    box.append(again);
  }
  const hush = () => { box?.remove(); box = null; };

  // One round: true when every needed file is there and no other one is held as a 404.
  async function repair(quiet) {
    const fetched = async (url, cache) => { try { const r = await win.fetch(url, {cache}); await r.arrayBuffer(); return r.ok; } catch { return false; } };
    const kept404 = async url => {
      try { return (await win.fetch(url, {cache: 'only-if-cached', mode: 'same-origin'})).status === 404; } catch { return false; }
    };
    const mend = async url => !await kept404(url) || fetched(url, 'reload');
    const good = await Promise.all([...needed.map(url => quiet ? mend(url) : fetched(url, 'no-cache')), ...others.map(mend)]);
    return good.every(Boolean);
  }
  // Rounds with growing pauses, some minute and a half in all; resolves to whether all is well.
  function heal(urgent) {
    healing ??= (async () => {
      try {
        for (const wait of HEAL_WAITS_S) {
          await pause(wait);
          if (await repair(!urgent)) return true;
          if (urgent) say(words.updating);
        }
        return false;
      } finally { healing = null; }
    })();
    return healing;
  }
  async function restart() {
    const before = reloads(), count = Date.now() - (before.at ?? 0) < 600000 ? before.count ?? 0 : 0;
    if (!await heal(true) || count >= MOST_RELOADS) return say(words.slow, true);
    try { win.sessionStorage.setItem(KEY, JSON.stringify({at: Date.now(), count: count + 1})); } catch { return say(words.slow, true); }
    win.location.reload();
  }

  // A failed link is replaced by a copy, and a copy that fails comes here again. So the tries are counted by address, not by
  // link: an answer that nobody keeps (no-store) leaves nothing to mend in the cache, and only the count ends it.
  const styleTries = new Map();
  let unstyled = false;
  async function restyle(link) {
    const tried = styleTries.get(link.href) ?? 0;
    if (tried >= STYLE_WAITS_S.length) { unstyled = true; return say(words.slow, true); }
    styleTries.set(link.href, tried + 1);
    await pause(STYLE_WAITS_S[tried]);
    // All the rounds in vain: one last look, and no second set of them.
    if (!await heal(false)) styleTries.set(link.href, STYLE_WAITS_S.length);
    if (link.isConnected) link.replaceWith(link.cloneNode());
  }

  // Only the page's own files. A host or an extension puts scripts into pages too, and others block them (a counter of visits
  // that an ad blocker stops): the page needs none of those.
  const own = new Set([...needed, ...others].map(url => new URL(url, win.location.href).href));
  win.addEventListener('error', ({target}) => {
    if (target?.tagName === 'SCRIPT') { if (own.has(target.src)) restart(); }
    else if (target?.tagName === 'LINK' && target.rel === 'stylesheet' && own.has(target.href)) {
      restyle(target);
    }
  }, true);
  win.addEventListener('load', ({target}) => { if (target?.tagName === 'LINK') styleTries.delete(target.href); }, true);
  // Workers report a script that did not load without a message. Whoever started one deals with that (worker-start.js); here
  // only the kept answer goes, or the next worker would meet it again.
  const {Worker} = win;
  if (Worker) win.Worker = class extends Worker {
    constructor(...args) {
      super(...args);
      this.addEventListener('error', event => { if (!event.message) heal(false); }, {once: true});
    }
  };
  // A chunk loaded later: the browser may have it at the next try, or at the next visit.
  win.addEventListener('vite:preloadError', () => heal(false));

  // Whatever the reason, nobody waits before a loading screen without a word.
  const drawn = () => win.performance.getEntriesByName('first-frame').length > 0;
  const watch = win.setInterval(() => {
    if (drawn()) {
      win.clearInterval(watch);
      if (!unstyled) hush();
      win.setTimeout(() => heal(false), 1000 * SWEEP_S);  // kept answers nobody reports, such as fonts
    } else if (win.performance.now() > SLOW_S * 1000 && !healing && !box) say(words.slow, true);
  }, 1000);

  // rest(): the viewer has a message of its own on the screen.
  win.__assetGuard = {rest: () => { win.clearInterval(watch); hush(); }};
}
