// shadcn/ui Table, Badge, Button and Input, adapted for server rendering.
// https://ui.shadcn.com/ (MIT). Styling uses the radar's CSS variables.
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import {
  Activity, ArrowUpRight, Binoculars, Clock3, Copy, Droplets,
  Ellipsis, PanelTop, Radio, Search, Settings2, Star, WalletCards,
} from 'lucide-react';

const icons = { feed: Activity, early: Binoculars, wallets: WalletCards, favorites: Star, pools: Droplets,
  history: Clock3, settings: Settings2, health: Radio, overview: PanelTop, external: ArrowUpRight, copy: Copy, search: Search, more: Ellipsis };

export function icon(name) {
  return render(h(icons[name] ?? Activity, { size: 16, strokeWidth: 1.5, 'aria-hidden': true }));
}

export function badge(text, variant = 'secondary') {
  return render(h('span', { 'data-slot': 'badge', 'data-variant': variant, className: 'badge' }, text));
}

export function button(text, properties = {}, variant = 'default') {
  return render(h('button', { type: 'submit', ...properties, 'data-slot': 'button', 'data-variant': variant }, text));
}

export function input(properties) {
  return render(h('input', { ...properties, 'data-slot': 'input' }));
}

export function dataTable(headings, rows, { className = '', title = 'Results', metrics = {}, labels = false } = {}) {
  const head = h('thead', { 'data-slot': 'table-header' },
    h('tr', { 'data-slot': 'table-row' }, headings.map((label, i) =>
      h('th', { scope: 'col', 'data-slot': 'table-head', title: metrics[label], key: i }, label))));
  const body = h('tbody', { 'data-slot': 'table-body' }, rows.length ? rows.map((row, i) =>
    h('tr', { 'data-slot': 'table-row', 'data-event': row.id, key: row.id ?? i }, [
      ...(row.cells ?? row).map((value, j) =>
        h('td', { 'data-slot': 'table-cell', 'data-label': headings[j], key: j,
          dangerouslySetInnerHTML: { __html: value ?? '' } })),
      !labels && headings.length > 3 ? h('td', { className: 'card-actions', key: 'details' },
        h('button', { type: 'button', 'data-card-details': '', 'aria-expanded': false }, 'Details')) : null,
    ])) :
    h('tr', null, h('td', { colSpan: headings.length }, 'No records found')));
  return render(h('div', { 'data-slot': 'table-container', className: ('scroll ' + className).trim(),
    role: 'region', tabIndex: 0, 'aria-label': title },
  h('table', { 'data-slot': 'table', role: 'table' }, head, body)));
}
