/**
 * Koreplay WebDAV 多设备同步模块
 *
 * 设计目标（对应场景：平板早上看了 -> 手机中午看了 -> 下午平板带着旧进度继续看，
 * 不能把旧进度同步上去覆盖手机的新进度）：
 *
 * 1. 每 intervalMs（默认 10s）循环一次同步。
 * 2. 每次同步前先 PROPFIND 读取远端文件的 Last-Modified / ETag，
 *    与上次已知值对比，远端没变就不重复下载（"对比远端更新时间"）。
 * 3. 先拉后推（Pull before Push）：本地有未同步改动时，必须先把远端最新数据
 *    下载合并完成后才允许上传，杜绝"基于旧数据推送"。
 * 4. 记录级 Last-Write-Wins：每条记录带 updated_at，新时间戳覆盖旧时间戳。
 * 5. 播放进度回退保护：如果某条记录时间戳更新、但播放进度比另一端明显倒退
 *    （超过 regressionThresholdSec，默认 60s），判定为"带着旧进度观看"的脏数据，
 *    保留进度更靠前的那条，并输出警告日志。
 * 6. 上传使用 If-Match / ETag 乐观锁；收到 412 说明远端刚被其他设备更新，
 *    自动重新拉取合并后重试（最多 3 次）。
 * 7. 删除通过墓碑记录（deleted: true）同步，避免删除被旧数据复活。
 *
 * 远端文档格式（同步到 WebDAV 服务器上的一个 JSON 文件）：
 * {
 *   "app": "koreplay-sync",
 *   "schema": 1,
 *   "device_id": "...",
 *   "device_name": "...",
 *   "updated_at": "ISO 时间戳",
 *   "records": {
 *     "media-123": {
 *       "updated_at": "ISO",
 *       "device_id": "...",
 *       "device_name": "平板",
 *       "deleted": false,
 *       "data": { "kind": "progress", "position": 2734, ... }
 *     }
 *   }
 * }
 */

const DEFAULT_INTERVAL_MS = 10_000;

/**
 * 同步范围（APK 设置页中供用户勾选）：
 * - history  观影历史（看完的记录、评分等）
 * - progress 播放进度（看到第几秒）
 * - config   应用配置 / 全量数据（播放器设置、收藏、数据源配置等）
 * 记录通过 record.scope 归入某一范围；用户关闭某范围后，该范围的记录
 * 既不上传也不拉取，仅保留在本机。
 */
export const SYNC_SCOPES = ['history', 'progress', 'config'];

export class WebDAVSyncError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'WebDAVSyncError';
    this.code = code;
    this.cause = cause;
  }
}

function nowISO() {
  return new Date().toISOString();
}

function defaultDeviceId() {
  let id = null;
  try {
    id = localStorage.getItem('koreplay.sync.deviceId');
  } catch { /* 无 localStorage 时忽略 */ }
  if (!id) {
    id = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : 'dev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    try { localStorage.setItem('koreplay.sync.deviceId', id); } catch { /* 忽略 */ }
  }
  return id;
}

export class WebDAVSync {
  /**
   * @param {object} opts
   * @param {string}  opts.url                    WebDAV 上的同步文件完整地址（如 https://dav.example.com/dav/koreplay/sync.json）
   * @param {string} [opts.username]              WebDAV 用户名（Basic Auth）
   * @param {string} [opts.password]              WebDAV 密码/应用密码
   * @param {string} [opts.deviceName]            设备显示名（如 "平板"、"手机"）
   * @param {string} [opts.deviceId]              设备唯一 ID，默认自动生成并持久化
   * @param {number} [opts.intervalMs=10000]      自动同步间隔，默认 10 秒
   * @param {boolean}[opts.syncOnChange=true]     本地数据变动后除 10s 循环外再尽快触发一次同步（防脏窗口）
   * @param {number} [opts.regressionThresholdSec=60] 进度回退保护阈值（秒）
   * @param {object} [opts.storage]              持久化适配器，默认 localStorage
   * @param {string} [opts.storageKey]            本地记录存储键名
   * @param {(msg: string, level?: string) => void} [opts.onLog]   日志回调
   * @param {(status: object) => void} [opts.onStatus]           状态回调
   * @param {() => void} [opts.onRecordsChange]  记录变化回调（远端合并或本地写入后触发）
   */
  constructor(opts = {}) {
    this.url = opts.url || '';
    this.username = opts.username || '';
    this.password = opts.password || '';
    this.deviceId = opts.deviceId || defaultDeviceId();
    this.deviceName = opts.deviceName || '';
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.syncOnChange = opts.syncOnChange ?? true;
    this.regressionThresholdSec = opts.regressionThresholdSec ?? 60;
    this.enabledScopes = new Set(opts.enabledScopes || ['history', 'progress']);
    this.storage = opts.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    this.storageKey = opts.storageKey || 'koreplay.sync.records';
    this.onLog = opts.onLog || (() => {});
    this.onStatus = opts.onStatus || (() => {});
    this.onRecordsChange = opts.onRecordsChange || (() => {});

    this.records = {};          // key -> record
    this._dirty = false;        // 本地有未上传改动
    this._lastRemoteMtime = null;   // Date，上次见到的远端更新时间
    this._lastRemoteEtag = null;
    this._timer = null;
    this._debounceTimer = null;
    this._syncing = false;
    this._load();
  }

  // ---------------------------------------------------------------- 配置

  setCredentials({ url, username, password, deviceName } = {}) {
    if (url !== undefined) {
      this.url = url;
      // 换了远端地址，重置远端状态
      this._lastRemoteMtime = null;
      this._lastRemoteEtag = null;
    }
    if (username !== undefined) this.username = username;
    if (password !== undefined) this.password = password;
    if (deviceName !== undefined) this.deviceName = deviceName;
  }

  /**
   * 设置启用的同步范围（对应 APK 设置页的"同步内容"勾选）。
   * 传入 SYNC_SCOPES 的子集，如 ['history', 'progress']。
   * 关闭的范围不再上传/拉取；改动通常会减少上传内容，无需立即同步。
   */
  setScopes(scopes) {
    const valid = (scopes || []).filter((s) => SYNC_SCOPES.includes(s));
    this.enabledScopes = new Set(valid);
    this.log(`同步范围已更新：${valid.length ? valid.join(' / ') : '（全部关闭，不会同步任何内容）'}`);
  }

  isScopeEnabled(scope) {
    return this.enabledScopes.has(scope || 'history');
  }

  // ---------------------------------------------------------- 记录操作（本地）

  /**
   * 写入/更新一条记录并标记本地为脏。
   * @param {string} key      记录键（如媒体 ID）
   * @param {object} data     记录数据；播放进度建议 { kind: 'progress', position: 秒, duration: 秒, ... }
   * @param {object} [o]      { updatedAt?: ISO, force?: boolean, scope?: 'history'|'progress'|'config' }
   *  - scope 决定该记录归属的同步范围，默认 'history'；
   *  - 播放进度默认带"回退保护"：新写入的进度若比本地已知进度倒退超过阈值，
   *    会拒绝写入并告警（force: true 可越过，用于用户主动回退/重看）。
   */
  upsert(key, data, o = {}) {
    if (!key) throw new WebDAVSyncError('bad-key', '记录 key 不能为空');
    const prev = this.records[key];
    const updatedAt = o.updatedAt || nowISO();
    const scope = o.scope || (data && data.kind === 'progress' ? 'progress' : 'history');

    // 进度回退保护（本地侧）：避免本设备用陈旧界面数据把已知的新进度改小
    if (
      !o.force && prev && prev.data && data &&
      prev.data.kind === 'progress' && data.kind === 'progress' &&
      typeof prev.data.position === 'number' && typeof data.position === 'number'
    ) {
      const back = prev.data.position - data.position;
      if (back > this.regressionThresholdSec) {
        this.log(`拒绝写入：${key} 进度回退 ${Math.round(back)}s（已有 ${prev.data.position}s -> 想写 ${data.position}s）。如为主动回退请传 force: true`, 'warn');
        return false;
      }
    }

    this.records[key] = {
      updated_at: updatedAt,
      device_id: this.deviceId,
      device_name: this.deviceName,
      deleted: false,
      scope,
      data,
    };
    this._dirty = true;
    this._persist();
    this.onRecordsChange();
    if (this.syncOnChange) this.scheduleSyncSoon();
    return true;
  }

  /** 删除一条记录（生成墓碑，随下次同步传播；沿用原记录的 scope） */
  remove(key) {
    const prev = this.records[key];
    this.records[key] = {
      updated_at: nowISO(),
      device_id: this.deviceId,
      device_name: this.deviceName,
      deleted: true,
      scope: (prev && prev.scope) || 'history',
    };
    this._dirty = true;
    this._persist();
    this.onRecordsChange();
    if (this.syncOnChange) this.scheduleSyncSoon();
    return prev != null;
  }

  getAllRecords() {
    return { ...this.records };
  }

  // ---------------------------------------------------------------- 循环控制

  /** 启动自动同步（立即同步一次，然后每 intervalMs 一次） */
  start() {
    this.stop();
    this.log(`自动同步已启动，间隔 ${Math.round(this.intervalMs / 1000)}s`);
    this.syncNow({ reason: 'start' }).catch(() => {});
    this._timer = setInterval(() => {
      this.syncNow({ reason: 'interval' }).catch(() => {});
    }, this.intervalMs);
    this._setStatus({ running: true });
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    if (this._debounceTimer) { clearTimeout(this._debounceTimer); this._debounceTimer = null; }
    this._setStatus({ running: false });
  }

  /** 本地变动后尽快同步一次（防抖 800ms，不突破 10s 循环的语义，只是提前） */
  scheduleSyncSoon() {
    if (!this._timer) return; // 未启动自动同步时不在后台偷偷跑
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      this.syncNow({ reason: 'change' }).catch(() => {});
    }, 800);
  }

  // ---------------------------------------------------------------- 核心：同步

  /**
   * 执行一次同步。流程：
   *   PROPFIND（拿远端 Last-Modified/ETag）
   *   -> 远端有更新 -> GET 下载 -> 合并进本地（含进度回退保护）
   *   -> 本地是脏的 -> PUT 上传（If-Match 乐观锁；412 则回到开头重新拉取合并，最多 3 次）
   */
  async syncNow({ reason = 'manual' } = {}) {
    if (!this.url) throw new WebDAVSyncError('no-url', '未配置 WebDAV 同步地址');
    if (this._syncing) {
      this.log('上一次同步尚未结束，本次跳过（10s 循环会继续尝试）');
      return { skipped: true };
    }
    this._syncing = true;
    this._setStatus({ syncing: true, lastReason: reason });
    const t0 = Date.now();
    try {
      let pulled = false, pushed = false;
      for (let attempt = 1; attempt <= 3; attempt++) {
        // 1. 对比远端更新时间
        const info = await this._stat();
        const remoteChanged = info.exists && (
          !this._lastRemoteMtime ||
          !info.mtime ||
          info.mtime.getTime() !== this._lastRemoteMtime.getTime() ||
          (info.etag && this._lastRemoteEtag && info.etag !== this._lastRemoteEtag)
        );

        // 2. 远端有更新 -> 先拉取合并
        if (remoteChanged) {
          const doc = await this._download();
          this._lastRemoteMtime = info.mtime || null;
          this._lastRemoteEtag = info.etag || null;
          this._merge(doc.records || {});
          pulled = true;
        }

        // 3. 本地干净 -> 结束（可能只拉取了远端更新）
        if (!this._dirty) {
          const dt = Date.now() - t0;
          this._setStatus({ syncing: false, lastSyncAt: nowISO(), ok: true });
          this.log(remoteChanged
            ? `已拉取远端更新并合并（${dt}ms）`
            : `远端无更新，本地无改动，跳过上传（${dt}ms）`);
          return { pulled, pushed: false, skipped: false };
        }

        // 4. 本地是脏的 -> 上传（先拉后推已保证基于最新远端数据）
        const doc = this._buildDoc();
        try {
          await this._upload(doc, info.exists ? info.etag : null);
        } catch (err) {
          if (err && err.status === 412) {
            this.log(`远端刚被其他设备更新（ETag 过期），重新拉取合并后重试（第 ${attempt} 次）`, 'warn');
            this._lastRemoteMtime = null; // 强制下轮重新下载
            continue;
          }
          throw err;
        }

        // 5. 上传成功，刷新远端状态（重新 PROPFIND 取权威 mtime）
        const after = await this._stat();
        this._lastRemoteMtime = after.exists ? (after.mtime || null) : null;
        this._lastRemoteEtag = after.exists ? (after.etag || null) : null;
        this._dirty = false;
        this._persist();
        pushed = true;
        const dt = Date.now() - t0;
        this._setStatus({ syncing: false, lastSyncAt: nowISO(), ok: true });
        this.log(pulled
          ? `已合并远端更新并上传本地改动（${dt}ms）`
          : `已上传本地改动（${dt}ms）`);
        return { pulled, pushed, skipped: false };
      }
      throw new WebDAVSyncError('conflict-loop', '连续 3 次检测到远端被其他设备更新，本轮放弃，等待下个周期重试');
    } catch (err) {
      this._setStatus({ syncing: false, ok: false, lastError: String(err && err.message || err) });
      this.log(`同步失败：${err && err.message || err}`, 'error');
      throw err;
    } finally {
      this._syncing = false;
    }
  }

  /** 连接测试：确认地址可达、凭据有效、文件可读写 */
  async testConnection() {
    if (!this.url) throw new WebDAVSyncError('no-url', '未配置 WebDAV 同步地址');
    const info = await this._stat();
    const head = info.exists
      ? `远端文件已存在（最后更新：${info.mtime ? info.mtime.toLocaleString() : '未知'}）`
      : '远端文件不存在（首次同步时会自动创建）';
    return { exists: info.exists, mtime: info.mtime, etag: info.etag, message: `连接成功。${head}` };
  }

  // ---------------------------------------------------------------- 合并（含回退保护）

  /**
   * 将远端记录合并进本地。规则：
   * - 本地缺失 -> 直接采用远端
   * - 双方都有 -> updated_at 新者胜（Last-Write-Wins）
   * - 播放进度回退保护：若"时间戳新的那条"进度反而明显更旧（差值超过阈值），
   *   改为保留进度更靠前的一条，并告警 —— 这就是防止"平板带旧进度覆盖手机新进度"的关键。
   * - 墓碑（deleted）同样按时间戳参与比较，保证删除能传播且不被旧数据复活。
   */
  _merge(remoteRecords) {
    const decisions = [];
    for (const key of Object.keys(remoteRecords)) {
      const r = remoteRecords[key];
      if (!r || !r.updated_at) continue;
      // 用户关闭的范围：远端记录不拉取、不覆盖本地
      if (!this.isScopeEnabled(r.scope)) continue;
      const l = this.records[key];

      if (!l) {
        this.records[key] = r;
        decisions.push([key, '采用远端（本地无此记录）']);
        continue;
      }
      if (l.updated_at === r.updated_at && l.device_id === r.device_id) continue; // 同一条记录

      let winner = (r.updated_at >= l.updated_at) ? r : l;
      let loser = (winner === r) ? l : r;
      let note = `LWW（远端 ${r.updated_at} vs 本地 ${l.updated_at}）`;

      // 进度回退保护
      const wd = winner.data, ld = loser.data;
      if (
        !winner.deleted && !loser.deleted &&
        wd && ld && wd.kind === 'progress' && ld.kind === 'progress' &&
        typeof wd.position === 'number' && typeof ld.position === 'number'
      ) {
        const back = ld.position - wd.position;
        if (back > this.regressionThresholdSec) {
          const byPos = (ld.position >= wd.position) ? loser : winner;
          this.log(`⚠ 检测到 ${key} 进度回退：时间戳更新的记录进度为 ${wd.position}s，比另一条 ${ld.position}s 倒退 ${Math.round(back)}s，已保留更靠前的进度`, 'warn');
          winner = byPos;
          note = '进度回退保护（保留更靠前进度）';
        }
      }

      if (winner !== l) {
        this.records[key] = winner;
        decisions.push([key, note]);
      } else {
        decisions.push([key, `保留本地（${note}）`]);
      }
    }

    if (decisions.length) {
      this._persist();
      this.onRecordsChange();
      for (const [key, why] of decisions) this.log(`合并 ${key}：${why}`);
    }
    return decisions;
  }

  _buildDoc() {
    // 只上传用户勾选启用的同步范围
    const records = {};
    for (const [key, rec] of Object.entries(this.records)) {
      if (this.isScopeEnabled(rec.scope)) records[key] = rec;
    }
    return {
      app: 'koreplay-sync',
      schema: 1,
      device_id: this.deviceId,
      device_name: this.deviceName,
      enabled_scopes: [...this.enabledScopes],
      updated_at: nowISO(),
      records,
    };
  }

  // ---------------------------------------------------------------- WebDAV 传输

  _authHeaders(extra = {}) {
    const h = { ...extra };
    if (this.username || this.password) {
      const token = btoa(unescape(encodeURIComponent(`${this.username}:${this.password}`)));
      h['Authorization'] = `Basic ${token}`;
    }
    return h;
  }

  /** PROPFIND Depth:0 —— 只拿元信息（Last-Modified / ETag），不下载文件本体 */
  async _stat() {
    let res;
    try {
      res = await fetch(this.url, {
        method: 'PROPFIND',
        headers: this._authHeaders({ 'Depth': '0' }),
      });
    } catch (err) {
      throw new WebDAVSyncError('network', `无法访问 WebDAV 服务器（网络错误或 CORS 拦截）：${err.message}`, err);
    }
    if (res.status === 404) return { exists: false };
    if (res.status === 401) throw new WebDAVSyncError('auth', 'WebDAV 认证失败（401），请检查用户名/应用密码');
    if (!res.ok && res.status !== 207) {
      throw new WebDAVSyncError('propfind', `PROPFIND 失败：HTTP ${res.status}`);
    }
    const text = await res.text();
    let mtime = null, etag = null;
    try {
      const xml = new DOMParser().parseFromString(text, 'application/xml');
      const pick = (name) => {
        const els = xml.getElementsByTagNameNS('*', name);
        return els.length ? els[0].textContent.trim() : null;
      };
      const lm = pick('getlastmodified');
      if (lm) { const d = new Date(lm); if (!isNaN(d)) mtime = d; }
      etag = pick('getetag');
    } catch { /* 解析失败时视为无元信息 */ }
    return { exists: true, mtime, etag };
  }

  async _download() {
    const res = await fetch(this.url, { method: 'GET', headers: this._authHeaders() });
    if (res.status === 404) return null;
    if (res.status === 401) throw new WebDAVSyncError('auth', 'WebDAV 认证失败（401）');
    if (!res.ok) throw new WebDAVSyncError('download', `下载失败：HTTP ${res.status}`);
    let doc;
    try {
      doc = JSON.parse(await res.text());
    } catch (err) {
      throw new WebDAVSyncError('bad-doc', '远端文件不是有效的同步 JSON', err);
    }
    if (!doc || doc.app !== 'koreplay-sync') {
      throw new WebDAVSyncError('bad-doc', '远端文件不是 Koreplay 同步文档（app 字段不匹配），已中止以防覆盖未知数据');
    }
    return doc;
  }

  async _upload(doc, etag) {
    const headers = this._authHeaders({
      'Content-Type': 'application/json; charset=utf-8',
    });
    // 乐观锁：仅当远端仍是刚才看到的样子时才允许覆盖
    if (etag) headers['If-Match'] = etag;
    let res;
    try {
      res = await fetch(this.url, {
        method: 'PUT',
        headers,
        body: JSON.stringify(doc, null, 2),
      });
    } catch (err) {
      throw new WebDAVSyncError('network', `上传失败（网络错误或 CORS 拦截）：${err.message}`, err);
    }
    if (res.status === 412) {
      const e = new WebDAVSyncError('conflict', '远端已被其他设备更新（412 Precondition Failed）');
      e.status = 412;
      throw e;
    }
    if (res.status === 401) throw new WebDAVSyncError('auth', 'WebDAV 认证失败（401）');
    if (!res.ok && res.status !== 201 && res.status !== 204) {
      throw new WebDAVSyncError('upload', `上传失败：HTTP ${res.status}`);
    }
    return res;
  }

  // ---------------------------------------------------------------- 持久化 / 日志

  _load() {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved && typeof saved === 'object') {
        this.records = saved.records || {};
        this._dirty = !!saved.dirty;
      }
    } catch (err) {
      this.log(`本地记录加载失败：${err.message}`, 'warn');
    }
  }

  _persist() {
    if (!this.storage) return;
    try {
      this.storage.setItem(this.storageKey, JSON.stringify({
        records: this.records,
        dirty: this._dirty,
      }));
    } catch { /* 存储不可用时忽略 */ }
  }

  log(msg, level = 'info') {
    this.onLog({ at: nowISO(), level, msg });
  }

  _setStatus(patch) {
    this.onStatus({ running: !!this._timer, syncing: this._syncing, ...patch });
  }
}
