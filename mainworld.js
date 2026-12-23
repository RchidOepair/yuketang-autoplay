/* 雨课堂连播助手 · mainworld.js（运行在页面自己的 JS 环境，manifest 里 world:"MAIN"）
 * 背景：雨课堂播放器大约每 0.3 秒就把 <video> 的 playbackRate 写回它自己的状态（1x），
 *       直接设置 playbackRate 必被覆盖；它的倍速菜单又靠 CSS :hover 展开，脚本点不开。
 * 这里只做两件事：
 *   1) 媒体状态锁：在 <video> 元素实例上包一层 playbackRate setter —— 锁开启时吞掉播放器发起的回写，
 *      只放行本脚本自己的写入（由内容脚本通过 postMessage 下发目标倍速）
 *   2) 防切屏暂停：雨课堂在标签页失焦/切走时会暂停视频；锁开启期间屏蔽 window/document 上的
 *      visibilitychange、blur 监听，并把 document.hidden / visibilityState 伪装成"可见"
 * 不碰 muted / volume / currentTime，不拦截任何网络请求，不改播放进度。
 * 收到 {type:'unlock'} 后两件事都立刻失效，页面恢复自主控制。
 */
(() => {
  'use strict';
  if (window.__capMainWorldLoaded) return;
  window.__capMainWorldLoaded = true;

  const BLOCK_TYPES = { visibilitychange: 1, webkitvisibilitychange: 1, blur: 1, freeze: 1 };
  let lockOn = false, lockRate = 0;
  // 防切屏默认就开着：页面主脚本通常在文档加载早期就注册可见性监听，
  // 必须赶在它前面拦截，等收到内容脚本的 unlock 才放开
  let antiOn = true;

  /* ---------- 1. 防切屏暂停：拦截注册在 window/document 上的可见性/失焦监听 ---------- */
  const origAdd = EventTarget.prototype.addEventListener;
  function isGlobalTarget(t) {
    try { return t === window || t === document; } catch (e) { return false; }
  }
  try {
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      try {
        if (antiOn && isGlobalTarget(this) && BLOCK_TYPES[String(type).toLowerCase()]) return;
      } catch (e) {}
      return origAdd.call(this, type, listener, options);
    };
  } catch (e) {}

  function overrideProp(target, prop, fake) {
    let realGetter = null;
    try {
      let d = Object.getOwnPropertyDescriptor(target, prop);
      if (!d) d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), prop);
      if (d && typeof d.get === 'function') realGetter = d.get;
    } catch (e) {}
    try {
      Object.defineProperty(target, prop, {
        configurable: true,
        enumerable: false,
        get() {
          if (antiOn) return fake;
          try { return realGetter ? realGetter.call(target) : fake; } catch (e) { return fake; }
        },
        set() {}
      });
    } catch (e) {}
  }
  overrideProp(document, 'hidden', false);
  overrideProp(document, 'visibilityState', 'visible');
  overrideProp(document, 'webkitHidden', false);
  overrideProp(document, 'webkitVisibilityState', 'visible');
  overrideProp(document, 'onvisibilitychange', null);
  overrideProp(window, 'onblur', null);

  const origHasFocus = (() => { try { return document.hasFocus.bind(document); } catch (e) { return null; } })();
  try {
    document.hasFocus = function () {
      if (antiOn) return true;
      try { return origHasFocus ? origHasFocus() : true; } catch (e) { return true; }
    };
  } catch (e) {}

  /* ---------- 2. 媒体状态锁：只包 <video> 实例上的 playbackRate ---------- */
  let rateDesc = null;
  try { rateDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate'); } catch (e) {}
  const patched = new WeakSet();

  function patchVideo(v) {
    if (!v || patched.has(v) || !rateDesc || typeof rateDesc.get !== 'function' || typeof rateDesc.set !== 'function') return;
    patched.add(v);
    try {
      Object.defineProperty(v, 'playbackRate', {
        configurable: true,
        enumerable: rateDesc.enumerable !== false,
        get() { return rateDesc.get.call(this); },
        set(val) {
          if (lockOn && !this.__capAllowRate) return;   // 吞掉播放器的回写
          rateDesc.set.call(this, val);
        }
      });
    } catch (e) {}
  }

  function enforce() {
    if (!lockOn || !lockRate) return;
    let list = [];
    try { list = document.querySelectorAll('video'); } catch (e) { return; }
    for (const v of list) {
      patchVideo(v);
      try {
        if (Math.abs(Number(v.playbackRate) - lockRate) > 0.001) {
          v.__capAllowRate = true;
          try { v.playbackRate = lockRate; } catch (e) {}
          v.__capAllowRate = false;
        }
      } catch (e) { try { v.__capAllowRate = false; } catch (e2) {} }
    }
  }

  let timer = 0, mo = null;
  function startLock() {
    if (timer) return;
    timer = setInterval(enforce, 150);
    try {
      mo = new MutationObserver((recs) => {
        if (!lockOn) return;
        for (const r of recs) {
          const nodes = r.addedNodes;
          for (let i = 0; i < nodes.length; i++) {
            const n = nodes[i];
            if (!n || n.nodeType !== 1) continue;
            if (n.tagName === 'VIDEO' || (n.querySelector && n.querySelector('video'))) { enforce(); return; }
          }
        }
      });
      mo.observe(document.documentElement || document, { childList: true, subtree: true });
    } catch (e) {}
  }
  function stopLock() {
    if (timer) { clearInterval(timer); timer = 0; }
    if (mo) { try { mo.disconnect(); } catch (e) {} mo = null; }
  }

  window.addEventListener('message', (ev) => {
    const d = ev && ev.data;
    if (!d || d.__capMain !== true) return;
    if (d.type === 'lock') {
      const rate = Number(d.rate) || 0;
      antiOn = d.antiPause !== false;
      if (rate > 0) {
        lockRate = rate;
        lockOn = true;
        startLock();
        enforce();
      } else {
        lockOn = false;
        lockRate = 0;
        stopLock();
      }
    } else if (d.type === 'unlock') {
      lockOn = false;
      lockRate = 0;
      antiOn = false;
      stopLock();
    }
  }, false);

  /* ---------- 3. 自动点击时把“另开新标签页”改成当前标签页跳转 ----------
   * 浏览器会拦截脚本触发的 window.open / target=_blank（弹窗拦截），
   * 插件自动点“去学习/课程内容”时临时打开这个开关（几秒后自动失效）：
   * 页面若调用 window.open 或点 target=_blank 链接打开课程/视频，就直接在当前标签页跳转，
   * 由插件的“回到专题页/课程页”流程接管；用户自己手动点击不受影响。 */
  // 内容脚本点之前会同步在 <html data-cap-nav="到期毫秒"> 上打标记（同一时刻的内容脚本和主环境都能读到）
  function navAutoOn() {
    try {
      const v = Number(document.documentElement.getAttribute('data-cap-nav') || 0);
      return v > Date.now();
    } catch (e) { return false; }
  }
  function navOff() {
    try { document.documentElement.removeAttribute('data-cap-nav'); } catch (e) {}
  }
  const NAV_URL_RE = /\/studycontent|\/video\/|lms-graph\/|trainingproject\/mytraining\//i;
  try {
    const origOpen = window.open;
    window.open = function (url) {
      try {
        const s = String(url == null ? '' : url);
        if (navAutoOn() && s && /^(https?:\/\/|\/)/i.test(s) && NAV_URL_RE.test(s)) {
          navOff();
          location.href = new URL(s, location.href).href;
          return null;
        }
      } catch (e) {}
      return origOpen.apply(this, arguments);
    };
  } catch (e) {}
  try {
    document.addEventListener('click', function (e) {
      if (!navAutoOn()) return;
      try {
        const t = e.target;
        const a = t && t.closest ? t.closest('a[href]') : null;
        if (!a) return;
        const href = a.getAttribute('href') || '';
        if (!href || href.charAt(0) === '#' || !NAV_URL_RE.test(href)) return;
        navOff();
        try { e.preventDefault(); } catch (e2) {}
        location.href = a.href || href;
      } catch (e2) {}
    }, true);
  } catch (e) {}

  try { document.documentElement.setAttribute('data-cap-main', '1'); } catch (e) {}
})();
