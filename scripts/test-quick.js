'use strict';

/**
 * v1.3.0 回归：快速查询
 *
 * 断言的四个环节：
 *   1. 命中监控 rawCache 时零请求（用户点一下不该再打接口）
 *   2. 15s TTL 内二次调用走缓存
 *   3. 紫卡缓存 key 必须含 mode / polarity / sortBy，切换筛选不能吃到旧数据
 *   4. buildQuery 的 sortBy 只认官方支持的两个值，缺省仍是 price_asc（监控零影响）
 *
 * 全程离线：node scripts/test-quick.js
 */

const { App } = require('../src/core/app');
const { AuctionSource } = require('../src/core/sources/auction');

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
}

const GLOBAL = { platform: 'pc', crossplay: true, language: 'zh-hans' };

function makeApp({ monitorRaw } = {}) {
  const app = Object.create(App.prototype);
  const calls = { orders: 0, auctions: 0, lastOrdersOpts: null };
  app.config = { get: () => ({ global: GLOBAL, network: {}, schedule: {} }) };
  app.marketSource = {
    fetchOrders: async (slug, opts) => {
      calls.orders += 1;
      calls.lastOrdersOpts = opts;
      return [
        { id: 's1', type: 'sell', platinum: 30, quantity: 2, rank: 0, subtype: 'regular', visible: true, user: { ingameName: 'S1', status: 'ingame', locale: 'en' } },
        { id: 's2', type: 'sell', platinum: 10, quantity: 1, rank: 5, subtype: 'regular', visible: true, user: { ingameName: 'S2', status: 'offline', locale: 'en' } },
        { id: 'b1', type: 'buy', platinum: 8, quantity: 1, rank: 0, subtype: 'regular', visible: true, user: { ingameName: 'B1', status: 'online', locale: 'en' } },
        { id: 'x1', type: 'sell', platinum: 0, quantity: 1, visible: true, user: { ingameName: 'X', status: 'ingame' } },
        { id: 'h1', type: 'sell', platinum: 5, quantity: 1, visible: false, user: { ingameName: 'H', status: 'ingame' } },
      ];
    },
  };
  const auctions = [
    { id: 'a1', buyout_price: 300, starting_price: 250, visible: true, closed: false, created: '2026-01-01T00:00:00Z', item: { weapon_url_name: 'torid', re_rolls: 2, mastery_level: 10, polarity: 'madurai', attributes: [] }, owner: { ingame_name: 'A1', status: 'ingame', locale: 'en' } },
    { id: 'a2', buyout_price: 120, starting_price: 100, visible: true, closed: false, created: '2026-01-02T00:00:00Z', item: { weapon_url_name: 'torid', re_rolls: 9, mastery_level: 8, polarity: 'madurai', attributes: [] }, owner: { ingame_name: 'A2', status: 'ingame', locale: 'en' } },
  ];
  app.auctionSource = {
    search: async (t, opts) => {
      calls.auctions += 1;
      calls.lastAuctionOpts = opts;
      calls.lastAuctionTarget = t;
      return auctions;
    },
  };
  const monitors = new Map();
  if (monitorRaw) monitors.set('m1', monitorRaw);
  app.scheduler = {
    views: () => (monitorRaw ? [{ id: 'm1', target: monitorRaw.target }] : []),
    getMonitor: (id) => monitors.get(id) || null,
  };
  return { app, calls };
}

(async () => {
  // ---------- 1. 冷查询：一次请求，priority 1 ----------
  {
    const { app, calls } = makeApp();
    const d = await app.quickOrders('serration');
    check('冷查询只发一次请求', calls.orders === 1);
    check('快速查询 priority = 1', calls.lastOrdersOpts && calls.lastOrdersOpts.priority === 1);
    check('过滤掉 0 价与隐藏单', d.total === 3, `total=${d.total}`);
    check('出售按价格升序', d.sell.map((o) => o.platinum).join(',') === '10,30');
    check('收购按价格降序', d.buy.map((o) => o.platinum).join(',') === '8');
    check('保留 rank / subtype', d.sell[0].rank === 5 && d.sell[0].subtype === 'regular');
  }

  // ---------- 2. TTL 内走缓存 ----------
  {
    const { app, calls } = makeApp();
    await app.quickOrders('serration');
    const d2 = await app.quickOrders('serration');
    check('TTL 内第二次不发请求', calls.orders === 1, `calls=${calls.orders}`);
    check('第二次标记 fromCache', d2.fromCache === true);
  }

  // ---------- 3. 命中监控缓存时零请求 ----------
  {
    const monitorRaw = {
      target: { kind: 'market', slug: 'serration' },
      rawCacheAt: Date.now(),
      rawCache: [
        { id: 'm-s1', type: 'sell', platinum: 22, quantity: 1, rank: 10, visible: true, user: { ingameName: 'M', status: 'ingame', locale: 'en' } },
      ],
    };
    const { app, calls } = makeApp({ monitorRaw });
    const d = await app.quickOrders('serration');
    check('复用监控缓存时零请求', calls.orders === 0, `calls=${calls.orders}`);
    check('复用结果标记 source=monitor', d.source === 'monitor');
    check('复用结果用监控的订单', d.sell[0].platinum === 22);
  }

  // ---------- 4. 监控缓存过期则回落到请求 ----------
  {
    const monitorRaw = {
      target: { kind: 'market', slug: 'serration' },
      rawCacheAt: Date.now() - 60000,
      rawCache: [{ id: 'old', type: 'sell', platinum: 1, quantity: 1, visible: true, user: { ingameName: 'M', status: 'ingame' } }],
    };
    const { app, calls } = makeApp({ monitorRaw });
    await app.quickOrders('serration');
    check('监控缓存过期则重新请求', calls.orders === 1);
  }

  // ---------- 5. 紫卡：排序与缓存 key ----------
  {
    const { app, calls } = makeApp();
    const d1 = await app.quickAuctions('torid');
    check('紫卡查询发一次请求', calls.auctions === 1);
    check('紫卡 priority = 1', calls.lastAuctionOpts && calls.lastAuctionOpts.priority === 1);
    check('紫卡按一口价升序', d1.rows.map((r) => r.platinum).join(',') === '120,300');
    check('不足 100 条时 capped=false', d1.capped === false);

    await app.quickAuctions('torid');
    check('紫卡 TTL 内走缓存', calls.auctions === 1);

    await app.quickAuctions('torid', { mode: 'bid' });
    check('切计价方式会重新请求', calls.auctions === 2, `calls=${calls.auctions}`);
    check('bid 模式传进 target', calls.lastAuctionTarget.auctionMode === 'bid');

    await app.quickAuctions('torid', { polarity: 'vazarin' });
    check('切极性会重新请求', calls.auctions === 3);

    await app.quickAuctions('torid', { sortBy: 'price_desc' });
    check('切排序会重新请求', calls.auctions === 4);
  }

  // ---------- 6. buildQuery 的 sortBy 白名单 ----------
  {
    const src = new AuctionSource({ client: {}, logger: {} });
    check('缺省 sort_by=price_asc', src.buildQuery({ weaponSlug: 'torid' }).includes('sort_by=price_asc'));
    check('显式 price_desc 生效', src.buildQuery({ weaponSlug: 'torid', sortBy: 'price_desc' }).includes('sort_by=price_desc'));
    // 官方不支持的值必须回落，不能把 400 带进监控
    check('非法排序值回落成 price_asc', src.buildQuery({ weaponSlug: 'torid', sortBy: 're_rolls_desc' }).includes('sort_by=price_asc'));
    check('监控默认参数不受影响', src.buildQuery({ weaponSlug: 'torid', polarity: 'madurai', positiveStats: ['critical_chance'] }).includes('sort_by=price_asc'));
  }

  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})();
