import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, copyFile, symlink, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = 'https://altema.jp/gundamuce';
const msUrl = `${base}/msrea/4`;
const pilotUrl = `${base}/chararea/4`;
const jina = url => `https://r.jina.ai/${url}`;
const detail = (kind, id) => `${base}/${kind === 'ms' ? 'ms' : 'chara'}/${id}`;
const link = (kind, id, name) => `[${name}](${detail(kind, id)})`;
const ok = body => ({ status: 200, body });
const denied = status => ({ status, body: 'Access denied' });
const portrait = (id, ext = 'jpg') => `https://img.altema.jp/gundamuce/chara/icon/${id}.${ext}`;
// Synthetic PNG header sufficient for the same dimensions reader used by the updater.
function image(width, height) {
  const bytes = Buffer.alloc(540);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}
const artwork = (width, height) => ({ status: 200, image: image(width, height).toString('base64') });

// Deliberately synthetic rows, reflecting the public list-page structure,
// not a copy of the unavailable failed Jina response.
const msMarkdown = [
  '# URの機体一覧',
  `[MS一覧](${base}/msrea/4)`,
  '目次',
  '- [▼MS検索](#search)',
  '- [▼MS一覧](#list)',
  '## MS検索',
  `| ${link('ms', 8000, '検索用機体')} | 黄 | 重装 | 10点 |`,
  '## MS一覧',
  '| MS | 属性 | タイプ | 評価点 |',
  '| --- | --- | --- | --- |',
  // A missing rating must not borrow the next card's rating.
  `| ${link('ms', 8001, '未評価機体')} | 赤 | 支援 | |`,
  // The name contains a conflicting attribute, role and apparent score.
  `| ![icon](https://img.altema.jp/a.jpg) ${link('ms', 8002, '赤強襲試験機9点')} | [青](${base}/mszokusei/2) | [砲撃](${base}/mstype/4) | 9.5点 |`,
  `${link('ms', 8003, '試験機B')} | 緑 | 狙撃 | 7点`,
  // Subsequent peer section is not part of the list.
  '## 関連情報',
  `| ${link('ms', 8004, '関連記事')} | 紫 | 白兵 | 6点 |`
].join('\r\n');

const pilotMarkdown = [
  '# URキャラ(パイロット)一覧',
  '目次',
  '- [▼キャラ検索](#search)',
  '- [▼キャラ一覧](#list)',
  '## キャラ検索',
  `| ${link('pilot', 9000, '検索用キャラ')} | 10点 |`,
  '## キャラ一覧 ##',
  '| キャラ | 評価点 |',
  '| --- | --- |',
  `| ${link('pilot', 9001, '未評価キャラ')} | |`,
  `| ${link('pilot', 9002, '試験キャラ(C0001)')} | 9.0点 |`,
  `${link('pilot', 9003, '試験キャラ(C0002)')} | 6.5点`,
  '## 関連情報',
  `| ${link('pilot', 9004, '関連記事')} | 10点 |`
].join('\n');

const msHtml = '<html><table><tr><td><a href="/gundamuce/ms/8002">試験機A</a></td><td>青</td><td>砲撃</td><td>9.5点</td></tr><tr><td><a href="/gundamuce/ms/8003">試験機B</a></td><td>緑</td><td>狙撃</td><td>7点</td></tr></table></html>';
const pilotHtml = '<html><table><tr><td><a href="/gundamuce/chara/9002">試験キャラ(C0001)</a></td><td>9.0点</td></tr><tr><td><a href="/gundamuce/chara/9003">試験キャラ(C0002)</a></td><td>6.5点</td></tr></table></html>';

const seedItems = [['ms', 8002], ['ms', 8003], ['pilot', 9002], ['pilot', 9003]].map(([kind, id]) => ({
  id: `keep-${kind}-${id}`,
  kind,
  name: 'Previously mapped name',
  sourceUrl: detail(kind, id),
  icon: `icons/altema/${kind}-${id}.jpg`,
  remoteIcon: `https://img.altema.jp/old-${id}.jpg`,
  rating: '1'
}));
const shiroUrl = detail('pilot', 351);
seedItems.push({
  id: 'keep-pilot-351', kind: 'pilot', name: 'Shiro Amada (C0440)',
  sourceUrl: shiroUrl, icon: 'icons/altema/pilot-351.jpg'
});
const seedCatalog = JSON.stringify({ items: seedItems }, null, 2) + '\n';

// Run the real CLI in a disposable copy. Every HTTP request is intercepted;
// the test cannot contact Altema, Jina or the icon host.
async function run(t, responses, { original = seedCatalog, env = {}, cachedWide = [] } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'altema-catalog-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'tools'));
  await mkdir(path.join(dir, 'data'));
  await mkdir(path.join(dir, 'icons', 'altema'), { recursive: true });
  await copyFile(path.join(root, 'tools', 'update-altema-catalog.mjs'), path.join(dir, 'tools', 'update-altema-catalog.mjs'));
  await symlink(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  if (original !== null) await writeFile(path.join(dir, 'data', 'catalog.json'), original);
  for (const item of seedItems) {
    await writeFile(path.join(dir, item.icon),
      item.kind === 'pilot' ? image(cachedWide.includes(item.id) ? 480 : 200, 200) : 'existing icon');
  }
  await writeFile(path.join(dir, 'mock-fetch.mjs'), `
    const responses = ${JSON.stringify(responses)};
    globalThis.fetch = async url => {
      const response = responses[String(url)];
      if (!response) throw new Error('Unexpected fetch: ' + url);
      return response.image
        ? new Response(Buffer.from(response.image, 'base64'), { status: response.status, headers: { 'content-type': 'image/png' } })
        : new Response(response.body, { status: response.status });
    };
  `);
  const result = spawnSync(process.execPath, ['--import', './mock-fetch.mjs', 'tools/update-altema-catalog.mjs'], {
    cwd: dir, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, ALTEMA_WAIT_MS: '0', ALTEMA_MAX_ITEMS: '1000', ALTEMA_REFRESH_ICONS: '0',
      ALTEMA_MIN_EXISTING_PARSE_RATIO: '0.8', ...env }
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stderr, /Unexpected fetch/);
  const catalog = await readFile(path.join(dir, 'data', 'catalog.json'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return { ...result, catalog };
}

function expectSuccess(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /5 existing local icons reused, 0 icons downloaded/);
  const items = JSON.parse(result.catalog).items;
  assert.deepEqual(items.map(({ id, icon, sourceUrl }) => ({ id, icon, sourceUrl })),
    seedItems.map(({ id, icon, sourceUrl }) => ({ id, icon, sourceUrl })));
  return items;
}
function expectPreserved(result, original, message) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, message);
  assert.equal(result.catalog, original, 'old catalog bytes must stay identical');
}

test('MS Markdown: actual heading, row-specific rating/attribute/role, no unrelated rows; HTML pilots unchanged', async t => {
  const result = await run(t, { [msUrl]: denied(403), [jina(msUrl)]: ok(msMarkdown), [pilotUrl]: ok(pilotHtml) });
  const items = expectSuccess(result);
  assert.deepEqual(items.filter(x => x.kind === 'ms').map(({ name, attribute, role, rating }) => [name, attribute, role, rating]), [
    ['赤強襲試験機9点', '青', '砲撃', '9.5'],
    ['試験機B', '緑', '狙撃', '7']
  ]);
  assert.deepEqual(items.filter(x => x.kind === 'pilot' && x.sourceUrl !== shiroUrl).map(x => x.rating), ['9.0', '6.5']);
});

test('pilot Markdown: actual heading, distinct card suffixes and scores, no unrelated or unrated rows; HTML MS unchanged', async t => {
  const result = await run(t, { [msUrl]: ok(msHtml), [pilotUrl]: denied(403), [jina(pilotUrl)]: ok(pilotMarkdown) });
  const items = expectSuccess(result);
  assert.deepEqual(items.filter(x => x.kind === 'pilot' && x.sourceUrl !== shiroUrl).map(({ name, attribute, role, rating }) => [name, attribute, role, rating]), [
    ['試験キャラ(C0001)', '', '', '9.0'],
    ['試験キャラ(C0002)', '', '', '6.5']
  ]);
  assert.deepEqual(items.filter(x => x.kind === 'ms').map(({ name, attribute, role, rating }) => [name, attribute, role, rating]), [
    ['試験機A', '青', '砲撃', '9.5'],
    ['試験機B', '緑', '狙撃', '7']
  ]);
});

test('both existing fallback responses can complete a refresh using synthetic tables', async t => {
  const result = await run(t, {
    [msUrl]: denied(403), [jina(msUrl)]: ok(msMarkdown),
    [pilotUrl]: denied(403), [jina(pilotUrl)]: ok(pilotMarkdown)
  });
  const items = expectSuccess(result);
  assert.deepEqual(items.map(x => x.rating), ['9.5', '7', '9.0', '6.5', '8.0']);
});

test('only rated rows in the selected section count, even without a contents entry', async t => {
  const section = msMarkdown.slice(msMarkdown.indexOf('## MS一覧'));
  const result = await run(t, { [msUrl]: denied(403), [jina(msUrl)]: ok(section), [pilotUrl]: ok(pilotHtml) });
  expectSuccess(result);
});

const realCatalog = await readFile(path.join(root, 'data', 'catalog.json'), 'utf8');

test('HTTP 403 + fallback HTTP 401: existing catalog is preserved byte-for-byte', async t => {
  const result = await run(t, { [msUrl]: denied(403), [jina(msUrl)]: denied(401) }, { original: realCatalog });
  expectPreserved(result, realCatalog, /Both direct Altema fetch and Jina Reader fallback failed.*HTTP 401/);
  assert.match(result.stderr, /Direct fetch failed.*HTTP 403/);
});

test('empty 200 direct and fallback responses fail as fetch errors', async t => {
  const result = await run(t, { [msUrl]: ok(' \r\n'), [jina(msUrl)]: ok('') }, { original: realCatalog });
  expectPreserved(result, realCatalog, /Both direct Altema fetch and Jina Reader fallback failed.*Empty response/);
  assert.match(result.stderr, /Direct fetch failed.*Empty response/);
});

test('HTTP 200 access-denied text fails as zero parsed rows and preserves catalog', async t => {
  const result = await run(t, { [msUrl]: denied(403), [jina(msUrl)]: ok('# Access Denied\nRequest blocked.') }, { original: realCatalog });
  expectPreserved(result, realCatalog, /Parsed no ms rows.*Refusing to overwrite the catalog/);
});

test('contents link alone is not a heading, even with data-like rows', async t => {
  const text = `- [▼MS一覧](#list)\n| ${link('ms', 8002, '試験機A')} | 青 | 砲撃 | 9.5点 |`;
  const result = await run(t, { [msUrl]: denied(403), [jina(msUrl)]: ok(text) });
  expectPreserved(result, seedCatalog, /Parsed no ms rows/);
});

test('nonzero partial parse still triggers original 80% completeness guard against real catalog', async t => {
  const result = await run(t, { [msUrl]: denied(403), [jina(msUrl)]: ok(msMarkdown) }, { original: realCatalog });
  const existingMs = JSON.parse(realCatalog).items.filter(item => item.kind === 'ms').length;
  expectPreserved(result, realCatalog, new RegExp(`Parsed only 2 ms rows, but the existing catalog contains ${existingMs}.*80% safety threshold`));
});

test('late pilot failure preserves previous catalog after successful MS parse and icon reuse', async t => {
  const result = await run(t, { [msUrl]: ok(msHtml), [pilotUrl]: denied(403), [jina(pilotUrl)]: ok('## キャラ一覧\nNo rows') });
  expectPreserved(result, seedCatalog, /Parsed no pilot rows/);
  assert.match(result.stdout, /Parsed 2 ms rows/);
});

test('empty parsed catalog cannot be written when the ratio is disabled or no prior catalog exists', async t => {
  for (const original of [seedCatalog, null]) {
    const result = await run(t, { [msUrl]: ok('# No data') }, {
      original, env: { ALTEMA_MIN_EXISTING_PARSE_RATIO: '0' }
    });
    expectPreserved(result, original, /Parsed no ms rows/);
  }
});

test('C0440 stays in a successful refresh, even with no upstream listing', async t => {
  const items = expectSuccess(await run(t, { [msUrl]: ok(msHtml), [pilotUrl]: ok(pilotHtml) }));
  const shiro = items.at(-1);
  assert.equal(shiro.name, 'シロー・アマダ(C0440)');
  assert.equal(shiro.rating, '8.0');
});

test('C0440 has one stable entry if Altema includes it with a different label', async t => {
  const included = pilotHtml.replace('</table>',
    '<tr><td><a href="/gundamuce/chara/351/?ref=list">別表記(C9999)</a></td><td>8.5点</td></tr></table>');
  const items = expectSuccess(await run(t, { [msUrl]: ok(msHtml), [pilotUrl]: ok(included) }));
  assert.equal(items.at(-1).name, 'シロー・アマダ(C0440)');
  assert.equal(items.at(-1).rating, '8.5');
});

test('C0440 does not mask a broken pilot feed', async t => {
  const result = await run(t, { [msUrl]: ok(msHtml), [pilotUrl]: ok('# No usable pilots') });
  expectPreserved(result, seedCatalog, /Parsed no pilot rows/);
});


test('pilot Markdown retains the exact square inline image, including its extension', async t => {
  const md = pilotMarkdown.replace(link('pilot', 9002, '試験キャラ(C0001)'),
    `[![Image: 試験キャラ](${portrait(9002, 'png')}) 試験キャラ(C0001)](${detail('pilot', 9002)})`);
  const result = await run(t, { [msUrl]: ok(msHtml), [pilotUrl]: denied(403), [jina(pilotUrl)]: ok(md),
    [portrait(9002, 'png')]: artwork(200, 200) }, { cachedWide: ['keep-pilot-9002'] });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const pilot = JSON.parse(result.catalog).items.find(x => x.id === 'keep-pilot-9002');
  assert.equal(pilot.remoteIcon, portrait(9002, 'png'));
  assert.notEqual(pilot.icon, 'icons/altema/pilot-9002.jpg');
  assert.match(pilot.icon, /[.]png$/);
});
test('rejects non-square downloads and never exposes a cached or remote banner as a pilot icon', async t => {
  const result = await run(t, { [msUrl]: ok(msHtml), [pilotUrl]: ok(pilotHtml), [portrait(9002)]: artwork(480, 245) },
    { cachedWide: ['keep-pilot-9002'] });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /expected a square pilot portrait/);
  const pilot = JSON.parse(result.catalog).items.find(x => x.id === 'keep-pilot-9002');
  assert.equal(pilot.icon, '');
  assert.equal(pilot.remoteIcon, '');
});
test('a mismatched inline portrait is ignored and the exact pilot gets its own icon', async t => {
  const html = pilotHtml.replace('試験キャラ(C0001)</a>', `<img src="${portrait(9003)}">試験キャラ(C0001)</a>`);
  const result = await run(t, { [msUrl]: ok(msHtml), [pilotUrl]: ok(html), [portrait(9002)]: artwork(200, 200) },
    { cachedWide: ['keep-pilot-9002'] });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.catalog).items.find(x => x.id === 'keep-pilot-9002').remoteIcon, portrait(9002));
});
test('Shiro exception uses his exact icon ID, not his article banner', async t => {
  const result = await run(t, { [msUrl]: ok(msHtml), [pilotUrl]: ok(pilotHtml), [portrait(351)]: artwork(200, 200) },
    { cachedWide: ['keep-pilot-351'] });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.catalog).items.find(x => x.id === 'keep-pilot-351').remoteIcon, portrait(351));
});
