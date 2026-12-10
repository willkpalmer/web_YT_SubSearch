import * as store from './store.js';
import * as yt from './youtube.js';
import { el, formatAge, isFinished, statusOf, percentOf } from './common.js';
import { bookmarkletHref, parsePayload } from './grabber.js';

const $ = (id) => document.getElementById(id);

function msg(id, text, kind = '') {
  const node = $(id);
  node.textContent = text;
  node.className = `msg ${kind}`;
}

async function guard(id, fn) {
  try {
    await fn();
  } catch (e) {
    msg(id, e.message || String(e), 'err');
  }
}

function needKey() {
  if (!store.getSettings().apiKey) throw new Error('Save your API key in step 1 first.');
}

// ---- 1. API key ----

const settings = store.getSettings();
$('apiKey').value = settings.apiKey;
$('clientId').value = settings.clientId;
$('maxPerChannel').value = settings.maxPerChannel;
$('includeLive').checked = settings.includeLive;
$('finishThreshold').value = settings.finishThreshold;
$('finishRemaining').value = settings.finishRemaining;
$('originHint').textContent = location.origin;

$('showKey').addEventListener('change', (e) => { $('apiKey').type = e.target.checked ? 'text' : 'password'; });

$('saveKey').addEventListener('click', () => guard('keyMsg', async () => {
  store.saveSettings({ apiKey: $('apiKey').value.trim() });
  msg('keyMsg', 'Testing…');
  // A cheap request (1 unit) to verify the key works.
  await yt.fetchChannels(['UCBR8-60-B28hp2BmDPdntcQ']);
  msg('keyMsg', 'Key saved and working.', 'ok');
}));

// ---- 2. Import ----

// `full` means `ids` is your complete subscription list, so channels missing from it
// are ones you've unsubscribed from. Pasted channels (Option B) are never removed this way.
async function importIds(ids, source, { full = false, msgId = 'importMsg' } = {}) {
  needKey();
  if (!ids.length) throw new Error(`No channels found in ${source}.`);
  msg(msgId, `Looking up ${ids.length} channels…`);
  const added = await yt.addChannels(ids, full ? {} : { manual: true });
  let removed = 0;
  if (full) {
    const keep = new Set(ids);
    const stale = (await store.getAll('channels'))
      .filter((c) => !keep.has(c.id) && !c.manual)
      .sort((a, b) => a.title.localeCompare(b.title));
    if (stale.length && confirm(
      `You're no longer subscribed to ${stale.length} channel${stale.length === 1 ? '' : 's'} in this app:\n\n`
      + `${stale.map((c) => `• ${c.title}`).join('\n')}\n\n`
      + 'Remove them and their videos? Your watch progress is kept.')) {
      for (const c of stale) await store.removeChannel(c.id);
      removed = stale.length;
    }
  }
  const summary = `Found ${ids.length} channels in ${source}; ${added} new added`
    + `${removed ? `, ${removed} unsubscribed removed` : ''}.`;
  msg(msgId, msgId === 'importMsg' ? `${summary} Now click "Sync all channels now" below.` : summary, 'ok');
  await renderChannels();
  return summary;
}

$('csvFile').addEventListener('change', (e) => guard('importMsg', async () => {
  const file = e.target.files[0];
  if (!file) return;
  await importIds(yt.parseSubscriptionsCsv(await file.text()), file.name, { full: true });
  e.target.value = '';
}));

$('pasteBtn').addEventListener('click', () => guard('importMsg', async () => {
  needKey();
  const { ids, problems } = await yt.resolveChannelRefs($('paste').value.split('\n'));
  await importIds(ids, 'the pasted list');
  if (problems.length) msg('importMsg', `${$('importMsg').textContent}\nCouldn't recognise: ${problems.join(', ')}`, 'err');
  else $('paste').value = '';
}));

async function fetchPublicSubs(channelId) {
  try {
    return await yt.fetchPublicSubscriptions(channelId);
  } catch (e) {
    if (e.reason === 'subscriptionForbidden') throw new Error('That channel’s subscriptions are private. Use option A, B or C instead.');
    throw e;
  }
}

$('publicBtn').addEventListener('click', () => guard('importMsg', async () => {
  needKey();
  const { ids } = await yt.resolveChannelRefs([$('myChannel').value]);
  if (!ids.length) throw new Error('Enter a channel ID (UC…) or @handle.');
  await importIds(await fetchPublicSubs(ids[0]), 'your public subscriptions', { full: true });
  store.saveSettings({ subsSource: { type: 'public', channelId: ids[0] } });
}));

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = Object.assign(document.createElement('script'), { src, onload: resolve, onerror: () => reject(new Error(`Could not load ${src}`)) });
    document.head.append(s);
  });
}

const GSI_SRC = 'https://accounts.google.com/gsi/client';
const TOKEN_KEY = 'yt-subs-search-oauth';

// A Google access token for reading your subscriptions. Reused for this browser
// tab until it expires (about an hour); otherwise a Google sign-in popup opens.
async function getToken(clientId) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(TOKEN_KEY) || 'null');
    if (saved && saved.clientId === clientId && saved.expires > Date.now() + 60000) return saved.token;
  } catch { /* ignore */ }
  await loadScript(GSI_SRC);
  const resp = await new Promise((resolve, reject) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: 'https://www.googleapis.com/auth/youtube.readonly',
      callback: (r) => (r.error ? reject(new Error(r.error_description || r.error)) : resolve(r)),
      error_callback: (err) => reject(new Error(err.message || err.type || 'Sign-in cancelled')),
    });
    client.requestAccessToken();
  });
  try {
    sessionStorage.setItem(TOKEN_KEY, JSON.stringify({ clientId, token: resp.access_token, expires: Date.now() + Number(resp.expires_in || 3600) * 1000 }));
  } catch { /* ignore */ }
  return resp.access_token;
}

$('oauthBtn').addEventListener('click', () => guard('importMsg', async () => {
  needKey();
  const clientId = $('clientId').value.trim();
  if (!clientId) throw new Error('Paste your OAuth client ID first.');
  store.saveSettings({ clientId });
  const token = await getToken(clientId);
  msg('importMsg', 'Signed in. Reading subscriptions…');
  await importIds(await yt.fetchMySubscriptions(token), 'your account', { full: true });
  store.saveSettings({ subsSource: { type: 'oauth' } });
}));

// Load Google's sign-in script up front, so the popup from "Sync all" opens
// straight from the click and isn't blocked.
// Imports from before the source was remembered: a saved client ID means option C was used.
function subsSourceOf(s) {
  return s.subsSource || (s.clientId ? { type: 'oauth' } : null);
}
if (subsSourceOf(settings)?.type === 'oauth' && settings.clientId) loadScript(GSI_SRC).catch(() => {});
if (settings.subsSource?.type === 'public') $('myChannel').value = settings.subsSource.channelId;

// Before syncing videos, re-read your subscriptions the way you last imported them
// (option C or D), adding new channels and offering to remove unsubscribed ones.
// Returns a summary line, or '' when there's nothing to refresh from (e.g. Takeout).
async function refreshSubscriptions() {
  const s = store.getSettings();
  const subsSource = subsSourceOf(s);
  const { clientId } = s;
  if (subsSource?.type === 'oauth' && clientId) {
    msg('syncMsg', 'Checking your subscriptions (Google sign-in)…');
    const token = await getToken(clientId);
    return importIds(await yt.fetchMySubscriptions(token), 'your account', { full: true, msgId: 'syncMsg' });
  }
  if (subsSource?.type === 'public' && subsSource.channelId) {
    msg('syncMsg', 'Checking your public subscriptions…');
    return importIds(await fetchPublicSubs(subsSource.channelId), 'your public subscriptions', { full: true, msgId: 'syncMsg' });
  }
  return '';
}

// ---- 3. Channels & sync ----

for (const id of ['maxPerChannel', 'includeLive', 'finishThreshold', 'finishRemaining']) {
  $(id).addEventListener('change', (e) => {
    store.saveSettings({ [id]: e.target.type === 'checkbox' ? e.target.checked : Number(e.target.value) });
  });
}

async function renderChannels() {
  const [channels, videos] = await Promise.all([store.getAll('channels'), store.getAll('videos')]);
  const counts = new Map();
  for (const v of videos) counts.set(v.channelId, (counts.get(v.channelId) || 0) + 1);
  channels.sort((a, b) => a.title.localeCompare(b.title));
  $('channelRows').replaceChildren(...(channels.length ? channels.map((c) => el('tr', {},
    el('td', {}, c.thumb ? el('img', { src: c.thumb, alt: '', loading: 'lazy' }) : null),
    el('td', {}, el('a', { href: `https://www.youtube.com/channel/${c.id}/videos`, target: '_blank', rel: 'noopener' }, c.title)),
    el('td', {}, String(counts.get(c.id) || 0)),
    el('td', {}, c.lastSync ? formatAge(c.lastSync) : 'never'),
    el('td', {}, el('input', {
      type: 'checkbox', checked: c.enabled !== false, title: 'Include this channel when syncing',
      onchange: async (e) => store.put('channels', { ...((await store.get('channels', c.id)) || c), enabled: e.target.checked }),
    })),
    el('td', {},
      el('button', { class: 'btn small', onclick: () => syncOne(c) }, 'Sync'), ' ',
      el('button', {
        class: 'btn small',
        onclick: async () => {
          if (!confirm(`Remove ${c.title} and its videos?`)) return;
          await store.removeChannel(c.id);
          renderChannels();
        },
      }, 'Remove')))) : [el('tr', {}, el('td', { colspan: 6 }, 'No channels yet – import some in step 2.'))]));
}

function syncOne(channel) {
  return guard('syncMsg', async () => {
    needKey();
    msg('syncMsg', `Syncing ${channel.title}…`);
    const n = await yt.syncChannel(channel);
    msg('syncMsg', `${channel.title}: ${n} new videos.`, 'ok');
    renderChannels();
  });
}

async function syncAll({ refresh = false } = {}) {
  const btn = $('syncAllBtn');
  btn.disabled = true;
  let subsNote = '';
  if (refresh) {
    try {
      needKey();
      subsNote = await refreshSubscriptions();
    } catch (e) {
      subsNote = `Couldn't check your subscriptions: ${e.message || e}`;
    }
  }
  await guard('syncMsg', async () => {
    const { total, errors } = await yt.syncAll(({ index, count, channel, total: soFar, done }) => {
      if (!done) msg('syncMsg', `Syncing ${index + 1} of ${count}: ${channel.title} (${soFar} new so far)…`);
    });
    msg('syncMsg', `${subsNote ? `${subsNote}\n` : ''}Done: ${total} new videos.${errors.length ? `\nProblems:\n${errors.join('\n')}` : ''}`, errors.length ? 'err' : 'ok');
  });
  btn.disabled = false;
  renderChannels();
}

$('syncAllBtn').addEventListener('click', () => syncAll({ refresh: true }));
$('refetchBtn').addEventListener('click', async () => {
  if (!confirm('Delete all stored videos and download them again? Watch progress is kept.')) return;
  await store.clear('videos');
  const channels = await store.getAll('channels');
  await store.putMany('channels', channels.map((c) => ({ ...c, lastSync: 0 })));
  await syncAll();
});

// ---- 4. Watch progress from YouTube ----

$('bookmarklet').href = bookmarkletHref(new URL('settings.html', location.href).href);
$('bookmarklet').addEventListener('click', (e) => {
  e.preventDefault();
  alert('Drag this button to your bookmarks bar, then click it while you\u2019re on youtube.com.');
});

// Merge progress read from youtube.com. Only ever moves progress forward.
async function applyYoutubeProgress(items, fromHistory) {
  const [videoList, progress] = await Promise.all([store.getAll('videos'), store.getProgressMap()]);
  const videos = new Map(videoList.map((v) => [v.id, v]));
  const now = Date.now();
  const counts = { started: 0, finished: 0, unchanged: 0, unknown: 0 };
  const updates = [];
  items.forEach(({ id, percent, seconds }, i) => {
    const video = videos.get(id);
    const old = progress.get(id);
    const duration = video?.duration || old?.duration || 0;
    const position = seconds ?? (percent != null && duration ? (percent / 100) * duration : 0);
    const newPct = duration ? (position / duration) * 100 : percent ?? 0;
    const oldStatus = statusOf(old, video);
    if (oldStatus === 'finished' || (oldStatus === 'started' && newPct <= percentOf(old, video))) {
      counts.unchanged++;
      return;
    }
    const status = (percent != null && percent >= 99) || isFinished(position, duration) ? 'finished' : 'started';
    counts[status]++;
    if (!video) counts.unknown++;
    updates.push({
      ...(old || {}),
      id,
      status,
      position,
      ytPercent: percent ?? undefined,
      duration: duration || undefined,
      // The History page lists most recently watched first.
      updatedAt: fromHistory ? now - i * 1000 : old?.updatedAt || 0,
    });
  });
  await store.putMany('progress', updates);
  const total = items.length;
  msg('progressMsg',
    `Read progress for ${total} video${total === 1 ? '' : 's'} from YouTube: ${counts.started} now started, `
    + `${counts.finished} now finished, ${counts.unchanged} already up to date.`
    + (counts.unknown ? `\n${counts.unknown} of them aren't from your synced channels yet; they'll show up after a sync.` : ''),
    'ok');
}

async function importPayload(text) {
  const items = parsePayload(text); // validates first, with a friendly error
  await applyYoutubeProgress(items, /\/feed\/history/.test(JSON.parse(text).from || ''));
}

$('progressPasteBtn').addEventListener('click', () => guard('progressMsg', async () => {
  await importPayload($('progressPaste').value.trim());
  $('progressPaste').value = '';
}));

// Data sent by the bookmarklet arrives in the URL hash.
if (location.hash.startsWith('#ytprogress=')) {
  const text = decodeURIComponent(location.hash.slice('#ytprogress='.length));
  history.replaceState(null, '', location.pathname);
  $('progressPanel').scrollIntoView();
  guard('progressMsg', () => importPayload(text));
}

// ---- 4b. Takeout watch history ----

$('historyFile').addEventListener('change', (e) => guard('historyMsg', async () => {
  const file = e.target.files[0];
  if (!file) return;
  const ids = yt.parseWatchHistory(await file.text());
  if (!ids.length) throw new Error('No watched videos found in that file.');
  const status = $('historyStatus').value;
  const progress = await store.getProgressMap();
  const changed = ids
    .filter((id) => (progress.get(id)?.status || 'unwatched') === 'unwatched')
    .map((id) => ({ ...(progress.get(id) || { position: 0 }), id, status, updatedAt: 0, imported: true }));
  await store.putMany('progress', changed);
  msg('historyMsg', `Read ${ids.length} watched videos; marked ${changed.length} as ${status}.`, 'ok');
  e.target.value = '';
}));

// ---- 5. Backup ----

async function showBackupStatus() {
  const { lastBackup } = store.getSettings();
  const kept = await store.keepStorage();
  $('backupStatus').textContent = [
    lastBackup ? `Last backup: ${formatAge(lastBackup)}.` : 'No backup exported from this browser yet.',
    kept === true ? 'This browser has agreed to keep the app\u2019s data.'
      : kept === false ? 'This browser may clear the app\u2019s data to free space, so keep a recent backup.'
        : '',
  ].filter(Boolean).join(' ');
}

$('exportBtn').addEventListener('click', async () => {
  await store.downloadBackup();
  showBackupStatus();
});
showBackupStatus();

$('importFile').addEventListener('change', (e) => guard('backupMsg', async () => {
  const file = e.target.files[0];
  if (!file) return;
  await store.importAll(JSON.parse(await file.text()));
  msg('backupMsg', 'Backup imported. Click "Sync all channels now" to download the videos.', 'ok');
  e.target.value = '';
  renderChannels();
}));

$('wipeBtn').addEventListener('click', async () => {
  if (!confirm('Delete all channels, videos and watch progress from this browser?')) return;
  await Promise.all(['channels', 'videos', 'progress'].map((s) => store.clear(s)));
  store.saveSettings({ lastSync: 0 });
  msg('backupMsg', 'All data deleted.', 'ok');
  renderChannels();
});

renderChannels();
