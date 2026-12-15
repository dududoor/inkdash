# InkDash · JDRead1 墨水屏信息大屏

把一台闲置的 JDRead1 电纸书（Android 4.4、1072×1448 墨水屏）改造成一块**常驻家庭信息大屏**：新闻、服务额度、天气、农历黄历、诗词、倒计时、打卡、二维码全部排在一屏里，内容由电脑上的一个小后端定时聚合好，电纸书只负责"照单画画"。

![实机整屏截图](jdread-dashboard/docs/img/screen-info.png)

完整的使用与原理说明在 **[jdread-dashboard/README.md](jdread-dashboard/README.md)**（616 行，面向不会编程的使用者）。这个文件只告诉你仓库怎么读。

## 三块拼图

| 组成 | 位置 | 干什么 |
| --- | --- | --- |
| 本机后端 | `jdread-dashboard/worker/`（`dev-server.mjs`，端口 8787） | 抓 RSS 新闻、豆瓣片单与短评、天气、各家额度接口、热榜，清洗后**在电脑端把版面坐标算好**，写成一份 `screen.json` |
| 设备端 APK | `jdread-dashboard/app/` | 每 300 秒拉一次快照并比 hash：一样就一次屏都不刷；有带子变了只局刷那几条（REAGL，快、不闪黑）；每天 6 / 12 / 18 点各整刷一次去残影 |
| 可选云端 | `jdread-dashboard/worker/` 同一份代码 | 部署到 EdgeOne Makers 后本机可以关机；单向历由云端按天预取图，设备本地缓存未来约一个月 |

## 目录怎么读

| 路径 | 内容 |
| --- | --- |
| `jdread-dashboard/README.md` | **主文档**：能干什么、怎么跑起来、日常使用、配置后台逐项指南、故障自查表、上云手册 |
| `jdread-dashboard/docs/img/` | 主文档配图，2026-12-15 在真机上重拍 |
| `jdread-dashboard/app/` | Android 4.4 源码与 `build.sh` 打包脚本 |
| `jdread-dashboard/worker/` | Node 后端 / 边缘函数，含配置后台 `admin.html` |
| `jdread-dashboard/docs/` | 上云等操作手册 |
| `poemlib/` | 诗词语料的入库与校验工具；语料本体（335 MB）不随仓库分发，见 `poemlib/README.md` |

## 动手前需要知道的三件事

- **签名密钥不在仓库里。** `app/build.sh` 用的口令是 Android SDK 示例 keystore 的默认值，请自己生成 keystore 并改掉它。证书一变就只能卸载重装，而卸载会连带清掉设备上的单向历缓存、熄屏令牌、云端地址，重新弄很麻烦。
- **只有"开机图"那一步需要 root。** 它是写 eMMC 裸区，也是全项目唯一需要 root 的操作；传图、改配置、日常使用全程不碰 adb。
- **文档里的地址是占位值。** `board.example.com`、`192.0.2.x`、`示例城市` 都是脱敏替换，照抄前先换成你自己的域名、内网地址和城市。

## 镜像

同一份内容同时放在 https://github.com/dududoor/inkdash 和 https://gitee.com/dududoor/inkdash ，国内走 Gitee 更快。
