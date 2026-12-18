/**
 * CPC1 Financial Vouchers - Storage Engine (IndexedDB + Supabase Cloud Sync)
 * Đã chuyển từ Firebase Firestore sang Supabase (Postgres). Giữ nguyên toàn bộ
 * API công khai (window.storage.get/set/delete/listenRealtime/saveVoucherCloud/
 * deleteVoucherCloud/listenVouchersRealtime/exportAll/importAll/isFirebaseConnected)
 * để app.js KHÔNG cần sửa gì thêm.
 */
(function () {
  const DB_NAME = 'CPC1_Financial_DB';
  const DB_VERSION = 1;
  const STORE_NAME = 'cpc1_store';
  const TABLE_STORE = 'cpc1_store';
  const TABLE_VOUCHERS = 'cpc1_vouchers_list';

  // ---- Thông tin dự án Supabase của bạn ----
  const SUPABASE_URL = 'https://cpc1-financial.sb.qlcvdtp.io.vn';
  const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzkwMTUzODY2LCJleHAiOjE5NDc4MzM4NjZ9.-ZGamSZUY_UOPSElNzWN57cqIqlhglVJQmZzp0QAkp8';

  let dbPromise = null;
  let supabaseClient = null;
  let isSupabaseReady = false;
  let anonSignInAttempted = false;

  // Promise hoàn tất khi đã có phiên đăng nhập Supabase. Mọi thao tác đọc/ghi Cloud phải chờ nó,
  // nếu không lần đọc đầu tiên có thể trả về rỗng và bị hiểu nhầm là "Cloud không có dữ liệu".
  let authReady = Promise.resolve();

  function ensureAnonSession() {
    if (!supabaseClient || anonSignInAttempted) return;
    anonSignInAttempted = true;
    const job = (async () => {
      try {
        const { data } = await supabaseClient.auth.getSession();
        if (data && data.session) return;
        const { error } = await supabaseClient.auth.signInAnonymously();
        if (error) {
          console.warn('[CPC1] Đăng nhập ẩn danh thất bại (kiểm tra Anonymous Sign-Ins đã bật trong Supabase Auth chưa):', error.message);
        }
      } catch (e) {
        console.warn('[CPC1] Lỗi khởi tạo phiên Supabase:', e.message || e);
      }
    })();
    authReady = withTimeout(job, 8000, null);
  }

  function withTimeout(promise, ms, fallback) {
    let timer;
    return Promise.race([
      promise,
      new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); })
    ]).finally(() => clearTimeout(timer));
  }

  // So sánh mốc thời gian không phụ thuộc cách viết ("Z" hay "+00:00")
  function normStamp(ts) {
    const n = Date.parse(ts);
    return isNaN(n) ? String(ts || '') : String(n);
  }

  function initSupabase() {
    try {
      if (window.supabase && window.supabase.createClient && !supabaseClient) {
        supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
          auth: { persistSession: true, autoRefreshToken: true }
        });
        isSupabaseReady = true;
        console.log('✓ [CPC1] Supabase initialized successfully!');
        ensureAnonSession();
        supabaseClient.auth.onAuthStateChange((event) => {
          if (event === 'SIGNED_OUT') {
            anonSignInAttempted = false;
            ensureAnonSession();
          }
        });
      }
    } catch (e) {
      console.warn('[CPC1] Supabase initialization warning:', e);
    }
  }

  if (typeof window !== 'undefined') {
    initSupabase();
    window.addEventListener('load', initSupabase);
  }

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      if (!window.indexedDB) {
        console.warn('IndexedDB not supported, falling back to localStorage.');
        resolve(null);
        return;
      }
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
      };
      request.onsuccess = (e) => resolve(e.target.result);
      request.onerror = (e) => {
        console.warn('Failed to open IndexedDB, falling back to localStorage:', e);
        resolve(null);
      };
    });
    return dbPromise;
  }

  // Khoá chỉ có ý nghĩa trên máy này (mốc đồng bộ), không đưa vào file sao lưu / không đẩy lên Cloud
  const isInternalKey = k => k.startsWith('base:') || k === 'pending-vouchers';

  const StorageEngine = {
    // ===== Đọc/ghi Cloud có báo kết quả rõ ràng (dùng cho cơ chế gộp dữ liệu trong app.js) =====
    // ok=false  : KHÔNG đọc được (mất mạng...) — tuyệt đối không được coi là "Cloud trống".
    // value=null: đọc được, Cloud thật sự chưa có mục này.
    async cloudRead(key) {
      if (!this.isFirebaseConnected()) return { ok: false };
      try {
        await authReady;
        const res = await withTimeout(
          supabaseClient.from(TABLE_STORE).select('value, updated_at').eq('key', key).maybeSingle(),
          20000, { error: { message: 'Quá thời gian chờ' } });
        if (res.error) throw res.error;
        const row = res.data;
        const empty = !row || row.value === undefined || row.value === null || row.value === '';
        return { ok: true, exists: !!row, value: empty ? null : row.value, stamp: row ? row.updated_at : null };
      } catch (err) {
        console.warn(`[CPC1 Cloud] Read "${key}" error:`, err.message || err);
        return { ok: false };
      }
    },

    // Chỉ ghi nếu Cloud vẫn đúng là bản vừa đọc (prev). Nếu người khác vừa ghi xen vào -> conflict=true,
    // bên gọi phải đọc lại, gộp lại rồi ghi tiếp. force=true: ghi thẳng.
    async cloudWrite(key, value, prev, force = false) {
      if (!this.isFirebaseConnected()) return { ok: false };
      const row = { value, updated_at: new Date().toISOString() };
      try {
        await authReady;
        const table = supabaseClient.from(TABLE_STORE);
        if (force || (prev && prev.exists && !prev.stamp)) {
          const { error } = await table.upsert({ key, ...row }, { onConflict: 'key' });
          if (error) throw error;
        } else if (prev && prev.exists) {
          const { data, error } = await table.update(row).eq('key', key).eq('updated_at', prev.stamp).select('key, updated_at');
          if (error) throw error;
          if (!data || data.length === 0) return { ok: false, conflict: true };
          row.updated_at = data[0].updated_at || row.updated_at;
        } else {
          const { error } = await table.insert({ key, ...row });
          if (error && error.code === '23505') return { ok: false, conflict: true };
          if (error) throw error;
        }
        return { ok: true, stamp: row.updated_at };
      } catch (err) {
        console.warn(`[CPC1 Cloud] Write "${key}" error:`, err.message || err);
        return { ok: false };
      }
    },

    async getLocal(key) {
      const db = await openDB();
      const legacy = () => localStorage.getItem('cpc1_' + key);
      if (!db) return legacy();
      return new Promise(resolve => {
        try {
          const req = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key);
          req.onsuccess = () => resolve(req.result && req.result.value != null ? req.result.value : legacy());
          req.onerror = () => resolve(legacy());
        } catch (e) { resolve(legacy()); }
      });
    },

    // Những mã trong danh sách đã có trên Cloud (chỉ hỏi mã, không tải nội dung). null = không hỏi được.
    async cloudExisting(keys) {
      if (!this.isFirebaseConnected()) return null;
      await authReady;
      const found = new Set();
      for (let i = 0; i < keys.length; i += 50) {
        const { data, error } = await supabaseClient.from(TABLE_STORE).select('key').in('key', keys.slice(i, i + 50));
        if (error) return null;
        (data || []).forEach(r => found.add(r.key));
      }
      return found;
    },

    // Giữ nguyên tên hàm "isFirebaseConnected" để tương thích ngược với app.js,
    // dù thực chất giờ đang kiểm tra kết nối Supabase.
    isFirebaseConnected() {
      return isSupabaseReady && !!supabaseClient;
    },

    async _getCloud(key) {
      if (!this.isFirebaseConnected()) return null;
      try {
        await authReady;
        const { data, error } = await supabaseClient
          .from(TABLE_STORE)
          .select('value')
          .eq('key', key)
          .maybeSingle();
        if (error) throw error;
        if (data && data.value !== undefined && data.value !== null && data.value !== '') {
          this._setLocal(key, data.value).catch(() => {});
          return { key, value: data.value };
        }
      } catch (err) {
        console.warn(`[CPC1 Cloud] Get "${key}" cloud error:`, err.message || err);
      }
      return null;
    },

    async get(key, isBinary = false, forceCloud = false) {
      // 0. Metadata hoặc forceCloud: đọc thẳng từ Supabase
      if ((key === 'users' || forceCloud) && this.isFirebaseConnected()) {
        const cloudRes = await this._getCloud(key);
        if (cloudRes) return cloudRes;
      }

      // 1. Ưu tiên đọc IndexedDB tại chỗ để phản hồi UI tức thì
      const db = await openDB();
      let localResult = null;
      if (db) {
        localResult = await new Promise((resolve) => {
          try {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const store = tx.objectStore(STORE_NAME);
            const req = store.get(key);
            req.onsuccess = () => {
              if (req.result && req.result.value !== undefined && req.result.value !== null) {
                resolve({ key: req.result.key, value: req.result.value });
              } else {
                const localVal = localStorage.getItem('cpc1_' + key);
                resolve(localVal !== null ? { key, value: localVal } : null);
              }
            };
            req.onerror = () => {
              const localVal = localStorage.getItem('cpc1_' + key);
              resolve(localVal !== null ? { key, value: localVal } : null);
            };
          } catch (err) {
            const localVal = localStorage.getItem('cpc1_' + key);
            resolve(localVal !== null ? { key, value: localVal } : null);
          }
        });
      } else {
        const val = localStorage.getItem('cpc1_' + key);
        localResult = val !== null ? { key, value: val } : null;
      }

      if (localResult && localResult.value !== undefined && localResult.value !== null) {
        return localResult;
      }

      // 2. Cache local không có: luôn thử lấy từ Supabase nếu đã kết nối
      if (this.isFirebaseConnected()) {
        const cloudRes = await this._getCloud(key);
        if (cloudRes) return cloudRes;
      }

      return null;
    },

    async _setLocal(key, value) {
      const db = await openDB();
      if (db) {
        return new Promise((resolve) => {
          try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const req = store.put({ key, value });
            req.onsuccess = () => resolve(true);
            req.onerror = () => {
              try { localStorage.setItem('cpc1_' + key, value); resolve(true); } catch (e) {
                console.warn(`[CPC1 Storage] Could not save "${key}" to local cache:`, e);
                resolve(false);
              }
            };
          } catch (err) {
            try { localStorage.setItem('cpc1_' + key, value); resolve(true); } catch (e) {
              console.warn(`[CPC1 Storage] Local cache error for "${key}":`, err);
              resolve(false);
            }
          }
        });
      } else {
        try {
          localStorage.setItem('cpc1_' + key, value);
        } catch (e) {
          console.warn(`[CPC1 Storage] LocalStorage set item failed for "${key}":`, e);
        }
        return true;
      }
    },

    async set(key, value, isBinary = false) {
      // 1. Lưu local ngay lập tức (UX tức thì)
      await this._setLocal(key, value);

      // 2. Đồng bộ lên Supabase nếu đã kết nối. Postgres/text không có giới hạn
      //    1MB/tài liệu như Firestore nên KHÔNG cần chia nhỏ (chunk) như trước.
      if (this.isFirebaseConnected()) {
        try {
          await authReady;
          const { error } = await supabaseClient
            .from(TABLE_STORE)
            .upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
          if (error) throw error;
        } catch (cloudErr) {
          console.warn(`[CPC1 Cloud] Could not push "${key}" to Supabase:`, cloudErr.message || cloudErr);
        }
      }

      return true;
    },

    async delete(key, isBinary = false) {
      const db = await openDB();
      if (db) {
        await new Promise((resolve) => {
          try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const req = store.delete(key);
            req.onsuccess = () => { localStorage.removeItem('cpc1_' + key); resolve(true); };
            req.onerror = () => { localStorage.removeItem('cpc1_' + key); resolve(true); };
          } catch (err) {
            localStorage.removeItem('cpc1_' + key);
            resolve(true);
          }
        });
      } else {
        localStorage.removeItem('cpc1_' + key);
      }

      if (this.isFirebaseConnected()) {
        try {
          await supabaseClient.from(TABLE_STORE).delete().eq('key', key);
        } catch (e) {}
      }

      return true;
    },

    // Theo dõi các danh sách dùng chung (users, invoices, payees, trash...). Chỉ BÁO "mục này đã đổi"
    // kèm mốc thời gian; app.js tự đọc lại bản mới nhất rồi gộp. Không dùng nội dung trong sự kiện vì
    // Supabase Realtime cắt bỏ nội dung khi bản ghi lớn (kho hoá đơn), khiến máy khác không nhận được.
    // Ngoài realtime còn tự hỏi lại khi quay lại tab / có mạng lại / mỗi 60 giây.
    watchKeys(keys, callback) {
      if (!this.isFirebaseConnected()) return () => {};
      const channels = [];
      keys.forEach(k => {
        try {
          channels.push(supabaseClient
            .channel('cpc1_store_' + k)
            .on('postgres_changes',
              { event: '*', schema: 'public', table: TABLE_STORE, filter: `key=eq.${k}` },
              (payload) => { if (payload.new && payload.eventType !== 'DELETE') callback(k, normStamp(payload.new.updated_at)); })
            .subscribe());
        } catch (e) {
          console.warn(`[CPC1 Cloud] Listener attach failed for "${k}":`, e);
        }
      });
      const check = async () => {
        if (document.hidden) return;
        try {
          await authReady;
          const { data, error } = await supabaseClient.from(TABLE_STORE).select('key, updated_at').in('key', keys);
          if (!error) (data || []).forEach(r => callback(r.key, normStamp(r.updated_at)));
        } catch (e) {}
      };
      document.addEventListener('visibilitychange', check);
      window.addEventListener('focus', check);
      window.addEventListener('online', check);
      const timer = setInterval(check, 60000);
      return () => {
        clearInterval(timer);
        channels.forEach(ch => { try { supabaseClient.removeChannel(ch); } catch (e) {} });
      };
    },
    normStamp,

    // ===== PHIẾU: mỗi phiếu 1 dòng trong bảng cpc1_vouchers_list =====
    _vRows: new Map(),    // id -> { data, stamp } bản Cloud mới nhất mà máy này biết
    _vTouched: new Map(), // id -> thời điểm (đồng hồ máy này) vừa ghi/xoá/nhận sự kiện, để bỏ qua kết quả đọc cũ về trễ
    _vLoaded: false,

    // Trả về: { ok:true } | { conflict: dữ liệu mới trên Cloud } | { gone:true } (người khác đã xoá) | { ok:false }
    async saveVoucherCloud(docObj, force = false) {
      if (!this.isFirebaseConnected() || !docObj || !docObj.id) return { ok: false };
      const id = docObj.id;
      try {
        await authReady;
        const row = { data: docObj, updated_at: new Date().toISOString() };
        const known = this._vRows.get(id);
        if (!force && known && known.stamp) {
          const { data, error } = await supabaseClient.from(TABLE_VOUCHERS)
            .update(row).eq('id', id).eq('updated_at', known.stamp).select('id, updated_at');
          if (error) throw error;
          if (!data || data.length === 0) {
            const cur = await supabaseClient.from(TABLE_VOUCHERS).select('id, data, updated_at').eq('id', id).maybeSingle();
            if (cur.error) throw cur.error;
            this._vTouched.set(id, Date.now());
            if (!cur.data) { this._vRows.delete(id); return { ok: false, gone: true }; }
            this._vRows.set(id, { data: cur.data.data, stamp: cur.data.updated_at });
            return { ok: false, conflict: JSON.parse(JSON.stringify(cur.data.data)) };
          }
          row.updated_at = data[0].updated_at || row.updated_at;
        } else {
          const { error } = await supabaseClient.from(TABLE_VOUCHERS).upsert({ id, ...row }, { onConflict: 'id' });
          if (error) throw error;
        }
        this._vRows.set(id, { data: JSON.parse(JSON.stringify(docObj)), stamp: row.updated_at });
        this._vTouched.set(id, Date.now());
        return { ok: true };
      } catch (err) {
        console.warn(`[CPC1 Cloud] Error saving voucher ${id}:`, err.message || err);
        return { ok: false };
      }
    },

    async deleteVoucherCloud(docId) {
      if (!this.isFirebaseConnected() || !docId) return false;
      try {
        await authReady;
        const { error } = await supabaseClient.from(TABLE_VOUCHERS).delete().eq('id', docId);
        if (error) throw error;
        this._vRows.delete(docId);
        this._vTouched.set(docId, Date.now());
        return true;
      } catch (err) {
        console.warn(`[CPC1 Cloud] Error deleting voucher ${docId}:`, err.message || err);
        return false;
      }
    },

    // Bản sao danh sách phiếu Cloud mới nhất đang biết (null nếu chưa tải được lần nào)
    cloudVouchers() {
      return this._vLoaded ? Array.from(this._vRows.values()).map(r => JSON.parse(JSON.stringify(r.data))) : null;
    },

    listenVouchersRealtime(callback) {
      if (!this.isFirebaseConnected()) return () => {};
      const rows = this._vRows, touched = this._vTouched;
      let refreshing = false;
      const fire = () => callback(this.cloudVouchers());

      // Đồng bộ lại NHẸ: chỉ hỏi danh sách mã + thời điểm sửa, rồi chỉ tải những phiếu có thay đổi.
      const refreshAll = async () => {
        if (refreshing) return;
        refreshing = true;
        const startedAt = Date.now();
        const stale = id => (touched.get(id) || 0) >= startedAt; // vừa đổi sau khi bắt đầu hỏi -> kết quả này đã cũ
        try {
          await authReady;
          const first = !this._vLoaded;
          const { data, error } = await supabaseClient.from(TABLE_VOUCHERS).select(first ? 'id, data, updated_at' : 'id, updated_at');
          if (error) throw error;
          const remote = new Map((data || []).map(r => [r.id, r]));
          let changed = first;
          Array.from(rows.keys()).forEach(id => {
            if (!remote.has(id) && !stale(id)) { rows.delete(id); changed = true; }
          });
          let fetched = data || [];
          if (!first) {
            const ids = fetched.filter(r => !stale(r.id) && normStamp((rows.get(r.id) || {}).stamp) !== normStamp(r.updated_at)).map(r => r.id);
            fetched = [];
            for (let i = 0; i < ids.length; i += 40) {
              const part = await supabaseClient.from(TABLE_VOUCHERS).select('id, data, updated_at').in('id', ids.slice(i, i + 40));
              if (part.error) throw part.error;
              fetched.push(...(part.data || []));
            }
          }
          fetched.forEach(r => {
            if (stale(r.id)) return;
            rows.set(r.id, { data: r.data, stamp: r.updated_at });
            changed = true;
          });
          this._vLoaded = true;
          if (changed) fire();
        } catch (e) {
          console.warn('[CPC1 Cloud] Vouchers refresh error:', e.message || e);
        } finally { refreshing = false; }
      };

      refreshAll();
      document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshAll(); });
      window.addEventListener('focus', refreshAll);
      window.addEventListener('online', refreshAll);
      setInterval(() => { if (!document.hidden) refreshAll(); }, 60000);

      try {
        const channel = supabaseClient
          .channel('cpc1_vouchers_realtime')
          .on('postgres_changes', { event: '*', schema: 'public', table: TABLE_VOUCHERS }, (payload) => {
            if (payload.eventType === 'DELETE') {
              const id = payload.old && payload.old.id;
              if (!id || !rows.has(id)) return;
              // Có thể phiếu vừa được khôi phục ngay sau đó -> hỏi lại Cloud thay vì tin sự kiện đến trễ
              if (Date.now() - (touched.get(id) || 0) < 5000) { setTimeout(refreshAll, 300); return; }
              rows.delete(id); touched.set(id, Date.now());
            } else {
              const n = payload.new || {};
              if (!n.id) return;
              if (!n.data) { setTimeout(refreshAll, 300); return; } // nội dung bị cắt do quá lớn
              const cur = rows.get(n.id);
              if (cur && normStamp(cur.stamp) === normStamp(n.updated_at)) return; // chính bản mình vừa ghi
              if (Date.now() - (touched.get(n.id) || 0) < 5000) { setTimeout(refreshAll, 300); return; }
              rows.set(n.id, { data: n.data, stamp: n.updated_at }); touched.set(n.id, Date.now());
            }
            if (this._vLoaded) fire();
          })
          .subscribe();
        return () => { try { supabaseClient.removeChannel(channel); } catch (e) {} };
      } catch (e) {
        console.warn('[CPC1 Cloud] Vouchers listener attach failed:', e);
        return () => {};
      }
    },

    async exportAll() {
      const db = await openDB();
      if (db) {
        return new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const store = tx.objectStore(STORE_NAME);
          const req = store.getAll();
          req.onsuccess = () => {
            const result = {};
            (req.result || []).forEach(item => { if (!isInternalKey(item.key)) result[item.key] = item.value; });
            resolve(JSON.stringify(result, null, 2));
          };
          req.onerror = (e) => reject(e);
        });
      } else {
        const result = {};
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith('cpc1_')) {
            result[k.replace('cpc1_', '')] = localStorage.getItem(k);
          }
        }
        return JSON.stringify(result, null, 2);
      }
    },

    async importAll(jsonStr) {
      try {
        const data = JSON.parse(jsonStr);
        Object.keys(data).forEach(k => { if (isInternalKey(k)) delete data[k]; });
        const db = await openDB();
        if (db) {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          for (const key of Object.keys(data)) {
            store.put({ key, value: data[key] });
          }
          await new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
          });
        } else {
          for (const key of Object.keys(data)) {
            localStorage.setItem('cpc1_' + key, data[key]);
          }
        }

        if (this.isFirebaseConnected()) {
          const rows = Object.keys(data).map(key => ({
            key, value: data[key], updated_at: new Date().toISOString()
          }));
          if (rows.length) {
            try {
              await supabaseClient.from(TABLE_STORE).upsert(rows, { onConflict: 'key' });
            } catch (e) {
              console.warn('[CPC1 Cloud] Import push to Supabase warning:', e.message || e);
            }
          }
        }

        return true;
      } catch (err) {
        console.error('Import failed:', err);
        throw err;
      }
    }
  };

  window.storage = StorageEngine;
  window.CPC1Storage = StorageEngine;
})();
