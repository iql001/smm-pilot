#!/usr/bin/env node
// Сбор фотографий по теме проекта: Openverse (без ключа) и Pexels (если есть PEXELS_API_KEY).
// Использование: node tools/fetch_media.mjs assets/sample-brief.json [outDir]
import fs from 'node:fs';
import path from 'node:path';

const briefPath = process.argv[2];
if (!briefPath) { console.error('Укажите путь к файлу брифинга'); process.exit(1); }
const brief = JSON.parse(fs.readFileSync(briefPath, 'utf8'));
const outDir = process.argv[3] || 'assets/media';

// Запросы: приоритет ключевым словам, затем тематике
const queries = (brief.keywords ? brief.keywords.split(',').map(s=>s.trim()) : [])
  .concat(brief.queries || [brief.niche || brief.theme || 'business']);
const UA = 'smm-pilot/0.1 (prototype; +https://example.invalid)';
const sleep = ms => new Promise(r=>setTimeout(r,ms));

async function getJSON(url, opts={}) {
  for (let attempt=0; attempt<4; attempt++) {
    const r = await fetch(url, { ...opts, headers: { 'User-Agent': UA, ...(opts.headers||{}) } });
    if (r.ok) return r.json();
    if (r.status===429 || r.status===504 || r.status>=500) { await sleep(1500*(attempt+1)); continue; }
    throw new Error(`HTTP ${r.status} ${url}`);
  }
  throw new Error('Не удалось: '+url);
}

async function openverse(q, n=12) {
  const u = new URL('https://api.openverse.org/v1/images/');
  if (process.env.OPENVERSE_TOKEN) u.searchParams.set('page_size','20');
  u.searchParams.set('q', q);
  u.searchParams.set('license', 'cc0,pdm,by,by-sa');
  u.searchParams.set('license_type', 'commercial,modification');
  u.searchParams.set('page_size', String(Math.min(n,20)));
  u.searchParams.set('aspect_ratio', 'wide');
  const j = await getJSON(u);
  return (j.results||[]).map(r => ({
    source:'openverse', query:q, title:r.title, creator:r.creator, license:r.license,
    license_url:r.license_url, attribution:r.attribution,
    page_url:r.foreign_landing_url, image_url:r.url, thumb:r.thumbnail,
    width:r.width, height:r.height,
    credit: `${r.title||'Image'} — ${r.creator||'Unknown'} (${String(r.license).toUpperCase()})`,
  }));
}

async function pexels(q) {
  const key = process.env.PEXELS_API_KEY;
  if (!key) return [];
  try {
    const j = await getJSON('https://api.pexels.com/v1/search?query='+encodeURIComponent(q)+'&per_page=12&orientation=landscape', { headers:{ Authorization:key } });
    return (j.photos||[]).map(p => ({
      source:'pexels', query:q, title:p.alt||q, creator:p.photographer, license:'Pexels License',
      license_url:'https://www.pexels.com/license/', attribution:`Photo by ${p.photographer} on Pexels`,
      page_url:p.url, image_url:p.src.large2x||p.src.large, thumb:p.src.medium,
      width:p.width, height:p.height,
      credit:`Фото: ${p.photographer} / Pexels`,
    }));
  } catch (e) { console.warn('Pexels:', e.message); return []; }
}

function pickUnique(items, seen, limit=10) {
  const out=[];
  for (const it of items) {
    const k = (it.page_url||it.image_url||'').split('?')[0];
    if (seen.has(k)) continue;
    seen.add(k); out.push(it);
    if (out.length>=limit) break;
  }
  return out;
}

const results=[]; const seen=new Set();
for (const q of queries) {
  if (!q) continue;
  try {
    const items = pickUnique([...(await openverse(q, 12)), ...(await pexels(q))], seen, 8);
    results.push(...items);
    console.log(`${q}: ${items.length}`);
  } catch (e) { console.warn(`${q}: ${e.message}`); }
  await sleep(300);
}

// Скачиваем превью-версии локально (только для предпросмотра; финальные — original/image_url)
fs.mkdirSync(outDir, { recursive: true });
const manifest = results.map((r,i)=>({ id: `${r.source}-${i+1}`, ...r }));
for (const [i, m] of manifest.entries()) {
  const ext = '.jpg';
  const src = m.thumb || m.image_url;
  try {
    const resp = await fetch(src, { headers:{ 'User-Agent': UA } });
    if (!resp.ok) continue;
    const buf = Buffer.from(await resp.arrayBuffer());
    const name = `${String(i+1).padStart(2,'0')}-${m.source}${ext}`;
    fs.writeFileSync(path.join(outDir, name), buf);
    m.local_thumb = path.join(outDir, name);
  } catch (e) { console.warn('download', e.message); }
}
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(`Итого: ${manifest.length} фото → ${outDir}`);
