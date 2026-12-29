/*
 * LinkBox 선택적 Supabase 무료 동기화 클라이언트 (v1.1)
 * - 외부 CDN/라이브러리 없이 Supabase Auth/REST HTTP API만 사용한다. (CSP script-src 'self' 준수)
 * - 비로그인 로컬 모드(IndexedDB)가 기본이며, 설정 UI에 본인 프로젝트 URL과 Publishable(Anon) 키를
 *   넣은 경우에만 동작한다. service_role/secret 키는 입력·저장하지 않는다.
 * - outbox 오프라인 큐 + 다중 탭 리더(Web Locks, BroadcastChannel 폴백)
 * - server_updated_at 기준 LWW(톰스톤 포함), version 낙관적 잠금 실패 시 pull→재병합→재시도
 * - 로그인 전 로컬(ownerTag='local') 데이터는 계정(ownerTag='user:<uid>')과 분리하고 병합 미리보기를 거친다.
 */
(function (global) {
  'use strict';

  var LS_CONFIG = 'linkbox.sync.config';
  var LS_SESSION = 'linkbox.sync.session';
  var LS_DEVICE = 'linkbox.deviceId';
  var REST_COLS = 'id,url,url_norm,title,memo,tags,bucket,deleted_at,client_updated_at,server_updated_at,version,device_id';
  var CLOUD_KEYS = ['url', 'url_norm', 'title', 'memo', 'tags', 'bucket', 'deleted_at', 'client_updated_at'];
  var PATCH_KEYS = ['url', 'url_norm', 'title', 'memo', 'tags', 'bucket', 'deleted_at'];
  var MAX_LOCAL_LINKS = 5000;
  var MAX_ITEM_ATTEMPTS = 5; // 단일 outbox 항목이 이 횟수만큼 실패하면 오류 보관소로 격리한다

  var state = {
    syncing: false,
    lastError: null,
    backoffUntil: 0,
    debounceTimer: null,
    refreshPromise: null,
    listeners: [],
    syncedListeners: [],
    tabId: null,
    bc: null,
    peers: {},
    heartbeat: null,
    autoLastAt: 0
  };

  function SyncError(code, message, extra) {
    this.name = 'SyncError';
    this.code = code;
    this.message = message;
    this.status = extra && extra.status;
    this.pgCode = extra && extra.code;
    this.body = extra && extra.body;
  }
  SyncError.prototype = Object.create(Error.prototype);
  SyncError.prototype.constructor = SyncError;

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function safeStorageGet(key) {
    try {
      return global.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }
  function safeStorageSet(key, val) {
    try {
      global.localStorage.setItem(key, val);
    } catch (e) {}
  }
  function safeStorageRemove(key) {
    try {
      global.localStorage.removeItem(key);
    } catch (e) {}
  }

  function getDeviceId() {
    var id = safeStorageGet(LS_DEVICE);
    if (id) return id;
    id = (global.LinkBoxDB && global.LinkBoxDB.uuid ? global.LinkBoxDB.uuid() : String(Date.now()) + '-' + Math.random().toString(36).slice(2, 10));
    safeStorageSet(LS_DEVICE, id);
    return id;
  }

  /* ------------------------------ 설정·세션 ------------------------------ */

  function emptyConfig() {
    return { url: '', key: '', configured: false };
  }

  function getConfig() {
    try {
      var raw = JSON.parse(safeStorageGet(LS_CONFIG) || 'null');
      if (!raw || !raw.url || !raw.key) return emptyConfig();
      return { url: String(raw.url), key: String(raw.key), configured: true };
    } catch (e) {
      return emptyConfig();
    }
  }

  function validateProjectUrl(input) {
    var s = String(input == null ? '' : input).trim().replace(/\/+$/, '');
    if (!s) throw new SyncError('BAD_URL', 'Supabase Project URL을 입력해 주세요.');
    var u;
    try {
      u = new URL(s);
    } catch (e) {
      throw new SyncError('BAD_URL', 'Project URL 형식이 올바르지 않아요. https://<project-ref>.supabase.co 형식으로 입력해 주세요.');
    }
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== '/')) {
      throw new SyncError('BAD_URL', 'Project URL은 https://<project-ref>.supabase.co 형식이어야 해요.');
    }
    if (!/^[a-z0-9][a-z0-9-]*\.supabase\.co$/i.test(u.hostname)) {
      throw new SyncError('BAD_URL', 'Project URL은 https://<project-ref>.supabase.co 형식이어야 해요.');
    }
    return 'https://' + u.hostname.toLowerCase();
  }

  function parseJwtPayload(token) {
    try {
      var parts = String(token || '').split('.');
      if (parts.length !== 3) return null;
      var b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      var json = typeof atob === 'function' ? atob(b64) : '';
      if (!json) return null;
      var bytes = new Uint8Array(json.length);
      for (var i = 0; i < json.length; i++) bytes[i] = json.charCodeAt(i);
      var text = typeof TextDecoder === 'function' ? new TextDecoder('utf-8').decode(bytes) : decodeURIComponent(escape(json));
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  function validatePublicKey(input) {
    var k = String(input == null ? '' : input).trim();
    if (!k) throw new SyncError('BAD_KEY', 'Publishable(Anon) 공개 키를 입력해 주세요.');
    if (/^sb_secret_/i.test(k)) {
      throw new SyncError('BAD_KEY', '비밀 키는 사용할 수 없어요. Publishable(Anon) 공개 키만 입력해 주세요.');
    }
    var payload = parseJwtPayload(k);
    if (payload && payload.role === 'service_role') {
      throw new SyncError('BAD_KEY', '이 키는 클라이언트에 넣을 수 없는 키예요. Publishable(Anon) 공개 키만 입력해 주세요.');
    }
    if (/^sb_publishable_/i.test(k)) return k;
    if (payload && payload.role === 'anon') return k;
    throw new SyncError('BAD_KEY', 'Publishable(Anon) 공개 키 형식이 아니에요. Supabase Settings → API의 공개 키를 복사해 주세요.');
  }

  function connect(url, key) {
    var cleanUrl = validateProjectUrl(url);
    var cleanKey = validatePublicKey(key);
    var old = getConfig();
    if (old.configured && old.url !== cleanUrl) clearSession();
    safeStorageSet(LS_CONFIG, JSON.stringify({ url: cleanUrl, key: cleanKey }));
    emit();
    return getConfig();
  }

  function disconnect() {
    clearSession();
    safeStorageRemove(LS_CONFIG);
    emit();
  }

  function loadSession() {
    var cfg = getConfig();
    if (!cfg.configured) return null;
    try {
      var raw = JSON.parse(safeStorageGet(LS_SESSION) || 'null');
      if (!raw || !raw.access_token || !raw.user || !raw.user.id) return null;
      if (raw.projectUrl !== cfg.url) return null;
      return raw;
    } catch (e) {
      return null;
    }
  }

  function saveSession(data) {
    var cfg = getConfig();
    if (!cfg.configured || !data || !data.access_token || !data.user) return null;
    var s = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || (data.session && data.session.refresh_token) || '',
      expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
      user: { id: data.user.id, email: data.user.email || '' },
      projectUrl: cfg.url
    };
    safeStorageSet(LS_SESSION, JSON.stringify(s));
    emit();
    return s;
  }

  function clearSession() {
    safeStorageRemove(LS_SESSION);
  }

  /* ------------------------------ HTTP 공통 ------------------------------ */

  async function parseResponse(res, context) {
    var text = '';
    try {
      text = await res.text();
    } catch (e) {
      text = '';
    }
    var data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (e) {
        data = text;
      }
    }
    if (!res.ok) {
      var code = data && typeof data === 'object' ? data.code : '';
      var msg = data && typeof data === 'object' ? data.message || data.msg || data.error_description || data.error : '';
      throw new SyncError('HTTP_' + res.status, msg || ('요청 실패 (' + res.status + ')'), {
        status: res.status,
        code: code,
        body: data
      });
    }
    return data;
  }

  async function authFetch(path, options) {
    var cfg = getConfig();
    if (!cfg.configured) throw new SyncError('NO_CONFIG', 'Supabase 연결 설정이 없어요.');
    options = options || {};
    var headers = Object.assign(
      { apikey: cfg.key, Authorization: 'Bearer ' + cfg.key, 'Content-Type': 'application/json' },
      options.headers || {}
    );
    var res;
    try {
      res = await global.fetch(cfg.url + path, {
        method: options.method || 'GET',
        headers: headers,
        body: options.body
      });
    } catch (e) {
      throw new SyncError('NETWORK', '네트워크에 연결되지 않았어요.');
    }
    return parseResponse(res);
  }

  async function refreshSession(force) {
    var s = loadSession();
    if (!s) return null;
    if (!force && s.expiresAt && s.expiresAt - 60000 > Date.now()) return s;
    if (state.refreshPromise) return state.refreshPromise;
    state.refreshPromise = (async function () {
      try {
        var cfg = getConfig();
        var res = await global.fetch(cfg.url + '/auth/v1/token?grant_type=refresh_token', {
          method: 'POST',
          headers: { apikey: cfg.key, Authorization: 'Bearer ' + cfg.key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: s.refresh_token })
        });
        var data = await parseResponse(res);
        if (!data || !data.access_token) throw new SyncError('AUTH_REQUIRED', '로그인이 만료됐어요. 다시 로그인해 주세요.');
        return saveSession(data);
      } catch (e) {
        clearSession();
        if (e instanceof SyncError) throw e;
        throw new SyncError('AUTH_REQUIRED', '로그인이 만료됐어요. 다시 로그인해 주세요.');
      } finally {
        state.refreshPromise = null;
      }
    })();
    return state.refreshPromise;
  }

  async function getValidSession() {
    var s = loadSession();
    if (!s) return null;
    if (s.expiresAt && s.expiresAt - 60000 > Date.now()) return s;
    try {
      return await refreshSession(true);
    } catch (e) {
      return null;
    }
  }

  async function restFetch(method, path, body, prefer, extraHeaders, retried) {
    var cfg = getConfig();
    if (!cfg.configured) throw new SyncError('NO_CONFIG', 'Supabase 연결 설정이 없어요.');
    var session = await getValidSession();
    if (!session) throw new SyncError('AUTH_REQUIRED', '이메일 인증으로 로그인해 주세요.');
    var headers = {
      apikey: cfg.key,
      Authorization: 'Bearer ' + session.access_token,
      'Content-Type': 'application/json'
    };
    if (prefer) headers.Prefer = prefer;
    if (extraHeaders) Object.assign(headers, extraHeaders);
    var opts = { method: method, headers: headers };
    if (body !== undefined && body !== null) opts.body = JSON.stringify(body);
    var res;
    try {
      res = await global.fetch(cfg.url + '/rest/v1/' + path, opts);
    } catch (e) {
      throw new SyncError('NETWORK', '네트워크에 연결되지 않았어요.');
    }
    if (res.status === 401 && !retried) {
      try {
        await refreshSession(true);
      } catch (e) {
        throw new SyncError('AUTH_REQUIRED', '로그인이 만료됐어요. 다시 로그인해 주세요.');
      }
      return restFetch(method, path, body, prefer, extraHeaders, true);
    }
    return parseResponse(res);
  }

  /* ------------------------------ 인증(Auth) ------------------------------ */

  async function sendOtp(email, opts) {
    var cfg = getConfig();
    if (!cfg.configured) throw new SyncError('NO_CONFIG', '먼저 Supabase 연결 설정을 저장해 주세요.');
    var mail = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new SyncError('BAD_EMAIL', '올바른 이메일 주소를 입력해 주세요.');
    var body = { email: mail, create_user: true };
    // supabase-js와 동일하게 redirect_to는 /otp의 쿼리 파라미터로 보낸다(매직링크용).
    var path = '/auth/v1/otp';
    if (opts && opts.redirectTo) path += '?redirect_to=' + encodeURIComponent(opts.redirectTo);
    var data = await authFetch(path, { method: 'POST', body: JSON.stringify(body) });
    return { ok: true, email: mail, data: data || null };
  }

  async function verifyOtp(email, token) {
    var cfg = getConfig();
    if (!cfg.configured) throw new SyncError('NO_CONFIG', '먼저 Supabase 연결 설정을 저장해 주세요.');
    var mail = String(email || '').trim().toLowerCase();
    var code = String(token || '').replace(/\s+/g, '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new SyncError('BAD_EMAIL', '올바른 이메일 주소를 입력해 주세요.');
    if (!/^\d{6,10}$/.test(code)) throw new SyncError('BAD_OTP', '메일로 받은 6자리 인증 코드를 입력해 주세요.');
    var data = await authFetch('/auth/v1/verify', {
      method: 'POST',
      body: JSON.stringify({ type: 'email', email: mail, token: code })
    });
    if (!data || !data.access_token) throw new SyncError('BAD_OTP', '인증 코드를 확인할 수 없어요. 다시 시도해 주세요.');
    var session = saveSession(data);
    return session;
  }

  // JWT iss 클레임이 설정한 프로젝트 URL(Supabase는 https://<ref>.supabase.co/auth/v1)과 같은지 가벼운 방어.
  function jwtIssuerMatches(iss, projectUrl) {
    if (!iss || !projectUrl) return false;
    var expected = String(projectUrl).replace(/\/+$/, '') + '/auth/v1';
    return String(iss).replace(/\/+$/, '') === expected;
  }

  // 참고: 현재 매직링크는 Supabase implicit 흐름(#access_token=...)을 읽는다.
  //   토큰이 URL 해시·브라우저 기록에 남지 않도록 향후 Supabase PKCE 흐름(/auth/v1/token?grant_type=pkce + code_challenge)으로의 전환을 권장한다.
  function handleAuthRedirect() {
    if (typeof global.location === 'undefined') return null;
    var hash = String(global.location.hash || '');
    if (!hash || hash.length < 2) return null;
    var p = new URLSearchParams(hash.slice(1));
    var access = p.get('access_token');
    var refresh = p.get('refresh_token');
    var err = p.get('error_description') || p.get('error');
    if (!access && !err) return null;
    try {
      if (global.history && global.history.replaceState) {
        global.history.replaceState(null, '', global.location.pathname + global.location.search);
      }
    } catch (e) {}
    if (err) {
      emit({ lastError: '매직링크 로그인에 실패했어요. 다시 시도해 주세요.' });
      return null;
    }
    var cfg = getConfig();
    if (!cfg.configured) return null;
    var expires = Number(p.get('expires_in')) || 3600;
    var profile = null;
    try {
      var jwt = parseJwtPayload(access);
      if (jwt && jwt.sub) {
        // 발급처(iss)가 설정한 프로젝트가 아니면 토큰을 받아들이지 않는다.
        if (!jwt.iss || !jwtIssuerMatches(jwt.iss, cfg.url)) {
          emit({ lastError: '로그인 토큰이 이 프로젝트에서 발급되지 않았어요. 다시 로그인해 주세요.' });
          return null;
        }
        profile = { id: jwt.sub, email: jwt.email || '' };
      }
    } catch (e) {}
    if (!profile) return null;
    var session = saveSession({
      access_token: access,
      refresh_token: refresh,
      expires_in: expires,
      user: profile
    });
    return session;
  }

  async function signOut() {
    var cfg = getConfig();
    var s = loadSession();
    if (cfg.configured && s && s.access_token) {
      try {
        await global.fetch(cfg.url + '/auth/v1/logout', {
          method: 'POST',
          headers: { apikey: cfg.key, Authorization: 'Bearer ' + s.access_token }
        });
      } catch (e) {
        /* 네트워크가 없어도 로컬 세션은 지운다 */
      }
    }
    clearSession();
    emit();
    return true;
  }

  /* ------------------------------ 레코드 변환 ------------------------------ */

  function cleanUrlOrFallback(u) {
    var URLX = global.LinkBoxUrl;
    if (URLX && URLX.cleanUrl) return URLX.cleanUrl(u) || String(u || '');
    return String(u || '');
  }

  function normUrlOrFallback(u) {
    var URLX = global.LinkBoxUrl;
    if (URLX && URLX.normalizeUrl) return URLX.normalizeUrl(u) || '';
    try {
      return new URL(u).href;
    } catch (e) {
      return '';
    }
  }

  function hostOfUrl(u) {
    var URLX = global.LinkBoxUrl;
    if (URLX && URLX.hostOf) return URLX.hostOf(u) || '';
    try {
      return new URL(u).hostname.toLowerCase().replace(/^www\./, '');
    } catch (e) {
      return '';
    }
  }

  function sourceOfUrl(u) {
    if (global.LinkBoxSources && global.LinkBoxSources.detectSource) return global.LinkBoxSources.detectSource(u).key;
    return 'web';
  }

  function cloudFieldsFromLink(link) {
    link = link || {};
    var url = cleanUrlOrFallback(link.url);
    var urlNorm = link.urlNorm || normUrlOrFallback(link.url) || url;
    return {
      url: url,
      url_norm: urlNorm,
      title: String(link.title || '').slice(0, 200),
      memo: String(link.note != null ? link.note : link.memo != null ? link.memo : '').slice(0, 2000),
      tags: Array.isArray(link.tags) ? link.tags.slice(0, 15) : [],
      bucket: link.kind === 'bookmark' || link.bucket === 'bookmark' ? 'bookmark' : 'temp',
      deleted_at: link.deletedAt || link.deleted_at || null,
      client_updated_at: link.updatedAt || link.client_updated_at || new Date().toISOString()
    };
  }

  function cloudFieldsFromRow(row) {
    return {
      url: row.url,
      url_norm: row.url_norm || normUrlOrFallback(row.url) || row.url,
      title: row.title || '',
      memo: row.memo || '',
      tags: Array.isArray(row.tags) ? row.tags.slice() : [],
      bucket: row.bucket === 'bookmark' ? 'bookmark' : 'temp',
      deleted_at: row.deleted_at || null,
      client_updated_at: row.client_updated_at || row.server_updated_at || null
    };
  }

  function localFromCloud(row, ownerTag, existing) {
    var base = existing
      ? Object.assign({}, existing)
      : {
          id: row.id,
          url: '',
          urlNorm: '',
          title: '',
          note: '',
          kind: 'temp',
          read: false,
          pinned: false,
          folderId: null,
          tags: [],
          source: 'web',
          createdAt: row.client_updated_at || row.server_updated_at || new Date().toISOString(),
          updatedAt: row.client_updated_at || row.server_updated_at || new Date().toISOString(),
          deletedAt: null,
          syncState: 'synced',
          ownerTag: ownerTag
        };
    base.id = row.id;
    base.url = cleanUrlOrFallback(row.url);
    base.urlNorm = row.url_norm || normUrlOrFallback(base.url) || base.url;
    base.title = row.title || '';
    base.note = row.memo || '';
    base.tags = Array.isArray(row.tags) ? row.tags.slice() : [];
    base.kind = row.bucket === 'bookmark' ? 'bookmark' : 'temp';
    base.deletedAt = row.deleted_at || null;
    base.updatedAt = row.client_updated_at || row.server_updated_at || base.updatedAt || new Date().toISOString();
    base.source = sourceOfUrl(base.url);
    base.serverUpdatedAt = row.server_updated_at || base.serverUpdatedAt || null;
    base.version = row.version != null ? row.version : base.version != null ? base.version : null;
    base.deviceId = row.device_id || base.deviceId || null;
    base.ownerTag = ownerTag;
    base.syncState = 'synced';
    return base;
  }

  function applyCloudKeyToLocal(link, key, value) {
    if (key === 'url') link.url = cleanUrlOrFallback(value);
    else if (key === 'url_norm') link.urlNorm = value || normUrlOrFallback(link.url) || '';
    else if (key === 'title') link.title = value || '';
    else if (key === 'memo') link.note = value || '';
    else if (key === 'tags') link.tags = Array.isArray(value) ? value.slice() : [];
    else if (key === 'bucket') link.kind = value === 'bookmark' ? 'bookmark' : 'temp';
    else if (key === 'deleted_at') link.deletedAt = value || null;
    else if (key === 'client_updated_at') link.updatedAt = value || link.updatedAt;
  }

  function rowSnapshot(row) {
    return {
      url: row.url,
      url_norm: row.url_norm,
      title: row.title,
      memo: row.memo,
      tags: Array.isArray(row.tags) ? row.tags.slice() : [],
      bucket: row.bucket,
      deleted_at: row.deleted_at || null,
      client_updated_at: row.client_updated_at || null,
      server_updated_at: row.server_updated_at || null,
      version: row.version != null ? row.version : null,
      device_id: row.device_id || null
    };
  }

  function linkSnapshot(link) {
    var f = cloudFieldsFromLink(link);
    return {
      url: f.url,
      url_norm: f.url_norm,
      title: f.title,
      memo: f.memo,
      tags: f.tags.slice(),
      bucket: f.bucket,
      deleted_at: f.deleted_at,
      client_updated_at: f.client_updated_at,
      server_updated_at: link.serverUpdatedAt || null,
      version: link.version != null ? link.version : null,
      device_id: link.deviceId || null
    };
  }

  function sameValue(a, b) {
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    }
    return (a == null ? null : a) === (b == null ? null : b);
  }

  function timestampMs(v) {
    if (!v) return 0;
    var t = Date.parse(v);
    return isNaN(t) ? 0 : t;
  }

  // server_updated_at 기준 LWW. 동률이면 device_id 사전순(큰 쪽), 그래도 같으면 id 사전순.
  function lwwRemoteWins(local, row) {
    if (!local) return true;
    if (!local.serverUpdatedAt) return true;
    var lt = timestampMs(local.serverUpdatedAt);
    var rt = timestampMs(row.server_updated_at);
    if (rt !== lt) return rt > lt;
    var ld = String(local.deviceId || '');
    var rd = String(row.device_id || '');
    if (rd !== ld) return rd > ld;
    return String(row.id || '') > String(local.id || '');
  }

  /* ------------------------------ 충돌 기록 ------------------------------ */

  function generateId() {
    if (global.LinkBoxDB && global.LinkBoxDB.uuid) return global.LinkBoxDB.uuid();
    if (global.crypto && typeof global.crypto.randomUUID === 'function') return global.crypto.randomUUID();
    return 'c-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  }

  async function pruneConflicts(ownerTag) {
    var DB = global.LinkBoxDB;
    var all = await DB.getAllStore('conflicts');
    var mine = all.filter(function (c) {
      return !ownerTag || c.ownerTag === ownerTag;
    });
    var cutoff = Date.now() - 7 * 86400000;
    var expired = mine.filter(function (c) {
      return timestampMs(c.createdAt) < cutoff;
    });
    if (expired.length) await DB.removeManyStore('conflicts', expired.map(function (c) { return c.id; }));
    var keep = mine
      .filter(function (c) {
        return timestampMs(c.createdAt) >= cutoff;
      })
      .sort(function (a, b) {
        return timestampMs(b.createdAt) - timestampMs(a.createdAt);
      });
    if (keep.length > 50) {
      await DB.removeManyStore('conflicts', keep.slice(50).map(function (c) {
        return c.id;
      }));
    }
  }

  async function saveConflict(conflict) {
    var DB = global.LinkBoxDB;
    try {
      var rec = {
        id: generateId(),
        ownerTag: conflict.ownerTag || 'local',
        kind: conflict.kind || 'conflict',
        linkId: conflict.linkId,
        title: conflict.title || '',
        before: conflict.before || null,
        after: conflict.after || null,
        error: conflict.error || null,
        createdAt: conflict.createdAt || new Date().toISOString()
      };
      await DB.putStore('conflicts', rec);
      await pruneConflicts(rec.ownerTag);
      return rec;
    } catch (e) {
      // IndexedDB 저장 공간 부족 등에는 조용히 건너뛰고 동기화는 계속한다.
      return null;
    }
  }

  async function listConflicts(ownerTag) {
    var DB = global.LinkBoxDB;
    if (!DB) return [];
    var all = await DB.getAllStore('conflicts');
    return all
      .filter(function (c) {
        return (c.ownerTag || 'local') === (ownerTag || 'local');
      })
      .sort(function (a, b) {
        return timestampMs(b.createdAt) - timestampMs(a.createdAt);
      });
  }

  async function revertConflict(conflictId) {
    var DB = global.LinkBoxDB;
    var c = await DB.getStore('conflicts', conflictId);
    if (!c) throw new SyncError('NOT_FOUND', '충돌 기록을 찾을 수 없어요.');
    if (c.kind === 'sync_error' || !c.before) throw new SyncError('NOT_FOUND', '되돌릴 수 있는 충돌 기록이 아니에요.');
    var link = await DB.getStore('links', c.linkId);
    if (!link) throw new SyncError('NOT_FOUND', '되돌릴 링크를 찾을 수 없어요.');
    var before = c.before || {};
    var oldFields = cloudFieldsFromLink(link);
    CLOUD_KEYS.forEach(function (k) {
      if (Object.prototype.hasOwnProperty.call(before, k)) applyCloudKeyToLocal(link, k, before[k]);
    });
    link.tags = Array.isArray(link.tags) ? link.tags : [];
    link.source = sourceOfUrl(link.url);
    link.ownerTag = link.ownerTag || c.ownerTag || 'local';
    var newFields = cloudFieldsFromLink(link);
    var patch = {};
    PATCH_KEYS.forEach(function (k) {
      if (!sameValue(oldFields[k], newFields[k])) patch[k] = newFields[k];
    });
    await DB.removeStore('conflicts', conflictId);
    await commitLinkPatch(link, patch, { isInsert: !link.version && !link.serverUpdatedAt });
    return link;
  }

  /* ------------------------------ outbox 큐 ------------------------------ */

  async function getActiveOwnerTag() {
    var DB = global.LinkBoxDB;
    var v = await DB.syncMetaGet('activeOwnerTag');
    return v || 'local';
  }

  async function setActiveOwnerTag(tag) {
    await global.LinkBoxDB.syncMetaSet('activeOwnerTag', tag || 'local');
    emit();
  }

  async function commitLinkPatch(link, patch, opts) {
    opts = opts || {};
    var DB = global.LinkBoxDB;
    var owner = await getActiveOwnerTag();
    link.ownerTag = owner;
    link.syncState = 'local';
    var isInsert = !!opts.isInsert || (link.version == null && !link.serverUpdatedAt);
    var outPatch = null;
    if (isInsert) {
      outPatch = Object.assign({}, cloudFieldsFromLink(link), patch || {}, { __insert: true });
    } else if (patch && Object.keys(patch).length) {
      outPatch = Object.assign({}, patch);
    }
    if (owner !== 'local' && outPatch) {
      var entry = {
        entity: 'link',
        entityId: link.id,
        id: link.id,
        ownerTag: owner,
        patch: outPatch,
        isInsert: isInsert,
        createdAt: new Date().toISOString(),
        attempts: 0
      };
      await DB.putStoreWithOutbox('links', link, entry);
      scheduleSync(3000);
    } else {
      await DB.putLink(link);
    }
    return link;
  }

  // 이미 bulkPutLinks 등으로 저장한 뒤 outbox만 추가할 때 사용한다.
  async function enqueueLinkWrite(link, patch, opts) {
    opts = opts || {};
    var DB = global.LinkBoxDB;
    var owner = link.ownerTag || (await getActiveOwnerTag());
    if (owner === 'local') return null;
    var isInsert = !!opts.isInsert || (link.version == null && !link.serverUpdatedAt);
    var outPatch = null;
    if (isInsert) outPatch = Object.assign({}, cloudFieldsFromLink(link), patch || {}, { __insert: true });
    else if (patch && Object.keys(patch).length) outPatch = Object.assign({}, patch);
    if (!outPatch) return null;
    var entry = {
      entity: 'link',
      entityId: link.id,
      id: link.id,
      ownerTag: owner,
      patch: outPatch,
      isInsert: isInsert,
      createdAt: new Date().toISOString(),
      attempts: 0
    };
    try {
      await DB.addStore('outbox', entry);
      scheduleSync(3000);
      return entry;
    } catch (e) {
      return null;
    }
  }

  async function enqueueTagEvent(ev) {
    var DB = global.LinkBoxDB;
    if (!DB || !ev) return null;
    try {
      var owner = ev.ownerTag || (await getActiveOwnerTag());
      if (owner === 'local') return null;
      var all = await DB.getAllStore('outbox');
      var exists = all.some(function (o) {
        return o.entity === 'tag_event' && o.id === ev.id && o.ownerTag === owner;
      });
      if (exists) return null;
      var entry = {
        entity: 'tag_event',
        entityId: ev.id,
        id: ev.id,
        ownerTag: owner,
        patch: Object.assign({}, ev, { ownerTag: owner }),
        createdAt: new Date().toISOString(),
        attempts: 0
      };
      await DB.addStore('outbox', entry);
      scheduleSync(3000);
      return entry;
    } catch (e) {
      return null;
    }
  }

  async function moveOutboxLinkId(oldId, newId, ownerTag) {
    var DB = global.LinkBoxDB;
    var all = await DB.getAllStore('outbox');
    var changed = [];
    all.forEach(function (o) {
      if (o.entity === 'link' && o.ownerTag === ownerTag && o.id === oldId) {
        o.id = newId;
        o.entityId = newId;
        changed.push(o);
      }
    });
    if (changed.length) await DB.bulkPutStore('outbox', changed);
  }

  /* ------------------------------ REST 행 동작 ------------------------------ */

  async function fetchLinkRow(uid, id) {
    var rows = await restFetch(
      'GET',
      'links?id=eq.' + encodeURIComponent(id) + '&owner_id=eq.' + encodeURIComponent(uid) + '&select=' + REST_COLS + '&limit=1'
    );
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  }

  async function insertLinkRow(uid, link) {
    var fields = cloudFieldsFromLink(link);
    var row = {
      id: link.id,
      owner_id: uid,
      url: fields.url,
      url_norm: fields.url_norm,
      title: fields.title,
      memo: fields.memo,
      tags: fields.tags,
      bucket: fields.bucket,
      client_updated_at: fields.client_updated_at,
      deleted_at: fields.deleted_at,
      device_id: link.deviceId || getDeviceId()
    };
    var res = await restFetch('POST', 'links', row, 'return=representation');
    if (Array.isArray(res) && res.length) return res[0];
    if (res && res.id) return res;
    throw new SyncError('BAD_RESPONSE', 'Supabase 저장 응답을 읽지 못했어요.');
  }

  async function patchLinkRow(uid, id, expectedVersion, patch) {
    var body = {};
    PATCH_KEYS.forEach(function (k) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) body[k] = patch[k];
    });
    body.client_updated_at = patch.client_updated_at || new Date().toISOString();
    body.device_id = getDeviceId();
    var path =
      'links?id=eq.' + encodeURIComponent(id) +
      '&owner_id=eq.' + encodeURIComponent(uid) +
      '&version=eq.' + encodeURIComponent(expectedVersion) +
      '&select=' + REST_COLS;
    var res = await restFetch('PATCH', path, body, 'return=representation');
    return Array.isArray(res) ? res : res ? [res] : [];
  }

  function tagEventRow(uid, ev, entry, linkId) {
    // created_at은 보내지 않는다 — 서버 default/트리거(clock_timestamp())가 시각을 정한다.
    return {
      id: ev.id || entry.id,
      owner_id: uid,
      link_id: linkId || null,
      tag: ev.tag,
      action: ev.action
    };
  }

  async function pushTagEvent(uid, entry) {
    var ev = entry.patch || entry;
    var linkId = ev.linkId || null;
    try {
      await restFetch('POST', 'tag_events', tagEventRow(uid, ev, entry, linkId), 'return=minimal');
    } catch (err) {
      // 23503(FK 위반: 링크가 아직 서버에 없거나 삭제됨)이면 link_id를 비우고 1회만 재시도한다.
      // 그래도 실패하면 위로 던져 flushOutbox가 CHECK/영구 오류와 동일하게 격리한다.
      // (409는 FK 23503과 UNIQUE 23505 둘 다 409로 오므로 코드로 구분한다.)
      if (err.pgCode === '23503') {
        if (linkId) {
          try {
            await restFetch('POST', 'tag_events', tagEventRow(uid, ev, entry, null), 'return=minimal');
            return;
          } catch (err2) {
            if (err2.status === 409 || err2.pgCode === '23505') return;
            throw err2;
          }
        }
        throw err;
      }
      // 이미 올라간 이벤트(재시도 중복)는 성공으로 본다.
      if (err.status === 409 || err.pgCode === '23505') return;
      throw err;
    }
  }

  async function applyServerRowToLocal(row, ownerTag) {
    var DB = global.LinkBoxDB;
    var local = await DB.getStore('links', row.id);
    if (!local) {
      var created = localFromCloud(row, ownerTag, null);
      await DB.putLink(created);
      return created;
    }
    var outbox = (await DB.getAllStore('outbox')).filter(function (o) {
      return o.entity === 'link' && o.id === row.id && o.ownerTag === ownerTag;
    });
    if (outbox.length) {
      // 로컬에 아직 안 올라간 변경이 있다면 서버 행을 바탕으로 재병합하고, 변경한 필드만 로컬 의도로 덮는다.
      outbox.sort(function (a, b) {
        return (a.seq || 0) - (b.seq || 0);
      });
      var patchKeys = {};
      outbox.forEach(function (o) {
        Object.keys(o.patch || {}).forEach(function (k) {
          if (k !== '__insert') patchKeys[k] = true;
        });
      });
      var merged = localFromCloud(row, ownerTag, local);
      var localCloud = cloudFieldsFromLink(local);
      Object.keys(patchKeys).forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(localCloud, k)) applyCloudKeyToLocal(merged, k, localCloud[k]);
      });
      merged.version = row.version;
      merged.serverUpdatedAt = row.server_updated_at;
      merged.deviceId = row.device_id || merged.deviceId;
      merged.ownerTag = ownerTag;
      merged.syncState = 'local';
      var changedOnServer = PATCH_KEYS.some(function (k) {
        return patchKeys[k] && !sameValue(cloudFieldsFromRow(row)[k], cloudFieldsFromLink(local)[k]);
      });
      if (changedOnServer || (local.version != null && local.version !== row.version)) {
        await saveConflict({
          ownerTag: ownerTag,
          linkId: row.id,
          before: rowSnapshot(row),
          after: linkSnapshot(merged)
        });
      }
      await DB.putLink(merged);
      return merged;
    }
    if (lwwRemoteWins(local, row)) {
      var applied = localFromCloud(row, ownerTag, local);
      await DB.putLink(applied);
      return applied;
    }
    return local;
  }

  // (시각, id) 복합 커서 — 같은 server_updated_at/created_at이 페이지 경계(50·100건)에 걸려도 행이 빠지지 않는다.
  // sync_meta에는 JSON 문자열로 저장하고, 이전 버전의 단일 시각 문자열 커서도 하위호환으로 읽는다.
  function parseCursor(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw.ts ? { ts: raw.ts, id: raw.id || null } : null;
    var s = String(raw);
    if (!s) return null;
    if (s.charAt(0) === '{') {
      try {
        var o = JSON.parse(s);
        if (o && o.ts) return { ts: o.ts, id: o.id || null };
      } catch (e) {}
    }
    return { ts: s, id: null }; // v1.1 초기 단일 시각 커서
  }

  function serializeCursor(c) {
    return c && c.ts ? JSON.stringify({ ts: c.ts, id: c.id || null }) : '';
  }

  function cursorFromRow(row, tsField) {
    return row && row[tsField] ? { ts: row[tsField], id: row.id || null } : null;
  }

  // PostgREST 필터: ts가 더 크거나, 같은 ts면 id가 더 큰 행 (or=(ts.gt.T,and(ts.eq.T,id.gt.I)))
  function compositeCursorFilter(tsCol, cur) {
    if (!cur || !cur.ts) return '';
    if (!cur.id) return '&' + tsCol + '=gt.' + encodeURIComponent(cur.ts);
    var expr = '(' + tsCol + '.gt.' + cur.ts + ',and(' + tsCol + '.eq.' + cur.ts + ',id.gt.' + cur.id + '))';
    return '&or=' + encodeURIComponent(expr);
  }

  async function pull(uid, ownerTag) {
    var DB = global.LinkBoxDB;
    var cursorKey = 'cursor:' + ownerTag;
    var cur = parseCursor(await DB.syncMetaGet(cursorKey));
    var count = 0;
    for (var guard = 0; guard < 400; guard++) {
      var qs =
        'links?owner_id=eq.' + encodeURIComponent(uid) +
        '&select=' + REST_COLS +
        '&order=server_updated_at.asc,id.asc&limit=50' +
        compositeCursorFilter('server_updated_at', cur);
      var rows = await restFetch('GET', qs);
      if (!Array.isArray(rows) || !rows.length) break;
      for (var i = 0; i < rows.length; i++) {
        await applyServerRowToLocal(rows[i], ownerTag);
        count++;
      }
      cur = cursorFromRow(rows[rows.length - 1], 'server_updated_at');
      if (cur) await DB.syncMetaSet(cursorKey, serializeCursor(cur));
      if (rows.length < 50) break;
    }
    await pullTagEvents(uid, ownerTag);
    return count;
  }

  async function pullTagEvents(uid, ownerTag) {
    var DB = global.LinkBoxDB;
    var cursorKey = 'tagCursor:' + ownerTag;
    var cur = parseCursor(await DB.syncMetaGet(cursorKey));
    var links = await DB.getAllStore('links');
    var domainByLink = {};
    links.forEach(function (l) {
      domainByLink[l.id] = hostOfUrl(l.url);
    });
    for (var guard = 0; guard < 200; guard++) {
      var qs =
        'tag_events?owner_id=eq.' + encodeURIComponent(uid) +
        '&select=id,link_id,tag,action,created_at' +
        '&order=created_at.asc,id.asc&limit=100' +
        compositeCursorFilter('created_at', cur);
      var rows = await restFetch('GET', qs);
      if (!Array.isArray(rows) || !rows.length) break;
      var toPut = [];
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        var existing = await DB.getStore('tag_events', r.id);
        if (!existing) {
          toPut.push({
            id: r.id,
            ownerTag: ownerTag,
            linkId: r.link_id || null,
            tag: r.tag,
            action: r.action,
            domain: r.link_id ? domainByLink[r.link_id] || '' : '',
            createdAt: r.created_at
          });
        }
      }
      if (toPut.length) await DB.bulkPutStore('tag_events', toPut);
      cur = cursorFromRow(rows[rows.length - 1], 'created_at');
      if (cur) await DB.syncMetaSet(cursorKey, serializeCursor(cur));
      if (rows.length < 100) break;
    }
  }

  async function saveConflictForRemerge(ownerTag, linkId, serverRow, local, patch) {
    var before = rowSnapshot(serverRow);
    var after = {};
    CLOUD_KEYS.forEach(function (k) {
      after[k] = Object.prototype.hasOwnProperty.call(patch, k) ? patch[k] : before[k];
    });
    return saveConflict({ ownerTag: ownerTag, linkId: linkId, before: before, after: after });
  }

  async function flushLinkItem(uid, ownerTag, item) {
    var DB = global.LinkBoxDB;
    var local = await DB.getStore('links', item.id);
    if (!local) return;
    local.ownerTag = ownerTag;
    var wantsInsert = !!item.isInsert || local.version == null || !local.serverUpdatedAt;
    var patch = Object.assign({}, item.patch || {});
    delete patch.__insert;

    for (var attempt = 0; attempt < 3; attempt++) {
      local = (await DB.getStore('links', item.id)) || local;
      local.ownerTag = ownerTag;
      if (wantsInsert) {
        try {
          var inserted = await insertLinkRow(uid, local);
          var saved = localFromCloud(inserted, ownerTag, local);
          saved.ownerTag = ownerTag;
          saved.syncState = 'synced';
          await DB.putLink(saved);
          return;
        } catch (err) {
          if (err.status === 409 || err.pgCode === '23505') {
            var server = await fetchLinkRow(uid, item.id);
            if (!server) throw err;
            var localNorm = local.urlNorm || normUrlOrFallback(local.url) || '';
            if (server.url_norm === localNorm) {
              // 같은 링크가 이미 서버에 있다(응답 유실 재시도 등) → 서버 버전을 채택하고 로컬 값으로 UPDATE 재시도
              await saveConflictForRemerge(ownerTag, item.id, server, local, cloudFieldsFromLink(local));
              var intent = cloudFieldsFromLink(local);
              local.version = server.version;
              local.serverUpdatedAt = server.server_updated_at;
              local.deviceId = server.device_id || local.deviceId;
              patch = Object.assign({}, intent);
              wantsInsert = false;
              await DB.putLink(local);
              continue;
            }
            // 같은 id인데 다른 URL이면 로컬 링크에 새 id를 발급해 서버 행을 덮지 않는다.
            var oldId = local.id;
            var newId = generateId();
            await DB.removeLink(oldId);
            local.id = newId;
            local.ownerTag = ownerTag;
            local.syncState = 'local';
            await DB.putLink(local);
            await moveOutboxLinkId(oldId, newId, ownerTag);
            item.id = newId;
            wantsInsert = true;
            continue;
          }
          throw err;
        }
      } else {
        if (!Object.keys(patch).length) return;
        var resRows = await patchLinkRow(uid, local.id, local.version, patch);
        if (resRows && resRows.length === 1) {
          var saved2 = localFromCloud(resRows[0], ownerTag, local);
          saved2.ownerTag = ownerTag;
          saved2.syncState = 'synced';
          await DB.putLink(saved2);
          return;
        }
        // 낙관적 잠금 실패: 서버 행을 pull → 변경한 필드만 재병합 → 새 version으로 재시도
        var serverRow = await fetchLinkRow(uid, local.id);
        if (!serverRow) {
          wantsInsert = true;
          continue;
        }
        await saveConflictForRemerge(ownerTag, local.id, serverRow, local, patch);
        var rebased = localFromCloud(serverRow, ownerTag, local);
        var localCloud = cloudFieldsFromLink(local);
        Object.keys(patch).forEach(function (k) {
          if (Object.prototype.hasOwnProperty.call(localCloud, k)) applyCloudKeyToLocal(rebased, k, localCloud[k]);
        });
        rebased.version = serverRow.version;
        rebased.serverUpdatedAt = serverRow.server_updated_at;
        rebased.deviceId = serverRow.device_id || rebased.deviceId;
        rebased.ownerTag = ownerTag;
        rebased.syncState = 'local';
        await DB.putLink(rebased);
        local = rebased;
      }
    }
    throw new SyncError('CONFLICT_PENDING', '충돌 — 다시 시도해 주세요.');
  }

  function itemSeqs(item) {
    return Array.isArray(item.seqs) ? item.seqs : [];
  }

  // 재시도해도 해결되지 않는 영구 오류인지 판단한다.
  // 401/403/408/429·5xx·네트워크는 일시 오류로 보고 나머지 항목과 함께 백오프 후 재시도한다.
  function isPermanentSyncError(err) {
    if (!err) return false;
    if (err.code === 'NETWORK' || err.code === 'AUTH_REQUIRED' || err.code === 'NO_CONFIG' || err.code === 'MERGE_REQUIRED') return false;
    var st = Number(err.status) || 0;
    if (st === 401 || st === 403 || st === 408 || st === 429) return false;
    if (st >= 500) return false;
    if (st >= 400) return true; // 400·404·409·422 등 요청 자체가 거부됨
    var pg = String(err.pgCode || '');
    if (/^22/.test(pg)) return true; // 데이터 예외(길이 초과·형식 오류 등 22xxx)
    if (pg === '23502' || pg === '23503' || pg === '23505' || pg === '23514') return true; // NOT NULL·FK·UNIQUE·CHECK
    return false;
  }

  // 영구 오류 또는 5회 실패한 항목만 conflicts(오류 보관소)로 격리하고 outbox에서 제거한다.
  async function quarantineOutboxItem(ownerTag, item, err) {
    var DB = global.LinkBoxDB;
    var isLink = item.type === 'link';
    var linkId = isLink ? item.id : (item.entry && item.entry.patch && item.entry.patch.linkId) || (item.entry && item.entry.linkId) || null;
    var after = null;
    var title = '';
    if (isLink) {
      var local = await DB.getStore('links', item.id);
      if (local) {
        after = linkSnapshot(local);
        title = local.title || local.url || '';
      }
    } else if (item.entry) {
      after = Object.assign({}, item.entry.patch || {});
      title = after.tag ? '#' + after.tag : '태그 기록';
    }
    await saveConflict({
      ownerTag: ownerTag,
      kind: 'sync_error',
      linkId: linkId,
      title: title,
      before: null,
      after: after,
      error: {
        entity: item.type,
        entityId: isLink ? item.id : item.entry && item.entry.id,
        code: (err && (err.pgCode || err.code)) || '',
        status: (err && err.status) || null,
        message: (err && err.message) || '',
        attempts: item.attempts || 0
      }
    });
    await DB.removeManyStore('outbox', itemSeqs(item));
  }

  async function flushOutbox(uid, ownerTag) {
    var DB = global.LinkBoxDB;
    var all = (await DB.getAllStore('outbox'))
      .filter(function (o) {
        return o.ownerTag === ownerTag;
      })
      .sort(function (a, b) {
        return (a.seq || 0) - (b.seq || 0);
      });
    if (!all.length) return { processed: 0, quarantined: 0 };

    var linkMap = {};
    var items = [];
    all.forEach(function (o) {
      if (o.entity === 'link') {
        if (!linkMap[o.id]) {
          linkMap[o.id] = { type: 'link', id: o.id, seqs: [], entries: [], patch: {}, isInsert: false, minSeq: o.seq || 0 };
          items.push(linkMap[o.id]);
        }
        var w = linkMap[o.id];
        w.seqs.push(o.seq);
        w.entries.push(o);
        if (o.seq < w.minSeq) w.minSeq = o.seq;
        if (o.isInsert || (o.patch && o.patch.__insert)) w.isInsert = true;
        Object.keys(o.patch || {}).forEach(function (k) {
          if (k !== '__insert') w.patch[k] = o.patch[k];
        });
      } else {
        items.push({ type: 'tag_event', entry: o, entries: [o], seqs: [o.seq], minSeq: o.seq || 0 });
      }
    });
    items.sort(function (a, b) {
      return a.minSeq - b.minSeq;
    });

    var processed = 0;
    var quarantined = 0;
    for (var start = 0; start < items.length; start += 50) {
      var batch = items.slice(start, start + 50);
      for (var i = 0; i < batch.length; i++) {
        var item = batch[i];
        try {
          if (item.type === 'tag_event') {
            await pushTagEvent(uid, item.entry);
          } else {
            await flushLinkItem(uid, ownerTag, item);
          }
          // id 재발급으로 outbox 항목이 새 id로 옮겨졌더라도 seq는 그대로이므로 이 배치의 seq를 ack한다.
          await DB.removeManyStore('outbox', item.seqs);
          processed++;
        } catch (err) {
          // 실패한 항목의 attempts만 올린다(대기 중 다른 항목은 건드리지 않는다).
          var freshOut = await DB.getAllStore('outbox');
          var bySeq = {};
          freshOut.forEach(function (o) {
            bySeq[o.seq] = o;
          });
          var prevAttempts = 0;
          item.seqs.forEach(function (sq) {
            var row = bySeq[sq];
            if (row && (row.attempts || 0) > prevAttempts) prevAttempts = row.attempts || 0;
          });
          var nextAttempts = prevAttempts + 1;
          item.attempts = nextAttempts;
          if (isPermanentSyncError(err) || nextAttempts >= MAX_ITEM_ATTEMPTS) {
            // 해당 항목만 오류 보관소로 격리하고 outbox에서 제거해 뒤 항목이 계속 동기화되게 한다.
            await quarantineOutboxItem(ownerTag, item, err);
            quarantined++;
            continue;
          }
          var stamp = new Date().toISOString();
          var rowsToPut = [];
          item.seqs.forEach(function (sq) {
            var row = bySeq[sq];
            if (row) {
              row.attempts = nextAttempts;
              row.lastAttemptAt = stamp;
              rowsToPut.push(row);
            }
          });
          if (rowsToPut.length) await DB.bulkPutStore('outbox', rowsToPut);
          // 일시 오류는 이번 배치를 멈추고 백오프 후 다시 시도한다.
          throw err;
        }
      }
    }
    return { processed: processed, quarantined: quarantined };
  }

  /* ------------------------------ 동기화 본체 ------------------------------ */

  function emit(patch) {
    if (patch) {
      if (Object.prototype.hasOwnProperty.call(patch, 'lastError')) state.lastError = patch.lastError;
    }
    state.listeners.forEach(function (fn) {
      try {
        fn(state);
      } catch (e) {}
    });
  }

  function onStateChange(fn) {
    if (typeof fn === 'function') state.listeners.push(fn);
  }

  function onSynced(fn) {
    if (typeof fn === 'function') state.syncedListeners.push(fn);
  }

  function notifySynced(info) {
    state.syncedListeners.forEach(function (fn) {
      try {
        fn(info || {});
      } catch (e) {}
    });
  }

  function friendlyError(err) {
    if (!err) return '동기화 중 문제가 생겼어요.';
    if (err.code === 'NETWORK') return '네트워크에 연결되지 않았어요. 온라인이 되면 다시 시도합니다.';
    if (err.code === 'AUTH_REQUIRED' || err.status === 401) return '로그인이 필요하거나 만료됐어요. 다시 로그인해 주세요.';
    if (err.status === 403 || err.pgCode === '42501') return '권한이 없어요. RLS 정책과 Supabase SQL 적용을 확인해 주세요.';
    if (err.status === 404 || err.pgCode === 'PGRST205' || (err.body && String(err.body.message || '').indexOf('does not exist') !== -1)) {
      return 'Supabase 테이블을 찾을 수 없어요. SQL Editor에서 supabase/schema.sql을 실행했는지 확인해 주세요.';
    }
    return err.message || '동기화 중 문제가 생겼어요.';
  }

  async function handleSyncFailure(owner, err) {
    var DB = global.LinkBoxDB;
    var friendly = friendlyError(err);
    state.lastError = friendly;
    // attempts는 flushOutbox에서 실패한 항목에만 이미 올렸다. 여기서는 다시 올리지 않고 백오프만 정한다.
    var pending = (await DB.getAllStore('outbox')).filter(function (o) {
      return o.ownerTag === owner;
    });
    var maxAttempts = 0;
    for (var i = 0; i < pending.length; i++) {
      if ((pending[i].attempts || 0) > maxAttempts) maxAttempts = pending[i].attempts || 0;
    }
    var delay = Math.min(300000, 2000 * Math.pow(2, Math.max(0, maxAttempts - 1)));
    state.backoffUntil = Date.now() + delay;
    try {
      await DB.syncMetaSet('lastError:' + owner, friendly);
    } catch (e) {}
    if (pending.length) scheduleSync(delay);
    emit();
  }

  /* ------------------------------ 다중 탭 리더 ------------------------------ */

  function setupBroadcast() {
    if (state.bc) return;
    state.tabId = Math.random().toString(36).slice(2, 10);
    if (typeof BroadcastChannel === 'undefined') return;
    try {
      state.bc = new BroadcastChannel('linkbox-sync');
      state.bc.onmessage = function (ev) {
        var m = ev.data || {};
        if (m.type === 'alive' && m.tabId) {
          state.peers[m.tabId] = Date.now();
        } else if (m.type === 'synced') {
          notifySynced({ reason: 'broadcast', ownerTag: m.ownerTag });
        }
      };
      state.bc.postMessage({ type: 'alive', tabId: state.tabId });
      state.heartbeat = setInterval(function () {
        var now = Date.now();
        Object.keys(state.peers).forEach(function (id) {
          if (now - state.peers[id] > 15000) delete state.peers[id];
        });
        try {
          state.bc.postMessage({ type: 'alive', tabId: state.tabId });
        } catch (e) {}
      }, 5000);
    } catch (e) {
      state.bc = null;
    }
  }

  function fallbackLeader() {
    if (!state.tabId) return true;
    var now = Date.now();
    var others = Object.keys(state.peers).filter(function (id) {
      return id !== state.tabId && now - state.peers[id] <= 15000;
    });
    return others.every(function (id) {
      return state.tabId < id;
    });
  }

  function withSyncLock(fn) {
    if (global.navigator && global.navigator.locks && typeof global.navigator.locks.request === 'function') {
      return new Promise(function (resolve, reject) {
        global.navigator.locks
          .request('linkbox-sync', { mode: 'exclusive', ifAvailable: true }, async function (lock) {
            if (!lock) {
              resolve(false);
              return;
            }
            try {
              resolve(await fn());
            } catch (e) {
              reject(e);
            }
          })
          .catch(reject);
      });
    }
    if (!fallbackLeader()) return Promise.resolve(false);
    return Promise.resolve().then(fn);
  }

  function scheduleSync(delay) {
    var cfg = getConfig();
    if (!cfg.configured) return;
    if (!loadSession()) return;
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    var d = delay == null ? 3000 : delay;
    if (state.backoffUntil > Date.now()) d = Math.max(d, state.backoffUntil - Date.now());
    state.debounceTimer = setTimeout(function () {
      state.debounceTimer = null;
      syncNow({ reason: 'auto' }).catch(function () {});
    }, Math.max(0, d));
  }

  async function resetOutboxAttempts(owner) {
    var DB = global.LinkBoxDB;
    var all = (await DB.getAllStore('outbox')).filter(function (o) {
      return o.ownerTag === owner && (o.attempts || 0) > 0;
    });
    if (!all.length) return;
    all.forEach(function (o) {
      o.attempts = 0;
    });
    await DB.bulkPutStore('outbox', all);
  }

  async function syncNow(opts) {
    opts = opts || {};
    if (state.syncing) return { skipped: 'busy' };
    var cfg = getConfig();
    if (!cfg.configured) throw new SyncError('NO_CONFIG', 'Supabase 연결 설정이 없어요.');
    var session = await getValidSession();
    if (!session) throw new SyncError('AUTH_REQUIRED', '이메일 인증으로 로그인해 주세요.');
    var uid = session.user.id;
    var owner = await getActiveOwnerTag();
    if (owner !== 'user:' + uid) throw new SyncError('MERGE_REQUIRED', '로컬 링크 병합을 먼저 진행해 주세요.');
    if (global.navigator && global.navigator.onLine === false) {
      emit();
      return { skipped: 'offline' };
    }
    if (opts.manual) {
      await resetOutboxAttempts(owner);
      state.backoffUntil = 0;
    } else if (state.backoffUntil > Date.now()) {
      scheduleSync(state.backoffUntil - Date.now());
      return { skipped: 'backoff' };
    }

    return withSyncLock(async function () {
      state.syncing = true;
      emit();
      try {
        var flushedRes = await flushOutbox(uid, owner);
        var flushed = flushedRes.processed;
        var quarantined = flushedRes.quarantined;
        var pulled = await pull(uid, owner);
        var now = new Date().toISOString();
        await global.LinkBoxDB.syncMetaSet('lastSync:' + owner, now);
        await global.LinkBoxDB.syncMetaRemove('lastError:' + owner);
        state.lastError = null;
        state.backoffUntil = 0;
        if (state.bc) {
          try {
            state.bc.postMessage({ type: 'synced', ownerTag: owner });
          } catch (e) {}
        }
        notifySynced({ reason: opts.reason || 'sync', flushed: flushed, quarantined: quarantined, pulled: pulled });
        return { ok: true, flushed: flushed, quarantined: quarantined, pulled: pulled };
      } catch (err) {
        await handleSyncFailure(owner, err);
        throw err;
      } finally {
        state.syncing = false;
        emit();
      }
    });
  }

  async function ping() {
    var cfg = getConfig();
    if (!cfg.configured) return null;
    var session = await getValidSession();
    if (!session) return null;
    var uid = session.user.id;
    try {
      // links 테이블을 select 1행 조회해 DB 활동을 만든다(일시중지 100% 방지는 보장되지 않음).
      var rows = await restFetch(
        'GET',
        'links?owner_id=eq.' + encodeURIComponent(uid) + '&select=server_updated_at&order=server_updated_at.desc&limit=1'
      );
      return Array.isArray(rows) ? rows : [];
    } catch (e) {
      return null;
    }
  }

  async function autoTrigger(reason) {
    var cfg = getConfig();
    if (!cfg.configured) return { skipped: 'no-config' };
    var session = await getValidSession();
    if (!session) return { skipped: 'signed-out' };
    var now = Date.now();
    if (reason === 'focus' && now - state.autoLastAt < 60000) return { skipped: 'throttle' };
    state.autoLastAt = now;
    if (reason === 'open' || reason === 'focus' || reason === 'visible') {
      try {
        await ping();
      } catch (e) {}
    }
    try {
      return await syncNow({ reason: reason || 'auto' });
    } catch (e) {
      return { error: friendlyError(e) };
    }
  }

  /* ------------------------------ 로그인 병합 ------------------------------ */

  function normalizeTagsUnion(a, b) {
    var out = [];
    var seen = {};
    var norm = global.LinkBoxTags && global.LinkBoxTags.normalizeTag ? global.LinkBoxTags.normalizeTag : function (x) { return String(x || '').trim(); };
    (a || []).concat(b || []).forEach(function (t) {
      var n = norm(t);
      if (!n) return;
      var k = n.toLowerCase();
      if (seen[k]) return;
      seen[k] = true;
      out.push(n);
    });
    return out.slice(0, 15);
  }

  function maxIso(a, b) {
    var ta = timestampMs(a);
    var tb = timestampMs(b);
    if (!ta) return b || a || null;
    if (!tb) return a || b || null;
    return tb > ta ? b : a;
  }

  // 필드 병합 규칙: memo 더 긴 것, tags 합집합, bucket bookmark 우선, title 비어 있지 않은 더 긴 것,
  // 서버 행의 톰스톤은 유지. 로컬 톰스톤(deleted_at)은 서버의 살아있는 행을 덮지 않는다
  // — 서버에 같은 링크 행이 이미 있으면 로컬 삭제 기록은 무시하고 서버 행을 살린다.
  // (로컬 삭제 기록은 서버에 같은 행이 없어 새 행으로 올라갈 때만 그대로 반영된다.)
  function mergeCloudFields(baseRow, localFields) {
    var merged = Object.assign({}, baseRow);
    var baseMemo = String(baseRow.memo || '');
    var localMemo = String(localFields.memo || '');
    merged.memo = localMemo.length > baseMemo.length ? localMemo : baseMemo;
    merged.tags = normalizeTagsUnion(baseRow.tags || [], localFields.tags || []);
    merged.bucket = baseRow.bucket === 'bookmark' || localFields.bucket === 'bookmark' ? 'bookmark' : 'temp';
    var baseTitle = String(baseRow.title || '');
    var localTitle = String(localFields.title || '');
    merged.title = localTitle.length > baseTitle.length ? localTitle : baseTitle;
    merged.deleted_at = baseRow.deleted_at || null;
    merged.client_updated_at = maxIso(baseRow.client_updated_at, localFields.client_updated_at);
    if (!merged.url && localFields.url) merged.url = localFields.url;
    if (!merged.url_norm && localFields.url_norm) merged.url_norm = localFields.url_norm;
    return merged;
  }

  function localToCloudRow(local) {
    var f = cloudFieldsFromLink(local);
    return {
      id: local.id,
      url: f.url,
      url_norm: f.url_norm,
      title: f.title,
      memo: f.memo,
      tags: f.tags.slice(),
      bucket: f.bucket,
      deleted_at: f.deleted_at,
      client_updated_at: f.client_updated_at,
      server_updated_at: null,
      version: null,
      device_id: null
    };
  }

  function pickPatch(merged, base) {
    var patch = {};
    PATCH_KEYS.forEach(function (k) {
      if (!sameValue(merged[k], base[k])) patch[k] = merged[k];
    });
    if (Object.keys(patch).length) patch.client_updated_at = merged.client_updated_at || new Date().toISOString();
    return patch;
  }

  // 미리보기·실제 병합에서 공통으로 쓰는 순수 시뮬레이션.
  function simulateMerge(localLinks, serverRows) {
    var byId = {};
    var byUrl = {};
    var simRows = [];
    (serverRows || []).forEach(function (r) {
      var c = Object.assign({}, r, { _new: false });
      simRows.push(c);
      byId[c.id] = c;
      if (c.url_norm) byUrl[c.url_norm] = c;
    });
    var stats = { total: 0, merged: 0, upload: 0, reissued: 0, tombstones: 0, tombstonesIgnored: 0 };
    var steps = [];
    (localLinks || []).forEach(function (local) {
      stats.total++;
      var f = cloudFieldsFromLink(local);
      var norm = f.url_norm || normUrlOrFallback(f.url) || f.url;
      f.url_norm = norm;
      var localMeta = localToCloudRow(local);
      localMeta.url_norm = norm;
      if (f.deleted_at) stats.tombstones++;
      var sameId = byId[local.id];
      var target = null;
      var reissued = false;
      if (sameId && sameId.url_norm === norm) {
        target = sameId;
      } else if (sameId && sameId.url_norm !== norm) {
        reissued = true;
        stats.reissued++;
        target = byUrl[norm] || null;
        if (!target) {
          var placeholder = Object.assign({}, localMeta, { id: generateId(), _new: true });
          simRows.push(placeholder);
          byId[placeholder.id] = placeholder;
          byUrl[norm] = placeholder;
          target = placeholder;
          stats.upload++;
          steps.push({ action: 'insert', localId: local.id, targetId: placeholder.id, reissued: true });
          return;
        }
      } else {
        target = byUrl[norm] || null;
        if (!target) {
          var ph2 = Object.assign({}, localMeta, { _new: true });
          simRows.push(ph2);
          byId[ph2.id] = ph2;
          byUrl[norm] = ph2;
          stats.upload++;
          steps.push({ action: 'insert', localId: local.id, targetId: ph2.id, reissued: false });
          return;
        }
      }
      // 서버(또는 앞서 만든) 행이 이미 있으면 로컬 삭제 기록(톰스톤)은 무시하고 그 행을 살려 둔다.
      if (f.deleted_at) {
        stats.tombstonesIgnored++;
        steps.push({ action: 'tombstone-ignored', localId: local.id, targetId: target.id, reissued: reissued });
        return;
      }
      // 기존 행(또는 앞서 만든 새 행)에 필드 병합
      var merged = mergeCloudFields(target, f);
      if (target._new) {
        Object.assign(target, merged, { _new: true, id: target.id, url_norm: norm });
      } else {
        var patch = pickPatch(merged, target);
        if (Object.keys(patch).length) {
          Object.assign(target, patch);
          target.version = (target.version || 1) + 1;
        }
      }
      stats.merged++;
      steps.push({ action: 'merge', localId: local.id, targetId: target.id, reissued: reissued });
    });
    return { stats: stats, steps: steps };
  }

  function previewMerge(uid) {
    return (async function () {
      var DB = global.LinkBoxDB;
      var all = await DB.getAllStore('links');
      var locals = all.filter(function (l) {
        return (l.ownerTag || 'local') === 'local';
      });
      var serverRows = await fetchAllServerLinks(uid);
      return simulateMerge(locals, serverRows).stats;
    })();
  }

  async function fetchAllServerLinks(uid) {
    var out = [];
    var offset = 0;
    var limit = 50;
    for (var guard = 0; guard < 200; guard++) {
      var rows = await restFetch(
        'GET',
        'links?owner_id=eq.' + encodeURIComponent(uid) + '&select=' + REST_COLS + '&order=server_updated_at.asc,id.asc&limit=' + limit + '&offset=' + offset
      );
      if (!Array.isArray(rows) || !rows.length) break;
      out.push.apply(out, rows);
      if (rows.length < limit) break;
      offset += rows.length;
      if (out.length > 20000) break;
    }
    return out;
  }

  async function performMerge(uid, onProgress) {
    var DB = global.LinkBoxDB;
    var userTag = 'user:' + uid;
    var progress = typeof onProgress === 'function' ? onProgress : function () {};
    var locals = (await DB.getAllStore('links')).filter(function (l) {
      return (l.ownerTag || 'local') === 'local';
    });
    if (locals.length > MAX_LOCAL_LINKS) {
      throw new SyncError('LIMIT', '로컬 링크가 5,000건을 넘어 병합할 수 없어요. 5,000건 이하로 줄이거나 나눠서 저장해 주세요.');
    }
    await DB.syncMetaSet('mergeState', 'merging');
    emit();
    progress({ step: 'prepare', done: 0, total: locals.length });

    var serverRows = await fetchAllServerLinks(uid);
    var byId = {};
    var byUrl = {};
    serverRows.forEach(function (r) {
      byId[r.id] = r;
      if (r.url_norm) byUrl[r.url_norm] = r;
    });

    var mapping = {}; // old local id -> final server id
    var done = 0;
    var ignoredTombstones = 0;

    for (var i = 0; i < locals.length; i++) {
      var local = locals[i];
      var f = cloudFieldsFromLink(local);
      var norm = f.url_norm || normUrlOrFallback(f.url) || f.url;
      f.url_norm = norm;
      progress({ step: 'merge', done: done, total: locals.length, title: local.title || '' });

      var sameId = byId[local.id];
      var target = null;
      var reissued = false;
      if (sameId && sameId.url_norm === norm) {
        target = sameId;
      } else if (sameId && sameId.url_norm !== norm) {
        reissued = true;
        target = byUrl[norm] || null;
      } else {
        target = byUrl[norm] || null;
      }

      var finalRow = null;
      var ignoredTombstone = false;
      if (target) {
        if (f.deleted_at) {
          // 로컬 톰스톤은 서버의 살아있는 행을 삭제하지 않는다 — 로컬 삭제 기록을 무시하고 서버 행 유지.
          ignoredTombstone = true;
          finalRow = target;
        } else {
          finalRow = await mergeIntoExisting(uid, userTag, target, local, norm);
        }
      } else {
        var newId = reissued ? generateId() : local.id;
        finalRow = await insertMergedNew(uid, userTag, local, newId, f, norm);
      }
      if (ignoredTombstone) ignoredTombstones++;

      byId[finalRow.id] = finalRow;
      if (finalRow.url_norm) byUrl[finalRow.url_norm] = finalRow;
      mapping[local.id] = finalRow.id;

      // 로컬 레코드를 계정 소유로 바꾸고 최종 서버 상태를 반영한다. (로컬 전용 필드 유지)
      var existingForLocal = local;
      if (finalRow.id !== local.id) {
        // 같은 URL의 다른 로컬 id 행이 남아 있으면 제거하고 대표 id로 합친다.
        existingForLocal = (await DB.getStore('links', finalRow.id)) || local;
        await DB.removeLink(local.id);
      }
      var localSaved = localFromCloud(finalRow, userTag, existingForLocal);
      localSaved.id = finalRow.id;
      localSaved.ownerTag = userTag;
      localSaved.syncState = 'synced';
      await DB.putLink(localSaved);

      done++;
      progress({ step: 'merge', done: done, total: locals.length, title: local.title || '' });
    }

    // 로컬 폴더·태그 학습·outbox 소유자 태그 전환
    var folders = await DB.getAllFolders();
    var changedFolders = [];
    folders.forEach(function (fo) {
      if ((fo.ownerTag || 'local') === 'local') {
        fo.ownerTag = userTag;
        changedFolders.push(fo);
      }
    });
    if (changedFolders.length) await DB.bulkPutFolders(changedFolders);

    var events = (await DB.getAllStore('tag_events')).filter(function (e) {
      return (e.ownerTag || 'local') === 'local';
    });
    var changedEvents = [];
    events.forEach(function (e) {
      e.ownerTag = userTag;
      if (e.linkId && mapping[e.linkId]) e.linkId = mapping[e.linkId];
      changedEvents.push(e);
    });
    if (changedEvents.length) await DB.bulkPutStore('tag_events', changedEvents);

    // 로컬 outbox는 전체 로컬 링크 병합으로 흡수되었으므로 완료 후에만 비운다.
    var outboxAll = await DB.getAllStore('outbox');
    var localOutboxSeqs = outboxAll
      .filter(function (o) {
        return o.ownerTag === 'local';
      })
      .map(function (o) {
        return o.seq;
      });
    if (localOutboxSeqs.length) await DB.removeManyStore('outbox', localOutboxSeqs);

    await DB.syncMetaSet('activeOwnerTag', userTag);
    await DB.syncMetaSet('mergeState', 'done');
    await DB.syncMetaSet('cursor:' + userTag, '');
    await DB.syncMetaSet('tagCursor:' + userTag, '');

    // 병합한 태그 학습 이벤트를 계정 outbox에 올린다.
    for (var j = 0; j < changedEvents.length; j++) {
      await enqueueTagEvent(changedEvents[j]);
    }

    // 서버 전체를 다시 내려받아 다른 기기의 기존 링크까지 로컬에 반영한다.
    await pull(uid, userTag);
    await DB.syncMetaSet('lastSync:' + userTag, new Date().toISOString());
    await DB.syncMetaRemove('lastError:' + userTag);
    emit();
    notifySynced({ reason: 'merge', ownerTag: userTag });
    return { ok: true, mergedFromLocal: locals.length, mapping: mapping, tombstonesIgnored: ignoredTombstones };
  }

  async function mergeIntoExisting(uid, userTag, target, local, norm) {
    var mergedFields = mergeCloudFields(target, cloudFieldsFromLink(local));
    var patch = pickPatch(mergedFields, target);
    var serverRow = target;
    for (var attempt = 0; attempt < 3; attempt++) {
      if (!Object.keys(patch).length) break;
      var rows = await patchLinkRow(uid, serverRow.id, serverRow.version, patch);
      if (rows && rows.length === 1) {
        await saveConflict({
          ownerTag: userTag,
          linkId: serverRow.id,
          before: rowSnapshot(target),
          after: rowSnapshot(rows[0])
        });
        return rows[0];
      }
      var fresh = await fetchLinkRow(uid, serverRow.id);
      if (!fresh) break;
      serverRow = fresh;
      mergedFields = mergeCloudFields(serverRow, cloudFieldsFromLink(local));
      patch = pickPatch(mergedFields, serverRow);
    }
    if (Object.keys(patch).length) throw new SyncError('CONFLICT_PENDING', '병합 충돌 — 다시 시도해 주세요.');
    return serverRow;
  }

  async function insertMergedNew(uid, userTag, local, newId, fields, norm) {
    var temp = Object.assign({}, local, {
      id: newId,
      ownerTag: userTag,
      urlNorm: norm,
      note: fields.memo,
      kind: fields.bucket,
      deletedAt: fields.deleted_at,
      tags: fields.tags,
      title: fields.title,
      url: fields.url
    });
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        return await insertLinkRow(uid, temp);
      } catch (err) {
        if (err.status === 409 || err.pgCode === '23505') {
          var existing = await fetchLinkRow(uid, temp.id);
          if (existing) {
            if (existing.url_norm === norm) return mergeIntoExisting(uid, userTag, existing, local, norm);
            temp.id = generateId();
            continue;
          }
        }
        throw err;
      }
    }
    throw new SyncError('CONFLICT_PENDING', '병합 충돌 — 다시 시도해 주세요.');
  }

  async function getMergeState() {
    var DB = global.LinkBoxDB;
    return (await DB.syncMetaGet('mergeState')) || '';
  }

  async function wipeLocalOwner(ownerTag) {
    var DB = global.LinkBoxDB;
    if (!ownerTag) return;
    var stores = ['links', 'folders', 'outbox', 'conflicts', 'tag_events'];
    for (var i = 0; i < stores.length; i++) {
      var all = await DB.getAllStore(stores[i]);
      var ids = all
        .filter(function (r) {
          return (r.ownerTag || 'local') === ownerTag;
        })
        .map(function (r) {
          if (stores[i] === 'outbox') return r.seq;
          return r.id;
        });
      if (ids.length) await DB.removeManyStore(stores[i], ids);
    }
    var keys = ['cursor:' + ownerTag, 'tagCursor:' + ownerTag, 'lastSync:' + ownerTag, 'lastError:' + ownerTag, 'mergeState'];
    for (var j = 0; j < keys.length; j++) {
      await DB.syncMetaRemove(keys[j]);
    }
    emit();
  }

  async function getSnapshot() {
    var DB = global.LinkBoxDB;
    var cfg = getConfig();
    var session = loadSession();
    var owner = 'local';
    var pending = [];
    var conflicts = [];
    var maxAttempts = 0;
    var lastSync = null;
    var lastError = null;
    try {
      owner = (await DB.syncMetaGet('activeOwnerTag')) || 'local';
      var allOut = await DB.getAllStore('outbox');
      pending = allOut.filter(function (o) {
        return o.ownerTag === owner;
      });
      pending.forEach(function (o) {
        if ((o.attempts || 0) > maxAttempts) maxAttempts = o.attempts || 0;
      });
      conflicts = await listConflicts(owner);
      lastSync = (await DB.syncMetaGet('lastSync:' + owner)) || null;
      lastError = (await DB.syncMetaGet('lastError:' + owner)) || state.lastError || null;
    } catch (e) {}
    return {
      configured: cfg.configured,
      projectUrl: cfg.url,
      projectHost: (function () {
        try {
          return cfg.url ? new URL(cfg.url).hostname : '';
        } catch (e) {
          return '';
        }
      })(),
      signedIn: !!session && !!session.user,
      email: session && session.user ? session.user.email || '' : '',
      uid: session && session.user ? session.user.id : '',
      ownerTag: owner,
      mergePending: !!session && owner === 'local',
      mergeState: (await DB.syncMetaGet('mergeState').catch(function () { return ''; })) || '',
      pendingCount: pending.length,
      maxAttempts: maxAttempts,
      lastSync: lastSync,
      lastError: lastError,
      conflicts: conflicts,
      syncing: state.syncing,
      backoffUntil: state.backoffUntil
    };
  }

  function init() {
    getDeviceId();
    setupBroadcast();
    return Promise.resolve();
  }

  global.LinkBoxSync = {
    init: init,
    connect: connect,
    disconnect: disconnect,
    getConfig: getConfig,
    getSession: getValidSession,
    peekSession: loadSession,
    sendOtp: sendOtp,
    verifyOtp: verifyOtp,
    handleAuthRedirect: handleAuthRedirect,
    signOut: signOut,
    commitLinkPatch: commitLinkPatch,
    enqueueLinkWrite: enqueueLinkWrite,
    enqueueTagEvent: enqueueTagEvent,
    cloudFieldsFromLink: cloudFieldsFromLink,
    getActiveOwnerTag: getActiveOwnerTag,
    setActiveOwnerTag: setActiveOwnerTag,
    getMergeState: getMergeState,
    previewMerge: previewMerge,
    performMerge: performMerge,
    wipeLocalOwner: wipeLocalOwner,
    listConflicts: listConflicts,
    revertConflict: revertConflict,
    syncNow: syncNow,
    autoTrigger: autoTrigger,
    ping: ping,
    scheduleSync: scheduleSync,
    getSnapshot: getSnapshot,
    onStateChange: onStateChange,
    onSynced: onSynced,
    friendlyError: friendlyError,
    pure: {
      lwwRemoteWins: lwwRemoteWins,
      mergeCloudFields: mergeCloudFields,
      simulateMerge: simulateMerge,
      sameValue: sameValue,
      cloudFieldsFromLink: cloudFieldsFromLink,
      parseCursor: parseCursor,
      serializeCursor: serializeCursor,
      cursorFromRow: cursorFromRow,
      compositeCursorFilter: compositeCursorFilter,
      isPermanentSyncError: isPermanentSyncError,
      jwtIssuerMatches: jwtIssuerMatches
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
