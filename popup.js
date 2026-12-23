/* 雨课堂连播助手 · popup.js（弹窗逻辑：读写配置、发指令、展示状态、复制诊断） */
(() => {
  'use strict';
  const CFG_KEY = 'cap_cfg_v1';
  const CMD_KEY = 'cap_cmd_v1';
  const DEF = { enabled: true, speed: 2, holdAfterEnd: 10, waitAfterSwitch: 8, resumeOnPause: true, resumeDelay: 6 };
  let CFG = Object.assign({}, DEF);
  let diagBusy = false;

  const $ = (id) => document.getElementById(id);

  function sSet(obj, cb) {
    try { chrome.storage.local.set(obj, () => { void chrome.runtime.lastError; cb && cb(); }); } catch (e) { cb && cb(); }
  }
  function sGet(keys, cb) {
    try { chrome.storage.local.get(keys, (d) => { void chrome.runtime.lastError; cb && cb(d || {}); }); } catch (e) { cb && cb({}); }
  }
  function sRemove(keys) {
    try { chrome.storage.local.remove(keys, () => { void chrome.runtime.lastError; }); } catch (e) {}
  }
  function sendCmd(act) {
    sSet({ [CMD_KEY]: { act, ts: Date.now(), nonce: Math.random().toString(36).slice(2, 10) } });
  }
  function shortText(t, n) {
    const s = String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
    const m = n || 20;
    return s.length > m ? s.slice(0, m) + '…' : s;
  }
  function fmtClock(sec) {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(sec / 60), s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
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

  function render(st) {
    const dot = $('dot'), stEl = $('st'), bar = $('bar'), meta = $('meta'), tg = $('toggle'), spd = $('spd');
    tg.textContent = CFG.enabled ? '暂停自动' : '开启自动';
    tg.className = 'b' + (CFG.enabled ? '' : ' on');
    if (spd && String(spd.value) !== String(Number(CFG.speed))) {
      try { spd.value = String(Number(CFG.speed)); } catch (e) {}
    }
    if (!CFG.enabled) {
      stEl.textContent = '自动连播已关闭（点“开启自动”恢复）';
      dot.className = 'dot off';
      meta.textContent = '';
      bar.style.width = '0%';
      return;
    }
    if (!st) {
      stEl.textContent = '当前页面未检测到状态。请先打开雨课堂的课程学习页（带视频目录的页面）。';
      dot.className = 'dot off';
      meta.textContent = '';
      bar.style.width = '0%';
      return;
    }
    stEl.textContent = st.status || '…';
    dot.className = 'dot' + (st.playing ? '' : (st.halted ? ' err' : ' off'));
    const bits = [];
    if (st.total) bits.push('已完成 ' + st.done + ' / ' + st.total + ' 节');
    if (st.cur) bits.push('当前：' + shortText(st.cur, 16));
    if (st.d > 0) bits.push(fmtClock(st.t) + ' / ' + fmtClock(st.d));
    meta.textContent = bits.join(' · ');
    const pct = st.d > 0 ? Math.max(0, Math.min(100, Math.round((st.t / st.d) * 100))) : 0;
    bar.style.width = pct + '%';
  }

  function refresh() {
    sGet([CFG_KEY], (d) => {
      if (d[CFG_KEY]) CFG = Object.assign({}, DEF, d[CFG_KEY]);
      sGet(null, (all) => {
        const states = [], stale = [];
        for (const k in all) {
          if (k.indexOf('cap_state_') !== 0) continue;
          const st = all[k];
          if (!st || Date.now() - (st.ts || 0) > 15000) stale.push(k);
          else if (Date.now() - (st.ts || 0) < 8000) states.push(st);
        }
        if (stale.length) sRemove(stale);
        render(aggregate(states));
      });
    });
  }

  function fallbackCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    } catch (e) {}
  }

  $('toggle').addEventListener('click', () => {
    CFG = Object.assign({}, CFG, { enabled: !CFG.enabled });
    sSet({ [CFG_KEY]: CFG }, refresh);
  });
  $('play').addEventListener('click', () => { sendCmd('play'); setTimeout(refresh, 500); });
  $('next').addEventListener('click', () => { sendCmd('next'); setTimeout(refresh, 500); });
  $('reset').addEventListener('click', () => { sendCmd('reset'); setTimeout(refresh, 500); });
  $('spd').addEventListener('change', (e) => {
    const sp = parseFloat(e.target.value) || 2;
    CFG = Object.assign({}, CFG, { speed: sp });
    sSet({ [CFG_KEY]: CFG }, refresh);
  });
  $('diag').addEventListener('click', () => {
    if (diagBusy) return;
    diagBusy = true;
    const btn = $('diag');
    btn.textContent = '收集中…';
    sendCmd('diag');
    setTimeout(() => {
      sGet(null, (all) => {
        const frames = [], rm = [];
        for (const k in all) {
          if (k.indexOf('cap_diag_') === 0) { frames.push(all[k].data); rm.push(k); }
        }
        const text = JSON.stringify({ exportedAt: new Date().toISOString(), frames }, null, 2);
        const done = () => {
          diagBusy = false;
          btn.textContent = '已复制';
          setTimeout(() => { btn.textContent = '复制诊断'; }, 2200);
        };
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done, () => { fallbackCopy(text); done(); });
          } else { fallbackCopy(text); done(); }
        } catch (e) { fallbackCopy(text); done(); }
        if (rm.length) sRemove(rm);
      });
    }, 800);
  });

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && (changes[CFG_KEY] || changes[CMD_KEY])) refresh();
    });
  } catch (e) {}

  refresh();
  setInterval(refresh, 1200);
})();
