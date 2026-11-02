'use strict';

/**
 * 生成随包套装配方 assets/set-recipes.json
 *
 * 为什么要这个文件：
 *   官方 /v2/items 列表和 /v2/items/{套装} 详情都**不返回**每个部件的需求件数，
 *   只有 /v2/items/{部件} 详情里的 quantityInSet 才有。散件计价必须按件数乘算
 *   （例如 Akbolto Prime 要 2 个枪管），否则会把成本严重低估。
 *   每次打开散件窗口现查要 3–5 个请求，所以改成发布前一次性抓全、随包携带。
 *
 *   node scripts/build-set-recipes.js          # 抓取并生成（约 5–8 分钟，可中断续跑）
 *   node scripts/build-set-recipes.js --check  # 不联网，只校验现有文件的覆盖率
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SEED = path.join(ROOT, 'assets', 'catalog.seed.json');
const OUT = path.join(ROOT, 'assets', 'set-recipes.json');
const PROGRESS = path.join(ROOT, '_tmp', 'set-recipes.progress.json');
const SCHEMA_VERSION = 1;
const BASE = 'https://api.warframe.market';
const UA = 'WFM-Monitor/1.0 (personal price watcher; contact: local)';
const GAP_MS = 350; // 官方上限 3 req/s，留余量

/** 这 4 个套装由「2 把基础武器」合成，WFM 不建模，靠命名规则推导（见 deriveExtra） */
const DERIVED_EXTRA = [
  'akbronco_prime_set',
  'aklex_prime_set',
  'akmagnus_prime_set',
  'akvasto_prime_set',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchDetail(slug, attempt = 0) {
  const url = `${BASE}/v2/items/${encodeURIComponent(slug)}`;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json', Language: 'en' } });
    if (res.status === 429 || res.status === 509 || res.status >= 500) {
      throw new Error(`HTTP ${res.status}`);
    }
    if (!res.ok) {
      const e = new Error(`HTTP ${res.status}`);
      e.permanent = res.status === 404;
      throw e;
    }
    const json = await res.json();
    const d = json && json.data;
    if (!d) throw new Error('响应缺少 data');
    return d;
  } catch (e) {
    if (e.permanent || attempt >= 3) throw e;
    const wait = 1200 * (attempt + 1);
    process.stdout.write(`  重试 ${slug}（${e.message}，${wait}ms 后）\n`);
    await sleep(wait);
    return fetchDetail(slug, attempt + 1);
  }
}

function readProgress() {
  try {
    const raw = JSON.parse(fs.readFileSync(PROGRESS, 'utf8'));
    if (raw && raw.details && typeof raw.details === 'object') return raw;
  } catch (_) {}
  return { details: {} };
}

function writeProgress(p) {
  fs.mkdirSync(path.dirname(PROGRESS), { recursive: true });
  fs.writeFileSync(PROGRESS, JSON.stringify(p));
}

/**
 * 「2 把基础武器合成」的推导：有 _link 部件 且 真实部件数 == 2 → 去掉 ak 前缀找基础套装。
 * 推导不出来就返回 null（调用方回落 complete:false，绝不瞎猜）。
 */
function deriveExtra(setSlug, partSlugs, allSlugs) {
  const hasLink = partSlugs.some((s) => /_link$/.test(s));
  if (!hasLink || partSlugs.length !== 2) return null;
  const base = setSlug.replace(/^ak/, '');
  if (base === setSlug) return null;
  if (!allSlugs.has(base)) return null;
  return { baseSet: base, need: 2 };
}

// ---------------- --check：只校验覆盖率 ----------------
function check() {
  const seed = JSON.parse(fs.readFileSync(SEED, 'utf8'));
  const allSlugs = new Set(seed.items.map((i) => i.slug));
  const setsInCatalog = seed.items.filter((i) => /_set$/.test(i.slug)).map((i) => i.slug);

  let recipes;
  try {
    recipes = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  } catch (e) {
    console.error(`✗ 读不到 ${path.relative(ROOT, OUT)}，请先跑 node scripts/build-set-recipes.js`);
    process.exit(1);
  }

  const missing = setsInCatalog.filter((s) => !recipes.sets || !recipes.sets[s]);
  const badParts = [];
  for (const [setSlug, rec] of Object.entries(recipes.sets || {})) {
    for (const p of rec.parts || []) {
      if (!allSlugs.has(p.slug)) badParts.push(`${setSlug} -> ${p.slug}（清单里没有）`);
      if (!Number.isInteger(p.need) || p.need < 1) badParts.push(`${setSlug} -> ${p.slug}（need=${p.need}）`);
    }
  }
  const ageDays = Math.round((Date.now() - (recipes.fetchedAt || 0)) / 86400000);

  console.log(`配方库：${Object.keys(recipes.sets || {}).length} 个套装 / 生成于 ${ageDays} 天前`);
  if (missing.length) {
    console.error(`✗ 有 ${missing.length} 个套装没有配方，需要重新生成：`);
    missing.slice(0, 20).forEach((s) => console.error(`   ${s}`));
    process.exit(1);
  }
  if (badParts.length) {
    console.error(`✗ ${badParts.length} 条部件数据不合法：`);
    badParts.slice(0, 20).forEach((s) => console.error(`   ${s}`));
    process.exit(1);
  }
  if (ageDays > 90) console.warn(`! 配方库已 ${ageDays} 天未更新，新 Prime 会走联网兜底`);
  console.log('✓ 覆盖率 100%，数据合法');
}

// ---------------- 主流程 ----------------
(async () => {
  if (process.argv.includes('--check')) return check();

  const seed = JSON.parse(fs.readFileSync(SEED, 'utf8'));
  const byId = new Map(seed.items.map((i) => [i.id, i]));
  const allSlugs = new Set(seed.items.map((i) => i.slug));
  const setSlugs = seed.items.filter((i) => /_set$/.test(i.slug)).map((i) => i.slug);
  const componentSlugs = seed.items.filter((i) => (i.tags || []).includes('component')).map((i) => i.slug);

  console.log(`清单：套装 ${setSlugs.length} / component ${componentSlugs.length}`);

  const progress = readProgress();
  const details = progress.details;
  const known = () => Object.keys(details).length;
  let sinceFlush = 0;

  async function ensure(slugs) {
    const todo = slugs.filter((s) => !details[s]);
    if (!todo.length) return;
    for (const slug of todo) {
      try {
        const d = await fetchDetail(slug);
        details[slug] = {
          id: d.id,
          quantityInSet: d.quantityInSet ?? null,
          setParts: d.setParts || [],
        };
      } catch (e) {
        details[slug] = { error: e.message };
        console.warn(`  ! ${slug} 抓取失败：${e.message}`);
      }
      sinceFlush += 1;
      if (sinceFlush >= 40) {
        sinceFlush = 0;
        writeProgress(progress);
        process.stdout.write(`  … 已抓 ${known()} 个，写入进度\n`);
      }
      await sleep(GAP_MS);
    }
    writeProgress(progress);
  }

  // 1) 扫全部 component，拿 quantityInSet
  console.log('阶段 1/3：扫描 component 的 quantityInSet…');
  await ensure(componentSlugs);

  // 2) 抓全部套装详情，拿 setParts（顺便补盲：有部件没打 component 标签）
  console.log('阶段 2/3：抓取套装 setParts…');
  await ensure(setSlugs);

  const partSlugs = new Set();
  for (const s of setSlugs) {
    const d = details[s];
    if (!d || d.error) continue;
    for (const id of d.setParts || []) {
      const it = byId.get(id);
      if (it && it.slug !== s) partSlugs.add(it.slug);
    }
  }
  console.log(`套装散件去重后 ${partSlugs.size} 个`);

  // 3) 补抓没覆盖到的散件
  const missingParts = Array.from(partSlugs).filter((s) => !details[s]);
  if (missingParts.length) {
    console.log(`阶段 3/3：补抓 ${missingParts.length} 个未覆盖的散件…`);
    await ensure(missingParts);
  } else {
    console.log('阶段 3/3：无需补抓');
  }

  // ---------------- 组装 ----------------
  const sets = {};
  const problems = [];
  const needMore = [];
  const derived = [];
  const warframeViolations = [];

  for (const setSlug of setSlugs.sort()) {
    const d = details[setSlug];
    if (!d || d.error) {
      problems.push(`${setSlug}：详情抓取失败`);
      continue;
    }
    const item = byId.get(d.id) || { tags: [] };
    const tags = item.tags || [];
    const parts = [];
    for (const id of d.setParts || []) {
      const it = byId.get(id);
      if (!it || it.slug === setSlug) continue;
      const pd = details[it.slug];
      const need = pd && Number.isInteger(pd.quantityInSet) && pd.quantityInSet > 0 ? pd.quantityInSet : 1;
      parts.push({ slug: it.slug, need });
    }
    if (!parts.length) {
      problems.push(`${setSlug}：没有散件`);
      continue;
    }
    parts.sort((a, b) => a.slug.localeCompare(b.slug));

    const isWeapon = tags.includes('weapon');
    // 非武器（战甲 / 守护 / 空战 / 着陆艇）需求恒为 1，出现别的值说明判断错了
    if (!isWeapon) {
      for (const p of parts) if (p.need !== 1) warframeViolations.push(`${setSlug} -> ${p.slug} need=${p.need}`);
    }
    for (const p of parts) if (p.need > 1) needMore.push(`${setSlug} -> ${p.slug} ×${p.need}`);

    const rec = { parts };
    const ex = deriveExtra(setSlug, parts.map((p) => p.slug), allSlugs);
    if (ex) {
      rec.extra = [{ setSlug: ex.baseSet, need: ex.need }];
      rec.manual = true;
      derived.push(`${setSlug} -> ${ex.baseSet} ×${ex.need}`);
    } else {
      const hasLink = parts.some((p) => /_link$/.test(p.slug));
      if (hasLink && parts.length === 2) {
        rec.complete = false;
        rec.reason = 'built-from-base-weapon';
        problems.push(`${setSlug}：疑似由基础武器合成，但推导不出基础套装（已标 complete:false）`);
      }
    }
    sets[setSlug] = rec;
  }

  // ---------------- 自检 ----------------
  const derivedSet = new Set(derived.map((s) => s.split(' -> ')[0]));
  const expected = new Set(DERIVED_EXTRA);
  const sameKeys = derivedSet.size === expected.size && Array.from(expected).every((s) => derivedSet.has(s));

  const out = {
    schema: SCHEMA_VERSION,
    fetchedAt: Date.now(),
    source: 'api.warframe.market/v2/items',
    sets,
  };
  fs.writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);

  const sizeKb = (fs.statSync(OUT).size / 1024).toFixed(1);
  console.log(`\n已写入 ${path.relative(ROOT, OUT)}：${Object.keys(sets).length} 个套装 / ${partSlugs.size} 个散件 / ${sizeKb} KB`);
  console.log(`需要 ×2 及以上的部件 ${needMore.length} 条：`);
  needMore.slice(0, 40).forEach((s) => console.log(`  ${s}`));
  if (needMore.length > 40) console.log(`  … 其余 ${needMore.length - 40} 条`);
  console.log(`基础武器合成推导 ${derived.length} 条：`);
  derived.forEach((s) => console.log(`  ${s}`));

  let fail = false;
  if (!sameKeys) {
    console.error('\n✗ 推导集合与预期不一致（预期 4 个：akbronco/aklex/akmagnus/akvasto）');
    console.error(`  实际：${derived.join('、') || '无'}`);
    fail = true;
  }
  if (warframeViolations.length) {
    console.error(`\n✗ ${warframeViolations.length} 条非武器套装的部件需求 != 1（判断可能错了）：`);
    warframeViolations.slice(0, 20).forEach((s) => console.error(`   ${s}`));
    fail = true;
  }
  if (problems.length) {
    console.error(`\n✗ ${problems.length} 个套装有问题：`);
    problems.slice(0, 20).forEach((s) => console.error(`   ${s}`));
    fail = true;
  }
  if (Object.keys(sets).length !== setSlugs.length) {
    console.error(`\n✗ 套装覆盖不完整：${Object.keys(sets).length}/${setSlugs.length}`);
    fail = true;
  }

  if (fail) {
    console.error('\n生成完成但有校验未通过，修好后再提交。');
    process.exit(1);
  }
  try {
    fs.unlinkSync(PROGRESS);
  } catch (_) {}
  console.log('\n✓ 全部校验通过');
})().catch((e) => {
  console.error('生成失败：', e.message);
  process.exit(1);
});
