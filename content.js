/* 雨课堂连播助手 · content.js
 * 功能：自动点播放 → 切到设定倍速（默认 2x）→ 播完静置等平台记录 → 自动切下一节未完成课时
 * 说明：
 *  - 目录识别不靠固定类名：按“同一父容器下、纵向排列的一组条目”做结构推断
 *  - 完成状态优先读文字，其次读右侧小图标的颜色（蓝/紫/绿=已完成，黄/橙/红=学习中，灰=未开始）
 *  - 结束判定不提前：真的播到最后一刻；播完先静置（平台上报有延迟），目录打勾后立刻切
 *  - 黑屏还没挂出 <video> 时：专门去点画面中间的大播放键，避免“只跳转不播放”
 *  - 防误触：点击冷却、切课冷却、连续 12 次切课失败自动熔断
 *  - 倍速：优先模拟用户点播放器自带的倍速菜单；点不到时才直接改 playbackRate 兜底
 *  - 全程不写 muted / volume / currentTime，不覆盖页面任何函数，不向控制台输出
 */
(() => {
  'use strict';
  if (window.__capAutoplayLoaded) return;
  window.__capAutoplayLoaded = true;

  let IS_TOP = false;
  try { IS_TOP = (window.top === window); } catch (e) { IS_TOP = false; }

  /* ======================= 常量 / 配置 / 运行状态 ======================= */
  const CFG_KEY = 'cap_cfg_v1';
  const CMD_KEY = 'cap_cmd_v1';
  const DEF = { enabled: true, speed: 2, holdAfterEnd: 10, waitAfterSwitch: 8, resumeOnPause: true, resumeDelay: 6 };
  let CFG = Object.assign({}, DEF);

  // 同一门课在“课程总览页”和“视频页”里的网址不同，但都带同一个课程数字编号
  function courseCidFromPath(p) {
    p = String(p || '');
    let m = p.match(/\/pro\/lms\/[^/]+\/(\d+)\/studycontent/);
    if (m) return 'c' + m[1];
    m = p.match(/\/lms-graph\/(\d+)\/video\//);
    if (m) return 'c' + m[1];
    m = p.match(/\/lms-graph\/(\d+)/);
    if (m) return 'c' + m[1];
    return '';
  }
  function courseScopeId() {
    let p = '';
    try { p = String(location.pathname || ''); } catch (e) {}
    const cid = courseCidFromPath(p);
    if (cid) return cid;
    return p.split('/').slice(0, 4).join('/') || 'root';
  }
  // 当前页面对应的课程编号（c+数字）；非课程页返回空串，用于只拦“同一门课”的其它标签页
  function currentCourseCid() {
    try {
      const cid = courseCidFromPath(String(location.pathname || ''));
      return cid || '';
    } catch (e) { return ''; }
  }

  const FID = IS_TOP ? 'top' : ('f' + Math.random().toString(36).slice(2, 8));
  // 每个页面实例一个唯一编号（不能用 sessionStorage：window.open 新标签页会复制一份 opener 的 sessionStorage）
  const TABID = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const STATE_KEY = 'cap_state_' + (IS_TOP ? TABID : FID);
  const DIAG_KEY = 'cap_diag_' + TABID + '_' + FID;
  const DONE_KEY = 'cap_done_v3:' + location.host + ':' + courseScopeId();
  const LEASE_KEY = 'cap_lease_v1';
  const ORIGIN_KEY = 'cap_origin_v1';
  const STUDY_KEY = 'cap_study_v1';
  // 自动跨课程 / 跨专题
  const PILOT_KEY = 'cap_pilot_v1';
  const LEADER_KEY = 'cap_leader_v1';
  const ACTIVE_KEY = 'cap_active_v1';

  function pathOfUrl(u) {
    try { return new URL(String(u || ''), location.href).pathname; } catch (e) { return String(u || '').split('?')[0].split('#')[0]; }
  }
  function normPilot(v) {
    const base = { detailUrl: '', detailAt: 0, doneCourses: [], doneUrls: [], current: null, topicTried: [], topicKey: '', finished: false, ts: 0 };
    if (!v || typeof v !== 'object') return base;
    return {
      detailUrl: typeof v.detailUrl === 'string' ? v.detailUrl : '',
      detailAt: Number(v.detailAt) || 0,
      doneCourses: Array.isArray(v.doneCourses) ? v.doneCourses.slice(0, 400) : [],
      doneUrls: Array.isArray(v.doneUrls) ? v.doneUrls.slice(0, 400) : [],
      current: (v.current && typeof v.current === 'object' && v.current.key) ? v.current : null,
      topicTried: Array.isArray(v.topicTried) ? v.topicTried.slice(0, 60) : [],
      topicKey: typeof v.topicKey === 'string' ? v.topicKey : '',
      finished: !!v.finished,
      ts: Number(v.ts) || 0
    };
  }
  let PILOT = normPilot(null);
  function pilotSave() {
    PILOT.ts = Date.now();
    sSet({ [PILOT_KEY]: PILOT });
  }

  const S = {
    posIdx: -1,            // 上一次点过的课时下标（内存变量，刷新归零）
    lastClickedText: '',   // 上一次点过的课时文字
    lastNavAt: 0,          // 上次切课时间
    endedSignal: 0,        // 本次播完信号时间
    endedSignalSince: 0,
    pausedSince: 0,
    resumeTries: 0,
    startTries: 0,         // 无视频时点大播放键的次数
    startClickAt: 0,
    lastStartClickGlobal: 0,
    autoPlayUntil: 0,      // 这段时间内恢复播放不需要等“暂停延迟”
    navStreak: 0,
    navHalted: false,
    lastProgressAt: 0,
    lastCt: -1,
    lastVideo: null,
    lastPlayClickAt: 0,
    lastPubAt: 0,
    status: '初始化…',
    allDone: false,
    speedUiAt: 0,
    speedMiss: 0,
    speedBtnAt: 0,
    rateFailSince: 0,
    lockSentAt: 0,
    lockSyncAt: 0,
    lastUnlockAt: 0,
    startLastPos: '',
    startPosAt: 0,
    startTotal: 0,
    href: '',              // 上一次看到的网址（用于发现单页应用内的换课时）
    curTitle: '',          // 当前正在播的课时标题（跟着目录里高亮项走）
    otherLease: null,      // 另一个标签页的“正在播放”心跳
    leaseOwned: false,
    lastLeaseAt: 0,
    lastReloadAt: 0,
    origin: null,          // 进入本节视频前所在的目录页（播完可返回）
    standby: false,        // 单独视频页播完后待机
    soloDone: false,
    waitSince: 0,          // 视频页等首帧的起始时间
    sawOtherAt: 0,         // 看到“另一标签页在播”的时间
    studyTab: null,        // 还开着的课程目录标签页心跳
    lastStudyAt: 0,
    studyOwned: false,
    returned: false,
    // 自动跨课程 / 跨专题
    pageLoadAt: Date.now(),
    courseFinished: false,
    goClickAt: 0,
    goClickKey: '',
    goClickTitle: '',
    goTries: {},
    skipKeys: {},
    tabSwitchAt: 0,
    tabSwitchTarget: '',
    tabSwitchText: '',
    tabSigBefore: null,
    tabClickCount: 0,
    detailFlowAt: 0,
    leader: null,
    leaderWriteAt: 0,
    claimPending: true,
    activeCourse: null,
    lastActiveAt: 0,
    activeOwned: false,
    projScanAt: 0,
    projClickAt: 0,
    projTries: 0
  };
  let clickedAt = new WeakMap();     // 切课时整体重置
  const longGuard = new WeakMap();   // 长期冷却（倍速按钮等）
  let lastNonce = '';
  let doneTexts = new Set();         // 本次学完的课时（防状态识别不出来时重播）

  /* ======================= 存储封装（只用 storage.local） ======================= */
  function sSet(obj, cb) {
    try { chrome.storage.local.set(obj, () => { void chrome.runtime.lastError; cb && cb(); }); } catch (e) { cb && cb(); }
  }
  function sGet(keys, cb) {
    try { chrome.storage.local.get(keys, (d) => { void chrome.runtime.lastError; cb && cb(d || {}); }); } catch (e) { cb && cb({}); }
  }
  function sRemove(keys) {
    try { chrome.storage.local.remove(keys, () => { void chrome.runtime.lastError; }); } catch (e) {}
  }
  function rememberDone(t) {
    if (!t || doneTexts.has(t)) return;
    doneTexts.add(t);
    const arr = Array.from(doneTexts);
    if (arr.length > 500) arr.splice(0, arr.length - 500);
    sSet({ [DONE_KEY]: arr });
  }

  /* ======================= 与 mainworld.js 通信（媒体状态锁 / 防切屏） ======================= */
  function mainWorldReady() {
    try { return document.documentElement.getAttribute('data-cap-main') === '1'; } catch (e) { return false; }
  }
  function postMain(type, payload) {
    try { window.postMessage(Object.assign({ __capMain: true, type }, payload || {}), '*'); } catch (e) {}
  }
  function postLock() {
    const rate = Number(CFG.speed) || 1;
    postMain('lock', { rate, antiPause: true });
    S.lockSentAt = Date.now();
  }
  function syncMainWorld() {
    if (!mainWorldReady()) return;
    if (CFG.enabled) postLock(); else postMain('unlock');
  }

  /* ======================= 基础小工具 ======================= */
  // 行文本：按可见排版把相邻单元格用空格隔开。
  // textContent 会把相邻单元格“必修 | 20 | 0%”粘成“…必修200%…”，百分比检查会误当成 200% 已完成。
  function normTextSpaced(el) {
    let s = '';
    try { if (el && typeof el.innerText === 'string') s = el.innerText; } catch (e) {}
    if (!s) s = normText(el);
    return cleanText(s);
  }
  function cleanText(t) {
    return String(t == null ? '' : t).replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim();
  }
  function normText(el) {
    try { return cleanText(el.textContent || ''); } catch (e) { return ''; }
  }
  function shortText(t, n) {
    const s = cleanText(t);
    const m = n || 20;
    return s.length > m ? s.slice(0, m) + '…' : s;
  }
  function getClassName(el) {
    if (!el) return '';
    const c = el.className;
    if (typeof c === 'string') return c;
    if (c && typeof c.baseVal === 'string') return c.baseVal;
    try { return el.getAttribute('class') || ''; } catch (e) { return ''; }
  }
  function isVisible(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    let r;
    try { r = el.getBoundingClientRect(); } catch (e) { return false; }
    if (r.width < 1 || r.height < 1) return false;
    try {
      if (el.checkVisibility && !el.checkVisibility({ contentVisibilityAuto: true, opacityProperty: false, visibilityProperty: true })) return false;
    } catch (e) {}
    return true;
  }

  /* 顶部/侧边全局导航（站点菜单、工作台侧栏）不是页内标签或课时，别把它们当成专题标签/课时列表 */
  const GLOBAL_NAV_TAG_RE = /^(NAV|ASIDE)$/;
  const GLOBAL_NAV_CLS_RE = /(^|[\s_-])(sidebar|side-?bar|sider|side-?menu|side-?nav|global-?nav|top-?nav|top-?bar|topbar|navbar|app-?nav|main-?nav|app-?header|global-?header|site-?header|layout-?header|layout-?menu|left-?menu|left-?nav)([\s_-]|$)/i;
  function inGlobalNav(el) {
    let n = el;
    for (let d = 0; d < 8 && n && n !== document.body && n.nodeType === 1; d++, n = n.parentElement) {
      if (GLOBAL_NAV_TAG_RE.test(n.tagName)) return true;
      try { if ((n.getAttribute('role') || '') === 'navigation') return true; } catch (e) {}
      if (GLOBAL_NAV_CLS_RE.test(getClassName(n))) return true;
      let id = '';
      try { id = n.id || ''; } catch (e) {}
      if (id && GLOBAL_NAV_CLS_RE.test(id)) return true;
    }
    return false;
  }
  // 导航/总览类文字：不能当专题标签，也不能当课时条目（如“全部资源包 0”“培训班总览”）
  const NAV_TEXT_BLOCK_RE = /资源包|培训班总览|项目总览|课程总览|专题总览|学习总览|数据概览|学习统计|学习记录|我的培训|培训项目|公告|证书|工作台|首页|个人中心|消息通知|帮助中心|返回列表|退出登录/;
  const NAV_ITEM_TEXT_RE = /^(全部资源包|收藏资源包|我的资源包|全部课程|我的课程|全部项目|我的项目|全部专题|最近学习|我的收藏|资源包|项目|课程|首页|工作台)(\s*\d+)?$/;
  // 候选元素是否是一个“换页面”的链接（专题标签只能是页内切换，不能把人带走到别的页面）
  function navigatesAway(el) {
    let a = null;
    try { a = el.tagName === 'A' ? el : (el.closest ? el.closest('a[href]') : null); } catch (e) {}
    if (!a) return false;
    const h = a.getAttribute('href') || '';
    if (!h || h.charAt(0) === '#' || /^javascript:/i.test(h)) return false;
    try {
      const abs = new URL(a.href || h, location.href);
      if (abs.origin === location.origin && abs.pathname !== location.pathname) return true;
    } catch (e) {}
    return false;
  }

  /* ======================= 颜色 → 状态 ======================= */
  function parseColor(str) {
    if (!str) return null;
    const s = String(str).trim().toLowerCase();
    if (!s || s === 'none' || s === 'transparent' || s === 'currentcolor' || s === 'inherit' || s === 'initial') return null;
    let m = s.match(/^rgba?\(([^)]+)\)$/);
    if (m) {
      const p = m[1].split(/[,\s/]+/).filter(Boolean).map(parseFloat);
      if (p.length < 3 || !isFinite(p[0])) return null;
      return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
    }
    m = s.match(/^#([0-9a-f]{3,8})$/);
    if (m) {
      const h = m[1];
      if (h.length === 3 || h.length === 4) {
        return { r: parseInt(h[0] + h[0], 16), g: parseInt(h[1] + h[1], 16), b: parseInt(h[2] + h[2], 16), a: h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1 };
      }
      if (h.length === 6 || h.length === 8) {
        return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
      }
    }
    return null;
  }
  function rgbToHsl(c) {
    const r = c.r / 255, g = c.g / 255, b = c.b / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0;
    const l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
    }
    return { h, s, l, a: c.a == null ? 1 : c.a };
  }
  // 蓝/靛/紫/绿 → 已完成；黄/橙/红 → 学习中；浅灰 → 未开始
  function classifyColor(c) {
    if (!c) return 'unknown';
    const q = rgbToHsl(c);
    if (q.a < 0.15) return 'unknown';
    if (q.s < 0.22) return q.l > 0.45 ? 'none' : 'unknown';
    const h = q.h;
    if ((h >= 175 && h <= 285) || (h > 85 && h < 175)) return 'done';
    if ((h >= 25 && h <= 85) || h >= 330 || h < 25) return 'doing';
    return 'none';
  }
  function pickColor(el) {
    let cs = null;
    try { cs = getComputedStyle(el); } catch (e) { return null; }
    const raw = [];
    const tag = el.tagName.toLowerCase();
    if (tag === 'svg' || tag === 'path' || tag === 'use' || tag === 'circle' || tag === 'rect' || tag === 'i' || tag === 'em') {
      try {
        const f = el.getAttribute('fill');
        const st = el.getAttribute('stroke');
        if (f) raw.push(f);
        if (st) raw.push(st);
        const styleAttr = el.getAttribute('style') || '';
        const mf = styleAttr.match(/(?:fill|color|background(?:-color)?)\s*:\s*([^;]+)/i);
        if (mf) raw.push(mf[1]);
      } catch (e) {}
    }
    raw.push(cs.fill, cs.stroke, cs.backgroundColor, cs.color, cs.borderTopColor);
    let best = null, bestScore = -1;
    for (const s of raw) {
      const c = parseColor(s);
      if (!c) continue;
      if (c.a != null && c.a < 0.15) continue;
      const q = rgbToHsl(c);
      if (q.l > 0.96 || q.l < 0.08) continue;
      const sc = q.s * (1 - Math.abs(q.l - 0.55) * 0.8);
      if (sc > bestScore) { bestScore = sc; best = c; }
    }
    return best;
  }

  /* ======================= 课时状态判定 ======================= */
  function itemStatusIcon(item) {
    const out = [];
    let ir;
    try { ir = item.getBoundingClientRect(); } catch (e) { return out; }
    const cx = ir.left + ir.width / 2;
    let nodes;
    try { nodes = item.querySelectorAll('i,svg,span,em,img,div,b,use'); } catch (e) { return out; }
    let cnt = 0;
    for (const d of nodes) {
      if (++cnt > 40) break;
      let r;
      try { r = d.getBoundingClientRect(); } catch (e) { continue; }
      if (r.width < 6 || r.height < 6 || r.width > 38 || r.height > 38) continue;
      const ratio = r.width / r.height;
      if (ratio < 0.6 || ratio > 1.7) continue;
      if (r.left + r.width / 2 <= cx) continue;   // 只看条目的右半边（左半边是播放图标等）
      if (!isVisible(d)) continue;
      const c = pickColor(d);
      if (!c) continue;
      out.push({
        el: d,
        color: c,
        status: classifyColor(c),
        sat: rgbToHsl(c).s,
        right: r.right,
        tag: d.tagName.toLowerCase(),
        cls: getClassName(d).slice(0, 80),
        colorStr: 'rgb(' + Math.round(c.r) + ',' + Math.round(c.g) + ',' + Math.round(c.b) + ')'
      });
    }
    out.sort((a, b) => b.right - a.right);   // 最右侧优先
    return out;
  }
  function itemClassBag(el) {
    let s = getClassName(el);
    try {
      const kids = el.querySelectorAll('[class]');
      let n = 0;
      for (const k of kids) { if (++n > 25) break; s += ' ' + getClassName(k); }
    } catch (e) {}
    return s;
  }
  /* ======================= 单元类型标签（视频/图文/讨论/作业…） ======================= */
  const NODE_TYPE_RE = /^(视频|音频|图文|讨论|作业|测验|考试|文档|课件|PPT|直播|录播|阅读)$/;
  function safeQ(el, sel) {
    try { return el.querySelector(sel); } catch (e) { return null; }
  }
  function nodeTypeLabel(el) {
    let cands = [];
    try { cands = el.querySelectorAll('span,em,b,small,i,div'); } catch (e) { return ''; }
    let cnt = 0;
    for (const n of cands) {
      if (++cnt > 24) break;
      const t = normText(n);
      if (t && t.length <= 4 && NODE_TYPE_RE.test(t)) return t;
    }
    return '';
  }

  function itemStatus(el) {
    const lbl = nodeTypeLabel(el);
    if (lbl && lbl !== '视频' && lbl !== '音频') return 'skip';
    return itemStatusGeneric(el);
  }
  function itemStatusGeneric(el) {
    let t = '';
    try { t = normText(el); } catch (e) {}
    if (/已完成|已学完|已看完|已通过/.test(t)) return 'done';
    if (/学习中|进行中|正在学习|继续学习/.test(t)) return 'doing';
    if (/未开始|未学习|未完成|待学习|待完成/.test(t)) return 'none';
    // 图标颜色
    let icons = [];
    try { icons = itemStatusIcon(el); } catch (e) {}
    if (icons.length) {
      const colored = icons.filter(ic => ic.sat > 0.22);
      if (colored.length) {
        let anyDone = false;
        for (const ic of colored) if (ic.status === 'done') anyDone = true;
        if (anyDone) return 'done';
        return colored[0].status === 'doing' ? 'doing' : 'none';
      }
      return 'none';   // 只有灰色小图标 → 未开始
    }
    // class 特征
    const cls = itemClassBag(el);
    if (cls) {
      if (/el-icon-success|icon-success|icon-done|icon-complete|icon-finish|is-finished|is-done|is-complete/i.test(cls)) return 'done';
      if (/(^|[\s_-])(done|finished?|completed?|passed)([\s_-]|$)/i.test(cls) && !/undone|unfinished|incomplete|notdone|not-done|no-?done/i.test(cls)) return 'done';
      if (/el-icon-time|icon-time|icon-clock|learning|studying|is-doing/i.test(cls)) return 'doing';
      if (/noStart|no-start|un-start|unstart|not-start|notstart|undo/i.test(cls)) return 'none';
    }
    // 图标文件名
    try {
      const img = el.querySelector('img');
      if (img) {
        const src = (img.getAttribute('src') || img.src || '');
        if (/done|finish|complete|success|check|dui|pass/i.test(src)) return 'done';
        if (/doing|time|clock|progress|learn/i.test(src)) return 'doing';
        if (/undo|none|gray|grey|empty|wait|todo/i.test(src)) return 'none';
      }
    } catch (e) {}
    return 'unknown';
  }

  /* ======================= 站点专属规则 ======================= */
  /* 雨课堂新版学习空间（/ai-workspace/lms-graph/...）：每一章各自一个 .nav-item-list，
   * 小节条目是 .leaf-item，标题在 .leaf-item-title。
   * 状态画在 .leaf-item-status 里：.status-pie = 看过一部分(学习中)；.icon-yuanquangou = 已完成；空的 = 未开始。
   * 类型标签：视频/音频/图文/讨论/作业/测验/考试/文档/课件/PPT/直播/录播/阅读；带锁/未开放/已截止 = 跳过。
   * 旧版 /pro/lms 课程内容总览页：每一节是 .leaf-detail / .study-unit 一行，行内带“视频/图文…”图标和进度/完成文字。
   * 其余页面走下面的结构推断兜底。 */
  function yktLeafClassify(el) {
    const body = normText(el);
    const lbl = nodeTypeLabel(el);
    if (lbl && lbl !== '视频' && lbl !== '音频') return 'skip';
    let iconCls = '';
    try {
      const ic = el.querySelectorAll('i,svg,em,[class*="icon"]');
      let n = 0;
      for (const node of ic) {
        if (++n > 24) break;
        iconCls += ' ' + getClassName(node) + ' ' + (node.getAttribute('data-icon') || '');
      }
    } catch (e) {}
    if (/icon--suo|icon--lock|weikai|\block\b/i.test(iconCls) || /未开放|已锁定|已截止|已过期|已结束/.test(body)) return 'skip';
    if (/icon--taolun|taolun|icon--tuwen|tuwen|icon--zuoye|zuoye|icon--shijuan|shijuan|icon--kaoshi|kaoshi/i.test(iconCls)) return 'skip';
    const isVideo = lbl === '视频' || lbl === '音频' || /icon--shipin|shipin|video|play-circle|playcircle|bofang|media/i.test(iconCls);
    if (!isVideo) return itemStatusGeneric(el);   // 类型不明 → 用通用判定
    if (/已完成|已学完|已读完/.test(body)) return 'done';
    let clsSelf = '';
    try { clsSelf = getClassName(el); } catch (e) {}
    const activeCls = /(^|[\s_-])(is-active|active|current|selected|playing)([\s_-]|$)/i.test(clsSelf);
    const root = safeQ(el, '.leaf-item-status');
    let sub = '';
    let pie = false;
    if (root) {
      pie = !!safeQ(root, '.status-pie');
      if (!pie) {
        try {
          const ic = root.querySelectorAll('i,svg,em,img,[class*="icon"]');
          let n = 0;
          for (const node of ic) {
            if (++n > 10) break;
            sub += ' ' + getClassName(node) + ' ' + (node.getAttribute('xlink:href') || node.getAttribute('href') || '');
          }
        } catch (e) {}
        // 绿色对勾 = 已完成（即使这一节还高亮着，也必须算完成，否则播完会被再点一次）
        if (/yuanquangou|duigou|wancheng|chenggong|success|finish|complete|done|gou/i.test(sub)) return 'done';
      }
    }
    // 当前正在看的那一节（高亮且没有完成标记）→ 当作学习中
    if (activeCls) return 'doing';
    if (/学习中|进行中/.test(body)) return 'doing';
    if (root) {
      if (pie) return 'doing';
      if (sub) {
        if (/shizhong|clock|time|pie|half|ban|progress|doing|learning/i.test(sub)) return 'doing';
        return 'none';
      }
      return 'none';   // 状态区是空的 → 未开始
    }
    return 'none';
  }

  /* 旧版 /pro/lms 课程总览（studycontent）：一行一节。
   * 类型写在 <i class="icon--shipin / icon--tuwen / icon--taolun / icon--zuoye / ..."> 里；
   * 完成状态可能是行内文字（已完成 / 进行中 / 未开始 / 已截止）或 .progress-wrap 的百分比；
   * 带锁 i.icon--suo / “未开放” = 本节没开放。 */
  function iconBagOf(el) {
    let s = '';
    try {
      const list = el.querySelectorAll('i,svg,em,use,[class*="icon"],[class*="flag"]');
      let n = 0;
      for (const node of list) {
        if (++n > 30) break;
        s += ' ' + getClassName(node) + ' ' + (node.getAttribute('data-icon') || '') + ' ' + (node.getAttribute('xlink:href') || node.getAttribute('href') || '');
      }
    } catch (e) {}
    return s;
  }
  function yktProClassify(el) {
    const txt = normText(el);
    const bag = getClassName(el) + ' ' + iconBagOf(el);
    if (/icon--suo|icon-suo|icon--lock|weikai/i.test(bag) || /未开放|暂未开放|已截止|已过期|已结束|已锁定/.test(txt)) return 'skip';
    const lbl = nodeTypeLabel(el);
    if (lbl && lbl !== '视频' && lbl !== '音频') return 'skip';
    if (/icon--tuwen|icon--taolun|icon--zuoye|icon--kaoshi|icon--shijuan|icon--ketang|tuwen|taolun|zuoye|kaoshi/i.test(bag)) return 'skip';
    const isVideo = lbl === '视频' || lbl === '音频' || /icon--shipin|shipin|video|play/i.test(bag);
    const pw = safeQ(el, '.progress-wrap, .progress-text, .leaf-status, .study-status, .status');
    const ptxt = pw ? normText(pw) : '';
    const all = txt + ' ' + ptxt;
    if (/已完成|已学完|已看完|已通过|已读/.test(all)) return 'done';
    if (/进行中|学习中|正在学习|继续学习/.test(all)) return 'doing';
    if (/未开始|未完成|未学习|待学习|待完成/.test(all)) return 'none';
    const pct = ptxt.match(/(\d{1,3})%/);
    if (pct) return Number(pct[1]) >= 100 ? 'done' : (Number(pct[1]) > 0 ? 'doing' : 'none');
    let icons = [];
    try { icons = itemStatusIcon(el); } catch (e) {}
    if (icons.length) {
      const colored = icons.filter(ic => ic.sat > 0.22);
      if (colored.length) {
        if (colored.some(ic => ic.status === 'done')) return 'done';
        return colored[0].status === 'doing' ? 'doing' : 'none';
      }
    }
    if (isVideo) return 'none';
    return itemStatusGeneric(el);
  }

  // 以后若遇到其它页面结构，照这个格式补：{ match: '域名片段', path: /路径正则/, list: '目录容器', item: ['单条课时'], title: ['标题选择器'], classify: fn, expand: '折叠箭头选择器' }
  const SITE_RULES = [
    {
      match: 'yuketang.cn',
      path: /\/ai-workspace\/lms-graph\//,
      list: '.nav-item-list',
      item: '.leaf-item',
      title: ['.leaf-item-title'],
      classify: yktLeafClassify,
      expand: '.expand-icon'
    },
    {
      match: 'yuketang.cn',
      path: /\/pro\/lms\//,
      list: 'body',
      item: ['.leaf-detail', '.study-unit'],
      title: ['.leaf-title .title', '.leaf-title .fl.ellipsis', '.fl.text.ellipsis', '.fl.ellipsis', '.leaf-title', '.study-title', '.title'],
      classify: yktProClassify,
      allowSingle: true
    },
    {
      match: 'gdufemooc.cn',
      path: /\/ai-workspace\/lms-graph\//,
      list: '.nav-item-list',
      item: '.leaf-item',
      title: ['.leaf-item-title'],
      classify: yktLeafClassify,
      expand: '.expand-icon'
    },
    {
      match: 'gdufemooc.cn',
      path: /\/pro\/lms\//,
      list: 'body',
      item: ['.leaf-detail', '.study-unit'],
      title: ['.leaf-title .title', '.leaf-title .fl.ellipsis', '.fl.text.ellipsis', '.fl.ellipsis', '.leaf-title', '.study-title', '.title'],
      classify: yktProClassify,
      allowSingle: true
    },
    // 没有路径特征的其他雨课堂页面：只认 .leaf-item 目录
    {
      match: 'yuketang.cn',
      list: '.nav-item-list',
      item: '.leaf-item',
      title: ['.leaf-item-title'],
      classify: yktLeafClassify,
      expand: '.expand-icon'
    },
    {
      match: 'gdufemooc.cn',
      list: '.nav-item-list',
      item: '.leaf-item',
      title: ['.leaf-item-title'],
      classify: yktLeafClassify,
      expand: '.expand-icon'
    }
  ];
  function siteRuleFor(host) {
    let path = '';
    try { path = location.pathname || ''; } catch (e) {}
    for (const r of SITE_RULES) {
      if (host.indexOf(r.match) < 0) continue;
      if (r.path && !r.path.test(path)) continue;
      return r;
    }
    return null;
  }

  // 侧栏标题（“目 录 / 课程目录 …”）不是课时，永远不进目录清单
  const NAV_HEADER_RE = /^(目录|课程目录|章节目录|课程章节|章节列表|课时列表|全部课时|全部章节|课程内容|课程内容总览|学习内容|学习目录|学习内容总览)$/;
  function isNavHeader(text) {
    const t = cleanText(text).replace(/\s+/g, '');
    return !t || (t.length <= 10 && NAV_HEADER_RE.test(t));
  }
  function ruleTitle(el, rule) {
    const sels = Array.isArray(rule.title) ? rule.title : (rule.title ? [rule.title] : []);
    for (const s of sels) {
      const tn = safeQ(el, s);
      if (!tn) continue;
      const tt = normText(tn);
      if (tt) return tt;
    }
    return '';
  }
  function catalogByRule(rule) {
    const lists = Array.isArray(rule.list) ? rule.list : [rule.list];
    const itemSels = Array.isArray(rule.item) ? rule.item : [rule.item];
    const els = [];
    const containers = [];
    for (const listSel of lists) {
      let conts = [];
      try { conts = Array.from(document.querySelectorAll(listSel)); } catch (e) { continue; }
      for (const c of conts) {
        if (containers.indexOf(c) < 0) containers.push(c);
        for (const itemSel of itemSels) {
          let list = [];
          try { list = Array.from(c.querySelectorAll(itemSel)); } catch (e) {}
          for (const el of list) {
            if (!isVisible(el)) continue;
            if (isPanelEl(el)) continue;
            if (els.indexOf(el) >= 0) continue;
            let dup = false;
            for (const ex of els) { if (ex.contains(el) || el.contains(ex)) { dup = true; break; } }
            if (!dup) els.push(el);
          }
        }
      }
    }
    const items = [];
    for (const el of els) {
      const text = ruleTitle(el, rule) || normText(el);
      if (isNavHeader(text)) continue;
      let st = 'unknown';
      if (typeof rule.classify === 'function') {
        try { st = rule.classify(el); } catch (e) { st = 'unknown'; }
      }
      if (st === 'unknown') {
        try {
          if (rule.done && el.matches(rule.done)) st = 'done';
          else if (rule.undone && el.matches(rule.undone)) st = 'none';
        } catch (e) {}
      }
      if (st === 'unknown') st = itemStatus(el);
      items.push({ el, text, status: st });
    }
    if (items.length < 2 && !(rule.allowSingle && items.length === 1)) return null;
    let scope = null;
    try {
      const p0 = els[0] && els[0].parentElement;
      scope = (p0 && p0.parentElement && p0.parentElement !== document.body) ? p0.parentElement : (p0 || containers[0] || null);
    } catch (e) { scope = containers[0] || null; }
    return { items, scope, score: 999, single: items.length === 1 };
  }

  /* ======================= 目录结构推断 ======================= */
  const sgMemo = new WeakMap();
  function structureGroups(scope) {
    let sc = scope || document.body;
    if (!sc) return [];
    const now = Date.now();
    const hit = sgMemo.get(sc);
    if (hit && now - hit.at < 1500) return hit.res;
    let res = [];
    try { res = computeStructureGroups(sc); } catch (e) { res = []; }
    sgMemo.set(sc, { at: now, res });
    return res;
  }
  function scoreGroup(items, rects, winW, winH) {
    const n = items.length;
    let sumH = 0, sumW = 0, sumL = 0, sumT = 0, sumTl = 0;
    for (let i = 0; i < n; i++) {
      const r = rects[i];
      sumH += r.height; sumW += r.width; sumL += r.left; sumT += r.top;
      sumTl += cleanText(items[i].textContent).length;
    }
    const avgH = sumH / n;
    let varH = 0;
    for (let i = 0; i < n; i++) { const d = rects[i].height - avgH; varH += d * d; }
    const sdH = Math.sqrt(varH / n);
    const avgW = sumW / n, avgL = sumL / n, avgT = sumT / n, avgTl = sumTl / n;
    let clickable = 0, topInc = 0;
    for (let i = 0; i < n; i++) {
      const it = items[i];
      let cur = '';
      try { cur = getComputedStyle(it).cursor; } catch (e) {}
      if (cur === 'pointer' || it.tagName === 'A' || it.tagName === 'BUTTON' || (it.querySelector && it.querySelector('a,button,[role="button"]'))) clickable++;
      if (i > 0 && rects[i].top > rects[i - 1].top + 2) topInc++;
    }
    let score = n * 6 - sdH * 2.5;
    if (avgL < winW * 0.45) score += 28;        // 目录在左侧
    if (avgT < winH * 0.5) score += 8;
    score += (clickable / n) * 25;
    score += Math.min(30, avgW / 20);
    if (n >= 2 && topInc === n - 1) score += 16; // 垂直排列
    if (avgTl >= 5 && avgTl <= 45) score += 14;
    return score;
  }
  function computeStructureGroups(sc) {
    const winW = Math.max(innerWidth || 0, 600);
    const winH = Math.max(innerHeight || 0, 480);
    const byParent = new Map();
    let all;
    try { all = sc.querySelectorAll('*'); } catch (e) { return []; }
    let scanned = 0;
    for (const el of all) {
      if (++scanned > 9000) break;
      if (el.children.length > 4) continue;
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'SVG' || tag === 'PATH' || tag === 'USE' || tag === 'NOSCRIPT') continue;
      const txtRaw = el.textContent;
      if (!txtRaw) continue;
      const txt = cleanText(txtRaw);
      if (txt.length < 2 || txt.length > 90) continue;
      let r;
      try { r = el.getBoundingClientRect(); } catch (e) { continue; }
      if (r.height < 14 || r.height > 130 || r.width < 50) continue;
      if (r.width > winW * 0.98 && r.height > winH * 0.3) continue;
      if (isPanelEl(el)) continue;
      let dup = false;
      for (const c of el.children) {
        if (cleanText(c.textContent) === txt) { dup = true; break; }
      }
      if (dup) continue;
      if (!isVisible(el)) continue;
      const p = el.parentElement;
      if (!p) continue;
      let arr = byParent.get(p);
      if (!arr) { arr = []; byParent.set(p, arr); }
      arr.push(el);
    }
    const groups = [];
    const tryGroup = (items, parent) => {
      if (!items || items.length < 2) return;
      let rects;
      try { rects = items.map(it => it.getBoundingClientRect()); } catch (e) { return; }
      let minT = Infinity, maxT = -Infinity;
      for (const r of rects) { if (r.top < minT) minT = r.top; if (r.top > maxT) maxT = r.top; }
      if (maxT - minT < (items.length - 1) * 10) return;   // 不是纵向列表
      let sc2 = 0;
      try { sc2 = scoreGroup(items, rects, winW, winH); } catch (e) { return; }
      groups.push({ items: items.slice(), parent, score: sc2 });
    };
    for (const [p, items] of byParent) tryGroup(items, p);
    // 多章节：把同一容器下、分属多个子列表的条目合并成一组
    const byGrand = new Map();
    for (const [p, items] of byParent) {
      const g = p.parentElement;
      if (!g) continue;
      let arr = byGrand.get(g);
      if (!arr) { arr = []; byGrand.set(g, arr); }
      for (const it of items) arr.push(it);
    }
    for (const [g, items] of byGrand) {
      if (items.length >= 2) tryGroup(items, g);
    }
    // 多章节且每章各自一个同构列表容器（如雨课堂 .nav-item-list）：按"容器签名"跨容器合并
    const bySig = new Map();
    for (const [p, items] of byParent) {
      const sig = p.tagName + '|' + getClassName(p).trim();
      let o = bySig.get(sig);
      if (!o) { o = { items: [], parent: p, n: 0 }; bySig.set(sig, o); }
      o.n++;
      for (const it of items) o.items.push(it);
    }
    for (const o of bySig.values()) {
      if (o.n >= 2 && o.items.length >= 2) tryGroup(o.items, o.parent);
    }
    groups.sort((a, b) => b.score - a.score);
    return groups;
  }

  let scopeCache = { at: 0, el: null };
  function findCatalogScope() {
    const now = Date.now();
    if (now - scopeCache.at < 1500) return scopeCache.el;
    let best = null, bestScore = -1e9, tried = 0;
    const re = /^(课程目录|课程章节|章节目录|目录|章节列表|课时列表|课程列表|课程内容|全部课时|全部章节|学习目录)$/;
    let cands = [];
    try { cands = document.querySelectorAll('div,span,p,h1,h2,h3,h4,h5,h6,dt,strong,b,a,button,li,label'); } catch (e) { cands = []; }
    let cnt = 0;
    for (const el of cands) {
      if (++cnt > 2500) break;
      if (el.children.length > 0) continue;
      const raw = el.textContent;
      if (!raw || raw.length > 14) continue;
      const t = cleanText(raw);
      if (!re.test(t)) continue;
      if (!isVisible(el)) continue;
      tried++;
      let p = el, pick = null, sc = -1e9;
      for (let d = 0; d < 6 && p && p !== document.body && p !== document.documentElement; d++, p = p.parentElement) {
        const gs = structureGroups(p);
        if (gs.length && gs[0].items.length >= 2 && gs[0].score > sc) { sc = gs[0].score; pick = p; }
      }
      if (pick && sc > bestScore) { bestScore = sc; best = pick; }
      if (bestScore > 380 || tried >= 8) break;
    }
    scopeCache = { at: now, el: best };
    return best;
  }

  let catCache = { at: 0, val: null };
  let catScopeEl = null;
  function expandCollapsed(rule, now) {
    if (!rule || !rule.expand) return;
    if (now - (S.expandAt || 0) < 2500) return;
    let list = [];
    try { list = document.querySelectorAll(rule.expand); } catch (e) { return; }
    for (const el of list) {
      if (!isVisible(el) || isPanelEl(el)) continue;
      const c = getClassName(el);
      if (/\bis-expanded\b|expanded|is-open|\bopened\b/i.test(c)) continue;
      S.expandAt = now;
      try { el.click(); } catch (e) {}
      return;
    }
  }
  // 结构推断兜底时：从标题小字往上找到真正的一行（含图标/状态），避免只拿到内部 <span>
  const ROW_CLS_RE = /(^|[\s_-])(leaf|unit|item|lesson|section|chapter|node|detail)([\s_-]|$)/i;
  function liftToRow(el) {
    const base = normText(el);
    let cur = el, pick = el;
    for (let d = 0; d < 3 && cur && cur.parentElement; d++) {
      const p = cur.parentElement;
      if (!p || p === document.body || p === document.documentElement) break;
      const c = getClassName(p);
      const t = normText(p);
      if (c && ROW_CLS_RE.test(c) && p.children.length <= 10 && t.length <= base.length + 40) pick = p;
      cur = p;
    }
    return pick;
  }
  function getCatalog(force) {
    const now = Date.now();
    if (!force && now - catCache.at < 1200) return catCache.val;
    let res = null;
    try {
      const rule = siteRuleFor(location.host);
      if (rule) {
        res = catalogByRule(rule);
        if (!res && rule.expand) expandCollapsed(rule, now);
      }
      if (!res || (res.items.length < 2 && !res.single)) {
        const sc = findCatalogScope();
        let gs = sc ? structureGroups(sc) : [];
        if (!gs.length || !gs[0]) gs = structureGroups();
        if (sc && gs.length && gs[0]) {
          const bg = structureGroups();
          if (bg.length && bg[0].score > gs[0].score * 1.15 + 12) gs = bg;
        }
        if (gs.length && gs[0]) {
          const g = gs[0];
          const seen = new Set();
          const items = [];
          for (const el of g.items) {
            const title = normText(el);
            if (isNavHeader(title)) continue;
            const flat = cleanText(title).replace(/\s+/g, '');
            // 工作台/侧栏里的“全部资源包 0 / 收藏资源包 0”这类导航项不是课时
            if (NAV_ITEM_TEXT_RE.test(flat)) continue;
            if (title.length <= 12 && NAV_TEXT_BLOCK_RE.test(title)) continue;
            if (inGlobalNav(el)) continue;
            const row = liftToRow(el);
            if (inGlobalNav(row)) continue;
            if (seen.has(row)) continue;
            seen.add(row);
            items.push({ el: row, text: title || normText(row), status: itemStatus(row) });
          }
          if (items.length >= 2) {
            res = { items, scope: g.parent || sc, score: g.score };
            catScopeEl = res.scope;
          }
        }
      }
    } catch (e) { res = res || null; }
    if (res && res.items.length < 1) res = null;
    catCache = { at: now, val: res };
    return res;
  }

  function findActiveIdx(items) {
    const hits = [];
    for (let i = 0; i < items.length; i++) {
      const el = items[i].el;
      const c = getClassName(el);
      if (/(^|[\s_-])(active|current|selected|playing)/i.test(c)) { hits.push(i); continue; }
      try {
        if (el.querySelector('[class*="active"],[class*="current"],[class*="selected"]')) hits.push(i);
      } catch (e) {}
    }
    return hits.length === 1 ? hits[0] : -1;
  }
  function guessByTitle(items) {
    let hay = '';
    try {
      hay = document.title || '';
      const hs = document.querySelectorAll('h1,h2,h3,h4,[class*="title"],[class*="Title"]');
      let c = 0;
      for (const h of hs) {
        if (++c > 60) break;
        if (isPanelEl(h) || h.children.length > 3) continue;
        hay += ' ' + cleanText(h.textContent);
      }
    } catch (e) {}
    hay = cleanText(hay);
    if (!hay) return -1;
    let best = -1, bestLen = 0;
    for (let i = 0; i < items.length; i++) {
      const t = items[i].text;
      if (t.length < 4) continue;
      const probe = t.length > 14 ? t.slice(0, 14) : t;
      if (hay.indexOf(probe) >= 0 && probe.length > bestLen) { best = i; bestLen = probe.length; }
    }
    return best;
  }
  function adoptCurrent(items) {
    if (!items || items.length < 1 || S.posIdx >= 0) return;
    const a = findActiveIdx(items);
    if (a >= 0) { S.posIdx = a; S.lastClickedText = items[a].text; S.curTitle = items[a].text; return; }
    const d = items.findIndex(it => it.status === 'doing');
    if (d >= 0) { S.posIdx = d; S.lastClickedText = items[d].text; S.curTitle = items[d].text; return; }
    const g = guessByTitle(items);
    if (g >= 0) { S.posIdx = g; S.lastClickedText = items[g].text; S.curTitle = items[g].text; }
  }
  // 当前真正在学的那一节：优先目录里的高亮项，其次记下来的标题/游标
  function currentItemIdx(items) {
    if (!items || !items.length) return -1;
    const a = findActiveIdx(items);
    if (a >= 0) return a;
    const t = S.curTitle || S.lastClickedText;
    if (t) { const i = items.findIndex(it => it.text === t); if (i >= 0) return i; }
    if (S.posIdx >= 0 && S.posIdx < items.length) return S.posIdx;
    return -1;
  }

  /* ======================= 视频 / 播放键 ======================= */
  const START_SELS = ['.xgplayer-start', 'xgplayer-start', '.xgplayer-start-svg',
    '.vjs-big-play-button', '.dplayer-play-icon', '.prism-big-play-btn',
    '.jw-display-icon-container', '[class*="big-play"]', '[class*="bigplay"]',
    '[class*="play-btn"]', '[class*="playBtn"]', '[class*="player-start"]', '[class*="video-play"]',
    '[class*="play-button"]', '[class*="playButton"]', '[class*="play-icon"]', '[class*="playIcon"]'];
  const PLAY_BAD = /replay|重播|重新播放|回放|暂停|pause|download|下载|分享|share|收藏/i;
  const PLAYER_SELS = ['#mse', '[id*="mse"]', '.xgplayer', '[class*="xgplayer"]', '[class*="prism-player"]',
    '.dplayer', '.video-js', '[class*="player-wrap"]', '[class*="playerBox"]', '[class*="videoBox"]',
    '[class*="video-player"]', '[class*="player-container"]'];

  // 正在用的视频必须真的挂了片源；没片源的 <video> 只是占位（等待点选课时），不能当正在播放的课
  function hasVideoSource(v) {
    try {
      if (v.currentSrc) return true;
      if (v.getAttribute && v.getAttribute('src')) return true;
      if (v.querySelector && v.querySelector('source')) return true;
      if (Number(v.readyState) > 0) return true;
      if (Number(v.currentTime) > 0) return true;
    } catch (e) {}
    return false;
  }
  function findMainVideo() {
    let best = null, bestArea = 0;
    let list;
    try { list = document.querySelectorAll('video'); } catch (e) { return null; }
    for (const v of list) {
      let r;
      try { r = v.getBoundingClientRect(); } catch (e) { continue; }
      const area = r.width * r.height;
      if (area < 12000) continue;
      if (!isVisible(v)) continue;
      if (!hasVideoSource(v)) continue;
      if (area > bestArea) { bestArea = area; best = v; }
    }
    return best;
  }

  const hooked = new WeakSet();
  function hookVideo(v) {
    if (!v || hooked.has(v)) return;
    hooked.add(v);
    try {
      v.addEventListener('ended', () => {
        const t = Date.now();
        if (!S.endedSignal) { S.endedSignal = t; S.endedSignalSince = t; }
      }, true);
      v.addEventListener('play', () => { S.pausedSince = 0; S.resumeTries = 0; });
      v.addEventListener('playing', () => { S.pausedSince = 0; });
      v.addEventListener('pause', () => { if (!S.pausedSince) S.pausedSince = Date.now(); });
    } catch (e) {}
  }

  function playerRoot() {
    const cs = catScopeEl && catScopeEl.isConnected ? catScopeEl : null;
    for (const s of PLAYER_SELS) {
      let list;
      try { list = document.querySelectorAll(s); } catch (e) { continue; }
      let pick = null, area = 0;
      for (const el of list) {
        if (!isVisible(el)) continue;
        if (cs && (el.contains(cs) || cs.contains(el))) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 260 || r.height < 146) continue;
        const a = r.width * r.height;
        if (a > area) { area = a; pick = el; }
      }
      if (pick) return pick;
    }
    for (const sel of START_SELS) {
      let list;
      try { list = document.querySelectorAll(sel); } catch (e) { continue; }
      for (const c of list) {
        if (!isVisible(c)) continue;
        for (let p = c.parentElement, d = 0; p && p !== document.body && d < 6; p = p.parentElement, d++) {
          const r = p.getBoundingClientRect();
          if (r.width >= 260 && r.height >= 146) return p;
        }
      }
    }
    return null;
  }

  function guardClick(el, ms) {
    const now = Date.now();
    const t = clickedAt.get(el) || 0;
    if (now - t < ms) return false;
    clickedAt.set(el, now);
    return true;
  }
  function longClick(el, ms) {
    const now = Date.now();
    const t = longGuard.get(el) || 0;
    if (now - t < ms) return false;
    longGuard.set(el, now);
    try { el.click(); } catch (e) {}
    return true;
  }

  function playCandidates(v) {
    const out = [];
    const seen = new Set();
    const add = (el) => {
      if (!el || el.nodeType !== 1 || seen.has(el)) return;
      seen.add(el);
      if (isPanelEl(el)) return;
      if (!isVisible(el)) return;
      const r = el.getBoundingClientRect();
      if (r.width < 6 || r.height < 6) return;
      if (el.tagName !== 'VIDEO' && r.width > innerWidth * 0.98 && r.height > innerHeight * 0.98) return;
      if (el.disabled) return;
      const cls = getClassName(el);
      if (cls && PLAY_BAD.test(cls)) return;
      const lab = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '';
      if (lab && PLAY_BAD.test(lab)) return;
      const t = (el.textContent || '').replace(/\s+/g, '');
      if (t && t.length <= 6 && PLAY_BAD.test(t)) return;
      out.push(el);
    };
    // ① 播放器专属大播放键
    for (const sel of START_SELS) {
      let list = [];
      try { list = document.querySelectorAll(sel); } catch (e) { continue; }
      for (const el of list) add(el);
    }
    // ② 文本按钮
    let scan = 0;
    let btns = [];
    try { btns = document.querySelectorAll('button,div,span,a,[role="button"]'); } catch (e) { btns = []; }
    for (const el of btns) {
      if (++scan > 5000) break;
      const tc = el.textContent || '';
      if (tc.length < 1 || tc.length > 8) continue;
      if (tc.indexOf('播放') < 0 && tc.indexOf('开始') < 0) continue;
      const s = tc.replace(/\s+/g, '');
      if (!/^(播放|开始播放|继续播放|点击播放|开始学习|开始观看|立即播放)$/.test(s)) continue;
      add(el);
    }
    // ③ 画面正中央的元素，并往上找 4 层
    if (v) {
      const r = v.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (x > 0 && y > 0 && x < innerWidth && y < innerHeight) {
        let el = document.elementFromPoint(x, y);
        for (let d = 0; el && d < 5 && el !== document.body; el = el.parentElement, d++) add(el);
      }
    }
    // ④ 垫底：视频本身
    if (v) add(v);
    return out;
  }

  function tryClickPlay(v) {
    const now = Date.now();
    if (now - (S.lastPlayClickAt || 0) < 3000) return false;
    let cands = [];
    try { cands = playCandidates(v); } catch (e) { return false; }
    if (!cands.length) return false;
    cands = cands.slice(0, 24);
    for (const el of cands) {
      if (!guardClick(el, 12000)) continue;
      S.lastPlayClickAt = now;
      try { el.click(); } catch (e) {}
      return true;
    }
    return false;
  }

  // 黑屏待播放态：页面还没有 <video>，直接去点“大播放键”
  function clickStartWithoutVideo(now) {
    const box = playerRoot();
    if (!box) return false;
    if (now - (S.lastStartClickGlobal || 0) < 2500) return false;
    if (S.startTotal > 60) return false;
    const cands = [];
    const seen = new Set();
    const add = (el) => {
      if (!el || seen.has(el) || !isVisible(el) || isPanelEl(el)) return;
      seen.add(el);
      cands.push(el);
    };
    for (const sel of START_SELS) {
      let list = [];
      try { list = document.querySelectorAll(sel); } catch (e) { continue; }
      for (const el of list) {
        const r = el.getBoundingClientRect();
        if (r.width <= 420 && r.height <= 420) add(el);
      }
    }
    const br = box.getBoundingClientRect();
    const cx = br.left + br.width / 2, cy = br.top + br.height / 2;
    if (cx > 0 && cy > 0 && cx < innerWidth && cy < innerHeight) {
      let el = document.elementFromPoint(cx, cy);
      for (let d = 0; el && d < 5 && el !== document.body; el = el.parentElement, d++) {
        add(el);
        if (el === box) break;
      }
    }
    add(box);
    for (const el of cands.slice(0, 20)) {
      const cls = getClassName(el);
      if (cls && PLAY_BAD.test(cls)) continue;
      const t = (el.textContent || '').replace(/\s+/g, '');
      if (t && t.length <= 6 && PLAY_BAD.test(t)) continue;
      const r = el.getBoundingClientRect();
      const key = Math.round(r.left / 40) + ',' + Math.round(r.top / 40);
      if (key === S.startLastPos && now - S.startPosAt < 4000) continue;
      if (!guardClick(el, 8000)) continue;
      try { el.click(); } catch (e) {}
      S.startLastPos = key;
      S.startPosAt = now;
      S.lastStartClickGlobal = now;
      S.startTries++;
      S.startClickAt = now;
      S.startTotal++;
      return true;
    }
    return false;
  }

  /* ======================= 倍速：先点页面自带的倍速菜单，点不到再直接改速率 ======================= */
  function normSpeedText(t) {
    const s = String(t || '').replace(/\s+/g, '').toLowerCase();
    const m = s.match(/^(\d+(?:\.\d+)?)(x|×|倍)(速|播放|速度)?$/);
    if (m) return parseFloat(m[1]);
    return null;
  }
  function findSpeedMenu() {
    const leaves = [];
    let all = [];
    try { all = document.querySelectorAll('div,span,li,a,button,p,em,i'); } catch (e) { all = []; }
    let cnt = 0;
    for (const el of all) {
      if (++cnt > 6000) break;
      if (el.children.length > 0) continue;
      const tx = el.textContent;
      if (!tx || tx.length > 8) continue;
      const v = normSpeedText(tx);
      if (v == null) continue;
      if (!isVisible(el) || isPanelEl(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 8 || r.width > 170 || r.height > 60) continue;
      leaves.push({ el, v, r });
    }
    if (leaves.length < 2) return null;
    leaves.sort((a, b) => a.r.left - b.r.left || a.r.top - b.r.top);
    const groups = [];
    for (const L of leaves) {
      let g = null;
      for (const G of groups) {
        if (Math.abs(G.left - L.r.left) < 36 && L.r.top > G.bottom - 8 && L.r.top < G.bottom + 70) { g = G; break; }
      }
      if (!g) { g = { left: L.r.left, bottom: L.r.top, items: [] }; groups.push(g); }
      g.items.push(L);
      if (L.r.top + L.r.height > g.bottom) g.bottom = L.r.top + L.r.height;
    }
    for (const G of groups) {
      const vals = new Set(G.items.map(i => i.v));
      if (vals.size >= 2) return G.items;
    }
    return null;
  }
  function findSpeedButton() {
    const scopes = [];
    try {
      const box = playerRoot();
      if (box && isVisible(box)) scopes.push(box);
    } catch (e) {}
    scopes.push(document);
    for (const scope of scopes) {
      let cand = [];
      let cnt = 0;
      let list = [];
      try { list = scope.querySelectorAll('div,span,button,a,p,i,label'); } catch (e) { list = []; }
      for (const el of list) {
        if (++cnt > 4000) break;
        if (el.children.length > 1) continue;
        const s = String(el.textContent || '').replace(/\s+/g, '');
        if (!s || s.length > 8) continue;
        const ok = (s === '倍速' || s === '倍速播放' || s === '播放倍速' || s === '切换倍速' || s === '倍速选择' || /^\d+(\.\d+)?(x|×|倍)$/i.test(s));
        if (!ok) continue;
        if (!isVisible(el) || isPanelEl(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 12 || r.height < 10 || r.width > 150 || r.height > 60) continue;
        cand.push({ el, r, leaf: el.children.length === 0 ? 1 : 0 });
      }
      if (!cand.length) continue;
      cand.sort((a, b) => (b.leaf - a.leaf) || (b.r.top - a.r.top));
      return cand[0].el;
    }
    return null;
  }
  function trySpeedUi(target) {
    const now = Date.now();
    const menu = findSpeedMenu();
    if (menu) {
      const opt = menu.find(i => Math.abs(i.v - target) < 0.001);
      if (opt) { longClick(opt.el, 2500); return true; }
      // 菜单开着但没有目标倍速 → 让外层计数走兜底
      return false;
    }
    if (now - S.speedBtnAt < 1600) return false;
    const btn = findSpeedButton();
    if (!btn) return false;
    S.speedBtnAt = now;
    longClick(btn, 1000);
    return true;
  }
  function ensureSpeed(v) {
    const target = Number(CFG.speed) || 2;
    if (!v || !isFinite(v.playbackRate)) return;
    if (Math.abs(v.playbackRate - target) < 0.02) { S.speedMiss = 0; S.speedBtnAt = 0; S.rateFailSince = 0; return; }
    const now = Date.now();
    // 首选通道：同页 mainworld.js 的媒体状态锁（雨课堂播放器每 0.3s 会把倍速写回 1x，必须靠它顶住）
    if (mainWorldReady()) {
      if (!S.rateFailSince) S.rateFailSince = now;
      if (now - S.rateFailSince < 8000) {
        if (now - (S.speedUiAt || 0) > 1200) { S.speedUiAt = now; postLock(); }
        return;
      }
      // 锁通道 8 秒还没把速率顶上去 → 继续往下走兜底
    }
    if (now - (S.speedUiAt || 0) < 700) return;
    S.speedUiAt = now;
    S.speedMiss = (S.speedMiss || 0) + 1;
    if (S.speedMiss <= 5) {
      try { trySpeedUi(target); } catch (e) {}
      if (Math.abs(v.playbackRate - target) < 0.02) { S.speedMiss = 0; return; }
      return;
    }
    // 最后兜底：直接写播放速率
    try { v.playbackRate = target; v.defaultPlaybackRate = target; } catch (e) {}
  }
  function fmtRate(r) {
    const n = Math.round((Number(r) || 1) * 100) / 100;
    return (n % 1 === 0) ? String(n) : String(n);
  }

  /* ======================= 结束判定 / 打勾确认 ======================= */
  function isEnded(v) {
    if (!v) return false;
    if (v.ended) return true;
    const d = v.duration, t = v.currentTime;
    if (!isFinite(d) || d <= 0) return false;
    if (t >= d - 0.35) return true;
    if (t >= d - 3 && !v.paused && S.lastProgressAt && Date.now() - S.lastProgressAt > 8000) return true;
    return false;
  }
  function lessonMarkedDone(items, text) {
    if (!text || !items) return false;
    for (const it of items) {
      if (it.text === text && it.status === 'done') return true;
    }
    return false;
  }

  /* ======================= 课时切换 ======================= */
  function clickEl(el) {
    try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) {}
    // 同步打个标记（mainworld.js 会读）：接下来 5 秒内由插件触发的“新开标签页”改成当前页跳转，避免被弹窗拦截
    try { document.documentElement.setAttribute('data-cap-nav', String(Date.now() + 5000)); } catch (e) {}
    let target = el;
    try {
      const a = el.querySelector && el.querySelector('a[href]');
      if (a && isVisible(a)) target = a;
      else if (el.tagName !== 'A' && el.tagName !== 'BUTTON' && el.tagName !== 'INPUT') {
        // 行/卡片本身可能不是真正的点击点：找内部最深的可点（手型光标）文字节点，点它一定能冒泡到外层
        let pick = null, pickDepth = -1;
        const cands = el.querySelectorAll('a,button,[role="button"],span,div,p');
        let n = 0;
        for (const c of cands) {
          if (++n > 60) break;
          if (!isVisible(c) || isPanelEl(c)) continue;
          const own = cleanText(c.textContent || '');
          if (!own) continue;
          let cur = '';
          try { cur = getComputedStyle(c).cursor; } catch (e) {}
          if (!(cur === 'pointer' || c.tagName === 'BUTTON' || c.getAttribute('role') === 'button')) continue;
          let d = 0, q = c;
          while (q && q !== el && d < 12) { q = q.parentElement; d++; }
          if (d > pickDepth) { pick = c; pickDepth = d; }
        }
        if (pick) target = pick;
      }
    } catch (e) {}
    try {
      const opts = { bubbles: true, cancelable: true, view: window };
      target.dispatchEvent(new PointerEvent('pointerdown', opts));
      target.dispatchEvent(new MouseEvent('mousedown', opts));
      target.dispatchEvent(new PointerEvent('pointerup', opts));
      target.dispatchEvent(new MouseEvent('mouseup', opts));
    } catch (e) {}
    try { target.click(); } catch (e) {}
  }
  // 已完成 / 非视频(图文、讨论、作业…) / 带锁未开放 → 都不是要播的目标
  function isBlockedItem(it) {
    return !it || it.status === 'done' || it.status === 'skip' || doneTexts.has(it.text);
  }
  function findNextTarget(items, skipIdx) {
    const n = items ? items.length : 0;
    if (!n) return null;
    const ok = (i) => i !== skipIdx && !isBlockedItem(items[i]);
    if (S.posIdx < 0) {
      const d = items.findIndex((it, i) => it.status === 'doing' && ok(i));
      if (d >= 0) return { idx: d };
      const f = items.findIndex((it, i) => ok(i));
      if (f >= 0) return { idx: f };
      return null;
    }
    for (let k = 1; k < n; k++) {
      const i = (S.posIdx + k) % n;
      if (ok(i)) return { idx: i };
    }
    return null;
  }

  /* 跨标签页协作 / 返回课程目录 */
  function otherTabBusy(now) {
    const l = S.otherLease;
    if (!l || !l.ts || l.id === TABID) return null;
    if (now - l.ts > 8000) return null;
    // 只拦“同一门课”的另一个标签页；以前留下的其它课程标签页不再阻塞本页
    const cid = currentCourseCid();
    if (cid) {
      if (l.cid !== cid) return null;
    }
    return l;
  }
  function touchLease(now, on) {
    if (!IS_TOP) return;
    if (!on) {
      if (S.leaseOwned) { S.leaseOwned = false; sRemove(LEASE_KEY); }
      return;
    }
    if (now - (S.lastLeaseAt || 0) < 2000) return;
    S.lastLeaseAt = now;
    S.leaseOwned = true;
    sSet({ [LEASE_KEY]: { id: TABID, ts: now, cid: currentCourseCid(), text: shortText(S.curTitle || S.lastClickedText || '', 24) } });
  }
  function validOrigin(now) {
    const o = S.origin;
    if (!o || !o.url) return null;
    if (o.url === location.href) return null;
    if (now - (o.ts || 0) > 2 * 3600 * 1000) return null;
    // 来源页必须是同一门课的课程页，避免跳到别的课程去
    const cidNow = currentCourseCid();
    const cidO = courseCidFromPath(pathOfUrl(o.url));
    if (cidNow && cidO && cidNow !== cidO) return null;
    return o;
  }
  // 课程目录标签页的心跳：用来判断“回目录”时是切换标签页还是本页跳转
  function touchStudy(now) {
    if (!IS_TOP) return;
    if (now - (S.lastStudyAt || 0) < 2500) return;
    S.lastStudyAt = now;
    S.studyOwned = true;
    sSet({ [STUDY_KEY]: { id: TABID, ts: now, cid: currentCourseCid(), url: String(location.href || '').slice(0, 180) } });
  }
  function otherStudyAlive(now) {
    const s = S.studyTab;
    if (!s || !s.ts || s.id === TABID) return false;
    if (now - s.ts >= 8000) return false;
    const cidNow = currentCourseCid();
    if (cidNow && s.cid && s.cid !== cidNow) return false;
    return true;
  }
  function setOrigin(now, text) {
    if (/\/video\//.test(String(location.pathname || ''))) return;   // 视频页里换小节不再改写“课程目录”
    const o = { url: String(location.href || ''), text: text || '', ts: now };
    S.origin = o;
    sSet({ [ORIGIN_KEY]: o });
  }
  function routeReset(now) {
    S.posIdx = -1;
    S.lastClickedText = '';
    S.curTitle = '';
    S.endedSignal = 0; S.endedSignalSince = 0;
    S.pausedSince = 0; S.resumeTries = 0;
    S.startTries = 0; S.startClickAt = 0; S.startLastPos = ''; S.startPosAt = 0; S.startTotal = 0;
    S.lastProgressAt = 0; S.lastCt = -1; S.lastVideo = null;
    S.lastPlayClickAt = 0; S.lastPlayCallAt = 0;
    S.speedMiss = 0; S.speedUiAt = 0; S.speedBtnAt = 0; S.rateFailSince = 0;
    S.allDone = false; S.soloDone = false; S.standby = false; S.waitSince = 0; S.returned = false;
    S.courseFinished = false;
    S.goClickAt = 0; S.goClickKey = ''; S.goClickTitle = '';
    S.pageLoadAt = now;
    S.autoPlayUntil = now + 15000;
    clickedAt = new WeakMap();
    catCache = { at: 0, val: null };
  }
  function returnToOrigin(now) {
    if (S.returned) return true;
    const o = validOrigin(now);
    if (!o) return false;
    S.returned = true;
    if (o.text) rememberDone(o.text);
    touchLease(now, false);
    try { sRemove(ORIGIN_KEY); } catch (e) {}
    if (otherStudyAlive(now)) {
      // 原课程目录标签页还开着：这一页没事了，能关就关，切回目录页继续
      S.status = '本节已学完，请切回课程目录标签页继续';
      publish(null, null);
      try { window.close(); } catch (e) {}
      return true;
    }
    S.status = '本节已学完，返回课程目录继续…';
    publish(null, null);
    setTimeout(() => { try { location.href = o.url; } catch (e) {} }, 500);
    return true;
  }
  // 单独的视频页播完：关掉它回原目录页；关不掉就退回目录网址
  function finishSoloTab(now) {
    let o = validOrigin(now);
    if (!o && PILOT.current && PILOT.current.url && /^\/pro\/lms\//.test(PILOT.current.url)) {
      // 没记到来源页（例如视频是直接打开的）：用当前课程的课程内容页兜底
      const cidNow = currentCourseCid();
      const cidU = courseCidFromPath(PILOT.current.url);
      if (cidNow && cidU === cidNow) {
        o = { url: location.origin + PILOT.current.url, text: '', ts: now };
      }
    }
    if (o && o.text) rememberDone(o.text);
    touchLease(now, false);
    S.activeOwned = false;
    try { sRemove(ACTIVE_KEY); } catch (e) {}
    try { sRemove(ORIGIN_KEY); } catch (e) {}
    if (!IS_TOP) {
      // 视频是嵌在当前页的 iframe 里：告诉外层页面“这节播完了”，由外层页面返回/关闭
      try { window.top.postMessage({ __capSoloDone: true, originUrl: o ? o.url : '' }, '*'); } catch (e) {}
      S.standby = true;
      S.status = '本节已播完，正在返回课程目录…';
      publish(null, null);
      return;
    }
    if (otherStudyAlive(now)) {
      S.standby = true;
      S.status = '本节已播完，请切回课程目录标签页继续';
      publish(null, null);
      try { window.close(); } catch (e) {}
      return;
    }
    S.status = '本节已播完，正在返回课程目录…';
    publish(null, null);
    try { window.close(); } catch (e) {}
    setTimeout(() => {
      S.standby = true;
      if (o) {
        try { location.href = o.url; } catch (e) {}
      } else if (history.length > 1) {
        try { history.back(); } catch (e) {}
      } else {
        S.status = '本节已播完，请回到课程目录页继续';
      }
    }, 900);
  }

  function goNextLesson(itemsIn, now, reason, overrideIdx, baseIdx) {
    let items = itemsIn || [];
    if (items.length < 1) return false;
    if (S.navHalted) { S.status = '连续切换失败，已暂停自动切换（点“重置”或关开开关恢复）'; return false; }
    if (baseIdx != null && baseIdx >= 0 && baseIdx < items.length) S.posIdx = baseIdx;
    const active = findActiveIdx(items);
    const skipIdx = (reason === 'ended' || reason === 'stuck' || reason === 'dead') ? active : -1;
    let t = null;
    if (overrideIdx != null && overrideIdx >= 0 && overrideIdx < items.length) t = { idx: overrideIdx };
    else t = findNextTarget(items, skipIdx);
    if (!t) { S.allDone = true; return false; }
    let it = items[t.idx];
    if (!it || !it.el || !it.el.isConnected) {
      const fresh = getCatalog(true);
      if (fresh && fresh.items.length >= 1) { items = fresh.items; it = items[t.idx]; }
    }
    if (!it || !it.el || !it.el.isConnected) { S.status = '目标课时条目失效，稍后重试…'; return false; }
    if (reason !== 'init' && reason !== 'manual' && isBlockedItem(it)) {
      const t2 = findNextTarget(items, skipIdx);
      if (!t2) { S.allDone = true; return false; }
      t = t2; it = items[t.idx];
      if (!it || !it.el || !it.el.isConnected) { S.status = '目标课时条目失效，稍后重试…'; return false; }
    }
    setOrigin(now, it.text);
    clickEl(it.el);
    S.posIdx = t.idx;
    S.lastClickedText = it.text;
    S.curTitle = '';
    S.lastNavAt = now;
    S.navStreak = (reason === 'init' || reason === 'manual') ? 0 : ((S.navStreak || 0) + 1);
    if (S.navStreak >= 12) S.navHalted = true;
    S.endedSignal = 0; S.endedSignalSince = 0;
    S.pausedSince = 0; S.resumeTries = 0;
    S.startTries = 0; S.startClickAt = 0; S.startLastPos = ''; S.startPosAt = 0;
    S.lastProgressAt = 0; S.lastCt = -1; S.lastPlayClickAt = 0; S.lastPlayCallAt = 0;
    S.autoPlayUntil = now + 15000;
    S.allDone = false; S.waitSince = 0;
    clickedAt = new WeakMap();
    S.status = '已切换：' + shortText(it.text, 22);
    return true;
  }

  /* ======================= 主循环 ======================= */
  let lastTickAt = 0;
  function tick() {
    const now = Date.now();
    if (now - lastTickAt < 700) return;
    lastTickAt = now;

    // 单页应用内换课时：网址变了 → 清掉上一节的临时状态（保留已学记录与设置）
    const hrefNow = String(location.href || '');
    if (S.href !== hrefNow) {
      if (S.href) routeReset(now);
      S.href = hrefNow;
    }

    if (!CFG.enabled) {
      S.status = '自动连播已关闭';
      touchLease(now, false);
      if (mainWorldReady() && now - (S.lastUnlockAt || 0) > 2000) { S.lastUnlockAt = now; postMain('unlock'); }
      publish(null, null);
      return;
    }

    // ---- 培训班专题页 / 培训项目首页：自动切课程、切专题 ----
    const pk = pilotPageKind();
    if (pk === 'detail' || pk === 'projects') {
      touchLease(now, false);
      if (!IS_TOP) return;
      if (pk === 'detail') detailTick(now);
      else projectsTick(now);
      return;
    }
    if (pk === 'course' || pk === 'video') {
      // 这个标签页已经学完、只是还没关掉：不要再改共享进度，也不要抢“正在学习”心跳
      if (S.standby) {
        S.status = '本节已完成，请回到专题页继续下一门';
        publish(null, null);
        return;
      }
      ensureCurrentCourse(now);
      touchActive(now);
    }

    // 媒体锁 / 防切屏：定期重发，防止页面切换后丢失；关闭时由上面的 unlock 放开
    if (now - (S.lockSyncAt || 0) > 4000) {
      S.lockSyncAt = now;
      if (mainWorldReady()) postLock();
    }

    let v = null;
    try { v = findMainVideo(); } catch (e) {}
    // 新版视频页（…/lms-graph/<课程号>/video/<视频号>）左边那一列是“知识点”，
    // 不是一节节可切换的课时：本页只把当前这一个视频播完，然后回课程内容页。
    const onVideoRoute = /\/video\//.test(String(location.pathname || ''));
    let cat = null;
    if (!onVideoRoute) { try { cat = getCatalog(); } catch (e) { cat = null; } }
    let items = cat ? cat.items : [];
    const onCoursePage = items.length >= 1;
    if (IS_TOP && onCoursePage && !onVideoRoute) touchStudy(now);

    // 另一个标签页正在放视频：本页只看不动（避免两个标签页抢着点“下一节”）
    const other = otherTabBusy(now);
    if (other) {
      S.sawOtherAt = now;
      S.status = '另一标签页正在播放：' + (other.text || '视频') + '（本页等待）';
      publish(v, items);
      return;
    }
    if (S.sawOtherAt && !v) {
      S.sawOtherAt = 0;
      if (onCoursePage && now - (S.lastReloadAt || 0) > 8000) {
        S.lastReloadAt = now;
        S.status = '另一标签页已结束，正在刷新目录…';
        publish(v, items);
        setTimeout(() => { try { location.reload(); } catch (e) {} }, 500);
        return;
      }
    }

    // 课程内容页里所有内容都已学完（含刚播完记下的）→ 整门课完成，回专题页
    if (onCoursePage && !v) {
      const allFinished = items.length > 0 && items.every(it => it.status === 'done' || doneTexts.has(it.text));
      if (allFinished) {
        S.allDone = true;
        if (finishCourse(now)) { publish(v, items); return; }
      }
    }

    if (!onCoursePage && !v && !S.standby && !onVideoRoute) {
      S.status = '当前不是课程播放页（打开课程学习页即可）';
      touchLease(now, false);
      publish(null, items);
      return;
    }

    // 视频元素跟踪
    if (v) {
      hookVideo(v);
      if (v !== S.lastVideo) { S.lastVideo = v; S.lastCt = -1; S.lastProgressAt = 0; }
      if (v.currentTime !== S.lastCt) { S.lastCt = v.currentTime; S.lastProgressAt = now; }
      if (!v.paused && v.currentTime > 1.5) S.navStreak = 0;
      touchLease(now, true);   // 播完后的静置等待也算“本标签页在用”，别让其它标签页提前抢跑
    } else if (S.lastVideo) {
      S.lastVideo = null; S.lastCt = -1; S.lastProgressAt = 0;
    }

    // 目录里的高亮项 = 当前在学的这一节（SPA 换课时、点进来时都以它为准）
    if (onCoursePage) {
      const a = findActiveIdx(items);
      if (a >= 0 && now - S.lastNavAt > 4000) {
        if (S.posIdx !== a || S.curTitle !== items[a].text) {
          S.posIdx = a;
          S.curTitle = items[a].text;
          S.lastClickedText = items[a].text;
          S.allDone = false;
          S.standby = false;
        }
      }
      if (S.posIdx < 0 && v) adoptCurrent(items);
    }

    // 单独视频页已播完，等用户回目录 / 或正退回目录
    if (S.standby) {
      S.status = '本节已完成，请回到课程目录标签页继续';
      publish(v, items);
      return;
    }

    // ---- 结束信号：静置等待平台记录，确认后切下一节
    if (isEnded(v) && !S.endedSignal) { S.endedSignal = now; S.endedSignalSince = now; }
    if (S.endedSignal) {
      const manualReplay = v && !v.paused && isFinite(v.duration) && v.duration > 5 && v.currentTime < v.duration - 5;
      if (manualReplay) {
        S.endedSignal = 0; S.endedSignalSince = 0;
      } else {
        let fresh = null;
        if (!onVideoRoute) { try { fresh = getCatalog(true); } catch (e) {} }
        if (fresh && fresh.items.length >= 1) items = fresh.items;
        const curIdx = currentItemIdx(items);
        const curText = curIdx >= 0 ? items[curIdx].text : (S.curTitle || S.lastClickedText);
        const holdMs = Math.max(6000, (Number(CFG.holdAfterEnd) || 10) * 1000);
        const marked = curText ? lessonMarkedDone(items, curText) : false;
        const holdOk = marked || (now - S.endedSignalSince >= holdMs);
        if (holdOk) {
          if (curText) rememberDone(curText);
          if (S.returned) {
            S.status = '本节已学完，请切回课程目录标签页继续';
            publish(v, items);
            return;
          }
          if (now - S.lastNavAt > 4000) {
            if (items.length >= 2) {
              let moved = false;
              try { moved = goNextLesson(items, now, 'ended', undefined, curIdx); } catch (e) { moved = false; }
              if (!moved && !S.navHalted) {
                S.allDone = true;
                if (returnToOrigin(now)) return;
                S.status = '没有更多未完成课时';
              }
            } else if (!S.soloDone) {
              S.soloDone = true;
              S.endedSignal = 0; S.endedSignalSince = 0;
              finishSoloTab(now);
            }
          } else {
            S.status = '本节已完成，即将切换下一节…';
          }
        } else {
          S.status = '本节已播完，等待平台记录（' + Math.max(0, Math.ceil((holdMs - (now - S.endedSignalSince)) / 1000)) + 's）';
        }
        publish(v, items);
        return;
      }
    }

    const waitMs = Math.max(8, Number(CFG.waitAfterSwitch) || 8) * 1000;

    // ---- 情况 A：页面上还没有视频（黑屏 + 大播放键，或正在加载）
    if (!v) {
      const clicked = clickStartWithoutVideo(now);
      if (clicked) S.status = '正在点开播放键，等待视频…';
      else if (onVideoRoute) S.status = '等待视频加载…';
      else if (onCoursePage && S.posIdx >= 0 && S.lastNavAt) S.status = '已点开课程内容，等待视频打开…';
      else if (onCoursePage || S.lastNavAt) S.status = '等待视频加载…';

      if (onCoursePage && !onVideoRoute) {
        {
          S.waitSince = 0;
          const startDead = S.startTries >= 3 && S.startClickAt && (now - S.startClickAt > 12000);
          const curBlocked = S.posIdx >= 0 && items[S.posIdx] && isBlockedItem(items[S.posIdx]);
          if (S.posIdx < 0 || curBlocked) {
            // 还没选过课，或刚播完的那节已经打勾：优先“学习中”的那节，否则下一节可播的未完成课时
            const d = items.findIndex(it => it.status === 'doing' && !isBlockedItem(it));
            const first = d >= 0 ? d : items.findIndex(it => !isBlockedItem(it));
            if (first >= 0) {
              goNextLesson(items, now, 'init', first);
            } else {
              S.allDone = true;
              if (finishCourse(now)) { publish(v, items); return; }
              S.status = '正在确认本课程是否已全部学完…';
            }
          } else if (startDead && now - S.lastNavAt > Math.max(waitMs, 6000)) {
            if (goNextLesson(items, now, 'dead')) { publish(v, items); return; }
            if (!S.navHalted) {
              S.allDone = true;
              if (finishCourse(now)) { publish(v, items); return; }
              S.status = '没有更多可自动播放的未完成课时';
            }
          }
        }
      }
      publish(v, items);
      return;
    }

    // ---- 情况 B：有视频
    if (!v.paused && !v.ended && v.currentTime > 0) {
      S.pausedSince = 0;
      S.resumeTries = 0;
    }

    // 倍速
    ensureSpeed(v);

    if (!v.paused && !v.ended) {
      S.status = '播放中 · ' + fmtRate(v.playbackRate) + 'x';
      publish(v, items);
      return;
    }

    // 暂停 / 没起播 → 尝试续播
    if (!S.pausedSince) S.pausedSince = now;
    const resumeDelayMs = Math.max(0, Number(CFG.resumeDelay) || 6) * 1000;
    const stoppedAwhile = now - S.pausedSince > resumeDelayMs;
    const atStart = !isFinite(v.currentTime) || v.currentTime < 3;
    const allowAuto = atStart || now < S.autoPlayUntil || (CFG.resumeOnPause !== false && stoppedAwhile);
    if (allowAuto) {
      const clicked = tryClickPlay(v);
      if (clicked) {
        S.resumeTries = (S.resumeTries || 0) + 1;
        S.status = atStart ? '正在开始播放…' : '正在继续播放…';
      } else {
        if (stoppedAwhile && v.paused && !v.ended && now - (S.lastPlayCallAt || 0) > 3000) {
          // 点播放键没点到 → 直接调 play() 兜底（每 3 秒最多一次）
          S.lastPlayCallAt = now;
          try {
            const p = v.play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch (e) {}
          S.resumeTries = (S.resumeTries || 0) + 1;
          S.status = '正在继续播放…';
          publish(v, items);
          return;
        }
        if (stoppedAwhile) S.status = '等待自动续播…';
        else S.status = '已暂停（' + Math.max(0, Math.ceil((resumeDelayMs - (now - S.pausedSince)) / 1000)) + 's 后自动续播）';
      }
    } else {
      S.status = '已暂停（' + Math.max(0, Math.ceil((resumeDelayMs - (now - S.pausedSince)) / 1000)) + 's 后自动续播）';
    }

    // 这节起不来（反复被按停/加载失败）→ 判定失效，换下一节；阈值放宽，避免把加载慢的课误跳过
    const stuck = (S.resumeTries >= 5 && stoppedAwhile) || v.error || (!isFinite(v.duration) && stoppedAwhile && now - S.pausedSince > 12000);
    if (stuck && now - S.lastNavAt > waitMs) {
      if (onCoursePage) {
        if (goNextLesson(items, now, 'stuck', undefined, currentItemIdx(items))) { publish(v, items); return; }
        if (!S.navHalted) S.status = '没有更多未完成课时';
      }
    }
    publish(v, items);
  }

  /* ======================= 自动跨课程 / 跨专题 =======================
   * 培训班专题页（/trainingproject/mytraining/detail/…）：
   *   横向若干“专题” + 每个专题下的课程表，每门课右侧操作列有“去学习”按钮，行内写着进度（0% / 27% / 100% / 已完成）。
   * 流程：专题页点第一门没学完的“去学习” → 课程总览页逐节播 → 整门课学完 → 回专题页标记这门课完成
   *       → 当前专题没有未完成课程就切到下一个专题 → 全部专题轮完停下。
   * 所有进度存 storage.local，跨页面/跨标签页共享；专题页同一时刻只让一个标签页当“司机”。
   * ================================================================== */
  function pilotPageKind() {
    let p = '';
    try { p = String(location.pathname || ''); } catch (e) { return ''; }
    if (/\/trainingproject\/mytraining\/detail\//.test(p)) return 'detail';
    if (/\/trainingproject\/mytraining(\/index)?\/?$/.test(p)) return 'projects';
    if (/\/video\//.test(p)) return 'video';
    if (/\/studycontent/.test(p) || /\/pro\/lms\//.test(p)) return 'course';
    return '';
  }
  function courseScopePath() {
    let p = '';
    try { p = String(location.pathname || ''); } catch (e) { return ''; }
    let m = p.match(/^(\/pro\/lms\/[^/]+\/\d+\/studycontent)/);
    if (m) return m[1];
    m = p.match(/^(\/ai-workspace\/lms-graph\/\d+)/);
    if (m) return m[1];
    return '';
  }
  function courseScopePathOf(url) {
    const p = pathOfUrl(url);
    let m = p.match(/^(\/pro\/lms\/[^/]+\/\d+\/studycontent)/);
    if (m) return m[1];
    m = p.match(/^(\/ai-workspace\/lms-graph\/\d+)/);
    if (m) return m[1];
    return '';
  }

  /* ---------- 课程页：记住“当前在学哪门课”，并给专题页发心跳 ---------- */
  function ensureCurrentCourse(now) {
    if (!IS_TOP) return;
    const scope = courseScopePath();
    if (!scope) return;
    const cid = courseScopeId();
    if (!cid || cid.charAt(0) !== 'c') return;
    const cur = PILOT.current;
    let dirty = false;
    // 同一门课的“课程总览页”和“视频页”编号一致；专题页刚点进来的那门课（还没编号）也沿用它的 key。
    // 已经带上本课编号后不管学多久都沿用，保证整门课学完记下的名字和专题页课程行对得上。
    const sameCourse = !!(cur && cur.key && (!cur.cid || cur.cid === cid) &&
      (cur.cid === cid || (cur.ts && now - cur.ts < 25 * 60 * 1000)));
    if (!sameCourse) {
      PILOT.current = { key: 'u:' + cid, title: shortText(document.title || '当前课程', 36), cid, url: '', ts: now };
      dirty = true;
    } else {
      const c = PILOT.current;
      if (!c.cid) { c.cid = cid; dirty = true; }
      if (!c.ts || now - c.ts > 5 * 60 * 1000) { c.ts = now; dirty = true; }
      if (/\/studycontent/.test(String(location.pathname || '')) && c.url !== scope) { c.url = scope; dirty = true; }
    }
    if (dirty) pilotSave();
  }
  function touchActive(now) {
    if (!IS_TOP) return;
    const cur = PILOT.current;
    if (!cur || !cur.key) return;
    if (now - (S.lastActiveAt || 0) < 2200) return;
    S.lastActiveAt = now;
    S.activeOwned = true;
    sSet({ [ACTIVE_KEY]: { id: TABID, key: cur.key, cid: currentCourseCid(), title: shortText(cur.title || '', 24), ts: now } });
  }
  function rememberDoneCourse(key, url) {
    sGet([PILOT_KEY], (d) => {
      const p = normPilot(d[PILOT_KEY]);
      if (key && p.doneCourses.indexOf(key) < 0) p.doneCourses.push(key);
      const u = url ? pathOfUrl(url) : '';
      if (u && p.doneUrls.indexOf(u) < 0) p.doneUrls.push(u);
      if (p.doneCourses.length > 400) p.doneCourses.splice(0, p.doneCourses.length - 400);
      if (p.doneUrls.length > 400) p.doneUrls.splice(0, p.doneUrls.length - 400);
      PILOT = p;
      pilotSave();
    });
  }
  // 整门课（课程总览页 / 视频页里的全部小节）都已完成 → 记下这门课，回到专题页
  function finishCourse(now) {
    if (S.courseFinished) return true;
    if (now - (S.pageLoadAt || 0) < 1800) return false;   // 刚打开页面，先等状态渲染稳
    const kind = pilotPageKind();
    if (kind !== 'course' && kind !== 'video') return false;
    S.courseFinished = true;
    const cur = PILOT.current || {};
    const scope = courseScopePath();
    const key = cur.key || ('u:' + (cur.cid || courseScopeId()));
    const url = cur.url || scope || String(location.pathname || '').split('?')[0];
    rememberDoneCourse(key, url);
    S.activeOwned = false;
    try { sRemove(ACTIVE_KEY); } catch (e) {}
    touchLease(now, false);
    try { sRemove(ORIGIN_KEY); } catch (e) {}
    const detailUrl = PILOT.detailUrl || '';
    let openedByScript = false;
    try { openedByScript = !!(window.opener && !window.opener.closed); } catch (e) {}
    S.status = '本课程已全部学完' + (detailUrl ? '，返回专题页继续下一门…' : '（请打开一次培训班专题页，之后就能自动切换课程）');
    publish(null, null);
    const go = () => { if (detailUrl) { try { location.href = detailUrl; } catch (e) {} } };
    if (openedByScript) {
      setTimeout(() => { try { window.close(); } catch (e) {} }, 400);
      setTimeout(go, 1400);
    } else {
      setTimeout(go, 700);
    }
    return true;
  }

  /* ---------- 专题页：识别“去学习”课程行 ---------- */
  const GO_TEXT_RE = /^(去学习|去听课|继续学习|继续听课|开始学习|开始听课|进入学习|进入课程|立即学习|马上学习|前往学习|立即观看)$/;
  const DONE_FRAC_RE = /已完成?\s*\d+\s*\/\s*\d+/;
  const DONE_WORD_RE = /已完成|已学完|已观看|学习完成|已通过/;
  function isRowDone(rowText) {
    const t = String(rowText || '');
    if (DONE_FRAC_RE.test(t)) return false;      // “已完成 2/5” 不算整门学完
    const m = t.match(/(?:^|[^\d.])(\d{1,3}(?:\.\d+)?)\s*%/);
    if (m && parseFloat(m[1]) >= 99.5) return true;
    if (DONE_WORD_RE.test(t)) return true;
    return false;
  }
  function stableCourseLabel(raw) {
    const s = String(raw || '')
      .replace(/\d{1,3}(?:\.\d+)?\s*%/g, ' ')
      .replace(/去学习|去听课|继续学习|继续听课|开始学习|开始听课|进入学习|进入课程|已学完|已完成|已观看|未开始|学习中|进行中|未完成/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return s.slice(0, 80);
  }
  function courseTitleFromRow(rowText) {
    let s = String(rowText || '')
      .replace(/\d{1,3}(?:\.\d+)?\s*%/g, ' ')
      .replace(/去学习|去听课|继续学习|继续听课|开始学习|开始听课|进入学习|进入课程/g, ' ')
      .replace(/已完成|已学完|已观看|学习中|进行中|未开始|未完成/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return shortText(s, 30);
  }
  function collectGoEntries() {
    let nodes = [];
    try { nodes = document.querySelectorAll('a,button,span,div,p,li,[role="button"]'); } catch (e) { return []; }
    const cands = [];
    let cnt = 0;
    for (const el of nodes) {
      if (++cnt > 9000) break;
      if (isPanelEl(el)) continue;
      const raw = el.textContent || '';
      if (raw.length > 18) continue;
      const t = cleanText(raw).replace(/\s+/g, '');
      if (!GO_TEXT_RE.test(t)) continue;
      if (!isVisible(el)) continue;
      cands.push(el);
    }
    const goEls = cands.filter(el => !cands.some(o => o !== el && el.contains(o)));
    const out = [];
    const seenRow = new Set();
    for (const el of goEls) {
      const baseLen = cleanText(el.textContent).length;
      let row = el, rowText = normTextSpaced(el), found = false, fb = null, fbText = '';
      let node = el;
      for (let d = 0; d < 10; d++) {
        const p = node.parentElement;
        if (!p || p === document.body || p === document.documentElement) break;
        node = p;
        let other = false;
        for (const o of goEls) { if (o !== el && p.contains(o)) { other = true; break; } }
        if (other) break;                          // 已经跨进别的课程行了
        const t = normTextSpaced(p);
        if (t.length > 700) break;
        const cls = getClassName(p);
        const tag = p.tagName.toLowerCase();
        const structural = tag === 'tr' || tag === 'li' || /(^|[\s_-])(row|item|card|lesson|chapter|course|record)([\s_-]|$)/i.test(cls);
        if (structural && t.length >= baseLen + 2) { row = p; rowText = t; found = true; break; }
        if (!fb && t.length >= baseLen + 4) { fb = p; fbText = t; }
      }
      if (!found && fb) { row = fb; rowText = fbText; }
      if (seenRow.has(row)) continue;
      seenRow.add(row);
      let href = '';
      try {
        const a = (el.closest && el.closest('a[href]')) || (row.querySelector && row.querySelector('a[href]'));
        if (a) {
          const h = a.getAttribute('href') || '';
          if (h && h !== '#' && !/^javascript:/i.test(h)) href = a.href || h;
        }
      } catch (e) {}
      const label = stableCourseLabel(rowText) || ('el:' + out.length);
      out.push({
        el, row, rowText, href, label,
        title: courseTitleFromRow(rowText) || shortText(rowText, 24),
        done: isRowDone(rowText)
      });
    }
    return out;
  }

  /* ---------- 专题页：识别专题切换条目 ---------- */
  function clsIsActive(raw) {
    const toks = String(raw || '').toLowerCase().split(/\s+/).filter(Boolean);
    for (const t of toks) {
      if (/inactive|unactive|not-?active|disabled/.test(t)) continue;
      if (/^((is|el|ant)-?)?(active|current|selected|cur|on|checked)$/.test(t)) return true;
      if (/(^|[-_])(active|current|selected|cur|checked)$/.test(t)) return true;
      if (/(active|selected|current)$/.test(t)) return true;
    }
    return false;
  }
  function tabBgScore(el) {
    let n = el;
    for (let d = 0; d < 3 && n && n !== document.body; d++, n = n.parentElement) {
      let cs = null;
      try { cs = getComputedStyle(n); } catch (e) { break; }
      const c = parseColor(cs && cs.backgroundColor);
      if (!c) continue;
      if (c.a != null && c.a < 0.2) continue;
      const q = rgbToHsl(c);
      if (q.s > 0.12 && q.l < 0.93 && q.l > 0.12) return q.s + (1 - Math.abs(q.l - 0.55));
    }
    return 0;
  }
  function tabLooksActive(el) {
    let n = el;
    for (let d = 0; d < 4 && n && n !== document.body; d++, n = n.parentElement) {
      const c = getClassName(n);
      if (clsIsActive(c)) return true;
      try {
        if (n.getAttribute('aria-selected') === 'true' || n.getAttribute('aria-current')) return true;
      } catch (e) {}
    }
    try {
      if (el.querySelector('[class*="active"],[class*="current"],[class*="selected"]')) return true;
    } catch (e) {}
    return false;
  }
  function clusterTabs(cands, requireActive) {
    if (!cands || !cands.length) return [];
    const items = [];
    for (const c of cands) {
      let r;
      try { r = c.el.getBoundingClientRect(); } catch (e) { continue; }
      if (r.width < 20 || r.height < 12 || r.width > 360 || r.height > 90) continue;
      items.push({
        el: c.el, text: c.text,
        key: 'tp:' + cleanText(c.text).replace(/\s+/g, '').slice(0, 30),
        active: c.active != null ? c.active : tabLooksActive(c.el),
        named: !!(c.named || c.topicish), r
      });
    }
    if (items.length < 2) return [];
    items.sort((a, b) => (a.r.top + a.r.height / 2) - (b.r.top + b.r.height / 2) || a.r.left - b.r.left);
    const clusters = [];
    for (const it of items) {
      const mid = it.r.top + it.r.height / 2;
      let g = null;
      for (const G of clusters) { if (Math.abs(mid - G.mid) <= 22) { g = G; break; } }
      if (!g) { g = { mid, sum: mid, n: 1, items: [] }; clusters.push(g); }
      g.items.push(it);
      g.sum += mid; g.n++; g.mid = g.sum / g.n;
    }
    let best = null, bestN = 0;
    const scored = [];
    for (const G of clusters) {
      if (G.items.length < 2) continue;
      G.items.sort((a, b) => a.r.left - b.r.left);
      const picked = [];
      for (const it of G.items) {
        const last = picked[picked.length - 1];
        if (last && it.r.left < last.r.right - 8) continue;   // 同一个 tab 的内层文字节点
        picked.push(it);
      }
      if (picked.length < 2) continue;
      // 没有 class 标出选中项时，按背景色判断（选中的那个通常有蓝底/深色底）
      if (!picked.some(p => p.active)) {
        let bp = null, bv = 0, sv = 0;
        for (const p of picked) {
          const v = tabBgScore(p.el);
          if (v > bv) { sv = bv; bv = v; bp = p; } else if (v > sv) { sv = v; }
        }
        if (bp && bv > 0.2 && bv - sv > 0.1) bp.active = true;
      }
      if (requireActive && !picked.some(p => p.active)) continue;
      const namedN = picked.filter(p => p.named).length;
      let samePar = 0;
      const par0 = picked[0].el.parentElement;
      for (let i = 1; i < picked.length; i++) {
        try { if (picked[i].el.parentElement === par0) samePar++; } catch (e) {}
      }
      scored.push({ picked, namedN, score: picked.length * 4 + namedN * 12 + (picked.some(p => p.active) ? 6 : 0) + samePar * 2 });
      if (picked.length > bestN) { best = picked; bestN = picked.length; }
    }
    if (!scored.length) return [];
    // 明确写着“专题/主题”的那一排优先（页面顶部/侧边其它横向菜单混进来时不会被误当成专题标签）
    const namedClusters = scored.filter(g => g.namedN >= 2);
    const pool = namedClusters.length ? namedClusters : scored;
    pool.sort((a, b) => b.score - a.score);
    best = pool[0].picked;
    return best.map((it, i) => ({ el: it.el, text: it.text, key: it.key, active: it.active, left: it.r.left, idx: i }));
  }
  const TOPIC_TAB_RE = /^(专题|主题)\s*[\d一二三四五六七八九十]+(?:\s*[（(][^）)]{0,8}[）)])?$/;
  function collectTabFallback() {
    let nodes = [];
    try { nodes = document.querySelectorAll('a,button,li,div,span'); } catch (e) { return []; }
    const out = [];
    let cnt = 0;
    for (const el of nodes) {
      if (++cnt > 5000) break;
      if (isPanelEl(el)) continue;
      const raw = el.textContent || '';
      if (raw.length < 2 || raw.length > 30) continue;
      const t = cleanText(raw);
      if (t.length < 2 || t.length > 24) continue;
      if (/去学习|学时|%|已完成|学习中|未开始|未完成|目录/.test(t)) continue;
      const topicish = TOPIC_TAB_RE.test(t);
      // 真正写着“专题N”的标签（哪怕放在页头容器里）优先保留；其余导航/总览文字一律排除
      if (!topicish && (NAV_TEXT_BLOCK_RE.test(t) || inGlobalNav(el) || navigatesAway(el))) continue;
      let clickish = el.tagName === 'A' || el.tagName === 'BUTTON';
      try { if (getComputedStyle(el).cursor === 'pointer') clickish = true; } catch (e) {}
      try { if (el.getAttribute('role') === 'tab') clickish = true; } catch (e) {}
      if ((!clickish && !topicish) || !isVisible(el)) continue;
      let r;
      try { r = el.getBoundingClientRect(); } catch (e) { continue; }
      if (r.width < 40 || r.height < 16 || r.width > 320 || r.height > 80) continue;
      out.push({ el, text: t, tabish: true, topicish, named: topicish, active: tabLooksActive(el) });
    }
    const dedup = out.filter(c => !out.some(o => o !== c && c.el.contains(o.el)));
    const topics = dedup.filter(c => c.topicish);
    return topics.length >= 2 ? topics : dedup;
  }
  function collectTopicTabs() {
    let nodes = [];
    try { nodes = document.querySelectorAll('a,button,li,div,span,p,[role="tab"]'); } catch (e) { return []; }
    const cands = [];
    let cnt = 0;
    for (const el of nodes) {
      if (++cnt > 7000) break;
      if (isPanelEl(el)) continue;
      const raw = el.textContent || '';
      if (raw.length < 2 || raw.length > 70) continue;
      const t = cleanText(raw).replace(/\s+/g, ' ').trim();
      if (t.length < 2 || t.length > 40) continue;
      if (GO_TEXT_RE.test(t.replace(/\s+/g, ''))) continue;
      const cls = getClassName(el);
      let role = '';
      try { role = el.getAttribute('role') || ''; } catch (e) {}
      const tabish = role === 'tab' || /(^|[\s_-])(tabs?|tab-item|tabItem|tab_item|el-tabs__item|ant-tabs-tab|nav-item|menu-item|topic-tab|topic-item)([\s_-]|$)/i.test(cls);
      // 文字里明确带“专题/主题”的候选（如“专题一 教育家精神”），切换时优先
      const named = TOPIC_TAB_RE.test(t) ||
        (/(专题|主题)/.test(t) && t.length <= 24 && !/专题列表|专题学习|专题课程|培训专题|全部专题|专题详情|专题简介|专题导航|专题总览|专题概览|项目专题|专题名称|专题资源|专题作业|专题测验/.test(t));
      if (!tabish && !named) continue;
      // 明确是专题标签的，不受“顶部/侧边导航”过滤影响；其余才排除导航区与跨页面链接
      if (!TOPIC_TAB_RE.test(t) && (NAV_TEXT_BLOCK_RE.test(t) || inGlobalNav(el) || navigatesAway(el))) continue;
      if (!isVisible(el)) continue;
      cands.push({ el, text: t, tabish, named, active: tabLooksActive(el) });
    }
    // 去重：
    // ① 外层容器包着多个不同文字的候选（例如整排标签的包裹 div 文本拼成“专题1专题2…”）→ 不算单个标签
    // ② 同一个标签的内外两层（如 li > div.name “专题1” 文字相同）→ 留外层可点的，内层丢掉
    const flatT = (s) => String(s || '').replace(/\s+/g, '');
    const keep = cands.filter(c => {
      const ct = flatT(c.text);
      if (cands.some(o => o !== c && c.el.contains(o.el) && flatT(o.text) !== ct)) return false;
      if (cands.some(o => {
        if (o === c || !o.el.contains(c.el)) return false;
        if (o.tabish && !c.tabish) return true;
        if (flatT(o.text) === ct && (o.named || o.tabish)) return true;
        return false;
      })) return false;
      return true;
    });
    let tabs = clusterTabs(keep, false);
    if (tabs.length < 2) {
      const fb = collectTabFallback();
      tabs = clusterTabs(fb, true);
      if (tabs.length < 2) tabs = clusterTabs(fb, false);
    }
    return tabs;
  }

  let detailScanCache = { at: 0, buttons: [], tabs: [] };
  function getDetailScan(force) {
    const now = Date.now();
    if (!force && now - detailScanCache.at < 700) return detailScanCache;
    let buttons = [], tabs = [];
    try { buttons = collectGoEntries(); } catch (e) {}
    try { tabs = collectTopicTabs(); } catch (e) {}
    detailScanCache = { at: now, buttons, tabs };
    return detailScanCache;
  }

  function detailTick(now) {
    if (now - (S.detailFlowAt || 0) < 900) { publish(null, null); return; }
    S.detailFlowAt = now;
    sGet([PILOT_KEY, LEADER_KEY, ACTIVE_KEY], (d) => {
      PILOT = normPilot(d[PILOT_KEY]);
      S.leader = d[LEADER_KEY] || null;
      S.activeCourse = d[ACTIVE_KEY] || null;
      try { detailFlow(now); } catch (e) { S.status = '专题页处理出错，点“诊断”反馈'; publish(null, null); }
    });
  }

  function detailFlow(now) {
    const curHref = String(location.href || '').split('#')[0];
    const curPath = String(location.pathname || '');
    // 记住专题页地址（课程学完后自动回来）
    if (PILOT.detailUrl !== curHref) {
      const pathChanged = pathOfUrl(PILOT.detailUrl) !== curPath;
      PILOT.detailUrl = curHref;
      PILOT.detailAt = now;
      if (pathChanged) {
        PILOT.topicTried = [];
        PILOT.topicKey = '';
        PILOT.finished = false;
        PILOT.current = null;
      }
      pilotSave();
    }

    // 同一时刻只让一个专题页标签当“司机”
    const leader = S.leader;
    const leaderAlive = !!(leader && leader.id && now - (leader.ts || 0) < 3500);
    const mine = !!(leaderAlive && leader.id === TABID);
    const visible = (typeof document.visibilityState !== 'string') || document.visibilityState !== 'hidden';
    if (!leaderAlive) {
      S.leader = { id: TABID, ts: now };
      S.leaderWriteAt = now;
      S.claimPending = false;
      sSet({ [LEADER_KEY]: S.leader });
    } else if (S.claimPending && visible && !mine) {
      S.leader = { id: TABID, ts: now };
      S.leaderWriteAt = now;
      S.claimPending = false;
      sSet({ [LEADER_KEY]: S.leader });
    } else if (mine && now - (S.leaderWriteAt || 0) > 1500) {
      S.leader.ts = now;
      S.leaderWriteAt = now;
      sSet({ [LEADER_KEY]: S.leader });
    } else if (S.claimPending && mine) {
      S.claimPending = false;
    }
    const lead = S.leader;
    if (!lead || lead.id !== TABID || now - (lead.ts || 0) > 3500) {
      S.status = '另一标签页正在自动切换课程，本页待机（可关闭）';
      publish(null, null);
      return;
    }

    const scan = getDetailScan();
    const tabs = scan.tabs || [];
    const btns = scan.buttons || [];

    // 刚点过专题 tab：确认内容是否刷新；没变化就重点（最多 3 次）
    if (S.tabSwitchAt) {
      if (now - S.tabSwitchAt < 2500) {
        S.status = '正在切换到专题：' + shortText(S.tabSwitchText || '', 18) + '…';
        publish(null, null);
        return;
      }
      const sigNow = btns.map(b => b.label).join('|');
      if (sigNow === S.tabSigBefore) {
        if ((S.tabClickCount || 0) < 3) {
          const tgt = tabs.find(t => t.key === S.tabSwitchTarget);
          if (tgt) {
            S.tabClickCount = (S.tabClickCount || 0) + 1;
            S.tabSwitchAt = now;
            S.status = '专题内容没变化，再点一次：' + shortText(tgt.text, 18);
            publish(null, null);
            clickEl(tgt.el);
            return;
          }
        }
        // 点了 3 次内容都没变：记为已试，先跳过这个专题
        const tk = S.tabSwitchTarget;
        if (tk) {
          const tr = new Set(PILOT.topicTried || []); tr.add(tk);
          PILOT.topicTried = Array.from(tr);
          pilotSave();
        }
      }
      S.tabSwitchAt = 0;
      S.tabClickCount = 0;
      S.tabSigBefore = null;
    }

    let activeTab = null, activeTabIdx = -1;
    for (let i = 0; i < tabs.length; i++) {
      if (tabs[i].active) { activeTab = tabs[i]; activeTabIdx = i; break; }
    }
    let curTopicKey = activeTab ? activeTab.key : '';
    if (curTopicKey && PILOT.topicKey !== curTopicKey) { PILOT.topicKey = curTopicKey; pilotSave(); }
    if (!curTopicKey) curTopicKey = PILOT.topicKey || '';

    const tried = new Set(PILOT.topicTried || []);
    const doneKeys = new Set(PILOT.doneCourses || []);
    const doneUrls = new Set((PILOT.doneUrls || []).map(pathOfUrl));
    const skipKeys = S.skipKeys || (S.skipKeys = {});
    const pending = [];
    for (const b of btns) {
      if (skipKeys[b.label]) continue;
      if (b.done || doneKeys.has(b.label)) continue;
      if (b.href && doneUrls.has(pathOfUrl(b.href))) continue;
      pending.push(b);
    }

    // 另一个标签页正在学某门课：只等“本页刚点进去的那门课”，别的旧标签页不拦本页
    const active = S.activeCourse;
    const curPilot = PILOT.current;
    const activeAlive = !!(active && active.id !== TABID && active.key && now - (active.ts || 0) < 8000 &&
      curPilot && curPilot.key && active.key === curPilot.key);
    if (activeAlive) {
      const t = (PILOT.current && PILOT.current.key === active.key) ? (PILOT.current.title || '') : (active.title || '');
      S.status = '另一标签页正在学习' + (t ? '：' + shortText(t, 18) : '') + '，本页等待…';
      publish(null, null);
      return;
    }

    // 刚点的课程已经有结果（已学完被记下 / 被跳过）→ 不再等 25 秒冷却
    if (S.goClickAt && S.goClickKey && !pending.some(b => b.label === S.goClickKey)) S.goClickAt = 0;
    const goBusy = !!(S.goClickAt && now - S.goClickAt < 25000);
    if (pending.length) {
      if (goBusy) {
        S.status = '正在进入课程：' + shortText(S.goClickTitle || '', 20) + '…';
        publish(null, null);
        return;
      }
      const b = pending[0];
      S.goTries = S.goTries || {};
      const tries = (S.goTries[b.label] || 0) + 1;
      if (tries > 3) {
        skipKeys[b.label] = 1;
        S.status = '“' + shortText(b.title, 16) + '”点了 3 次没进去，先跳过它';
        publish(null, null);
        return;
      }
      S.goTries[b.label] = tries;
      S.goClickAt = now;
      S.goClickKey = b.label;
      S.goClickTitle = b.title;
      PILOT.current = { key: b.label, title: b.title, url: '', ts: now };
      if (PILOT.finished) PILOT.finished = false;
      pilotSave();
      S.status = '进入课程：' + shortText(b.title, 22);
      publish(null, null);
      clickEl(b.el);
      return;
    }

    // 当前页没有可点的“去学习”
    if (goBusy) {
      S.status = '正在进入课程：' + shortText(S.goClickTitle || '', 20) + '…';
      publish(null, null);
      return;
    }
    const dwell = now - (S.pageLoadAt || 0);

    if (tabs.length >= 2) {
      if (btns.length === 0 && dwell < 4500) {
        S.status = '正在读取当前专题的课程列表…';
        publish(null, null);
        return;
      }
      if (curTopicKey && !tried.has(curTopicKey)) {
        tried.add(curTopicKey);
        PILOT.topicTried = Array.from(tried);
        pilotSave();
      }
      let nextTab = null;
      const baseIdx = activeTabIdx >= 0 ? activeTabIdx : (PILOT.topicKey ? tabs.findIndex(t => t.key === PILOT.topicKey) : -1);
      for (let k = 1; k <= tabs.length; k++) {
        const i = ((baseIdx + k) % tabs.length + tabs.length) % tabs.length;
        if (!tried.has(tabs[i].key)) { nextTab = tabs[i]; break; }
      }
      if (nextTab) {
        S.tabSigBefore = btns.map(b => b.label).join('|');
        S.tabSwitchAt = now;
        S.tabClickCount = 1;
        S.tabSwitchTarget = nextTab.key;
        S.tabSwitchText = nextTab.text;
        PILOT.topicKey = nextTab.key;
        pilotSave();
        S.status = '切换到下一个专题：' + shortText(nextTab.text, 20);
        publish(null, null);
        clickEl(nextTab.el);
        return;
      }
      if (!PILOT.finished) { PILOT.finished = true; pilotSave(); }
      S.status = '全部专题的课程都已完成，可以收工了';
      publish(null, null);
      return;
    }

    // 没认出专题切换（或只有一个专题）
    if (btns.length === 0 && dwell < 4500) {
      S.status = '正在识别课程列表…';
      publish(null, null);
      return;
    }
    if (!PILOT.finished) { PILOT.finished = true; pilotSave(); }
    if (btns.length > 0) {
      S.status = '本页课程都已完成（没有更多未完成课程）';
    } else if (/专题/.test(document.body ? (document.body.innerText || '') : '')) {
      S.status = '本页没有找到“去学习”；若还有其它专题，点“诊断”导出后反馈';
    } else {
      S.status = '没有找到未完成的课程（可能已全部学完）';
    }
    publish(null, null);
  }

  /* ---------- 培训项目首页（我的培训）：只有一个“进入培训班”时自动点进去 ---------- */
  function projectsTick(now) {
    if (now - (S.projScanAt || 0) < 1500) { publish(null, null); return; }
    S.projScanAt = now;
    if (S.projClickAt && now - S.projClickAt < 12000) {
      S.status = '正在进入培训班…';
      publish(null, null);
      return;
    }
    let nodes = [];
    try { nodes = document.querySelectorAll('a,button,span,div,p,li,[role="button"]'); } catch (e) {}
    const cands = [];
    let cnt = 0;
    const re = /^(进入培训班|进入项目|开始培训|继续培训|进入学习)$/;
    for (const el of nodes) {
      if (++cnt > 7000) break;
      if (isPanelEl(el)) continue;
      const raw = el.textContent || '';
      if (raw.length > 18) continue;
      const t = cleanText(raw).replace(/\s+/g, '');
      if (!re.test(t)) continue;
      if (!isVisible(el)) continue;
      cands.push(el);
    }
    const list = cands.filter(el => !cands.some(o => o !== el && el.contains(o)));
    if (list.length >= 1) {
      // 首页顶部“上次学习”横幅里也可能有一个“进入培训班”，它不是项目卡片上的入口；
      // 优先点项目卡片（同一块里带“查看公告 / 生成证书”）里的那一个。
      const scoreOf = (el) => {
        let sc = 0, card = false, banner = false, cardTitle = '';
        let node = el;
        for (let d = 0; d < 8 && node && node !== document.body; d++, node = node.parentElement) {
          const t = normText(node);
          if (t.length > 1200) break;
          if (/查看公告|生成证书|培训公告|培训日程/.test(t) && !card) {
            card = true;
            const m = t.match(/未来教师[^\s]{2,30}|[\u4e00-\u9fa5A-Za-z0-9·—-]{4,30}(?:培养|培训|专题)/);
            if (m) cardTitle = m[0];
          }
          if (/上次学习|继续学习/.test(t)) banner = true;
          const c = getClassName(node).toLowerCase();
          if (/banner|header|last|history|top-?bar|resume/.test(c)) banner = true;
        }
        if (card) sc += 100;
        if (banner) sc -= 100;
        const tx = cleanText(el.textContent || '').replace(/\s+/g, '');
        if (tx === '进入培训班') sc += 10;
        try { if (isVisible(el)) sc += 2; } catch (e) {}
        return { sc, card, banner, cardTitle };
      };
      let best = list[0], bestInfo = scoreOf(list[0]);
      for (let i = 1; i < list.length; i++) {
        const info = scoreOf(list[i]);
        if (info.sc > bestInfo.sc) { best = list[i]; bestInfo = info; }
      }
      if ((S.projTries || 0) >= 3) {
        S.status = '点了“进入培训班”没反应，请手动点进专题页';
        publish(null, null);
        return;
      }
      S.projTries = (S.projTries || 0) + 1;
      S.projClickAt = now;
      S.status = '进入培训班' + (bestInfo.cardTitle ? '：' + shortText(bestInfo.cardTitle, 18) : '') + '…';
      publish(null, null);
      clickEl(best);
    } else {
      S.status = '请打开培训班详情页（能看到专题和“去学习”的那一页）';
      publish(null, null);
    }
  }

  function probePilot() {
    const now = Date.now();
    const out = {
      kind: pilotPageKind(),
      detailUrl: String(PILOT.detailUrl || '').slice(0, 160),
      finished: !!PILOT.finished,
      doneCourses: (PILOT.doneCourses || []).slice(-20).map(x => shortText(x, 50)),
      doneUrls: (PILOT.doneUrls || []).slice(-20),
      topicTried: (PILOT.topicTried || []).slice(-12).map(x => shortText(x, 30)),
      topicKey: shortText(PILOT.topicKey || '', 30),
      current: PILOT.current ? { key: shortText(PILOT.current.key, 50), title: shortText(PILOT.current.title || '', 30), url: String(PILOT.current.url || '').slice(0, 120) } : null,
      activeCourse: S.activeCourse ? { mine: S.activeCourse.id === TABID, key: shortText(S.activeCourse.key || '', 50), age: Math.round((now - (S.activeCourse.ts || 0)) / 1000) } : null,
      leader: S.leader ? { mine: S.leader.id === TABID, age: Math.round((now - (S.leader.ts || 0)) / 1000) } : null
    };
    if (pilotPageKind() === 'detail') {
      const scan = getDetailScan(true);
      out.buttons = scan.buttons.slice(0, 40).map(b => ({
        title: shortText(b.title, 40), done: b.done, label: shortText(b.label, 50),
        href: String(b.href || '').slice(0, 120), cls: getClassName(b.el).slice(0, 60)
      }));
      out.tabs = scan.tabs.slice(0, 12).map(t => ({ text: shortText(t.text, 30), key: shortText(t.key, 30), active: t.active, cls: getClassName(t.el).slice(0, 60) }));
      const btnLike = [];
      try {
        let n = 0;
        for (const el of document.querySelectorAll('a,button,[role="button"]')) {
          if (++n > 200) break;
          if (isPanelEl(el)) continue;
          const t = cleanText(el.textContent || '');
          if (!t || t.length > 16 || !isVisible(el)) continue;
          btnLike.push(shortText(t, 16) + '|' + el.tagName.toLowerCase() + '.' + getClassName(el).slice(0, 30));
        }
      } catch (e) {}
      out.btnLike = btnLike.slice(0, 60);
      const topicCands = [];
      try {
        let n = 0;
        for (const el of document.querySelectorAll('a,button,li,div,span,p')) {
          if (++n > 6000) break;
          if (isPanelEl(el)) continue;
          const t = cleanText(el.textContent || '');
          if (!t || t.length > 24 || !/专题|主题/.test(t)) continue;
          if (!isVisible(el)) continue;
          let r = null;
          try { const q = el.getBoundingClientRect(); r = [Math.round(q.left), Math.round(q.top), Math.round(q.width), Math.round(q.height)]; } catch (e2) {}
          topicCands.push({ text: shortText(t, 24), tag: el.tagName.toLowerCase(), cls: getClassName(el).slice(0, 50), active: tabLooksActive(el), r });
          if (topicCands.length >= 30) break;
        }
      } catch (e) {}
      out.topicCands = topicCands;
    }
    if (pilotPageKind() === 'course') {
      const courseCands = [];
      try {
        const sels = '.leaf-detail,.study-unit,.leaf-title,.fl.ellipsis,.progress-wrap,[class*="leaf"],[class*="study"],[class*="unit"]';
        let n = 0;
        for (const el of document.querySelectorAll(sels)) {
          if (++n > 120) break;
          if (isPanelEl(el)) continue;
          if (el.children.length > 5) continue;
          if (!isVisible(el)) continue;
          let r = null;
          try { const q = el.getBoundingClientRect(); r = [Math.round(q.left), Math.round(q.top), Math.round(q.width), Math.round(q.height)]; } catch (e2) {}
          let html = '';
          try { html = (el.outerHTML || '').replace(/\s+/g, ' ').slice(0, 260); } catch (e2) {}
          courseCands.push({ tag: el.tagName.toLowerCase(), cls: getClassName(el).slice(0, 60), text: shortText(normText(el), 40), r, html });
          if (courseCands.length >= 24) break;
        }
      } catch (e) {}
      out.courseCands = courseCands;
    }
    return out;
  }

  /* ======================= 状态上报 ======================= */
  function publish(v, items) {
    const now = Date.now();
    if (now - S.lastPubAt < 1000) return;
    S.lastPubAt = now;
    const arr = items || [];
    if (!IS_TOP && !v && arr.length < 2) return;   // 子框架里无关的 iframe 不上报
    let done = 0, total = 0;
    for (const it of arr) {
      if (it.status === 'skip') continue;
      total++;
      if (it.status === 'done' || doneTexts.has(it.text)) done++;
    }
    const pk = pilotPageKind();
    const st = {
      ts: now,
      tab: TABID,
      kind: (pk === 'detail' || pk === 'projects') ? 'nav' : 'learn',
      href: String(location.href || '').slice(0, 220),
      enabled: !!CFG.enabled,
      status: S.status || '待机',
      total,
      done,
      cur: (S.curTitle || S.lastClickedText) ? shortText(S.curTitle || S.lastClickedText, 26) : '',
      pos: S.posIdx,
      rate: (v && isFinite(v.playbackRate)) ? v.playbackRate : 0,
      t: (v && isFinite(v.currentTime)) ? Math.round(v.currentTime) : 0,
      d: (v && isFinite(v.duration)) ? Math.round(v.duration) : 0,
      playing: !!(v && !v.paused && !v.ended),
      allDone: !!S.allDone,
      halted: !!S.navHalted,
      frame: IS_TOP ? 1 : 0
    };
    sSet({ [STATE_KEY]: st });
  }

  /* ======================= 诊断 ======================= */
  function probeDom() {
    const out = { counts: {}, items: [], ancestors: [] };
    const sels = ['.leaf-detail', '.study-unit', '.leaf-item', '.leaf-item-status', '.leaf-item-title', '.leaf-title',
      '.btn-next', '.progress-wrap', '.nav-item-list', '.nav-item', '.expand-icon', 'i.icon--shipin', 'i.icon--suo',
      '.fl.ellipsis', 'img', 'button', '[class*="chapter"]', '[class*="section"]'];
    for (const s of sels) { try { out.counts[s] = document.querySelectorAll(s).length; } catch (e) {} }
    let cat = null;
    try { cat = getCatalog(true); } catch (e) {}
    const items = cat ? cat.items : [];
    for (const it of items.slice(0, 5)) {
      if (!it || !it.el) continue;
      let html = '';
      try { html = (it.el.outerHTML || '').replace(/\s+/g, ' ').slice(0, 500); } catch (e) {}
      out.items.push({ text: shortText(it.text, 40), cls: getClassName(it.el).slice(0, 80), html });
    }
    const first = items[0] && items[0].el;
    if (first) {
      let cur = first;
      for (let i = 0; i < 5 && cur && cur !== document.body; i++, cur = cur.parentElement) {
        out.ancestors.push(cur.tagName.toLowerCase() + (getClassName(cur) ? '.' + getClassName(cur).trim().split(/\s+/).slice(0, 4).join('.') : '') +
          ' | text=' + shortText(normText(cur), 50) + ' | kids=' + cur.children.length);
      }
    }
    return out;
  }
  function buildDiag() {
    let v = null;
    try { v = findMainVideo(); } catch (e) {}
    let cat = null;
    try { cat = getCatalog(true); } catch (e) {}
    const items = cat ? cat.items : [];
    const statusCounts = { done: 0, doing: 0, none: 0, skip: 0, unknown: 0 };
    const itemBrief = [];
    for (const it of items) {
      statusCounts[it.status] = (statusCounts[it.status] || 0) + 1;
      if (itemBrief.length < 40) {
        let icons = [];
        try { icons = itemStatusIcon(it.el).slice(0, 3).map(ic => ({ tag: ic.tag, cls: ic.cls, color: ic.colorStr, st: ic.status })); } catch (e) {}
        let lbl = '';
        try { lbl = nodeTypeLabel(it.el); } catch (e) {}
        itemBrief.push({ text: shortText(it.text, 40), status: it.status, lbl, icons, cls: getClassName(it.el).slice(0, 80) });
      }
    }
    const startHits = [];
    for (const sel of START_SELS) {
      let n = 0;
      try { n = document.querySelectorAll(sel).length; } catch (e) {}
      if (n) startHits.push(sel + '×' + n);
    }
    let groups = [];
    try { groups = structureGroups().slice(0, 4).map(g => ({ n: g.items.length, score: Math.round(g.score), first: shortText(normText(g.items[0]), 24) })); } catch (e) {}
    let playCands = [];
    try { playCands = v ? playCandidates(v).slice(0, 6).map(el => el.tagName.toLowerCase() + '.' + getClassName(el).slice(0, 50)) : []; } catch (e) {}
    return {
      href: String(location.href || ''),
      top: IS_TOP,
      pilot: (() => { try { return probePilot(); } catch (e) { return null; } })(),
      ts: new Date().toISOString(),
      enabled: CFG.enabled,
      cfg: CFG,
      mainWorld: mainWorldReady(),
      rule: siteRuleFor(location.host) ? siteRuleFor(location.host).match : null,
      posIdx: S.posIdx,
      curTitle: S.curTitle,
      lastClickedText: S.lastClickedText,
      standby: !!S.standby,
      origin: S.origin ? { url: String(S.origin.url || '').slice(0, 120), text: shortText(S.origin.text || '', 24), ago: Math.round((Date.now() - (S.origin.ts || 0)) / 1000) } : null,
      otherLease: S.otherLease ? { mine: S.otherLease.id === TABID, ago: Math.round((Date.now() - (S.otherLease.ts || 0)) / 1000) } : null,
      dom: probeDom(),
      status: S.status,
      navHalted: S.navHalted,
      itemCount: items.length,
      statusCounts,
      items: itemBrief,
      videos: v ? [{ t: +(v.currentTime || 0).toFixed(1), d: +(v.duration || 0).toFixed(1), paused: v.paused, ended: v.ended, rate: v.playbackRate, ready: v.readyState, net: v.networkState }] : [],
      videoEls: document.querySelectorAll('video').length,
      startButtonHits: startHits,
      playCandidates: playCands,
      structGroups: groups,
      anchor: !!findCatalogScope(),
      win: [innerWidth, innerHeight]
    };
  }

  /* ======================= 指令处理（面板 / 弹窗 → storage → 各框架） ======================= */
  function handleCmd(cmd) {
    if (!cmd || !cmd.act) return;
    if (cmd.nonce === lastNonce) return;
    lastNonce = cmd.nonce || '';
    if (Date.now() - (cmd.ts || 0) > 5000) return;
    const now = Date.now();
    if (cmd.act === 'next') {
      let cat = null;
      try { cat = getCatalog(true); } catch (e) {}
      const items = cat ? cat.items : [];
      if (items.length >= 2) {
        S.autoPlayUntil = now + 20000;
        S.standby = false; S.soloDone = false;
        goNextLesson(items, now, 'manual', undefined, currentItemIdx(items));
        publish(null, items);
      }
    } else if (cmd.act === 'play') {
      S.autoPlayUntil = now + 20000;
      S.pausedSince = 0;
      S.endedSignal = 0; S.endedSignalSince = 0;
      S.lastPlayClickAt = 0;
      S.standby = false; S.soloDone = false;
      let v = null;
      try { v = findMainVideo(); } catch (e) {}
      if (v) {
        const ok = tryClickPlay(v);
        S.status = ok ? '手动触发播放…' : '等待继续播放…';
      } else {
        clickStartWithoutVideo(now);
        S.status = '手动触发：正在点大播放键…';
      }
      publish(v, null);
    } else if (cmd.act === 'reset') {
      S.navHalted = false; S.navStreak = 0; S.posIdx = -1; S.lastClickedText = ''; S.curTitle = '';
      S.endedSignal = 0; S.endedSignalSince = 0; S.pausedSince = 0; S.resumeTries = 0;
      S.startTries = 0; S.startClickAt = 0; S.startLastPos = ''; S.startPosAt = 0; S.startTotal = 0; S.waitSince = 0;
      S.lastPlayClickAt = 0; S.allDone = false; S.speedMiss = 0; S.speedBtnAt = 0;
      S.standby = false; S.soloDone = false; S.sawOtherAt = 0; S.returned = false;
      S.courseFinished = false; S.goClickAt = 0; S.goTries = {}; S.skipKeys = {};
      S.tabSwitchAt = 0; S.tabSwitchTarget = ''; S.tabSwitchText = ''; S.tabSigBefore = null; S.tabClickCount = 0;
      S.claimPending = true; S.projTries = 0; S.projClickAt = 0;
      sGet([PILOT_KEY], (d) => {
        const p = normPilot(d[PILOT_KEY]);
        p.topicTried = []; p.finished = false; p.topicKey = '';
        PILOT = p; pilotSave();
      });
      clickedAt = new WeakMap();
      S.status = '已重置，重新开始';
      S.lastPubAt = 0;
      publish(null, null);
    } else if (cmd.act === 'diag') {
      try { sSet({ [DIAG_KEY]: { fid: FID, ts: Date.now(), data: buildDiag() } }); } catch (e) {}
    }
  }

  function applyCfg(v) {
    const wasEnabled = !!CFG.enabled;
    CFG = Object.assign({}, DEF, v || {});
    S.rateFailSince = 0;
    S.speedUiAt = 0;
    if (!wasEnabled && CFG.enabled) {
      S.autoPlayUntil = Date.now() + 15000;
      S.navHalted = false; S.navStreak = 0; S.pausedSince = 0;
      S.endedSignal = 0; S.endedSignalSince = 0;
      S.status = '自动连播已开启';
    }
    syncMainWorld();
    syncPanel();
  }

  /* ======================= 页面右下角面板（仅顶层页面） ======================= */
  let panelHost = null, panelShadow = null, panelRefs = null, panelTimer = 0, panelCollapsed = false, lastAgg = null;

  function isPanelEl(el) {
    try { return !!(panelHost && el && (el === panelHost || panelHost.contains(el))); } catch (e) { return false; }
  }

  const PANEL_HTML = [
    '<style>',
    ':host{all:initial}',
    '.card{width:254px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;font-size:12px;line-height:1.45;color:#1f2937;background:#ffffff;border:1px solid rgba(15,23,42,.14);border-radius:12px;box-shadow:0 8px 28px rgba(15,23,42,.22);overflow:hidden;user-select:none}',
    '.card.mini{width:auto;min-width:150px}',
    '.hd{display:flex;align-items:center;gap:7px;padding:7px 10px;background:#2563eb;color:#fff;font-weight:600;font-size:13px}',
    '.dot{width:8px;height:8px;border-radius:50%;background:#86efac;flex:none}',
    '.dot.off{background:#fdba74}',
    '.dot.err{background:#fca5a5}',
    '.ttl{flex:1;white-space:nowrap}',
    '.mini-b{background:transparent;border:0;color:#fff;font-size:15px;cursor:pointer;padding:0 4px;line-height:1;font-family:inherit}',
    '.bd{padding:8px 10px 10px}',
    '.card.mini .bd{display:none}',
    '.st{font-size:12px;color:#111827;min-height:34px;word-break:break-all}',
    '.bar{height:4px;border-radius:2px;background:#e5e7eb;margin:5px 0 6px;overflow:hidden}',
    '.bar i{display:block;height:100%;background:#2563eb;width:0;border-radius:2px}',
    '.meta{font-size:11px;color:#6b7280;min-height:15px;word-break:break-all}',
    '.row{display:flex;gap:6px;margin-top:6px;align-items:center}',
    'button.b{flex:1;height:26px;border:1px solid #d1d5db;background:#f9fafb;border-radius:6px;font-size:12px;color:#111827;cursor:pointer;padding:0 4px;font-family:inherit;white-space:nowrap}',
    'button.b:hover{background:#eef2ff;border-color:#93c5fd}',
    'button.b.on{background:#2563eb;color:#fff;border-color:#2563eb}',
    '.lab{font-size:11px;color:#6b7280;flex:none}',
    'select{flex:1;height:26px;border:1px solid #d1d5db;border-radius:6px;font-size:12px;background:#fff;color:#111827;font-family:inherit;padding:0 2px}',
    '</style>',
    '<div class="card" id="card">',
    '  <div class="hd"><span class="dot" id="dot"></span><span class="ttl">雨课堂连播</span><button class="mini-b" data-act="collapse" title="收起/展开">–</button></div>',
    '  <div class="bd">',
    '    <div class="st" id="st">读取状态…</div>',
    '    <div class="bar"><i id="bar"></i></div>',
    '    <div class="meta" id="meta"></div>',
    '    <div class="row"><button class="b" data-act="toggle" id="tg">暂停自动</button><button class="b" data-act="play">立即播放</button></div>',
    '    <div class="row"><button class="b" data-act="next">下一节</button><button class="b" data-act="reset">重置</button></div>',
    '    <div class="row"><span class="lab">倍速</span><select id="spd"><option value="1">1.0x</option><option value="1.25">1.25x</option><option value="1.5">1.5x</option><option value="2">2.0x</option><option value="3">3.0x</option></select><button class="b" data-act="diag" style="flex:none;padding:0 8px">诊断</button></div>',
    '  </div>',
    '</div>'
  ].join('');

  function mountPanel() {
    if (!IS_TOP || panelHost) return;
    try {
      panelHost = document.createElement('div');
      panelHost.id = 'cap-panel-host';
      panelHost.setAttribute('data-cap-panel', '1');
      panelHost.style.cssText = 'all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483642;';
      panelShadow = panelHost.attachShadow({ mode: 'open' });
      panelShadow.innerHTML = PANEL_HTML;
      (document.body || document.documentElement).appendChild(panelHost);
      panelRefs = {
        card: panelShadow.getElementById('card'),
        st: panelShadow.getElementById('st'),
        bar: panelShadow.getElementById('bar'),
        meta: panelShadow.getElementById('meta'),
        dot: panelShadow.getElementById('dot'),
        tg: panelShadow.getElementById('tg'),
        spd: panelShadow.getElementById('spd')
      };
      panelShadow.addEventListener('click', (e) => {
        const path = e.composedPath ? e.composedPath() : [];
        let btn = null;
        for (const n of path) { if (n && n.getAttribute && n.getAttribute('data-act')) { btn = n; break; } }
        if (!btn) return;
        const act = btn.getAttribute('data-act');
        if (act === 'collapse') {
          panelCollapsed = !panelCollapsed;
          if (panelCollapsed) panelRefs.card.className = 'card mini';
          else panelRefs.card.className = 'card';
          try { btn.textContent = panelCollapsed ? '+' : '–'; } catch (e2) {}
          return;
        }
        if (act === 'toggle') {
          sSet({ [CFG_KEY]: Object.assign({}, CFG, { enabled: !CFG.enabled }) });
          return;
        }
        if (act === 'diag') {
          sendCmd('diag');
          setTimeout(exportDiagFile, 1000);
          return;
        }
        sendCmd(act);
      });
      panelRefs.spd.addEventListener('change', (e) => {
        const sp = parseFloat(e.target.value) || 2;
        S.speedMiss = 0; S.speedBtnAt = 0;
        sSet({ [CFG_KEY]: Object.assign({}, CFG, { speed: sp }) });
      });
      panelTimer = setInterval(pullStates, 700);
      pullStates();
    } catch (e) {}
  }

  function sendCmd(act) {
    sSet({ [CMD_KEY]: { act, ts: Date.now(), nonce: Math.random().toString(36).slice(2, 10) } });
  }

  function aggregate(states) {
    if (!states || !states.length) return null;
    const now = Date.now();
    let cat = null, vid = null, nav = null, latest = null;
    for (const s of states) {
      if (!s) continue;
      if (!latest || s.ts > latest.ts) latest = s;
      if (s.kind === 'nav') { if (!nav || s.ts > nav.ts) nav = s; continue; }
      if (s.total >= 2 && (!cat || (s.frame ? 1 : 0) > (cat.frame ? 1 : 0) || (s.frame === cat.frame && s.ts > cat.ts))) cat = s;
      if ((s.playing || s.d > 0 || s.t > 0) && (!vid || (s.playing && !vid.playing) || (s.playing === vid.playing && s.ts > vid.ts))) vid = s;
    }
    const catFresh = !!(cat && now - cat.ts < 6000);
    if (!catFresh) {
      if (nav && (!cat || nav.ts > cat.ts - 1500)) return Object.assign({}, nav);
      if (cat) {
        const o = Object.assign({}, cat);
        if (vid) { o.playing = vid.playing; o.rate = vid.rate; o.t = vid.t; o.d = vid.d; }
        return o;
      }
      return latest ? Object.assign({}, latest) : null;
    }
    const out = Object.assign({}, cat);
    if (vid) {
      out.playing = vid.playing; out.rate = vid.rate; out.t = vid.t; out.d = vid.d;
      if (vid.playing && /等待|加载|已切换|点开/.test(out.status || '') && String(out.status || '').indexOf('另一标签页') < 0) out.status = vid.status;
    }
    return out;
  }

  function pullStates() {
    sGet(null, (all) => {
      const states = [];
      const stale = [];
      for (const k in all) {
        if (k.indexOf('cap_state_') !== 0) continue;
        const st = all[k];
        if (!st || Date.now() - (st.ts || 0) > 15000) stale.push(k);
        else if (Date.now() - (st.ts || 0) < 8000) states.push(st);
      }
      if (stale.length) sRemove(stale);
      // 本页自己的状态优先（别的标签页留下的旧课程状态不要盖住当前页面）
      let own = null;
      for (const s of states) { if (s && s.tab === TABID) own = s; }
      if (own && (own.kind === 'nav' || own.total > 0 || own.playing || own.d > 0)) {
        lastAgg = own;
      } else {
        lastAgg = aggregate(states);
      }
      renderPanel(lastAgg);
    });
  }

  function syncPanel() {
    try { renderPanel(lastAgg); } catch (e) {}
  }

  function fmtClock(sec) {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(sec / 60), s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  function renderPanel(st) {
    if (!panelRefs) return;
    const elSt = panelRefs.st, meta = panelRefs.meta, bar = panelRefs.bar, dot = panelRefs.dot, tg = panelRefs.tg;
    if (tg) {
      tg.textContent = CFG.enabled ? '暂停自动' : '开启自动';
      tg.className = 'b' + (CFG.enabled ? '' : ' on');
    }
    const spd = panelRefs.spd;
    if (spd && String(spd.value) !== String(Number(CFG.speed))) {
      try { spd.value = String(Number(CFG.speed)); } catch (e) {}
    }
    if (!CFG.enabled) {
      elSt.textContent = '自动连播已关闭（点“开启自动”恢复）';
      dot.className = 'dot off';
      meta.textContent = '';
      bar.style.width = '0%';
      return;
    }
    if (!st) {
      elSt.textContent = '等待页面状态…打开雨课堂课程学习页后自动开始';
      dot.className = 'dot off';
      meta.textContent = '';
      bar.style.width = '0%';
      return;
    }
    elSt.textContent = st.status || '…';
    dot.className = 'dot' + (st.playing ? '' : (st.halted ? ' err' : ' off'));
    const bits = [];
    if (st.total) bits.push('已完成 ' + st.done + ' / ' + st.total + ' 节');
    if (st.cur) bits.push('当前：' + shortText(st.cur, 18));
    if (st.d > 0) bits.push(fmtClock(st.t) + ' / ' + fmtClock(st.d));
    meta.textContent = bits.join(' · ');
    const pct = st.d > 0 ? Math.max(0, Math.min(100, Math.round((st.t / st.d) * 100))) : 0;
    bar.style.width = pct + '%';
  }

  function exportDiagFile() {
    sGet(null, (all) => {
      const out = { exportedAt: new Date().toISOString(), page: location.href, ua: navigator.userAgent, frames: [] };
      const rm = [];
      const raw = [];
      for (const k in all) {
        if (k.indexOf('cap_diag_') === 0) { raw.push({ key: k, v: all[k] }); rm.push(k); }
      }
      // 只留各标签页的主页面（和真正带视频/目录的框架）；AI 助手那些小 iframe 不放进报告
      raw.sort((a, b) => ((b.v && b.v.ts) || 0) - ((a.v && a.v.ts) || 0));
      for (const it of raw) {
        const f = it.v && it.v.data;
        if (!f) continue;
        if (!(f.top === true || (f.videoEls || 0) > 0 || (f.itemCount || 0) > 0)) continue;
        out.frames.push(f);
        if (out.frames.length >= 16) break;
      }
      if (!out.frames.length) out.frames.push(buildDiag());
      try {
        const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = '雨课堂连播诊断-' + Date.now() + '.json';
        (document.body || document.documentElement).appendChild(a);
        a.click();
        setTimeout(() => { try { a.remove(); URL.revokeObjectURL(a.href); } catch (e) {} }, 1500);
      } catch (e) {}
      if (rm.length) sRemove(rm);
      if (panelRefs && panelRefs.st) panelRefs.st.textContent = '诊断文件已导出到“下载”文件夹';
    });
  }

  /* ======================= 启动 ======================= */
  sGet([CFG_KEY, DONE_KEY, LEASE_KEY, ORIGIN_KEY, STUDY_KEY, PILOT_KEY, LEADER_KEY, ACTIVE_KEY], (d) => {
    if (d[CFG_KEY]) CFG = Object.assign({}, DEF, d[CFG_KEY]);
    if (Array.isArray(d[DONE_KEY])) doneTexts = new Set(d[DONE_KEY]);
    S.otherLease = d[LEASE_KEY] || null;
    if (d[ORIGIN_KEY] && d[ORIGIN_KEY].url) S.origin = d[ORIGIN_KEY];
    S.studyTab = d[STUDY_KEY] || null;
    PILOT = normPilot(d[PILOT_KEY]);
    S.leader = d[LEADER_KEY] || null;
    S.activeCourse = d[ACTIVE_KEY] || null;
    syncMainWorld();
    syncPanel();
  });

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[CFG_KEY]) applyCfg(changes[CFG_KEY].newValue);
      if (changes[CMD_KEY]) handleCmd(changes[CMD_KEY].newValue);
      if (changes[LEASE_KEY]) S.otherLease = changes[LEASE_KEY].newValue || null;
      if (changes[ORIGIN_KEY]) S.origin = changes[ORIGIN_KEY].newValue || S.origin;
      if (changes[STUDY_KEY]) S.studyTab = changes[STUDY_KEY].newValue || null;
      if (changes[PILOT_KEY]) PILOT = normPilot(changes[PILOT_KEY].newValue);
      if (changes[DONE_KEY]) {
        try {
          const nv = changes[DONE_KEY].newValue;
          doneTexts = new Set(Array.isArray(nv) ? nv : []);
        } catch (e) {}
      }
      if (changes[LEADER_KEY]) S.leader = changes[LEADER_KEY].newValue || null;
      if (changes[ACTIVE_KEY]) S.activeCourse = changes[ACTIVE_KEY].newValue || null;
    });
  } catch (e) {}
  try {
    const bye = () => {
      try { if (S.leaseOwned) { S.leaseOwned = false; sRemove(LEASE_KEY); } } catch (e) {}
      try { if (S.studyOwned) { S.studyOwned = false; sRemove(STUDY_KEY); } } catch (e) {}
      try { if (S.activeOwned) { S.activeOwned = false; sRemove(ACTIVE_KEY); } } catch (e) {}
      try { if (S.leader && S.leader.id === TABID) sRemove(LEADER_KEY); } catch (e) {}
    };
    window.addEventListener('pagehide', bye);
    window.addEventListener('beforeunload', bye);
  } catch (e) {}
  try {
    document.addEventListener('visibilitychange', () => {
      try { if (document.visibilityState === 'visible') { S.claimPending = true; } } catch (e) {}
    });
  } catch (e) {}
  // 内嵌的视频 iframe 播完会发来通知：外层页面负责返回课程目录/专题页
  try {
    window.addEventListener('message', (ev) => {
      if (!IS_TOP) return;
      const d = ev && ev.data;
      if (!d || d.__capSoloDone !== true) return;
      const now = Date.now();
      const u = String(d.originUrl || '');
      S.standby = true;
      S.status = '本节已播完，正在返回课程目录…';
      publish(null, null);
      try { sRemove(ORIGIN_KEY); } catch (e) {}
      if (S.activeOwned) { S.activeOwned = false; try { sRemove(ACTIVE_KEY); } catch (e) {} }
      setTimeout(() => { try { window.close(); } catch (e) {} }, 300);
      setTimeout(() => {
        try {
          if (u) location.href = u;
          else if (history.length > 1) history.back();
        } catch (e) {}
      }, 900);
    });
  } catch (e) {}

  if (IS_TOP) mountPanel();
  setInterval(() => { try { tick(); } catch (e) {} }, 500);
  setTimeout(() => { try { tick(); } catch (e) {} }, 800);
})();
