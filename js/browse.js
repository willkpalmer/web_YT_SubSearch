import * as store from './store.js';
import { syncAll, syncChannel } from './youtube.js';
import { groupsOf, FAVOURITES } from './groups.js';
import { el, formatAge, formatCount, formatDuration, youtubeUrl, statusOf, percentOf, positionOf, fold } from './common.js';

const PAGE_SIZE = 60;
const FILTER_KEY = 'yt-subs-search-filters';
const DAY = 86400000;

const $ = (id) => document.getElementById(id);
const statusBoxes = [...document.querySelectorAll('#status input')];
// index.html?channel=UC... shows a single channel.
const pageChannelId = new URLSearchParams(location.search).get('channel');
// index.html?group=Technology shows every channel in one content group.
const pageGroup = pageChannelId ? null : new URLSearchParams(location.search).get('group');
let groupIds = null; // Set of channel IDs in pageGroup

let videos = [];
let channels = [];
let progress = new Map();
let filtered = [];
let shown = 0;
// Single-channel view: once "Show all" is clicked, keep rendering every match (also after filter changes).
let showAll = false;

// ---- Filter state ----

function readFilters() {
  return {
    q: $('q').value,
    channel: pageChannelId || $('channel').value,
    status: statusBoxes.filter((b) => b.checked).map((b) => b.value),
    minLen: $('minLen').value,
    maxLen: $('maxLen').value,
    newerThan: $('newerThan').value,
    olderThan: $('olderThan').value,
    hideShorts: $('hideShorts').checked,
    showLive: $('showLive').checked,
    sort: $('sort').value,
  };
}

function writeFilters(f) {
  $('q').value = f.q ?? '';
  $('channel').value = f.channel ?? '';
  const status = f.status ?? ['unwatched', 'started'];
  statusBoxes.forEach((b) => { b.checked = status.includes(b.value); });
  $('minLen').value = f.minLen ?? '';
  $('maxLen').value = f.maxLen ?? '';
  $('newerThan').value = f.newerThan ?? '';
  $('olderThan').value = f.olderThan ?? '';
  $('hideShorts').checked = f.hideShorts ?? true;
  $('showLive').checked = f.showLive ?? true;
  $('sort').value = f.sort ?? 'newest';
}

function loadSavedFilters() {
  try { return JSON.parse(localStorage.getItem(FILTER_KEY) || '{}'); } catch { return {}; }
}

// ---- Filtering & sorting ----

function applyFilters() {
  const f = readFilters();
  // The single-channel view shouldn't change which channel the main Browse page remembers.
  const saved = pageChannelId || pageGroup ? { ...f, channel: loadSavedFilters().channel ?? '' } : f;
  localStorage.setItem(FILTER_KEY, JSON.stringify(saved));
  const now = Date.now();
  const terms = fold(f.q).split(/\s+/).filter(Boolean);
  const minSec = f.minLen !== '' ? Number(f.minLen) * 60 : null;
  const maxSec = f.maxLen !== '' ? Number(f.maxLen) * 60 : null;
  const newest = f.newerThan ? now - Number(f.newerThan) * DAY : null;
  const oldest = f.olderThan ? now - Number(f.olderThan) * DAY : null;
  const statuses = new Set(f.status);

  filtered = videos.filter((v) => {
    if (f.channel && v.channelId !== f.channel) return false;
    if (groupIds && !groupIds.has(v.channelId)) return false;
    if (f.hideShorts && v.isShort) return false;
    if (!f.showLive && v.kind === 'live') return false;
    if (!statuses.has(statusOf(progress.get(v.id), v))) return false;
    if (minSec !== null && v.duration < minSec) return false;
    if (maxSec !== null && v.duration > maxSec) return false;
    if (newest !== null && v.publishedAt < newest) return false;
    if (oldest !== null && v.publishedAt > oldest) return false;
    if (terms.length) {
      const hay = (v._hay ||= fold(`${v.title}\n${v.channelTitle}\n${v.description}`));
      if (!terms.every((t) => hay.includes(t))) return false;
    }
    return true;
  });

  const p = (v) => progress.get(v.id);
  const remaining = (v) => v.duration - positionOf(p(v), v);
  const sorters = {
    newest: (a, b) => b.publishedAt - a.publishedAt,
    oldest: (a, b) => a.publishedAt - b.publishedAt,
    longest: (a, b) => b.duration - a.duration,
    shortest: (a, b) => a.duration - b.duration,
    views: (a, b) => b.views - a.views,
    title: (a, b) => a.title.localeCompare(b.title),
    channel: (a, b) => a.channelTitle.localeCompare(b.channelTitle) || b.publishedAt - a.publishedAt,
    recent: (a, b) => (p(b)?.updatedAt || 0) - (p(a)?.updatedAt || 0) || b.publishedAt - a.publishedAt,
    progress: (a, b) => percentOf(p(b), b) - percentOf(p(a), a) || b.publishedAt - a.publishedAt,
    remaining: (a, b) => remaining(a) - remaining(b),
  };
  filtered.sort(sorters[f.sort] || sorters.newest);

  $('grid').replaceChildren();
  shown = 0;
  renderMore();
}

function renderMore() {
  const grid = $('grid');
  const next = filtered.slice(shown, showAll ? filtered.length : shown + PAGE_SIZE);
  grid.append(...next.map(card));
  shown += next.length;

  const scope = pageChannelId ? videos.filter((v) => v.channelId === pageChannelId)
    : groupIds ? videos.filter((v) => groupIds.has(v.channelId)) : videos;
  const total = scope.length;
  let started = 0;
  let finished = 0;
  for (const v of scope) {
    const s = statusOf(progress.get(v.id), v);
    if (s === 'started') started++;
    else if (s === 'finished') finished++;
  }
  $('count').textContent = total
    ? `${filtered.length.toLocaleString()} of ${total.toLocaleString()} videos \u00b7 `
      + `${started.toLocaleString()} in progress \u00b7 ${finished.toLocaleString()} finished`
    : '';
  $('more').hidden = shown >= filtered.length;
  const allBtn = $('showAllBtn');
  if (allBtn) {
    allBtn.disabled = shown >= filtered.length; // Greyed out rather than hidden, so the other buttons don't move.
    allBtn.textContent = `Show all ${filtered.length.toLocaleString()} videos`;
  }

  if (!filtered.length) {
    grid.append(el('div', { class: 'empty', style: 'grid-column: 1 / -1' },
      pageChannelId && !videos.some((v) => v.channelId === pageChannelId)
        ? 'No videos for this channel yet. Click "Sync this channel".'
        : total
        ? 'No videos match these filters.'
        : channels.length
          ? 'No videos yet. Click "Sync new videos" to download your channels’ uploads.'
          : el('span', {}, 'No channels yet. Go to ', el('a', { href: 'settings.html' }, 'Settings'), ' to add your API key and import your subscriptions.')));
  }
}

// ---- Cards ----

// Full button text, with a shorter version shown instead on phones.
function label(full, short) {
  return [el('span', { class: 'label-full' }, full), el('span', { class: 'label-short' }, short)];
}

function card(v) {
  const prog = progress.get(v.id);
  const status = statusOf(prog, v);
  const pct = percentOf(prog, v);
  const watchHref = `watch.html?v=${v.id}`;

  const statusBadge = status === 'finished'
    ? el('span', { class: 'badge left finished' }, '✓ Finished')
    : status === 'started'
      ? el('span', { class: 'badge left started' }, `${pct}% watched`)
      : null;

  const node = el('article', { class: `card ${status}`, 'data-id': v.id },
    el('a', { class: 'thumb', href: watchHref },
      el('img', { src: v.thumb, alt: '', loading: 'lazy' }),
      statusBadge,
      // Laid out like YouTube: progress bar on the left, duration badge on the right.
      el('div', { class: 'thumb-bottom' },
        pct > 0 ? el('div', { class: 'bar', title: `${pct}% watched` }, el('div', { style: `width:${pct}%` })) : null,
        el('span', { class: 'badge' }, v.kind === 'live' ? `LIVE \u00b7 ${formatDuration(v.duration)}` : formatDuration(v.duration)))),
    el('div', { class: 'body' },
      el('a', { class: 'title', href: watchHref, title: v.title }, v.title),
      el('div', { class: 'meta' },
        el('a', { href: `index.html?channel=${encodeURIComponent(v.channelId)}` }, v.channelTitle)),
      el('div', { class: 'meta' }, `${formatCount(v.views)} views · ${formatAge(v.publishedAt)}`),
      el('div', { class: 'actions' },
        status !== 'finished'
          ? el('button', { class: 'btn small', title: 'Mark finished', onclick: () => mark(v, 'finished') }, label('✓ Mark finished', '✓ Finished'))
          : null,
        status !== 'unwatched'
          ? el('button', { class: 'btn small', title: 'Mark unwatched', onclick: () => mark(v, 'unwatched') }, label('↺ Mark unwatched', '↺ Unwatched'))
          : null,
        el('a', { class: 'btn small', href: youtubeUrl(v.id, status === 'started' ? positionOf(prog, v) : 0), target: '_blank', rel: 'noopener', title: 'Open on YouTube' }, label('Open on YouTube ↗', 'YouTube ↗')))));
  return node;
}

async function mark(v, status) {
  const rec = await store.setStatus(v.id, status, { duration: v.duration });
  progress.set(v.id, rec);
  const old = document.querySelector(`.card[data-id="${v.id}"]`);
  if (old) old.replaceWith(card(v));
}

// ---- Sync ----

function updateSyncStatus() {
  const { lastSync } = store.getSettings();
  $('syncStatus').textContent = lastSync ? `Last synced ${formatAge(lastSync)}` : 'Never synced';
}

async function runSync() {
  const btn = $('syncBtn');
  btn.disabled = true;
  try {
    const { total, errors } = await syncAll(({ index, count, channel, done }) => {
      $('syncStatus').textContent = done ? 'Finishing…' : `Syncing ${index + 1}/${count}: ${channel.title}`;
    });
    await loadData();
    updateSyncStatus();
    $('syncStatus').textContent += ` · ${total} new video${total === 1 ? '' : 's'}`;
    if (errors.length) alert(`Some channels could not be synced:\n\n${errors.join('\n')}`);
  } catch (e) {
    $('syncStatus').textContent = 'Sync failed';
    alert(e.message);
  } finally {
    btn.disabled = false;
  }
}

// ---- Init ----

async function loadData() {
  [videos, channels, progress] = await Promise.all([
    store.getAll('videos'), store.getAll('channels'), store.getProgressMap(),
  ]);
  const select = $('channel');
  const current = select.value || loadSavedFilters().channel || '';
  const counts = new Map();
  for (const v of videos) counts.set(v.channelId, (counts.get(v.channelId) || 0) + 1);
  select.replaceChildren(el('option', { value: '' }, 'All channels'),
    ...channels
      .slice()
      .sort((a, b) => a.title.localeCompare(b.title))
      .map((c) => el('option', { value: c.id }, `${c.title} (${counts.get(c.id) || 0})`)));
  select.value = channels.some((c) => c.id === current) ? current : '';
  if (pageChannelId) renderBanner(counts.get(pageChannelId) || 0);
  if (pageGroup) renderGroupBanner(counts);
  applyFilters();
}

// ---- Single-channel view ----

function renderBanner(count) {
  const c = channels.find((x) => x.id === pageChannelId);
  const banner = $('channelBanner');
  banner.hidden = false;
  if (!c) {
    banner.replaceChildren(el('div', { class: 'grow' },
      el('h1', {}, 'Channel not found'),
      el('div', { class: 'meta' }, 'It isn\u2019t in your subscriptions here. Add it on the Settings page.')),
    el('a', { class: 'btn', href: 'channels.html' }, '\u2190 All channels'));
    return;
  }
  document.title = `${c.title} \u2013 Subscription Search`;
  banner.replaceChildren(...[
    c.thumb ? el('img', { src: c.thumb, alt: '' }) : null,
    el('div', { class: 'grow' },
      el('h1', {}, c.title),
      el('div', { class: 'meta', id: 'channelSyncStatus' },
        `${count} video${count === 1 ? '' : 's'} \u00b7 ${c.lastSync ? `synced ${formatAge(c.lastSync)}` : 'not synced yet'}`)),
    el('div', { class: 'actions' },
      el('button', { class: 'btn primary', id: 'channelSyncBtn', onclick: () => runChannelSync(c) }, 'Sync this channel'),
      el('button', { class: 'btn', id: 'showAllBtn', disabled: true, title: 'Load every matching video instead of clicking Show more repeatedly', onclick: () => { showAll = true; renderMore(); } }, 'Show all videos'),
      el('a', { class: 'btn', href: `https://www.youtube.com/channel/${c.id}/videos`, target: '_blank', rel: 'noopener', title: 'Open on YouTube, e.g. to grab your progress with the bookmark from Settings' }, 'Channel on YouTube \u2197'),
      el('a', { class: 'btn', href: 'channels.html' }, '\u2190 All channels')),
  ].filter(Boolean));
}

// ---- Group view ----

function renderGroupBanner(counts) {
  const group = groupsOf(channels).find((g) => g.name === pageGroup);
  groupIds = new Set(group ? group.channels.map((c) => c.id) : []);
  const banner = $('channelBanner');
  banner.hidden = false;
  document.title = `${pageGroup} \u2013 Subscription Search`;
  const videoCount = group ? group.channels.reduce((n, c) => n + (counts.get(c.id) || 0), 0) : 0;
  banner.replaceChildren(
    el('div', { class: 'grow' },
      el('h1', {}, pageGroup),
      el('div', { class: 'meta' }, group
        ? `${group.channels.length} channel${group.channels.length === 1 ? '' : 's'} \u00b7 ${videoCount.toLocaleString()} videos`
        : pageGroup === FAVOURITES
          ? el('span', {}, 'No favourites yet. Star channels on the ', el('a', { href: 'channels.html' }, 'Channels'), ' page.')
          : 'No channels in this group. Groups are updated each time you sync.')),
    el('div', { class: 'actions' },
      el('button', { class: 'btn', id: 'showAllBtn', disabled: true, title: 'Load every matching video instead of clicking Show more repeatedly', onclick: () => { showAll = true; renderMore(); } }, 'Show all videos'),
      el('a', { class: 'btn', href: 'groups.html' }, '\u2190 All groups')));
  const list = $('groupChannels');
  list.hidden = !group;
  if (group) {
    list.replaceChildren(...group.channels.map((c) => el('a', { class: 'group-channel', href: `index.html?channel=${encodeURIComponent(c.id)}`, title: `${counts.get(c.id) || 0} videos` },
      c.thumb ? el('img', { src: c.thumb, alt: '', loading: 'lazy' }) : el('span', { class: 'avatar' }),
      c.title)));
  }
}

async function runChannelSync(c) {
  $('channelSyncBtn').disabled = true;
  $('channelSyncStatus').textContent = 'Syncing\u2026';
  try {
    if (!store.getSettings().apiKey) throw new Error('Add your YouTube API key on the Settings page first.');
    const added = await syncChannel(c);
    await loadData();
    $('channelSyncStatus').textContent += ` \u00b7 ${added} new video${added === 1 ? '' : 's'}`;
  } catch (e) {
    $('channelSyncStatus').textContent = `Sync failed: ${e.message}`;
    $('channelSyncBtn').disabled = false;
  }
}

let debounce;
$('filters').addEventListener('input', (e) => {
  clearTimeout(debounce);
  debounce = setTimeout(applyFilters, e.target.id === 'q' ? 200 : 0);
});
$('sort').addEventListener('change', applyFilters);
$('more').addEventListener('click', renderMore);
$('syncBtn').addEventListener('click', runSync);
$('reset').addEventListener('click', () => {
  writeFilters({ sort: $('sort').value });
  applyFilters();
});
document.querySelectorAll('#lenPresets button').forEach((b) => b.addEventListener('click', () => {
  $('minLen').value = b.dataset.min;
  $('maxLen').value = b.dataset.max;
  applyFilters();
}));

// Refresh progress when coming back from the player in another tab.
window.addEventListener('focus', async () => {
  progress = await store.getProgressMap();
  const scroll = window.scrollY;
  const keep = shown;
  applyFilters();
  while (shown < Math.min(keep, filtered.length)) renderMore();
  window.scrollTo(0, scroll);
});

// The sticky banner/sort row sits just under the top bar, whose height varies
// (e.g. no Sync button on a channel page, or wrapping on narrow windows).
const topbar = document.querySelector('.topbar');
new ResizeObserver(() => {
  document.documentElement.style.setProperty('--topbar-h', `${topbar.offsetHeight}px`);
}).observe(topbar);

writeFilters(loadSavedFilters());
updateSyncStatus();
if (pageGroup) {
  $('channelFilter').hidden = true;
  // Banner and sort row pin separately so the channel list between them can scroll away.
  $('resultsTop').classList.add('split');
  const banner = $('channelBanner');
  new ResizeObserver(() => {
    document.documentElement.style.setProperty('--banner-h', `${banner.offsetHeight}px`);
  }).observe(banner);
  // Favourites has its own menu item; other groups highlight "Groups".
  const navHref = pageGroup === FAVOURITES ? `index.html?group=${FAVOURITES}` : 'groups.html';
  document.querySelectorAll('.topbar nav a').forEach((a) => a.classList.toggle('active', a.getAttribute('href') === navHref));
}
if (pageChannelId) {
  $('channelFilter').hidden = true;
  $('syncBtn').hidden = true;
  $('syncStatus').hidden = true;
}
loadData().then(() => {
  // First visit to a channel that has never been synced: fetch its videos straight away.
  const c = pageChannelId && channels.find((x) => x.id === pageChannelId);
  if (c && !c.lastSync && store.getSettings().apiKey) runChannelSync(c);
});
