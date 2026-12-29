/*
 * LinkBox 로컬 데이터 계층 v1.1 (외부 라이브러리 없음)
 * - IndexedDB 래퍼: links, folders, meta, outbox, conflicts, tag_events, sync_meta
 * - IndexedDB를 쓸 수 없는 환경(시크릿 모드 등)에서는 localStorage로 자동 대체
 * - v1.0 레코드(id·createdAt·updatedAt·deletedAt·syncState)를 그대로 보존하고
 *   v1.1에서 ownerTag / urlNorm / version / serverUpdatedAt / deviceId를 보완한다.
 */
(function (global) {
  'use strict';

  var DB_NAME = 'linkbox';
  var DB_VERSION = 2;
  var LS_PREFIX = 'linkbox.ls.';
  var STORES = ['links', 'folders', 'meta', 'outbox', 'conflicts', 'tag_events', 'sync_meta'];

  function uuid() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return global.crypto.randomUUID();
    }
    var bytes = new Uint8Array(16);
    if (global.crypto && typeof global.crypto.getRandomValues === 'function') {
      global.crypto.getRandomValues(bytes);
    } else {
      for (var i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var h = [];
    for (var j = 0; j < 16; j++) h.push((bytes[j] + 0x100).toString(16).slice(1));
    return (
      h[0] + h[1] + h[2] + h[3] + '-' + h[4] + h[5] + '-' + h[6] + h[7] + '-' +
      h[8] + h[9] + '-' + h[10] + h[11] + h[12] + h[13] + h[14] + h[15]
    );
  }

  function nowISO() {
    return new Date().toISOString();
  }

  function hasStore(db, name) {
    return db.objectStoreNames.contains(name);
  }

  function ensureIndex(store, name, keyPath, options) {
    if (!store.indexNames.contains(name)) store.createIndex(name, keyPath, options || { unique: false });
  }

  /* ------------------------------ IndexedDB ------------------------------ */

  function openIDB() {
    return new Promise(function (resolve, reject) {
      if (!global.indexedDB) {
        reject(new Error('IndexedDB not supported'));
        return;
      }
      var req;
      try {
        req = global.indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = function () {
        var db = req.result;
        var tx = req.transaction;

        var links;
        if (!hasStore(db, 'links')) {
          links = db.createObjectStore('links', { keyPath: 'id' });
          links.createIndex('by_url', 'url', { unique: false });
          links.createIndex('by_updatedAt', 'updatedAt', { unique: false });
        } else {
          links = tx.objectStore('links');
        }
        ensureIndex(links, 'by_ownerTag', 'ownerTag');
        ensureIndex(links, 'by_urlNorm', 'urlNorm');
        ensureIndex(links, 'by_deletedAt', 'deletedAt');

        if (!hasStore(db, 'folders')) {
          db.createObjectStore('folders', { keyPath: 'id' });
        }
        if (!hasStore(db, 'meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
        if (!hasStore(db, 'outbox')) {
          var outbox = db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
          outbox.createIndex('by_ownerTag', 'ownerTag');
          outbox.createIndex('by_entity', 'entity');
          outbox.createIndex('by_entityId', 'entityId');
        }
        if (!hasStore(db, 'conflicts')) {
          var conflicts = db.createObjectStore('conflicts', { keyPath: 'id' });
          conflicts.createIndex('by_ownerTag', 'ownerTag');
          conflicts.createIndex('by_createdAt', 'createdAt');
        }
        if (!hasStore(db, 'tag_events')) {
          var te = db.createObjectStore('tag_events', { keyPath: 'id' });
          te.createIndex('by_ownerTag', 'ownerTag');
          te.createIndex('by_linkId', 'linkId');
          te.createIndex('by_createdAt', 'createdAt');
        }
        if (!hasStore(db, 'sync_meta')) {
          db.createObjectStore('sync_meta', { keyPath: 'key' });
        }
      };
      req.onsuccess = function () {
        var db = req.result;
        // 다른 탭이 새 버전을 열 수 있도록 현재 연결은 버전 변경 시 닫는다.
        db.onversionchange = function () {
          try {
            db.close();
          } catch (e) {}
        };
        resolve(db);
      };
      req.onerror = function () {
        reject(req.error || new Error('IndexedDB open failed'));
      };
      req.onblocked = function () {
        reject(new Error('IndexedDB blocked'));
      };
    });
  }

  function IdbBackend(db) {
    this.name = 'indexeddb';
    this.db = db;
  }

  IdbBackend.prototype._store = function (store) {
    if (!this.db.objectStoreNames.contains(store)) {
      throw new Error('unknown store: ' + store);
    }
    return store;
  };

  IdbBackend.prototype.getAll = function (store) {
    var db = this.db;
    return new Promise(function (resolve, reject) {
      try {
        var name = db.objectStoreNames.contains(store) ? store : null;
        if (!name) {
          resolve([]);
          return;
        }
        var req = db.transaction(name, 'readonly').objectStore(name).getAll();
        req.onsuccess = function () {
          resolve(req.result || []);
        };
        req.onerror = function () {
          reject(req.error);
        };
      } catch (e) {
        reject(e);
      }
    });
  };

  IdbBackend.prototype.get = function (store, key) {
    var db = this.db;
    return new Promise(function (resolve, reject) {
      try {
        var name = db.objectStoreNames.contains(store) ? store : null;
        if (!name) {
          resolve(undefined);
          return;
        }
        var req = db.transaction(name, 'readonly').objectStore(name).get(key);
        req.onsuccess = function () {
          resolve(req.result);
        };
        req.onerror = function () {
          reject(req.error);
        };
      } catch (e) {
        reject(e);
      }
    });
  };

  IdbBackend.prototype.put = function (store, obj) {
    var db = this.db;
    return new Promise(function (resolve, reject) {
      try {
        var tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).put(obj);
        tx.oncomplete = function () {
          resolve(obj);
        };
        tx.onerror = function () {
          reject(tx.error);
        };
        tx.onabort = function () {
          reject(tx.error || new Error('transaction aborted'));
        };
      } catch (e) {
        reject(e);
      }
    });
  };

  IdbBackend.prototype.add = function (store, obj) {
    var db = this.db;
    return new Promise(function (resolve, reject) {
      var req;
      try {
        var tx = db.transaction(store, 'readwrite');
        req = tx.objectStore(store).add(obj);
        tx.oncomplete = function () {
          resolve(req.result);
        };
        tx.onerror = function () {
          reject(tx.error);
        };
        tx.onabort = function () {
          reject(tx.error || new Error('transaction aborted'));
        };
      } catch (e) {
        reject(e);
      }
    });
  };

  IdbBackend.prototype.bulkPut = function (store, arr) {
    var db = this.db;
    return new Promise(function (resolve, reject) {
      if (!arr || !arr.length) {
        resolve(0);
        return;
      }
      try {
        var tx = db.transaction(store, 'readwrite');
        var os = tx.objectStore(store);
        for (var i = 0; i < arr.length; i++) os.put(arr[i]);
        tx.oncomplete = function () {
          resolve(arr.length);
        };
        tx.onerror = function () {
          reject(tx.error);
        };
        tx.onabort = function () {
          reject(tx.error || new Error('transaction aborted'));
        };
      } catch (e) {
        reject(e);
      }
    });
  };

  IdbBackend.prototype.remove = function (store, id) {
    var db = this.db;
    return new Promise(function (resolve, reject) {
      try {
        var tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).delete(id);
        tx.oncomplete = function () {
          resolve(true);
        };
        tx.onerror = function () {
          reject(tx.error);
        };
        tx.onabort = function () {
          reject(tx.error || new Error('transaction aborted'));
        };
      } catch (e) {
        reject(e);
      }
    });
  };

  IdbBackend.prototype.removeMany = function (store, ids) {
    var db = this.db;
    return new Promise(function (resolve, reject) {
      if (!ids || !ids.length) {
        resolve(0);
        return;
      }
      try {
        var tx = db.transaction(store, 'readwrite');
        var os = tx.objectStore(store);
        for (var i = 0; i < ids.length; i++) os.delete(ids[i]);
        tx.oncomplete = function () {
          resolve(ids.length);
        };
        tx.onerror = function () {
          reject(tx.error);
        };
        tx.onabort = function () {
          reject(tx.error || new Error('transaction aborted'));
        };
      } catch (e) {
        reject(e);
      }
    });
  };

  IdbBackend.prototype.clear = function (store) {
    var db = this.db;
    return new Promise(function (resolve, reject) {
      try {
        var name = db.objectStoreNames.contains(store) ? store : null;
        if (!name) {
          resolve(true);
          return;
        }
        var tx = db.transaction(name, 'readwrite');
        tx.objectStore(name).clear();
        tx.oncomplete = function () {
          resolve(true);
        };
        tx.onerror = function () {
          reject(tx.error);
        };
        tx.onabort = function () {
          reject(tx.error || new Error('transaction aborted'));
        };
      } catch (e) {
        reject(e);
      }
    });
  };

  // 링크 저장 + outbox 추가를 한 IndexedDB 트랜잭션으로 묶는다.
  IdbBackend.prototype.putWithOutbox = function (store, obj, outboxEntry) {
    var db = this.db;
    return new Promise(function (resolve, reject) {
      try {
        var tx = db.transaction([store, 'outbox'], 'readwrite');
        tx.objectStore(store).put(obj);
        var req = tx.objectStore('outbox').add(outboxEntry);
        tx.oncomplete = function () {
          resolve({ object: obj, seq: req.result });
        };
        tx.onerror = function () {
          reject(tx.error);
        };
        tx.onabort = function () {
          reject(tx.error || new Error('transaction aborted'));
        };
      } catch (e) {
        reject(e);
      }
    });
  };

  /* --------------------------- localStorage 대체 --------------------------- */

  function LocalBackend() {
    this.name = 'localstorage';
  }

  LocalBackend.prototype._read = function (store) {
    try {
      var raw = global.localStorage.getItem(LS_PREFIX + store);
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      return [];
    }
  };

  LocalBackend.prototype._write = function (store, arr) {
    global.localStorage.setItem(LS_PREFIX + store, JSON.stringify(arr));
  };

  LocalBackend.prototype._key = function (store) {
    if (store === 'meta' || store === 'sync_meta') return 'key';
    if (store === 'outbox') return 'seq';
    return 'id';
  };

  LocalBackend.prototype.getAll = function (store) {
    return Promise.resolve(this._read(store));
  };

  LocalBackend.prototype.get = function (store, key) {
    var k = this._key(store);
    var hit = this._read(store).find(function (x) {
      return x && x[k] === key;
    });
    return Promise.resolve(hit);
  };

  LocalBackend.prototype.put = function (store, obj) {
    var key = this._key(store);
    if (store === 'outbox' && (obj[key] == null || obj[key] === '')) return this.add(store, obj);
    var arr = this._read(store).filter(function (x) {
      return x[key] !== obj[key];
    });
    arr.push(obj);
    this._write(store, arr);
    return Promise.resolve(obj);
  };

  LocalBackend.prototype.add = function (store, obj) {
    var key = this._key(store);
    var arr = this._read(store);
    var copy = Object.assign({}, obj);
    if (store === 'outbox') {
      var max = 0;
      arr.forEach(function (x) {
        if (x && typeof x[key] === 'number' && x[key] > max) max = x[key];
      });
      copy[key] = max + 1;
    }
    arr.push(copy);
    this._write(store, arr);
    return Promise.resolve(copy[key]);
  };

  LocalBackend.prototype.bulkPut = function (store, arrIn) {
    if (!arrIn || !arrIn.length) return Promise.resolve(0);
    var key = this._key(store);
    var arr = arrIn.map(function (o) {
      if (store === 'outbox' && (o[key] == null || o[key] === '')) {
        var cur = this._read(store);
        var max = 0;
        cur.forEach(function (x) {
          if (x && typeof x[key] === 'number' && x[key] > max) max = x[key];
        });
        return Object.assign({}, o, { seq: max + 1 });
      }
      return o;
    }, this);
    var incoming = {};
    arr.forEach(function (o) {
      incoming[o[key]] = true;
    });
    var kept = this._read(store).filter(function (x) {
      return !incoming[x[key]];
    });
    this._write(store, kept.concat(arr));
    return Promise.resolve(arr.length);
  };

  LocalBackend.prototype.remove = function (store, id) {
    var key = this._key(store);
    this._write(
      store,
      this._read(store).filter(function (x) {
        return x[key] !== id;
      })
    );
    return Promise.resolve(true);
  };

  LocalBackend.prototype.removeMany = function (store, ids) {
    var key = this._key(store);
    var set = {};
    (ids || []).forEach(function (id) {
      set[id] = true;
    });
    this._write(
      store,
      this._read(store).filter(function (x) {
        return !set[x[key]];
      })
    );
    return Promise.resolve((ids || []).length);
  };

  LocalBackend.prototype.clear = function (store) {
    this._write(store, []);
    return Promise.resolve(true);
  };

  LocalBackend.prototype.putWithOutbox = function (store, obj, outboxEntry) {
    return this.put(store, obj).then(function () {
      return this.add('outbox', outboxEntry);
    }.bind(this)).then(function (seq) {
      return { object: obj, seq: seq };
    });
  };

  /* ------------------------------- LinkDB ------------------------------- */

  var LinkDB = {
    backend: null,
    mode: 'indexeddb',

    init: function () {
      var self = this;
      if (self.backend) return Promise.resolve(self);
      return openIDB()
        .then(function (db) {
          self.backend = new IdbBackend(db);
          self.mode = 'indexeddb';
          return self.migrate();
        })
        .catch(function (err) {
          if (global.console && console.warn) {
            console.warn('[LinkBox] IndexedDB를 사용할 수 없어 localStorage로 대체합니다.', err && err.message ? err.message : err);
          }
          self.backend = new LocalBackend();
          self.mode = 'localstorage';
          return self.migrate();
        });
    },

    // v1.0 레코드에 v1.1 필드를 조용히 보완한다. (기존 값은 덮어쓰지 않는다)
    migrate: function () {
      var self = this;
      var URLX = global.LinkBoxUrl;
      var fixList = function (store, mapper) {
        return self.backend.getAll(store).then(function (rows) {
          var changed = [];
          (rows || []).forEach(function (r) {
            if (!r) return;
            var next = mapper(r);
            if (next) changed.push(next);
          });
          if (!changed.length) return 0;
          return self.backend.bulkPut(store, changed);
        });
      };

      return Promise.all([
        fixList('links', function (r) {
          var dirty = false;
          if (!r.ownerTag) {
            r.ownerTag = 'local';
            dirty = true;
          }
          if (!r.urlNorm) {
            var norm = URLX && URLX.normalizeUrl ? URLX.normalizeUrl(r.url) : null;
            r.urlNorm = norm || '';
            dirty = true;
          }
          if (r.version === undefined) {
            r.version = null;
            dirty = true;
          }
          if (r.serverUpdatedAt === undefined) {
            r.serverUpdatedAt = null;
            dirty = true;
          }
          if (r.deviceId === undefined) {
            r.deviceId = null;
            dirty = true;
          }
          return dirty ? r : null;
        }),
        fixList('folders', function (r) {
          if (!r.ownerTag) {
            r.ownerTag = 'local';
            return r;
          }
          return null;
        }),
        fixList('tag_events', function (r) {
          var dirty = false;
          if (!r.ownerTag) {
            r.ownerTag = 'local';
            dirty = true;
          }
          if (r.domain === undefined) {
            r.domain = '';
            dirty = true;
          }
          if (r.linkId === undefined) {
            r.linkId = null;
            dirty = true;
          }
          return dirty ? r : null;
        }),
        fixList('outbox', function (r) {
          if (!r.ownerTag) {
            r.ownerTag = 'local';
            return r;
          }
          return null;
        }),
        fixList('conflicts', function (r) {
          if (!r.ownerTag) {
            r.ownerTag = 'local';
            return r;
          }
          return null;
        })
      ]).then(function () {
        return self;
      });
    },

    /* 기존 v1.0 호환 API */
    getAllLinks: function () {
      return this.backend.getAll('links');
    },
    getAllFolders: function () {
      return this.backend.getAll('folders');
    },
    putLink: function (link) {
      return this.backend.put('links', link);
    },
    putFolder: function (folder) {
      return this.backend.put('folders', folder);
    },
    bulkPutLinks: function (links) {
      return this.backend.bulkPut('links', links);
    },
    bulkPutFolders: function (folders) {
      return this.backend.bulkPut('folders', folders);
    },
    removeLink: function (id) {
      return this.backend.remove('links', id);
    },
    removeFolder: function (id) {
      return this.backend.remove('folders', id);
    },
    metaGet: function (key) {
      return this.backend.getAll('meta').then(function (rows) {
        for (var i = 0; i < rows.length; i++) {
          if (rows[i] && rows[i].key === key) return rows[i].value;
        }
        return undefined;
      });
    },
    metaSet: function (key, value) {
      return this.backend.put('meta', { key: key, value: value });
    },
    metaRemove: function (key) {
      return this.backend.remove('meta', key);
    },

    /* v1.1 확장 API */
    getAllStore: function (store) {
      return this.backend.getAll(store);
    },
    getStore: function (store, key) {
      return this.backend.get(store, key);
    },
    putStore: function (store, obj) {
      return this.backend.put(store, obj);
    },
    bulkPutStore: function (store, arr) {
      return this.backend.bulkPut(store, arr);
    },
    addStore: function (store, obj) {
      return this.backend.add(store, obj);
    },
    removeStore: function (store, id) {
      return this.backend.remove(store, id);
    },
    removeManyStore: function (store, ids) {
      return this.backend.removeMany(store, ids);
    },
    putStoreWithOutbox: function (store, obj, outboxEntry) {
      return this.backend.putWithOutbox(store, obj, outboxEntry);
    },
    syncMetaGet: function (key) {
      return this.backend.get('sync_meta', key).then(function (row) {
        return row ? row.value : undefined;
      });
    },
    syncMetaSet: function (key, value) {
      return this.backend.put('sync_meta', { key: key, value: value });
    },
    syncMetaRemove: function (key) {
      return this.backend.remove('sync_meta', key);
    },

    clearAll: function () {
      var self = this;
      return Promise.all(
        ['links', 'folders', 'outbox', 'conflicts', 'tag_events'].map(function (store) {
          return self.backend.clear(store);
        })
      ).then(function () {
        return true;
      });
    }
  };

  global.LinkBoxDB = {
    init: function () {
      return LinkDB.init();
    },
    ready: function () {
      return LinkDB;
    },
    uuid: uuid,
    nowISO: nowISO,
    getAllLinks: function () {
      return LinkDB.getAllLinks();
    },
    getAllFolders: function () {
      return LinkDB.getAllFolders();
    },
    putLink: function (l) {
      return LinkDB.putLink(l);
    },
    putFolder: function (f) {
      return LinkDB.putFolder(f);
    },
    bulkPutLinks: function (l) {
      return LinkDB.bulkPutLinks(l);
    },
    bulkPutFolders: function (f) {
      return LinkDB.bulkPutFolders(f);
    },
    removeLink: function (id) {
      return LinkDB.removeLink(id);
    },
    removeFolder: function (id) {
      return LinkDB.removeFolder(id);
    },
    metaGet: function (k) {
      return LinkDB.metaGet(k);
    },
    metaSet: function (k, v) {
      return LinkDB.metaSet(k, v);
    },
    metaRemove: function (k) {
      return LinkDB.metaRemove(k);
    },
    getAllStore: function (store) {
      return LinkDB.getAllStore(store);
    },
    getStore: function (store, key) {
      return LinkDB.getStore(store, key);
    },
    putStore: function (store, obj) {
      return LinkDB.putStore(store, obj);
    },
    bulkPutStore: function (store, arr) {
      return LinkDB.bulkPutStore(store, arr);
    },
    addStore: function (store, obj) {
      return LinkDB.addStore(store, obj);
    },
    removeStore: function (store, id) {
      return LinkDB.removeStore(store, id);
    },
    removeManyStore: function (store, ids) {
      return LinkDB.removeManyStore(store, ids);
    },
    putStoreWithOutbox: function (store, obj, outboxEntry) {
      return LinkDB.putStoreWithOutbox(store, obj, outboxEntry);
    },
    syncMetaGet: function (k) {
      return LinkDB.syncMetaGet(k);
    },
    syncMetaSet: function (k, v) {
      return LinkDB.syncMetaSet(k, v);
    },
    syncMetaRemove: function (k) {
      return LinkDB.syncMetaRemove(k);
    },
    clearAll: function () {
      return LinkDB.clearAll();
    },
    clearStore: function (store) {
      return LinkDB.backend.clear(store);
    },
    mode: function () {
      return LinkDB.mode;
    },
    STORES: STORES
  };
})(typeof window !== 'undefined' ? window : globalThis);
