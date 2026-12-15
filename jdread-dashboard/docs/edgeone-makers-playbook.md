# EdgeOne Makers 上云 + 免费域名 可复用手册

> 首次验证：2026-10-30，JDRead1 墨水屏信息大屏（`board.example.com`）。
> 适用：任何"必须 7×24 在线、单轮要跑几秒 CPU、要存几 MB 图片或 JSON"的个人小服务。
> 全流程在免费额度内完成，不买域名、不备案、不绑卡。

---

## 0. 一句话结论

**EdgeOne Makers 云函数（Node 20）+ Blob 存储 + DigitalPlat 免费二级域 + cron-job.org 外部定时。**
平台自带的 `schedules` 会让整批云函数静默不部署（全站 404），定时必须外挂。

---

## 1. 平台选型（为什么是云函数）

| 方案 | 限制 | 结论 |
| --- | --- | --- |
| Cloudflare Workers 免费版 | 每次调用 10ms CPU | ✗ 一轮聚合实测 0.73 CPU 秒，差两个数量级 |
| EdgeOne 边缘函数 | 200ms CPU/次、循环上限 10 万次、控制台调用 ≤20 次 | ✗ 拉十几家源必然超限 |
| **EdgeOne 云函数（Node 20）** | 100 万次/月、50 万 GB·秒/月、30–120 秒超时 | ✓ |
| Cloudflare Pages Functions | 与 Workers 同额 | ✗ |

存储：

- EdgeOne **KV 只对边缘函数开放**，且单值 1MB（图片动辄 1.2MB，装不下）。
- 用 **Blob**：单值 25MB、总量 1GB、免费。
- 必须 `consistency: 'strong'`。默认最终一致，写入后 60 秒内可能读到旧值（"刚传的图被旧快照吞掉" 这类怪事就是这么来的）。

---

## 2. 部署包结构：一目录到底

```
proj/
├─ edgeone.json                  唯一放在根上的文件
└─ cloud-functions/
   ├─ [[default]].js             全站唯一入口（目录即路由，[[default]] 兜住所有路径）
   └─ lib/
      ├─ <业务代码>/              从原 worker 原样拷
      ├─ admin-html.mjs          后台单页编译成 `const HTML = "…"` 字符串
      ├─ kv-blob.mjs             KV 语义 → Blob 适配
      ├─ kv-file.mjs             本机联调用的磁盘实现（动态 import，云端不加载 node:fs）
      ├─ env.mjs                 拼 env（DB / ASSETS / 口令）
      └─ vendor/<sdk>.cjs        第三方 SDK 原样内联
```

四条硬规矩：

1. **根目录除 `edgeone.json` 外一个文件都别放**。平台的静态文件路由优先于函数路由，根上放 `admin.html`、`package.json`、`README.md` 等于把这些文件公开成静态站，源码/配置直接可下载。
2. **依赖全部内联**，不声明 `dependencies`。部署端不需要 `npm install`，少一个失败点。
3. **单页后台编译成字符串**，由 `env.ASSETS` 从内存返回，不依赖"静态资源 vs 函数"的优先级（各平台规则不同，踩过就够）。
4. **zip 条目必须是正斜杠**。`Compress-Archive` 会写反斜杠，控制台拒收"文件名称包含非法字符"；用 .NET `ZipFile.CreateEntryFromFile` 并替换 `\` → `/`。

---

## 3. edgeone.json（最小可用）

```json
{
  "cloudFunctions": {
    "nodejs": { "maxDuration": 60 },
    "mainlandRegions": ["ap-guangzhou"]
  }
}
```

- `mainlandRegions` 只放国内地域（如 `ap-guangzhou`）。`overseasRegions` 只接受平台给定的境外 id，写国内地域进去会直接 Build error。
- **不要写 `schedules`**（见第 7 节）。也不要写 `includeFiles`。

---

## 4. Blob 适配要点

```js
import { getStore } from './vendor/pages-blob.cjs';
const store = getStore({ name: '<bucket名>', consistency: 'strong' });
```

- npm 包名是 `@edgeone/pages-blob`（官方文档写 `@tencent/pages-blob`，npm 上不存在）。
- 键会被当目录处理，冒号不安全。若业务键形如 `calcache:<day>`，做一次可逆映射：`:` ↔ `/`（只有第一段是前缀，所以可逆）。
- `list({ prefix })` 返回 `{ blobs:[{ key }] }`，需要对 key 做反映射。

---

## 5. 环境变量与鉴权（最容易查不出来的一处）

```js
const vars = Object.assign({},
  (globalThis.process && globalThis.process.env) || {},   // 云函数常见
  (context && context.env) || {});                        // Pages Functions 风格
```

- **只读 `context.env` 会拿到空口令**，症状：管理接口恒 401，只读接口却正常，看起来像"口令写错了"。
- 环境变量改完**必须重新部署**才生效（控制台原话："变更将在下一次部署时生效"）。注意别把 `ADMIN_TOKEN=` 前缀一起写进"变量值"。
- 建议在健康检查里放一个**只报状态不报值**的字段，例如 `auth: "token" | "locked" | "open"`：
  `locked` = 变量没进函数（查变量名 / 是否重新部署）；`token` = 变量到了，剩下只可能值不对。
- 口令要随机长串。用设备序列号、项目名、日期这类可猜值等于没设防。
- 口令交接走**文件**（如 `work/_tmp/token.txt`），不贴聊天、不进命令行参数（会进 shell 历史）。脚本同时兼容 `ADMIN_TOKEN=xxx` 与 `https://…/admin?t=xxx` 两种写法。
- **env 必须白名单透传**：本项目的 `cloud-functions/lib/env.mjs` 只把认识的变量拼进 `env`。给函数新增一个上游凭证（如和风 `QWEATHER_HOST/KID/UID/SUB/KEY_DER`）时，光在控制台加变量不够，还得在 `work/edgeone-build-v2.mjs` 的模板里补一行——漏了的表现是功能静默退回免费源，控制台一切正常。**私钥这类长值别直接粘 PEM**：控制台会把超长/多行值拆成新的变量行（实测 base64 也能触发），把 PKCS#8 DER 压成 64 字符 base64url 再当普通短串粘，最省事。

---

## 6. 免费域名（能过"备案墙"的那条路）

### 6.1 关键前提：加速区域是**项目级**的

- 项目创建时选「中国大陆可用区」或「全球可用区（含中国大陆）」→ 加域名时强校验 ICP 备案，未备案直接拒："检测到当前域名未在工信部备案，将无法被顺利添加"。
- 在"添加域名"弹窗里选「不含中国大陆」**没用**，判定看的是项目创建时的选择。
- 免费二级域（`.example.com`、`.eu.org` 等）永远无法备案（备案要求实名持有一级域）。
- **所以建项目时就选「全球可用区（不含中国大陆）」**，之后基本改不了。

### 6.2 免费域名：DigitalPlat（`example.com`）

- 站点：`dash.domain.example.org`，GitHub 账号登录；免费注册 `xxx.example.com`（前缀带 `-` 不让注册）。
- 自带 DNS 面板：默认两条 NS `dns1/dns2.example.org`，可直接加记录，**不需要把 NS 换到 Cloudflare**。
- 国内可达性一般：部分地区解析质量普通，但对 CDN 回源足够。

> 其它免费域名实测结论（2026-10-30，国内出口 curl）：`freedns.afraid.org` 超时不通；`duckdns.org` 不通；`cloudns.net` 免费 Zone 被风控拒（IP 高滥用率）；`dynv6.com` 只有 A/AAAA/TXT、**没有 CNAME**，用不了；`nic.eu.org` 可作备选（人工审核 3–7 天）。国内没有免费域名供应商。

### 6.3 绑定三步

1. **归属验证 TXT**：名字 `edgeonereclaim.<子域>`（如 `board`），值是控制台给的随机串。**验证通过后不能删**，删了会判成域名不属于你；与 CNAME 共存没问题。
2. **CNAME**：目标是控制台「域名管理」列表里显示的真实值（形如 `xxx.pages.dnsoe4.com`），不是"EdgeOne 目标"这种占位说明。
   - DigitalPlat 的记录值**不带结尾点时自动补 zone**。所以要写完整单份：`board.example.com.pages.dnsoe4.com.`
   - 写成 `board…`（相对名）+ 带 zone 的值，或者把 zone 再拼一遍，就会得到 `…dnsoe4.com.<zone>` 这种双份，永远不生效。
3. **证书**：CNAME 生效 ≠ 能用。还要在「域名管理」里单独申请免费 DV 证书（TrustAsia），签发前 HTTPS 必报 `SEC_E_WRONG_PRINCIPAL` 类错误。

### 6.4 预览域名不能用于轮询

预览链是 `eo_token` + `eo_time` 签名，302 后种 3 小时 cookie，且每次部署换子域。设备/机器人要长期拉取必须绑自定义域名。

---

## 7. 定时：外部 cron-job.org

**平台 `schedules` 是雷**：在 `edgeone.json` 里只要出现 `schedules`，整批云函数**静默不部署**，所有路由 404，控制台不报任何错。两次复现（一次指向函数内路径，一次真建了 `cloud-functions/tick.js` + `path:/tick`）→ 与路径、文件是否存在无关。控制台也没有独立"定时任务"入口。

替代方案：

- 入口：函数里保留 `POST /api/cron/tick`，内部串上业务定时逻辑。
- 外部：cron-job.org（免费）建任务，每 10 分钟 POST 到 `https://<域名>/api/cron/tick`。
- 兜底：函数内"5 分钟内跑过就返回 429"，防止被乱刷把上游站点打爆。
- 健康判据：暴露 `ageSec`（快照距今秒数），看它是否总在周期内回落——比日志可靠。

---

## 8. 上线清单（8 步）

1. 生成部署包（本地脚本产出 `proj-cloud/`）。
2. 打 zip（正斜杠条目）。
3. Makers 控制台新建项目，加速区域选「全球可用区（不含中国大陆）」，直接上传 zip。
4. 配环境变量（随机长口令，**改完重新部署**）。
5. 验函数：`GET /api/health` 200 且 `auth` 正确；`GET /data.json` 200。
6. 绑域名：TXT → CNAME → 免费 DV 证书。
7. 挂外部定时（cron-job.org），观察 `ageSec` 回落。
8. 迁移数据/配置（见第 9 节），再切客户端流量。

---

## 9. 数据与配置迁移

- **只迁配置**：直接对目标站 `POST /api/config?t=<口令>`，把源站 `GET /api/config` 的 JSON 推过去；先做逐项 diff 再推。
- **迁整包数据**（图片、大对象）：用 EdgeOne API Token + 项目 ID 走 Blob 批量写入；先 `--dry-run`。
- 迁移脚本要做的三件事：① 逐项 diff 打印（人眼确认）② 写入 ③ 轮询目标快照直到关键字段（地点、地址、版本号）对齐，别只看 HTTP 200。

---

## 10. 排错表

| 症状 | 最可能原因 | 处置 |
| --- | --- | --- |
| 全站 404，构建日志却说成功 | `edgeone.json` 里有 `schedules` | 删掉，改外部定时 |
| 只有根路径 404 | 根目录放了静态文件（路由优先级） | 源码全收进 `cloud-functions/` |
| 管理接口 401，只读接口正常 | 环境变量没进函数 / 值不对 | 看 `/api/health` 的 `auth`；改完重新部署 |
| CNAME 显示已添加但不生效 | 值被自动补了一次 zone（双份域名） | 值只写单份 zone，结尾带点 |
| CNAME 通了但 HTTPS 报证书错 | 没申请 DV 证书 | 域名管理里申请免费证书 |
| `ageSec` 一直涨 | 外部定时没跑 / 函数被 404 | 手动 POST `/api/cron/tick` 看返回 |
| 上传图后立刻读还是旧的 | Blob 最终一致 | `consistency: 'strong'` |

---

## 11. 成本（2026-10 口径）

云函数 100 万次/月 + 50 万 GB·秒/月，Blob 1GB，自定义域名与 DV 证书免费。
每 10 分钟一轮 ≈ 每月 4300 次聚合 + 客户端轮询，完全在免费额度内；超额只会被限流，不会自动扣费。

---

## 12. 已知限制

- **无持久磁盘**：依赖本地目录的接口（备份落盘等）在云端应显式返回 501，不要假装成功。
- **多实例**：内存里的锁只在单实例内有效；并发改同一份快照会后者覆盖前者（概率低，代价一屏内容回退一轮）。
- **老客户端 TLS**：Android 4.4 等老系统证书库缺新根（如 DigiCert Global Root G2），HTTPS 可能握手失败；内容不含机密时可走 http，后台另用口令把关。
- **预览域名 3 小时**：不能给设备/机器人轮询。

---

## 13. 反面清单（别做）

- 别在 `edgeone.json` 写 `schedules`。
- 别把源码、`package.json`、说明文档放在工程根目录。
- 别用 `context.env` 单源读环境变量。
- 别把 `ADMIN_TOKEN=` 写进变量值；别用可猜口令；别把口令贴聊天或写进命令行。
- 别给设备轮询用预览域名。
- 别在没申请证书前就断言 HTTPS 不通（那是没签发，不是链的问题）。
- 别用 `Compress-Archive` 直接打这个包（反斜杠条目会被拒收）。
