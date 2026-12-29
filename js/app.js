/*
 * 링크박스(LinkBox) v1.1 — 로컬 우선(Local-First) 링크 보관함
 * - 기본: 모든 링크는 이 기기 브라우저(IndexedDB)에만 저장. 서버 전송 없음.
 * - 선택: 설정에서 본인 Supabase 무료 프로젝트를 연결하면 이메일 인증 후 동기화.
 * - 모든 동적 값은 DOM textContent / property로만 렌더링한다. (innerHTML 사용 안 함)
 */
(function () {
  'use strict';

  var DB = window.LinkBoxDB;
  var URLX = window.LinkBoxUrl;
  var SRC = window.LinkBoxSources;
  var SAMPLES = window.LinkBoxSamples;
  var TAGS = window.LinkBoxTags;
  var SYNC = window.LinkBoxSync;

  var LS_SETTINGS = 'linkbox.settings';
  var DEFAULT_SETTINGS = { theme: 'system', view: 'card', sort: 'pinned' };
  var DAY = 86400000;
  var HOUR = 3600000;
  var APP_URL = location.protocol === 'file:'
    ? location.href.split(/[?#]/)[0]
    : (location.origin + location.pathname).replace(/index\.html$/i, '');

  var settings = loadSettings();

  var state = {
    links: [],
    folders: [],
    tab: 'temp',
    q: '',
    folderId: 'all',
    source: 'all',
    tag: null,
    stale: 'all',
    sort: 'pinned',
    view: 'card',
    activeOwner: 'local',
    syncSnap: null,
    syncEditConfig: false,
    tempSyncEmail: '',
    pendingReload: false
  };

  var els = {};
  var sheetMode = null;
  var sheetOpts = {};
  var editingId = null;
  var lastFocus = null;
  var confirmResolve = null;
  var toastTimer = null;
  var recSession = null;
  var recTimer = null;
  var lastLaunch = { key: null, at: 0 };
  var LAST_LAUNCH_KEY = 'linkbox.lastLaunch';

  var SHEET_TITLES = {
    add: '링크 추가',
    edit: '링크 편집',
    settings: '설정',
    guide: '홈 화면 · 단축어 안내',
    merge: '로컬 링크 병합'
  };

  /* ============================ 작은 도우미 ============================ */

  function $(sel, root) {
    return (root || document).querySelector(sel);
  }
  function $all(sel, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(sel));
  }

  function appendChildNodes(el, children) {
    (children || []).forEach(function (child) {
      if (child == null || child === false || child === true) return;
      if (Array.isArray(child)) {
        appendChildNodes(el, child);
      } else if (typeof child === 'string' || typeof child === 'number') {
        el.appendChild(document.createTextNode(String(child)));
      } else {
        el.appendChild(child);
      }
    });
  }

  // 시큐어 DOM 빌더: 사용자 데이터는 textContent / property로만 넣는다.
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v == null || v === false) return;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = String(v);
        else if (k === 'value') el.value = v;
        else if (k === 'checked' || k === 'selected' || k === 'disabled' || k === 'hidden' || k === 'readOnly' || k === 'multiple') el[k] = !!v;
        else if (k === 'style' && typeof v === 'object') {
          Object.keys(v).forEach(function (sk) {
            el.style.setProperty(sk, v[sk]);
          });
        } else if (k === 'dataset' && typeof v === 'object') {
          Object.keys(v).forEach(function (dk) {
            el.dataset[dk] = v[dk];
          });
        } else if (k.slice(0, 2) === 'on' && typeof v === 'function') {
          el.addEventListener(k.slice(2).toLowerCase(), v);
        } else {
          el.setAttribute(k, v === true ? '' : String(v));
        }
      });
    }
    var kids = Array.prototype.slice.call(arguments, 2);
    appendChildNodes(el, kids);
    return el;
  }

  function setChildren(el, kids) {
    el.replaceChildren();
    appendChildNodes(el, Array.isArray(kids) ? kids : [kids]);
  }

  function cloneLink(l) {
    return Object.assign({}, l, { tags: (l.tags || []).slice() });
  }

  function loadSettings() {
    try {
      var raw = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}');
      return Object.assign({}, DEFAULT_SETTINGS, raw && typeof raw === 'object' ? raw : {});
    } catch (e) {
      return Object.assign({}, DEFAULT_SETTINGS);
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
    } catch (e) {
      /* 저장 불가 환경은 조용히 무시 */
    }
  }

  /* ============================ URL·태그 도우미 ============================ */

  function normalizeUrl(raw) {
    return URLX.normalizeUrl(raw) || '';
  }

  function cleanUrl(raw) {
    return URLX.cleanUrl(raw) || '';
  }

  function urlKey(u) {
    return URLX.normalizeUrl(u) || String(u || '').trim().toLowerCase();
  }

  function extractUrlFromText(raw) {
    return URLX.extractFirstUrl(raw) || String(raw == null ? '' : raw).trim();
  }

  function parseTags(str) {
    var out = [];
    var seen = {};
    String(str || '')
      .split(/[,\n]/)
      .forEach(function (part) {
        var t = TAGS && TAGS.normalizeTag ? TAGS.normalizeTag(part) : part.trim().replace(/^#+/, '').trim().slice(0, 30);
        if (!t) return;
        var k = t.toLowerCase();
        if (seen[k]) return;
        seen[k] = true;
        out.push(t);
      });
    return out.slice(0, 15);
  }

  function allTags(links) {
    var seen = {};
    var out = [];
    links.forEach(function (l) {
      (l.tags || []).forEach(function (t) {
        var n = TAGS && TAGS.normalizeTag ? TAGS.normalizeTag(t) : String(t);
        var k = String(n).toLowerCase();
        if (k && !seen[k]) {
          seen[k] = true;
          out.push(String(n));
        }
      });
    });
    return out;
  }

  function validISO(v) {
    if (v == null || v === '') return null;
    var s = String(v).trim();
    var d;
    if (/^\d+$/.test(s)) {
      var n = Number(s);
      d = new Date(n < 1e12 ? n * 1000 : n);
    } else {
      d = new Date(s);
    }
    if (isNaN(d.getTime())) return null;
    if (d.getTime() > Date.now() + 2 * 365 * DAY) return null;
    if (d.getTime() < Date.parse('1990-01-01T00:00:00Z')) return null;
    return d.toISOString();
  }

  function fmtRelative(iso) {
    var t = Date.parse(iso);
    if (!t) return '';
    var diff = Date.now() - t;
    if (diff < 0) diff = 0;
    if (diff < 60000) return '방금 전';
    if (diff < HOUR) return Math.floor(diff / 60000) + '분 전';
    if (diff < DAY) return Math.floor(diff / HOUR) + '시간 전';
    if (diff < 7 * DAY) return Math.floor(diff / DAY) + '일 전';
    if (diff < 30 * DAY) return Math.floor(diff / (7 * DAY)) + '주 전';
    if (diff < 365 * DAY) return Math.floor(diff / (30 * DAY)) + '개월 전';
    return Math.floor(diff / (365 * DAY)) + '년 전';
  }

  function fmtDate(iso) {
    var t = Date.parse(iso);
    if (!t) return '';
    try {
      return new Date(t).toLocaleString('ko-KR', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch (e) {
      return new Date(t).toLocaleDateString();
    }
  }

  function srcBadge(src, extraClass) {
    return h(
      'span',
      {
        class: 'src-badge ' + (extraClass || ''),
        style: { '--src-color': src.color, '--src-fg': src.fg }
      },
      h('span', { class: 'src-ico', 'aria-hidden': 'true', text: src.icon || '🔗' }),
      h('span', { class: 'src-name', text: src.label || '일반 웹' })
    );
  }

  function cloudSame(a, b) {
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    }
    return (a == null ? null : a) === (b == null ? null : b);
  }

  function diffCloud(prevLink, nextLink) {
    var a = SYNC.cloudFieldsFromLink(prevLink);
    var b = SYNC.cloudFieldsFromLink(nextLink);
    var patch = {};
    ['url', 'url_norm', 'title', 'memo', 'tags', 'bucket', 'deleted_at'].forEach(function (k) {
      if (!cloudSame(a[k], b[k])) patch[k] = b[k];
    });
    return patch;
  }

  /* ============================ 테마 ============================ */

  function applyTheme() {
    var systemDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var resolved = settings.theme === 'system' ? (systemDark ? 'dark' : 'light') : settings.theme;
    if (resolved !== 'dark') resolved = 'light';
    document.documentElement.dataset.theme = resolved;
    var btn = els.btnTheme;
    if (btn) {
      btn.textContent = resolved === 'dark' ? '☀️' : '🌙';
      var label = resolved === 'dark' ? '라이트 모드로 전환' : '다크 모드로 전환';
      btn.setAttribute('aria-label', label);
      btn.title = label;
    }
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0d1418' : '#0f766e');
  }

  function toggleTheme() {
    var current = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    settings.theme = current === 'dark' ? 'light' : 'dark';
    saveSettings();
    applyTheme();
    refreshSettingsSheet();
  }

  /* ============================ 토스트 · 확인창 ============================ */

  function toast(msg, opts) {
    opts = opts || {};
    var el = els.toast;
    setChildren(el, [h('span', { text: msg })]);
    if (opts.actionLabel && typeof opts.onAction === 'function') {
      var b = h('button', { type: 'button', text: opts.actionLabel });
      b.addEventListener('click', function () {
        hideToast();
        opts.onAction();
      });
      el.appendChild(b);
    }
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, opts.duration || 3600);
  }

  function hideToast() {
    if (!els.toast) return;
    els.toast.classList.remove('show');
    setTimeout(function () {
      if (els.toast && !els.toast.classList.contains('show')) els.toast.replaceChildren();
    }, 260);
  }

  function confirmDialog(opts) {
    return new Promise(function (resolve) {
      confirmResolve = resolve;
      $('#confirm-title').textContent = opts.title || '확인';
      $('#confirm-msg').textContent = opts.message || '';
      var okBtn = $('#confirm-ok');
      var cancelBtn = $('#confirm-cancel');
      okBtn.textContent = opts.okText || '확인';
      cancelBtn.textContent = opts.cancelText || '취소';
      okBtn.classList.toggle('danger-solid', !!opts.danger);
      cancelBtn.classList.toggle('primary', !!opts.cancelPrimary);
      okBtn.classList.toggle('primary', !opts.cancelPrimary || opts.danger);
      els.confirmBackdrop.hidden = false;
      try {
        cancelBtn.focus();
      } catch (e) {}
    });
  }

  function resolveConfirm(val) {
    if (!confirmResolve) return;
    var r = confirmResolve;
    confirmResolve = null;
    els.confirmBackdrop.hidden = true;
    r(val);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(
        function () {
          return true;
        },
        function () {
          return legacyCopy(text);
        }
      );
    }
    return Promise.resolve(legacyCopy(text));
  }

  function legacyCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try {
        ok = document.execCommand('copy');
      } catch (e) {}
      document.body.removeChild(ta);
      return ok;
    } catch (e) {
      return false;
    }
  }

  /* ============================ 시트(모달) 관리 ============================ */

  function showSheet(mode, opts) {
    opts = opts || {};
    var wasOpen = !!sheetMode;
    sheetMode = mode;
    sheetOpts = opts;
    if (!wasOpen) {
      lastFocus = document.activeElement;
      try {
        history.pushState({ linkboxSheet: true }, '');
      } catch (e) {}
    }
    els.sheetTitle.textContent = SHEET_TITLES[mode] || '';
    if (mode === 'add' || mode === 'edit') {
      var form = buildFormSheet(opts);
      els.sheetBody.replaceChildren(form);
      bindFormSheet(mode, opts.link || null, opts);
    } else if (mode === 'settings') {
      els.sheetBody.replaceChildren(buildSettingsSheet());
      bindSettingsSheet();
    } else if (mode === 'guide') {
      els.sheetBody.replaceChildren(buildGuideSheet(opts));
      bindGuideSheet(opts);
    } else if (mode === 'merge') {
      els.sheetBody.replaceChildren(buildMergeSheet(opts));
      bindMergeSheet(opts);
    }
    els.sheetBackdrop.hidden = false;
    document.body.classList.add('no-scroll');
    els.sheetBody.scrollTop = 0;
    var focusEl = els.sheetBody.querySelector('[data-autofocus]');
    if (!focusEl) focusEl = els.sheetClose;
    try {
      focusEl.focus({ preventScroll: true });
    } catch (e) {}
  }

  function hideSheet(fromPop) {
    if (!sheetMode) return;
    sheetMode = null;
    sheetOpts = {};
    editingId = null;
    recSession = null;
    if (recTimer) {
      clearTimeout(recTimer);
      recTimer = null;
    }
    els.sheetBackdrop.hidden = true;
    els.sheetBody.replaceChildren();
    document.body.classList.remove('no-scroll');
    if (!fromPop && history.state && history.state.linkboxSheet) {
      history.back();
    }
    if (lastFocus && typeof lastFocus.focus === 'function') {
      try {
        lastFocus.focus({ preventScroll: true });
      } catch (e) {}
    }
    lastFocus = null;
    if (state.pendingReload) {
      state.pendingReload = false;
      reloadActiveData().then(function () {
        render();
        updateChrome();
      });
    }
  }

  function openAddSheet(prefill, extra) {
    showSheet('add', Object.assign({ prefill: prefill || {} }, extra || {}));
  }

  function openEditSheet(link) {
    editingId = link.id;
    showSheet('edit', { link: link });
  }

  async function openSettingsSheet() {
    await refreshSyncSnapshot();
    showSheet('settings');
  }

  /* ============================ 링크 추가/편집 시트 ============================ */

  function buildFormSheet(opts) {
    var link = opts.link || null;
    var prefill = opts.prefill || {};
    var isEdit = !!link;

    var url = isEdit ? link.url : prefill.url || '';
    var title = isEdit ? link.title : prefill.title || '';
    if (/^https?:\/\//i.test(title)) title = '';
    var note = isEdit ? link.note || '' : prefill.note || '';
    var kind = isEdit ? link.kind : prefill.kind === 'bookmark' ? 'bookmark' : 'temp';
    var folderId = isEdit ? link.folderId || '' : prefill.folderId || '';
    var tagsStr = isEdit ? (link.tags || []).join(', ') : (prefill.tags || []).join(', ');

    var folders = state.folders
      .filter(function (f) {
        return !f.deletedAt;
      })
      .sort(function (a, b) {
        return a.name.localeCompare(b.name, 'ko');
      });

    var host = url ? URLX.hostOf(url) || '' : '';
    var activeLinks = state.links.filter(function (l) {
      return !l.deletedAt;
    });
    var existingTags = allTags(activeLinks);
    var currentTagKeys = parseTags(tagsStr).map(function (t) {
      return t.toLowerCase();
    });
    var suggestTags = existingTags.filter(function (t) {
      return currentTagKeys.indexOf(t.toLowerCase()) === -1;
    }).slice(0, 12);

    var folderSelect = h(
      'select',
      { class: 'input', id: 'f-folder', name: 'folder' },
      h('option', { value: '', selected: !folderId }, '폴더 없음'),
      folders.map(function (f) {
        return h('option', { value: f.id, selected: f.id === folderId }, f.name);
      }),
      h('option', { value: '__new__' }, '＋ 새 폴더 만들기…')
    );

    var urlInput = h('input', {
      class: 'input',
      id: 'f-url',
      name: 'url',
      type: 'url',
      inputmode: 'url',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      placeholder: 'https://example.com/...',
      value: url,
      'data-autofocus': opts.fromShare || isEdit ? null : true
    });

    var titleInput = h('input', {
      class: 'input',
      id: 'f-title',
      name: 'title',
      type: 'text',
      maxlength: '200',
      placeholder: host ? host + ' 페이지' : '비워두면 도메인으로 자동 저장',
      value: title,
      'data-autofocus': isEdit ? true : null
    });

    var noteInput = h('textarea', {
      class: 'input',
      id: 'f-note',
      name: 'note',
      rows: '2',
      maxlength: '2000',
      placeholder: '왜 저장했는지, 나중에 볼 포인트...'
    }, note);

    var tagsInput = h('input', {
      class: 'input',
      id: 'f-tags',
      name: 'tags',
      type: 'text',
      placeholder: '예: 강의, 주말',
      value: tagsStr,
      autocomplete: 'off'
    });

    var suggestRow = suggestTags.length
      ? h(
          'div',
          { class: 'tag-suggest-row', id: 'tag-suggest-row' },
          suggestTags.map(function (t) {
            return h('button', {
              type: 'button',
              class: 'chip-btn',
              'data-suggest-tag': t,
              text: '＋ #' + t
            });
          })
        )
      : null;

    var recBox = h(
      'div',
      { class: 'tag-rec-box', id: 'tag-rec-box', hidden: true },
      h(
        'div',
        { class: 'tag-rec-head' },
        h('span', { class: 'tag-rec-title', text: '🤖 추천 태그' }),
        h('button', { type: 'button', class: 'link-btn', id: 'btn-tag-dismiss', text: '추천 안 함' })
      ),
      h('div', { class: 'tag-rec-row', id: 'tag-rec-chips' }),
      h('p', { class: 'hint', id: 'tag-rec-note', text: '클릭하면 태그에 추가돼요. 자동으로 넣지 않아요.' })
    );

    var shareNote = null;
    if (opts.fromShare) {
      var shareText = '🔗 공유한 링크를 불러왔습니다. ';
      if (opts.shareInfo && opts.shareInfo.count > 1) {
        shareText = '🔗 ' + opts.shareInfo.count + '개 중 첫 번째 링크만 불러왔어요. ';
      }
      shareText += '저장하기를 누르면 바로 저장됩니다.';
      shareNote = h('p', { class: 'share-note', text: shareText });
    }

    var errorEl = h('p', { class: 'form-error', id: 'form-error', role: 'alert', hidden: true });

    var actions = h(
      'div',
      { class: 'sheet-actions' },
      isEdit
        ? h('button', { type: 'button', class: 'btn danger', id: 'btn-delete-in-sheet', text: '🗑 삭제' })
        : h('button', { type: 'button', class: 'btn', id: 'btn-cancel', text: '취소' }),
      h('button', {
        type: 'submit',
        class: 'btn primary',
        id: 'btn-save',
        text: isEdit ? '변경 저장' : '저장하기',
        'data-autofocus': opts.fromShare ? true : null
      })
    );

    var form = h(
      'form',
      { id: 'link-form', novalidate: true },
      h(
        'div',
        { class: 'field' },
        h(
          'div',
          { class: 'label-row' },
          h('label', { for: 'f-url', text: '주소 (URL)' }),
          h('button', { type: 'button', class: 'link-btn', id: 'btn-paste', text: '📋 클립보드 붙여넣기' })
        ),
        urlInput,
        h('p', { class: 'hint', id: 'f-url-hint', text: '주소를 넣으면 출처를 자동으로 알아냅니다.' })
      ),
      h(
        'div',
        { class: 'field' },
        h('label', { for: 'f-title' }, '제목 ', h('span', { class: 'opt', text: '(선택)' })),
        titleInput,
        h('p', {
          class: 'hint',
          id: 'f-title-hint',
          text: '비워두면 도메인(' + (host || 'example.com') + ')으로 저장됩니다.'
        })
      ),
      h(
        'div',
        { class: 'field' },
        h('label', { for: 'f-note' }, '메모 ', h('span', { class: 'opt', text: '(선택)' })),
        noteInput
      ),
      h(
        'div',
        { class: 'field' },
        h('span', { class: 'field-label', id: 'f-kind-label', text: '저장 위치' }),
        h(
          'div',
          { class: 'seg', role: 'radiogroup', 'aria-labelledby': 'f-kind-label' },
          h(
            'label',
            null,
            h('input', { type: 'radio', name: 'kind', value: 'temp', checked: kind !== 'bookmark' }),
            h('span', { text: '📥 임시 보관' })
          ),
          h(
            'label',
            null,
            h('input', { type: 'radio', name: 'kind', value: 'bookmark', checked: kind === 'bookmark' }),
            h('span', { text: '⭐ 북마크' })
          )
        ),
        h('p', { class: 'hint', text: '기본은 임시 보관. 나중에 버튼 한 번으로 북마크로 승격할 수 있습니다.' })
      ),
      h(
        'div',
        { class: 'field' },
        h('label', { for: 'f-folder', text: '폴더' }),
        folderSelect,
        h('input', {
          class: 'input',
          id: 'f-newfolder',
          name: 'newfolder',
          type: 'text',
          placeholder: '새 폴더 이름 (예: 쇼핑)',
          maxlength: '40',
          hidden: true
        })
      ),
      h(
        'div',
        { class: 'field' },
        h('label', { for: 'f-tags' }, '태그 ', h('span', { class: 'opt', text: '(쉼표로 구분)' })),
        tagsInput,
        recBox,
        suggestRow
      ),
      shareNote,
      errorEl,
      actions
    );

    return form;
  }

  function buildRecChip(tag, pressed, reason) {
    return h('button', {
      type: 'button',
      class: 'chip-btn rec-chip',
      'data-rec-tag': tag,
      'aria-pressed': pressed ? 'true' : 'false',
      title: reason || '추천 태그',
      text: (pressed ? '✓ #' : '＋ #') + tag
    });
  }

  function refreshRecChips() {
    if (!recSession || !els.sheetBody) return;
    var box = $('#tag-rec-box', els.sheetBody);
    if (!box) return;
    var tagsInput = $('#f-tags', els.sheetBody);
    var current = parseTags(tagsInput ? tagsInput.value : '').map(function (t) {
      return t.toLowerCase();
    });
    var chips = $('#tag-rec-chips', els.sheetBody);
    if (!chips) return;
    var children = [];
    recSession.candidates.forEach(function (cand) {
      var pressed = current.indexOf(cand.tag.toLowerCase()) !== -1;
      var reasons = [];
      if (cand.reason) {
        if (cand.reason.domain) reasons.push('도메인 규칙');
        if (cand.reason.path) reasons.push('경로 키워드');
        if (cand.reason.title) reasons.push('제목 키워드');
        if (cand.reason.mine) reasons.push('내가 쓴 태그');
        if (cand.reason.learned) reasons.push('학습 반영');
      }
      children.push(buildRecChip(cand.tag, pressed, reasons.length ? reasons.join(' · ') : '추천 태그'));
    });
    chips.replaceChildren();
    appendChildNodes(chips, children);
  }

  async function refreshRecommendations() {
    if (!recSession || !els.sheetBody) return;
    if (recSession.dismissed) return;
    var box = $('#tag-rec-box', els.sheetBody);
    if (!box) return;
    var urlInput = $('#f-url', els.sheetBody);
    var titleInput = $('#f-title', els.sheetBody);
    var tagsInput = $('#f-tags', els.sheetBody);
    if (!urlInput || !titleInput || !tagsInput) return;
    var urlVal = cleanUrl(extractUrlFromText(urlInput.value));
    var titleVal = titleInput.value.trim();
    if (!urlVal || (!URLX.hostOf(urlVal) && !titleVal)) {
      box.hidden = true;
      return;
    }
    var currentTags = parseTags(tagsInput.value);
    var all = allTags(
      state.links.filter(function (l) {
        return !l.deletedAt;
      })
    );
    var seq = ++recSession.seq;
    var candidates;
    try {
      candidates = await TAGS.recommendAsync({
        url: urlVal,
        title: titleVal,
        note: ($('#f-note', els.sheetBody) || {}).value || '',
        currentTags: currentTags,
        allTags: all,
        ownerTag: state.activeOwner
      });
    } catch (e) {
      candidates = [];
    }
    if (!recSession || seq !== recSession.seq || recSession.dismissed) return;
    recSession.candidates = candidates || [];
    recSession.domain = URLX.hostOf(urlVal);
    box.hidden = !recSession.candidates.length;
    refreshRecChips();
  }

  function scheduleRecommendations() {
    if (!recSession || recSession.dismissed) return;
    if (recTimer) clearTimeout(recTimer);
    recTimer = setTimeout(function () {
      recTimer = null;
      refreshRecommendations();
    }, 260);
  }

  function recordRecEvent(tag, action, linkId, urlVal) {
    try {
      var p = TAGS.recordEvent({
        tag: tag,
        action: action,
        url: urlVal,
        linkId: linkId || null
      });
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  }

  function bindFormSheet(mode, editingLink, opts) {
    var body = els.sheetBody;
    var form = $('#link-form', body);
    var urlInput = $('#f-url', body);
    var titleInput = $('#f-title', body);
    var folderSelect = $('#f-folder', body);
    var newFolderInput = $('#f-newfolder', body);
    var tagsInput = $('#f-tags', body);
    var errEl = $('#form-error', body);
    var recBox = $('#tag-rec-box', body);

    recSession = {
      candidates: [],
      accepted: {},
      rejected: {},
      dismissed: false,
      initialTags: {},
      domain: '',
      seq: 0,
      linkId: editingLink ? editingLink.id : null
    };
    parseTags(tagsInput.value).forEach(function (t) {
      recSession.initialTags[t.toLowerCase()] = true;
    });

    function updateUrlInfo() {
      var norm = cleanUrl(extractUrlFromText(urlInput.value)) || urlInput.value.trim();
      var host = norm ? URLX.hostOf(norm) : '';
      titleInput.placeholder = host ? host + ' 페이지' : '비워두면 도메인으로 자동 저장';
      var hint = $('#f-title-hint', body);
      if (hint) hint.textContent = '비워두면 도메인(' + (host || 'example.com') + ')으로 저장됩니다.';
      var urlHint = $('#f-url-hint', body);
      if (urlHint) {
        if (host) {
          var src = SRC.detectSource(norm);
          urlHint.replaceChildren(document.createTextNode('출처: '), srcBadge(src, 'inline'));
        } else {
          urlHint.textContent = '주소를 넣으면 출처를 자동으로 알아냅니다.';
        }
      }
    }
    updateUrlInfo();
    scheduleRecommendations();

    urlInput.addEventListener('input', function () {
      updateUrlInfo();
      scheduleRecommendations();
    });
    urlInput.addEventListener('blur', function () {
      var n = cleanUrl(extractUrlFromText(urlInput.value));
      if (n) urlInput.value = n;
      updateUrlInfo();
      scheduleRecommendations();
    });
    titleInput.addEventListener('input', scheduleRecommendations);
    noteInputMaybe();
    function noteInputMaybe() {
      var noteInput = $('#f-note', body);
      if (noteInput) noteInput.addEventListener('input', scheduleRecommendations);
    }

    $('#btn-paste', body).addEventListener('click', function () {
      pasteFromClipboard(urlInput, function () {
        updateUrlInfo();
        scheduleRecommendations();
      });
    });

    folderSelect.addEventListener('change', function () {
      var isNew = folderSelect.value === '__new__';
      newFolderInput.hidden = !isNew;
      if (isNew) {
        try {
          newFolderInput.focus();
        } catch (e) {}
      }
    });

    var suggestRow = $('#tag-suggest-row', body);
    if (suggestRow) {
      suggestRow.addEventListener('click', function (e) {
        var b = e.target.closest('[data-suggest-tag]');
        if (!b) return;
        var t = b.getAttribute('data-suggest-tag');
        var cur = parseTags(tagsInput.value);
        if (
          !cur.some(function (x) {
            return x.toLowerCase() === t.toLowerCase();
          })
        ) {
          cur.push(t);
        }
        tagsInput.value = cur.join(', ');
        b.remove();
        refreshRecChips();
      });
    }

    if (recBox) {
      recBox.addEventListener('click', function (e) {
        var b = e.target.closest('[data-rec-tag]');
        if (!b) {
          if (e.target.closest('#btn-tag-dismiss')) {
            if (!recSession || recSession.dismissed) return;
            recSession.dismissed = true;
            var curSet = {};
            parseTags(tagsInput.value).forEach(function (t) {
              curSet[t.toLowerCase()] = true;
            });
            var urlVal = cleanUrl(extractUrlFromText(urlInput.value)) || urlInput.value;
            recSession.candidates.forEach(function (cand) {
              if (!curSet[cand.tag.toLowerCase()] && !recSession.initialTags[cand.tag.toLowerCase()]) {
                recordRecEvent(cand.tag, 'dismissed', recSession.linkId, urlVal);
              }
            });
            recBox.hidden = true;
          }
          return;
        }
        var tag = b.getAttribute('data-rec-tag');
        var cur = parseTags(tagsInput.value);
        var exists = cur.some(function (x) {
          return x.toLowerCase() === tag.toLowerCase();
        });
        var urlVal2 = cleanUrl(extractUrlFromText(urlInput.value)) || urlInput.value;
        if (exists) {
          if (recSession && recSession.initialTags[tag.toLowerCase()] && !recSession.accepted[tag.toLowerCase()]) {
            // 원래 있던 태그는 추천 토글로 지우지 않는다(사용자가 직접 지우도록 둔다).
            return;
          }
          cur = cur.filter(function (x) {
            return x.toLowerCase() !== tag.toLowerCase();
          });
          tagsInput.value = cur.join(', ');
          if (recSession) {
            recSession.rejected[tag.toLowerCase()] = true;
            delete recSession.accepted[tag.toLowerCase()];
          }
          recordRecEvent(tag, 'rejected', recSession ? recSession.linkId : null, urlVal2);
        } else {
          cur.push(tag);
          tagsInput.value = cur.join(', ');
          if (recSession) {
            recSession.accepted[tag.toLowerCase()] = true;
            delete recSession.rejected[tag.toLowerCase()];
          }
          recordRecEvent(tag, 'accepted', recSession ? recSession.linkId : null, urlVal2);
        }
        refreshRecChips();
      });
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      handleFormSave(mode, editingLink, form, errEl);
    });

    var cancelBtn = $('#btn-cancel', body);
    if (cancelBtn) {
      cancelBtn.addEventListener('click', function () {
        hideSheet();
      });
    }
    var delBtn = $('#btn-delete-in-sheet', body);
    if (delBtn && editingLink) {
      delBtn.addEventListener('click', function () {
        hideSheet();
        deleteLinkWithUndo(editingLink);
      });
    }
  }

  function showFormError(errEl, msg, focusEl) {
    errEl.textContent = msg;
    errEl.hidden = false;
    if (focusEl) {
      try {
        focusEl.focus();
      } catch (e) {}
    }
  }

  function recordManualTags(finalTags, rec, urlVal, linkId) {
    if (!rec) return;
    var initial = rec.initialTags || {};
    var accepted = rec.accepted || {};
    var rejected = rec.rejected || {};
    finalTags.forEach(function (t) {
      var k = t.toLowerCase();
      if (initial[k] || accepted[k] || rejected[k]) return;
      recordRecEvent(t, 'manual', linkId, urlVal);
    });
  }

  async function handleFormSave(mode, editingLink, form, errEl) {
    errEl.hidden = true;
    var body = els.sheetBody;
    var urlInput = $('#f-url', body);
    var rawUrl = urlInput.value.trim();
    if (!rawUrl) {
      showFormError(errEl, '주소(URL)를 입력해 주세요.', urlInput);
      return;
    }
    var url = cleanUrl(extractUrlFromText(rawUrl));
    var norm = url ? normalizeUrl(url) : '';
    if (!url || !norm) {
      showFormError(errEl, 'http(s) 주소만 저장할 수 있어요.', urlInput);
      return;
    }
    var host = URLX.hostOf(url);
    var title = $('#f-title', body).value.trim().slice(0, 200) || host || '제목 없는 링크';
    var note = $('#f-note', body).value.trim().slice(0, 2000);
    var checkedKind = form.querySelector('input[name="kind"]:checked');
    var kind = checkedKind && checkedKind.value === 'bookmark' ? 'bookmark' : 'temp';

    var folderId = $('#f-folder', body).value || null;
    if (folderId === '__new__') {
      var newName = $('#f-newfolder', body).value.trim();
      if (newName) {
        var existingFolder = state.folders.find(function (f) {
          return !f.deletedAt && f.name.toLowerCase() === newName.toLowerCase();
        });
        folderId = existingFolder ? existingFolder.id : await createFolder(newName);
      } else {
        folderId = null;
      }
    }

    var tags = parseTags($('#f-tags', body).value);
    var now = new Date().toISOString();
    var source = SRC.detectSource(url).key;
    var rec = recSession;

    if (mode === 'edit' && editingLink) {
      var prev = cloneLink(editingLink);
      var updated = Object.assign({}, editingLink, {
        url: url,
        urlNorm: norm,
        title: title,
        note: note,
        kind: kind,
        folderId: folderId,
        tags: tags,
        source: source,
        updatedAt: now,
        syncState: 'local',
        ownerTag: state.activeOwner
      });
      var patch = diffCloud(prev, updated);
      Object.assign(editingLink, updated);
      await SYNC.commitLinkPatch(editingLink, patch, {});
      recordManualTags(tags, rec, url, editingLink.id);
      hideSheet();
      render();
      toast('수정했습니다');
      return;
    }

    var dup = state.links.find(function (l) {
      return !l.deletedAt && urlKey(l.url) === norm;
    });
    if (dup) {
      var merge = await confirmDialog({
        title: '이미 저장된 링크',
        message:
          '이미 저장된 링크가 있습니다.\n「' + dup.title + '」\n기존 항목에 메모·태그를 합칠까요? "새로 추가"를 누르면 따로 저장합니다.',
        okText: '합치기',
        cancelText: '새로 추가'
      });
      if (merge) {
        var prevDup = cloneLink(dup);
        mergeInto(dup, { note: note, tags: tags, kind: kind, folderId: folderId, source: source });
        dup.updatedAt = now;
        dup.syncState = 'local';
        var patchDup = diffCloud(prevDup, dup);
        await SYNC.commitLinkPatch(dup, patchDup, {});
        recordManualTags(tags, rec, url, dup.id);
        hideSheet();
        resetListFilters();
        state.tab = state.tab === 'all' ? 'all' : dup.kind;
        render();
        toast('기존 링크에 합쳤습니다');
        return;
      }
    }

    var recId = DB.uuid();
    var recLink = {
      id: recId,
      url: url,
      urlNorm: norm,
      title: title,
      note: note,
      kind: kind,
      read: false,
      pinned: false,
      folderId: folderId,
      tags: tags,
      source: source,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      syncState: 'local',
      ownerTag: state.activeOwner,
      version: null,
      serverUpdatedAt: null,
      deviceId: null
    };
    await SYNC.commitLinkPatch(recLink, {}, { isInsert: true });
    state.links.push(recLink);
    recordManualTags(tags, rec, url, recLink.id);
    hideSheet();
    resetListFilters();
    state.tab = state.tab === 'all' ? 'all' : kind;
    render();
    toast(kind === 'bookmark' ? '⭐ 북마크에 저장했습니다' : '📥 임시 보관에 저장했습니다');
  }

  function pasteFromClipboard(urlInput, after) {
    var fail = function () {
      toast('클립보드 접근이 허용되지 않았습니다. URL 칸에 직접 붙여넣어 주세요.', { duration: 4200 });
      try {
        urlInput.focus();
      } catch (e) {}
    };
    try {
      if (!navigator.clipboard || !navigator.clipboard.readText) {
        fail();
        return;
      }
      navigator.clipboard.readText().then(
        function (text) {
          if (!text || !text.trim()) {
            toast('클립보드가 비어 있습니다. URL을 직접 붙여넣어 주세요.');
            try {
              urlInput.focus();
            } catch (e) {}
            return;
          }
          var m = URLX.extractFirstUrl(text);
          urlInput.value = m || text.trim();
          if (after) after();
          toast('클립보드에서 붙여넣었습니다');
        },
        fail
      );
    } catch (e) {
      fail();
    }
  }

  async function createFolder(name) {
    var now = new Date().toISOString();
    var f = {
      id: DB.uuid(),
      name: name,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      syncState: 'local',
      ownerTag: state.activeOwner
    };
    await DB.putFolder(f);
    state.folders.push(f);
    return f.id;
  }

  function mergeInto(target, add) {
    if (add.note) {
      var lines = String(target.note || '')
        .split('\n')
        .map(function (s) {
          return s.trim();
        })
        .filter(Boolean);
      String(add.note)
        .split('\n')
        .map(function (s) {
          return s.trim();
        })
        .filter(Boolean)
        .forEach(function (line) {
          if (lines.indexOf(line) === -1) lines.push(line);
        });
      target.note = lines.join('\n');
    }
    var tags = (target.tags || []).slice();
    (add.tags || []).forEach(function (t) {
      var exists = tags.some(function (x) {
        return x.toLowerCase() === String(t).toLowerCase();
      });
      if (!exists) tags.push(t);
    });
    target.tags = tags;
    if (add.kind === 'bookmark') target.kind = 'bookmark';
    if (!target.folderId && add.folderId) target.folderId = add.folderId;
    if (add.source && add.source !== 'web') target.source = add.source;
    else if (!target.source) target.source = add.source || 'web';
  }

  async function touch(link, cloudPatch, opts) {
    opts = opts || {};
    link.updatedAt = new Date().toISOString();
    link.syncState = 'local';
    link.ownerTag = link.ownerTag || state.activeOwner;
    if (!cloudPatch && opts.before) cloudPatch = diffCloud(opts.before, link);
    if (cloudPatch && Object.keys(cloudPatch).length) {
      await SYNC.commitLinkPatch(link, cloudPatch, opts);
    } else {
      await DB.putLink(link);
    }
  }

  async function deleteLinkWithUndo(link) {
    link.deletedAt = new Date().toISOString();
    await touch(link, { deleted_at: link.deletedAt });
    render();
    toast('삭제했습니다', {
      actionLabel: '실행 취소',
      duration: 6000,
      onAction: async function () {
        link.deletedAt = null;
        await touch(link, { deleted_at: null });
        render();
        toast('되돌렸습니다');
      }
    });
  }

  /* ============================ 동기화 상태·DOM ============================ */

  async function refreshSyncSnapshot() {
    try {
      state.syncSnap = await SYNC.getSnapshot();
    } catch (e) {
      state.syncSnap = state.syncSnap || {
        configured: false,
        signedIn: false,
        ownerTag: state.activeOwner,
        pendingCount: 0,
        conflicts: []
      };
    }
    return state.syncSnap;
  }

  function syncStatusText(s) {
    if (!s) return '';
    if (s.syncing) return '🔄 동기화 중…';
    var parts = [];
    if (s.pendingCount) parts.push('대기 중 변경 ' + s.pendingCount + '건');
    var errCount = (s.conflicts || []).filter(function (c) {
      return c.kind === 'sync_error';
    }).length;
    if (errCount) parts.push('보류된 동기화 오류 ' + errCount + '건(충돌·보류 기록)');
    if (s.maxAttempts >= 5) parts.push('자동 재시도 5회 이상 실패 — "지금 동기화"를 눌러 다시 시도해 주세요');
    if (s.lastError) parts.push('최근 오류: ' + s.lastError);
    if (s.lastSync) parts.push('마지막 동기화: ' + fmtDate(s.lastSync));
    if (!parts.length) parts.push('아직 동기화 기록이 없습니다.');
    return parts.join(' · ');
  }

  function updateSyncStatusDom() {
    if (sheetMode !== 'settings') return;
    var el = $('#sync-status', els.sheetBody);
    if (el) el.textContent = syncStatusText(state.syncSnap);
  }

  function updateChrome() {
    if (!els.privacyNote) return;
    var s = state.syncSnap;
    var synced = s && s.configured && s.signedIn && state.activeOwner === 'user:' + s.uid;
    els.privacyNote.replaceChildren(
      document.createTextNode(
        synced
          ? '☁️ Supabase 동기화 켜짐 — 내 계정에만 저장(RLS) · '
          : '🔒 기본은 이 기기 브라우저 안에만 저장 · Supabase 동기화는 설정에서 선택 · '
      ),
      h('strong', { text: synced ? '내 계정 외에는 볼 수 없어요' : '서버 전송 없음' })
    );
  }

  async function reloadActiveData() {
    await DB.init();
    var loaded = await Promise.all([DB.getAllLinks(), DB.getAllFolders()]);
    var owner = await DB.syncMetaGet('activeOwnerTag');
    state.activeOwner = owner || state.activeOwner || 'local';
    state.links = (loaded[0] || []).filter(function (l) {
      return (l.ownerTag || 'local') === state.activeOwner;
    });
    state.folders = (loaded[1] || []).filter(function (f) {
      return (f.ownerTag || 'local') === state.activeOwner;
    });
  }

  function maybeReloadAfterSync() {
    if (sheetMode === 'add' || sheetMode === 'edit' || sheetMode === 'merge') {
      state.pendingReload = true;
      return Promise.resolve();
    }
    return reloadActiveData().then(function () {
      render();
      updateChrome();
    });
  }

  async function runSync(opts) {
    opts = opts || {};
    try {
      if (opts.ping) {
        try {
          await SYNC.ping();
        } catch (e) {}
      }
      var res = await SYNC.syncNow(opts);
      if (res && res.ok) {
        await maybeReloadAfterSync();
        if (opts.manual) toast('🔄 동기화를 마쳤어요');
      } else if (res && res.skipped === 'offline') {
        if (opts.manual) toast('오프라인 상태예요. 온라인이 되면 자동으로 다시 시도합니다.');
      }
    } catch (e) {
      if (opts.manual) toast(SYNC.friendlyError(e), { duration: 6000 });
    } finally {
      await refreshSyncSnapshot();
      updateSyncStatusDom();
      updateChrome();
    }
  }

  async function autoSync(reason) {
    var s = state.syncSnap;
    if (!s || !s.configured || !s.signedIn) return;
    if (state.activeOwner !== 'user:' + s.uid) return;
    var res = await SYNC.autoTrigger(reason);
    if (res && res.ok) {
      await maybeReloadAfterSync();
    }
    await refreshSyncSnapshot();
    updateSyncStatusDom();
    updateChrome();
  }

  async function handleSignedInFlow() {
    var sess = await SYNC.getSession();
    if (!sess) {
      await refreshSyncSnapshot();
      updateChrome();
      return;
    }
    var uid = sess.user.id;
    var userTag = 'user:' + uid;
    await refreshSyncSnapshot();
    updateChrome();
    if (state.activeOwner === 'local') {
      var ms = await SYNC.getMergeState();
      if (ms === 'merging') {
        try {
          var p2 = await SYNC.previewMerge(uid);
          showSheet('merge', { preview: p2, resuming: true });
        } catch (e) {
          toast('병합 미리보기를 불러오지 못했어요: ' + SYNC.friendlyError(e), { duration: 6500 });
        }
        return;
      }
      var preview;
      try {
        preview = await SYNC.previewMerge(uid);
      } catch (e) {
        toast('병합 미리보기를 불러오지 못했어요: ' + SYNC.friendlyError(e), { duration: 6500 });
        return;
      }
      if (preview.total === 0) {
        try {
          await SYNC.performMerge(uid);
          state.activeOwner = userTag;
          await reloadActiveData();
          render();
          await refreshSyncSnapshot();
          await runSync({ reason: 'merge' });
        } catch (e) {
          toast(SYNC.friendlyError(e), { duration: 6500 });
        }
        return;
      }
      showSheet('merge', { preview: preview, resuming: false });
      return;
    }
    if (state.activeOwner === userTag) {
      await runSync({ reason: 'open', ping: true });
      return;
    }
    if (String(state.activeOwner).indexOf('user:') === 0) {
      var ok = await confirmDialog({
        title: '다른 계정의 로컬 데이터',
        message: '이 기기에는 다른 계정의 로컬 데이터가 남아 있어요.\n계정이 섞이지 않도록 이전 로컬 데이터를 삭제하고 새 계정으로 시작할까요?',
        okText: '이전 데이터 삭제',
        cancelText: '취소(로그아웃)',
        danger: true
      });
      if (ok) {
        await SYNC.wipeLocalOwner(state.activeOwner);
        await SYNC.setActiveOwnerTag(userTag);
        state.activeOwner = userTag;
        await reloadActiveData();
        render();
        await refreshSyncSnapshot();
        await runSync({ reason: 'login' });
      } else {
        await SYNC.signOut();
        await refreshSyncSnapshot();
        updateChrome();
        toast('로그인을 취소했습니다');
      }
    }
  }

  /* ============================ 설정 시트 ============================ */

  function syncMsg(text, isError) {
    if (!els.sheetBody) return;
    var el = $('#sync-msg', els.sheetBody);
    if (!el) return;
    el.textContent = text || '';
    el.hidden = !text;
    el.classList.toggle('error', !!isError);
  }

  function buildSyncBlock() {
    var s = state.syncSnap || { configured: false, signedIn: false, conflicts: [] };
    var kids = [];
    kids.push(h('h3', { text: '☁️ 선택적 클라우드 동기화 (Supabase 무료)' }));
    kids.push(h('span', { class: 'sync-badge', text: '동기화: Supabase 무료 프로젝트 · 1주 저활동 시 일시중지 가능' }));

    if (!s.configured || state.syncEditConfig) {
      kids.push(
        h('p', {
          class: 'hint',
          text: '비워 두면 지금처럼 이 기기 브라우저에만 저장합니다. 동기화는 선택 사항이에요.'
        })
      );
      kids.push(
        h(
          'div',
          { class: 'field field-tight' },
          h('label', { for: 'sync-url', text: 'Supabase Project URL' }),
          h('input', {
            class: 'input',
            id: 'sync-url',
            type: 'url',
            inputmode: 'url',
            autocomplete: 'off',
            autocapitalize: 'off',
            spellcheck: 'false',
            placeholder: 'https://<프로젝트ref>.supabase.co',
            value: s.projectUrl || ''
          })
        )
      );
      kids.push(
        h(
          'div',
          { class: 'field field-tight' },
          h('label', { for: 'sync-key', text: 'Publishable (Anon) 공개 키' }),
          h('input', {
            class: 'input',
            id: 'sync-key',
            type: 'password',
            autocomplete: 'off',
            autocapitalize: 'off',
            spellcheck: 'false',
            placeholder: 'sb_publishable_... 또는 anon 공개 키'
          })
        )
      );
      kids.push(h('button', { type: 'button', class: 'btn primary', id: 'btn-sync-connect', text: '☁️ 연결 설정 저장' }));
      if (state.syncEditConfig && s.configured) {
        kids.push(h('button', { type: 'button', class: 'btn', id: 'btn-sync-cancel-edit', text: '변경 취소' }));
      }
      kids.push(
        h('p', {
          class: 'hint',
          text: 'Supabase Settings → API의 Project URL과 Publishable(Anon) 공개 키만 넣으세요. anon/publishable 키는 공개되어도 RLS가 켜져 있으면 안전하지만, service_role·secret 키는 절대 넣지 마세요. 입력한 값은 이 브라우저에만 저장됩니다.'
        })
      );
    } else {
      kids.push(
        h('p', { class: 'sync-proj' }, h('strong', { text: '프로젝트: ' }), s.projectHost || s.projectUrl)
      );
      if (s.signedIn) {
        var ownerLabel = state.activeOwner === 'user:' + s.uid ? '이 계정으로 동기화 중' : state.activeOwner === 'local' ? '로컬 링크 병합 대기' : '이전 로컬 데이터 보관 중';
        kids.push(
          h('p', { class: 'sync-user' }, h('strong', { text: '로그인: ' }), s.email || '(이메일 없음)', ' · ', ownerLabel)
        );
        if (s.mergePending || state.activeOwner === 'local') {
          kids.push(
            h('div', {
              class: 'sync-warn',
              text: '로컬 링크가 아직 계정으로 병합되지 않았어요. 미리보기를 확인한 뒤 병합해 주세요.'
            })
          );
          kids.push(h('button', { type: 'button', class: 'btn primary', id: 'btn-sync-merge', text: '🔀 로컬 링크 병합 미리보기' }));
        }
        kids.push(h('p', { class: 'sync-status', id: 'sync-status', text: syncStatusText(s) }));
        kids.push(h('button', { type: 'button', class: 'btn primary', id: 'btn-sync-now', text: '🔄 지금 동기화' }));
        kids.push(h('button', { type: 'button', class: 'btn', id: 'btn-sync-logout', text: '🚪 로그아웃 (이 기기 데이터 유지)' }));
        kids.push(h('button', { type: 'button', class: 'btn danger', id: 'btn-sync-logout-delete', text: '🗑️ 이 기기 데이터 삭제 후 로그아웃' }));
        kids.push(h('h4', { class: 'sync-subhead', text: '충돌·보류 기록 (' + (s.conflicts || []).length + ') · 7일 · 최대 50건' }));
        if (!s.conflicts || !s.conflicts.length) {
          kids.push(h('p', { class: 'hint', text: '충돌 기록이 없습니다.' }));
        } else {
          kids.push(
            h(
              'div',
              { class: 'conflict-list' },
              s.conflicts.map(function (c) {
                var isSyncError = c.kind === 'sync_error';
                var title = (c.before && c.before.title) || (c.after && c.after.title) || c.title || c.linkId || '링크';
                if (isSyncError) {
                  var errMsg = (c.error && c.error.message) || '동기화 보류';
                  return h(
                    'div',
                    { class: 'conflict-row' },
                    h(
                      'div',
                      { class: 'conflict-info' },
                      h('span', { class: 'conflict-title', text: '⚠️ ' + title + ' — ' + errMsg }),
                      h('span', { class: 'conflict-time', text: fmtDate(c.createdAt) + ' · 동기화에서 제외됨' })
                    )
                  );
                }
                return h(
                  'div',
                  { class: 'conflict-row' },
                  h('div', { class: 'conflict-info' }, h('span', { class: 'conflict-title', text: title }), h('span', { class: 'conflict-time', text: fmtDate(c.createdAt) })),
                  h('button', { type: 'button', class: 'chip-btn', 'data-revert-conflict': c.id, text: '이전 값으로 되돌리기' })
                );
              })
            )
          );
        }
      } else {
        if (String(state.activeOwner).indexOf('user:') === 0) {
          kids.push(
            h('div', {
              class: 'sync-warn',
              text: '이 기기에는 이전에 로그인한 계정의 로컬 데이터가 보관되어 있어요. 같은 계정으로 다시 로그인하면 동기화가 재개되고, 다른 계정으로 로그인하면 섞이지 않도록 삭제 여부를 먼저 묻습니다.'
            })
          );
        }
        kids.push(
          h('p', {
            class: 'hint',
            text: '로그인하면 이 계정의 링크를 다른 기기와 동기화할 수 있어요. 로그인 전에는 지금처럼 로컬로만 저장됩니다.'
          })
        );
        kids.push(
          h(
            'div',
            { class: 'field field-tight' },
            h('label', { for: 'sync-email', text: '이메일' }),
            h('input', {
              class: 'input',
              id: 'sync-email',
              type: 'email',
              inputmode: 'email',
              autocomplete: 'email',
              placeholder: 'you@example.com',
              value: state.tempSyncEmail || ''
            })
          )
        );
        kids.push(h('button', { type: 'button', class: 'btn primary', id: 'btn-sync-send-otp', text: '📧 6자리 인증 코드 받기' }));
        kids.push(h('button', { type: 'button', class: 'btn', id: 'btn-sync-magic', text: '🔗 매직링크 보내기 (보조)' }));
        kids.push(
          h(
            'div',
            { class: 'field field-tight' },
            h('label', { for: 'sync-otp', text: '메일로 받은 인증 코드 (6자리)' }),
            h('input', {
              class: 'input',
              id: 'sync-otp',
              type: 'text',
              inputmode: 'numeric',
              maxlength: '10',
              autocomplete: 'one-time-code',
              placeholder: '123456'
            })
          )
        );
        kids.push(h('button', { type: 'button', class: 'btn primary', id: 'btn-sync-verify', text: '✅ 로그인' }));
        kids.push(
          h('p', {
            class: 'hint',
            text: '6자리 코드를 앱 안에 입력하면 iOS Safari와 홈 화면 앱의 저장소가 달라도 로그인돼요. 매직링크는 Safari로 열릴 수 있어 보조 수단으로 두었어요. Supabase Auth → Email Templates의 Magic Link에 {{ .Token }}을 넣어야 6자리 코드가 메일로 와요. 무료 Auth 메일 발송 한도가 있어 가입이 몰리면 메일이 지연될 수 있어요.'
          })
        );
        kids.push(
          h('p', {
            class: 'hint',
            text: '매직링크를 쓰려면 Supabase Auth → URL Configuration의 Redirect URLs에 https://jongdary2.github.io/linkbox/ 와 로컬 개발 주소만 등록하세요(와일드카드 금지).'
          })
        );
      }
      if (s.signedIn) {
        kids.push(h('p', { class: 'hint', text: '로그아웃 시 이 기기의 로컬 데이터를 유지하거나 삭제할 수 있어요. 클라우드의 링크는 로그아웃으로 지워지지 않아요.' }));
      }
      kids.push(
        h(
          'div',
          { class: 'sync-config-actions' },
          h('button', { type: 'button', class: 'link-btn', id: 'btn-sync-edit', text: '연결 정보 바꾸기' }),
          h('button', { type: 'button', class: 'link-btn', id: 'btn-sync-clear', text: '연결 해제' })
        )
      );
    }

    kids.push(h('p', { class: 'sync-msg', id: 'sync-msg', role: 'status', hidden: true }));
    kids.push(
      h('p', {
        class: 'hint',
        text: '무료 프로젝트는 1주일 동안 DB 활동이 적으면 Supabase가 자동 일시중지해요. 경고 메일을 받으면 대시보드에서 프로젝트를 열거나 앱을 한 번 실행해 주세요. 일시중지돼도 1년 안에 대시보드의 Resume으로 그대로 되돌릴 수 있어요. 앱을 열 때 보내는 활동 ping(select 1행)은 일시중지를 낮추는 시도일 뿐 보장되지 않아요.'
      })
    );
    kids.push(
      h('p', {
        class: 'hint',
        text: 'iOS에서는 Safari와 홈 화면 앱의 저장소가 서로 달라요. 홈 화면 앱에서도 같은 계정으로 한 번 로그인해 주세요. 로그인하면 두 곳의 링크가 동기화로 합쳐져요.'
      })
    );
    return h('div', { class: 'set-block sync-block' }, kids);
  }

  function buildSettingsSheet() {
    var s = state.syncSnap;
    var activeLinks = state.links.filter(function (l) {
      return !l.deletedAt;
    });
    var activeFolders = state.folders
      .filter(function (f) {
        return !f.deletedAt;
      })
      .sort(function (a, b) {
        return a.name.localeCompare(b.name, 'ko');
      });
    var synced = s && s.configured && s.signedIn && state.activeOwner === 'user:' + s.uid;

    var folderRows = activeFolders.length
      ? h(
          'div',
          { class: 'folder-list' },
          activeFolders.map(function (f) {
            var n = activeLinks.filter(function (l) {
              return l.folderId === f.id;
            }).length;
            return h(
              'div',
              { class: 'folder-row' },
              h('span', { class: 'folder-name', text: '📁 ' + f.name }),
              h('span', { class: 'folder-count', text: n + '건' }),
              h('button', {
                type: 'button',
                class: 'icon-btn',
                'data-del-folder': f.id,
                'aria-label': f.name + ' 폴더 삭제',
                title: '폴더 삭제',
                text: '🗑️'
              })
            );
          })
        )
      : h('p', { class: 'hint', text: '아직 폴더가 없습니다. 위에서 새 폴더를 추가하거나 링크를 저장할 때 만들 수 있습니다.' });

    var privacyBanner;
    if (synced) {
      privacyBanner = h(
        'div',
        { class: 'set-block privacy-banner' },
        h('strong', { text: '☁️ Supabase 동기화 켜짐 — 내 계정에만 저장(RLS)' }),
        h('p', { class: 'hint', text: '링크는 내 Supabase 프로젝트의 내 계정 행에만 저장되며 RLS로 본인만 접근할 수 있어요. 비로그인 로컬 모드로 돌아가려면 로그아웃하고 연결을 해제하세요.' }),
        h('p', {
          class: 'hint',
          text: '저장 방식: ' + (DB.mode() === 'indexeddb' ? 'IndexedDB' : 'localStorage (대체 저장소)') + ' · 링크 ' + activeLinks.length + '건 · 폴더 ' + activeFolders.length + '개'
        })
      );
    } else {
      privacyBanner = h(
        'div',
        { class: 'set-block privacy-banner' },
        h('strong', { text: '🔒 모든 링크는 이 기기 브라우저 안에만 저장됩니다.' }),
        h('p', { class: 'hint', text: '서버로 보내지 않으며, 이 사이트는 어떤 링크를 저장했는지도 알 수 없습니다. 브라우저 데이터를 지우면 링크도 함께 사라지니 가끔 JSON 백업을 받아 두세요.' }),
        h('p', {
          class: 'hint',
          text: '저장 방식: ' + (DB.mode() === 'indexeddb' ? 'IndexedDB' : 'localStorage (대체 저장소)') + ' · 링크 ' + activeLinks.length + '건 · 폴더 ' + activeFolders.length + '개'
        })
      );
    }

    var root = h(
      'div',
      null,
      privacyBanner,
      buildSyncBlock(),
      h(
        'div',
        { class: 'set-block' },
        h('h3', { text: '🎨 화면' }),
        h(
          'div',
          { class: 'field field-tight' },
          h('label', { for: 's-theme', text: '테마' }),
          h(
            'select',
            { class: 'input', id: 's-theme' },
            h('option', { value: 'system', selected: settings.theme === 'system' }, '기기 설정 따름'),
            h('option', { value: 'light', selected: settings.theme === 'light' }, '라이트 모드'),
            h('option', { value: 'dark', selected: settings.theme === 'dark' }, '다크 모드')
          )
        )
      ),
      h(
        'div',
        { class: 'set-block' },
        h('h3', { text: '💾 백업 · 복원' }),
        h('button', { type: 'button', class: 'btn', id: 'btn-export', text: '⬇️ JSON 백업 내려받기' }),
        h('button', { type: 'button', class: 'btn', id: 'btn-import-json', text: '📂 JSON 백업 불러오기' }),
        h('input', { type: 'file', id: 'file-json', accept: '.json,application/json', hidden: true }),
        h('button', { type: 'button', class: 'btn', id: 'btn-import-html', text: '🔖 브라우저 북마크 HTML 가져오기' }),
        h('input', { type: 'file', id: 'file-html', accept: '.html,.htm,text/html', hidden: true }),
        h('p', { class: 'hint', text: '불러올 때 같은 URL이 이미 있으면 하나로 합칠지 물어봅니다. 북마크 HTML은 Chrome·Safari·Edge 등에서 내보낸 파일을 지원합니다.' })
      ),
      h(
        'div',
        { class: 'set-block' },
        h('h3', { text: '📁 폴더 관리' }),
        h(
          'div',
          { class: 'input-row' },
          h('input', { class: 'input', id: 's-new-folder', type: 'text', placeholder: '새 폴더 이름', maxlength: '40' }),
          h('button', { type: 'button', class: 'btn', id: 'btn-add-folder', text: '추가' })
        ),
        folderRows,
        h('p', { class: 'hint', text: '폴더를 삭제해도 링크는 지워지지 않고 "폴더 없음"으로 남습니다.' })
      ),
      h(
        'div',
        { class: 'set-block' },
        h('h3', { text: '🧪 샘플 · 초기화' }),
        h('button', { type: 'button', class: 'btn', id: 'btn-samples', text: '✨ 샘플 더미 데이터 다시 넣기' }),
        h('button', { type: 'button', class: 'btn danger', id: 'btn-reset', text: '🗑️ 전체 초기화' }),
        h('p', {
          class: 'hint',
          text: '샘플은 없는 항목만 추가합니다. 전체 초기화는 이 브라우저에 저장된 모든 링크·폴더·태그 학습·충돌 기록을 지우며 되돌릴 수 없습니다.' + (synced ? ' 클라우드에 동기화된 링크는 지워지지 않고 다음 동기화 때 다시 내려받습니다.' : '')
        })
      ),
      h(
        'div',
        { class: 'set-block' },
        h('h3', { text: '📱 홈 화면 · 단축어' }),
        h('button', { type: 'button', class: 'btn', id: 'btn-guide', text: '📲 iPhone 홈 화면 추가 & 단축어 설정 안내' })
      ),
      h('p', { class: 'version-note', text: '링크박스(LinkBox) v1.1 · 로컬 우선(Local-First) 링크 보관함 · 선택적 Supabase 동기화' })
    );
    return root;
  }

  async function refreshSettingsSheetAsync() {
    if (sheetMode !== 'settings') return;
    await refreshSyncSnapshot();
    if (sheetMode !== 'settings') return;
    var body = els.sheetBody;
    var top = body.scrollTop;
    body.replaceChildren(buildSettingsSheet());
    bindSettingsSheet();
    body.scrollTop = top;
  }

  function refreshSettingsSheet() {
    if (sheetMode !== 'settings') return;
    var body = els.sheetBody;
    var top = body.scrollTop;
    body.replaceChildren(buildSettingsSheet());
    bindSettingsSheet();
    body.scrollTop = top;
  }

  function bindSyncHandlers(body) {
    var connectBtn = $('#btn-sync-connect', body);
    if (connectBtn) {
      connectBtn.addEventListener('click', async function () {
        var url = $('#sync-url', body).value.trim();
        var key = $('#sync-key', body).value.trim();
        try {
          SYNC.connect(url, key);
          state.syncEditConfig = false;
          await refreshSyncSnapshot();
          syncMsg('연결 설정을 저장했습니다. 이제 이메일로 로그인해 주세요.', false);
          await refreshSettingsSheetAsync();
          await refreshSyncSnapshot();
          syncMsg('연결 설정을 저장했습니다. 이제 이메일로 로그인해 주세요.', false);
          toast('Supabase 연결 설정을 저장했습니다');
        } catch (e) {
          syncMsg(SYNC.friendlyError(e), true);
        }
      });
    }
    var cancelEdit = $('#btn-sync-cancel-edit', body);
    if (cancelEdit) {
      cancelEdit.addEventListener('click', function () {
        state.syncEditConfig = false;
        refreshSettingsSheet();
      });
    }
    var editBtn = $('#btn-sync-edit', body);
    if (editBtn) {
      editBtn.addEventListener('click', function () {
        state.syncEditConfig = true;
        refreshSettingsSheet();
      });
    }
    var clearBtn = $('#btn-sync-clear', body);
    if (clearBtn) {
      clearBtn.addEventListener('click', async function () {
        var ok = await confirmDialog({
          title: '연결 해제',
          message: 'Supabase 연결 정보와 로그인 세션을 지울까요?\n이 기기의 로컬 링크는 그대로 남습니다.',
          okText: '연결 해제'
        });
        if (!ok) return;
        SYNC.disconnect();
        state.syncEditConfig = false;
        await refreshSyncSnapshot();
        await refreshSettingsSheetAsync();
        syncMsg('연결을 해제했습니다. 로컬 모드로 계속 사용할 수 있어요.', false);
        toast('Supabase 연결을 해제했습니다');
      });
    }
    var sendBtn = $('#btn-sync-send-otp', body);
    if (sendBtn) {
      sendBtn.addEventListener('click', async function () {
        var email = ($('#sync-email', body) || {}).value || '';
        state.tempSyncEmail = email.trim();
        sendBtn.disabled = true;
        try {
          await SYNC.sendOtp(email.trim(), { redirectTo: APP_URL });
          syncMsg('인증 메일을 보냈어요. 메일로 받은 6자리 코드를 아래에 입력해 주세요. (최대 1분 정도 걸릴 수 있어요)', false);
        } catch (e) {
          syncMsg(SYNC.friendlyError(e), true);
        } finally {
          sendBtn.disabled = false;
        }
      });
    }
    var magicBtn = $('#btn-sync-magic', body);
    if (magicBtn) {
      magicBtn.addEventListener('click', async function () {
        var email2 = ($('#sync-email', body) || {}).value || '';
        state.tempSyncEmail = email2.trim();
        magicBtn.disabled = true;
        try {
          await SYNC.sendOtp(email2.trim(), { redirectTo: APP_URL });
          syncMsg('매직링크 메일을 보냈어요. 메일의 링크를 누르면 로그인돼요. (iOS에서는 Safari로 열릴 수 있어요)', false);
        } catch (e) {
          syncMsg(SYNC.friendlyError(e), true);
        } finally {
          magicBtn.disabled = false;
        }
      });
    }
    var verifyBtn = $('#btn-sync-verify', body);
    if (verifyBtn) {
      verifyBtn.addEventListener('click', async function () {
        var email3 = (($('#sync-email', body) || {}).value || state.tempSyncEmail || '').trim();
        var code = ($('#sync-otp', body) || {}).value || '';
        verifyBtn.disabled = true;
        try {
          await SYNC.verifyOtp(email3, code);
          await refreshSyncSnapshot();
          toast('로그인했습니다');
          await handleSignedInFlow();
          if (sheetMode === 'settings') await refreshSettingsSheetAsync();
        } catch (e) {
          syncMsg(SYNC.friendlyError(e), true);
        } finally {
          verifyBtn.disabled = false;
        }
      });
    }
    var nowBtn = $('#btn-sync-now', body);
    if (nowBtn) {
      nowBtn.addEventListener('click', async function () {
        nowBtn.disabled = true;
        nowBtn.textContent = '🔄 동기화 중…';
        await runSync({ manual: true, reason: 'manual' });
        if (sheetMode === 'settings') await refreshSettingsSheetAsync();
      });
    }
    var logoutBtn = $('#btn-sync-logout', body);
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async function () {
        var ok = await confirmDialog({
          title: '로그아웃',
          message: '로그아웃할까요?\n이 기기의 로컬 데이터는 유지되어 비로그인 모드에서도 계속 볼 수 있습니다.',
          okText: '유지하고 로그아웃'
        });
        if (!ok) return;
        await SYNC.signOut();
        await refreshSyncSnapshot();
        updateChrome();
        await refreshSettingsSheetAsync();
        toast('로그아웃했습니다. 로컬 데이터는 유지됩니다.');
      });
    }
    var logoutDelBtn = $('#btn-sync-logout-delete', body);
    if (logoutDelBtn) {
      logoutDelBtn.addEventListener('click', async function () {
        var ok2 = await confirmDialog({
          title: '이 기기 데이터 삭제 후 로그아웃',
          message: '이 기기의 링크·폴더·태그 학습·충돌 기록을 삭제하고 로그아웃합니다.\nSupabase 클라우드에 동기화된 링크는 지워지지 않아요. 이 작업은 되돌릴 수 없습니다.',
          okText: '삭제하고 로그아웃',
          danger: true
        });
        if (!ok2) return;
        var owner = state.activeOwner;
        await SYNC.signOut();
        try {
          await SYNC.wipeLocalOwner(owner);
          await SYNC.setActiveOwnerTag('local');
        } catch (e) {}
        state.activeOwner = 'local';
        state.syncEditConfig = false;
        await reloadActiveData();
        render();
        await refreshSyncSnapshot();
        updateChrome();
        await refreshSettingsSheetAsync();
        toast('이 기기 데이터를 삭제하고 로그아웃했습니다');
      });
    }
    var mergeBtn = $('#btn-sync-merge', body);
    if (mergeBtn) {
      mergeBtn.addEventListener('click', async function () {
        mergeBtn.disabled = true;
        mergeBtn.textContent = '미리보기 불러오는 중…';
        try {
          var s = state.syncSnap;
          var preview = await SYNC.previewMerge(s.uid);
          showSheet('merge', { preview: preview, resuming: (await SYNC.getMergeState()) === 'merging' });
        } catch (e) {
          syncMsg(SYNC.friendlyError(e), true);
          mergeBtn.disabled = false;
          mergeBtn.textContent = '🔀 로컬 링크 병합 미리보기';
        }
      });
    }
  }

  function bindSettingsSheet() {
    var body = els.sheetBody;

    $('#s-theme', body).addEventListener('change', function (e) {
      settings.theme = e.target.value;
      saveSettings();
      applyTheme();
    });

    $('#btn-export', body).addEventListener('click', exportJSON);

    var fileJson = $('#file-json', body);
    $('#btn-import-json', body).addEventListener('click', function () {
      fileJson.value = '';
      fileJson.click();
    });
    fileJson.addEventListener('change', function () {
      if (fileJson.files && fileJson.files[0]) importJSONFile(fileJson.files[0]);
    });

    var fileHtml = $('#file-html', body);
    $('#btn-import-html', body).addEventListener('click', function () {
      fileHtml.value = '';
      fileHtml.click();
    });
    fileHtml.addEventListener('change', function () {
      if (fileHtml.files && fileHtml.files[0]) importBookmarksFile(fileHtml.files[0]);
    });

    var newFolderInput = $('#s-new-folder', body);
    var addFolder = async function () {
      var name = newFolderInput.value.trim().slice(0, 40);
      if (!name) {
        toast('폴더 이름을 입력해 주세요.');
        newFolderInput.focus();
        return;
      }
      var exists = state.folders.some(function (f) {
        return !f.deletedAt && f.name.toLowerCase() === name.toLowerCase();
      });
      if (exists) {
        toast('같은 이름의 폴더가 이미 있습니다.');
        return;
      }
      await createFolder(name);
      render();
      refreshSettingsSheet();
      toast('폴더 "' + name + '"를 추가했습니다');
    };
    $('#btn-add-folder', body).addEventListener('click', addFolder);
    newFolderInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        addFolder();
      }
    });

    $('#btn-samples', body).addEventListener('click', function () {
      confirmDialog({
        title: '샘플 더미 데이터 넣기',
        message: '실명·개인정보가 없는 샘플 링크 12건을 추가합니다.\n이미 있는 샘플 링크는 건너뜁니다. 기존 링크는 그대로 둡니다.',
        okText: '샘플 넣기'
      }).then(async function (ok) {
        if (!ok) return;
        await insertSamples();
        await refreshSettingsSheetAsync();
      });
    });

    $('#btn-reset', body).addEventListener('click', function () {
      var signed = state.syncSnap && state.syncSnap.signedIn && state.activeOwner === 'user:' + state.syncSnap.uid;
      confirmDialog({
        title: '전체 초기화',
        message: '이 브라우저에 저장된 모든 링크와 폴더·태그 학습·충돌 기록을 지웁니다.\n되돌릴 수 없습니다. 필요하면 먼저 JSON 백업을 받아 두세요.' + (signed ? '\n클라우드에 동기화된 링크는 지워지지 않고 다음 동기화 때 다시 내려받습니다.' : ''),
        okText: '모두 지우기',
        danger: true
      }).then(async function (ok) {
        if (!ok) return;
        await resetAll();
      });
    });

    $('#btn-guide', body).addEventListener('click', function () {
      showSheet('guide', { from: 'settings' });
    });

    bindSyncHandlers(body);
  }

  async function handleFolderDelete(id) {
    var folder = state.folders.find(function (f) {
      return f.id === id && !f.deletedAt;
    });
    if (!folder) return;
    var ok = await confirmDialog({
      title: '폴더 삭제',
      message: '"' + folder.name + '" 폴더를 삭제할까요?\n폴더 안의 링크는 지워지지 않고 "폴더 없음"으로 남습니다.',
      okText: '폴더 삭제',
      danger: true
    });
    if (!ok) return;
    folder.deletedAt = new Date().toISOString();
    folder.updatedAt = folder.deletedAt;
    folder.syncState = 'local';
    await DB.putFolder(folder);
    var touched = [];
    state.links.forEach(function (l) {
      if (!l.deletedAt && l.folderId === id) {
        l.folderId = null;
        l.updatedAt = folder.updatedAt;
        l.syncState = 'local';
        touched.push(l);
      }
    });
    if (touched.length) await DB.bulkPutLinks(touched);
    render();
    refreshSettingsSheet();
    toast('폴더를 삭제했습니다. 링크는 그대로 남아 있습니다.');
  }

  async function handleConflictRevert(id) {
    try {
      await SYNC.revertConflict(id);
      await reloadActiveData();
      render();
      await refreshSettingsSheetAsync();
      toast('이전 값으로 되돌렸습니다. 다음 동기화 때 반영됩니다.');
    } catch (e) {
      toast(SYNC.friendlyError(e), { duration: 5000 });
    }
  }

  /* ============================ 가이드 시트 ============================ */

  function buildGuideSheet(opts) {
    var url = APP_URL;
    var addBase = url + '?add=';
    var example = url + '?add=링크주소&title=제목&note=메모';

    var root = h(
      'div',
      null,
      h(
        'div',
        { class: 'set-block privacy-banner' },
        h('strong', { text: '주소 하나면 iPhone · Android · 태블릿 · PC 어디서나 열립니다.' }),
        h(
          'div',
          { class: 'guide-url' },
          h('input', { class: 'input', id: 'g-url', type: 'text', readonly: true, value: url, 'aria-label': '링크박스 주소' }),
          h('button', { type: 'button', class: 'btn primary', id: 'btn-copy-url', text: '복사' })
        ),
        h('p', { class: 'hint', text: '이 주소를 홈 화면에 추가하면 앱처럼 열립니다. 링크 데이터는 기본적으로 이 기기 브라우저 안에만 저장됩니다.' })
      ),
      h(
        'div',
        { class: 'set-block' },
        h('h3', { text: '🍎 iPhone · iPad — 홈 화면에 추가' }),
        h(
          'ol',
          { class: 'guide-list' },
          h('li', { text: 'Safari에서 위 주소를 엽니다.' }),
          h('li', null, '아래쪽 ', h('strong', { text: '공유(⬆️)' }), ' 버튼을 누르고 ', h('strong', { text: '"홈 화면에 추가"' }), '를 선택합니다.'),
          h('li', null, '이름을 ', h('strong', { text: '링크박스' }), '로 두고 ', h('strong', { text: '추가' }), '를 누르면 홈 화면 아이콘으로 바로 열립니다.')
        )
      ),
      h(
        'div',
        { class: 'set-block' },
        h('h3', { text: '⌨️ iPhone 단축어 — 공유 시트에서 한 번에 저장' }),
        h(
          'ol',
          { class: 'guide-list' },
          h('li', null, '단축어 앱 → ', h('strong', { text: '＋' }), ' → 동작 검색에서 ', h('strong', { text: '"URL 열기"' }), '를 추가합니다.'),
          h(
            'li',
            null,
            'URL 칸에 아래 주소를 넣고, 주소 바로 뒤에 ',
            h('strong', { text: '"단축어 입력"' }),
            ' 변수를 붙입니다.',
            h('pre', { class: 'code' }, addBase, h('mark', { text: '[단축어 입력]' })),
            h('button', { type: 'button', class: 'btn', id: 'btn-copy-addbase', text: '"?add=" 주소 복사' })
          ),
          h('li', null, '단축어 이름을 ', h('strong', { text: '링크박스 저장' }), '으로 정하고, 정보(i)에서 ', h('strong', { text: '"공유 시트에 표시"' }), '를 켭니다.')
        ),
        h('p', {
          class: 'hint',
          text: '이제 Safari·유튜브·카톡 등 아무 곳에서 공유 → "링크박스 저장"을 누르면 저장 창이 열리고 주소가 채워집니다. 제목까지 채우려면 주소 뒤에 &title=과 "단축어 입력"을 한 번 더 붙이세요.'
        })
      ),
      h(
        'div',
        { class: 'set-block' },
        h('h3', { text: '🤖 Android — 홈 화면 설치 & 공유 시트' }),
        h(
          'ol',
          { class: 'guide-list' },
          h('li', null, 'Chrome에서 위 주소를 열고 ', h('strong', { text: '⋮ 메뉴 → "홈 화면에 추가"' }), '(또는 "앱 설치")를 선택합니다.'),
          h('li', null, '홈 화면의 링크박스를 한 번 실행한 뒤, 다른 앱에서 ', h('strong', { text: '공유 → 링크박스' }), '를 고르면 저장 창이 자동으로 열립니다.')
        ),
        h('p', { class: 'hint', text: '공유 시트에는 PWA를 설치한 경우에만 나타납니다. 공유 텍스트에 링크가 여러 개면 첫 번째 1개만 저장 창에 불러옵니다.' })
      ),
      h(
        'div',
        { class: 'set-block' },
        h('h3', { text: '📱 iOS Safari ↔ 홈 화면 PWA 저장소 분리 안내' }),
        h('p', {
          class: 'hint',
          text: '같은 주소여도 Safari와 홈 화면 앱의 저장소(IndexedDB·로그인 세션)는 서로 달라요. Safari에서 로그인해도 홈 화면 앱에서는 다시 로그인해야 하고, 매직링크는 Safari로 열릴 수 있어요. 홈 화면 앱에서도 같은 이메일로 한 번 로그인해 주세요. 로그인하면 두 곳의 링크가 동기화로 합쳐져요. 홈 화면에 추가하면 앱처럼 열리고 7일 미사용 시 브라우저가 저장소를 비울 수 있는 위험도 줄어요.'
        })
      ),
      h(
        'div',
        { class: 'set-block' },
        h('h3', { text: '☁️ Supabase 무료 동기화 · 일시중지 안내' }),
        h('p', {
          class: 'hint',
          text: '무료 Supabase 프로젝트는 1주일 동안 DB 활동이 적으면 자동으로 일시중지돼요. 경고 메일을 받으면 대시보드에서 프로젝트를 열거나 앱을 한 번 실행해 주세요. 일시중지돼도 1년 안에 대시보드의 Resume으로 그대로 되돌릴 수 있어요. 앱을 열 때 보내는 활동 ping은 일시중지를 낮추는 시도일 뿐 보장되지 않아요.'
        }),
        h('p', {
          class: 'hint',
          text: '동기화는 설정(⚙️)에서 본인 프로젝트 URL과 Publishable(Anon) 공개 키를 넣어야만 켜집니다. service_role·secret 키는 절대 넣지 마세요.'
        })
      ),
      h(
        'div',
        { class: 'set-block' },
        h('h3', { text: '🔗 주소 파라미터로 바로 저장' }),
        h('pre', { class: 'code', text: example }),
        h('p', { class: 'hint', text: '?add= 뒤의 주소가 저장 창에 미리 채워집니다. title·note는 선택이며, kind=bookmark를 붙이면 북마크로 미리 선택됩니다.' })
      ),
      h(
        'div',
        { class: 'sheet-actions' },
        opts && opts.from === 'settings' ? h('button', { type: 'button', class: 'btn', id: 'btn-back-settings', text: '← 설정으로' }) : null,
        h('button', { type: 'button', class: 'btn primary', id: 'btn-guide-done', text: '확인' })
      )
    );
    return root;
  }

  function bindGuideSheet() {
    var body = els.sheetBody;
    $('#btn-copy-url', body).addEventListener('click', function () {
      copyText(APP_URL).then(function (ok) {
        toast(ok ? '링크박스 주소를 복사했습니다' : '복사에 실패했습니다. 주소를 길게 눌러 복사해 주세요.');
      });
    });
    $('#btn-copy-addbase', body).addEventListener('click', function () {
      copyText(APP_URL + '?add=').then(function (ok) {
        toast(ok ? '?add= 주소를 복사했습니다' : '복사에 실패했습니다. 주소를 길게 눌러 복사해 주세요.');
      });
    });
    $('#btn-guide-done', body).addEventListener('click', function () {
      hideSheet();
    });
    var back = $('#btn-back-settings', body);
    if (back) {
      back.addEventListener('click', function () {
        openSettingsSheet();
      });
    }
    var gUrl = $('#g-url', body);
    gUrl.addEventListener('focus', function () {
      gUrl.select();
    });
  }

  /* ============================ 병합 시트 ============================ */

  function buildMergeSheet(opts) {
    var p = opts.preview || { total: 0, merged: 0, upload: 0, reissued: 0, tombstones: 0, tombstonesIgnored: 0 };
    var ignoredTombstones = p.tombstonesIgnored || 0;
    var root = h(
      'div',
      null,
      h(
        'div',
        { class: 'set-block privacy-banner' },
        h('strong', { text: opts.resuming ? '중단된 로컬 링크 병합을 이어서 진행합니다.' : '로그인한 계정에 로컬 링크를 병합할 준비가 됐어요.' }),
        h('p', {
          class: 'hint',
          text: '로컬에만 있던 링크가 계정으로 올라가며, 같은 URL은 하나로 합쳐집니다. 병합 전에 미리보기를 확인하고 [병합하기]를 눌러야 진행돼요.'
        })
      ),
      h(
        'div',
        { class: 'set-block merge-stats' },
        h('p', { class: 'merge-line', id: 'merge-line', text: '로컬 ' + p.total + '건 → 중복 병합 ' + p.merged + '건 · 새로 올림 ' + p.upload + '건 · id 재발급 ' + p.reissued + '건 · 톰스톤 ' + p.tombstones + '건' }),
        ignoredTombstones
          ? h('p', {
              class: 'hint merge-tombstone-note',
              id: 'merge-tombstone-note',
              text: '로컬 삭제 기록 ' + ignoredTombstones + '건은 서버 링크 보호를 위해 유지(무시)됩니다'
            })
          : null,
        h('ul', { class: 'merge-rules' },
          h('li', { text: '같은 링크: 메모는 더 긴 것, 태그는 합집합, 북마크 우선, 제목은 더 긴 것' }),
          h('li', { text: '서버에 이미 있는 링크는 로컬 삭제 기록(톰스톤)이 있어도 삭제하지 않고 유지 — 서버에 같은 링크 행이 없을 때만 로컬 삭제 기록을 올립니다' }),
          h('li', { text: '서버 행이 삭제(톰스톤) 상태면 그대로 삭제 유지 — 충돌 기록에서 되돌릴 수 있어요' }),
          h('li', { text: 'id가 같은데 URL이 다르면 로컬 링크에 새 id를 발급해 서버 행을 덮지 않아요' })
        ),
        h('p', { class: 'merge-progress', id: 'merge-progress', role: 'status', hidden: true })
      ),
      h(
        'div',
        { class: 'sheet-actions' },
        h('button', { type: 'button', class: 'btn', id: 'btn-merge-cancel', text: '나중에' }),
        h('button', { type: 'button', class: 'btn primary', id: 'btn-merge-start', text: opts.resuming ? '이어서 병합하기' : '병합하기' })
      )
    );
    return root;
  }

  function bindMergeSheet(opts) {
    var body = els.sheetBody;
    var cancelBtn = $('#btn-merge-cancel', body);
    var startBtn = $('#btn-merge-start', body);
    var progress = $('#merge-progress', body);
    cancelBtn.addEventListener('click', function () {
      hideSheet();
      refreshSyncSnapshot().then(updateSyncStatusDom);
    });
    startBtn.addEventListener('click', async function () {
      var s = state.syncSnap || (await refreshSyncSnapshot());
      var uid = s.uid;
      if (!uid) {
        try {
          var sess = await SYNC.getSession();
          uid = sess && sess.user ? sess.user.id : '';
        } catch (e) {}
      }
      if (!uid) {
        progress.hidden = false;
        progress.textContent = '로그인 세션을 확인하지 못했어요. 다시 로그인해 주세요.';
        return;
      }
      cancelBtn.disabled = true;
      startBtn.disabled = true;
      startBtn.textContent = '병합 중…';
      progress.hidden = false;
      progress.textContent = '병합 준비 중…';
      try {
        await SYNC.performMerge(uid, function (pr) {
          if (pr.step === 'prepare') {
            progress.textContent = '서버 링크를 불러오는 중… (' + pr.total + '건)';
          } else {
            progress.textContent = '병합 중 ' + pr.done + ' / ' + pr.total + (pr.title ? ' · ' + pr.title.slice(0, 40) : '');
          }
        });
        state.activeOwner = 'user:' + uid;
        await reloadActiveData();
        render();
        await refreshSyncSnapshot();
        hideSheet();
        updateChrome();
        toast('로컬 링크를 계정에 병합했습니다 (' + opts.preview.total + '건)');
        await runSync({ reason: 'merge' });
      } catch (e) {
        progress.hidden = false;
        progress.textContent = SYNC.friendlyError(e);
        cancelBtn.disabled = false;
        startBtn.disabled = false;
        startBtn.textContent = opts.resuming ? '이어서 병합하기' : '병합하기';
        await refreshSyncSnapshot();
      }
    });
  }

  /* ============================ 백업·복원 ============================ */

  function exportJSON() {
    var activeLinks = state.links.filter(function (l) {
      return !l.deletedAt;
    });
    var activeFolders = state.folders.filter(function (f) {
      return !f.deletedAt;
    });
    var data = {
      app: 'LinkBox',
      version: '1.1',
      schema: 1,
      exportedAt: new Date().toISOString(),
      folders: activeFolders,
      links: activeLinks
    };
    var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    var d = new Date();
    var stamp =
      d.getFullYear() +
      '-' +
      String(d.getMonth() + 1).padStart(2, '0') +
      '-' +
      String(d.getDate()).padStart(2, '0');
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'linkbox-backup-' + stamp + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () {
      URL.revokeObjectURL(a.href);
    }, 1500);
    toast('JSON 백업을 내려받았습니다 (링크 ' + activeLinks.length + '건)');
  }

  async function importJSONFile(file) {
    if (!file) return;
    var text;
    try {
      text = await file.text();
    } catch (e) {
      toast('파일을 읽지 못했습니다.');
      return;
    }
    var data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      toast('JSON 형식이 아니라 불러올 수 없습니다.');
      return;
    }
    var linksIn = [];
    var foldersIn = [];
    if (Array.isArray(data)) {
      linksIn = data;
    } else if (data && Array.isArray(data.links)) {
      linksIn = data.links;
      if (Array.isArray(data.folders)) foldersIn = data.folders;
    }
    if (!linksIn.length) {
      toast('불러올 링크가 없습니다.');
      return;
    }
    await importRecords(linksIn, foldersIn, { defaultKind: 'temp' });
  }

  async function importBookmarksFile(file) {
    if (!file) return;
    var text;
    try {
      text = await file.text();
    } catch (e) {
      toast('파일을 읽지 못했습니다.');
      return;
    }
    var parsed = parseBookmarksHTML(text);
    if (!parsed.length) {
      toast('북마크 HTML에서 링크를 찾지 못했습니다.');
      return;
    }
    await importRecords(parsed, [], { defaultKind: 'bookmark' });
  }

  function decodeEntities(s) {
    try {
      // DOMParser는 스크립트를 실행하지 않는다. 텍스트 노드만 꺼내 엔티티를 디코딩한다.
      var doc = new DOMParser().parseFromString('<body>' + String(s || '') + '</body>', 'text/html');
      return doc.body ? doc.body.textContent || '' : '';
    } catch (e) {
      return String(s || '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
    }
  }

  function parseBookmarksHTML(html) {
    var out = [];
    var re = /<a\s+([^>]*?)>([\s\S]*?)<\/a>/gi;
    var m;
    while ((m = re.exec(String(html || '')))) {
      var attrs = m[1];
      var hm = attrs.match(/href\s*=\s*"([^"]*)"|href\s*=\s*'([^']*)'|href\s*=\s*([^\s>]+)/i);
      if (!hm) continue;
      var href = decodeEntities(hm[1] || hm[2] || hm[3] || '').trim();
      if (!URLX.cleanUrl(href)) continue;
      var am = attrs.match(/add_date\s*=\s*"(\d+)"/i);
      var title = decodeEntities(String(m[2]).replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
      out.push({
        url: href,
        title: title || URLX.hostOf(href),
        kind: 'bookmark',
        createdAt: am ? validISO(Number(am[1])) : null
      });
    }
    return out;
  }

  async function importRecords(rawLinks, rawFolders, opts) {
    opts = opts || {};
    var defaultKind = opts.defaultKind === 'bookmark' ? 'bookmark' : 'temp';
    var now = new Date().toISOString();

    // 1) 폴더 매핑 (이름이 같으면 기존 폴더 재사용)
    var folderIdMap = {};
    var newFolders = [];
    var folderByName = {};
    state.folders.forEach(function (f) {
      if (!f.deletedAt) folderByName[f.name.toLowerCase()] = f;
    });
    (rawFolders || []).forEach(function (rf) {
      if (!rf || !rf.name) return;
      var name = String(rf.name).trim().slice(0, 40);
      if (!name) return;
      var existing = folderByName[name.toLowerCase()];
      if (existing) {
        if (rf.id) folderIdMap[rf.id] = existing.id;
        return;
      }
      var nf = {
        id: DB.uuid(),
        name: name,
        createdAt: validISO(rf.createdAt) || now,
        updatedAt: now,
        deletedAt: null,
        syncState: 'local',
        ownerTag: state.activeOwner
      };
      folderByName[name.toLowerCase()] = nf;
      if (rf.id) folderIdMap[rf.id] = nf.id;
      newFolders.push(nf);
    });

    // 2) 링크 정규화
    var incoming = [];
    var invalid = 0;
    (rawLinks || []).forEach(function (r) {
      if (!r) {
        invalid++;
        return;
      }
      var rawUrl = typeof r === 'string' ? r : r.url || r.href || '';
      var url = cleanUrl(typeof rawUrl === 'string' ? extractUrlFromText(rawUrl) : rawUrl);
      if (!url) {
        invalid++;
        return;
      }
      var norm = normalizeUrl(url);
      if (!norm) {
        invalid++;
        return;
      }
      var title = r && typeof r === 'object' && r.title ? String(r.title).trim() : '';
      var kind = r && (r.kind === 'bookmark' || r.kind === 'temp') ? r.kind : r && r.bookmark ? 'bookmark' : defaultKind;
      var tags = [];
      if (r && Array.isArray(r.tags)) {
        tags = parseTags(
          r.tags
            .map(function (t) {
              return String(t).trim();
            })
            .join(',')
        );
      } else if (r && typeof r.tags === 'string') {
        tags = parseTags(r.tags);
      }
      var createdAt = validISO(r && (r.createdAt || r.addedAt)) || now;
      incoming.push({
        url: url,
        urlNorm: norm,
        title: (title || URLX.hostOf(url)).slice(0, 300),
        note: r && typeof r.note === 'string' ? r.note.slice(0, 2000) : '',
        kind: kind,
        read: !!(r && r.read),
        pinned: !!(r && r.pinned),
        folderId: r && r.folderId ? folderIdMap[r.folderId] || null : null,
        tags: tags,
        source: SRC.detectSource(url).key,
        createdAt: createdAt,
        updatedAt: validISO(r && r.updatedAt) || createdAt
      });
    });

    if (!incoming.length) {
      toast('불러올 수 있는 링크가 없습니다.');
      return;
    }

    // 3) 중복 URL 처리 방식 확인
    var existingMap = {};
    state.links.forEach(function (l) {
      if (!l.deletedAt) existingMap[urlKey(l.url)] = l;
    });
    var dupCount = incoming.filter(function (inc) {
      return !!existingMap[inc.urlNorm];
    }).length;
    var merge = true;
    if (dupCount > 0) {
      merge = await confirmDialog({
        title: '중복 링크 병합',
        message:
          '이미 저장된 URL ' + dupCount + '건이 있습니다.\n같은 URL은 하나로 합칠까요? "새로 추가"를 누르면 중복이어도 따로 저장합니다.',
        okText: '하나로 합치기',
        cancelText: '새로 추가'
      });
    }

    // 4) 저장
    var added = 0;
    var merged = 0;
    var toPut = [];
    var cloudWrites = [];
    var usedIds = {};
    state.links.forEach(function (l) {
      usedIds[l.id] = true;
    });
    incoming.forEach(function (inc) {
      var k = inc.urlNorm;
      var hit = merge ? existingMap[k] : null;
      if (hit) {
        var prevHit = cloneLink(hit);
        mergeInto(hit, inc);
        hit.updatedAt = now;
        hit.syncState = 'local';
        toPut.push(hit);
        cloudWrites.push({ link: hit, patch: diffCloud(prevHit, hit), opts: {} });
        merged++;
        return;
      }
      var rec = Object.assign({}, inc, {
        id: DB.uuid(),
        deletedAt: null,
        syncState: 'local',
        ownerTag: state.activeOwner,
        version: null,
        serverUpdatedAt: null,
        deviceId: null
      });
      if (usedIds[rec.id]) rec.id = DB.uuid();
      usedIds[rec.id] = true;
      state.links.push(rec);
      existingMap[k] = rec;
      toPut.push(rec);
      cloudWrites.push({ link: rec, patch: {}, opts: { isInsert: true } });
      added++;
    });

    if (newFolders.length) {
      state.folders.push.apply(state.folders, newFolders);
      await DB.bulkPutFolders(newFolders);
    }
    await DB.bulkPutLinks(toPut);
    for (var ci = 0; ci < cloudWrites.length; ci++) {
      var cw = cloudWrites[ci];
      if (state.activeOwner !== 'local') await SYNC.enqueueLinkWrite(cw.link, cw.patch, cw.opts);
    }

    render();
    refreshSettingsSheet();
    toast(
      '링크 ' + (added + merged) + '건 불러옴 (새로 ' + added + ' · 병합 ' + merged + (invalid ? ' · 제외 ' + invalid : '') + ')',
      { duration: 4600 }
    );
  }

  async function insertSamples(opts) {
    opts = opts || {};
    var built = SAMPLES.build(new Date(), state.activeOwner);
    var existingUrlKeys = {};
    state.links.forEach(function (l) {
      if (!l.deletedAt) existingUrlKeys[urlKey(l.url)] = true;
    });
    var folderByName = {};
    state.folders.forEach(function (f) {
      if (!f.deletedAt) folderByName[f.name.toLowerCase()] = f.id;
    });
    var idMap = {};
    var newFolders = [];
    built.folders.forEach(function (f) {
      var key = f.name.toLowerCase();
      if (folderByName[key]) {
        idMap[f.id] = folderByName[key];
      } else {
        folderByName[key] = f.id;
        idMap[f.id] = f.id;
        newFolders.push(f);
      }
    });
    var newLinks = [];
    built.links.forEach(function (l) {
      if (existingUrlKeys[urlKey(l.url)]) return;
      l.folderId = l.folderId ? idMap[l.folderId] || null : null;
      existingUrlKeys[urlKey(l.url)] = true;
      newLinks.push(l);
    });

    if (newFolders.length) {
      state.folders.push.apply(state.folders, newFolders);
      await DB.bulkPutFolders(newFolders);
    }
    if (newLinks.length) {
      state.links.push.apply(state.links, newLinks);
      await DB.bulkPutLinks(newLinks);
      if (state.activeOwner !== 'local') {
        for (var i = 0; i < newLinks.length; i++) {
          await SYNC.enqueueLinkWrite(newLinks[i], {}, { isInsert: true });
        }
      }
    }
    if (!opts.silent) {
      render();
      if (newLinks.length) toast('샘플 링크 ' + newLinks.length + '건을 추가했습니다');
      else toast('샘플 링크가 이미 모두 있습니다');
    }
    return newLinks.length;
  }

  async function resetAll() {
    await DB.clearAll();
    try {
      await DB.metaSet('seeded', true);
      if (state.activeOwner !== 'local') {
        await DB.syncMetaRemove('cursor:' + state.activeOwner);
        await DB.syncMetaRemove('tagCursor:' + state.activeOwner);
      }
    } catch (e) {}
    state.links = [];
    state.folders = [];
    state.folderId = 'all';
    state.source = 'all';
    state.tag = null;
    state.stale = 'all';
    state.q = '';
    if (els.search) els.search.value = '';
    hideSheet();
    render();
    toast('전체 초기화했습니다');
    if (state.activeOwner !== 'local' && state.syncSnap && state.syncSnap.signedIn) {
      SYNC.scheduleSync(800);
    }
  }

  /* ============================ 목록 렌더링 ============================ */

  function resetListFilters() {
    state.q = '';
    state.folderId = 'all';
    state.source = 'all';
    state.tag = null;
    state.stale = 'all';
    if (els.search) els.search.value = '';
    if (els.searchClear) els.searchClear.hidden = true;
  }

  function hasActiveFilters() {
    return !!(state.q || state.folderId !== 'all' || state.source !== 'all' || state.tag || state.stale !== 'all');
  }

  function getFiltered(activeLinks, activeFolders) {
    var q = state.q.trim().toLowerCase();
    var folderNameById = {};
    activeFolders.forEach(function (f) {
      folderNameById[f.id] = f.name;
    });
    var now = Date.now();
    var searching = !!q;
    var items = activeLinks.filter(function (l) {
      // 검색어가 있으면 탭을 넘어 전체에서 찾는다(검색 결과가 탭 때문에 가려지지 않게).
      if (!searching) {
        if (state.tab !== 'all' && l.kind !== state.tab) return false;
        if (state.tab === 'temp') {
          var unread = !l.read;
          var age = now - (Date.parse(l.createdAt) || now);
          if (state.stale === '7' && !(unread && age >= 7 * DAY)) return false;
          if (state.stale === '30' && !(unread && age >= 30 * DAY)) return false;
        }
      }
      if (state.folderId !== 'all' && l.folderId !== state.folderId) return false;
      if (state.source !== 'all' && (l.source || 'web') !== state.source) return false;
      if (state.tag && (l.tags || []).indexOf(state.tag) === -1) return false;
      if (q) {
        var src = SRC.sourceByKey(l.source);
        var hay = [
          l.title,
          l.note,
          l.url,
          (l.tags || []).join(' '),
          URLX.hostOf(l.url),
          folderNameById[l.folderId] || '',
          src.label
        ]
          .join(' ')
          .toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
    items.sort(function (a, b) {
      if (state.sort === 'pinned' && !!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
      var ta = Date.parse(a.createdAt) || 0;
      var tb = Date.parse(b.createdAt) || 0;
      return state.sort === 'old' ? ta - tb : tb - ta;
    });
    return items;
  }

  function cardEl(l) {
    var src = SRC.sourceByKey(l.source) || SRC.detectSource(l.url);
    var host = URLX.hostOf(l.url);
    var folder = null;
    if (l.folderId) {
      folder =
        state.folders.find(function (f) {
          return f.id === l.folderId && !f.deletedAt;
        }) || null;
    }
    var safe = cleanUrl(l.url) || '';
    var tagsNodes = (l.tags || []).map(function (t) {
      return h('span', { class: 'chip tag', text: t });
    });
    var kindPill =
      l.kind === 'bookmark'
        ? h('span', { class: 'pill bookmark', text: '⭐ 북마크' })
        : h('span', { class: 'pill ' + (l.read ? 'read' : 'unread'), text: l.read ? '✓ 읽음' : '안 봄' });
    var moveBtn =
      l.kind === 'temp'
        ? h('button', { type: 'button', class: 'btn', 'data-act': 'promote', text: '⭐ 북마크로 승격' })
        : h('button', { type: 'button', class: 'btn', 'data-act': 'demote', text: '📥 임시로 이동' });
    var readBtn =
      l.kind === 'temp'
        ? h('button', {
            type: 'button',
            class: 'btn',
            'data-act': 'read',
            'aria-pressed': l.read ? 'true' : 'false',
            text: l.read ? '↩ 안 봄으로' : '✓ 읽음(정리)'
          })
        : null;
    var rel = fmtRelative(l.createdAt);
    var fullDate = fmtDate(l.createdAt);

    var meta = h(
      'div',
      { class: 'card-meta' },
      kindPill,
      h('span', { class: 'meta-time', title: fullDate, text: rel + ' 저장' })
    );

    var chipRow =
      folder || tagsNodes.length
        ? h(
            'div',
            { class: 'chip-row' },
            folder ? h('span', { class: 'chip folder', text: '📁 ' + folder.name }) : null,
            tagsNodes
          )
        : null;

    return h(
      'article',
      { class: 'card' + (l.pinned ? ' pinned' : ''), 'data-id': l.id },
      h(
        'div',
        { class: 'card-top' },
        srcBadge(src),
        h(
          'div',
          { class: 'card-icons' },
          h('button', {
            type: 'button',
            class: 'icon-btn',
            'data-act': 'pin',
            'aria-label': l.pinned ? '상단 고정 해제' : '상단 고정',
            'aria-pressed': l.pinned ? 'true' : 'false',
            title: l.pinned ? '상단 고정 해제' : '상단 고정',
            text: '📌'
          }),
          h('button', { type: 'button', class: 'icon-btn', 'data-act': 'edit', 'aria-label': '편집', title: '편집', text: '✏️' }),
          h('button', { type: 'button', class: 'icon-btn', 'data-act': 'delete', 'aria-label': '삭제', title: '삭제', text: '🗑️' })
        )
      ),
      h('a', { class: 'card-title', href: safe || '#', target: '_blank', rel: 'noopener noreferrer', text: l.title }),
      h('div', { class: 'card-host' }, h('span', { 'aria-hidden': 'true', text: '🌐' }), h('span', { class: 'host-text', text: host || l.url })),
      l.note ? h('p', { class: 'card-note', text: l.note }) : null,
      chipRow,
      meta,
      h(
        'div',
        { class: 'card-actions' },
        h('a', { class: 'btn primary', href: safe || '#', target: '_blank', rel: 'noopener noreferrer', 'data-act': 'open', text: '↗ 원본 열기' }),
        h('button', { type: 'button', class: 'btn', 'data-act': 'copy', text: '🔗 URL 복사' }),
        moveBtn,
        readBtn
      )
    );
  }

  function emptyEl(totalCount, counts) {
    if (totalCount === 0) {
      return h(
        'div',
        { class: 'empty-inner' },
        h('div', { class: 'empty-big', 'aria-hidden': 'true', text: '📦' }),
        h('h3', { text: '아직 저장한 링크가 없습니다' }),
        h('p', { text: 'URL 하나면 어느 기기에서나 바로 열리고, 모든 링크는 이 기기 브라우저 안에만 저장됩니다.' }),
        h(
          'div',
          { class: 'empty-actions' },
          h('button', { type: 'button', class: 'btn primary', 'data-empty-act': 'add', text: '＋ 첫 링크 추가' }),
          h('button', { type: 'button', class: 'btn', 'data-empty-act': 'samples', text: '✨ 샘플 데이터 넣기' })
        )
      );
    }
    if (state.tab === 'temp' && counts.temp === 0) {
      return h(
        'div',
        { class: 'empty-inner' },
        h('div', { class: 'empty-big', 'aria-hidden': 'true', text: '📥' }),
        h('h3', { text: '임시 보관이 비어 있습니다' }),
        h('p', { text: '잠깐 볼 링크를 임시 보관에 담아 두고, 마음에 들면 ⭐ 북마크로 승격하세요.' }),
        h(
          'div',
          { class: 'empty-actions' },
          h('button', { type: 'button', class: 'btn primary', 'data-empty-act': 'add', text: '＋ 링크 추가' }),
          h('button', { type: 'button', class: 'btn', 'data-empty-act': 'go-bookmark', text: '⭐ 북마크 ' + counts.bookmark + '건 보기' })
        )
      );
    }
    if (state.tab === 'bookmark' && counts.bookmark === 0) {
      return h(
        'div',
        { class: 'empty-inner' },
        h('div', { class: 'empty-big', 'aria-hidden': 'true', text: '⭐' }),
        h('h3', { text: '북마크가 비어 있습니다' }),
        h('p', { text: '임시 보관에 있던 링크를 "⭐ 북마크로 승격"하면 여기에 모입니다.' }),
        h(
          'div',
          { class: 'empty-actions' },
          h('button', { type: 'button', class: 'btn primary', 'data-empty-act': 'go-temp', text: '📥 임시 보관 ' + counts.temp + '건 보기' })
        )
      );
    }
    return h(
      'div',
      { class: 'empty-inner' },
      h('div', { class: 'empty-big', 'aria-hidden': 'true', text: '🔎' }),
      h('h3', { text: '조건에 맞는 링크가 없습니다' }),
      h('p', { text: '검색어나 필터를 바꿔 보세요.' }),
      h(
        'div',
        { class: 'empty-actions' },
        h('button', { type: 'button', class: 'btn primary', 'data-empty-act': 'reset-filters', text: '필터 초기화' })
      )
    );
  }

  function render() {
    if (!els.list) return;
    var activeLinks = state.links.filter(function (l) {
      return !l.deletedAt;
    });
    var activeFolders = state.folders.filter(function (f) {
      return !f.deletedAt;
    });

    // 탭 건수
    var counts = { temp: 0, bookmark: 0, all: activeLinks.length };
    activeLinks.forEach(function (l) {
      if (l.kind === 'bookmark') counts.bookmark++;
      else counts.temp++;
    });
    $all('.tab').forEach(function (tab) {
      var key = tab.getAttribute('data-tab');
      tab.setAttribute('aria-selected', key === state.tab ? 'true' : 'false');
      var c = tab.querySelector('.tab-count');
      if (c) c.textContent = counts[key] != null ? counts[key] : 0;
    });

    // 오래된 미열람 필터 줄
    els.staleRow.hidden = state.tab !== 'temp';
    $all('[data-stale]', els.staleRow).forEach(function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-stale') === state.stale ? 'true' : 'false');
    });

    // 폴더 필터 옵션
    var folderCounts = {};
    activeLinks.forEach(function (l) {
      if (l.folderId) folderCounts[l.folderId] = (folderCounts[l.folderId] || 0) + 1;
    });
    if (
      state.folderId !== 'all' &&
      !activeFolders.some(function (f) {
        return f.id === state.folderId;
      })
    ) {
      state.folderId = 'all';
    }
    setChildren(els.folderFilter, [
      h('option', { value: 'all', text: '폴더: 전체' }),
      activeFolders
        .slice()
        .sort(function (a, b) {
          return a.name.localeCompare(b.name, 'ko');
        })
        .map(function (f) {
          return h('option', { value: f.id, text: f.name + ' (' + (folderCounts[f.id] || 0) + ')' });
        })
    ]);
    els.folderFilter.value = state.folderId;

    // 출처 필터 옵션
    var srcCounts = {};
    activeLinks.forEach(function (l) {
      var k = l.source || 'web';
      srcCounts[k] = (srcCounts[k] || 0) + 1;
    });
    var srcKeys = Object.keys(srcCounts).sort(function (a, b) {
      return SRC.sourceOrder(a) - SRC.sourceOrder(b);
    });
    if (state.source !== 'all' && !srcCounts[state.source]) state.source = 'all';
    setChildren(els.sourceFilter, [
      h('option', { value: 'all', text: '출처: 전체' }),
      srcKeys.map(function (k) {
        var s = SRC.sourceByKey(k);
        var optLabel = s.icon && s.icon !== s.label ? s.icon + ' ' + s.label : s.label;
        return h('option', { value: k, text: optLabel + ' (' + srcCounts[k] + ')' });
      })
    ]);
    els.sourceFilter.value = state.source;

    // 태그 칩
    var tagCounts = {};
    activeLinks.forEach(function (l) {
      (l.tags || []).forEach(function (t) {
        tagCounts[t] = (tagCounts[t] || 0) + 1;
      });
    });
    var tagList = Object.keys(tagCounts).sort(function (a, b) {
      return tagCounts[b] - tagCounts[a] || a.localeCompare(b, 'ko');
    });
    if (state.tag && !tagCounts[state.tag]) state.tag = null;
    els.tagsRow.hidden = tagList.length === 0;
    setChildren(els.tagsRow, tagList.map(function (t) {
        return h(
          'button',
          {
            type: 'button',
            class: 'chip-btn tag-chip',
            'data-tag': t,
            'aria-pressed': state.tag === t ? 'true' : 'false'
          },
          '#' + t + ' ',
          h('span', { class: 'chip-n', text: String(tagCounts[t]) })
        );
      }));

    // 정렬·보기 상태
    els.sort.value = state.sort;
    $all('[data-view]').forEach(function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-view') === state.view ? 'true' : 'false');
    });

    // 검색어 반영
    if (els.search.value !== state.q) els.search.value = state.q;
    els.searchClear.hidden = !state.q;

    // 목록
    var items = getFiltered(activeLinks, activeFolders);
    els.list.className = 'list ' + (state.view === 'list' ? 'list-view' : 'grid');
    if (items.length === 0) {
      els.list.replaceChildren();
      els.empty.hidden = false;
      els.empty.replaceChildren(emptyEl(activeLinks.length, counts));
    } else {
      els.empty.hidden = true;
      els.empty.replaceChildren();
      setChildren(els.list, items.map(cardEl));
    }

    var qActive = !!state.q.trim();
    els.resultCount.textContent =
      (qActive ? '검색 결과 ' : '') +
      items.length + '개 표시' +
      (activeLinks.length !== items.length ? ' / 전체 ' + activeLinks.length + '건' : '');
    els.resetFilters.hidden = !hasActiveFilters();
  }

  /* ============================ 이벤트 연결 ============================ */

  function bindGlobal() {
    // 검색
    els.search.addEventListener('input', function () {
      state.q = els.search.value;
      render();
    });
    els.searchClear.addEventListener('click', function () {
      state.q = '';
      els.search.value = '';
      els.search.focus();
      render();
    });

    // 탭
    $all('.tab').forEach(function (tab) {
      tab.addEventListener('click', function () {
        state.tab = tab.getAttribute('data-tab');
        render();
      });
    });

    // 오래된 미열람 필터
    els.staleRow.addEventListener('click', function (e) {
      var b = e.target.closest('[data-stale]');
      if (!b) return;
      state.stale = b.getAttribute('data-stale');
      render();
    });

    // 필터 셀렉트
    els.folderFilter.addEventListener('change', function () {
      state.folderId = els.folderFilter.value;
      render();
    });
    els.sourceFilter.addEventListener('change', function () {
      state.source = els.sourceFilter.value;
      render();
    });
    els.sort.addEventListener('change', function () {
      state.sort = els.sort.value;
      settings.sort = state.sort;
      saveSettings();
      render();
    });

    // 보기 전환
    $all('[data-view]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.view = b.getAttribute('data-view') === 'list' ? 'list' : 'card';
        settings.view = state.view;
        saveSettings();
        render();
      });
    });

    // 태그 칩
    els.tagsRow.addEventListener('click', function (e) {
      var b = e.target.closest('[data-tag]');
      if (!b) return;
      var t = b.getAttribute('data-tag');
      state.tag = state.tag === t ? null : t;
      render();
    });

    // 필터 초기화
    els.resetFilters.addEventListener('click', function () {
      resetListFilters();
      render();
    });

    // 빈 상태 버튼
    els.empty.addEventListener('click', function (e) {
      var b = e.target.closest('[data-empty-act]');
      if (!b) return;
      var act = b.getAttribute('data-empty-act');
      if (act === 'add') openAddSheet({});
      else if (act === 'samples') insertSamples();
      else if (act === 'go-bookmark') {
        state.tab = 'bookmark';
        render();
      } else if (act === 'go-temp') {
        state.tab = 'temp';
        render();
      } else if (act === 'reset-filters') {
        resetListFilters();
        render();
      }
    });

    // 카드 액션
    els.list.addEventListener('click', handleListClick);
    // 외부 링크 클릭 직전 스킴 재검증 (target=_blank 링크 포함, 새 탭 열기 auxclick 포함)
    var guardExternalLink = function (e) {
      var a = e.target.closest ? e.target.closest('a') : null;
      if (!a) return;
      var href = a.getAttribute('href');
      if (!href || !URLX.isSafeHttpUrl(href)) {
        e.preventDefault();
        e.stopPropagation();
        toast('안전한 http(s) 주소만 열 수 있어요.');
      }
    };
    els.list.addEventListener('click', guardExternalLink, true);
    els.list.addEventListener('auxclick', guardExternalLink, true);

    // 상단 버튼
    els.btnTheme.addEventListener('click', toggleTheme);
    els.btnSettings.addEventListener('click', function () {
      openSettingsSheet();
    });

    // FAB
    els.fab.addEventListener('click', function () {
      openAddSheet({});
    });

    // 시트 내부 위임(설정의 폴더 삭제·충돌 되돌리기 버튼 등 — 시트가 다시 그려져도 한 번만 연결)
    els.sheetBody.addEventListener('click', function (e) {
      var delBtn = e.target.closest('[data-del-folder]');
      if (delBtn && sheetMode === 'settings') {
        handleFolderDelete(delBtn.getAttribute('data-del-folder'));
        return;
      }
      var revBtn = e.target.closest('[data-revert-conflict]');
      if (revBtn && sheetMode === 'settings') {
        handleConflictRevert(revBtn.getAttribute('data-revert-conflict'));
      }
    });

    // 시트 닫기
    els.sheetClose.addEventListener('click', function () {
      hideSheet();
    });
    els.sheetBackdrop.addEventListener('mousedown', function (e) {
      if (e.target === els.sheetBackdrop) hideSheet();
    });

    // 확인창
    $('#confirm-ok').addEventListener('click', function () {
      resolveConfirm(true);
    });
    $('#confirm-cancel').addEventListener('click', function () {
      resolveConfirm(false);
    });
    els.confirmBackdrop.addEventListener('mousedown', function (e) {
      if (e.target === els.confirmBackdrop) resolveConfirm(false);
    });

    // 브라우저 뒤로가기로 시트 닫기
    window.addEventListener('popstate', function () {
      if (confirmResolve) resolveConfirm(false);
      if (sheetMode) hideSheet(true);
    });

    // 키보드
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (confirmResolve) {
          resolveConfirm(false);
          return;
        }
        if (sheetMode) {
          hideSheet();
          return;
        }
        if (state.q) {
          resetListFilters();
          render();
          return;
        }
      }
      if (e.key === '/' && !sheetMode && !confirmResolve) {
        var t = e.target;
        var tag = t && t.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && !(t && t.isContentEditable)) {
          e.preventDefault();
          els.search.focus();
        }
      }
    });

    // 시스템 테마 변경 반영
    if (window.matchMedia) {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      var onChange = function () {
        if (settings.theme === 'system') applyTheme();
      };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }

    // 모바일 ?add= / share_target 재확인 이벤트
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') {
        handleLaunchParams();
        autoSync('visible');
      }
    });
    window.addEventListener('focus', function () {
      handleLaunchParams();
      autoSync('focus');
    });
    window.addEventListener('pageshow', function (e) {
      if (e.persisted) handleLaunchParams();
    });
    window.addEventListener('online', function () {
      autoSync('online');
    });
  }

  async function handleListClick(e) {
    var card = e.target.closest('.card');
    if (!card) return;
    var id = card.getAttribute('data-id');
    var link = state.links.find(function (l) {
      return l.id === id;
    });
    if (!link) return;
    var actEl = e.target.closest('[data-act]');
    if (!actEl) return;
    var act = actEl.getAttribute('data-act');
    if (act === 'open') return; // <a target=_blank> 기본 동작 (캡처 단계에서 스킴 재검증)

    e.preventDefault();

    if (act === 'copy') {
      var ok = await copyText(link.url);
      toast(ok ? 'URL을 복사했습니다' : '복사에 실패했습니다. 주소를 길게 눌러 복사해 주세요.');
      return;
    }

    if (act === 'promote') {
      link.kind = 'bookmark';
      await touch(link, { bucket: 'bookmark' });
      render();
      toast('⭐ 북마크로 승격했습니다', {
        actionLabel: '북마크 보기',
        duration: 4500,
        onAction: function () {
          state.tab = 'bookmark';
          render();
        }
      });
      return;
    }

    if (act === 'demote') {
      link.kind = 'temp';
      await touch(link, { bucket: 'temp' });
      render();
      toast('📥 임시 보관으로 옮겼습니다', {
        actionLabel: '임시 보관 보기',
        duration: 4500,
        onAction: function () {
          state.tab = 'temp';
          render();
        }
      });
      return;
    }

    if (act === 'read') {
      link.read = !link.read;
      await touch(link);
      render();
      toast(link.read ? '✓ 읽음으로 정리했습니다' : '↩ 안 봄으로 되돌렸습니다');
      return;
    }

    if (act === 'pin') {
      link.pinned = !link.pinned;
      await touch(link);
      render();
      toast(link.pinned ? '📌 상단에 고정했습니다' : '고정을 해제했습니다');
      return;
    }

    if (act === 'edit') {
      openEditSheet(link);
      return;
    }

    if (act === 'delete') {
      deleteLinkWithUndo(link);
      return;
    }
  }

  /* ============================ URL 파라미터 (?add= / 공유 타깃) ============================ */

  function readLastLaunch() {
    try {
      var raw = JSON.parse(sessionStorage.getItem(LAST_LAUNCH_KEY) || 'null');
      return raw && typeof raw === 'object' ? raw : null;
    } catch (e) {
      return null;
    }
  }
  function writeLastLaunch(key) {
    try {
      sessionStorage.setItem(LAST_LAUNCH_KEY, JSON.stringify({ key: key, at: Date.now() }));
    } catch (e) {}
  }
  function clearLaunchQuery() {
    try {
      history.replaceState(null, '', location.pathname + location.hash);
    } catch (e) {}
  }

  function revealLink(link) {
    if (!link) return;
    state.tab = link.kind === 'bookmark' ? 'bookmark' : 'temp';
    resetListFilters();
    render();
    var cards = $all('.card', els.list);
    var target = null;
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute('data-id') === link.id) {
        target = cards[i];
        break;
      }
    }
    if (target) {
      try {
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      } catch (e) {}
      target.classList.add('flash');
      setTimeout(function () {
        target.classList.remove('flash');
      }, 2200);
    }
  }

  function handleLaunchParams() {
    if (!location.search) return;
    var p = new URLSearchParams(location.search);
    // add=는 URLSearchParams로 읽으면 비인코딩 '+'가 공백이 되고 비인코딩 URL 안의 '&'에서 값이 끊긴다.
    // 따라서 location.search 원문에서 직접 꺼낸다(url.js parseAddParam).
    var addParsed = URLX.parseAddParam(location.search);
    var hasAdd = addParsed.found;
    var urlParam = p.get('url');
    var textParam = p.get('text') || '';
    var titleParam = p.get('title') || '';
    var noteParam = p.get('note') || '';
    var hasShare = !hasAdd && !!(urlParam || textParam);
    if (!hasAdd && !hasShare) return;

    var rawKey = location.search;
    var prev = readLastLaunch();
    if (lastLaunch.key === rawKey && Date.now() - lastLaunch.at < 3000) return;
    if (prev && prev.key === rawKey && Date.now() - prev.at < 3000) return;

    var rawUrl = null;
    var fromShare = false;
    var shareCount = 0;

    if (hasAdd) {
      rawUrl = addParsed.value;
    }
    if ((rawUrl == null || !rawUrl.trim()) && urlParam) {
      rawUrl = urlParam;
      fromShare = true;
    }
    if ((rawUrl == null || !rawUrl.trim()) && textParam) {
      var urls = URLX.extractUrls(textParam);
      shareCount = urls.length;
      if (urls.length) {
        rawUrl = urls[0];
        fromShare = true;
      }
    }
    if (!hasAdd && textParam) {
      var allUrls = URLX.extractUrls(textParam);
      if (allUrls.length > shareCount) shareCount = allUrls.length;
    }
    if (rawUrl == null) {
      clearLaunchQuery();
      return;
    }

    var url = cleanUrl(rawUrl);
    var norm = url ? normalizeUrl(url) : '';
    clearLaunchQuery();
    lastLaunch = { key: rawKey, at: Date.now() };
    writeLastLaunch(rawKey);

    if (!url || !norm) {
      toast('http(s) 주소만 저장할 수 있어요.', { duration: 5000 });
      return;
    }

    var title = titleParam.trim();
    if (/^https?:\/\//i.test(title)) title = '';
    if (fromShare && !title && textParam) {
      var without = textParam;
      URLX.extractUrls(textParam).forEach(function (u) {
        without = without.split(u).join(' ');
      });
      without = without.replace(/\s+/g, ' ').trim();
      if (without && without.length <= 200) title = without;
    }
    var note = noteParam.trim();
    var kind = p.get('kind') === 'bookmark' ? 'bookmark' : 'temp';

    // 정규화 URL 중복 감지: 새로 저장하지 않고 "이미 저장된 링크예요" 안내 + 기존 링크로 이동 선택
    var dup = null;
    for (var i = 0; i < state.links.length; i++) {
      var l = state.links[i];
      if (l.deletedAt) continue;
      if ((URLX.normalizeUrl(l.url) || l.urlNorm || '') === norm) {
        dup = l;
        break;
      }
    }
    if (dup) {
      toast('이미 저장된 링크예요: 「' + dup.title + '」', {
        duration: 6500,
        actionLabel: '기존 링크 보기',
        onAction: function () {
          revealLink(dup);
        }
      });
      return;
    }

    var shareInfo = fromShare && shareCount > 1 ? { count: shareCount } : null;
    showSheet('add', {
      prefill: { url: url, title: title, note: note, kind: kind },
      fromShare: true,
      shareInfo: shareInfo
    });
  }

  /* ============================ 서비스 워커 ============================ */

  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    if (!/^https?:$/.test(location.protocol)) return;
    var doRegister = function () {
      navigator.serviceWorker.register('./sw.js').catch(function (err) {
        if (window.console && console.warn) console.warn('[LinkBox] 서비스 워커 등록 실패', err);
      });
    };
    if (document.readyState === 'complete') doRegister();
    else window.addEventListener('load', doRegister);
  }

  /* ============================ 시작 ============================ */

  async function init() {
    els = {
      list: $('#list'),
      empty: $('#empty'),
      staleRow: $('#stale-row'),
      tagsRow: $('#tags-row'),
      folderFilter: $('#filter-folder'),
      sourceFilter: $('#filter-source'),
      sort: $('#sort'),
      search: $('#search'),
      searchClear: $('#search-clear'),
      resultCount: $('#result-count'),
      resetFilters: $('#btn-reset-filters'),
      btnTheme: $('#btn-theme'),
      btnSettings: $('#btn-settings'),
      fab: $('#fab'),
      toast: $('#toast'),
      sheetBackdrop: $('#sheet-backdrop'),
      sheet: $('#sheet'),
      sheetTitle: $('#sheet-title'),
      sheetBody: $('#sheet-body'),
      sheetClose: $('#sheet-close'),
      confirmBackdrop: $('#confirm-backdrop'),
      privacyNote: $('#privacy-note')
    };

    state.view = settings.view === 'list' ? 'list' : 'card';
    state.sort = ['pinned', 'new', 'old'].indexOf(settings.sort) !== -1 ? settings.sort : 'pinned';
    applyTheme();

    try {
      await DB.init();
      await SYNC.init();
      try {
        SYNC.handleAuthRedirect();
      } catch (e) {}
      await reloadActiveData();
    } catch (err) {
      if (window.console && console.error) console.error('[LinkBox] 데이터 불러오기 실패', err && err.message ? err.message : err);
      state.links = [];
      state.folders = [];
    }

    // 첫 방문: 비어 있으면 더미 샘플 자동 적재
    try {
      var seeded = await DB.metaGet('seeded');
      var activeCount = state.links.filter(function (l) {
        return !l.deletedAt;
      }).length;
      if (!seeded && activeCount === 0 && state.activeOwner === 'local') {
        await insertSamples({ silent: true });
      }
      if (!seeded) await DB.metaSet('seeded', true);
    } catch (err) {
      if (window.console && console.warn) console.warn('[LinkBox] 샘플 적재 중 문제', err && err.message ? err.message : err);
    }

    await refreshSyncSnapshot();
    bindGlobal();
    render();
    updateChrome();
    handleLaunchParams();
    registerSW();

    // 홈 화면 추가 시 저장소 보존 요청(지원 시)
    try {
      if (navigator.storage && typeof navigator.storage.persist === 'function') {
        navigator.storage.persist().catch(function () {});
      }
    } catch (e) {}

    // 동기화 완료 알림 (다른 탭·병합·수동 동기화)
    SYNC.onSynced(function (info) {
      if (info && info.reason === 'broadcast') {
        maybeReloadAfterSync();
      }
      refreshSyncSnapshot().then(function () {
        updateSyncStatusDom();
        updateChrome();
      });
    });

    if (state.syncSnap && state.syncSnap.signedIn) {
      handleSignedInFlow().catch(function (e) {
        if (window.console && console.warn) console.warn('[LinkBox] 로그인 상태 처리 중 문제', e && e.message ? e.message : e);
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
