const animations = import('/web/animations.js').catch(() => null);
document.documentElement.classList.add('radar-js');

function applyWalletGroups(root) {
  for (const group of root.querySelectorAll('[data-wallet-group]')) {
    try { group.open = localStorage.getItem('radar-group-' + group.dataset.walletGroup) !== 'closed'; }
    catch { /* Keep the default when storage is unavailable. */ }
  }
}

applyWalletGroups(document);
document.addEventListener('change', event => {
  if (!event.target.matches('[data-range-unit]')) return;
  for (const bound of event.target.closest('.bin-range').querySelectorAll('[data-range-bound]')) {
    bound.textContent = bound.dataset[event.target.value];
  }
});
document.addEventListener('toggle', event => {
  const key = event.target.dataset?.walletGroup;
  if (key) try { localStorage.setItem('radar-group-' + key, event.target.open ? 'open' : 'closed'); }
  catch { /* Group state still applies to the current page. */ }
}, true);

animations.then(module => module?.enter(document.querySelector('main')));

document.addEventListener('click', async event => {
  if (event.target.closest('[data-more-open]')) {
    document.querySelector('.mobile-more')?.showModal();
    return;
  }
  const groups = event.target.closest('[data-wallet-groups]');
  if (groups) {
    for (const group of document.querySelectorAll('[data-wallet-group]')) group.open = groups.dataset.walletGroups === 'open';
    return;
  }
  const details = event.target.closest('[data-card-details]');
  if (details) {
    const expanded = details.closest('tr').toggleAttribute('data-expanded');
    details.setAttribute('aria-expanded', String(expanded));
    details.textContent = expanded ? 'Hide details' : 'Details';
    return;
  }
  const button = event.target.closest('[data-copy]');
  if (!button) return;
  try {
    await navigator.clipboard.writeText(button.dataset.copy);
    button.dataset.copied = 'true';
    button.setAttribute('aria-label', 'Copied');
  } catch {
    button.setAttribute('aria-label', 'Copy failed');
  }
  setTimeout(() => {
    delete button.dataset.copied;
    button.setAttribute('aria-label', 'Copy wallet address');
  }, 1500);
});

async function refreshBins(details, preload = false) {
  if (!(details instanceof HTMLDetailsElement) || (!details.open && !preload) || !details.dataset.positionBins ||
      details.dataset.loading === 'true' || Number(details.dataset.loadedAt) + 45000 > Date.now()) return;
  const chart = details.querySelector('.bin-detail-content');
  chart.querySelector('.bin-read-status')?.remove();
  const message = document.createElement('small');
  message.className = 'bin-read-status';
  message.textContent = 'Reading confirmed Solana bins…';
  chart.append(message);
  details.dataset.loading = 'true';
  try {
    const url = location.origin + '/web/positions/' + encodeURIComponent(details.dataset.positionBins) + '/bins';
    const response = await fetch(url);
    if (!response.ok) throw new Error('Bins unavailable');
    const data = await response.json();
    const cell = details.closest('.position-range');
    cell.querySelector('.bin-range')?.remove();
    details.insertAdjacentHTML('beforebegin', data.range);
    cell.querySelector('.range-strategy').innerHTML = data.strategy;
    chart.innerHTML = data.chart;
    details.dataset.loadedAt = String(Date.now());
  } catch {
    message.textContent = 'On-chain bins unavailable. Reopen to retry.';
  } finally {
    delete details.dataset.loading;
  }
}

document.addEventListener('toggle', event => {
  refreshBins(event.target);
  if (event.target.matches('.advanced-settings[open], .setting-details[open]')) {
    animations.then(module => module?.enter(event.target.querySelector(':scope > summary + *')));
  }
}, true);

function refreshSelectedRange(root) {
  const details = root.querySelector('details[data-refresh-range]');
  if (details) refreshBins(details, true);
}

refreshSelectedRange(document);

const pages = new Map();
const scrollOffsets = new Map();
let activeNavigation;
let currentPage = location.href;

function renderPage(html, url, offset) {
  const updated = new DOMParser().parseFromString(html, 'text/html');
  const main = updated.querySelector('main#content');
  if (!main) return false;
  document.querySelector('main').replaceWith(main);
  for (const selector of ['.rail nav', '.mobile-nav', '.mobile-more', '.unit-switch']) {
    const incoming = updated.querySelector(selector);
    if (incoming) document.querySelector(selector)?.replaceWith(incoming);
  }
  document.title = updated.title;
  document.body.dataset.radarRevision = updated.body.dataset.radarRevision ?? '';
  applyWalletGroups(main);
  refreshSelectedRange(main);
  currentPage = url.href;
  if (offset != null) window.scrollTo(0, offset);
  return true;
}

async function navigate(url, restore = false) {
  activeNavigation?.abort();
  const request = new AbortController();
  activeNavigation = request;
  scrollOffsets.set(currentPage, window.scrollY);
  const key = url.pathname + url.search;
  const cached = pages.get(key);
  const offset = restore ? scrollOffsets.get(url.href) ?? 0 : 0;
  if (!restore) history.pushState(null, '', url);
  const hit = cached && renderPage(cached, url, offset);
  if (!hit) document.querySelector('main').setAttribute('aria-busy', 'true');
  try {
    const response = await fetch(key, { signal: request.signal });
    if (response.redirected || response.status === 401) {
      pages.clear();
      location.replace(url);
      return;
    }
    if (!response.ok) throw new Error('Page unavailable');
    const html = await response.text();
    if (request.signal.aborted) return;
    if (pages.size >= 8) pages.delete(pages.keys().next().value);
    pages.set(key, html);
    if (!hit || !document.querySelector('main').contains(document.activeElement)) {
      if (!renderPage(html, url, hit ? null : offset)) throw new Error('Invalid page');
    }
    if (url.hash && !restore) document.getElementById(url.hash.slice(1))?.scrollIntoView();
  } catch {
    if (!request.signal.aborted && !hit) location.assign(url);
  } finally {
    if (activeNavigation === request) {
      activeNavigation = null;
      document.querySelector('main')?.removeAttribute('aria-busy');
    }
  }
}

if (document.querySelector('.mobile-nav')) {
  history.scrollRestoration = 'manual';
  document.addEventListener('click', event => {
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest('.rail nav a, .mobile-nav a, .mobile-more a, .unit-switch a, main a');
    if (!link || link.target || link.hasAttribute('download')) return;
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin || !/^\/web(?:\/(?:early|leaderboard|favorites|pools|alerts|settings|health|wallets\/[^/]+))?$/.test(url.pathname)) return;
    if (url.pathname === location.pathname && url.search === location.search && url.hash) return;
    event.preventDefault();
    navigate(url);
  });
  window.addEventListener('popstate', () => navigate(new URL(location.href), true));
  document.addEventListener('submit', event => {
    if (event.target.method !== 'dialog') pages.clear();
  }, true);
  window.addEventListener('pagehide', () => { pages.clear(); activeNavigation?.abort(); });
}

const radarState = document.querySelector('[data-radar-state]');
if (radarState) {
  const stateLabel = { live: 'Live', syncing: 'Syncing', degraded: 'Partial data', offline: 'Worker offline' };
  let refreshing = false;

  function updateStatus(status, updatedAt) {
    radarState.dataset.radarState = status;
    radarState.querySelector('.radar-state').textContent = stateLabel[status];
    const time = radarState.querySelector('time');
    if (updatedAt && time) time.textContent = new Intl.DateTimeFormat('id-ID', {
      dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Makassar',
    }).format(new Date(updatedAt)) + ' WITA';
  }

  function isUsingPage(main) {
    return main.querySelector('details[open]:not([data-wallet-group]), :focus') ||
      [...main.querySelectorAll('form input,form select')].some(control => {
        if (control instanceof HTMLSelectElement) {
          return [...control.options].some(option => option.selected !== (option.defaultSelected ||
            (!control.querySelector('[selected]') && option === control.options[0])));
        }
        return control.type === 'checkbox' ? control.checked !== control.defaultChecked : control.value !== control.defaultValue;
      });
  }

  async function refreshRadar() {
    if (document.hidden || refreshing || activeNavigation) return;
    refreshing = true;
    const path = location.href;
    try {
      const response = await fetch(location.origin + '/web/public-status', { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error('Radar status unavailable');
      const health = await response.json();
      updateStatus(health.status, health.latestDataAt);
      const main = document.querySelector('main');
      if (!main) return;
      const openBins = main.querySelectorAll('details[data-position-bins][open]');
      if (health.running) {
        [...openBins].slice(0, 3).forEach(details => refreshBins(details));
        refreshSelectedRange(main);
      }
      const feed = main.querySelector('[data-live-feed]');
      if (health.revision === document.body.dataset.radarRevision || (isUsingPage(main) && !feed)) return;
      if (feed && (new URLSearchParams(location.search).get('page') > 1 || feed.contains(document.activeElement))) return;

      const page = await fetch(location.origin + location.pathname + location.search, { signal: AbortSignal.timeout(8000) });
      if (!page.ok || path !== location.href || !main.isConnected || (!feed && isUsingPage(main))) return;
      const updated = new DOMParser().parseFromString(await page.text(), 'text/html');
      const next = updated.querySelector('main');
      if (!next) return;
      if (feed) {
        const incoming = next.querySelector('[data-live-feed]');
        if (!incoming || feed.contains(document.activeElement)) return;
        patchFeed(feed, incoming);
        document.body.dataset.radarRevision = updated.body.dataset.radarRevision ?? health.revision;
        return;
      }
      if (isUsingPage(main)) return;
      const offsets = [...main.querySelectorAll('.scroll')].map(el => el.scrollLeft);
      main.replaceWith(next);
      applyWalletGroups(next);
      refreshSelectedRange(next);
      next.querySelectorAll('.scroll').forEach((el, index) => { el.scrollLeft = offsets[index] ?? 0; });
      document.body.dataset.radarRevision = updated.body.dataset.radarRevision ?? health.revision;
    } catch {
      updateStatus('degraded');
    } finally {
      refreshing = false;
    }
  }

  setInterval(refreshRadar, 8000);
  document.addEventListener('visibilitychange', refreshRadar);
}

function patchFeed(feed, incoming) {
  const oldRows = [...feed.querySelectorAll('[data-event]')];
  const before = oldRows.find(row => row.getBoundingClientRect().bottom > 0);
  const offset = before?.getBoundingClientRect().top;
  const previous = new Map(oldRows.map(row => [row.dataset.event, row]));
  const oldBody = feed.querySelector('tbody');
  const newBody = incoming.querySelector('tbody');
  if (oldBody && newBody) {
    let cursor = oldBody.firstElementChild;
    const kept = new Set();
    for (const candidate of [...newBody.children]) {
      const existing = previous.get(candidate.dataset.event);
      const row = existing?.outerHTML === candidate.outerHTML ? existing : candidate;
      if (row !== cursor) oldBody.insertBefore(row, cursor);
      cursor = row.nextElementSibling;
      kept.add(row);
    }
    for (const row of [...oldBody.children]) if (!kept.has(row)) row.remove();
    for (const selector of ['.tape-count', '.feed-pagination']) {
      const current = feed.querySelector(selector);
      const next = incoming.querySelector(selector);
      if (current && next && current.outerHTML !== next.outerHTML) current.replaceWith(next);
    }
  } else {
    const tape = feed.querySelector('.tape');
    const next = incoming.querySelector('.tape');
    if (tape && next && tape.outerHTML !== next.outerHTML) tape.replaceWith(next);
  }
  const pulse = feed.querySelector('[data-pulse]');
  const nextPulse = incoming.querySelector('[data-pulse]');
  if (pulse?.outerHTML !== nextPulse?.outerHTML) {
    const bars = new Map([...(pulse?.querySelectorAll('[data-bucket]') ?? [])]
      .map(bar => [bar.dataset.bucket, Number(bar.dataset.level)]));
    if (pulse && nextPulse) pulse.replaceWith(nextPulse);
    else if (nextPulse) feed.prepend(nextPulse);
    else pulse?.remove();
    if (nextPulse) animations.then(module => module?.updateBars(nextPulse.querySelectorAll('[data-bucket]'), bars));
  }
  const anchor = before && [...feed.querySelectorAll('[data-event]')].find(row => row.dataset.event === before.dataset.event);
  if (window.scrollY > 0 && anchor) window.scrollBy(0, anchor.getBoundingClientRect().top - offset);
}
