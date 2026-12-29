# SoleAI · 2026 秋季学期记录

本页根据课程材料和答辩反馈回顾各阶段的设计决定。报告日期取自本地修订稿，实际交件日期以 Canvas 回执为准。[原型来源与运行说明](../README.md)记录了本仓的导入范围。

## 9 月开课时的项目起点

课程沿用已有的鞋类搜索原型。选取一条贯穿三次作业的用户操作来看需求怎样逐步具体化。

> 上传一张鞋图，修改识别错的品牌，先要求“不要二手”，再追加“200 元以内”。这时店铺调整了价格，原来的识别任务也刚好完成。用户应该看到什么？

原型已有图片查询、商品池、对话筛选与结果快照。A1 第 3.1 节把 6 月版本列为起点。9 月只有开课月份可确认，未给具体功能指定开发日期。

## 10 月 · A1 确定什么算一次成功的比价

10 月 14 日的反馈涉及实现难度、平台稳定性、检索质量和隐私。10 月 23 日的 SRS v2.1 将问题收窄到鞋类，并把商家跳转前的判断分为几步。

- **找到的鞋是不是用户要的款？** 相似款和同款分开评价，保留框选、改标签和撤销的权利。见 §4.3 的 UC-01、02、04 和 §6.2。
- **显示的价格能不能比较？** 保留来源和时间，分清过期、未知和有效报价。见 §3.2、UC-11、12。
- **补一句预算会不会丢掉“不要二手”？** 只改变本轮明确指定的条件，长期偏好由用户确认。见 UC-05、09 和 §6.3。

## 11 月 · A2 划分系统职责

11 月 20 日的设计报告用图 2 至图 4 区分逻辑模块、领域数据和部署位置。老师提出减少架构耦合带来的重复工作。报告据此把易变的报价、模型服务与商品和会话的核心规则分开设计。

| 决定 | 可查看的原型实现 | 需要进一步验证的部分 |
| --- | --- | --- |
| 先找商品，再核算所选规格的到手价 | [商品池和导入回滚](../services/api-server/src/modules/product-pool/application/product-pool.service.ts)、[现有表结构](../services/api-server/prisma/schema.prisma) | 指定尺码、配送地和库存后计算总价，失效报价退出排序。独立 SKU 报价观察表属于 A2 目标模型。 |
| 保持模块化单体，隔离存储实现 | [缓存接口](../services/api-server/src/cache/interfaces/cache-store.interface.ts)、[缓存绑定](../services/api-server/src/cache/cache.module.ts) | 保持查询和数据集相同，比较本地缓存与共享缓存。 |
| 拆分模型建议与业务规则 | [模型可输出的字段](../services/api-server/src/common/shopping/conversation-filter-definition.ts)、[条件合并](../services/api-server/src/modules/conversation/application/filter-state.service.ts) | 验证偏好、硬性排除和主动撤销三种行为。 |

## 12 月 28 日 · 答辩中的三个 PoC

| 要回答的问题 | 原型证据 | 下一个检验 |
| --- | --- | --- |
| 只看外观易混品牌，只看标签候选太多，融合能改善多少？ | [视觉召回](../services/api-server/src/modules/product-pool/application/ann-search.service.ts)和[候选排序](../services/api-server/src/modules/product-pool/application/local-product-search-provider.service.ts) | C1 对同一批人工标注的鞋图比较前十条召回率。单张图返回件数只能说明候选集合改变。 |
| 标签迟到时用户能否先浏览？ | [会话检索流程](../services/api-server/src/modules/sessions/application/sessions.service.ts)和[视觉回退、人工修正用例](../services/api-server/test/unit/search-pipeline-fallback.spec.ts) | C2 分别计量首批可操作结果和精排可用时间，模拟时序与设备实测分列。 |
| “新品优先”会不会变成“不要二手”？ | [模型输出结构](../services/api-server/src/prompts/conversation/filter-output.schema.json)和[筛选状态用例](../services/api-server/test/unit/filter-state.service.spec.ts) | C3 依次检查偏好、排除、预算和品牌撤销，逐轮核对没有被改动的字段。 |

## 答辩后 · 据原型基线设计 A3 实验

以下两项追问记录合并前的设计起点，链接指向当前代码。

**缓存里放了什么？** [现有实现](../services/api-server/src/cache/implementations/in-memory-cache.store.ts)使用进程内 Map，按键读取时检查过期时间。原型中识别结果保留 24 小时，非空候选保留 20 分钟，空候选保留 2 分钟。商品池统计默认保留 60 秒。换 Redis 可以共享数据，价格改变后能否读到正确结果还取决于失效策略。

**实验 A** 拟先把一双鞋从 199 元调至 219 元，检查“200 元以内”会不会继续命中旧价。再把原本超预算的商品降到 179 元，检查空缓存会不会挡住它。对照关闭缓存、原始实现、版本化进程内缓存和 Redis 等方案，区分规则带来的改善和更换存储带来的改善。

**两条追问同时到达会怎样？** [对话服务](../services/api-server/src/modules/turns/application/turns.service.ts)先读取轮次、写入用户消息，随后才进入保存新一轮结果的事务。[轮次表](../services/api-server/prisma/schema.prisma)用普通索引检索会话与轮次。两次请求可能读到相同的起点。

**实验 B** 拟让“不要二手”和“200 元以内”同时基于第 3 轮发出。先提交一条，另一条发现版本变化，刷新后再提交。最终第 5 轮应同时满足两项条件。再模拟请求成功后丢失响应，用同一请求号重试，确认只新增一轮。

[完整实验方案](a3-plan.md)和[记录模板](experiment-record.md)列出了预期结果。

## 12 月 29 日 · 合并后复验

第二轮审阅把延迟回填、首搜发布和同刻报价分开验证。Rows 策略延迟回填的 10 次结果集均正确，10 次均未隔离新旧键。首搜三条路径在一次改价后均只发布 179 元商品，连续两次变更会返回 409。冲突报价的 10 个字段均调换入库顺序验证。在 29 件合成商品上，空的推断品牌范围可重试一次视觉检索。C1-Q6 恢复 1 个相关结果，错误品牌仍能在其他查询中造成漏召回。

[复验说明](sid-review.md)记录了当前代码、环境和证据入口。Redis 使跨进程的 200 个请求都复用了排序结果。小样本上本地缓存整次检索更快，因此保留本地默认值。30 次冲突写入均显式返回冲突，重新加载后提交的条件得以保留。原话回放还发现了价格上下限混淆，修正后数据库只保留 200 元上限和对闲鱼的排除。

## 材料索引

[版本核对表](materials.sha256)记录以下本地材料的 SHA-256，便于小组复核采用的稿件。原始课程文件单独保管。

| 材料 | 采用部分 |
| --- | --- |
| A1 Requirements Specification v2.1 | §1.2 反馈、§3.1 项目起点、§4.3 用例、§6.4 验收状态 |
| A2 Design，11 月 20 日版 | 图 2–4 的分层和数据模型、图 5 的报价时效、图 6 的对话流程 |
| 12 月 28 日答辩 B 版 | 第 6–8 页的三个 PoC、第 12 页的规格与价格案例 |
| A3 中文技术设计和实验方案 | 第 2–5 节的缓存与写入协议、第 6–8 节的实验设计 |
