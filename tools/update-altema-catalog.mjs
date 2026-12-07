import * as cheerio from 'cheerio';
import { imageSize } from 'image-size';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'icons', 'altema');
const dataDir = path.join(root, 'data');

const SOURCES = [
  { kind: 'ms', label: 'MS', url: 'https://altema.jp/gundamuce/msrea/4' },
  { kind: 'pilot', label: 'Pilots', url: 'https://altema.jp/gundamuce/chararea/4' }
];

// Altema lists this exact card outside the Builder’s UR pilot feed.
const SHIRO_C0440 = {
  kind: 'pilot',
  name: 'シロー・アマダ(C0440)',
  sourceUrl: 'https://altema.jp/gundamuce/chara/351',
  rating: '8.0'
};

const ATTRIBUTES = ['赤', '青', '緑', '黄', '紫'];
const ROLES = ['強襲', '重装', '汎用', '砲撃', '狙撃', '白兵', '支援'];

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const WAIT_MS = Number(process.env.ALTEMA_WAIT_MS || 120);
const MAX_ITEMS = Number(process.env.ALTEMA_MAX_ITEMS || 1000);
const REFRESH_ICONS = /^(1|true|yes)$/i.test(process.env.ALTEMA_REFRESH_ICONS || '');
const MIN_EXISTING_PARSE_RATIO = Number(process.env.ALTEMA_MIN_EXISTING_PARSE_RATIO || 0.8);

async function main() {
  await mkdir(outDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const previousCatalog = await readExistingCatalog();
  const previousItems = Array.isArray(previousCatalog?.items) ? previousCatalog.items : [];
  const previousBySourceUrl = new Map(
    previousItems
      .filter(item => item?.sourceUrl)
      .map(item => [normalizeSourceUrl(item.sourceUrl), item])
  );
  const previousCounts = countByKind(previousItems.filter(item => !isShiroC0440(item)));

  if (previousItems.length) {
    console.log(`Loaded existing catalog with ${previousItems.length} items; unchanged cards will reuse their current local icons.`);
  } else {
    console.log('No existing catalog found; performing initial full icon download.');
  }
  if (REFRESH_ICONS) console.log('ALTEMA_REFRESH_ICONS is enabled; all icons will be downloaded again.');

  const items = [];
  let reusedIcons = 0;
  let downloadedIcons = 0;
  let newCards = 0;
  let missingIcons = 0;

  for (const source of SOURCES) {
    console.log(`Fetching ${source.kind}: ${source.url}`);
    const { text, via } = await fetchSourceText(source.url);
    console.log(`Fetched ${source.kind} via ${via}; ${text.length.toLocaleString()} chars`);

    const parsed = parseListPage(text, source.kind, source.url).slice(0, MAX_ITEMS);
    console.log(`Parsed ${parsed.length} ${source.kind} rows`);
    const feedItems = parsed.filter(item => !isShiroC0440(item));
    assertParseLooksComplete(source.kind, feedItems.length, previousCounts[source.kind] || 0);

    if (source.kind === 'pilot') {
      const listed = parsed.find(isShiroC0440);
      feedItems.push({ ...SHIRO_C0440, ...listed, name: SHIRO_C0440.name, sourceUrl: SHIRO_C0440.sourceUrl });
    }

    for (const item of feedItems) {
      const sourceKey = normalizeSourceUrl(item.sourceUrl);
      const previous = previousBySourceUrl.get(sourceKey);
      const pilot = item.kind === 'pilot';
      const iconUrl = pilot
        ? pilotPortraitUrl(item.sourceUrl, item.remoteIcon)
        : item.remoteIcon || previous?.remoteIcon || deriveAltemaImageUrl(item.sourceUrl, item.kind);
      const reusable = previous?.icon && await localIconExists(previous.icon, item.kind);
      let localIcon = '';
      let validatedRemote = '';

      if (!previous) newCards += 1;

      if (!REFRESH_ICONS && reusable) {
        localIcon = previous.icon;
        reusedIcons += 1;
      } else if (iconUrl) {
        if (previous) missingIcons += 1;
        try {
          localIcon = await downloadIcon(iconUrl, item.kind, item.name, item.sourceUrl);
          validatedRemote = iconUrl;
          downloadedIcons += 1;
        } catch (error) {
          console.warn(`Could not download icon for ${item.name}: ${error.message}`);
        }
        await sleep(WAIT_MS);
      }

      items.push({
        id: previous?.id || `altema-${item.kind}-${hash(`${item.kind}:${item.name}:${item.sourceUrl}`).slice(0, 10)}`,
        kind: item.kind,
        name: item.name,
        icon: pilot ? localIcon || (reusable ? previous.icon : '')
          : localIcon || previous?.icon || iconUrl || '',
        remoteIcon: pilot ? validatedRemote || (reusable ? previous.remoteIcon || '' : '')
          : iconUrl || previous?.remoteIcon || '',
        sourceUrl: item.sourceUrl,
        attribute: item.attribute || '',
        role: item.role || '',
        rating: item.rating || ''
      });
    }
  }

  const result = {
    generatedAt: new Date().toISOString(),
    sources: SOURCES.map(s => s.url),
    note: 'Generated incrementally from Altema list pages. Existing local icons are reused; only new cards or missing icons are downloaded unless ALTEMA_REFRESH_ICONS=1.',
    items: uniqueItems(items)
  };

  await writeFile(path.join(dataDir, 'catalog.json'), JSON.stringify(result, null, 2), 'utf8');
  console.log(`Incremental scrape summary: ${newCards} new cards, ${reusedIcons} existing local icons reused, ${downloadedIcons} icons downloaded${missingIcons ? ` (${missingIcons} were missing for existing cards)` : ''}.`);
  console.log(`Wrote data/catalog.json with ${result.items.length} items.`);
}

async function readExistingCatalog() {
  const catalogPath = path.join(dataDir, 'catalog.json');
  try {
    return JSON.parse(await readFile(catalogPath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    console.warn(`Could not read existing data/catalog.json; falling back to a full scrape: ${error.message}`);
    return null;
  }
}

function countByKind(items) {
  return items.reduce((counts, item) => {
    if (item?.kind === 'ms' || item?.kind === 'pilot') counts[item.kind] += 1;
    return counts;
  }, { ms: 0, pilot: 0 });
}

function assertParseLooksComplete(kind, parsedCount, previousCount) {
  if (!parsedCount) {
    throw new Error(
      `Parsed no ${kind} rows. Refusing to overwrite the catalog: the source response may be denied, empty, or have an unsupported layout.`
    );
  }
  if (!previousCount || !Number.isFinite(MIN_EXISTING_PARSE_RATIO) || MIN_EXISTING_PARSE_RATIO <= 0) return;
  const minimum = Math.floor(previousCount * MIN_EXISTING_PARSE_RATIO);
  if (parsedCount < minimum) {
    throw new Error(
      `Parsed only ${parsedCount} ${kind} rows, but the existing catalog contains ${previousCount}. ` +
      `Refusing to overwrite the catalog because this is below the ${(MIN_EXISTING_PARSE_RATIO * 100).toFixed(0)}% safety threshold. ` +
      'The Altema page structure may have changed.'
    );
  }
}

function normalizeSourceUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    parsed.hash = '';
    parsed.search = '';
    return parsed.href.replace(/\/$/, '');
  } catch {
    return String(url || '').replace(/[?#].*$/, '').replace(/\/$/, '');
  }
}

function isShiroC0440(item) {
  return item?.kind === 'pilot' && normalizeSourceUrl(item.sourceUrl) === SHIRO_C0440.sourceUrl;
}

async function localIconExists(icon, kind) {
  const value = String(icon || '');
  if (!value.startsWith('icons/altema/')) return false;
  const candidate = path.resolve(root, value);
  if (!candidate.startsWith(`${outDir}${path.sep}`)) return false;
  try {
    if (kind === 'pilot') return isPilotPortrait(await readFile(candidate));
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}

function parseListPage(text, kind, baseUrl) {
  // Direct Altema fetch returns HTML. Jina Reader fallback returns Markdown/plain text.
  if (/<\s*(html|table|tr|td|a)\b/i.test(text)) {
    const htmlItems = parseHtmlListPage(text, kind, baseUrl);
    if (htmlItems.length) return htmlItems;
  }
  return parseMarkdownListPage(text, kind, baseUrl);
}

function parseHtmlListPage(html, kind, baseUrl) {
  const $ = cheerio.load(html);
  const rows = $('tr').toArray();
  const items = [];

  for (const row of rows) {
    const $row = $(row);
    const rowText = clean($row.text());
    if (!/\d+(?:\.\d+)?\s*点/.test(rowText)) continue;

    const pathPart = kind === 'ms' ? '/gundamuce/ms/' : '/gundamuce/chara/';
    const $link = $row.find(`a[href*="${pathPart}"]`).first();
    if (!$link.length) continue;

    const name = clean($link.text() || $link.attr('title') || $link.find('img').attr('alt') || '');
    if (!isRealItemName(name)) continue;

    const sourceUrl = absolutize($link.attr('href'), baseUrl);
    const $img = $row.find('img').first();
    const rowImage = imageSrc($img, baseUrl);
    const remoteIcon = kind === 'pilot' ? pilotPortraitUrl(sourceUrl, rowImage) : rowImage || deriveAltemaImageUrl(sourceUrl, kind);
    const cells = $row.find('td,th').toArray().map(cell => clean($(cell).text()));
    const rating = (rowText.match(/(\d+(?:\.\d+)?)\s*点/) || [])[1] || '';

    items.push({
      kind,
      name,
      sourceUrl,
      remoteIcon,
      attribute: kind === 'ms' ? findFirst(cells, ATTRIBUTES) : '',
      role: kind === 'ms' ? findFirst(cells, ROLES) : '',
      rating
    });
  }

  return uniqueItems(items);
}

function parseMarkdownListPage(markdown, kind, baseUrl) {
  const sectionTitle = kind === 'ms' ? 'MS一覧' : 'キャラ一覧';
  const section = extractSection(markdown, sectionTitle);
  const hrefPart = kind === 'ms' ? '/gundamuce/ms/' : '/gundamuce/chara/';
  const linkRe = /\[([^\]\n]+?)\]\((https?:\/\/[^)\s]+)\)/g;
  const items = [];

  // Each list entry is a Markdown table row. Never borrow a rating or other
  // fields from the next row; an incomplete row must stay incomplete.
  for (const line of section.split(/\r?\n/)) {
    const cells = line.split(/(?<!\\)\|/).map(cell => cell.trim());
    if (cells[0] === '') cells.shift();
    if (cells.at(-1) === '') cells.pop();
    if (cells.length !== (kind === 'ms' ? 4 : 2)) continue;

    const rating = (cells.at(-1).match(/^(\d+(?:\.\d+)?)\s*点$/) || [])[1] || '';
    if (!rating) continue;

    // The name cell can contain an inline image before the detail link.
    const inlineImageRe = /!\[[^\]\n]*\]\(([^)\n]*)\)/g;
    const rowImages = [...cells[0].matchAll(inlineImageRe)].map(image => image[1]);
    const nameCell = cells[0].replace(inlineImageRe, '');
    for (const match of nameCell.matchAll(linkRe)) {
      const name = clean(decodeMarkdown(match[1]));
      const href = absolutize(match[2], baseUrl);
      if (!href.includes(hrefPart) || !isRealItemName(name)) continue;

      // MS attributes and roles come from their own cells, not name/URL text.
      const cellText = cell => clean(decodeMarkdown(cell.replace(linkRe, '$1')));
      items.push({
        kind,
        name,
        sourceUrl: href,
        remoteIcon: kind === 'pilot'
          ? pilotPortraitUrl(href, rowImages.find(src => isMatchingPilotPortrait(href, src)))
          : deriveAltemaImageUrl(href, kind),
        attribute: kind === 'ms' ? findFirst([cellText(cells[1])], ATTRIBUTES) : '',
        role: kind === 'ms' ? findFirst([cellText(cells[2])], ROLES) : '',
        rating
      });
      break;
    }
  }

  return uniqueItems(items);
}

function extractSection(text, title) {
  // Navigation links and TOC entries contain the same text as the heading.
  // Select only the actual Markdown heading, ending at its next peer/parent.
  let start;
  let level;
  for (const match of text.matchAll(/^ {0,3}(#{1,6})[ \t]+([^\r\n]+)$/gm)) {
    if (start !== undefined) {
      if (match[1].length <= level) return text.slice(start, match.index);
    } else if (match[2].replace(/[ \t]+#+[ \t]*$/, '').trim() === title) {
      start = match.index + match[0].length;
      level = match[1].length;
    }
  }
  return start === undefined ? '' : text.slice(start);
}

function pilotDetailId(url) {
  try {
    const detail = new URL(url);
    return detail.origin === 'https://altema.jp'
      ? detail.pathname.match(/^\/gundamuce\/chara\/(\d+)\/?$/)?.[1] || ''
      : '';
  } catch { return ''; }
}

function isMatchingPilotPortrait(sourceUrl, imageUrl) {
  const id = pilotDetailId(sourceUrl);
  if (!id || !imageUrl) return false;
  try {
    const img = new URL(imageUrl, sourceUrl);
    return img.origin === 'https://img.altema.jp' &&
      img.pathname.match(/^\/gundamuce\/chara\/icon\/(\d+)\.(?:jpe?g|png|webp|avif)$/i)?.[1] === id;
  } catch { return false; }
}

function pilotPortraitUrl(sourceUrl, candidate) {
  if (isMatchingPilotPortrait(sourceUrl, candidate)) return new URL(candidate, sourceUrl).href;
  const id = pilotDetailId(sourceUrl);
  return id ? `https://img.altema.jp/gundamuce/chara/icon/${id}.jpg` : '';
}

function deriveAltemaImageUrl(url, kind) {
  if (kind === 'pilot') return pilotPortraitUrl(url);
  const m = String(url || '').match(/\/gundamuce\/ms\/(\d+)/);
  return m ? `https://img.altema.jp/gundamuce/mobile_suit/banner/${m[1]}.jpg` : '';
}

function isPilotPortrait(bytes) {
  try {
    const { type, width, height } = imageSize(bytes);
    return ['jpg', 'png', 'webp', 'avif'].includes(type)
      && width === height && width >= 64;
  } catch { return false; }
}

function imageSrc($img, baseUrl) {
  if (!$img || !$img.length) return '';
  const src =
    $img.attr('data-src') ||
    $img.attr('data-original') ||
    $img.attr('data-lazy-src') ||
    $img.attr('src') ||
    '';
  return src ? absolutize(src, baseUrl) : '';
}

async function fetchSourceText(url) {
  try {
    return { text: await fetchTextDirect(url), via: 'direct Altema HTML' };
  } catch (error) {
    console.warn(`Direct fetch failed for ${url}: ${error.message}`);
  }

  const jinaUrl = `https://r.jina.ai/${url}`;
  try {
    return { text: await fetchTextDirect(jinaUrl), via: 'Jina Reader Markdown fallback' };
  } catch (error) {
    throw new Error(`Both direct Altema fetch and Jina Reader fallback failed for ${url}. Last error: ${error.message}`);
  }
}

async function fetchTextDirect(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: {
      'user-agent': BROWSER_UA,
      'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,text/markdown,*/*;q=0.8',
      'accept-language': 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7',
      'cache-control': 'no-cache',
      'pragma': 'no-cache',
      'referer': 'https://altema.jp/gundamuce/'
    }
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  const text = await response.text();
  if (!text.trim()) throw new Error(`Empty response for ${url}`);
  return text;
}

async function downloadIcon(url, kind, name, sourceUrl = 'https://altema.jp/gundamuce/') {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: {
      'user-agent': BROWSER_UA,
      'accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      'accept-language': 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7',
      'referer': sourceUrl || 'https://altema.jp/gundamuce/'
    }
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const contentType = response.headers.get('content-type') || '';
  if (!/^image\//i.test(contentType)) throw new Error(`not an image: ${contentType || 'unknown content-type'}`);

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength < 500) throw new Error('image response too small');
  if (kind === 'pilot' && !isPilotPortrait(buffer)) throw new Error('expected a square pilot portrait');

  const urlPath = new URL(url).pathname;
  let ext = path.extname(urlPath).toLowerCase();
  if (!ext || ext.length > 6) {
    ext = contentType.includes('png') ? '.png' : contentType.includes('webp') ? '.webp' : contentType.includes('gif') ? '.gif' : '.jpg';
  }
  const filename = `${kind}-${slug(name)}-${hash(url).slice(0, 8)}${ext}`;
  const filepath = path.join(outDir, filename);
  await writeFile(filepath, buffer);
  return `icons/altema/${filename}`;
}

function isRealItemName(name) {
  if (!name) return false;
  if (name.length < 2) return false;
  if (/一覧|検索|ランキング|シミュ|トップ|もっと見る|Image:/i.test(name)) return false;
  return true;
}

function decodeMarkdown(text) {
  return String(text || '')
    .replace(/\\([\\`*_{}\[\]()#+\-.!|>])/g, '$1')
    .replace(/^Image:\s*/i, '');
}

function clean(text) { return String(text || '').replace(/\s+/g, ' ').trim(); }
function findFirst(cells, values) { return values.find(v => cells.some(c => String(c).includes(v))) || ''; }
function absolutize(url, base) { try { return new URL(url, base).href; } catch { return url || ''; } }
function hash(text) { return createHash('sha1').update(String(text)).digest('hex'); }
function slug(text) {
  return clean(text)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'unit';
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function uniqueItems(items) {
  const seen = new Set();
  return items.filter(item => {
    const key = `${item.kind}:${item.name}:${item.sourceUrl || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
