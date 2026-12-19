window._bxConfigP = fetch('/config.json', { cache: 'no-store' })
  .then(r => r.json())
  .then(cfg => {
    const el = document.getElementById('managerLink');
    if (el) el.href = 'http://' + location.hostname + ':' + cfg.managerPort + '/manager.html';
    return cfg;
  })
  .catch(() => null);

// Service worker: registered from every page (not just the player) with a
// version the server changes on every start. The first load after a restart
// installs the new worker; when it takes over from an old one the page is
// reloaded once so it runs the new files, so no hard refresh is ever needed.
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    const v = document.getElementById('mainVideo');
    if (v && !v.paused) return; // never interrupt a playing video
    reloading = true;
    location.reload();
  });
  window._bxConfigP
    .then(cfg => navigator.serviceWorker.register('sw.js?v=' + ((cfg && cfg.swVersion) || 0)))
    .catch(() => {});
}
