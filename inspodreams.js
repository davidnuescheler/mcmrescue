const ORIGIN = 'https://sheet-logger.david8603.workers.dev';
const API = `${ORIGIN}/grizz.biz/inspodreams`;
const INDEX = `${API}/decks`;

const app = document.getElementById('app');
const picker = document.getElementById('picker');

const state = {
  deckId: null,
  name: 'Untitled',
  decks: [],
  slides: [],
  index: 0,
  drag: 0,
  dragging: false,
  editing: false,
};

const ui = {};
const zoom = new Map();
const removed = new Set();
const dirtyCaption = new Map();
const dirtySeq = new Map();
let dirtyName = null;
const dirtyDeckNames = new Map();
let viewToken = 0;
let seqClock = Date.now();
let chain = Promise.resolve();
let inflight = 0;
let failed = false;
let refreshing = false;
let lastTap = 0;
let captionTimer = 0;
let lastPicker = 0;

function deckUrl(id) {
  return `${API}/decks/${id}`;
}

function pageUrl(deck) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  if (deck) url.searchParams.set('deck', deck);
  return `${url.pathname}${url.search}`;
}

function generateId() {
  const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let id = '';
  for (let i = 0; i < 6; i += 1) id += chars[bytes[i] % 62];
  return id;
}

function nextSeq() {
  seqClock = Math.max(Date.now(), seqClock + 1);
  return seqClock;
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  Object.entries(attrs).forEach(([key, value]) => {
    if (value == null || value === false) return;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  });
  children.forEach((child) => { if (child) node.append(child); });
  return node;
}

function asList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.data)) return payload.data;
  return [];
}

function byTime(events) {
  return [...events].sort((a, b) => String(a.timeStamp || a.ts || '').localeCompare(String(b.timeStamp || b.ts || '')));
}

function begin() {
  inflight += 1;
  document.body.dataset.sync = 'loading';
}

function end(ok) {
  inflight = Math.max(0, inflight - 1);
  if (!ok) failed = true;
  if (inflight === 0) {
    document.body.dataset.sync = failed ? 'error' : 'saved';
    failed = false;
  }
}

function showNotice(text) {
  let node = document.getElementById('notice');
  if (!node) {
    node = el('p', { id: 'notice', class: 'notice', role: 'status' });
    document.body.append(node);
  }
  node.textContent = text;
  node.hidden = false;
  clearTimeout(showNotice.timer);
  showNotice.timer = setTimeout(() => { node.hidden = true; }, 3200);
}

async function getEvents(endpoint, quiet = false) {
  if (!quiet) begin();
  try {
    const res = await fetch(`${endpoint}?_t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    if (!quiet) end(true);
    return asList(data);
  } catch (error) {
    if (!quiet) end(false);
    throw error;
  }
}

async function post(endpoint, fields) {
  begin();
  const params = new URLSearchParams();
  Object.entries(fields).forEach(([key, value]) => {
    if (value == null) return;
    params.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
  });
  try {
    const res = await fetch(`${endpoint}?${params}`, { method: 'POST' });
    if (!res.ok) throw new Error(String(res.status));
    end(true);
    try { return await res.json(); } catch { return null; }
  } catch (error) {
    end(false);
    throw error;
  }
}

function enqueue(task) {
  const run = chain.then(task, task);
  chain = run.then(() => {}, () => {});
  return run;
}

function imageFromEvent(event) {
  if (typeof event.image === 'string' && /^https?:\/\//i.test(event.image)) return event.image;
  let images = event.images;
  if (!images) return '';
  if (typeof images === 'string') {
    try { images = JSON.parse(images); } catch { return ''; }
  }
  const image = Array.isArray(images) ? images[0] : images;
  if (!image) return '';
  if (image.url) return image.url;
  if (!image.path) return '';
  const path = image.path.startsWith('/') ? image.path : `/${image.path}`;
  return `${ORIGIN}${path}`;
}

function replayDecks(events) {
  const map = new Map();
  byTime(events).forEach((event) => {
    const id = event.deck;
    if (!id) return;
    if (event.op === 'deck_added') {
      map.set(id, {
        id,
        name: event.name || 'Untitled',
        ts: event.timeStamp || event.ts || '',
        cover: '',
        count: null,
      });
    } else if (event.op === 'deck_renamed' && map.has(id)) {
      map.get(id).name = event.name || 'Untitled';
    } else if (event.op === 'deck_removed') {
      map.delete(id);
    }
  });
  return [...map.values()].sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
}

function replayName(events) {
  let name = '';
  byTime(events).forEach((event) => {
    if ((event.op === 'deck_init' || event.op === 'renamed') && event.name) name = event.name;
  });
  return name;
}

function replaySlides(events) {
  const map = new Map();
  const order = [];
  byTime(events).forEach((event) => {
    const id = event.id ? String(event.id) : '';
    if (!id || removed.has(id)) return;
    if (event.op === 'slide') {
      const prev = map.get(id);
      if (!prev) order.push(id);
      map.set(id, {
        id,
        seq: dirtySeq.has(id)
          ? dirtySeq.get(id)
          : (Number(event.seq) || prev?.seq || Date.parse(event.timeStamp || event.ts || '') || 0),
        caption: dirtyCaption.has(id) ? dirtyCaption.get(id) : (event.caption || ''),
        url: imageFromEvent(event) || prev?.url || '',
        localUrl: prev?.localUrl || '',
        file: prev?.file || null,
        pending: false,
        failed: false,
      });
    } else if (event.op === 'moved' && map.has(id) && !dirtySeq.has(id)) {
      const seq = Number(event.seq);
      if (Number.isFinite(seq)) map.get(id).seq = seq;
    } else if (event.op === 'caption' && map.has(id)) {
      map.get(id).caption = dirtyCaption.has(id) ? dirtyCaption.get(id) : (event.caption || '');
    } else if (event.op === 'removed') {
      map.delete(id);
    }
  });
  return order.filter((id) => map.has(id)).map((id) => map.get(id)).sort((a, b) => a.seq - b.seq);
}

function namedFile(file) {
  const types = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/avif': 'avif',
    'image/svg+xml': 'svg',
    'image/heic': 'heic',
    'image/heif': 'heif',
    'image/bmp': 'bmp',
  };
  const ext = types[file.type] || 'png';
  return new File([file], `slide.${ext}`, { type: file.type || 'image/png' });
}

function imageFiles(data) {
  if (!data) return [];
  const fromFiles = [...data.files].filter((file) => file.type.startsWith('image/'));
  if (fromFiles.length) return fromFiles;
  return [...data.items]
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter(Boolean);
}

function formatCount(n) {
  if (n == null) return '';
  if (n === 0) return 'Empty';
  if (n === 1) return '1 slide';
  return `${n} slides`;
}

async function boot() {
  const id = new URLSearchParams(location.search).get('deck');
  if (id) await openDeck(id);
  else await mountIndex();
}

async function mountIndex() {
  const token = ++viewToken;
  state.deckId = null;
  ui.stage = null;
  ui.track = null;
  document.body.classList.add('index-mode');
  document.body.classList.remove('deck-mode');
  document.title = 'Inspodreams';

  const grid = el('div', { class: 'grid' });
  const ghost = el('div', {
    class: 'card ghost',
    role: 'button',
    tabindex: '0',
    'aria-label': 'New deck',
  }, [
    el('div', { class: 'well' }, [el('span', { class: 'plus', text: '+' })]),
    el('div', { class: 'meta' }, [
      el('h2', { text: 'New deck' }),
      el('p', { class: 'sub', text: 'Paste images' }),
    ]),
  ]);
  ghost.addEventListener('click', () => createDeck());
  ghost.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    createDeck();
  });
  grid.append(ghost);

  app.replaceChildren(el('main', { class: 'wrap' }, [
    el('header', { class: 'mast' }, [
      el('h1', {}, [el('i', { class: 'mark', 'aria-hidden': 'true' }), document.createTextNode('Inspodreams')]),
    ]),
    grid,
  ]));

  try {
    const events = await getEvents(INDEX);
    if (token !== viewToken) return;
    const previous = new Map(state.decks.map((deck) => [deck.id, deck]));
    state.decks = replayDecks(events).map((deck) => {
      const prior = previous.get(deck.id);
      if (!prior) return deck;
      return { ...deck, cover: prior.cover, count: prior.count };
    });
    renderCards(grid, ghost);
    hydrateCovers(token);
  } catch {
    if (token !== viewToken) return;
    showNotice('Couldn’t load decks.');
  }
}

function renderCards(grid, ghost) {
  [...grid.querySelectorAll('.card:not(.ghost)')].forEach((node) => node.remove());
  state.decks.forEach((deck, index) => {
    const img = el('img', { alt: '', hidden: !deck.cover });
    if (deck.cover) img.src = deck.cover;
    const number = el('span', { class: 'well-num', text: String(index + 1).padStart(2, '0'), hidden: !!deck.cover });
    const title = el('h2', {
      text: deck.name || 'Untitled',
      contenteditable: 'plaintext-only',
      spellcheck: 'false',
      role: 'textbox',
      'aria-label': 'Deck name',
    });
    bindDeckTitle(title, deck);
    const count = el('span', { class: 'count', text: formatCount(deck.count) });
    const remove = el('button', { class: 'remove', type: 'button', text: 'Remove' });
    remove.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (remove.dataset.arm !== '1') {
        remove.dataset.arm = '1';
        remove.textContent = 'Remove?';
        setTimeout(() => {
          if (!remove.isConnected) return;
          remove.dataset.arm = '0';
          remove.textContent = 'Remove';
        }, 2200);
        return;
      }
      deleteDeck(deck.id);
    });
    const link = el('a', { href: pageUrl(deck.id) }, [
      el('div', { class: 'well' }, [img, number]),
    ]);
    link.addEventListener('click', (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      history.pushState({ deck: deck.id }, '', link.getAttribute('href'));
      openDeck(deck.id);
    });
    const card = el('article', { class: 'card', 'data-deck': deck.id }, [
      link,
      el('div', { class: 'meta' }, [title]),
      el('p', { class: 'sub' }, [count, remove]),
    ]);
    grid.append(card);
  });
}

function paintCard(deck) {
  const card = document.querySelector(`[data-deck="${CSS.escape(deck.id)}"]`);
  if (!card) return;
  const img = card.querySelector('img');
  const number = card.querySelector('.well-num');
  const title = card.querySelector('h2');
  const count = card.querySelector('.count');
  if (title && document.activeElement !== title) title.textContent = deck.name || 'Untitled';
  if (count) count.textContent = formatCount(deck.count);
  if (img && deck.cover) {
    img.src = deck.cover;
    img.hidden = false;
    if (number) number.hidden = true;
  }
}

async function hydrateCovers(token) {
  const queue = state.decks.filter((deck) => deck.count == null);
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const deck = queue.shift();
      try {
        const events = await getEvents(deckUrl(deck.id), true);
        if (token !== viewToken || state.deckId) return;
        const slides = replaySlides(events);
        deck.cover = slides.find((slide) => slide.url)?.url || '';
        deck.count = slides.length;
        const name = replayName(events);
        if (name && !dirtyDeckNames.has(deck.id)) deck.name = name;
        paintCard(deck);
      } catch { /* typographic card remains */ }
    }
  });
  await Promise.all(workers);
}

async function deleteDeck(id) {
  state.decks = state.decks.filter((deck) => deck.id !== id);
  const grid = document.querySelector('.grid');
  const ghost = document.querySelector('.ghost');
  if (grid && ghost) renderCards(grid, ghost);
  try {
    await post(INDEX, { op: 'deck_removed', deck: id });
  } catch {
    showNotice('Couldn’t remove deck.');
  }
}

function createDeck(files) {
  if (createDeck.lock) return;
  createDeck.lock = true;
  setTimeout(() => { createDeck.lock = false; }, 700);
  const id = generateId();
  viewToken += 1;
  state.deckId = id;
  state.name = 'Untitled';
  state.slides = [];
  state.index = 0;
  dirtyName = 'Untitled';
  history.pushState({ deck: id }, '', pageUrl(id));
  mountDeckShell();
  enqueue(async () => {
    try {
      await post(INDEX, { op: 'deck_added', deck: id, name: 'Untitled' });
      await post(deckUrl(id), { op: 'deck_init', name: 'Untitled' });
      if (dirtyName === 'Untitled') dirtyName = null;
    } catch {
      showNotice('Couldn’t create deck.');
    }
  });
  if (files?.length) addFiles(files);
}

async function openDeck(id) {
  const token = ++viewToken;
  state.deckId = id;
  state.slides = [];
  state.index = 0;
  state.name = '';
  mountDeckShell();
  try {
    const events = await getEvents(deckUrl(id));
    if (token !== viewToken) return;
    const serverName = replayName(events);
    state.name = dirtyName || serverName || 'Untitled';
    state.slides = replaySlides(events);
    state.slides.forEach((slide) => { seqClock = Math.max(seqClock, slide.seq || 0); });
    fillSlides();
  } catch {
    if (token !== viewToken) return;
    state.name = 'Untitled';
    fillSlides();
    showNotice('Couldn’t load deck.');
  }
}

function mountDeckShell() {
  document.body.classList.add('deck-mode');
  document.body.classList.remove('index-mode');
  document.title = 'Inspodreams';

  const track = el('div', { class: 'track' });
  const stage = el('div', { class: 'stage' }, [track]);
  const deck = el('div', { class: 'deck' }, [stage]);

  ui.stage = stage;
  ui.track = track;
  ui.deck = deck;

  app.replaceChildren(deck);
  bindStage(stage);
  fillSlides();
  if (!mountDeckShell.resizeBound) {
    window.addEventListener('resize', layoutSoon);
    mountDeckShell.resizeBound = true;
  }
}

function ghostNode() {
  return el('section', { class: 'slide', 'data-ghost': '1' }, [
    el('div', { class: 'frame' }, [
      el('div', { class: 'paste-card' }, [
        el('span', { class: 'plus', text: '+' }),
        el('p', { class: 'paste-kicker', text: 'New slide' }),
        el('p', { class: 'paste-title', text: 'Paste an image' }),
        el('p', { class: 'paste-hint', text: 'or choose a file' }),
      ]),
    ]),
  ]);
}

function fillSlides() {
  ui.track.replaceChildren();
  state.slides.forEach((slide) => ui.track.append(renderSlide(slide)));
  ui.track.append(ghostNode());
  sizeSlides();
  layoutTrack(false);
  updateChrome();
}

function renderSlide(slide) {
  const src = slide.localUrl || slide.url;
  const img = el('img', {
    alt: slide.caption || 'Slide',
    draggable: 'false',
    decoding: 'async',
  });
  if (src) img.src = src;
  img.addEventListener('load', () => {
    const z = zoom.get(slide.id);
    if (z) applyTransform(img, z);
  });
  const cap = el('div', {
    class: 'cap',
    contenteditable: 'true',
    role: 'textbox',
    'aria-label': 'Caption',
    spellcheck: 'true',
  });
  cap.textContent = slide.caption || '';
  cap.addEventListener('focus', () => { state.editing = true; });
  let captionSave;
  const remember = () => {
    clearTimeout(captionSave);
    captionSave = setTimeout(() => saveCaption(slide, cap.textContent), 350);
  };
  cap.addEventListener('input', remember);
  cap.addEventListener('blur', () => {
    state.editing = false;
    clearTimeout(captionSave);
    saveCaption(slide, cap.textContent);
  });
  cap.addEventListener('paste', (event) => {
    if (imageFiles(event.clipboardData).length) return;
    event.preventDefault();
    event.stopPropagation();
    const text = event.clipboardData.getData('text/plain').replace(/\s+/g, ' ');
    document.execCommand('insertText', false, text);
  });
  cap.addEventListener('pointerdown', (event) => event.stopPropagation());
  const remove = el('button', { class: 'remove', type: 'button', text: 'Remove' });
  remove.addEventListener('pointerdown', (event) => event.stopPropagation());
  remove.addEventListener('click', (event) => {
    event.stopPropagation();
    if (remove.dataset.arm !== '1') {
      remove.dataset.arm = '1';
      remove.textContent = 'Sure?';
      setTimeout(() => {
        if (!remove.isConnected) return;
        remove.dataset.arm = '0';
        remove.textContent = 'Remove';
      }, 2000);
      return;
    }
    removeSlide(slide.id);
  });
  const retry = el('button', { class: 'retry', type: 'button', text: 'Retry' });
  retry.addEventListener('pointerdown', (event) => event.stopPropagation());
  retry.addEventListener('click', (event) => {
    event.stopPropagation();
    slide.failed = false;
    slide.pending = true;
    node.classList.remove('failed');
    node.classList.add('pending');
    enqueue(() => publishSlide(slide, slide.deckId || state.deckId));
  });
  const node = el('section', {
    class: `slide${slide.pending ? ' pending' : ''}${slide.failed ? ' failed' : ''}`,
    'data-id': slide.id,
  }, [
    el('div', { class: 'frame' }, [img, retry]),
    el('div', { class: 'overlay', inert: true }, [
      el('p', { class: 'num', text: '01' }),
      el('div', {}, [
        el('div', { class: 'kicker' }, [
          el('i', { class: 'sq' }),
          el('span', { class: 'kicker-name', text: state.name || 'Untitled' }),
          remove,
        ]),
        cap,
      ]),
    ]),
  ]);
  return node;
}

function insertSlide(slide, beforeId) {
  const node = renderSlide(slide);
  const before = beforeId ? slideNode(beforeId) : ui.track.querySelector('[data-ghost]');
  ui.track.insertBefore(node, before);
  sizeSlides();
  return node;
}

function rememberSeq(slide, seq, deckId) {
  if (slide.seq === seq) return;
  slide.seq = seq;
  if (slide.pending || slide.failed) return;
  dirtySeq.set(slide.id, seq);
  const id = slide.id;
  enqueue(async () => {
    try {
      await post(deckUrl(deckId), { op: 'moved', id, seq });
      if (dirtySeq.get(id) === seq) dirtySeq.delete(id);
    } catch {
      showNotice('Couldn’t save order.');
    }
  });
}

function seqsAfter(insertAt, count, deckId) {
  const prev = state.slides[insertAt - 1];
  const next = state.slides[insertAt];
  const lo = prev ? Number(prev.seq) : null;
  const hi = next ? Number(next.seq) : null;
  const between = (floor, ceiling) => {
    const room = ceiling - floor - 1;
    if (room < count) return null;
    const step = (ceiling - floor) / (count + 1);
    const seqs = [];
    for (let i = 1; i <= count; i += 1) seqs.push(Math.round(floor + step * i));
    const fits = seqs.every((seq, i) => seq > (i ? seqs[i - 1] : floor) && seq < ceiling);
    return fits ? seqs : null;
  };
  if (hi == null) return Array.from({ length: count }, () => nextSeq());
  const fitted = lo == null ? between(hi - (count + 1) * 1000, hi) : between(lo, hi);
  if (fitted) return fitted;

  const seqs = [];
  let n = 1000;
  state.slides.forEach((slide, index) => {
    if (index === insertAt) {
      for (let i = 0; i < count; i += 1) {
        seqs.push(n);
        n += 1000;
      }
    }
    rememberSeq(slide, n, deckId);
    n += 1000;
  });
  if (insertAt >= state.slides.length) {
    for (let i = 0; i < count; i += 1) {
      seqs.push(n);
      n += 1000;
    }
  }
  seqs.forEach((seq) => { seqClock = Math.max(seqClock, seq); });
  return seqs;
}

function addFiles(files) {
  const images = [...files].filter((file) => file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|avif|heic|heif|bmp)$/i.test(file.name));
  if (!images.length || !state.deckId) return;
  const deckId = state.deckId;
  const insertAt = Math.min(state.index + 1, state.slides.length);
  const beforeId = state.slides[insertAt]?.id || '';
  const seqs = seqsAfter(insertAt, images.length, deckId);
  images.forEach((file, i) => {
    const slide = {
      id: generateId(),
      seq: seqs[i],
      caption: '',
      url: '',
      localUrl: URL.createObjectURL(file),
      file,
      deckId,
      pending: true,
      failed: false,
    };
    state.slides.splice(insertAt + i, 0, slide);
    insertSlide(slide, beforeId);
    enqueue(() => uploadSlide(slide, deckId));
  });
  hideCaption();
  state.index = insertAt;
  state.drag = 0;
  layoutTrack(true);
  updateChrome();
}

async function publishSlide(slide, deckId) {
  if (slide.file) return uploadSlide(slide, deckId);
  if (!slide.url || !deckId) return;
  try {
    await post(deckUrl(deckId), {
      op: 'slide',
      id: slide.id,
      seq: slide.seq,
      caption: slide.caption || '',
      image: slide.url,
    });
    slide.pending = false;
    slide.failed = false;
    slideNode(slide.id)?.classList.remove('pending', 'failed');
  } catch {
    slide.pending = false;
    slide.failed = true;
    const node = slideNode(slide.id);
    node?.classList.remove('pending');
    node?.classList.add('failed');
    showNotice('Couldn’t paste slide.');
  }
}

async function uploadSlide(slide, deckId) {
  if (!slide.file || !deckId) return;
  const body = new FormData();
  body.append('op', 'slide');
  body.append('id', slide.id);
  body.append('seq', String(slide.seq));
  body.append('caption', slide.caption || '');
  body.append('image', namedFile(slide.file));
  begin();
  try {
    const res = await fetch(deckUrl(deckId), { method: 'POST', body });
    if (!res.ok) throw new Error(String(res.status));
    const row = await res.json();
    const url = imageFromEvent(row);
    if (!url) throw new Error('no image');
    if (slide.localUrl) URL.revokeObjectURL(slide.localUrl);
    slide.url = url;
    slide.localUrl = '';
    slide.file = null;
    slide.pending = false;
    slide.failed = false;
    const node = slideNode(slide.id);
    const img = node?.querySelector('img');
    if (img) img.src = url;
    node?.classList.remove('pending', 'failed');
    end(true);
  } catch {
    slide.pending = false;
    slide.failed = true;
    const node = slideNode(slide.id);
    node?.classList.remove('pending');
    node?.classList.add('failed');
    end(false);
    showNotice('Couldn’t save image.');
  }
}

function saveCaption(slide, raw) {
  const text = raw.replace(/\s+/g, ' ').trim().slice(0, 280);
  const node = slideNode(slide.id);
  const cap = node?.querySelector('.cap');
  if (cap && cap.textContent !== text) cap.textContent = text;
  if (text === slide.caption && !dirtyCaption.has(slide.id)) return;
  slide.caption = text;
  dirtyCaption.set(slide.id, text);
  const img = node?.querySelector('img');
  if (img) img.alt = text || 'Slide';
  enqueue(async () => {
    try {
      await post(deckUrl(state.deckId), { op: 'caption', id: slide.id, caption: text });
      if (dirtyCaption.get(slide.id) === text) dirtyCaption.delete(slide.id);
    } catch {
      showNotice('Couldn’t save caption.');
    }
  });
}

function removeSlide(id, { keepLocal = false } = {}) {
  removed.add(id);
  const index = state.slides.findIndex((slide) => slide.id === id);
  if (index < 0) return null;
  const [slide] = state.slides.splice(index, 1);
  if (!keepLocal && slide?.localUrl) URL.revokeObjectURL(slide.localUrl);
  slideNode(id)?.remove();
  if (state.index > index) state.index -= 1;
  if (state.index > state.slides.length) state.index = state.slides.length;
  state.drag = 0;
  hideCaption();
  layoutTrack(true);
  updateChrome();
  const deckId = state.deckId;
  enqueue(async () => {
    try {
      await post(deckUrl(deckId), { op: 'removed', id });
      removed.delete(id);
    } catch {
      showNotice('Couldn’t remove slide.');
    }
  });
  return slide;
}

let clip = null;
let ignoreImagePaste = false;

function cutSlide() {
  const slide = currentSlide();
  if (!slide) return;
  const url = slide.url || '';
  const file = slide.file || null;
  const localUrl = (!url && slide.localUrl) ? slide.localUrl : '';
  if (!url && !file && !localUrl) return;
  clip = {
    url,
    caption: slide.caption || '',
    file,
    localUrl,
  };
  removeSlide(slide.id, { keepLocal: !!localUrl });
}

function pasteClip() {
  if (!clip) return;
  if (!state.deckId) createDeck();
  if (!state.deckId) return;
  const deckId = state.deckId;
  const source = clip;
  const insertAt = Math.min(state.index + 1, state.slides.length);
  const beforeId = state.slides[insertAt]?.id || '';
  const seqs = seqsAfter(insertAt, 1, deckId);
  const slide = {
    id: generateId(),
    seq: seqs[0],
    caption: source.caption || '',
    url: source.url || '',
    localUrl: source.url ? '' : (source.localUrl || ''),
    file: source.url ? null : (source.file || null),
    deckId,
    pending: !source.url && !!source.file,
    failed: false,
  };
  state.slides.splice(insertAt, 0, slide);
  insertSlide(slide, beforeId);
  enqueue(() => publishSlide(slide, deckId));
  hideCaption();
  state.index = insertAt;
  state.drag = 0;
  layoutTrack(true);
  updateChrome();
}

function bindDeckTitle(title, deck) {
  let snapshot = deck.name || 'Untitled';
  let timer = 0;
  title.addEventListener('focus', () => {
    state.editing = true;
    snapshot = deck.name || 'Untitled';
  });
  title.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => saveDeckName(deck.id, title.textContent), 350);
  });
  title.addEventListener('blur', () => {
    state.editing = false;
    clearTimeout(timer);
    saveDeckName(deck.id, title.textContent);
  });
  title.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      title.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      title.textContent = snapshot;
      title.blur();
    }
  });
  title.addEventListener('paste', (event) => {
    if (imageFiles(event.clipboardData).length) return;
    event.preventDefault();
    event.stopPropagation();
    const text = event.clipboardData.getData('text/plain').replace(/\s+/g, ' ');
    document.execCommand('insertText', false, text);
  });
}

function saveDeckName(id, raw) {
  if (!id) return;
  const next = raw.replace(/\s+/g, ' ').trim().slice(0, 80) || 'Untitled';
  const deck = state.decks.find((item) => item.id === id);
  const shown = state.deckId === id ? state.name : (deck?.name || 'Untitled');
  if (next === shown && !dirtyDeckNames.has(id) && !(state.deckId === id && dirtyName != null)) return;
  if (deck) deck.name = next;
  dirtyDeckNames.set(id, next);
  if (state.deckId === id) {
    state.name = next;
    dirtyName = next;
    document.title = `${next} — Inspodreams`;
    document.querySelectorAll('.kicker-name').forEach((node) => { node.textContent = next; });
  }
  const title = document.querySelector(`[data-deck="${CSS.escape(id)}"] h2`);
  if (title && document.activeElement !== title && title.textContent !== next) title.textContent = next;
  enqueue(async () => {
    try {
      await post(INDEX, { op: 'deck_renamed', deck: id, name: next });
      await post(deckUrl(id), { op: 'renamed', name: next });
      if (dirtyDeckNames.get(id) === next) dirtyDeckNames.delete(id);
      if (state.deckId === id && dirtyName === next) dirtyName = null;
    } catch {
      showNotice('Couldn’t rename deck.');
    }
  });
}

function rename(raw) {
  saveDeckName(state.deckId, raw);
}

function slideNode(id) {
  return ui.track?.querySelector(`[data-id="${CSS.escape(id)}"]`) || null;
}

function currentSlide() {
  return state.slides[state.index] || null;
}

function currentImg() {
  const slide = currentSlide();
  return slide ? slideNode(slide.id)?.querySelector('img') : null;
}

function zget(id) {
  if (!zoom.has(id)) zoom.set(id, { poster: false, pinch: 1, x: 0, y: 0 });
  return zoom.get(id);
}

function isZoomed(slide = currentSlide()) {
  if (!slide) return false;
  const z = zoom.get(slide.id);
  if (!z) return false;
  return z.poster || z.pinch > 1.02 || Math.abs(z.x) > 1 || Math.abs(z.y) > 1;
}

function coverScale(img) {
  const iw = img.naturalWidth;
  const ih = img.naturalHeight;
  if (!iw || !ih) return 1;
  const contain = Math.min(window.innerWidth / iw, window.innerHeight / ih);
  const cover = Math.max(window.innerWidth / iw, window.innerHeight / ih);
  if (!contain) return 1;
  return cover / contain;
}

function contentSize(img, scale) {
  const iw = img.naturalWidth || img.clientWidth;
  const ih = img.naturalHeight || img.clientHeight;
  if (!iw || !ih) return { w: 0, h: 0 };
  const contain = Math.min(window.innerWidth / iw, window.innerHeight / ih) || 1;
  return { w: iw * contain * scale, h: ih * contain * scale };
}

function applyTransform(img, z) {
  const scale = (z.poster ? coverScale(img) : 1) * z.pinch;
  img.style.transform = `translate(${z.x}px, ${z.y}px) scale(${scale})`;
}

function clampPan(img, z) {
  const scale = (z.poster ? coverScale(img) : 1) * z.pinch;
  const size = contentSize(img, scale);
  const maxX = Math.max(0, (size.w - window.innerWidth) / 2);
  const maxY = Math.max(0, (size.h - window.innerHeight) / 2);
  z.x = clamp(z.x, -maxX, maxX);
  z.y = clamp(z.y, -maxY, maxY);
}

function togglePoster() {
  const slide = currentSlide();
  const img = currentImg();
  if (!slide || !img) return;
  const z = zget(slide.id);
  img.classList.remove('live');
  void img.offsetWidth;
  if (z.poster || z.pinch > 1.02) {
    z.poster = false;
    z.pinch = 1;
    z.x = 0;
    z.y = 0;
  } else {
    z.poster = true;
    z.pinch = 1;
    z.x = 0;
    z.y = 0;
  }
  applyTransform(img, z);
  ui.stage.classList.toggle('zoomed', isZoomed(slide));
}

function hideCaption() {
  const active = document.activeElement;
  if (active?.classList?.contains('cap')) active.blur();
  document.querySelectorAll('.overlay.on').forEach((node) => {
    node.classList.remove('on');
    node.inert = true;
    node.style.bottom = '';
  });
}

function toggleCaption() {
  const slide = currentSlide();
  const node = slide && slideNode(slide.id);
  const overlay = node?.querySelector('.overlay');
  if (!overlay) return;
  const open = !overlay.classList.contains('on');
  hideCaption();
  overlay.classList.toggle('on', open);
  overlay.inert = !open;
  if (open) pinOverlay();
}

function pinOverlay() {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const overlap = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
  document.querySelectorAll('.overlay.on').forEach((node) => {
    node.style.bottom = overlap ? `${overlap}px` : '';
  });
}

function updateChrome() {
  document.querySelectorAll('.slide .num').forEach((node, index) => {
    node.textContent = String(index + 1).padStart(2, '0');
  });
  document.querySelectorAll('.kicker-name').forEach((node) => {
    if (node.textContent !== (state.name || 'Untitled')) node.textContent = state.name || 'Untitled';
  });
  document.title = state.deckId ? `${state.name || 'Untitled'} — Inspodreams` : 'Inspodreams';
}

function sizeSlides() {
  const width = ui.stage?.clientWidth || window.innerWidth;
  [...ui.track.children].forEach((node) => {
    node.style.width = `${width}px`;
    node.style.flexBasis = `${width}px`;
  });
}

function layoutTrack(animate) {
  if (!ui.track || !ui.stage) return;
  const width = ui.stage.clientWidth || window.innerWidth;
  ui.track.style.transition = animate ? 'transform 0.42s cubic-bezier(.22,1,.36,1)' : 'none';
  ui.track.style.transform = `translate3d(${(-state.index * width) + (state.drag || 0)}px,0,0)`;
}

function layoutSoon() {
  if (!ui.stage) return;
  sizeSlides();
  layoutTrack(false);
  const slide = currentSlide();
  const img = currentImg();
  if (slide && img) applyTransform(img, zget(slide.id));
  pinOverlay();
}

function go(delta) {
  const max = state.slides.length;
  const next = clamp(state.index + delta, 0, max);
  const leaving = state.slides[state.index];
  if (leaving) {
    const z = zget(leaving.id);
    z.poster = false;
    z.pinch = 1;
    z.x = 0;
    z.y = 0;
    const img = slideNode(leaving.id)?.querySelector('img');
    if (img) {
      img.classList.remove('live');
      applyTransform(img, z);
    }
  }
  hideCaption();
  state.index = next;
  state.drag = 0;
  layoutTrack(true);
  updateChrome();
  ui.stage.classList.remove('zoomed', 'panning');
}

function openPicker() {
  const now = Date.now();
  if (now - lastPicker < 500) return;
  lastPicker = now;
  picker.click();
}

function bindStage(stage) {
  const pointers = new Map();
  let swipe = null;
  let pinch = null;

  stage.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.overlay, .retry')) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    state.dragging = true;
    if (pointers.size === 1) {
      swipe = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        dx: 0,
        dy: 0,
        t: Date.now(),
        lock: '',
        ghost: !!event.target.closest('[data-ghost]'),
      };
    } else if (pointers.size === 2 && currentSlide()) {
      const pts = [...pointers.values()];
      const z = zget(currentSlide().id);
      pinch = {
        dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1,
        pinch: z.pinch,
      };
      swipe = null;
      state.drag = 0;
      layoutTrack(false);
    }
  });

  stage.addEventListener('pointermove', (event) => {
    if (!pointers.has(event.pointerId)) return;
    const prev = pointers.get(event.pointerId);
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size >= 2 && pinch && currentSlide()) {
      const pts = [...pointers.values()];
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
      const slide = currentSlide();
      const img = currentImg();
      const z = zget(slide.id);
      z.pinch = clamp(pinch.pinch * (dist / pinch.dist), 1, 4);
      if (img) {
        img.classList.add('live');
        clampPan(img, z);
        applyTransform(img, z);
      }
      stage.classList.add('zoomed', 'panning');
      return;
    }
    if (!swipe || swipe.id !== event.pointerId) return;
    swipe.dx = event.clientX - swipe.x;
    swipe.dy = event.clientY - swipe.y;
    if (isZoomed()) {
      const img = currentImg();
      const slide = currentSlide();
      if (!img || !slide) return;
      const z = zget(slide.id);
      z.x += event.clientX - prev.x;
      z.y += event.clientY - prev.y;
      img.classList.add('live');
      clampPan(img, z);
      applyTransform(img, z);
      stage.classList.add('panning');
      return;
    }
    if (!swipe.lock && Math.hypot(swipe.dx, swipe.dy) > 8) {
      swipe.lock = Math.abs(swipe.dx) > Math.abs(swipe.dy) ? 'h' : 'v';
      clearTimeout(captionTimer);
      captionTimer = 0;
      lastTap = 0;
    }
    if (swipe.lock !== 'h') return;
    let drag = swipe.dx;
    const max = state.slides.length;
    if ((state.index === 0 && drag > 0) || (state.index === max && drag < 0)) drag *= 0.32;
    state.drag = drag;
    layoutTrack(false);
  });

  function finish(event) {
    if (!pointers.has(event.pointerId) && !swipe) return;
    pointers.delete(event.pointerId);
    state.dragging = pointers.size > 0;
    stage.classList.remove('panning');
    if (pointers.size < 2) pinch = null;
    if (!swipe || swipe.id !== event.pointerId) return;
    const info = swipe;
    swipe = null;
    const moved = Math.hypot(info.dx, info.dy);
    if (!isZoomed() && info.lock === 'h' && Math.abs(info.dx) > 48) {
      clearTimeout(captionTimer);
      captionTimer = 0;
      lastTap = 0;
      state.drag = 0;
      go(info.dx < 0 ? 1 : -1);
      return;
    }
    state.drag = 0;
    layoutTrack(true);
    if (moved > 10 || Date.now() - info.t > 500) return;
    if (info.ghost || state.index >= state.slides.length) {
      openPicker();
      return;
    }
    const now = Date.now();
    if (now - lastTap < 320) {
      clearTimeout(captionTimer);
      captionTimer = 0;
      lastTap = 0;
      hideCaption();
      togglePoster();
      return;
    }
    lastTap = now;
    clearTimeout(captionTimer);
    captionTimer = setTimeout(() => {
      captionTimer = 0;
      lastTap = 0;
      toggleCaption();
    }, 280);
  }

  stage.addEventListener('pointerup', finish);
  stage.addEventListener('pointercancel', finish);
  stage.addEventListener('wheel', (event) => {
    if (event.target.closest('.overlay')) return;
    const slide = currentSlide();
    const img = currentImg();
    if (!slide || !img) return;
    event.preventDefault();
    const z = zget(slide.id);
    z.pinch = clamp(z.pinch * Math.exp(-event.deltaY * 0.001), 1, 4);
    if (z.pinch <= 1.02 && !z.poster) { z.x = 0; z.y = 0; }
    img.classList.toggle('live', true);
    clampPan(img, z);
    applyTransform(img, z);
    stage.classList.toggle('zoomed', isZoomed(slide));
  }, { passive: false });
}

function applyServerSlides(serverSlides) {
  const pending = state.slides.filter((slide) => (slide.pending || slide.failed) && !removed.has(slide.id));
  const pendingIds = new Set(pending.map((slide) => slide.id));
  const merged = [
    ...serverSlides.filter((slide) => !pendingIds.has(slide.id) && !removed.has(slide.id)),
    ...pending,
  ].sort((a, b) => a.seq - b.seq);
  const signature = (list) => list.map((slide) => `${slide.id}|${slide.caption}|${slide.url}|${slide.pending ? 1 : 0}|${slide.failed ? 1 : 0}`).join('\n');
  if (signature(merged) === signature(state.slides)) return;
  const currentId = state.slides[state.index]?.id || null;
  const onGhost = state.index >= state.slides.length;
  state.slides = merged;
  if (onGhost || !currentId) state.index = state.slides.length;
  else {
    const index = state.slides.findIndex((slide) => slide.id === currentId);
    state.index = index >= 0 ? index : Math.min(state.index, state.slides.length);
  }
  fillSlides();
}

async function refreshQuiet() {
  if (refreshing || document.hidden || state.dragging || state.editing) return;
  refreshing = true;
  const token = viewToken;
  try {
    if (!state.deckId) {
      const events = await getEvents(INDEX, true);
      if (token !== viewToken || state.deckId) return;
      const previous = new Map(state.decks.map((deck) => [deck.id, deck]));
      const decks = replayDecks(events).map((deck) => {
        const prior = previous.get(deck.id);
        const name = dirtyDeckNames.has(deck.id) ? dirtyDeckNames.get(deck.id) : deck.name;
        if (!prior) return { ...deck, name };
        return { ...deck, name, cover: prior.cover, count: prior.count };
      });
      const same = decks.length === state.decks.length
        && decks.every((deck, index) => deck.id === state.decks[index].id && deck.name === state.decks[index].name);
      if (!state.editing && !same) {
        state.decks = decks;
        const grid = document.querySelector('.grid');
        const ghost = document.querySelector('.ghost');
        if (grid && ghost) renderCards(grid, ghost);
      }
      hydrateCovers(token);
      return;
    }
    const events = await getEvents(deckUrl(state.deckId), true);
    if (token !== viewToken || !ui.stage) return;
    if (!dirtyName) {
      const name = replayName(events);
      if (name && name !== state.name) {
        state.name = name;
        updateChrome();
      }
    }
    applyServerSlides(replaySlides(events));
  } catch { /* quiet */ } finally {
    refreshing = false;
  }
}

document.addEventListener('paste', (event) => {
  if (ignoreImagePaste) {
    event.preventDefault();
    return;
  }
  const files = imageFiles(event.clipboardData);
  if (files.length) {
    event.preventDefault();
    if (state.deckId) addFiles(files);
    else createDeck(files);
    return;
  }
  if (!clip || event.target.isContentEditable) return;
  event.preventDefault();
  pasteClip();
});

document.addEventListener('dragover', (event) => {
  const items = event.dataTransfer ? [...event.dataTransfer.items] : [];
  if (!items.some((item) => item.type.startsWith('image/'))) return;
  event.preventDefault();
  document.body.classList.add('dropping');
});

document.addEventListener('dragleave', (event) => {
  if (event.target === document.documentElement || event.relatedTarget == null) {
    document.body.classList.remove('dropping');
  }
});

document.addEventListener('drop', (event) => {
  document.body.classList.remove('dropping');
  const files = [...(event.dataTransfer?.files || [])].filter((file) => file.type.startsWith('image/'));
  if (!files.length) return;
  event.preventDefault();
  if (state.deckId) addFiles(files);
  else createDeck(files);
});

picker.addEventListener('change', () => {
  const files = [...picker.files];
  picker.value = '';
  if (!files.length) return;
  if (state.deckId) addFiles(files);
  else createDeck(files);
});

document.addEventListener('keydown', (event) => {
  if (event.target.isContentEditable) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      event.target.blur();
    }
    if (event.key === 'Escape') event.target.blur();
    return;
  }
  const command = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && !event.repeat;
  const key = event.key.toLowerCase();
  if (command && key === 'x' && state.deckId) {
    event.preventDefault();
    cutSlide();
    return;
  }
  if (command && key === 'v' && clip) {
    event.preventDefault();
    ignoreImagePaste = true;
    pasteClip();
    setTimeout(() => { ignoreImagePaste = false; }, 0);
    return;
  }
  if (!state.deckId) return;
  if (event.key === 'ArrowRight') { event.preventDefault(); go(1); }
  if (event.key === 'ArrowLeft') { event.preventDefault(); go(-1); }
  if (event.key === 'Escape' && document.querySelector('.overlay.on')) hideCaption();
});

window.addEventListener('popstate', () => { boot(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshQuiet(); });
window.visualViewport?.addEventListener('resize', pinOverlay);
window.visualViewport?.addEventListener('scroll', pinOverlay);
setInterval(() => { if (!document.hidden) refreshQuiet(); }, 8000);

boot();
