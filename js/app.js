/*
 * 링크박스(LinkBox) v1.0 — 로컬 우선(Local-First) 링크 보관함
 * 모든 링크 데이터는 이 기기 브라우저(IndexedDB)에만 저장된다. 서버 전송 없음.
 */
(function () {
  'use strict';

  var DB = window.LinkBoxDB;
  var SRC = window.LinkBoxSources;
  var SAMPLES = window.LinkBoxSamples;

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
    view: 'card'
  };

  var els = {};
  var sheetMode = null;
  var sheetOpts = {};
  var editingId = null;
  var lastFocus = null;
  var confirmResolve = null;
  var toastTimer = null;

  var SHEET_TITLES = {
    add: '링크 추가',
    edit: '링크 편집',
    settings: '설정',
    guide: '홈 화면 · 단축어 안내'
  };

  /* ============================ 작은 도우미 ============================ */

  function $(sel, root) {
    return (root || document).querySelector(sel);
  }
  function $all(sel, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(sel));
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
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

  function normalizeUrl(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return '';
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) s = 'https://' + s;
    var u;
    try {
      u = new URL(s);
    } catch (e) {
      return '';
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!u.hostname) return '';
    if (u.hostname.indexOf('.') === -1 && u.hostname !== 'localhost') return '';
    return u.href;
  }

  function urlKey(u) {
    var norm = normalizeUrl(u) || String(u || '').trim();
    try {
      var x = new URL(norm);
      var host = x.hostname.toLowerCase().replace(/^www\./, '');
      var path = x.pathname.replace(/\/+$/, '');
      return host + path + x.search;
    } catch (e) {
      return String(u || '').trim().toLowerCase();
    }
  }

  function extractUrlFromText(raw) {
    var s = String(raw == null ? '' : raw).trim();
    var m = s.match(/https?:\/\/[^\s]+/i);
    return m ? m[0] : s;
  }

  function parseTags(str) {
    var out = [];
    var seen = {};
    String(str || '')
      .split(/[,\n]/)
      .forEach(function (part) {
        var t = part.trim().replace(/^#+/, '').trim().slice(0, 30);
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
        var k = String(t).toLowerCase();
        if (!seen[k]) {
          seen[k] = true;
          out.push(String(t));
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

  function srcBadgeHTML(src, extraClass) {
    return (
      '<span class="src-badge ' + (extraClass || '') + '" style="--src-color:' + src.color + ';--src-fg:' + src.fg + '">' +
      '<span class="src-ico" aria-hidden="true">' + esc(src.icon) + '</span>' +
      '<span class="src-name">' + esc(src.label) + '</span></span>'
    );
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
    el.innerHTML = '';
    var span = document.createElement('span');
    span.textContent = msg;
    el.appendChild(span);
    if (opts.actionLabel && typeof opts.onAction === 'function') {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = opts.actionLabel;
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
      if (els.toast && !els.toast.classList.contains('show')) els.toast.innerHTML = '';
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
      els.sheetBody.innerHTML = formSheetHTML(opts);
      bindFormSheet(mode, opts.link || null, opts);
    } else if (mode === 'settings') {
      els.sheetBody.innerHTML = settingsSheetHTML();
      bindSettingsSheet();
    } else if (mode === 'guide') {
      els.sheetBody.innerHTML = guideSheetHTML(opts);
      bindGuideSheet(opts);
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
    els.sheetBackdrop.hidden = true;
    els.sheetBody.innerHTML = '';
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
  }

  function openAddSheet(prefill) {
    showSheet('add', { prefill: prefill || {} });
  }

  function openEditSheet(link) {
    editingId = link.id;
    showSheet('edit', { link: link });
  }

  /* ============================ 링크 추가/편집 시트 ============================ */

  function formSheetHTML(opts) {
    var link = opts.link || null;
    var prefill = opts.prefill || {};
    var isEdit = !!link;

    var url = isEdit ? link.url : prefill.url || '';
    var title = isEdit ? link.title : prefill.title || '';
    if (/^https?:\/\//i.test(title)) title = '';
    var note = isEdit ? link.note || '' : prefill.note || '';
    var kind = isEdit ? link.kind : prefill.kind === 'bookmark' ? 'bookmark' : 'temp';
    var folderId = isEdit ? link.folderId || '' : prefill.folderId || '';
    var tags = isEdit ? (link.tags || []).join(', ') : (prefill.tags || []).join(', ');

    var folders = state.folders
      .filter(function (f) {
        return !f.deletedAt;
      })
      .sort(function (a, b) {
        return a.name.localeCompare(b.name, 'ko');
      });

    var host = url ? SRC.hostOf(normalizeUrl(url) || url) : '';
    var existingTags = allTags(
      state.links.filter(function (l) {
        return !l.deletedAt;
      })
    );
    var currentTagKeys = parseTags(tags).map(function (t) {
      return t.toLowerCase();
    });
    var suggestTags = existingTags.filter(function (t) {
      return currentTagKeys.indexOf(t.toLowerCase()) === -1;
    });

    var folderOptions =
      '<option value="">폴더 없음</option>' +
      folders
        .map(function (f) {
          return '<option value="' + esc(f.id) + '"' + (f.id === folderId ? ' selected' : '') + '>' + esc(f.name) + '</option>';
        })
        .join('') +
      '<option value="__new__">＋ 새 폴더 만들기…</option>';

    var fromShare = !!opts.fromShare;

    return (
      '<form id="link-form" novalidate>' +
      '<div class="field">' +
      '<div class="label-row"><label for="f-url">주소 (URL)</label>' +
      '<button type="button" class="link-btn" id="btn-paste">📋 클립보드 붙여넣기</button></div>' +
      '<input class="input" id="f-url" name="url" type="url" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://example.com/..." value="' +
      esc(url) + '"' + (fromShare || isEdit ? '' : ' data-autofocus') + '>' +
      '<p class="hint" id="f-url-hint">주소를 넣으면 출처를 자동으로 알아냅니다.</p>' +
      '</div>' +

      '<div class="field">' +
      '<label for="f-title">제목 <span class="opt">(선택)</span></label>' +
      '<input class="input" id="f-title" name="title" type="text" maxlength="200" placeholder="' +
      esc(host ? host + ' 페이지' : '비워두면 도메인으로 자동 저장') + '" value="' + esc(title) + '"' + (isEdit ? ' data-autofocus' : '') + '>' +
      '<p class="hint" id="f-title-hint">비워두면 도메인(' + esc(host || 'example.com') + ')으로 저장됩니다.</p>' +
      '</div>' +

      '<div class="field">' +
      '<label for="f-note">메모 <span class="opt">(선택)</span></label>' +
      '<textarea class="input" id="f-note" name="note" rows="2" maxlength="1000" placeholder="왜 저장했는지, 나중에 볼 포인트...">' + esc(note) + '</textarea>' +
      '</div>' +

      '<div class="field">' +
      '<span class="field-label" id="f-kind-label">저장 위치</span>' +
      '<div class="seg" role="radiogroup" aria-labelledby="f-kind-label">' +
      '<label><input type="radio" name="kind" value="temp"' + (kind !== 'bookmark' ? ' checked' : '') + '><span>📥 임시 보관</span></label>' +
      '<label><input type="radio" name="kind" value="bookmark"' + (kind === 'bookmark' ? ' checked' : '') + '><span>⭐ 북마크</span></label>' +
      '</div>' +
      '<p class="hint">기본은 임시 보관. 나중에 버튼 한 번으로 북마크로 승격할 수 있습니다.</p>' +
      '</div>' +

      '<div class="field">' +
      '<label for="f-folder">폴더</label>' +
      '<select class="input" id="f-folder" name="folder">' + folderOptions + '</select>' +
      '<input class="input" id="f-newfolder" name="newfolder" type="text" placeholder="새 폴더 이름 (예: 쇼핑)" maxlength="40" hidden>' +
      '</div>' +

      '<div class="field">' +
      '<label for="f-tags">태그 <span class="opt">(쉼표로 구분)</span></label>' +
      '<input class="input" id="f-tags" name="tags" type="text" placeholder="예: 강의, 주말" value="' + esc(tags) + '" autocomplete="off">' +
      (suggestTags.length
        ? '<div class="tag-suggest-row" id="tag-suggest-row">' +
          suggestTags
            .slice(0, 12)
            .map(function (t) {
              return '<button type="button" class="chip-btn" data-suggest-tag="' + esc(t) + '">＋ #' + esc(t) + '</button>';
            })
            .join('') +
          '</div>'
        : '') +
      '</div>' +

      (fromShare ? '<p class="share-note">🔗 공유한 링크를 불러왔습니다. <strong>저장하기</strong>를 누르면 바로 저장됩니다.</p>' : '') +
      '<p class="form-error" id="form-error" role="alert" hidden></p>' +
      '<div class="sheet-actions">' +
      (isEdit
        ? '<button type="button" class="btn danger" id="btn-delete-in-sheet">🗑 삭제</button>'
        : '<button type="button" class="btn" id="btn-cancel">취소</button>') +
      '<button type="submit" class="btn primary" id="btn-save"' + (fromShare ? ' data-autofocus' : '') + '>' + (isEdit ? '변경 저장' : '저장하기') + '</button>' +
      '</div>' +
      '</form>'
    );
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

    function updateUrlInfo() {
      var norm = normalizeUrl(urlInput.value) || urlInput.value.trim();
      var host = norm ? SRC.hostOf(norm) : '';
      titleInput.placeholder = host ? host + ' 페이지' : '비워두면 도메인으로 자동 저장';
      var hint = $('#f-title-hint', body);
      if (hint) hint.textContent = '비워두면 도메인(' + (host || 'example.com') + ')으로 저장됩니다.';
      var urlHint = $('#f-url-hint', body);
      if (urlHint) {
        if (host) {
          var src = SRC.detectSource(norm);
          urlHint.innerHTML = '출처: ' + srcBadgeHTML(src, 'inline');
        } else {
          urlHint.textContent = '주소를 넣으면 출처를 자동으로 알아냅니다.';
        }
      }
    }
    updateUrlInfo();

    urlInput.addEventListener('input', updateUrlInfo);
    urlInput.addEventListener('blur', function () {
      var n = normalizeUrl(urlInput.value);
      if (n) urlInput.value = n;
      updateUrlInfo();
    });

    $('#btn-paste', body).addEventListener('click', function () {
      pasteFromClipboard(urlInput, updateUrlInfo);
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

  async function handleFormSave(mode, editingLink, form, errEl) {
    errEl.hidden = true;
    var body = els.sheetBody;
    var urlInput = $('#f-url', body);
    var rawUrl = urlInput.value.trim();
    if (!rawUrl) {
      showFormError(errEl, '주소(URL)를 입력해 주세요.', urlInput);
      return;
    }
    var url = normalizeUrl(extractUrlFromText(rawUrl));
    if (!url) {
      showFormError(errEl, 'https://로 시작하는 올바른 주소를 입력해 주세요.', urlInput);
      return;
    }
    var host = SRC.hostOf(url);
    var title = $('#f-title', body).value.trim() || host || '제목 없는 링크';
    var note = $('#f-note', body).value.trim();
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

    if (mode === 'edit' && editingLink) {
      Object.assign(editingLink, {
        url: url,
        title: title,
        note: note,
        kind: kind,
        folderId: folderId,
        tags: tags,
        source: source,
        updatedAt: now,
        syncState: 'local'
      });
      await DB.putLink(editingLink);
      hideSheet();
      render();
      toast('수정했습니다');
      return;
    }

    var dup = state.links.find(function (l) {
      return !l.deletedAt && urlKey(l.url) === urlKey(url);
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
        mergeInto(dup, { note: note, tags: tags, kind: kind, folderId: folderId, source: source });
        await touch(dup);
        hideSheet();
        resetListFilters();
        state.tab = state.tab === 'all' ? 'all' : dup.kind;
        render();
        toast('기존 링크에 합쳤습니다');
        return;
      }
    }

    var rec = {
      id: DB.uuid(),
      url: url,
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
      syncState: 'local'
    };
    await DB.putLink(rec);
    state.links.push(rec);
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
          var m = text.trim().match(/https?:\/\/[^\s]+/i);
          urlInput.value = m ? m[0] : text.trim();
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
      syncState: 'local'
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

  async function touch(link) {
    link.updatedAt = new Date().toISOString();
    link.syncState = 'local';
    await DB.putLink(link);
  }

  async function deleteLinkWithUndo(link) {
    link.deletedAt = new Date().toISOString();
    await touch(link);
    render();
    toast('삭제했습니다', {
      actionLabel: '실행 취소',
      duration: 6000,
      onAction: async function () {
        link.deletedAt = null;
        await touch(link);
        render();
        toast('되돌렸습니다');
      }
    });
  }

  /* ============================ 설정 시트 ============================ */

  function settingsSheetHTML() {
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

    var folderRows = activeFolders.length
      ? '<div class="folder-list">' +
        activeFolders
          .map(function (f) {
            var n = activeLinks.filter(function (l) {
              return l.folderId === f.id;
            }).length;
            return (
              '<div class="folder-row"><span class="folder-name">📁 ' + esc(f.name) + '</span>' +
              '<span class="folder-count">' + n + '건</span>' +
              '<button type="button" class="icon-btn" data-del-folder="' + esc(f.id) + '" aria-label="' + esc(f.name) + ' 폴더 삭제" title="폴더 삭제">🗑️</button></div>'
            );
          })
          .join('') +
        '</div>'
      : '<p class="hint">아직 폴더가 없습니다. 위에서 새 폴더를 추가하거나 링크를 저장할 때 만들 수 있습니다.</p>';

    return (
      '<div class="set-block privacy-banner">' +
      '<strong>🔒 모든 링크는 이 기기 브라우저 안에만 저장됩니다.</strong>' +
      '<p class="hint">서버로 보내지 않으며, 이 사이트는 어떤 링크를 저장했는지도 알 수 없습니다. 브라우저 데이터를 지우면 링크도 함께 사라지니 가끔 JSON 백업을 받아 두세요.</p>' +
      '<p class="hint">저장 방식: ' + (DB.mode() === 'indexeddb' ? 'IndexedDB' : 'localStorage (대체 저장소)') + ' · 링크 ' + activeLinks.length + '건 · 폴더 ' + activeFolders.length + '개</p>' +
      '</div>' +

      '<div class="set-block">' +
      '<h3>🎨 화면</h3>' +
      '<div class="field field-tight">' +
      '<label for="s-theme">테마</label>' +
      '<select class="input" id="s-theme">' +
      '<option value="system"' + (settings.theme === 'system' ? ' selected' : '') + '>기기 설정 따름</option>' +
      '<option value="light"' + (settings.theme === 'light' ? ' selected' : '') + '>라이트 모드</option>' +
      '<option value="dark"' + (settings.theme === 'dark' ? ' selected' : '') + '>다크 모드</option>' +
      '</select>' +
      '</div>' +
      '</div>' +

      '<div class="set-block">' +
      '<h3>💾 백업 · 복원</h3>' +
      '<button type="button" class="btn" id="btn-export">⬇️ JSON 백업 내려받기</button>' +
      '<button type="button" class="btn" id="btn-import-json">📂 JSON 백업 불러오기</button>' +
      '<input type="file" id="file-json" accept=".json,application/json" hidden>' +
      '<button type="button" class="btn" id="btn-import-html">🔖 브라우저 북마크 HTML 가져오기</button>' +
      '<input type="file" id="file-html" accept=".html,.htm,text/html" hidden>' +
      '<p class="hint">불러올 때 같은 URL이 이미 있으면 하나로 합칠지 물어봅니다. 북마크 HTML은 Chrome·Safari·Edge 등에서 내보낸 파일을 지원합니다.</p>' +
      '</div>' +

      '<div class="set-block">' +
      '<h3>📁 폴더 관리</h3>' +
      '<div class="input-row">' +
      '<input class="input" id="s-new-folder" type="text" placeholder="새 폴더 이름" maxlength="40">' +
      '<button type="button" class="btn" id="btn-add-folder">추가</button>' +
      '</div>' +
      folderRows +
      '<p class="hint">폴더를 삭제해도 링크는 지워지지 않고 "폴더 없음"으로 남습니다.</p>' +
      '</div>' +

      '<div class="set-block">' +
      '<h3>🧪 샘플 · 초기화</h3>' +
      '<button type="button" class="btn" id="btn-samples">✨ 샘플 더미 데이터 다시 넣기</button>' +
      '<button type="button" class="btn danger" id="btn-reset">🗑️ 전체 초기화</button>' +
      '<p class="hint">샘플은 없는 항목만 추가합니다. 전체 초기화는 이 브라우저에 저장된 모든 링크와 폴더를 지우며 되돌릴 수 없습니다.</p>' +
      '</div>' +

      '<div class="set-block">' +
      '<h3>📱 홈 화면 · 단축어</h3>' +
      '<button type="button" class="btn" id="btn-guide">📲 iPhone 홈 화면 추가 & 단축어 설정 안내</button>' +
      '</div>' +

      '<p class="version-note">링크박스(LinkBox) v1.0 · 로컬 우선(Local-First) 링크 보관함</p>'
    );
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
        render();
        refreshSettingsSheet();
      });
    });

    $('#btn-reset', body).addEventListener('click', function () {
      confirmDialog({
        title: '전체 초기화',
        message: '이 브라우저에 저장된 모든 링크와 폴더를 지웁니다.\n되돌릴 수 없습니다. 필요하면 먼저 JSON 백업을 받아 두세요.',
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

  function refreshSettingsSheet() { 
    if (sheetMode !== 'settings') return;
    var body = els.sheetBody;
    var top = body.scrollTop;
    body.innerHTML = settingsSheetHTML();
    bindSettingsSheet();
    body.scrollTop = top;
  }

  /* ============================ 가이드 시트 ============================ */

  function guideSheetHTML(opts) {
    var url = APP_URL;
    var addBase = url + '?add=';
    var example = url + '?add=링크주소&title=제목&note=메모';
    return (
      '<div class="set-block privacy-banner">' +
      '<strong>주소 하나면 iPhone · Android · 태블릿 · PC 어디서나 열립니다.</strong>' +
      '<div class="guide-url">' +
      '<input class="input" id="g-url" type="text" readonly value="' + esc(url) + '" aria-label="링크박스 주소">' +
      '<button type="button" class="btn primary" id="btn-copy-url">복사</button>' +
      '</div>' +
      '<p class="hint">이 주소를 홈 화면에 추가하면 앱처럼 열립니다. 링크 데이터는 여전히 이 기기 브라우저 안에만 저장됩니다.</p>' +
      '</div>' +

      '<div class="set-block">' +
      '<h3>🍎 iPhone · iPad — 홈 화면에 추가</h3>' +
      '<ol class="guide-list">' +
      '<li>Safari에서 위 주소를 엽니다.</li>' +
      '<li>아래쪽 <strong>공유(⬆️)</strong> 버튼을 누르고 <strong>"홈 화면에 추가"</strong>를 선택합니다.</li>' +
      '<li>이름을 <strong>링크박스</strong>로 두고 <strong>추가</strong>를 누르면 홈 화면 아이콘으로 바로 열립니다.</li>' +
      '</ol>' +
      '</div>' +

      '<div class="set-block">' +
      '<h3>⌨️ iPhone 단축어 — 공유 시트에서 한 번에 저장</h3>' +
      '<ol class="guide-list">' +
      '<li>단축어 앱 → <strong>＋</strong> → 동작 검색에서 <strong>"URL 열기"</strong>를 추가합니다.</li>' +
      '<li>URL 칸에 아래 주소를 넣고, 주소 바로 뒤에 <strong>"단축어 입력"</strong> 변수를 붙입니다.' +
      '<pre class="code">' + esc(addBase) + '<mark>[단축어 입력]</mark></pre>' +
      '<button type="button" class="btn" id="btn-copy-addbase">"?add=" 주소 복사</button></li>' +
      '<li>단축어 이름을 <strong>링크박스 저장</strong>으로 정하고, 정보(i)에서 <strong>"공유 시트에 표시"</strong>를 켭니다.</li>' +
      '</ol>' +
      '<p class="hint">이제 Safari·유튜브·카톡 등 아무 곳에서 공유 → "링크박스 저장"을 누르면 저장 창이 열리고 주소가 채워집니다. 제목까지 채우려면 주소 뒤에 <code>&amp;title=</code>과 "단축어 입력"을 한 번 더 붙이세요.</p>' +
      '</div>' +

      '<div class="set-block">' +
      '<h3>🤖 Android — 홈 화면 설치 & 공유 시트</h3>' +
      '<ol class="guide-list">' +
      '<li>Chrome에서 위 주소를 열고 <strong>⋮ 메뉴 → "홈 화면에 추가"</strong>(또는 "앱 설치")를 선택합니다.</li>' +
      '<li>홈 화면의 링크박스를 한 번 실행한 뒤, 다른 앱에서 <strong>공유 → 링크박스</strong>를 고르면 저장 창이 자동으로 열립니다.</li>' +
      '</ol>' +
      '</div>' +

      '<div class="set-block">' +
      '<h3>🔗 주소 파라미터로 바로 저장</h3>' +
      '<pre class="code">' + esc(example) + '</pre>' +
      '<p class="hint">?add= 뒤의 주소가 저장 창에 미리 채워집니다. title·note는 선택이며, kind=bookmark를 붙이면 북마크로 미리 선택됩니다.</p>' +
      '</div>' +

      '<div class="sheet-actions">' +
      (opts && opts.from === 'settings' ? '<button type="button" class="btn" id="btn-back-settings">← 설정으로</button>' : '') +
      '<button type="button" class="btn primary" id="btn-guide-done">확인</button>' +
      '</div>'
    );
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
        showSheet('settings');
      });
    }
    var gUrl = $('#g-url', body);
    gUrl.addEventListener('focus', function () {
      gUrl.select();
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
      version: '1.0',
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
      var ta = document.createElement('textarea');
      ta.innerHTML = s;
      return ta.value;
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
      if (!/^https?:\/\//i.test(href)) continue;
      var am = attrs.match(/add_date\s*=\s*"(\d+)"/i);
      var title = decodeEntities(String(m[2]).replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
      out.push({
        url: href,
        title: title || SRC.hostOf(href),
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
        syncState: 'local'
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
      var url = normalizeUrl(rawUrl);
      if (!url) {
        invalid++;
        return;
      }
      var title = r && typeof r === 'object' && r.title ? String(r.title).trim() : '';
      var kind = r && (r.kind === 'bookmark' || r.kind === 'temp') ? r.kind : r && r.bookmark ? 'bookmark' : defaultKind;
      var tags = [];
      if (r && Array.isArray(r.tags)) {
        tags = r.tags
          .map(function (t) {
            return String(t).trim();
          })
          .filter(Boolean);
      } else if (r && typeof r.tags === 'string') {
        tags = parseTags(r.tags);
      }
      var createdAt = validISO(r && (r.createdAt || r.addedAt)) || now;
      incoming.push({
        url: url,
        title: (title || SRC.hostOf(url)).slice(0, 300),
        note: r && typeof r.note === 'string' ? r.note : '',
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
      return !!existingMap[urlKey(inc.url)];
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
    var usedIds = {};
    state.links.forEach(function (l) {
      usedIds[l.id] = true;
    });
    incoming.forEach(function (inc) {
      var k = urlKey(inc.url);
      var hit = merge ? existingMap[k] : null;
      if (hit) {
        mergeInto(hit, inc);
        hit.updatedAt = now;
        hit.syncState = 'local';
        toPut.push(hit);
        merged++;
        return;
      }
      var rec = Object.assign({}, inc, {
        id: DB.uuid(),
        deletedAt: null,
        syncState: 'local'
      });
      if (usedIds[rec.id]) rec.id = DB.uuid();
      usedIds[rec.id] = true;
      state.links.push(rec);
      existingMap[k] = rec;
      toPut.push(rec);
      added++;
    });

    if (newFolders.length) {
      state.folders.push.apply(state.folders, newFolders);
      await DB.bulkPutFolders(newFolders);
    }
    await DB.bulkPutLinks(toPut);

    render();
    refreshSettingsSheet();
    toast(
      '링크 ' + (added + merged) + '건 불러옴 (새로 ' + added + ' · 병합 ' + merged + (invalid ? ' · 제외 ' + invalid : '') + ')',
      { duration: 4600 }
    );
  }

  async function insertSamples(opts) {
    opts = opts || {};
    var built = SAMPLES.build(new Date());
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
          SRC.hostOf(l.url),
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

  function cardHTML(l) {
    var src = SRC.sourceByKey(l.source) || SRC.detectSource(l.url);
    var host = SRC.hostOf(l.url);
    var folder = null;
    if (l.folderId) {
      folder =
        state.folders.find(function (f) {
          return f.id === l.folderId && !f.deletedAt;
        }) || null;
    }
    var safe = normalizeUrl(l.url) || '#';
    var tagsHTML = (l.tags || [])
      .map(function (t) {
        return '<span class="chip tag">' + esc(t) + '</span>';
      })
      .join('');
    var kindPill =
      l.kind === 'bookmark'
        ? '<span class="pill bookmark">⭐ 북마크</span>'
        : '<span class="pill ' + (l.read ? 'read' : 'unread') + '">' + (l.read ? '✓ 읽음' : '안 봄') + '</span>';
    var moveBtn =
      l.kind === 'temp'
        ? '<button type="button" class="btn" data-act="promote">⭐ 북마크로 승격</button>'
        : '<button type="button" class="btn" data-act="demote">📥 임시로 이동</button>';
    var readBtn =
      l.kind === 'temp'
        ? '<button type="button" class="btn" data-act="read" aria-pressed="' + (l.read ? 'true' : 'false') + '">' + (l.read ? '↩ 안 봄으로' : '✓ 읽음(정리)') + '</button>'
        : '';
    var rel = fmtRelative(l.createdAt);
    var fullDate = fmtDate(l.createdAt);

    return (
      '<article class="card' + (l.pinned ? ' pinned' : '') + '" data-id="' + esc(l.id) + '">' +
      '<div class="card-top">' +
      srcBadgeHTML(src) +
      '<div class="card-icons">' +
      '<button type="button" class="icon-btn" data-act="pin" aria-label="' + (l.pinned ? '상단 고정 해제' : '상단 고정') + '" aria-pressed="' + (l.pinned ? 'true' : 'false') + '" title="' + (l.pinned ? '상단 고정 해제' : '상단 고정') + '">📌</button>' +
      '<button type="button" class="icon-btn" data-act="edit" aria-label="편집" title="편집">✏️</button>' +
      '<button type="button" class="icon-btn" data-act="delete" aria-label="삭제" title="삭제">🗑️</button>' +
      '</div>' +
      '</div>' +
      '<a class="card-title" href="' + esc(safe) + '" target="_blank" rel="noopener noreferrer">' + esc(l.title) + '</a>' +
      '<div class="card-host"><span aria-hidden="true">🌐</span><span class="host-text">' + esc(host || l.url) + '</span></div>' +
      (l.note ? '<p class="card-note">' + esc(l.note) + '</p>' : '') +
      (folder || tagsHTML
        ? '<div class="chip-row">' + (folder ? '<span class="chip folder">📁 ' + esc(folder.name) + '</span>' : '') + tagsHTML + '</div>'
        : '') +
      '<div class="card-meta">' + kindPill + '<span class="meta-time" title="' + esc(fullDate) + '">' + esc(rel) + ' 저장</span></div>' +
      '<div class="card-actions">' +
      '<a class="btn primary" href="' + esc(safe) + '" target="_blank" rel="noopener noreferrer" data-act="open">↗ 원본 열기</a>' +
      '<button type="button" class="btn" data-act="copy">🔗 URL 복사</button>' +
      moveBtn +
      readBtn +
      '</div>' +
      '</article>'
    );
  }

  function emptyHTML(totalCount, counts) {
    if (totalCount === 0) {
      return (
        '<div class="empty-big" aria-hidden="true">📦</div>' +
        '<h3>아직 저장한 링크가 없습니다</h3>' +
        '<p>URL 하나면 어느 기기에서나 바로 열리고,<br>모든 링크는 이 기기 브라우저 안에만 저장됩니다.</p>' +
        '<div class="empty-actions">' +
        '<button type="button" class="btn primary" data-empty-act="add">＋ 첫 링크 추가</button>' +
        '<button type="button" class="btn" data-empty-act="samples">✨ 샘플 데이터 넣기</button>' +
        '</div>'
      );
    }
    if (state.tab === 'temp' && counts.temp === 0) {
      return (
        '<div class="empty-big" aria-hidden="true">📥</div>' +
        '<h3>임시 보관이 비어 있습니다</h3>' +
        '<p>잠깐 볼 링크를 임시 보관에 담아 두고,<br>마음에 들면 ⭐ 북마크로 승격하세요.</p>' +
        '<div class="empty-actions">' +
        '<button type="button" class="btn primary" data-empty-act="add">＋ 링크 추가</button>' +
        '<button type="button" class="btn" data-empty-act="go-bookmark">⭐ 북마크 ' + counts.bookmark + '건 보기</button>' +
        '</div>'
      );
    }
    if (state.tab === 'bookmark' && counts.bookmark === 0) {
      return (
        '<div class="empty-big" aria-hidden="true">⭐</div>' +
        '<h3>북마크가 비어 있습니다</h3>' +
        '<p>임시 보관에 있던 링크를 "⭐ 북마크로 승격"하면 여기에 모입니다.</p>' +
        '<div class="empty-actions">' +
        '<button type="button" class="btn primary" data-empty-act="go-temp">📥 임시 보관 ' + counts.temp + '건 보기</button>' +
        '</div>'
      );
    }
    return (
      '<div class="empty-big" aria-hidden="true">🔎</div>' +
      '<h3>조건에 맞는 링크가 없습니다</h3>' +
      '<p>검색어나 필터를 바꿔 보세요.</p>' +
      '<div class="empty-actions">' +
      '<button type="button" class="btn primary" data-empty-act="reset-filters">필터 초기화</button>' +
      '</div>'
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
    els.folderFilter.innerHTML =
      '<option value="all">폴더: 전체</option>' +
      activeFolders
        .slice()
        .sort(function (a, b) {
          return a.name.localeCompare(b.name, 'ko');
        })
        .map(function (f) {
          return '<option value="' + esc(f.id) + '">' + esc(f.name) + ' (' + (folderCounts[f.id] || 0) + ')</option>';
        })
        .join('');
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
    els.sourceFilter.innerHTML =
      '<option value="all">출처: 전체</option>' +
      srcKeys
        .map(function (k) {
          var s = SRC.sourceByKey(k);
          var optLabel = s.icon && s.icon !== s.label ? s.icon + ' ' + s.label : s.label;
          return '<option value="' + esc(k) + '">' + esc(optLabel) + ' (' + srcCounts[k] + ')</option>';
        })
        .join('');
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
    els.tagsRow.innerHTML = tagList
      .map(function (t) {
        return (
          '<button type="button" class="chip-btn tag-chip" data-tag="' + esc(t) + '" aria-pressed="' + (state.tag === t ? 'true' : 'false') + '">#' +
          esc(t) + ' <span class="chip-n">' + tagCounts[t] + '</span></button>'
        );
      })
      .join('');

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
      els.list.innerHTML = '';
      els.empty.hidden = false;
      els.empty.innerHTML = emptyHTML(activeLinks.length, counts);
    } else {
      els.empty.hidden = true;
      els.empty.innerHTML = '';
      els.list.innerHTML = items.map(cardHTML).join('');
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

    // 상단 버튼
    els.btnTheme.addEventListener('click', toggleTheme);
    els.btnSettings.addEventListener('click', function () {
      showSheet('settings');
    });

    // FAB
    els.fab.addEventListener('click', function () {
      openAddSheet({});
    });

    // 시트 내부 위임(설정의 폴더 삭제 버튼 등 — 시트가 다시 그려져도 한 번만 연결)
    els.sheetBody.addEventListener('click', function (e) {
      var delBtn = e.target.closest('[data-del-folder]');
      if (delBtn && sheetMode === 'settings') {
        handleFolderDelete(delBtn.getAttribute('data-del-folder'));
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
    if (act === 'open') return; // <a target=_blank> 기본 동작

    e.preventDefault();

    if (act === 'copy') {
      var ok = await copyText(link.url);
      toast(ok ? 'URL을 복사했습니다' : '복사에 실패했습니다. 주소를 길게 눌러 복사해 주세요.');
      return;
    }

    if (act === 'promote') {
      link.kind = 'bookmark';
      await touch(link);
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
      await touch(link);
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

  function handleLaunchParams() {
    var p = new URLSearchParams(location.search);
    var hasAdd = p.has('add');
    var rawUrl = p.get('add');
    var urlParam = p.get('url');
    var textParam = p.get('text') || '';
    var title = (p.get('title') || '').trim();
    var note = (p.get('note') || '').trim();
    var fromShare = false;

    if ((rawUrl == null || !rawUrl.trim()) && urlParam) {
      rawUrl = urlParam;
      fromShare = true;
    }
    if ((rawUrl == null || !rawUrl.trim()) && textParam) {
      var m = textParam.match(/https?:\/\/[^\s]+/i);
      if (m) {
        rawUrl = m[0];
        fromShare = true;
        if (!title && textParam.trim() !== m[0]) title = textParam.replace(m[0], '').trim();
      }
    }
    if (!hasAdd && !fromShare) return;
    if (rawUrl == null) return;

    var prefillUrl = extractUrlFromText(rawUrl);
    if (/^https?:\/\//i.test(title)) title = '';
    var kind = p.get('kind') === 'bookmark' ? 'bookmark' : 'temp';

    try {
      history.replaceState(null, '', location.pathname);
    } catch (e) {}

    showSheet('add', {
      prefill: { url: prefillUrl, title: title, note: note, kind: kind },
      fromShare: fromShare || hasAdd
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
      confirmBackdrop: $('#confirm-backdrop')
    };

    state.view = settings.view === 'list' ? 'list' : 'card';
    state.sort = ['pinned', 'new', 'old'].indexOf(settings.sort) !== -1 ? settings.sort : 'pinned';
    applyTheme();

    try {
      await DB.init();
      var loaded = await Promise.all([DB.getAllLinks(), DB.getAllFolders()]);
      state.links = loaded[0] || [];
      state.folders = loaded[1] || [];
    } catch (err) {
      if (window.console && console.error) console.error('[LinkBox] 데이터 불러오기 실패', err);
      state.links = [];
      state.folders = [];
    }

    // 첫 방문: 비어 있으면 더미 샘플 자동 적재
    try {
      var seeded = await DB.metaGet('seeded');
      var activeCount = state.links.filter(function (l) {
        return !l.deletedAt;
      }).length;
      if (!seeded && activeCount === 0) {
        await insertSamples({ silent: true });
      }
      if (!seeded) await DB.metaSet('seeded', true);
    } catch (err) {
      if (window.console && console.warn) console.warn('[LinkBox] 샘플 적재 중 문제', err);
    }

    bindGlobal();
    render();
    handleLaunchParams();
    registerSW();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
