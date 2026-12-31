# SoleAI · 全品类多模态购物搜索与比价助手

**系统分析与设计 · 2026 秋 · 第 27 组**

SoleAI 面向全品类商品的识图搜索、多轮对话筛选与跨平台比价（本阶段以鞋类作为代表性高混淆演示与评测品类）。用户拍下目标商品，修正识别出的品牌或框选区域，再说“不要二手，200 元以内”，系统在保留上一轮条件的同时缩小候选范围；选定规格和店铺后，区分列表标价与实际到手价。

[学期记录与源码对照](docs/semester.md) · [A3 技术设计与实验方案](docs/a3-plan.md) · [实验记录模板](docs/experiment-record.md)

**A3 联合复验**　已合并目录版本、Redis 共享缓存、会话并发控制、重试回执、迟到识别保护和跳转前报价重核。合并版通过 162 条服务端单测、3 条 HTTP 测试和 42 条 Flutter 测试。真实 NestJS、SQLite、Redis 和 Flutter 测试客户端已在本地联调，商家侧使用本机 HTTP 测试服务。见[复验步骤、数据和范围](docs/sid-review.md)。

**答辩后修订**　图像优先、标签融合和文字首搜在发布前复核目录版本。首次变更重算，连续变更返回冲突。相同时刻的报价若在规格、成色、金额、库存或期限上有冲突，重核前不展示确认价。查询结果列表仍按标价比较，跳转前重核单个报价。详见[复验指南](docs/sid-review.md)。

**复现实验**　在干净副本中安装项目依赖和 Flutter 依赖，启动 Docker 后执行 `bash scripts/check-sid.sh`。A、B 的旧策略对照、C1 的合成检索、C2 的虚拟时钟和本机请求延迟各自统计。正式双人标注和真机测量保留为后续验收项。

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
