/*
 * LinkBox 로컬 데이터 계층 (외부 라이브러리 없음)
 * - IndexedDB 래퍼: tables = links, folders, meta
 * - IndexedDB를 쓸 수 없는 환경(시크릿 모드 등)에서는 localStorage로 자동 대체
 * - 모든 레코드는 v2.0 로그인·동기화에 그대로 붙일 수 있도록
 *   id(UUID v4) · createdAt · updatedAt · deletedAt · syncState 필드를 가진다.
 */
(function (global) {
  'use strict';

  var DB_NAME = 'linkbox';
  var DB_VERSION = 1;
  var LS_PREFIX = 'linkbox.ls.';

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
        if (!db.objectStoreNames.contains('links')) {
          var links = db.createObjectStore('links', { keyPath: 'id' });
          links.createIndex('by_url', 'url', { unique: false });
          links.createIndex('by_updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('folders')) {
          db.createObjectStore('folders', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
      };
      req.onsuccess = function () {
        resolve(req.result);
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

  IdbBackend.prototype.getAll = function (store) {
    var db = this.db;
    return new Promise(function (resolve, reject) {
      try {
        var req = db.transaction(store, 'readonly').objectStore(store).getAll();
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

  IdbBackend.prototype.clear = function (store) {
    var db = this.db;
    return new Promise(function (resolve, reject) {
      try {
        var tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).clear();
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

  LocalBackend.prototype.getAll = function (store) {
    return Promise.resolve(this._read(store));
  };

  LocalBackend.prototype.put = function (store, obj) {
    var key = store === 'meta' ? 'key' : 'id';
    var arr = this._read(store).filter(function (x) {
      return x[key] !== obj[key];
    });
    arr.push(obj);
    this._write(store, arr);
    return Promise.resolve(obj);
  };

  LocalBackend.prototype.bulkPut = function (store, arr) {
    if (!arr || !arr.length) return Promise.resolve(0);
    var key = store === 'meta' ? 'key' : 'id';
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
    var key = store === 'meta' ? 'key' : 'id';
    this._write(
      store,
      this._read(store).filter(function (x) {
        return x[key] !== id;
      })
    );
    return Promise.resolve(true);
  };

  LocalBackend.prototype.clear = function (store) {
    this._write(store, []);
    return Promise.resolve(true);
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
          return self;
        })
        .catch(function (err) {
          if (global.console && console.warn) {
            console.warn('[LinkBox] IndexedDB를 사용할 수 없어 localStorage로 대체합니다.', err);
          }
          self.backend = new LocalBackend();
          self.mode = 'localstorage';
          return self;
        });
    },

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

    clearAll: function () {
      var self = this;
      return Promise.all([
        self.backend.clear('links'),
        self.backend.clear('folders')
      ]).then(function () {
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
    clearAll: function () {
      return LinkDB.clearAll();
    },
    mode: function () {
      return LinkDB.mode;
    }
  };
})(window);
