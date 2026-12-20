// Right-click / right-hold part menu and real-photo gallery for the XS650 explorer.
const MENU_PAD = 8;
const photoCache = new Map();
let catalog = { photos: [], parts: {} };
let catalogReady = null;

function $(s, root = document) { return root.querySelector(s); }
function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function uniqKey(p) { return (p.full || p.thumb || p.page || '').split('?')[0]; }
function looksLikeXs650(text) {
  const t = String(text || '').toLowerCase();
  return /xs[\s_-]?650|xs650|yamaha/.test(t);
}

async function loadCatalog() {
  if (catalogReady) return catalogReady;
  catalogReady = fetch('./part-photos.json', { cache: 'no-cache' })
    .then(r => r.ok ? r.json() : { photos: [], parts: {} })
    .then(j => { catalog = j || { photos: [], parts: {} }; return catalog; })
    .catch(() => catalog);
  return catalogReady;
}

function curatedForPart(id) {
  const meta = catalog.parts[id] || { groups: ['engine'], queries: [] };
  const photos = catalog.photos || [];
  const seen = new Set();
  const out = [];
  const take = list => {
    for (const p of list) {
      const k = uniqKey(p);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push({ ...p });
    }
  };
  take(photos.filter(p => (p.parts || []).includes(id)));
  take(photos.filter(p => (p.groups || []).some(g => (meta.groups || []).includes(g))));
  take(photos.filter(p => (p.groups || []).includes('engine') || (p.groups || []).includes('top-end')));
  return out;
}

function searchQueries(id, partName, oem) {
  const meta = catalog.parts[id] || {};
  const q = [...(meta.queries || [])];
  if (partName) q.push(`Yamaha XS650 ${partName}`);
  if (oem && oem !== 'unverified') q.push(`Yamaha XS650 ${oem}`);
  q.push('Yamaha XS650 engine');
  return [...new Set(q.map(s => s.trim()).filter(Boolean))];
}

async function fetchJson(url, ms = 8000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error(String(r.status));
    return await r.json();
  } finally { clearTimeout(t); }
}

function commonsPhotoFromPage(page) {
  const ii = (page.imageinfo || [])[0];
  if (!ii) return null;
  const mime = ii.mime || '';
  if (mime && !mime.startsWith('image/')) return null;
  const title = (page.title || '').replace(/^File:/, '');
  const meta = ii.extmetadata || {};
  const artist = String(meta.Artist?.value || '').replace(/<[^>]+>/g, '').trim();
  const lic = meta.LicenseShortName?.value || '';
  const thumb = (ii.thumburl || ii.url || '').split('?')[0];
  const full = (ii.url || ii.thumburl || '').split('?')[0];
  if (!thumb) return null;
  return {
    thumb, full,
    caption: title,
    source: 'Wikimedia Commons',
    page: 'https://commons.wikimedia.org/wiki/' + encodeURIComponent((page.title || '').replace(/ /g, '_')),
    credit: [artist, lic].filter(Boolean).join(', ') || 'Wikimedia Commons',
  };
}

async function commonsSearch(query) {
  const u = new URL('https://commons.wikimedia.org/w/api.php');
  u.search = new URLSearchParams({
    action: 'query', generator: 'search', gsrsearch: query, gsrnamespace: '6', gsrlimit: '20',
    prop: 'imageinfo', iiprop: 'url|mime|extmetadata', iiurlwidth: '500', format: 'json', origin: '*',
  });
  const data = await fetchJson(u.toString());
  if (data.error) return [];
  return Object.values(data.query?.pages || {}).map(commonsPhotoFromPage).filter(Boolean);
}

async function commonsCategory() {
  const u = new URL('https://commons.wikimedia.org/w/api.php');
  u.search = new URLSearchParams({
    action: 'query', generator: 'categorymembers', gcmtitle: 'Category:Yamaha XS 650', gcmtype: 'file', gcmlimit: '50',
    prop: 'imageinfo', iiprop: 'url|mime|extmetadata', iiurlwidth: '500', format: 'json', origin: '*',
  });
  const data = await fetchJson(u.toString());
  return Object.values(data.query?.pages || {}).map(commonsPhotoFromPage).filter(p => p && !/\.png$/i.test(p.full || ''));
}

async function openverseSearch(query) {
  const u = new URL('https://api.openverse.org/v1/images/');
  u.search = new URLSearchParams({ q: query, page_size: '20' });
  const data = await fetchJson(u.toString());
  if (!data || !Array.isArray(data.results)) return [];
  return (data.results || []).map(r => {
    const hay = [r.title, r.creator, ...(r.tags || []).map(t => t.name)].join(' ');
    if (!looksLikeXs650(hay)) return null;
    const thumb = r.thumbnail || r.url;
    const full = r.url || r.thumbnail;
    if (!thumb) return null;
    return {
      thumb, full,
      caption: r.title || query,
      source: r.source ? `Openverse / ${r.source}` : 'Openverse',
      page: r.foreign_landing_url || r.detail_url || '',
      credit: r.attribution || [r.creator, r.license].filter(Boolean).join(', '),
    };
  }).filter(Boolean);
}

let openverseBlocked = false;
async function livePhotosForPart(id, partName, oem) {
  const key = id;
  if (photoCache.has(key)) return photoCache.get(key);
  const queries = searchQueries(id, partName, oem);
  const jobs = [
    commonsCategory().catch(() => []),
    commonsSearch(queries[0] || 'Yamaha XS650').catch(() => []),
    commonsSearch(queries[1] || 'Yamaha XS 650 engine').catch(() => []),
  ];
  const chunks = await Promise.all(jobs);
  const seen = new Set();
  const out = [];
  const take = list => {
    for (const p of list) {
      const k = uniqKey(p);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(p);
    }
  };
  take(chunks.flat());
  if (!openverseBlocked && out.length < 12) {
    try {
      take(await openverseSearch(queries[0] || 'Yamaha XS650'));
      take(await openverseSearch(`Yamaha XS650 ${partName || ''}`.trim()));
    } catch (e) {
      openverseBlocked = true;
    }
  }
  photoCache.set(key, out);
  return out;
}

export function installPartMenu(api) {
  const menu = $('#partMenu');
  const menuName = $('#partMenuName');
  const dimBtn = $('#partMenuDim');
  const isoBtn = $('#partMenuIso');
  const photosBtn = $('#partMenuPhotos');
  const gallery = $('#photoGal');
  const grid = $('#photoGrid');
  const galTitle = $('#photoGalTitle');
  const galCount = $('#photoGalCount');
  const galStatus = $('#photoGalStatus');
  const galLinks = $('#photoGalLinks');
  const light = $('#photoLight');
  const lightImg = $('#photoLightImg');
  const lightCap = $('#photoLightCap');
  const lightSrc = $('#photoLightSrc');
  let menuPart = null;
  let ignoreCloseUntil = 0;
  let galleryPhotos = [];
  let lightIndex = 0;
  let galleryToken = 0;

  loadCatalog();

  function closeMenu() {
    if (!menu || menu.hidden) return false;
    menu.hidden = true;
    menuPart = null;
    return true;
  }
  function closeLightbox() {
    if (!light || light.hidden) return false;
    light.hidden = true;
    lightImg.removeAttribute('src');
    return true;
  }
  function closeGallery() {
    if (!gallery || gallery.hidden) return false;
    closeLightbox();
    gallery.hidden = true;
    galleryToken++;
    return true;
  }
  function closeAll() {
    const a = closeLightbox();
    const b = closeGallery();
    const c = closeMenu();
    return a || b || c;
  }

  function placeMenu(x, y) {
    menu.hidden = false;
    const r = menu.getBoundingClientRect();
    let left = x, top = y;
    if (left + r.width > innerWidth - MENU_PAD) left = innerWidth - r.width - MENU_PAD;
    if (top + r.height > innerHeight - MENU_PAD) top = innerHeight - r.height - MENU_PAD;
    if (left < MENU_PAD) left = MENU_PAD;
    if (top < MENU_PAD) top = MENU_PAD;
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }

  function refreshMenuLabels(id) {
    const dimOn = api.isDimmed(id);
    const isoOn = api.isIsolated(id);
    dimBtn.textContent = dimOn ? 'Restore Opacity ✓' : 'Transparent';
    dimBtn.classList.toggle('on', dimOn);
    isoBtn.textContent = isoOn ? 'Exit Isolate' : 'Isolate';
    isoBtn.classList.toggle('on', isoOn);
  }

  function openMenu(id, x, y) {
    const name = api.partName(id);
    if (!name) return;
    menuPart = id;
    menuName.textContent = name;
    refreshMenuLabels(id);
    ignoreCloseUntil = performance.now() + 400;
    placeMenu(x, y);
  }

  function moreLinks(id) {
    const name = api.partName(id) || '';
    const oem = api.partOem(id) || '';
    const q = ['Yamaha XS650', name, oem && oem !== 'unverified' ? oem : ''].filter(Boolean).join(' ');
    const enc = encodeURIComponent(q);
    return [
      ['Google Images', `https://www.google.com/search?tbm=isch&q=${enc}`],
      ['eBay listings', `https://www.ebay.com/sch/i.html?_nkw=${enc}`],
      ['Wikimedia Commons', `https://commons.wikimedia.org/w/index.php?search=${enc}&title=Special:MediaSearch&type=image`],
      ['Openverse', `https://openverse.org/search/image?q=${enc}`],
    ];
  }

  function renderGrid(photos) {
    galleryPhotos = photos;
    grid.innerHTML = '';
    photos.forEach((p, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'photoTile';
      btn.dataset.i = String(i);
      const img = document.createElement('img');
      img.alt = p.caption || '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = p.thumb || p.full;
      img.addEventListener('error', () => { btn.remove(); updateCount(); });
      img.addEventListener('load', () => { if (!img.naturalWidth) { btn.remove(); updateCount(); } });
      const cap = document.createElement('span');
      cap.textContent = p.caption || '';
      btn.append(img, cap);
      btn.addEventListener('click', () => openLightbox(i));
      grid.append(btn);
    });
    updateCount();
  }

  function visibleTiles() { return [...grid.querySelectorAll('.photoTile')]; }
  function updateCount() {
    const n = visibleTiles().length;
    galCount.textContent = n ? `${n} photo${n === 1 ? '' : 's'}` : 'No photos loaded yet';
  }

  function mergePhotos(base, extra) {
    const seen = new Set(base.map(uniqKey));
    const out = base.slice();
    for (const p of extra) {
      const k = uniqKey(p);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(p);
    }
    return out;
  }

  async function openGallery(id) {
    await loadCatalog();
    const token = ++galleryToken;
    const name = api.partName(id) || 'Part';
    galTitle.textContent = name;
    galStatus.hidden = false;
    galStatus.textContent = 'Loading real XS650 photographs…';
    galLinks.innerHTML = moreLinks(id).map(([label, href]) => `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(label)}</a>`).join('');
    gallery.hidden = false;
    const curated = curatedForPart(id);
    renderGrid(curated);
    try {
      const live = await livePhotosForPart(id, name, api.partOem(id));
      if (token !== galleryToken) return;
      renderGrid(mergePhotos(curated, live));
      galStatus.textContent = 'Broken images are hidden automatically. Use the links below for more photographs.';
    } catch (e) {
      if (token !== galleryToken) return;
      galStatus.textContent = 'Live photo search was unavailable. Showing the curated XS650 photographs.';
    }
  }

  function openLightbox(i) {
    const tiles = visibleTiles();
    if (!tiles.length) return;
    const idx = Math.max(0, Math.min(i, tiles.length - 1));
    const tile = tiles[idx];
    const photo = galleryPhotos[+tile.dataset.i] || galleryPhotos[idx];
    if (!photo) return;
    lightIndex = idx;
    light.hidden = false;
    lightImg.referrerPolicy = 'no-referrer';
    lightImg.alt = photo.caption || '';
    lightImg.src = photo.full || photo.thumb;
    lightCap.textContent = photo.caption || '';
    const srcBits = [photo.source, photo.credit].filter(Boolean).join(' · ');
    lightSrc.innerHTML = photo.page
      ? `${esc(srcBits)} · <a href="${esc(photo.page)}" target="_blank" rel="noopener">Source</a>`
      : esc(srcBits);
  }
  function stepLightbox(dir) {
    const tiles = visibleTiles();
    if (!tiles.length) return;
    openLightbox((lightIndex + dir + tiles.length) % tiles.length);
  }

  dimBtn.addEventListener('click', () => {
    if (!menuPart) return;
    api.toggleDim(menuPart);
    closeMenu();
  });
  isoBtn.addEventListener('click', () => {
    if (!menuPart) return;
    if (api.isIsolated(menuPart)) api.exitIsolate();
    else api.isolate(menuPart);
    closeMenu();
  });
  photosBtn.addEventListener('click', () => {
    if (!menuPart) return;
    const id = menuPart;
    closeMenu();
    openGallery(id);
  });

  $('#photoGalClose').addEventListener('click', closeGallery);
  gallery.addEventListener('click', e => { if (e.target === gallery) closeGallery(); });
  $('#photoLightClose').addEventListener('click', closeLightbox);
  $('#photoLightPrev').addEventListener('click', () => stepLightbox(-1));
  $('#photoLightNext').addEventListener('click', () => stepLightbox(1));
  light.addEventListener('click', e => { if (e.target === light) closeLightbox(); });
  lightImg.addEventListener('error', () => {
    const tiles = visibleTiles();
    const tile = tiles[lightIndex];
    if (tile) tile.remove();
    updateCount();
    if (visibleTiles().length) stepLightbox(1);
    else closeLightbox();
  });

  const menuButton = () => (typeof api.menuButton === 'function' ? api.menuButton() : 2);
  const isMenuEvent = e => (typeof api.isMenuEvent === 'function' ? api.isMenuEvent(e) : e.button === 2);
  const isBound = button => (typeof api.isBound === 'function' ? api.isBound(button) : true);
  api.canvas.addEventListener('contextmenu', e => { if (isBound(2) || menuButton() === 2) e.preventDefault(); });
  api.canvas.addEventListener('mousedown', e => { if (isMenuEvent(e) || (e.button === 2 && isBound(2))) e.preventDefault(); });
  api.canvas.addEventListener('pointerdown', e => {
    if (!isMenuEvent(e)) return;
    e.preventDefault();
    const hit = api.pick(e);
    if (hit) openMenu(hit, e.clientX, e.clientY);
    else closeMenu();
  });

  document.addEventListener('pointerdown', e => {
    if (menu.hidden) return;
    if (menu.contains(e.target)) return;
    if (isMenuEvent(e) && (e.target === api.canvas || api.canvas.contains(e.target))) return;
    if (performance.now() < ignoreCloseUntil && isMenuEvent(e)) return;
    closeMenu();
  }, true);

  addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (closeLightbox() || closeGallery() || closeMenu()) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
      return;
    }
    if (!light.hidden) {
      if (e.key === 'ArrowRight') { e.preventDefault(); stepLightbox(1); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); stepLightbox(-1); }
    }
  }, true);

  addEventListener('resize', closeMenu);

  return { closeAll, openGallery, openMenu, get menuPart() { return menuPart; } };
}
