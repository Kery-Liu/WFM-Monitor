'use strict';

/**
 * 界面样式回归闸门
 * 用真实 Electron 启动应用，注入两组假目标，然后逐项断言「改了 CSS 之后功能还在」：
 * 刻度是否生效、分段控件能否切换、窗口能否最大化/还原/关闭、标签页与侧栏选择、
 * 开关翻转、走势图悬停、错开入场只播一次、深浅主题往返、英文零残留、无横向溢出。
 * 用法：node scripts/test-ui.js（或 npm run test:ui）；退出码 0 = 全通过。
 */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const electron = require('electron'); // 普通 Node 下返回 Electron 可执行文件路径
const tmpDir = path.join(root, '_tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const dataDir = path.join(tmpDir, 'test-ui');
const evalFile = path.join(tmpDir, 'eval-test-ui.js');

const SCRIPT = String.raw`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const now = Date.now();
  // 14 条已加载、总共 42 条：模拟「快照只带前 N 条，还有更多在 rawCache 里」
  const ord = (base) => Array.from({ length: 14 }, (_, k) => ({
    id: 'o' + k, platinum: base + k, quantity: 3, perTrade: 1, rank: k % 11, subtype: 'regular',
    user: { name: 'Player' + k, status: 'ingame', reputation: 10 * k },
    updatedAt: new Date(now - (k + 1) * 60000).toISOString(),
  }));
  S.targets = [
    { id: 't1', label: 'A', state: 'trigger', failures: 0, nextInMs: 53000, lastSuccessAt: now - 2000, lastError: null,
      target: { id: 't1', kind: 'market', nameZh: 'A 物品', nameEn: 'Item A', slug: 'item_a', targetPrice: 200, direction: 'buy', enabled: true, intervalSec: 60, buyerFilter: 'ingame', minQuantity: 1, confirmRounds: 1 },
      snapshot: { bestPrice: 59, matched: true, delta: 141, totalEligible: 42, bestOrder: ord(59)[0], top: ord(59) },
      history: [{ p: 62 }, { p: 60 }, { p: 59 }] },
    { id: 't2', label: 'B', state: 'ok', failures: 0, nextInMs: 20000, lastSuccessAt: now - 9000, lastError: null,
      target: { id: 't2', kind: 'market', nameZh: 'B 物品', nameEn: 'Item B', slug: 'item_b', targetPrice: 15, direction: 'sell', enabled: false, intervalSec: 30, buyerFilter: 'all', minQuantity: 1, confirmRounds: 1 },
      snapshot: { bestPrice: null, matched: false, delta: null, totalEligible: 0, bestOrder: null, top: [] },
      history: [{ p: 18 }, { p: 16 }] },
  ];
  S.selectedId = 't1';
  S.statsCache.set('item_a', { h48: Array.from({ length: 20 }, (_, i) => ({ t: now - (19 - i) * 3600000, median: 60 + (i % 4), volume: 2 + (i % 3) })), d90: [] });
  S.tab = 'detail';
  renderAll(); applyI18n();
  await wait(120);

  const R = [];
  const ck = (name, cond, extra) => R.push({ name, ok: !!cond, extra: extra === undefined ? '' : String(extra) });
  const cs = (el, prop) => (el ? getComputedStyle(el)[prop] : '');
  const q = (s) => document.querySelector(s);

  // ---- 设计刻度 ----
  ck('body 等宽数字', cs(document.body, 'fontVariantNumeric').includes('tabular-nums'), cs(document.body, 'fontVariantNumeric'));
  ck('body 字号 13px', cs(document.body, 'fontSize') === '13px', cs(document.body, 'fontSize'));
  ck('卡片圆角 12px', cs(q('.card'), 'borderRadius') === '12px', cs(q('.card'), 'borderRadius'));
  ck('面板圆角 12px', cs(q('.panel'), 'borderRadius') === '12px', cs(q('.panel'), 'borderRadius'));
  ck('按钮圆角 8px', cs(q('.btn'), 'borderRadius') === '8px', cs(q('.btn'), 'borderRadius'));
  ck('分段控件圆角 8px', (() => { openAddModal(); return true; })() && cs(q('.seg'), 'borderRadius') === '8px', cs(q('.seg'), 'borderRadius'));
  ck('面板用投影替边框', cs(q('.panel'), 'borderTopWidth') === '0px' && cs(q('.panel'), 'boxShadow') !== 'none', cs(q('.panel'), 'borderTopWidth') + ' / ' + cs(q('.panel'), 'boxShadow').slice(0, 24));
  ck('卡片左内缩对齐', Math.round(q('.card').getBoundingClientRect().left) === Math.round(q('.brand-mark').getBoundingClientRect().left), q('.card').getBoundingClientRect().left + ' vs ' + q('.brand-mark').getBoundingClientRect().left);

  // ---- 分段控件交互 ----
  const m = S.modal;
  const segBtn = document.querySelectorAll('#m-kind button')[1];
  segBtn.click();
  await wait(180);
  ck('分段控件点击切换', document.querySelectorAll('#m-kind button')[1].classList.contains('on') && S.modal.kind === 'auction');
  document.querySelectorAll('#m-kind button')[0].click();
  await wait(520);
  ck('分段控件可切回', document.querySelectorAll('#m-kind button')[0].classList.contains('on') && S.modal.kind === 'market');

  // ---- 窗口控件 ----
  document.getElementById('m-max').click();
  ck('窗口最大化', document.getElementById('m-box').classList.contains('maxed'));
  document.getElementById('m-max').click();
  ck('窗口还原', !document.getElementById('m-box').classList.contains('maxed'));
  document.getElementById('m-min').click();
  ck('窗口最小化', document.getElementById('m-box').classList.contains('collapsed'));
  document.getElementById('m-min').click();
  // ---- 市场/拍卖切换：滑动块 + 未选物品不改尺寸 ----
  const seg = document.getElementById('m-kind');
  const ink = seg.querySelector('.seg-ink');
  ck('分段控件有滑动块', !!ink, ink ? ink.style.width : 'none');
  const clickKind = async (kind, ms) => {
    seg.querySelector('[data-kind="' + kind + '"]').click();
    await wait(ms || 520);
  };
  const boxEl = document.getElementById('m-box');
  await clickKind('market');
  const hEmptyMarket = boxEl.offsetHeight;
  const inkMarket = seg.querySelector('.seg-ink').getBoundingClientRect();
  seg.querySelector('[data-kind="auction"]').click();
  // 默认状态切换：整个过程中窗口高度一帧都不允许变
  const hTrack = [];
  for (let i = 0; i < 12; i += 1) {
    await wait(25);
    hTrack.push(Math.round(boxEl.getBoundingClientRect().height * 10) / 10);
  }
  await wait(320);
  const hEmptyAuction = boxEl.offsetHeight;
  const inkAuction = seg.querySelector('.seg-ink').getBoundingClientRect();
  const hSet = Array.from(new Set(hTrack));
  ck('默认状态切换全程尺寸不变', hSet.length === 1 && Math.abs(hEmptyAuction - hEmptyMarket) <= 1, hSet.join(' / '));
  ck('切换后选中块位移', Math.abs(inkAuction.left - inkMarket.left) > 100, Math.round(inkMarket.left) + ' → ' + Math.round(inkAuction.left));
  ck('切换后说明即时收起', document.querySelectorAll('#m-dyn .hint:not([data-tip-bound])').length === 0, document.querySelectorAll('#m-dyn .hint:not([data-tip-bound])').length);
  ck('切换后正文已换', S.modal.kind === 'auction' && document.getElementById('m-search').placeholder.indexOf('杀星') >= 0, document.getElementById('m-search').placeholder.slice(0, 10));
  ck('选中块是滑动过渡', getComputedStyle(seg.querySelector('.seg-ink')).transitionProperty.indexOf('transform') >= 0, getComputedStyle(seg.querySelector('.seg-ink')).transitionProperty);
  ck('正文是淡入淡出', getComputedStyle(document.getElementById('m-dyn')).transitionProperty.indexOf('opacity') >= 0, getComputedStyle(document.getElementById('m-dyn')).transitionProperty);

  // ---- 两侧草稿互不影响 ----
  await clickKind('market');
  S.modal.selected = { slug: 'item_a', id: 'i1', zh: '物品 A', en: 'Item A' };
  document.getElementById('m-form-wrap').innerHTML = renderRuleForm();
  bindRuleForm();
  await wait(220);
  document.getElementById('f-price').value = '123';
  const hSelected = boxEl.offsetHeight;
  seg.querySelector('[data-kind="auction"]').click();
  await wait(90);
  const resizing = boxEl.getAnimations().some((a) => a.transitionProperty === 'height' && a.playState === 'running');
  const sliding = seg.querySelector('.seg-ink').getAnimations().some((a) => a.transitionProperty && a.transitionProperty.indexOf('transform') >= 0);
  await wait(520);
  ck('选中块正在滑动', sliding, 'anim');
  ck('选好物品后高度有过渡', resizing && boxEl.offsetHeight !== hSelected, hSelected + ' → ' + boxEl.offsetHeight + (resizing ? ' (过渡中)' : ' (无过渡)'));

  await clickKind('market');
  ck('市场内容切回来还在', !!document.getElementById('f-price') && document.getElementById('f-price').value === '123', document.getElementById('f-price') ? document.getElementById('f-price').value : 'no form');
  ck('市场已选对象也恢复', S.modal.selected && S.modal.selected.slug === 'item_a', S.modal.selected ? S.modal.selected.slug : 'null');

  await clickKind('auction');
  S.modal.selected = { slug: 'weapon_x', id: 'w1', zh: '武器 X', en: 'Weapon X' };
  document.getElementById('m-form-wrap').innerHTML = renderRuleForm();
  bindRuleForm();
  await wait(220);
  // 用「连续确认次数」当标记：它在中英、自动/固定两种模式下都存在
  // （「检查间隔」输入框在自动调度开启时会被换成优先级分段控件）
  document.getElementById('f-confirm').value = '3';
  await clickKind('market');
  await clickKind('auction');
  ck('拍卖内容切回来还在', !!document.getElementById('f-confirm') && document.getElementById('f-confirm').value === '3', document.getElementById('f-confirm') ? document.getElementById('f-confirm').value : 'no form');
  ck('两侧内容互不覆盖', !!document.getElementById('f-aucmode') && document.getElementById('f-price').value === '50', 'auc-side price=' + document.getElementById('f-price').value);

  // ---- 关闭窗口才释放草稿 ----
  document.getElementById('m-close').click();
  await wait(120);
  ck('关闭窗口草稿已释放', !S.modal, S.modal ? 'still open' : 'closed');
  openAddModal();
  await wait(220);
  ck('重新打开回到默认', !document.getElementById('f-price') && S.modal.form.targetPrice === 50, S.modal.form.targetPrice);
  document.getElementById('m-close').click();
  await wait(120);

  document.querySelector('[data-tab="detail"]').click();
  await wait(50);

  // ---- 侧栏选择 ----
  document.querySelectorAll('#target-list .card')[1].click();
  await wait(80);
  ck('切换监控目标', S.selectedId === 't2' && q('.detail-title h2').textContent.includes('B'));
  document.querySelectorAll('#target-list .card')[0].click();
  await wait(80);

  // ---- 开关（点击轨道 → input 状态翻转） ----
  const tg = document.getElementById('tg-enabled');
  const before = tg.checked;
  tg.closest('.switch').querySelector('.track').click();
  await wait(50);
  ck('开关点击翻转', tg.checked !== before, before + ' -> ' + tg.checked);

  // ---- 走势图悬停 ----
  const box = document.getElementById('chart-box');
  ck('走势图已渲染', !!(box && box.querySelector('svg path')));
  const svg = box && box.querySelector('svg');
  const rect = svg ? svg.getBoundingClientRect() : { left: 0, width: 0, top: 0 };
  box.dispatchEvent(new MouseEvent('mousemove', { clientX: rect.left + rect.width * 0.6, clientY: rect.top + 60, bubbles: true }));
  await wait(80);
  ck('悬停出提示', document.getElementById('chart-tip').style.opacity === '1', document.getElementById('chart-tip').style.opacity);

  // ---- 错开入场：只在新选目标时播放一次 ----
  S.selectedId = 't1'; S.animKey = null; renderDetail();
  await wait(60);
  const anim1 = getComputedStyle(document.querySelector('#pane-detail .stat')).animationName;
  await wait(760);
  renderDetail(); await wait(60);
  const anim2 = getComputedStyle(document.querySelector('#pane-detail .stat')).animationName;
  ck('错开入场只播一次', anim1 === 'rise' && anim2 !== 'rise', anim1 + ' / ' + anim2);

  // ---- 字段说明：'!' 图标 + 悬停气泡 ----
  document.querySelector('[data-tab="settings"]').click();
  await wait(500);
  const infos = document.querySelectorAll('#pane-settings .info');
  ck('设置页生成说明图标', infos.length >= 20, infos.length);
  const hiddenHints = Array.prototype.filter.call(
    document.querySelectorAll('#pane-settings .hint'),
    (h) => getComputedStyle(h).display === 'none'
  ).length;
  ck('灰色说明文字已隐藏', hiddenHints >= 20, hiddenHints);
  const probe = infos[0];
  probe.dispatchEvent(new MouseEvent('mouseenter'));
  await wait(60);
  ck('气泡与图标同时延迟', !document.querySelector('.tip.show') && !probe.classList.contains('on'));
  await wait(320);
  const bubble = document.querySelector('.tip');
  ck('气泡出现时图标同时亮', !!bubble && bubble.classList.contains('show') && probe.classList.contains('on') && bubble.textContent.length > 0, bubble ? bubble.textContent.slice(0, 18) : 'none');
  const origin = getComputedStyle(bubble).transformOrigin.split(' ');
  const oy = parseFloat(origin[1]);
  const flipped = bubble.classList.contains('flip');
  ck('气泡原点在贴边那一侧', flipped ? Math.abs(oy) < 1.5 : Math.abs(oy - bubble.offsetHeight) < 1.5, getComputedStyle(bubble).transformOrigin);
  probe.dispatchEvent(new MouseEvent('mouseleave'));
  await wait(240);
  ck('气泡与图标同时收回', !document.querySelector('.tip.show') && !probe.classList.contains('on'));

  const lblOf = (id) => {
    const l = document.getElementById(id).closest('.field').querySelector('label');
    return ((l.firstChild && l.firstChild.nodeValue) || '').trim();
  };
  ck('账号标签改为（发件人）', lblOf('s-smtp-user') === '账号（发件人）', lblOf('s-smtp-user'));
  ck('收件人只保留标签', lblOf('s-smtp-to') === '收件人', lblOf('s-smtp-to'));
  ck('账号不再有感叹号', !document.getElementById('s-smtp-user').closest('.field').querySelector('.info'));
  ck('私聊文案语言设置已移除', !document.getElementById('s-whisper-lang') && !document.getElementById('s-ui-lang')?.closest('.field')?.querySelector('#s-whisper-lang'));

  // 弹窗里的说明同样转成图标
  openAddModal();
  await wait(120);
  S.modal.selected = { slug: 'item_a', id: 'i1', zh: '物品 A', en: 'Item A' };
  document.getElementById('m-form-wrap').innerHTML = renderRuleForm();
  bindRuleForm();
  await wait(200);
  ck('弹窗说明也转图标', document.querySelectorAll('#modal-root .info').length >= 4, document.querySelectorAll('#modal-root .info').length);
  document.getElementById('m-close').click();
  await wait(80);
  document.querySelector('[data-tab="detail"]').click();
  await wait(80);

  // ---- 磁吸已移除，主按钮改为悬停放大 ----
  const addBtn = document.getElementById('btn-add');
  ck('磁吸已移除', document.querySelectorAll('.btn.magnetic').length === 0 && !/translate3d/.test(getComputedStyle(addBtn).transform), getComputedStyle(addBtn).transform);
  ck('主按钮悬停放大带过渡', /transform/.test(getComputedStyle(addBtn).transitionProperty), getComputedStyle(addBtn).transitionProperty);
  ck('卡片上浮是过渡而非瞬移', parseFloat(getComputedStyle(document.querySelector('.card')).transitionDuration) >= 0.2, getComputedStyle(document.querySelector('.card')).transitionDuration);

  // ---- 主题往返 ----
  const bgVar = () => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  applyTheme('light', { skipRender: true });
  const lightBg = bgVar();
  applyTheme('dark', { skipRender: true });
  const darkBg = bgVar();
  ck('主题切换生效', lightBg !== darkBg, lightBg + ' / ' + darkBg);
  ck('浅色下拉不起白字', (() => { applyTheme('light', { skipRender: true }); const c = cs(q('.tab'), 'color'); applyTheme('dark', { skipRender: true }); return c !== 'rgb(231, 238, 247)'; })(), '');

  // ---- 语言往返 ----
  applyLanguage('en', { silent: true, skipRender: true });
  renderAll(); applyI18n();
  await wait(120);
  ck('英文标签页', document.querySelector('.tab.active').textContent.trim() === 'Detail', document.querySelector('.tab.active').textContent.trim());
  ck('英文按钮', document.getElementById('btn-add').textContent.includes('New monitor'), document.getElementById('btn-add').textContent);
  const cjk = (window.WFMi18nEngine.collectCJK() || []).filter((s) => !/物品|Item A/.test(s));
  ck('英文无漏翻', cjk.length === 0, JSON.stringify(cjk.slice(0, 6)));
  applyLanguage('zh', { silent: true, skipRender: true });
  renderAll(); applyI18n();
  await wait(120);
  ck('切回中文', document.querySelector('.tab.active').textContent.trim() === '监控详情', document.querySelector('.tab.active').textContent.trim());

  // ---- 溢出检查 ----
  const overflow = [];
  document.querySelectorAll('.sidebar *').forEach((el) => {
    if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === 'visible') {
      overflow.push((el.className || el.tagName) + ':' + el.scrollWidth + '>' + el.clientWidth);
    }
  });
  ck('侧栏无横向溢出', overflow.length === 0, overflow.slice(0, 4).join(', '));
  ck('页面无横向滚动', document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1, document.documentElement.scrollWidth + '/' + document.documentElement.clientWidth);

  // ---- 维护区的更新入口：没确认新版本之前按钮必须是灰的 ----
  S.tab = 'settings';
  renderAll();
  await wait(700);
  ck('维护区有更新入口', !!document.getElementById('s-goto-update') && !!document.getElementById('s-update-line'));
  ck('未确认新版本前「前往更新」不可点', document.getElementById('s-goto-update').disabled === true);
  ck('更新状态有文案', (document.getElementById('s-update-line').textContent || '').trim().length > 0,
    document.getElementById('s-update-line').textContent);

  // ---- 自动调度：表单在「优先级分段」与「固定间隔」之间切换 ----  S.settings = { ...(S.settings || {}), schedule: { auto: true } };
  openAddModal();
  await wait(120);
  S.modal.selected = { slug: 'item_a', id: 'i1', zh: '物品 A', en: 'Item A' };
  document.getElementById('m-form-wrap').innerHTML = renderRuleForm();
  bindRuleForm();
  await wait(160);
  ck('自动调度下表单显示优先级', !!document.getElementById('f-priority') && !document.getElementById('f-interval'),
    'prio=' + !!document.getElementById('f-priority') + ' interval=' + !!document.getElementById('f-interval'));
  const prioBtns = document.querySelectorAll('#f-priority button');
  ck('优先级三档', prioBtns.length === 3, prioBtns.length);
  document.querySelector('#f-priority button[data-v="high"]').click();
  await wait(80);
  ck('点高档后档位写进表单', S.modal.form.priority === 'high', S.modal.form.priority);
  ck('高档有选中态', !!document.querySelector('#f-priority button.on[data-v="high"]'));

  S.settings.schedule = { auto: false };
  document.getElementById('m-form-wrap').innerHTML = renderRuleForm();
  ck('关闭自动调度后回到间隔输入框', !!document.getElementById('f-interval') && !document.getElementById('f-priority'),
    'interval=' + !!document.getElementById('f-interval'));

  // ---- v1.2.1 配额分配制的可见性：卡片显示「档位 · 秒数」，详情页写明自适应 ----
  S.settings.schedule = { auto: true };
  const t0 = S.targets[0];
  t0.schedule = { mode: 'auto', tier: 'normal', baseSec: 14, effectiveSec: 14, matched: false, near: false, reason: null };
  S.selectedId = t0.id;
  S.tab = 'detail';
  renderAll();
  await wait(120);
  ck('卡片间隔胶囊带档位（中 · 14s）', /中 · 14s/.test(document.querySelector('.card .pill') ? document.body.textContent : ''),
    (document.querySelector('.card') || {}).textContent?.match(/中 · \d+s/)?.[0] || '');
  ck('详情页副标题写明按预算自适应', /按预算自适应/.test(document.body.textContent),
    (document.querySelectorAll('.stat small')[3] || {}).textContent || '');
  delete t0.schedule;
  S.settings.schedule = { auto: true };

  // ---- v1.3.0 挂单面板：精确撑满 / 无「前 10」/ 放大收起 ----
  S.selectedId = 't1';
  S.tab = 'detail';
  S.ordersExpand = { id: null, on: false };
  S.detailWant = 0;
  S.detailOrders = { id: null, sig: '', rows: [], total: 0, loading: false };
  renderTabs();
  renderDetail();
  await wait(200);
  const paneEl = document.getElementById('pane-detail');
  const ordersPanel = document.getElementById('orders-panel');
  const ordersBody = document.getElementById('orders-body');
  const paneRect = paneEl.getBoundingClientRect();
  const panelRect = ordersPanel.getBoundingClientRect();
  ck('挂单面板底边贴住详情页底部（≤2px）', Math.abs(panelRect.bottom - (paneRect.bottom - parseFloat(getComputedStyle(paneEl).paddingBottom || 0))) <= 2,
    Math.round(panelRect.bottom) + ' vs ' + Math.round(paneRect.bottom));
  ck('详情页不出现页面级滚动条', paneEl.scrollHeight <= paneEl.clientHeight + 1,
    paneEl.scrollHeight + '/' + paneEl.clientHeight);
  ck('标题已去掉「前 10」', !/前\s*10/.test(document.querySelector('#orders-panel .panel-head span').textContent),
    document.querySelector('#orders-panel .panel-head span').textContent);
  ck('放大图标在「最后更新」左侧',
    !!(document.getElementById('btn-orders-expand') &&
      document.getElementById('btn-orders-expand').compareDocumentPosition(document.getElementById('orders-note')) & Node.DOCUMENT_POSITION_FOLLOWING));
  ck('放大图标无边框', cs(document.getElementById('btn-orders-expand'), 'borderTopWidth') === '0px',
    cs(document.getElementById('btn-orders-expand'), 'borderTopWidth'));
  const bodyRows = () => Array.from(document.querySelectorAll('#orders-body tbody tr'));
  ck('未放大时没有「显示更多」', !document.querySelector('#orders-body .more-row'),
    document.querySelectorAll('#orders-body .more-row').length + ' more rows');
  ck('底部始终显示 x / n 条', /^\d+ \/ \d+ 条$/.test((document.getElementById('orders-foot') || {}).textContent.trim() || ''),
    (document.getElementById('orders-foot') || {}).textContent);
  ck('未放大时最后一栏是真实订单',
    bodyRows().length > 0 && !!bodyRows()[bodyRows().length - 1].querySelector('.copy-row'),
    bodyRows().length + ' rows');
  ck('未放大时行数 = 可用行数', bodyRows().length === S.detailRows,
    bodyRows().length + ' vs ' + S.detailRows);
  ck('行数按可用高度算（不是固定 10）', S.detailRows !== 10,
    'rows=' + S.detailRows + ' bodyH=' + ordersBody.clientHeight + ' rowH=' + S.detailRowH);
  const collapsedRows = bodyRows().length;

  // 展开：上方三块收起、面板铺满、图标切换
  document.getElementById('btn-orders-expand').click();
  await wait(520);
  const topEl = document.getElementById('detail-top');
  ck('展开后上方区块高度归零', topEl.getBoundingClientRect().height < 2, Math.round(topEl.getBoundingClientRect().height));
  ck('展开态标记已加', paneEl.classList.contains('is-expanded'));
  ck('展开后面板占满详情页', ordersPanel.getBoundingClientRect().height > paneRect.height * 0.8,
    Math.round(ordersPanel.getBoundingClientRect().height) + '/' + Math.round(paneRect.height));
  ck('展开后表体可滚动', cs(ordersBody, 'overflowY') === 'auto', cs(ordersBody, 'overflowY'));
  ck('收起图标已显示', getComputedStyle(document.querySelector('#btn-orders-expand .only-expanded')).display !== 'none');
  ck('详情页仍无页面级滚动条', paneEl.scrollHeight <= paneEl.clientHeight + 1);
  const expRows = bodyRows();
  ck('放大后「显示更多」在最后一栏', expRows.length > 0 && expRows[expRows.length - 1].classList.contains('more-row'),
    expRows.length + ' rows');
  ck('放大后仍显示 x / n 条', /^\d+ \/ \d+ 条$/.test((document.getElementById('orders-foot') || {}).textContent.trim() || ''),
    (document.getElementById('orders-foot') || {}).textContent);
  ck('放大后行数多于未放大时', expRows.length > collapsedRows, expRows.length + ' vs ' + collapsedRows);

  // 收起
  document.getElementById('btn-orders-expand').click();
  await wait(520);
  ck('收起后上方区块恢复', document.getElementById('detail-top').getBoundingClientRect().height > 40,
    Math.round(document.getElementById('detail-top').getBoundingClientRect().height));
  ck('收起后标记已移除', !paneEl.classList.contains('is-expanded'));
  ck('收起后「显示更多」消失', !document.querySelector('#orders-body .more-row'));

  // ---- v1.3.0 极矮窗口：只减行数，不换布局、不弹跳 ----
  {
    const realH = ordersBody.clientHeight;
    try {
      Object.defineProperty(ordersBody, 'clientHeight', { value: 12, configurable: true });
    } catch (_) {}
    syncDetailFit(true);
    ck('极矮窗口仍保留至少一行', S.detailRows === 1, 'rows=' + S.detailRows);
    ck('极矮窗口不切换布局模式（无弹跳）', !paneEl.classList.contains('no-fit'));
    const stable = S.detailRows;
    syncDetailFit(true); syncDetailFit(true); syncDetailFit(true);
    ck('连续测量结果稳定', S.detailRows === stable, S.detailRows + ' vs ' + stable);
    try { delete ordersBody.clientHeight; } catch (_) {}
    Object.defineProperty(ordersBody, 'clientHeight', { value: realH, configurable: true });
    syncDetailFit(true);
    ck('恢复正常高度后行数回来', S.detailRows > 1, 'rows=' + S.detailRows);
    delete ordersBody.clientHeight;
  }

  // 轮询重绘不会把展开态冲掉
  document.getElementById('btn-orders-expand').click();
  await wait(500);
  renderDetail();
  await wait(120);
  ck('轮询重绘后展开态保持', document.getElementById('pane-detail').classList.contains('is-expanded') &&
    document.getElementById('detail-top').getBoundingClientRect().height < 2);
  document.getElementById('btn-orders-expand').click();
  await wait(500);

  // ---- v1.3.0 复制文案：mod 带等级、遗物带精炼 ----
  const modTarget = { kind: 'market', nameZh: '膛线', nameEn: 'Serration', slug: 'serration' };
  const relicTarget = { kind: 'market', nameZh: '古纪 G1 遗物', nameEn: 'Lith G1 Relic', slug: 'lith_g1_relic' };
  const modOrder = { platinum: 80, quantity: 1, rank: 10, subtype: 'regular', type: 'sell', user: { name: 'P1', locale: 'en' } };
  const relicOrder = { platinum: 15, quantity: 1, subtype: 'radiant', type: 'sell', user: { name: 'P2', locale: 'en' } };
  const relicZh = { platinum: 15, quantity: 1, subtype: 'flawless', type: 'sell', user: { name: 'P3', locale: 'zh-hans' } };
  ck('mod 私聊带等级', /\(rank 10\)/.test(buildWhisper(modOrder, modTarget)), buildWhisper(modOrder, modTarget));
  ck('遗物私聊带精炼（英文）', /\(Radiant\)/.test(buildWhisper(relicOrder, relicTarget)), buildWhisper(relicOrder, relicTarget));
  ck('遗物私聊带精炼（中文）', /（?\(?无瑕\)?）?/.test(buildWhisper(relicZh, relicTarget)), buildWhisper(relicZh, relicTarget));
  ck('mod 不会误带精炼文案', !/Radiant|Intact/.test(buildWhisper(modOrder, modTarget)));

  // ---- v1.3.0 快速查询 ----
  document.querySelector('[data-tab="quick"]').click();
  await wait(200);
  ck('快速查询是第二个标签页', document.querySelectorAll('#tabs .tab')[1].dataset.tab === 'quick',
    document.querySelectorAll('#tabs .tab')[1].dataset.tab);
  ck('快速查询面板有搜索框', !!document.getElementById('q-search'));
  ck('快速查询默认显示引导空态', /选一个物品|Pick an item/.test(document.getElementById('q-table').textContent),
    document.getElementById('q-table').textContent.slice(0, 30));
  ck('快速查询面板高度自适应', !!document.querySelector('#pane-quick .quick-panel'));

  // 快速查询的筛选：出售/收购二选一 + 订单人群（游戏中/在线/全部），表头不再有「方向」
  {
    const qrow = (id, type, price, status) => ({
      id, type, platinum: price, quantity: 2, rank: 0, subtype: 'regular', perTrade: 1,
      updatedAt: new Date(Date.now() - 60000).toISOString(),
      user: { name: 'S' + id, slug: 's' + id, status, reputation: 10, locale: 'en' },
    });
    S.quick.selected = { slug: 'serration', zh: '膛线', en: 'Serration', qkind: 'item', tags: ['mod'], maxRank: 10 };
    S.quick.mode = 'market';
    S.quick.filter = 'sell';
    S.quick.buyer = 'ingame';
    S.quick.shown = 200;
    S.quick.data = {
      source: 'http',
      sell: [qrow('a', 'sell', 10, 'ingame'), qrow('b', 'sell', 11, 'online'), qrow('c', 'sell', 12, 'offline')],
      buy: [qrow('d', 'buy', 5, 'ingame'), qrow('e', 'buy', 4, 'offline')],
    };
    paintQuickResults();
    paintQuickHead();
    paintQuickTable();
    await wait(140);
    ck('快速查询只有出售/收购两个方向', document.querySelectorAll('#q-filter button').length === 2,
      document.querySelectorAll('#q-filter button').length);
    ck('快速查询去掉了「全部」方向', !/全部/.test(document.querySelector('#q-filter').textContent),
      document.querySelector('#q-filter').textContent.trim());
    ck('快速查询有订单人群筛选', document.querySelectorAll('#q-buyer button').length === 3,
      document.querySelectorAll('#q-buyer button').length);
    ck('人群默认「游戏中」', S.quick.buyer === 'ingame' && document.querySelector('#q-buyer .on').textContent.trim() === '游戏中',
      (document.querySelector('#q-buyer .on') || {}).textContent);
    const ingameRows = document.querySelectorAll('#q-table tbody tr').length;
    ck('人群筛选生效（仅游戏中 = 1 行）', ingameRows === 1, ingameRows);
    ck('表头不再有方向列', !/方向/.test(document.querySelector('#q-table thead').textContent),
      document.querySelector('#q-table thead').textContent.trim());
    document.querySelector('#q-buyer [data-qv="all"]').click();
    await wait(80);
    const allRows = document.querySelectorAll('#q-table tbody tr').length;
    ck('切到「全部」人群后行数变多', allRows > ingameRows, allRows + ' vs ' + ingameRows);
    ck('切换人群不重新取数', !!S.quick.data && S.quick.data.source === 'http');
    // 紫卡模式也要有人群筛选
    S.quick.mode = 'auction';
    S.quick.data = { source: 'http', total: 2, rows: [
      { id: 'x1', platinum: 100, reRolls: 1, mastery: 8, attributes: [], created: new Date().toISOString(), user: { name: 'A', status: 'ingame', locale: 'en' } },
      { id: 'x2', platinum: 90, reRolls: 2, mastery: 9, attributes: [], created: new Date().toISOString(), user: { name: 'B', status: 'offline', locale: 'en' } },
    ] };
    S.quick.buyer = 'ingame';
    paintQuickHead();
    paintQuickTable();
    await wait(80);
    ck('紫卡模式也有人群筛选', document.querySelectorAll('#q-buyer button').length === 3);
    ck('紫卡人群筛选生效（仅游戏中 = 1 行）', document.querySelectorAll('#q-table tbody tr').length === 1,
      document.querySelectorAll('#q-table tbody tr').length);
    S.quick.buyer = 'ingame';
    S.quick.mode = 'market';
    S.quick.selected = null;
    S.quick.data = null;
    paintQuickHead();
    paintQuickTable();
  }
  document.querySelector('[data-tab="detail"]').click();
  await wait(120);

  // ---- v1.3.0 等级 / 精炼控件 ----
  S.tab = 'detail';
  renderTabs();
  openAddModal();
  await wait(200);
  S.modal.selected = { slug: 'serration', id: 'i-mod', zh: '膛线', en: 'Serration', tags: ['mod'], maxRank: 10, subtypes: ['regular'] };
  document.getElementById('m-form-wrap').innerHTML = renderRuleForm();
  bindRuleForm();
  await wait(120);
  const rankSel = document.getElementById('f-rank');
  ck('mod 目标出现等级下拉', !!rankSel && !document.getElementById('f-subtype'));
  ck('等级下拉含「不限」+ 0..10 共 12 项', rankSel && rankSel.options.length === 12, rankSel ? rankSel.options.length : 0);
  rankSel.value = '10';
  syncForm();
  ck('等级选择写进表单状态', S.modal.form.rankFilter === 10, String(S.modal.form.rankFilter));
  const payloadRank = collectForm();
  ck('提交体带上 rankFilter', payloadRank && payloadRank.rankFilter === 10);
  ck('提交体带上物品等级上限', payloadRank && payloadRank.maxRank === 10);

  S.modal.selected = { slug: 'lith_g1_relic', id: 'i-relic', zh: '古纪 G1 遗物', en: 'Lith G1 Relic', tags: ['relic'], maxRank: null, subtypes: ['intact', 'exceptional', 'flawless', 'radiant'] };
  document.getElementById('m-form-wrap').innerHTML = renderRuleForm();
  bindRuleForm();
  await wait(120);
  const subSel = document.getElementById('f-subtype');
  ck('遗物目标出现精炼下拉', !!subSel && !document.getElementById('f-rank'));
  ck('精炼下拉 4 档 + 不限', subSel && subSel.options.length === 5, subSel ? subSel.options.length : 0);
  subSel.value = 'radiant';
  syncForm();
  ck('精炼选择写进表单状态', S.modal.form.subtypeFilter === 'radiant', String(S.modal.form.subtypeFilter));

  document.getElementById('m-close').click();
  await wait(120);

  // ---- 新面板的英文残留：切到 EN 后渲染快速查询 + 详情挂单，扫一遍中文 ----
  applyLanguage('en', { silent: true });
  await wait(260);
  const qrow = (i, price) => ({
    id: 'qr' + i,
    type: 'sell',
    platinum: price,
    quantity: 2,
    rank: i,
    subtype: 'regular',
    perTrade: 1,
    updatedAt: new Date(Date.now() - 60000).toISOString(),
    user: { name: 'S' + i, slug: 's' + i, status: 'ingame', reputation: 100 - i, locale: 'en' },
  });
  S.quick.selected = { slug: 'serration', zh: '膛线', en: 'Serration', qkind: 'item', tags: ['mod'], maxRank: 10 };
  S.quick.mode = 'market';
  S.quick.data = { source: 'http', sellCount: 4, buyCount: 2, sell: [qrow(0, 10), qrow(1, 11), qrow(2, 12), qrow(3, 13)], buy: [qrow(4, 5), qrow(5, 4)] };
  S.tab = 'quick';
  renderTabs();
  renderQuick();
  await wait(200);
  const cjkIn = (el) => {
    const out = [];
    const CJK = /[\u4e00-\u9fa5]/;
    const scan = (n) => {
      if (!n) return;
      if (n.nodeType === 3) {
        const t = n.nodeValue.trim();
        if (t && CJK.test(t)) out.push(t);
        return;
      }
      if (n.nodeType !== 1) return;
      for (const a of ['placeholder', 'title', 'aria-label']) {
        const v = n.getAttribute && n.getAttribute(a);
        if (v && CJK.test(v)) out.push('@' + a + ': ' + v);
      }
      for (const c of n.childNodes) scan(c);
    };
    scan(el);
    return out;
  };
  const cjkQuick = cjkIn(document.getElementById('pane-quick'));
  ck('快速查询英文无残留中文', cjkQuick.length === 0, cjkQuick.slice(0, 6).join(' | '));

  S.tab = 'detail';
  renderTabs();
  renderDetail();
  await wait(260);
  const cjkDetail = cjkIn(document.getElementById('pane-detail'));
  ck('详情挂单面板英文无残留中文', cjkDetail.length === 0, cjkDetail.slice(0, 6).join(' | '));
  applyLanguage('zh', { silent: true });
  await wait(200);

  return R;
})()`;

fs.writeFileSync(evalFile, SCRIPT, 'utf8');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const res = spawnSync(
  electron,
  ['.', `--user-data-dir=${dataDir}`, '--screenshot=' + path.join(tmpDir, 'test-ui.png'), '--screenshot-wait=2200', `--screenshot-eval-file=${evalFile}`, '--disable-gpu', '--no-sandbox'],
  { cwd: root, env, encoding: 'utf8', timeout: 180000 }
);

const out = `${res.stdout || ''}${res.stderr || ''}`;
const line = out.split('\n').find((l) => l.includes('EVAL RESULT:'));
if (!line) {
  console.error(out.slice(-2500));
  process.exit(1);
}
const rows = JSON.parse(line.slice(line.indexOf('EVAL RESULT:') + 13).trim());
let bad = 0;
for (const r of rows) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.extra ? ' — ' + r.extra : ''}`);
  if (!r.ok) bad += 1;
}
console.log(`\n${rows.length - bad}/${rows.length} passed`);
process.exit(bad ? 1 : 0);
