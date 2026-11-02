'use strict';

/**
 * v1.3.0 回归：散件按件数计价
 *
 * 这条链条上有三个地方会错，而且都错得很安静：
 *   1. 随包配方漏套装 → 有些套装还会走联网兜底
 *   2. 非武器套装（战甲 / 守护 / 空战 / 着陆艇）的 need 不是 1 → 分类判断错了
 *   3. 合计忘了乘件数 → 双持武器成本腰斩，「买散件更便宜」的结论直接反了
 *
 * 全程离线：node scripts/test-parts-qty.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { Catalog } = require('../src/core/sources/catalog');
const { buildCompare, summarize } = require('../src/core/domain/parts');

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
}

const ROOT = path.join(__dirname, '..');
const RECIPES = path.join(ROOT, 'assets', 'set-recipes.json');
const SEED = path.join(ROOT, 'assets', 'catalog.seed.json');

if (!fs.existsSync(RECIPES)) {
  console.error('✗ 缺少 assets/set-recipes.json，请先跑 node scripts/build-set-recipes.js');
  process.exit(1);
}

const recipes = JSON.parse(fs.readFileSync(RECIPES, 'utf8'));
const seed = JSON.parse(fs.readFileSync(SEED, 'utf8'));
const bySlug = new Map(seed.items.map((i) => [i.slug, i]));
const setSlugs = seed.items.filter((i) => /_set$/.test(i.slug)).map((i) => i.slug);

// ---------- 1. 覆盖率 ----------
check('配方结构版本为 1', recipes.schema === 1);
const missing = setSlugs.filter((s) => !recipes.sets[s]);
check(`清单里 ${setSlugs.length} 个套装全部有配方`, missing.length === 0, missing.slice(0, 5).join(','));

let badNeed = [];
let missingPart = [];
let partCount = 0;
for (const [setSlug, rec] of Object.entries(recipes.sets)) {
  for (const p of rec.parts || []) {
    partCount += 1;
    if (!Number.isInteger(p.need) || p.need < 1) badNeed.push(`${setSlug}→${p.slug}=${p.need}`);
    if (!bySlug.has(p.slug)) missingPart.push(`${setSlug}→${p.slug}`);
  }
}
check('每个 need 都是 ≥1 的整数', badNeed.length === 0, badNeed.slice(0, 5).join(','));
check('每个部件都在物品清单里', missingPart.length === 0, missingPart.slice(0, 5).join(','));
check('配方库不是空的', partCount > 400, `parts=${partCount}`);

// ---------- 2. 只有武器需要乘算 ----------
const nonWeaponViolations = [];
for (const [setSlug, rec] of Object.entries(recipes.sets)) {
  const item = bySlug.get(setSlug);
  const tags = (item && item.tags) || [];
  if (tags.includes('weapon')) continue;
  for (const p of rec.parts || []) {
    if (p.need !== 1) nonWeaponViolations.push(`${setSlug}→${p.slug}=${p.need}`);
  }
}
check('战甲 / 守护 / 空战 / 着陆艇的部件需求恒为 1', nonWeaponViolations.length === 0, nonWeaponViolations.slice(0, 5).join(','));

const needMore = [];
for (const [setSlug, rec] of Object.entries(recipes.sets)) {
  for (const p of rec.parts || []) if (p.need > 1) needMore.push(`${setSlug}→${p.slug}x${p.need}`);
}
check('确实存在需要 ×2 的武器部件', needMore.length > 0, `count=${needMore.length}`);

// ---------- 3. 4 个「2 把基础武器合成」的套装 ----------
const DERIVED = {
  akbronco_prime_set: 'bronco_prime_set',
  aklex_prime_set: 'lex_prime_set',
  akmagnus_prime_set: 'magnus_prime_set',
  akvasto_prime_set: 'vasto_prime_set',
};
for (const [setSlug, baseSet] of Object.entries(DERIVED)) {
  const rec = recipes.sets[setSlug];
  check(`${setSlug} 存在`, !!rec);
  if (!rec) continue;
  const ex = (rec.extra || [])[0];
  check(`${setSlug} 推导出基础套装 ${baseSet}`, ex && ex.setSlug === baseSet, ex ? ex.setSlug : 'none');
  check(`${setSlug} 基础套装需要 2 个`, ex && ex.need === 2);
}

// 其余带 _link 的套装不该被误判
const LINK_SETS = ['akbolto_prime_set', 'akjagara_prime_set', 'aksomati_prime_set', 'akstiletto_prime_set', 'akarius_prime_set', 'afuris_prime_set', 'twin_vipers_wraith_set'];
const falsePositives = LINK_SETS.filter((s) => recipes.sets[s] && (recipes.sets[s].extra || []).length);
check('其余 7 个 link 套装没被误判成基础武器合成', falsePositives.length === 0, falsePositives.join(','));

// ---------- 4. 运行时零请求 ----------
(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfm-recipes-'));
  let requests = 0;
  const catalog = new Catalog({
    client: { request: async () => { requests += 1; throw new Error('不该发请求'); } },
    logger: { info() {}, warn() {}, debug() {} },
    dataDir,
  });

  check('配方库标记为随包可用', catalog.snapshotMeta().recipes.shipped === true);

  const akbolto = catalog.recipeFor('akbolto_prime_set');
  check('recipeFor 命中 akbolto', !!akbolto && akbolto.parts.length === 4);
  check('recipeFor 未命中返回 null', catalog.recipeFor('not_a_real_set') === null);

  const needs = await catalog.ensurePartNeeds(akbolto.parts.map((p) => p.slug));
  check('ensurePartNeeds 命中随包文件时零请求', requests === 0, `requests=${requests}`);
  check('akbolto 枪管 need=2', needs.akbolto_prime_barrel === 2, `need=${needs.akbolto_prime_barrel}`);
  check('akbolto link need=1', needs.akbolto_prime_link === 1);
  check('未收录的部件按 1 兜底', (await catalog.ensurePartNeeds(['totally_unknown_part'])).totally_unknown_part === 1);

  // ---------- 5. 乘算 ----------
  const order = (price) => Array.from({ length: 4 }, (_, i) => ({
    id: `o${i}-${price}`,
    type: 'sell',
    platinum: price,
    quantity: 2,
    visible: true,
    user: { ingameName: `P${i}`, status: 'ingame', locale: 'en' },
    updatedAt: '2026-01-01T00:00:00Z',
  }));
  const parts = [
    { slug: 'akbolto_prime_barrel', need: 2 },
    { slug: 'akbolto_prime_receiver', need: 2 },
    { slug: 'akbolto_prime_link', need: 1 },
    { slug: 'akbolto_prime_blueprint', need: 1 },
  ];
  const ordersBySlug = {};
  for (const p of parts) ordersBySlug[p.slug] = order(10);
  const rows = buildCompare(parts, ordersBySlug, { buyerFilter: 'all', needs: {} });
  check('每行 bestPrice = 10', rows.every((r) => r.bestPrice === 10));
  check('枪管 lineTotal = 20', rows[0].lineTotal === 20, `lineTotal=${rows[0].lineTotal}`);
  check('link lineTotal = 10', rows[2].lineTotal === 10);

  const totals = summarize(rows, 100);
  check('散件合计按件数乘算 = 60', totals.partsSum === 60, `partsSum=${totals.partsSum}`);
  check('单价直接相加 = 40（对照用）', totals.rawSum === 40, `rawSum=${totals.rawSum}`);
  check('标记出「已乘算」', totals.multiplied === true);
  check('与整套价的差额 = -40', totals.diff === -40, `diff=${totals.diff}`);

  // 战甲：每件 ×1，合计就是单价相加（与旧版一致）
  const wfParts = [
    { slug: 'mag_prime_blueprint', need: 1 },
    { slug: 'mag_prime_chassis_blueprint', need: 1 },
  ];
  const wfOrders = { mag_prime_blueprint: order(30), mag_prime_chassis_blueprint: order(20) };
  const wfTotals = summarize(buildCompare(wfParts, wfOrders, { buyerFilter: 'all' }), 100);
  check('战甲合计 = 50（每件 ×1）', wfTotals.partsSum === 50, `partsSum=${wfTotals.partsSum}`);
  check('战甲不标记 multiplied', wfTotals.multiplied === false);

  // ---------- 6. 装配层串起来：itemDetail / partsCompare 真的用上配方 ----------
  {
    const { App } = require('../src/core/app');
    requests = 0; // 上一段故意查了个不存在的部件，计数要归零再算这一段
    const fetchedSlugs = [];
    const GLOBAL_STUB = { platform: 'pc', crossplay: true, language: 'zh-hans' };
    const app = Object.create(App.prototype);
    app.logger = { info() {}, warn() {}, debug() {} };
    app.catalog = catalog;
    app.config = { get: () => ({ global: GLOBAL_STUB, network: { statsCacheSec: 300 } }) };
    app.marketSource = {
      fetchOrders: async (slug) => {
        fetchedSlugs.push(slug);
        return order(slug === 'lex_prime_set' ? 200 : 10);
      },
    };

    const detail = await app.itemDetail('akbolto_prime_set');
    check('itemDetail 走随包配方（不发请求）', detail.fromRecipe === true && requests === 0, `requests=${requests}`);
    check('itemDetail 散件带 need', detail.parts.length === 4 && detail.parts.every((p) => p.need >= 1));
    check('itemDetail 枪管 need=2', (detail.parts.find((p) => p.slug === 'akbolto_prime_barrel') || {}).need === 2);

    const cmp = await app.partsCompare('akbolto_prime_set', { setPrice: 100 });
    check('partsCompare 四件都取到价', cmp.parts.length === 4 && cmp.parts.every((r) => r.bestPrice === 10));
    check('partsCompare 合计乘算 = 60', cmp.totals.partsSum === 60, `partsSum=${cmp.totals.partsSum}`);

    // Aklex：多一行「基础套装 ×2」，且价格按 2 倍算
    fetchedSlugs.length = 0;
    const aklex = await app.partsCompare('aklex_prime_set', { setPrice: 500 });
    const baseRow = aklex.parts.find((r) => r.isBaseSet);
    check('Aklex 出现基础套装行', !!baseRow && baseRow.slug === 'lex_prime_set', baseRow ? baseRow.slug : 'none');
    check('Aklex 基础套装 need=2', baseRow && baseRow.need === 2);
    check('Aklex 基础套装小计 = 400', baseRow && baseRow.lineTotal === 400, baseRow ? baseRow.lineTotal : 'none');
    check('Aklex 合计 = 400 + 10 + 10', aklex.totals.partsSum === 420, `partsSum=${aklex.totals.partsSum}`);
    check('Aklex 取价包含基础套装', fetchedSlugs.includes('lex_prime_set'), fetchedSlugs.join(','));
  }

  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})();
