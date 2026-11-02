'use strict';

/**
 * v1.3.0 回归：等级 / 精炼等级
 *
 * 覆盖三件容易错的事：
 *   1. compactOrder 必须把 subtype 带出来（否则复制文案拿不到精炼等级）
 *   2. rankFilter 必须是严格相等 —— 放开 null 会让遗物订单混过 mod 的等级条件
 *   3. sanitizeTarget 必须把非法值挡掉，不能靠前端自觉
 *
 * 全程离线：node scripts/test-rank.js
 */

const {
  compactOrder,
  snapshotMarket,
  sanitizeTarget,
  RELIC_SUBTYPES,
  TOP_N,
} = require('../src/core/domain/rules');

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
}

const u = (name, status = 'ingame') => ({ ingameName: name, slug: name.toLowerCase(), status, reputation: 10, locale: 'en' });

/** 4 条同价订单：样本 <4 会跳过离群裁剪，4 条同价也不会被裁 */
const modOrders = [
  { id: 'a', type: 'sell', platinum: 80, quantity: 1, rank: 10, subtype: 'regular', user: u('A'), updatedAt: '2026-01-01T00:00:00Z' },
  { id: 'b', type: 'sell', platinum: 40, quantity: 1, rank: 0, subtype: 'regular', user: u('B'), updatedAt: '2026-01-01T00:00:00Z' },
  { id: 'c', type: 'sell', platinum: 60, quantity: 1, rank: 5, subtype: 'regular', user: u('C'), updatedAt: '2026-01-01T00:00:00Z' },
  { id: 'd', type: 'sell', platinum: 70, quantity: 1, rank: 8, subtype: 'regular', user: u('D'), updatedAt: '2026-01-01T00:00:00Z' },
];

const relicOrders = [
  { id: 'r1', type: 'sell', platinum: 20, quantity: 1, subtype: 'radiant', user: u('R1'), updatedAt: '2026-01-01T00:00:00Z' },
  { id: 'r2', type: 'sell', platinum: 12, quantity: 1, subtype: 'intact', user: u('R2'), updatedAt: '2026-01-01T00:00:00Z' },
  { id: 'r3', type: 'sell', platinum: 25, quantity: 1, subtype: 'flawless', user: u('R3'), updatedAt: '2026-01-01T00:00:00Z' },
  { id: 'r4', type: 'sell', platinum: 15, quantity: 1, subtype: 'exceptional', user: u('R4'), updatedAt: '2026-01-01T00:00:00Z' },
];

const base = { kind: 'market', direction: 'buy', targetPrice: 0, buyerFilter: 'all', minQuantity: 1 };

// ---------- 1. compactOrder 保留 subtype ----------
const c1 = compactOrder(modOrders[0]);
check('compactOrder 保留 rank', c1.rank === 10);
check('compactOrder 保留 subtype', c1.subtype === 'regular');
check('遗物 subtype 原样透传', compactOrder(relicOrders[0]).subtype === 'radiant');
check('缺 subtype 时为 null', compactOrder({ id: 'x', type: 'sell', platinum: 1, user: u('X') }).subtype === null);

// ---------- 2. rankFilter 是严格相等 ----------
const rankAt10 = snapshotMarket(modOrders, { ...base, rankFilter: 10 });
check('rankFilter=10 只留满级单', rankAt10.totalEligible === 1 && rankAt10.bestPrice === 80, `bestPrice=${rankAt10.bestPrice}`);

const rankAt0 = snapshotMarket(modOrders, { ...base, rankFilter: 0 });
check('rankFilter=0 只留 0 级单', rankAt0.totalEligible === 1 && rankAt0.bestPrice === 40);

const rankNull = snapshotMarket(modOrders, { ...base, rankFilter: null });
check('rankFilter=null 不过滤', rankNull.totalEligible === 4);

const rankEmpty = snapshotMarket(modOrders, { ...base, rankFilter: '' });
check("rankFilter='' 不过滤（老配置兼容）", rankEmpty.totalEligible === 4);

// 关键回归：没有 rank 的遗物订单，不能被 mod 的等级条件放行
const mixed = relicOrders.concat(modOrders);
const mixedAt10 = snapshotMarket(mixed, { ...base, rankFilter: 10 });
check('等级筛选必须排除没有 rank 的订单', mixedAt10.totalEligible === 1, `totalEligible=${mixedAt10.totalEligible}`);

// ---------- 3. subtypeFilter ----------
const radiant = snapshotMarket(relicOrders, { ...base, subtypeFilter: 'radiant' });
check('subtypeFilter=radiant 只留光辉单', radiant.totalEligible === 1 && radiant.bestPrice === 20);
const intact = snapshotMarket(relicOrders, { ...base, subtypeFilter: 'intact' });
check('subtypeFilter=intact 只留完好单', intact.totalEligible === 1 && intact.bestPrice === 12);
const noSub = snapshotMarket(relicOrders, { ...base, subtypeFilter: null });
check('subtypeFilter=null 不过滤', noSub.totalEligible === 4);

// 精炼筛选不能把 mod 订单（subtype=regular）放行
const relicPlusMod = snapshotMarket(mixed, { ...base, subtypeFilter: 'radiant' });
check('精炼筛选排除 mod 订单', relicPlusMod.totalEligible === 1);

// ---------- 4. RELIC_SUBTYPES 值域 ----------
check('RELIC_SUBTYPES 四档齐全', RELIC_SUBTYPES.join(',') === 'intact,exceptional,flawless,radiant');

// ---------- 5. sanitizeTarget ----------
const t1 = sanitizeTarget({ kind: 'market', slug: 'serration', maxRank: 10, rankFilter: 10, tags: ['mod'] });
check('合法 rankFilter 保留', t1.rankFilter === 10);
check('maxRank 透传', t1.maxRank === 10);
check('tags 透传', t1.tags[0] === 'mod');

const t2 = sanitizeTarget({ kind: 'market', slug: 'serration', maxRank: 10, rankFilter: 99 });
check('超出 maxRank 的等级被丢弃', t2.rankFilter === null, `rankFilter=${t2.rankFilter}`);

const t3 = sanitizeTarget({ kind: 'market', slug: 'serration', maxRank: 10, rankFilter: -1 });
check('负数等级被丢弃', t3.rankFilter === null);

const t4 = sanitizeTarget({ kind: 'market', slug: 'serration', maxRank: 5, rankFilter: '3' });
check('字符串数字等级被规范化', t4.rankFilter === 3);

const t5 = sanitizeTarget({ kind: 'market', slug: 'lith_g1_relic', subtypes: RELIC_SUBTYPES, subtypeFilter: 'radiant' });
check('合法精炼保留', t5.subtypeFilter === 'radiant');

const t6 = sanitizeTarget({ kind: 'market', slug: 'lith_g1_relic', subtypeFilter: 'golden' });
check('非法精炼被丢弃', t6.subtypeFilter === null);

const t7 = sanitizeTarget({ kind: 'market', slug: 'ash_prime_set' });
check('未提供等级时默认 null', t7.rankFilter === null && t7.subtypeFilter === null);
check('未提供 tags/subtypes 时补空数组', Array.isArray(t7.tags) && Array.isArray(t7.subtypes));

// sanitizeTarget 幂等：二次加工不改变结果
const t8 = sanitizeTarget(t1);
check('sanitizeTarget 幂等', t8.rankFilter === 10 && t8.maxRank === 10);

// ---------- 6. top 上限 ----------
const many = Array.from({ length: TOP_N + 20 }, (_, i) => ({
  id: `o${i}`, type: 'sell', platinum: 100 + i, quantity: 1, rank: 0, user: u(`P${i}`), updatedAt: '2026-01-01T00:00:00Z',
}));
const big = snapshotMarket(many, base);
check(`top 截断到 ${TOP_N} 条`, big.top.length === TOP_N, `len=${big.top.length}`);
check('totalEligible 仍是全量', big.totalEligible === TOP_N + 20);

console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
