document.addEventListener('click', async event => {
  const button = event.target.closest('[data-copy]');
  if (!button) return;
  try {
    await navigator.clipboard.writeText(button.dataset.copy);
    button.textContent = 'Copied';
  } catch {
    button.textContent = 'Copy failed';
  }
  setTimeout(() => { button.textContent = 'Copy'; }, 1500);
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

document.addEventListener('toggle', event => refreshBins(event.target), true);

function refreshSelectedRange(root) {
  const details = root.querySelector('details[data-refresh-range]');
  if (details) refreshBins(details, true);
}

refreshSelectedRange(document);

const radarState = document.querySelector('[data-radar-state]');
if (radarState) {
  const stateLabel = { live: 'LIVE · SOLANA', syncing: 'SYNCING', degraded: 'PARTIAL DATA', offline: 'WORKER OFFLINE' };
  let refreshing = false;

  function updateStatus(status, updatedAt) {
    radarState.dataset.radarState = status;
    radarState.querySelector('.radar-state').textContent = stateLabel[status];
    const time = radarState.querySelector('time');
    if (updatedAt) time.textContent = new Intl.DateTimeFormat('id-ID', {
      dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Makassar',
    }).format(new Date(updatedAt)) + ' WITA';
  }

  function isUsingPage(main) {
    return main.querySelector('details[open], :focus') ||
      [...main.querySelectorAll('form input')].some(input => input.type === 'checkbox' ?
        input.checked !== input.defaultChecked : input.value !== input.defaultValue);
  }

  async function refreshRadar() {
    if (document.hidden || refreshing) return;
    refreshing = true;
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
      if (!page.ok || (!feed && isUsingPage(main))) return;
      const updated = new DOMParser().parseFromString(await page.text(), 'text/html');
      const next = updated.querySelector('main');
      if (!next) return;
      if (feed) {
        const incoming = next.querySelector('[data-live-feed]');
        if (!incoming || feed.contains(document.activeElement)) return;
        const cards = [...feed.querySelectorAll('[data-event]')];
        const anchor = cards.find(card => card.getBoundingClientRect().bottom > 0);
        const top = anchor?.getBoundingClientRect().top;
        const previous = new Map(cards.map(card => [card.dataset.event, card]));
        if (incoming.innerHTML !== feed.innerHTML) {
          for (const card of incoming.querySelectorAll('[data-event]')) {
            const existing = previous.get(card.dataset.event);
            if (existing?.outerHTML === card.outerHTML) card.replaceWith(existing);
          }
          feed.replaceChildren(...incoming.childNodes);
          const kept = anchor && [...feed.querySelectorAll('[data-event]')].find(card => card.dataset.event === anchor.dataset.event);
          if (window.scrollY > 0 && kept) window.scrollBy(0, kept.getBoundingClientRect().top - top);
        }
        document.body.dataset.radarRevision = updated.body.dataset.radarRevision ?? health.revision;
        return;
      }
      if (isUsingPage(main)) return;
      const offsets = [...main.querySelectorAll('.scroll')].map(el => el.scrollLeft);
      main.replaceWith(next);
      refreshSelectedRange(next);
      next.querySelectorAll('.scroll').forEach((el, index) => { el.scrollLeft = offsets[index] ?? 0; });
      document.body.dataset.radarRevision = updated.body.dataset.radarRevision ?? health.revision;
    } catch {
      updateStatus('degraded');
    } finally {
      refreshing = false;
    }
  }

  setInterval(refreshRadar, 20000);
  document.addEventListener('visibilitychange', refreshRadar);
}
