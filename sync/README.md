# WebDAV 多设备同步（观影记录 / 全量数据）

本模块为 Koreplay 提供基于 WebDAV 的多设备数据同步能力，同步对象是"带时间戳的记录集合"——既可以是观影历史 / 播放进度，也可以扩展为全量数据（配置、收藏等），每条记录一个 key，互不干扰。

- 核心模块：`webdav-sync.js`（无依赖 ES Module）
- 联调演示页：`index.html`（可开两个标签页模拟平板 / 手机）

## 同步节奏

- 每 **10 秒**（`intervalMs`，可配）循环一次。
- 本地数据变动时，在 10s 循环之外尽快补一次同步（防抖 800ms，`syncOnChange` 可关）。

## 防覆盖机制（核心需求）

需求场景：平板早上看到 A 处 → 手机中午看到 B 处 → 下午平板没注意，带着旧进度 A 继续看了一会 → **绝不能把 A 附近的旧进度同步上去覆盖 B**。

四层防护：

### 1. 同步前对比远端更新时间

每次同步先 `PROPFIND`（Depth: 0）读取远端文件的 `Last-Modified` / `ETag`，与上次已知值对比：

- 远端没变且本地无脏数据 → 直接跳过，不下载不上传。
- 远端变了 → 先下载合并，**再**处理本地改动。

### 2. 先拉后推（Pull before Push）

本地有未上传改动（dirty）时，同步流程强制为：**下载远端 → 合并 → 上传合并结果**。任何设备都不允许基于"上次同步时的旧快照"直接推送。同时上传带 `If-Match: ETag` 乐观锁，远端在窗口期又被更新的话会收到 `412`，自动重新拉取合并后重试（最多 3 次）。

### 3. 记录级 Last-Write-Wins

每条记录带 `updated_at`（ISO 时间戳），合并时新时间戳胜出。没有全文件覆盖——不存在"整份旧档案覆盖整份新档案"的可能。

### 4. 播放进度回退保护（关键）

时间戳不是绝对可靠的：下午的平板把旧进度 A"继续看了几分钟"，会产生一条**时间戳更新、但进度位置更旧**的记录，纯 LWW 会选错。因此对 `kind === 'progress'` 的记录额外校验：

- 合并时：若时间戳更新的记录，其 `position` 比另一条**倒退超过阈值**（默认 60 秒，`regressionThresholdSec`），判定为"带着旧进度观看"的脏数据，**保留进度更靠前的一条**，并输出警告日志。
- 本地写入时：新写入的进度比本地已知进度倒退超阈值则拒绝写入（`force: true` 可越过，供用户主动回退/重看）。

> 倒退量小于阈值时视为正常操作（用户主动倒回十几秒重看），按时间戳正常处理。

### 其他约定

- **同步范围可选（APK 设置页选项）**：记录带 `scope` 字段，分 `history`（观影历史）、`progress`（播放进度）、`config`（应用配置/全量数据）三类。用户在设置里勾选后，**关闭的范围既不上传也不拉取**，仅保留在本机；默认开启观影历史 + 播放进度。API 用 `setScopes([...])` 切换。
- **删除**通过墓碑记录（`deleted: true`）传播，同样按时间戳比较，删除不会被旧设备复活。
- 远端文档带 `app: "koreplay-sync"` 标识，下载时校验，防止误覆盖非本模块写入的文件。
- 凭据使用 Basic Auth（推荐各服务的"应用密码"），本地记录持久化在 localStorage（可换适配器）。

## 远端文档格式

```json
{
  "app": "koreplay-sync",
  "schema": 1,
  "device_id": "…",
  "device_name": "平板",
  "updated_at": "2026-12-23T05:45:00.000Z",
  "records": {
    "media-1001": {
      "updated_at": "2026-12-23T04:12:00.000Z",
      "device_id": "…",
      "device_name": "手机",
      "deleted": false,
      "data": { "kind": "progress", "position": 4530, "duration": 86400 }
    }
  }
}
```

## API 速览

```js
import { WebDAVSync } from './webdav-sync.js';

const sync = new WebDAVSync({
  url: 'https://dav.example.com/dav/koreplay/sync.json',
  username: '…', password: '…',
  deviceName: '平板',
  intervalMs: 10_000,
  onLog: ({ msg, level }) => console.log(msg),
});

await sync.testConnection();   // 测试连通性
sync.upsert('media-1001', { kind: 'progress', position: 4530 });  // 写入进度
sync.start();                  // 启动 10s 循环
sync.syncNow();                // 手动立即同步
```

## 已知限制

- 浏览器直连第三方 WebDAV 可能被 CORS 拦截（演示页受此影响）；Koreplay 客户端内不受影响。
- `Last-Modified` 依赖 WebDAV 服务器实现，个别服务器精度不足时以 `ETag` 兜底对比。
- 同步文件为全量 JSON，记录量极大时可考虑分片，当前规模（观影记录）足够。
