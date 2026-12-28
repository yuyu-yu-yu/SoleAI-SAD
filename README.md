# SoleAI · 鞋类识图与比价

**系统分析与设计 · 2026 秋 · 第 27 组**

用户拍下鞋子，修正识别出的品牌或区域，再说“不要二手，200 元以内”。系统要在保留上一轮条件的同时缩小候选范围。选定尺码和店铺后，还要区分列表标价与实际到手价。

[学期记录与源码对照](docs/semester.md) · [A3 技术设计与实验方案](docs/a3-plan.md) · [实验记录模板](docs/experiment-record.md)

**答辩后进度**　原型已使用进程内缓存和部分数据库事务。Redis 共享缓存、商品目录版本和会话写入冲突处理处于设计阶段，实验 A、B、C 尚未执行。

## 原型来源

本仓于 2026 年 12 月 29 日单独整理，沿用原项目团队于 2026 年 6 月 24 日的 [shopping-assistant 源码](https://github.com/xieluyao60-coder/shopping-assistant/tree/7d505a9a0a2ebfd536f3547546fe9d844a030f0f)（原仓限成员访问）。来源版本为 `7d505a9a0a2ebfd536f3547546fe9d844a030f0f`，与 A1 需求规格说明书 v2.1 第 3.1 节的原型基线一致。初次导入保留所选文件的内容，原作者和贡献记录归原项目团队。此处的 Git 时间记录课程仓的整理和后续修改。

## 源码入口

| 目录 | 作用 |
| --- | --- |
| [Flutter 客户端](apps/mobile-flutter/lib/main.dart) | 拍照、框选、查看候选及追加筛选条件 |
| [NestJS 服务](services/api-server/src) | 接入识别与检索服务，处理对话、商品批次和会话快照 |
| [Prisma 数据模型](services/api-server/prisma/schema.prisma) | SQLite 表、索引和关联关系 |
| [Web 商品管理](apps/judge-entry-web/src/product-pool) | 批次导入、查询和管理 |
| [图像处理服务](services/image-worker/app/main.py) | 可选的图像预处理与特征计算 |
| [测试代码](services/api-server/test) | 缓存、条件更新、识别回退与接口用例 |

## 本地查看

**Flutter 演示**　准备 Flutter、Android SDK 和模拟器。在仓库根目录执行以下命令。客户端默认使用本地演示数据。

```sh
cd apps/mobile-flutter
flutter pub get
flutter run
```

**服务端单元测试**　在仓库根目录使用 Node.js 22 或更高版本和 npm。以下命令只选择本地单元测试。

```sh
npm ci
npm --workspace services/api-server run prisma:generate
npm run api:test:unit -- --runInBand
```

**联调条件**　[环境变量模板](.env.example)列出了数据库、对象存储、视觉模型、向量及对话服务配置。完整搜索依赖独立配置的服务和商品库。Android 模拟器连接本机后端时使用 `--dart-define=ENABLE_BACKEND=true --dart-define=API_BASE_URL=http://10.0.2.2:3000`，以服务端收到的请求为准。

导入范围不含私有环境配置、商品采集数据、数据库、录屏或云端资源。原项目中指向历史部署的链接和脚本仅供查阅。依赖外部样本的导入脚本需要自行提供数据。
