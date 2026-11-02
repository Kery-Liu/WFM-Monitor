'use strict';

/**
 * 应用装配层（组合根）
 * 把各层拼起来，对上层（Electron IPC / HTTP API）暴露稳定接口。
 * 上层不关心内部实现，只调这里的方法。
 */

const EventEmitter = require('events');
const dns = require('dns').promises;
const path = require('path');

const { Config } = require('./config');
const { Logger } = require('./logger');
const { Store } = require('./store/store');
const { HttpClient } = require('./http/client');
const { Catalog } = require('./sources/catalog');
const { MarketSource } = require('./sources/market');
const { AuctionSource } = require('./sources/auction');
const { OrderStream, WS_URL } = require('./sources/stream');
const { Resolver } = require('./domain/resolver');
const { summarize90, recommendBand } = require('./domain/stats');
const { buildCompare, summarize } = require('./domain/parts');
const updateCheck = require('./update');
const pkg = require('../../package.json');
const { Scheduler } = require('./engine/scheduler');
const { Notifier } = require('./notify');
const { EmailControl } = require('./control');
const { sanitizeTarget, snapshotMarket, compactOrder, compactAuction, eligibleAuctions } = require('./domain/rules');
const { uid, fmtDuration } = require('./util');
const { KINDS } = require('./errors');

class App extends EventEmitter {
  constructor({ dataDir, hooks = {} }) {
    super();
    this.dataDir = dataDir;
    this.hooks = hooks;
    this.startedAt = 0;
    this._booted = false;
  }

  async init() {
    if (this._booted) return;
    this.config = new Config(this.dataDir);
    this.logger = new Logger({ capacity: 800, level: 'info' });
    this.logger.onRecord((rec) => this.emit('log', rec));

    this.store = new Store({ dataDir: this.dataDir, logger: this.logger });
    this.client = new HttpClient({ config: this.config, logger: this.logger });
    this.catalog = new Catalog({ client: this.client, logger: this.logger, dataDir: this.dataDir });
    this.resolver = new Resolver({ catalog: this.catalog });
    this.marketSource = new MarketSource({ client: this.client, logger: this.logger });
    this.auctionSource = new AuctionSource({ client: this.client, logger: this.logger });
    this.notifier = new Notifier({ config: this.config, logger: this.logger, hooks: this.hooks });
    this.control = new EmailControl({ config: this.config, logger: this.logger, app: this });
    this.stream = new OrderStream({ config: this.config, logger: this.logger });

    this.scheduler = new Scheduler({
      config: this.config,
      logger: this.logger,
      store: this.store,
      marketSource: this.marketSource,
      auctionSource: this.auctionSource,
      notifier: this.notifier,
      catalog: this.catalog,
    });

    this.scheduler.on('update', (v) => this.emit('target-update', v));
    this.scheduler.on('trigger', (ev) => this.emit('trigger', ev));
    this.scheduler.on('removed', (p) => this.emit('target-removed', p));
    this.scheduler.on('monitor-error', (e) => this.emit('monitor-error', e));

    this.stream.on('order', (o) => this.scheduler.handleRealtimeOrder(o));
    this.stream.on('state', (s) => this.emit('stream-state', s));

    this.scheduler.loadAll();
    this.scheduler.start();
    if (this.control) this.control.start();
    this.stream.start();
    this.startedAt = Date.now();

    // 启动时静默检查一次更新：不阻塞窗口显示，失败也不弹窗
    this.checkUpdate().catch(() => {});

    // 老目标补齐 tags/maxRank/subtypes（等级 UI 依赖它）；清单已就绪时是同步的
    this._migrateTargets();

    // 后台预热清单（不阻塞启动）
    this.catalog.ensureFresh()
      .then(() => this._migrateTargets())
      .catch((e) => this.logger.warn('app', `清单预热失败：${e.message}`));
    this.logger.info('app', '应用已启动');
    this._booted = true;
  }

  /**
   * 给老目标补上物品元数据（tags / maxRank / subtypes）。
   * v1.2.x 存的目标没有这些字段，等级/精炼控件会画不出来。
   * 幂等：已经有 tags 的直接跳过，不反复写盘。
   */
  _migrateTargets() {
    try {
      if (!this.catalog.ready) return 0;
      let changed = 0;
      for (const t of this.store.listTargets()) {
        if (t.kind === 'auction') continue;
        if (Array.isArray(t.tags) && t.tags.length) continue;
        const it = this.catalog.bySlug(t.slug);
        if (!it) continue;
        const next = {
          ...t,
          tags: it.tags || [],
          maxRank: it.maxRank ?? null,
          subtypes: it.subtypes || [],
        };
        this.store.upsertTarget(next);
        changed += 1;
      }
      if (changed) {
        this.scheduler.syncTargetMeta();
        this.logger.info('app', `已为 ${changed} 个老目标补齐物品元数据（等级/精炼）`);
      }
      return changed;
    } catch (e) {
      this.logger.warn('app', `目标元数据迁移失败：${e.message}`);
      return 0;
    }
  }

  async shutdown() {
    try {
      // 容量记忆：把本次会话校准收敛的容量落盘，下次启动省掉冷启动
      try {
        this.scheduler.persistBudget();
      } catch (_) {}
      this.stream.stop();
      this.scheduler.stop();
      if (this.control) this.control.stop();
      this.store.flushHistory(true);
      this.store.flushRuntime(true);
      this.store.flushTargets();
    } catch (_) {}
  }

  // ---------------- 搜索 ----------------
  async ensureCatalog() {
    if (!this.catalog.ready) await this.catalog.ensureFresh();
    return this.catalog;
  }

  async searchItems(q) {
    await this.ensureCatalog();
    const r = this.resolver.searchItems(q, 10);
    let hint = null;
    if (r.confidence === 'none') {
      // 物品库里没有 → 可能用户想找的是「武器的紫卡」
      const w = this.resolver.searchWeapons(q, 3);
      if (w.best && w.confidence !== 'none') {
        hint = `「${w.best.zh || w.best.en}」是武器本体，本身不可交易。你想找的可能是它的紫卡拍卖，可切换到「紫卡拍卖」。`;
      }
    }
    return {
      confidence: r.confidence,
      hint,
      candidates: r.candidates.map((c) => ({
        slug: c.slug,
        id: c.id,
        en: c.en,
        zh: c.zh,
        tags: c.tags,
        score: c.score,
        thumb: this.catalog.iconUrl(this.catalog.thumbFor(c)),
        setRoot: c.setRoot,
        mr: c.mr,
        // 等级 UI 需要：mod/赋能看 maxRank，遗物看 subtypes
        maxRank: c.maxRank ?? null,
        subtypes: c.subtypes || [],
      })),
    };
  }

  async searchWeapons(q) {
    await this.ensureCatalog();
    const r = this.resolver.searchWeapons(q, 10);
    return {
      confidence: r.confidence,
      candidates: r.candidates.map((c) => ({
        slug: c.slug,
        en: c.en,
        zh: c.zh,
        group: c.group,
        rivenType: c.rivenType,
        disposition: c.disposition,
        score: c.score,
      })),
    };
  }

  async listAttrs() {
    await this.ensureCatalog();
    return this.catalog.attrs();
  }

  /**
   * 物品详情（懒加载）：主要用来取套装的 setParts
   * 清单列表接口不返回 setParts，只有详情接口有，所以按需请求并缓存
   */
  async itemDetail(slug) {
    await this.ensureCatalog();
    if (!this._detailCache) this._detailCache = new Map();
    const hit = this._detailCache.get(slug);
    if (hit && Date.now() - hit.ts < 30 * 60 * 1000) return hit.data;

    // 随包配方命中 → 直接拼，不打 HTTP（散件窗口的 setParts 也从这里来）
    const local = this.catalog.bySlug(slug);
    const rec = this.catalog.recipeFor(slug);
    if (local && rec) {
      const parts = (rec.parts || [])
        .map((p) => {
          const c = this.catalog.bySlug(p.slug);
          if (!c) return null;
          return { slug: c.slug, id: c.id, zh: c.zh, en: c.en, tags: c.tags, need: Number(p.need) || 1 };
        })
        .filter(Boolean);
      const data = {
        slug: local.slug,
        id: local.id,
        zh: local.zh,
        en: local.en,
        setRoot: true,
        quantityInSet: null,
        parts,
        extra: (rec.extra || []).map((e) => {
          const c = this.catalog.bySlug(e.setSlug);
          return c ? { slug: c.slug, id: c.id, zh: c.zh, en: c.en, tags: c.tags, need: Number(e.need) || 1, isBaseSet: true } : null;
        }).filter(Boolean),
        recipeComplete: rec.complete !== false,
        fromRecipe: true,
      };
      this._detailCache.set(slug, { ts: Date.now(), data });
      return data;
    }

    const res = await this.client.request(`/v2/items/${encodeURIComponent(slug)}`, { priority: 4, label: `获取 ${slug} 详情` });
    const d = res.json?.data;
    if (!d) {
      const e = new Error(`物品不存在：${slug}`);
      e.code = 'NOT_FOUND';
      throw e;
    }
    const parts = (d.setParts || [])
      .map((id) => this.catalog.byId(id))
      .filter((p) => p && p.id !== d.id) // 接口会把套装本体也列进去，去掉
      .map((p) => ({ slug: p.slug, id: p.id, zh: p.zh, en: p.en, tags: p.tags, need: null }));

    const data = {
      slug: d.slug,
      id: d.id,
      zh: d.i18n?.['zh-hans']?.name || '',
      en: d.i18n?.en?.name || d.slug,
      setRoot: !!d.setRoot,
      quantityInSet: d.quantityInSet ?? null,
      parts,
      extra: [],
      recipeComplete: true,
      fromRecipe: false,
    };
    this._detailCache.set(slug, { ts: Date.now(), data });
    return data;
  }

  /**
   * 物品成交统计：48 小时 + 90 天
   * 摘要（分位区间 / 日均成交量）在 core 侧算好，渲染层只负责展示，
   * 避免在浏览器里再实现一遍分位计算。
   */
  async itemStats(slug) {
    const data = await this.marketSource.fetchStats(slug);
    return { ...data, summary: summarize90(data.d90) };
  }

  /**
   * 新建监控时给「目标价」用的即时行情 + 推荐区间。
   * 用户选中物品后马上调，所以这里要一次拿全：
   *   cur   —— 仅游戏中最低卖价，是「现在就能买到」的锚
   *   band  —— 推荐区间（算法在 domain/stats.js，纯函数）
   * 两个请求会经过同一个限速队列，串行约 1 秒。
   */
  async itemQuote(slug) {
    const [orders, stats] = await Promise.all([
      this.marketSource.fetchOrders(slug),
      this.marketSource.fetchStats(slug),
    ]);
    // 用户选物品时已经把全量订单拉回来了，留着给「新建监控」做首屏种子，
    // 省掉一次 190–630KB 的重复请求，也让首屏在首跑失败时仍有数据。
    this._rememberQuote(slug, orders);
    const snap = snapshotMarket(orders, {
      kind: 'market',
      direction: 'buy',
      targetPrice: 0,
      buyerFilter: 'ingame',
      minQuantity: 1,
    });
    const summary = summarize90(stats.d90);
    const band = recommendBand({
      d90: stats.d90,
      cur: snap.bestPrice,
      v7: summary.dailyVolume,
      kind: 'market',
    });
    return {
      cur: snap.bestPrice,
      total: snap.totalEligible,
      allBest: snap.allBest ? snap.allBest.price : null,
      summary,
      band,
    };
  }

  /** 行情口径的缓存 key：平台/跨平台/语言都进了请求头，变了订单集就不同 */
  _marketKey(slug) {
    const g = this.config.get().global;
    return `${slug}|${g.platform}|${g.crossplay}|${g.language}`;
  }

  _rememberQuote(slug, orders) {
    if (!Array.isArray(orders) || !orders.length) return;
    if (!this._quoteOrders) this._quoteOrders = new Map();
    this._quoteOrders.set(this._marketKey(slug), { ts: Date.now(), orders });
    if (this._quoteOrders.size > 8) {
      const oldest = Array.from(this._quoteOrders.entries()).sort((a, b) => a[1].ts - b[1].ts)[0];
      if (oldest) this._quoteOrders.delete(oldest[0]);
    }
  }

  /** 取 90 秒内的行情订单做首屏种子；过期就返回 null，交给正常首跑 */
  _takeQuote(slug) {
    if (!this._quoteOrders) return null;
    const hit = this._quoteOrders.get(this._marketKey(slug));
    if (!hit) return null;
    if (Date.now() - hit.ts > 90000) {
      this._quoteOrders.delete(this._marketKey(slug));
      return null;
    }
    return hit.orders;
  }

  /**
   * 详情页「显示更多」：从监控单元的内存缓存里分页取，**不发任何 HTTP 请求**。
   */
  monitorOrders(id, opts) {
    const m = this.scheduler.getMonitor(id);
    if (!m) {
      const e = new Error('监控目标不存在');
      e.code = 'NOT_FOUND';
      throw e;
    }
    return m.ordersPage(opts || {});
  }

  /**
   * 快速查询（物品）：一次拿回某物品全部 buy+sell 挂单。
   *   - priority=1：排到监控(5)/统计(8) 之前——这是用户正盯着的操作
   *   - 15s TTL + 在飞去重，连点不会把限速队列打满
   *   - 监控里刚好有同一物品的新鲜缓存时直接复用，零请求
   */
  async quickOrders(slug, { force = false } = {}) {
    if (!slug) {
      const e = new Error('缺少物品标识');
      e.code = 'INVALID_TARGET';
      throw e;
    }
    const key = this._marketKey(slug);
    const TTL = 15000;
    if (!this._quickCache) this._quickCache = new Map();
    if (!this._quickJobs) this._quickJobs = new Map();

    if (this._quickJobs.has(key)) return this._quickJobs.get(key);

    const hit = this._quickCache.get(key);
    if (!force && hit && Date.now() - hit.ts < TTL) {
      return { ...hit.data, fromCache: true, ageSec: Math.round((Date.now() - hit.ts) / 1000) };
    }

    // 监控里同物品的缓存还新鲜 → 直接算，不打接口
    if (!force) {
      const mv = this.scheduler.views().find((v) => v.target.kind === 'market' && v.target.slug === slug);
      const m = mv && this.scheduler.getMonitor(mv.id);
      if (m && Array.isArray(m.rawCache) && m.rawCache.length && Date.now() - m.rawCacheAt < 30000) {
        const data = buildQuickOrders(slug, m.rawCache, 'monitor');
        this._quickCache.set(key, { ts: Date.now(), data });
        return data;
      }
    }

    const job = (async () => {
      const orders = await this.marketSource.fetchOrders(slug, {
        priority: 1,
        retries: 1,
        timeoutMs: 12000,
        label: `快速查询 ${slug}`,
      });
      const data = buildQuickOrders(slug, orders, 'http');
      this._quickCache.set(key, { ts: Date.now(), data });
      if (this._quickCache.size > 24) {
        const oldest = Array.from(this._quickCache.entries()).sort((a, b) => a[1].ts - b[1].ts)[0];
        if (oldest) this._quickCache.delete(oldest[0]);
      }
      return data;
    })();
    this._quickJobs.set(key, job);
    try {
      return await job;
    } finally {
      this._quickJobs.delete(key);
    }
  }

  /**
   * 快速查询（紫卡拍卖）：按武器维度查。
   * 注意接口硬上限 100 条且不支持分页，所以这里不 slice，返回多少就是多少。
   */
  async quickAuctions(weaponSlug, { force = false, mode = 'buyout', polarity = '', sortBy = 'price_asc' } = {}) {
    if (!weaponSlug) {
      const e = new Error('缺少武器标识');
      e.code = 'INVALID_TARGET';
      throw e;
    }
    const g = this.config.get().global;
    const key = `w|${weaponSlug}|${mode}|${polarity}|${sortBy}|${g.platform}|${g.crossplay}|${g.language}`;
    const TTL = 30000;
    if (!this._quickAucCache) this._quickAucCache = new Map();
    if (!this._quickAucJobs) this._quickAucJobs = new Map();

    if (this._quickAucJobs.has(key)) return this._quickAucJobs.get(key);

    const hit = this._quickAucCache.get(key);
    if (!force && hit && Date.now() - hit.ts < TTL) {
      return { ...hit.data, fromCache: true, ageSec: Math.round((Date.now() - hit.ts) / 1000) };
    }

    const target = {
      kind: 'auction',
      weaponSlug,
      auctionMode: mode === 'bid' ? 'bid' : 'buyout',
      polarity: polarity || null,
      sortBy,
      buyerFilter: 'all',
    };

    // 监控里同武器的新鲜缓存直接复用
    if (!force) {
      const mv = this.scheduler.views().find(
        (v) => v.target.kind === 'auction' && v.target.weaponSlug === weaponSlug
      );
      const m = mv && this.scheduler.getMonitor(mv.id);
      if (m && Array.isArray(m.rawCache) && m.rawCache.length && Date.now() - m.rawCacheAt < 30000) {
        const data = buildQuickAuctions(weaponSlug, m.rawCache, target, 'monitor');
        this._quickAucCache.set(key, { ts: Date.now(), data });
        return data;
      }
    }

    const job = (async () => {
      const list = await this.auctionSource.search(target, { priority: 1 });
      const data = buildQuickAuctions(weaponSlug, list, target, 'http');
      this._quickAucCache.set(key, { ts: Date.now(), data });
      if (this._quickAucCache.size > 24) {
        const oldest = Array.from(this._quickAucCache.entries()).sort((a, b) => a[1].ts - b[1].ts)[0];
        if (oldest) this._quickAucCache.delete(oldest[0]);
      }
      return data;
    })();
    this._quickAucJobs.set(key, job);
    try {
      return await job;
    } finally {
      this._quickAucJobs.delete(key);
    }
  }

  /**
   * 套装散件对比：一次拉齐所有散件的最低挂单价。
   *
   * 取数是串行的，最坏只占用限速队列两个槽位中的一个，监控始终有一条通路；
   * 6 件散件按 500ms 间隔约 3 秒，本来瓶颈就在间隔上，串行不会更慢。
   * priority=3 让这批请求排到监控（5）之前——是用户正盯着的操作。
   *
   * 结果按 slug + 平台 + 语言缓存（这三者进请求头，变了订单集就不同）。
   */
  async partsCompare(slug, { force = false, setPrice = null, buyerFilter = 'ingame' } = {}) {
    const detail = await this.itemDetail(slug);
    const parts = detail.parts || [];
    const extra = detail.extra || [];
    if (!parts.length && !extra.length) {
      return { setSlug: slug, setZh: detail.zh, setEn: detail.en, parts: [], totals: null, reason: 'not-a-set' };
    }
    // 配方不完整（例如由 2 把基础武器合成、又推导不出基础套装）：宁可不给合计，也不输出低估的数字
    if (detail.recipeComplete === false) {
      return {
        setSlug: slug,
        setZh: detail.zh,
        setEn: detail.en,
        parts: [],
        totals: null,
        reason: 'recipe-incomplete',
      };
    }

    // 「2 把基础武器合成」的套装：基础套装也当成一行散件参与取价（need 来自配方推导）
    const all = [
      ...parts.map((p) => ({ ...p, need: Number(p.need) || null, isBaseSet: false })),
      ...extra.map((p) => ({ ...p, need: Number(p.need) || 1, isBaseSet: true })),
    ];
    // 配方里已经带了 need 就不再问；没有的走随包件数表（正常路径同样零请求）
    const unknown = all.filter((p) => !p.isBaseSet && !p.need).map((p) => p.slug);
    const learned = unknown.length ? await this.catalog.ensurePartNeeds(unknown) : {};
    const needs = {};
    for (const p of all) needs[p.slug] = p.isBaseSet ? p.need : p.need || learned[p.slug] || 1;

    const g = this.config.get().global;
    const key = `${slug}|${g.platform}|${g.crossplay}|${g.language}|${buyerFilter}`;
    if (!this._partsCache) this._partsCache = new Map();
    if (!this._partsJobs) this._partsJobs = new Map();

    const ttlSec = Math.max(60, Number(this.config.get().network.statsCacheSec) || 300);
    const hit = this._partsCache.get(key);
    if (!force && hit && Date.now() - hit.ts < ttlSec * 1000) {
      return {
        ...hit.data,
        totals: summarize(hit.data.parts, setPrice),
        fromCache: true,
        ageSec: Math.round((Date.now() - hit.ts) / 1000),
      };
    }
    // 同一套装同时被开两次窗口时，复用同一个在飞任务，不重复发请求
    if (this._partsJobs.has(key)) return this._partsJobs.get(key);

    const job = (async () => {
      const ordersBySlug = {};
      for (const p of all) {
        try {
          ordersBySlug[p.slug] = await this.marketSource.fetchOrders(p.slug, { priority: 3, retries: 1 });
        } catch (e) {
          ordersBySlug[p.slug] = { error: e.kind || e.code || 'error' };
        }
      }
      const rows = buildCompare(all, ordersBySlug, { buyerFilter, needs });
      const data = { setSlug: slug, setZh: detail.zh, setEn: detail.en, parts: rows, ts: Date.now() };
      this._partsCache.set(key, { ts: Date.now(), data });
      if (this._partsCache.size > 12) {
        const oldest = Array.from(this._partsCache.entries()).sort((a, b) => a[1].ts - b[1].ts)[0];
        if (oldest) this._partsCache.delete(oldest[0]);
      }
      return { ...data, totals: summarize(rows, setPrice), fromCache: false };
    })();

    this._partsJobs.set(key, job);
    try {
      return await job;
    } finally {
      this._partsJobs.delete(key);
    }
  }

  // ---------------- 目标管理 ----------------
  targets() {
    return this.scheduler.views();
  }

  async addTarget(input) {
    await this.ensureCatalog();
    const t = sanitizeTarget({ ...input, id: input.id || uid('t'), createdAt: Date.now() });

    if (t.kind === 'market') {
      if (!t.slug) {
        const r = this.resolver.searchItems(input.query || '');
        const best = r.best;
        if (!best || r.confidence === 'none') {
          const err = new Error(`未找到匹配物品：「${input.query || ''}」`);
          err.code = 'UNRESOLVED';
          err.candidates = r.candidates;
          throw err;
        }
        t.slug = best.slug;
        t.itemId = best.id;
        t.nameEn = best.en;
        t.nameZh = best.zh;
        t.tags = best.tags || [];
        t.maxRank = best.maxRank ?? null;
        t.subtypes = best.subtypes || [];
      } else {
        const it = this.catalog.bySlug(t.slug);
        if (!it) {
          const err = new Error(`物品标识不存在：${t.slug}`);
          err.code = 'UNRESOLVED';
          throw err;
        }
        t.itemId = it.id;
        t.nameEn = it.en;
        t.nameZh = it.zh;
        t.tags = it.tags || [];
        t.maxRank = it.maxRank ?? null;
        t.subtypes = it.subtypes || [];
      }
    } else {
      const w = this.catalog.weaponBySlug(t.weaponSlug);
      if (!w) {
        const err = new Error(`紫卡武器不存在：${t.weaponSlug}`);
        err.code = 'UNRESOLVED';
        throw err;
      }
      t.nameZh = t.label || w.zh || w.en;
      t.nameEn = w.en;
    }

    if (!(t.targetPrice > 0)) {
      const err = new Error('请填写大于 0 的目标价');
      err.code = 'INVALID_TARGET';
      throw err;
    }

    this.store.upsertTarget(t);
    const m = this.scheduler.addTarget(t);
    // 用户选物品时 itemQuote 已经拉过全量订单：拿来当首屏种子，UI 立刻有数，
    // 首跑（priority 1）随后用实时数据覆盖。种子不参与通知判定。
    if (m && t.kind === 'market') {
      const seedOrders = this._takeQuote(t.slug);
      if (seedOrders) m.seed(seedOrders);
    }
    return t;
  }

  updateTarget(id, patch) {
    const cur = this.store.getTarget(id);
    if (!cur) throw new Error('目标不存在');
    const next = sanitizeTarget({ ...cur, ...patch, id });
    this.store.upsertTarget(next);
    this.scheduler.updateTarget(next);
    return next;
  }

  removeTarget(id) {
    this.store.removeTarget(id);
    return this.scheduler.removeTarget(id);
  }

  /** 跑一轮并等所有目标结束（远程指令用；无 UI 反馈，纯等待） */
  async checkAllAndWait() {
    const views = this.scheduler.views().filter((v) => v.target.enabled);
    const monitors = views.map((v) => this.scheduler.getMonitor(v.id)).filter(Boolean);
    const t0 = Date.now();
    await Promise.allSettled(
      monitors.map(async (m) => {
        m.forceRun = true;
        try {
          await m.tick();
        } catch (_) {}
      })
    );
    return { count: monitors.length, elapsed: Date.now() - t0 };
  }

  /** 供远程回复用的汇总行 */
  summaryRows(lang = 'zh') {
    const en = lang === 'en';
    return this.scheduler.views().map((v) => {
      const t = v.target;
      const snap = v.snapshot || {};
      return {
        label: en ? (t.nameEn || t.nameZh || t.label) : (t.nameZh || t.nameEn || t.label),
        enabled: !!t.enabled,
        state: v.state,
        kind: t.kind,
        direction: t.direction,
        bestPrice: snap.bestPrice ?? null,
        targetPrice: t.targetPrice,
        matched: !!snap.matched,
      };
    });
  }

  checkNow(id) {
    const m = this.scheduler.getMonitor(id);
    if (!m) return false;
    // 手动检查是明确的用户意图，即使目标已停用也允许跑一次，但不会改变启用状态
    m.requestNow(true);
    return true;
  }

  /** 全部检查：跳过已停用的目标（停用状态必须锁住） */
  checkAll() {
    const all = this.scheduler.views();
    let started = 0;
    let skipped = 0;
    for (const v of all) {
      if (!v.target.enabled) {
        skipped += 1;
        continue;
      }
      this.scheduler.getMonitor(v.id)?.requestNow();
      started += 1;
    }
    return { started, skipped };
  }

  // ---------------- 设置 ----------------
  settings() {
    return this.config.get();
  }

  saveSettings(patch) {
    const before = this.config.get();
    const next = this.config.patch(patch);
    this._afterSettingsChange(before, next);
    return next;
  }

  /** 恢复默认设置 */
  resetSettings() {
    const before = this.config.get();
    this.config.reset();
    const next = this.config.get();
    this._afterSettingsChange(before, next);
    this.logger.info('app', '设置已恢复默认');
    return next;
  }

  getDefaults() {
    return Config.defaults();
  }

  _afterSettingsChange(before, next) {
    const networkChanged =
      before.global.proxyUrl !== next.global.proxyUrl ||
      before.global.minRequestIntervalMs !== next.global.minRequestIntervalMs ||
      before.global.maxConcurrent !== next.global.maxConcurrent ||
      before.network.timeoutMs !== next.network.timeoutMs;
    if (networkChanged) this.client.reload();
    if (before.global.paused !== next.global.paused) this.scheduler.setPaused(!!next.global.paused);
    if (before.global.platform !== next.global.platform || before.global.crossplay !== next.global.crossplay) {
      this.stream.restart();
    }
    const controlChanged =
      JSON.stringify(before.control || {}) !== JSON.stringify(next.control || {});
    if (controlChanged && this.control) this.control.start();
    if (before.network.streamEnabled !== next.network.streamEnabled) {
      if (next.network.streamEnabled) this.stream.start();
      else this.stream.stop();
    }
    // 调度模式 / 预算参数变了：立刻重排所有目标，否则用户要等一个完整间隔才看到效果
    const schedBefore = JSON.stringify(before.schedule || {});
    const schedAfter = JSON.stringify(next.schedule || {});
    if (schedBefore !== schedAfter) {
      this.scheduler.setMode();
      this.logger.info('app', `调度参数已更新：${next.schedule && next.schedule.auto ? '自动' : '固定'}模式`);
    }
  }

  // ---------------- 事件 ----------------
  events(limit = 200) {
    return this.store.recentEvents(limit);
  }

  clearEvents() {
    this.store.clearEvents();
    return true;
  }

  async testNotify() {
    return this.notifier.test();
  }

  async refreshCatalog() {
    await this.catalog.ensureFresh(true);
    // 清单刷新后散件的 id→slug 映射可能变，旧对比结果直接作废
    if (this._partsCache) this._partsCache.clear();
    if (this._detailCache) this._detailCache.clear();
    return this.catalog.snapshotMeta();
  }

  /**
   * 检查更新：Gitee 主源 → GitHub 备源。
   * 10 分钟内复用结果，避免用户反复点设置页把两个站都薅一遍。
   * 失败不是错误，是常态（国内连不上 GitHub），所以永远 resolve。
   */
  async checkUpdate({ force = false } = {}) {
    if (!this._updateCache) this._updateCache = { ts: 0, data: null };
    if (!force && this._updateCache.data && Date.now() - this._updateCache.ts < 10 * 60 * 1000) {
      return this._updateCache.data;
    }
    // 启动时那次和用户进设置页那次可能撞在一起，复用同一个在飞任务
    if (this._updateJob) return this._updateJob;
    this._updateJob = (async () => {
      const data = await updateCheck.check({ current: pkg.version });
      this._updateCache = { ts: Date.now(), data };
      this.logger.debug('update', `检查更新：${data.state}${data.latest ? ` → ${data.latest}` : ''}`);
      return data;
    })();
    try {
      return await this._updateJob;
    } finally {
      this._updateJob = null;
    }
  }

  // ---------------- 健康 ----------------
  status() {
    return {
      uptimeSec: this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : 0,
      scheduler: this.scheduler.status(),
      http: this.client.snapshot(),
      stream: this.stream.snapshot(),
      catalog: this.catalog.snapshotMeta(),
      notifier: { channels: this.notifier.activeChannels(), quiet: this.notifier.inQuietHours() },
      config: {
        platform: this.config.get().global.platform,
        language: this.config.get().global.language,
        proxy: this.config.get().global.proxyUrl || '',
        intervalMs: this.config.get().global.minRequestIntervalMs,
        maxConcurrent: this.config.get().global.maxConcurrent,
        paused: this.config.get().global.paused,
      },
    };
  }

  /**
   * 网络自检：分层探测，逐项给出「通/不通 + 原因 + 建议」
   * 这是需求 6/7 的落点：用户永远能看到「到底哪一层断了」。
   */
  async diagnose() {
    const results = [];
    this.client.breaker.reset();
    const push = (step, ok, detail, advice) => results.push({ step, ok, detail, advice: advice || null });
    const g = this.config.get().global;

    // 1. 代理配置
    if (g.proxyUrl) {
      const ok = /^https?:\/\/[^\s]+/.test(g.proxyUrl);
      push('代理配置', ok, ok ? `已配置：${g.proxyUrl}` : `格式不正确：${g.proxyUrl}`, ok ? null : '格式应为 http://127.0.0.1:7890');
    } else {
      push('代理配置', true, '未使用代理（直连）', null);
    }

    // 2. DNS
    const dnsStart = Date.now();
    try {
      const addrs = await Promise.race([
        dns.lookup('api.warframe.market', { all: true }),
        new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('DNS 查询超时'), { code: 'ETIMEDOUT' })), 8000)),
      ]);
      push('DNS 解析', true, `api.warframe.market → ${addrs.map((a) => a.address).join(', ')}（${Date.now() - dnsStart}ms）`);
    } catch (e) {
      push('DNS 解析', false, `${e.code || ''} ${e.message}`,
        'DNS 解析失败：检查网络连接；若走代理，请开启「代理全局 DNS」或在代理软件里设置 DNS 转发。');
    }

    // 3. API 连通（小体积接口）
    try {
      const r = await this.client.request('/v2/items/ash_prime_set', { priority: 1, timeoutMs: 15000, retries: 0, bypassBreaker: true, label: 'API 探测' });
      push('API 连通', true, `HTTP ${r.status}｜${r.latencyMs}ms｜${(r.bytes / 1024).toFixed(1)}KB`);
    } catch (e) {
      const j = e.toJSON ? e.toJSON() : { kind: KINDS.UNKNOWN, message: e.message, advice: '' };
      push('API 连通', false, `[${j.kind}] ${j.message}`, j.advice);
    }

    // 4. 订单接口
    try {
      const r = await this.client.request('/v2/orders/item/ash_prime_set', { priority: 1, timeoutMs: 20000, retries: 0, bypassBreaker: true, label: '订单探测' });
      const n = Array.isArray(r.json?.data) ? r.json.data.length : 0;
      push('订单接口', true, `HTTP ${r.status}｜${r.latencyMs}ms｜返回 ${n} 条挂单`);
    } catch (e) {
      const j = e.toJSON ? e.toJSON() : { kind: KINDS.UNKNOWN, message: e.message, advice: '' };
      push('订单接口', false, `[${j.kind}] ${j.message}`, j.advice);
    }

    // 5. 拍卖接口
    try {
      const r = await this.client.request('/v1/auctions/search?type=riven&weapon_url_name=kuva_ayanga', { priority: 1, timeoutMs: 20000, retries: 0, bypassBreaker: true });
      const n = r.json?.payload?.auctions?.length || 0;
      push('拍卖接口', true, `HTTP ${r.status}｜${r.latencyMs}ms｜返回 ${n} 条拍卖`);
    } catch (e) {
      const j = e.toJSON ? e.toJSON() : { kind: KINDS.UNKNOWN, message: e.message, advice: '' };
      push('拍卖接口', false, `[${j.kind}] ${j.message}`, j.advice);
    }

    // 6. WebSocket
    await new Promise((resolve) => {
      let done = false;
      const WebSocket = require('ws');
      const t0 = Date.now();
      let ws;
      const finish = (ok, detail, advice) => {
        if (done) return;
        done = true;
        push('实时推送', ok, detail, advice);
        try {
          ws && ws.terminate();
        } catch (_) {}
        resolve();
      };
      try {
        ws = new WebSocket(WS_URL, 'wfm', {
          origin: 'https://warframe.market',
          handshakeTimeout: 10000,
          headers: { 'User-Agent': g.userAgent || 'WFM-Monitor/1.0' },
        });
      } catch (e) {
        return finish(false, e.message, 'WebSocket 初始化失败，请检查代理是否放行 wss 流量。');
      }
      ws.on('open', () => finish(true, `握手成功（${Date.now() - t0}ms）`, null));
      ws.on('error', (e) => finish(false, e.message, '实时推送不可用时，程序会自动退回纯轮询模式，监控不受影响。若需实时，请检查代理对 wss://ws.warframe.market 的放行。'));
      setTimeout(() => finish(false, '握手超时 10s', '可能是代理未放行 WebSocket，或当前网络屏蔽了 wss。可关闭实时推送，仅用轮询。'), 10500);
      return undefined;
    });

    // 7. 限速状态
    const snap = this.client.snapshot();
    push(
      '限速与熔断',
      snap.breaker.state === 'closed' && !snap.coolingDown,
      `熔断：${snap.breaker.state}｜冷却中：${snap.coolingDown ? '是' : '否'}｜排队：${snap.queued}｜成功率：${snap.successRate == null ? '--' : `${(snap.successRate * 100).toFixed(1)}%`}`,
      snap.breaker.state !== 'closed' ? '熔断已打开，说明近期连续失败。先解决上面的网络问题，熔断会在冷却时间后自动恢复。' : null
    );

    const allOk = results.every((r) => r.ok);
    return {
      ok: allOk,
      ts: Date.now(),
      results,
      summary: allOk
        ? '全部链路正常。'
        : `有 ${results.filter((r) => !r.ok).length} 项异常，按建议处理后点击「重新自检」。`,
    };
  }
}

module.exports = { App, fmtDuration, path };

/**
 * 快速查询（物品）的返回体：买/卖两侧分开、各自按价格从优到劣排好。
 * 只做「展示用」的排序，不套用户筛选条件——这里是查询工具，不是监控。
 */
function buildQuickOrders(slug, orders, source) {
  const live = (orders || []).filter((o) => o && o.visible !== false && Number(o.platinum) > 0);
  const sell = live.filter((o) => o.type === 'sell').sort((a, b) => Number(a.platinum) - Number(b.platinum));
  const buy = live.filter((o) => o.type === 'buy').sort((a, b) => Number(b.platinum) - Number(a.platinum));
  return {
    slug,
    ts: Date.now(),
    source,
    sell: sell.map(compactOrder),
    buy: buy.map(compactOrder),
    sellCount: sell.length,
    buyCount: buy.length,
    total: live.length,
  };
}

/**
 * 快速查询（紫卡）的返回体。
 * 接口硬上限 100 条且不支持分页，所以 capped 只用于提示，不做截断。
 */
function buildQuickAuctions(weaponSlug, list, target, source) {
  const priced = eligibleAuctions(list, target);
  return {
    weaponSlug,
    ts: Date.now(),
    source,
    mode: target.auctionMode,
    rows: priced.map((x) => compactAuction(x.a, x.price)),
    total: priced.length,
    capped: priced.length >= 100,
  };
}
