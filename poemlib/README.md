# 诗词歌赋本地文本库（poemlib）

原 chinese-poetry@1.4.1 语料从易失的 `~\.cache\incorpus\` 整体迁入本目录，
旧路径已用 junction 指回这里，`jdread-dashboard/work/` 下所有校验脚本**零改动**继续可用。

```
poemlib/
├── corpus/chinese-poetry/   ← 语料本体（335 MB，唯一物理副本）
├── deps/opencc-js/          ← 繁→简转换器（校验脚本经 junction 使用）
├── pool/诗句池.txt|json      ← 屏上在用的 800 条对句（从 worker/src/poems.js 导出）
├── tools/count.mjs          ← 清点脚本（重跑刷新 inventory.json）
├── tools/export-pool.mjs    ← 池导出脚本（poems.js 变更后重跑）
└── inventory.json           ← 逐库篇数/作者数/体积清单
```

## 库里有什么（2026-12-04 实测清点）

| 目录 | 内容 | 规模 | 备注 |
|---|---|---|---|
| `json/` | **全唐诗** 57,607 篇 / 3,663 人；**全宋诗** 254,248 篇 / 8,934 人 | 144 MB | 简体，`poet.tang.*` / `poet.song.*` 分片 |
| `ci/` | **宋词** 21,050 首 / 1,490 人 | 16 MB | 简体分片 + ci.db |
| `yuanqu/` | **元曲** 11,057 篇 / 233 人 | 4 MB | 简体单文件 |
| `wudai/huajianji` | **花间集** 447 首 | 0.2 MB | 繁体按卷 |
| `wudai/nantang` | **南唐二主词** 45 首 | 0.1 MB | 繁体 |
| `shijing/` | **诗经** 305 篇 | 0.2 MB | 简体 |
| `lunyu/` `sishuwujing/` | 论语 20 章、大学/中庸/孟子 | 0.3 MB | 论语简体，四书繁体 |
| `mengxue/` | 蒙学 13 种（千字文/三字经/唐诗三百首/千家诗/声律启蒙/古文观止…） | 1 MB | 繁体 |
| `caocaoshiji/` `youmengying/` | 曹操诗集 26 首、幽梦影 219 则 | 0.1 MB | 简体 |
| `strains/json/` | **宋诗声谱** 254,248 首的平仄标注（含○？残字） | 105 MB | 按 id 对齐全宋诗，不是正文 |
| `rank/` | 诗人/词人评分排行附属数据 | 65 MB | 校验工具不读它 |

语料只收到宋：元曲/明清/现代诗在语料里必然查不到，这类句子要单独人工确认（不算校验失败）。

## 校验工具链（都在 `jdread-dashboard/work/`）

- `extract.mjs {a,t,f}` —— 按 作者/篇名/首句关键词 从语料**原样**取对句；屏上的句子一律从这里来，不许凭记忆抄。
- `verify-poems.mjs` —— 全池校验，输出 OK/RUN/ATTRIB/VARIANT/NEAR/OUTSIDE/BAD。
- `fuzzy.mjs` / `badclass.mjs` —— 对 BAD 做一字之差归因、区分"语料没收这位作者"和"句子真查不到"。
- 预建索引 `work/corpus-index.json`（459 MB，couplets 283 万 / lineHits 304 万）是 Map 序列化数组，
  必须 `new Map(raw.lineHits)` 用；加载要 `NODE_OPTIONS=--max-old-space-size=6144`。
- 本机无全局 node，统一用 `jdread-dashboard/runtime/node.exe`。
- 路径兼容 junction：`~\.cache\incorpus\x\package\chinese-poetry` → 本库 `corpus/chinese-poetry`；
  `~\.cache\incorpus\occ\package` → 本库 `deps/opencc-js`。junction 没了就按上面两条重建。

## 诗句池口径

- 800 条 = 教材必背 716 + 冷门佳作 84；**数组顺序即下标，参与当天抽句，不能重排**，扩池只在装配步 concat + 按上句去重。
- 自用不商用：作者过世未满 50 年的现代诗照收，但**只取教材里那一两句，不整段抄**。
- 改完 `poems.js` 必须重启 `worker/dev-server.mjs`（静态 import 不热更），并重跑 `export-pool.mjs` 刷新本目录导出。
