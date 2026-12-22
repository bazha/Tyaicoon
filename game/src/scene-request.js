// SPDX-License-Identifier: GPL-3.0-or-later
// The scene file names every tile, so the page asks for it at the top of its head (vite.config.js), before the viewer's
// script has arrived. No imports: this is inlined into the page.

// The scene file the viewer is about to read (main.js sceneUrl): `scene` is the page's own, ?scene= another one. A plain
// request handed over, not a preload link: browsers differ on whether a revalidating fetch may use a preload, and one
// that may not would download the file twice.
export function requestScene(win, scene) {
  const url = new URLSearchParams(win.location.search).get('scene') || scene;
  const response = win.fetch(url, {cache: 'no-cache'});
  response.catch(() => {});  // the viewer asks again and reports it
  win.__sceneRequest = {url, response};
}
// The page's request for `url`, once; null when it asked for another file or not at all.
export function takeSceneRequest(win, url) {
  const request = win.__sceneRequest;
  win.__sceneRequest = null;
  return request?.url === url ? request.response : null;
}
