# 陪医 OPC 双端经营软件（Web 管理后台 + 微信小程序）

> 交付状态：**零外部依赖、可直接运行**（Node ≥ 18，无 npm install；小程序为原生框架，微信开发者工具直接导入）。

一套给「一人公司（OPC）」陪医从业者的经营软件：**获客（渠道/推广/登记入口）→ 订单/派单 → 订单生命周期追溯 → 陪诊流程留痕 → 结算收费 → 账目对平 → 账目审计 → 经营总览**全链路可在双端跑通。
Web 管理后台与小程序读写同一份数据、同一份权限规则：客户在小程序下单、陪诊员在现场接单执行、经营者在后台派单收款，
三方看到的是同一笔订单、同一个状态、同一套账。

| 端 | 页面 | 使用者 |
|---|---|---|
| Web 管理后台 | 经营总览 `/`、订单/派单 `/orders`、订单生命周期 `/lifecycle`、客户档案 `/profiles`、获客 `/leads`、结算收费 `/settlement`、账目审计 `/ledger`、数据统计 `/stats`、登录 `/login` | OPC 经营者 |
| 小程序 | 登录、首页（客户下单 / 陪诊员执行 / 经营者摘要三态）、我的资料 | 客户、陪诊员、经营者 |

## 0. 五分钟跑起来

```bash
node backend/src/index.js --port 8787 --data ./var
# 浏览器打开 http://127.0.0.1:8787/login
#   经营者 opc_demo / opc123      （全部视图）
#   陪诊员 E01    / escort123     （小程序登录同一账号）
#   客户   C01    / customer123   （小程序登录同一账号）
```

小程序：微信开发者工具导入 `miniprogram/`，`project.config.json` 已设 `urlCheck:false`，`app.js` 的 `base` 填后端地址。

构建与验收（一条命令）：`npm run build && npm test`（19 套验收脚本，见 §7）。


## 1. 状态与流转（唯一来源：`contract/status-contract.js`）

```
CREATED ──派单──► ASSIGNED ──确认接单──► ACCEPTED ──到院签到──► IN_SERVICE ──结束陪诊──► COMPLETED ──登记收款──► PAID ──(账目对平，同一动作续接)──► SETTLED
   │                  │  ▲                                                                                          
   │                  │  └──────────── 无法接单（退回派单池）────────────┐                                            
   └────取消──────────┴───────取消──────┴──────取消──────────────────────┴──► CANCELLED（终态）
```

| 状态 | 中文 | 可执行动作（按角色） | 守卫条件 |
|---|---|---|---|
| `CREATED` | 已下单 | 经营者：派单 / 取消；客户：取消 | 联系方式、就诊时间、服务品项齐全；客户本人或经营者代客建单 |
| `ASSIGNED` | 已派单 | 陪诊员：确认接单 / 无法接单 | 陪诊员须持证核验通过且当日无在办订单 |
| `ACCEPTED` | 已接单 | 陪诊员：到院签到；经营者/客户：取消 | 签到须提交定位 |
| `IN_SERVICE` | 陪诊中 | 陪诊员：结束陪诊 | 须提交陪诊小结（服务内容、医嘱转述、复诊时间） |
| `COMPLETED` | 已完成 | 经营者：登记收款 | 实收金额与收款方式必填 |
| `PAID` | 已收款 | 经营者：确认结清 | 实收 = 应收且账目核对通过 |
| `SETTLED` / `CANCELLED` | 已结清 / 已取消 | 无 | 终态，不可再流转 |

- 角色：`opc`（OPC 经营者）、`escort`（陪诊员）、`customer`（客户）。
- 权限点由状态派生：`order.transition.<目标状态小写>`，例如确认接单 = `order.transition.accepted`。
- 每条流转记录携带：动作编号、操作角色、操作人、时间戳、状态版本号、目标状态、业务摘要。

## 2. 目录结构

```
contract/
  status-contract.js   状态取值域、动作表、流转白名单、守卫条件、字段语义（唯一来源）
  visit-record.js      陪诊过程记录契约：节点类型、录入角色、必填留痕、过程完成度、时间线（唯一来源）
  data_rule.js         统一实体视图（订单/档案/账目）、角色遮蔽清单、版本推进、编号规范
  samples.json         一笔完整订单样例（多次流转）
auth/
  rbac-core.js         权限点登记表、角色矩阵、判权、字段投影
  rbac-server.js       令牌签发/解析、统一鉴权中间件、状态变更门禁 guardTransition
  rbac-client.js       前端/小程序身份与按钮显隐
  entry.js             身份 → 入口侧（工作台 / 客户服务大厅）+ 数据可见范围一句话（双端与登录回执同源）
events/
  event-bus.js         status_changed 事件契约 + 进程内同步事件总线（发布即投递）
  transport.js         SSE（Web 后台）+ WebSocket（小程序）投递层，断连补齐、心跳
  passwords.js         账号密码校验（服务端唯一入口，权限由角色实时推导）
backend/src/
  index.js             启动装配 + 页面路由
  server.js            HTTP API 与鉴权
  actions.js           动作链路：门禁 → 状态判定 → 落盘 → 发布 → 回执（含建单即派单）
  profiles.js          客户档案：仓库 + 派生视图（历史订单 / 陪诊记录关联）+ 建档校验
  leads.js             获客：渠道、线索台账、跟进、转客户（转客户即建档）、渠道统计、客户自助登记
  channels.js          渠道台账 / 推广活动 / 客户登记入口（扫码码・口令）/ 订单归因 / 活动投入产出
  pricing.js           费用计算唯一实现：目录价 + 交通通讯 + 加时/耗材/垫付 − 优惠（上限 50%）
  qr.js                登记入口二维码（SVG 现算现出，推广物料随时可印）
  share.js             收入分账口径：渠道分成 / 税费 / 纠纷准备金 / 陪诊员报酬 / 经营者留存（闭合校验）
  overview-service.js  经营总览现场装配：仓库 → 只读快照 → 指标（总览/统计/小程序同一份结果）
  overview/            指标注册表（21 项）+ 漏斗 + 状态分布 + 待办 + 渠道 + 陪诊员负载 + 对平明细
  lifecycle.js         订单生命周期视图：状态段、里程碑耗时、停滞判定与催促对象、事件流水、导出
  routes-lifecycle.js  生命周期接口：台账 / 单笔轨迹 / 状态变化流水 / CSV 导出 / 存量导出
  ledger-audit.js      账目审计：六本账勾稽、试算平衡、经营成果、（借贷）过账与五组核对
  routes-audit.js      审计接口业务：审计报告、试算平衡、经营成果、审计清单 CSV、口径说明
  routes-audit-http.js 审计接口 HTTP 适配
  rules-baseline.js    双端功能与权限规则契约基线（状态/动作/权限/价目/分账/双端归属）+ 8 项自洽校验
  routes-contract.js   契约接口：GET /api/contract、/api/contract/verify、POST /api/contract/publish
  executor.js          批量执行台：根进程派生子进程（tools/exec-worker.js）真实执行指令并回传帧
  routes-exec.js       执行接口：提交指令、执行记录列表、单次执行明细
  routes-app.js        登录 / 获客 / 推广 / 档案 / 总览 / 统计 接口与门禁
  metrics.js           统计口径唯一实现（下单日归属、金额按分、取消单不计）
  stats-view.js        总览/统计装配：21 项指标、漏斗、环节、维度、对拍校验、导出
  routes-app.js        登录 / 获客 / 档案 / 总览 / 统计 接口与门禁
  pay-callback.js      微信支付回调：验签 → 收款流水 → 对平 → 结清（幂等）
  domains.js           可见性、动作菜单、费用口径、落库提示文案
  repos.js             订单原子落盘仓库 + 审计日志 + 陪诊员/客户名册
  visit-repo.js        陪诊过程记录仓库（追加写 + 按订单/节点索引 + 孤儿扫描）
  visit-records.js     过程记录服务：录入校验、订单流转自动留痕、过程台账/汇总
  settlement.js        结算口径：收费单、收款流水对平、差异类型与依据、按订单/按时间段汇总
  routes-settlement.js 结算接口业务：总览、明细、下钻、补录、冲正、差异调整
  routes-settlement-http.js 结算接口 HTTP 适配
  ledger.js            收款流水/对账批次/调整单落盘仓库
  ledger-write.js      收款与退款的唯一写入口（与订单状态成对写入）
  store.js             动作幂等表
  atomic.js            原子落盘：临时文件 → fsync → rename → fsync 目录（写一半被杀不留半截快照）
  action-log.js        动作日志（WAL）：每笔已确认动作一行，重启时与快照比对
  outbox.js            待补投通知箱：事件先入箱再投递，未投出的事件跨重启保留
  publisher.js         可靠发布器：入箱 + 投递 + 失败补投 + 达上限转人工核对
  recovery.js          启动自检：快照回退、动作日志比对、补投积压、过程记录/收款流水归属核对
  fault.js             故障注入开关（仅演练与回归使用，生产默认全关）
web/                   管理后台：overview.html 经营总览、admin.html 订单台、lifecycle.html 订单生命周期、
                       profiles.html 客户档案、leads.html 获客、settlement.html 结算收费、ledger.html 账目审计、
                       stats.html 数据统计、login.html 登录；ui.js 公共脚本（登录态 / 接口 / 导航）、
                       app.css 公共样式、stream.js 事件流、overview-layout.png 页面构成图
miniprogram/           小程序：login / home（客户下单 · 陪诊员执行 · 经营者摘要 · 过程留痕 · 状态轨迹）/ profile
tools/                 19 套验收脚本 + 执行子进程 exec-worker.js + 整体构建检查 build-check.js + 一键验收 run-all.js
```

## 3. 运行

```bash
# 后端 + 管理后台（同一进程，零依赖）
node backend/src/index.js --port 8787 --data ./var
# 经营总览 /   订单台 /orders   订单生命周期 /lifecycle   客户档案 /profiles   获客 /leads
# 结算收费 /settlement   账目审计 /ledger   数据统计 /stats
```

小程序：微信开发者工具打开 `miniprogram/`，`project.config.json` 已设 `urlCheck:false`，
在 `app.js` 的 `base` 填后端地址（局域网 IP 或已备案的 https 域名）。登录页输入账号密码换取会话：

| 角色 | 账号 | 密码 |
|---|---|---|
| OPC 经营者 | `opc_demo` | `opc123` |
| 陪诊员 | `E01` / `E02` | `escort123` |
| 客户 | `C01` / `C02` | `customer123` |

> 正式接入时把 `POST /api/auth/login` 换成微信 `code2session` 换会话，其余逻辑不变。
> 管理后台页面从 `localStorage.opc_token` 读会话令牌。

## 3.1 双端拓扑与数据流

```
Web 管理后台（5 视图 + 登录）            小程序（登录 / 首页 / 我的资料）
        │  Bearer 会话令牌                     │  Bearer 会话令牌（wx.login 换会话上线后不变）
        └───────────────┬──────────────────────┘
                        ▼
            HTTP API（backend/src/server.js）—— 唯一写入口
   ├ 动作链路 actions.js：建单 / 派单 / 接单 / 签到 / 结束 / 收款 / 取消（含账号档案自动补建）
   ├ 过程留痕 visit-records.js：9 节点、自动留痕、重录保留版本
   ├ 结算对平 routes-settlement.js + settlement.js：收费单 / 收款流水 / 差异 7 类 / 冲正 / 调整
   ├ 客户档案 profiles.js：档案 + 历史订单 + 陪诊记录关联（后两者实时派生）
   ├ 获客 leads.js：渠道 / 线索 / 跟进 / 转客户（转客户即建档）
   ├ 统计装配 stats-view.js + metrics.js：21 项指标、逐日、漏斗、环节、维度、对拍
   └ 微信支付回调 pay-callback.js：验签 → 收款流水 → 对平 → 结清
                        │
        订单 / 档案 / 线索 / 流水 / 留痕 全部落盘（tmp→fsync→rename / JSONL 追加写）
                        │
        事件总线 → SSE（后台）/ WebSocket（小程序）：状态变更 1 秒内到达对端
```

数据一致性由以下机制保证（全部有对应验收用例）：

| 机制 | 做法 | 对应用例 |
|---|---|---|
| 单一状态机 | 状态名、动作、角色只在 `contract/status-contract.js` 定义一次 | check-contract 8 项 |
| 单一视图 | 订单 / 档案统一经 `data_rule.projectEntity()` 按角色投影，同字段同值 | smoke-backend B1、check-integration I2 |
| 单一统计口径 | 总览 / 统计 / 小程序摘要读同一装配函数；每个环节对同一批订单计量，营收类指标逐字段对拍 | check-integration I7 |
| 单号唯一 | 编号在落盘成功后才被占用，落盘失败归还（防两单同号） | check-integration I2、小程序 M1 |
| 先落库后通知 | 订单快照 fsync 成功才发事件；单号在落盘失败时归还 | smoke-ws-restart S1–S4 |
| 账目唯一 | 收款只经 `ledger-write` 写入；差异 7 类逐条带依据 | smoke-settlement 21 项 |
| 权限同源 | 服务端门禁与前端按钮都从权限矩阵 + 状态机派生 | check-integration I8、check-miniprogram-app M2/M7 |

## 3.2 经营环节与接口对照

| 经营环节 | 后台入口 | 小程序入口 | 主要接口 |
|---|---|---|---|
| 获客 | `/leads` 渠道表 + 线索台账 | —（陪诊员可代登记） | `GET/POST /api/leads`、`/api/leads/:id/contact\|convert\|discard`、`GET /api/channels` |
| 客户档案 | `/profiles` 列表 + 详情（历史订单、陪诊记录） | 「我的资料」 | `/api/profiles*`、`GET /api/profiles/self` |
| 订单/派单 | `/orders` 订单台 + 代客建单 | 客户下单 / 陪诊员接单执行 | `POST /api/actions`、`GET /api/orders` |
| 陪诊流程留痕 | `/orders` 过程留痕台账 | 陪诊员补录、客户查看 | `GET/POST /api/records`、`/api/orders/:id/records` |
| 结算收费 | `/settlement` 总览 + 逐单 + 差异 | 订单行显示应收/实收/对平状态 | `/api/settlement*`、微信 `POST /api/pay/wxpay/notify` |
| 经营统计 | `/` 总览、`/stats` 统计 + 导出 | 经营者首页摘要 | `GET /api/overview`、`/api/stats`、`/api/stats/export.csv`、`/api/stats/mini` |

## 4. 接口

除登录、支付回调、客户自助登记外，全部接口需 `Authorization: Bearer <会话令牌>`。

| 经营环节 | 接口 | 说明 |
|---|---|---|
| 规则契约 | `GET /api/contract`、`GET /api/contract/verify`、`POST /api/contract/publish` | 双端功能与权限规则基线 / 自洽校验 / 落盘存档 |
| 获客 | `/api/leads*`、`/api/channels`、`/api/promotions*`、`/api/outreach/*` | 线索台账、渠道统计与清单、推广活动、登记入口与二维码、客户自助登记（免登录） |
| 订单 | `/api/orders`、`/api/orders/:id`、`POST /api/actions` | 建单 / 派单 / 接单 / 到院 / 结束 / 收款 / 取消（动作幂等、版本校验） |
| 生命周期 | `/api/orders/lifecycle`、`/api/orders/:id/lifecycle`、`/api/orders/events`、`/api/orders/events.csv`、`POST /api/orders/events/export` | 生命周期台账 / 单笔轨迹 / 状态流水 / CSV / 存量导出 |
| 留痕 | `/api/records*`、`/api/orders/:id/records` | 九节点留痕、完成度、按订单时间线 |
| 结算 | `/api/settlement/*`、`/api/settlement/charge`、`POST /api/pay/wxpay/notify` | 收费单、收款流水、对平、差异与调整、支付回调 |
| 审计 | `/api/audit/ledger`、`/api/audit/trial-balance`、`/api/audit/statement`、`/api/audit/export.csv`、`/api/audit/meta` | 六本账勾稽、试算平衡、经营成果、审计清单、口径说明 |
| 总览统计 | `/api/overview`、`/api/stats`、`/api/stats/detail`、`/api/stats/export.csv`、`/api/stats/mini` | 21 项指标 / 明细切片 / 导出 / 小程序摘要 |
| 档案 | `/api/profiles*` | 客户档案、历史订单与留痕关联、客户自助查看与修改 |
| 执行 | `POST /api/exec/run`、`GET /api/exec/runs`、`GET /api/exec/runs/:id` | 根进程派生子进程执行指令并回传 |

详细字段与示例见各接口源码文件头注释。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 探活 + 连接数 + 事件序号 |
| GET | `/api/me` | 当前身份（role / userId / permissions） |
| GET | `/api/meta` | 服务品项价目、交通通讯费、状态标签、陪诊员名册 |
| GET | `/api/orders` | 订单列表（按角色过滤，含动作菜单、时间线、版本号） |
| GET | `/api/orders/:id` | 订单详情 |
| POST | `/api/actions` | 动作入口，见下 |
| GET | `/api/orders/:id/records` | 该订单的过程时间线（节点时间、留痕内容、操作人、待补节点） |
| GET | `/api/records` | 过程台账：按订单聚合的行 + 孤儿扫描 + 未完成单据 + 汇总计数 |
| POST | `/api/records` | 过程留痕录入（`orderId`、`nodeType`、`payload.content/photos/location`） |
| GET | `/api/records/summary` | 经营总览用过程完成状态汇总（按订单/按节点计数） |
| GET | `/api/events?cursor=boot:seq` | 断连补齐 |
| GET | `/events` | SSE 推送；`Upgrade: websocket` 走 WebSocket（小程序端） |

动作请求体：

```jsonc
{
  "actionId": "A-<客户端生成，用于幂等去重>",
  "action": "dispatch | accept | reject | start | complete | settle | cancel",
  "orderId": "建单时不传，其余必传",
  "version": 3,                       // 可选；传入时做乐观并发校验，不一致返回 409
  "payload": {
    "escortId": "E01",                 // dispatch
    "rejectReason": "临时有约",         // reject
    "location": { "latitude": 31.23, "longitude": 121.47 }, // start
    "summary": "陪诊小结", "photos": ["..."],               // complete
    "paidAmount": 342, "payMethod": "微信",                  // settle
    "cancelReason": "客户改期"                                // cancel
  }
}
```

回执 `notice` 三态：`success`（已落库，附 `DB#单号/v版本` 凭据）、`warning`（收款已保存但账目未对平）、
`error`（未生效、未产生数据变更）。

## 4.1 结算收费与账目对平

`backend/src/settlement.js`（口径）+ `backend/src/routes-settlement.js`（接口）+ `web/settlement.html`（后台页）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/settlement/overview?period=YYYY-MM` | 经营总览卡：应收/实收/纳账/差额、对平状态、未收款单数、账目状态流水 |
| GET | `/api/settlement/summary?granularity=month\|day&from=&to=` | 按时间段收款汇总：笔数、实收、退款、纳账收入、涉及订单、已完成未收款、渠道拆分 |
| GET | `/api/settlement/orders?period=&ledger=ALL\|BALANCED\|DIFF` | 按订单收款与对平明细（含差异类型与依据） |
| GET | `/api/settlement/orders/:id` | 单笔下钻：收费单 + 收款记录 + 对平结果 + 调整单 + 状态轨迹 |
| POST/GET | `/api/settlement/reconcile` | 执行/读取对账：已对平清单、差异清单、纳账结果 |
| GET | `/api/settlement/reconciliations` | 历史对账批次（最近 20 次） |
| POST | `/api/settlement/receipts` | 补录收款（订单 + 金额 + 渠道 + 原因） |
| POST | `/api/settlement/receipt/:id/reverse` | 冲正收款流水（必填原因，原流水不删只标记） |
| GET | `/api/settlement/differences?state=OPEN\|PENDING\|CLOSED` | 差异台账（桥接处理单状态） |
| POST | `/api/settlement/differences/:orderId/readjust` | 差异转账目调整（原因必填） |
| POST | `/api/settlement/readjustments/:id/review` | 审核调整单（APPROVED/REJECTED） |
| GET | `/api/settlement/meta` | 收款方式、调整原因、差异类型字典 |

口径：

- 金额一律以「分」整数存取；应收 = 收费单合计（服务明细 + 交通通讯 22 元），实收 = 有效收款流水合计（冲正、退款不计）。
- 收款流水随订单动作成对写入：登记收款写 RECEIPT；取消带款订单写 REFUND 并冲正原流水。
- 差异类型固定七种，每条都带可核验依据与处理动作：`已收款但无收款记录`、`实收不足`、`实收超出`、`收款记录无对应订单`、`取消订单仍有收款`、`同一订单重复收款`、`收费单缺少服务明细`。
- 账目对平（差额为 0 且凭据齐全）即推进订单到「已结清」，并发布 `settlement_changed` 事件让订单台与结算页同步刷新。
- 权限：全量账目只对 `settlement.viewAll / settlement.reconcile` 开放；陪诊员、客户只能下钻本人相关订单收费单（`settlement.viewOwn`）。

## 5. 陪诊过程留痕（到院 / 就诊 / 检查 / 取药等）

订单状态说明「这一单走到哪一步」，过程记录说明「这一步实际发生了什么」，两者一一对应：

- **节点**：`ARRIVE` 到院、`REGISTER` 挂号、`CONSULT` 就诊、`EXAM` 检查、`PAY` 缴费、`PHARMACY` 取药、
  `REPORT` 取报告、`INSTRUCTION` 医嘱转述、`LEAVE` 离院。其中「到院 / 就诊 / 医嘱转述」为必录节点，
  决定过程完成度；其余为按实际发生情况补录。
- **自动留痕**：到院签到、结束陪诊、无法接单、取消四个订单动作成功后，服务端在同一事务回执里写入对应节点
  （到院附带签到定位，就诊节点内容取陪诊小结），留痕失败只记审计、不回滚订单状态。
- **手工留痕**：陪诊员在小程序「过程留痕 ›」按节点补录（含现场照片，最多 9 张），只能给自己派到的单录。
- **归属硬约束**：每条记录必须挂到有效订单；订单不存在、节点未知、订单状态不允许、越权一律 400/404/403/409
  且零写入，因此不会产生无订单归属的过程记录（台账的「无订单归属记录」计数常驻展示，非 0 即数据异常）。
- **重录**：同一订单同一节点再次提交即覆盖为新版本（版本 +1），上一版内容保留在 `versions[]` 可追溯。
- **过程完成状态**：`READY`（未开始）→ `IN_PROGRESS`（进行中）→ `DONE`（必录节点全部留痕），
  按订单聚合回传，经营总览与订单详情展示同一口径。

## 5.1 渠道推广与客户自助登记

获客不只记「谁来过」，还要能回答「从哪儿来、花了多少、带回来几单」：

- **渠道台账**：系统五类（社区推广 / 老客转介 / 线上留资 / 陪诊员自带 / 自有）开箱即用，经营者可新增
  「渠道推广·<名称>」并停用；线索、档案、订单的来源取值域同源，不会出现「档案里的渠道在订单里查不到」。
- **推广活动**：一场活动挂在某个渠道下，登记开始/结束日期与投入（元）；产出按线索→转客户→下单→实收逐级统计，
  净额 = 实收 − 投入，为负说明还没回本。
- **登记入口**：为活动生成扫码入口或 6 位口令，入口编号即归因键；`GET /api/outreach/anchors/:id/qr.svg`
  现场生成二维码（印刷物料随时可印）。
- **客户自助登记**：客户不登录也能扫码/输口令登记，六条同源校验（入口有效、活动在期、手机号合法、当日同号去重、
  渠道匹配、留痕可查）；登记成功即落成线索，是否重复提交由服务端判定并如实回执。
- **订单归因**：客户扫码下单继承入口的渠道与活动；后台代客建单须指明来源渠道；一条线索只归因一单，
  同一笔收入不会在两个渠道各计一遍。

## 5.2 订单生命周期追溯

订单状态说明「走到哪一步」，生命周期台账回答「卡在哪、卡多久、下一步该谁做」：

- **状态段**：每一次状态变化记一条，带进入时间、停留时长、操作角色与账号、版本号；版本逐条 +1，跳号即报「链不完整」。
- **里程碑**：下单→派单、派单→接单、接单→到院、陪诊时长、结束→收款、收款→结清，六段耗时逐单可查。
- **停滞判定**：非终态超过阈值（下单 2 小时未派单、派单 1 小时未接单、接单 24 小时未到院、陪诊超 10 小时未结束、
  结束 72 小时未收款、收款 24 小时未结清）即标「停滞」，并点名该催谁。
- **流水与导出**：`/api/orders/events` 按状态/动作/时间/关键词筛选分页，`/api/orders/events.csv` 直接导出对账，
  `POST /api/orders/events/export` 将全量流水写盘并回读校验（行数、订单覆盖、首末时间）。
- **页面**：后台「订单生命周期」页（`/lifecycle`）展示阶段分布、卡单置顶、单笔轨迹；小程序订单卡也有「状态轨迹 ›」。

## 5.3 账目审计（六本账勾稽）

账目不只是「对平了没有」，还要能回答「这数是怎么来的」：

- **六本账**：订单账、收款流水账、对账结果、经营统计、计入收入口径、会计科目，逐项勾稽（借贷过账、科目余额表、
  试算平衡）。
- **校验**：六条硬校验（应收=收费单合计、实收=有效流水、差额=应收−实收、已结清单差额为零、编号唯一、定价未被绕过），
  任一不通过即在该账期标红并指向具体订单。
- **经营成果**：收入 / 成本（陪诊员应结）/ 利润 / 退款，与账目审计同源，不另算一遍。
- **导出**：`/api/audit/export.csv` 导出差异项 + 校验 + 科目余额，可直接归档。

## 5.4 经营总览与五处同值对拍

同一笔数字出现在五个地方（经营总览、数据统计、结算台、订单台、小程序摘要），就必须只有一套算法：

- 唯一口径文件 `backend/src/overview/registry.js`（21 项指标：口径、算式、权限点）；现场装配在
  `backend/src/overview-service.js`，把仓库读成只读快照后交给指标表算。
- 有权限的指标才计算、才下发；没权限的指标连值都不产生，只在 `hiddenPermissions` 里列出缺哪些权限。
- `tools/check-overview-consistency.js` 把五处数字逐项比对（含切换 7/30/90 天与自定义起止），任何一处漂移即失败。
- 对平明细（逐单应收/实收/差额）与卡片合计闭合；实收 − 陪诊员应结 = 经营者净入（分位比较）。

## 5.5 双端规则契约与批量执行台

- **规则契约**：`GET /api/contract` 一次给出双端功能范围（每个经营环节在 Web 与小程序端的页面与接口）、
  三类角色的职责与数据可见范围、权限点与角色矩阵、状态与动作矩阵、品项价目、分账费率。三个角色读到的是
  同一份（逐字段一致）；`GET /api/contract/verify` 给出 8 项自洽校验；经营者可 `POST /api/contract/publish`
  把当前基线落盘存档，供版本核对。
- **批量执行台**：`POST /api/exec/run` 接收一道指令（`ping` / `sum` / `reconcile` / `checksum` / `sleep` / `fail`），
  由根进程 `child_process.spawn` 派生**真实子进程**（`tools/exec-worker.js`）执行，子进程按行回帧
  （`hello` / `log` / `result` / `error`），根进程封装回执：`runId`、子进程 `pid`、退出码、结果与全部帧。
  执行记录落盘 `data/runs/<runId>.json`，`GET /api/exec/runs` 可查、可逐帧复核；失败指令（未知 op、子进程报错）
  同样留痕，退出码与错误帧原样回传。结算页有「执行指令台」，可直接跑一轮对账核验。

## 6. 一致性保证

1. **一处定义**：状态名、动作名、角色名只在 `contract/status-contract.js` 出现一次；权限矩阵、按钮菜单、
   事件载荷、数据视图全部从它派生。新增状态必须同时登记动作与权限点，否则 `tools/check-contract.js` 失败。
2. **视图同源**：订单对外一律经 `data_rule.projectEntity()` 生成，`entity/id/version/updatedAt/state/path`
   六项在三种角色视图中逐字节一致，差异只允许出现在 `viewMask` 声明的遮蔽字段。
3. **版本推进**：创建即 `version=1`，每次成功流转 +1；携带过期版本写入返回 409 并提示重新读取。
4. **先落库后通知**：动作用 `tmp + fsync + rename` 原子落盘，落盘成功才发布 `status_changed`；
   客户端收到的每个事件都对应磁盘上已存在的最新状态。
5. **幂等同键**：`actionId` 去重表落盘 7 天，网络重试只回放首次结果，不重复落库、不重复发事件。
6. **端侧隔离**：客户只收自己单的事件、陪诊员只收派给自己单的事件（按 `ownerUid` / `escortUid` 精确判定，
   同角色不同人之间不串单）。

## 7. 验收

```bash
npm run build     # 整体构建检查：语法 / 模块装载 / 根入口启动 / 页面清单 / 小程序页面 / 契约自洽
npm test          # 19 套验收按顺序实跑，末行给出总表（任一失败即非 0 退出）
node tools/run-all.js --only 结算,审计   # 只跑名字里含关键字的套
```

| 验收件 | 覆盖内容 | 结果 |
|---|---|---|
| 契约一致性 `check-contract` | 状态/权限/视图三方一致、动作命名闭合、终态不可流转 | 8/8 |
| 规则契约与批量执行 `check-contract-exec` | 三角色同读一份契约、8 项自洽、发布落盘、子进程真实执行与失败路径、重启后记录仍在 | 9/9 |
| 鉴权闭环 `smoke-auth` | 登录 → 身份 → 按钮集合 → 门禁 → 篡改令牌拒绝 | 通过 |
| 后端全链路 `smoke-backend` | 三端联动、越权、版本冲突、幂等、断连补齐、结算对平 | 14/14 |
| 通道与重启恢复 `smoke-ws-restart` | WebSocket / 先落库后通知 / 回放 / 重启 | 8/8 |
| 费用计算与收款 `smoke-pricing` | 目录价 × 数量、加时、耗材、垫付、优惠上限、交通减免、试算与建单逐分一致 | 10/10 |
| 结算收费与账目对平 `smoke-settlement` | 对平 / 差异 7 类 / 冲正 / 调整 / 权限 / 重启 | 21/21 |
| 结算页联调 `check-settlement-ui` | KPI / 汇总 / 差异 / 下钻 / 补录 / 对账 / 执行指令台 | 8/8 |
| 陪诊过程留痕 `smoke-records` | 自动/手工留痕、归属、越权、重录、幂等、汇总 | 13/13 |
| 留痕面板联调 `check-records-ui` | 后台过程留痕面板渲染值与接口值一致 | 5/5 |
| 小程序留痕联调 `check-miniprogram-records` | 陪诊员端时间线、待补节点、补录回执 | 3/3 |
| 订单生命周期 `check-lifecycle` | 七步流水、状态段与里程碑、退回、取消、停滞、筛选分页、CSV、存量导出、权限、重启 | 12/12 |
| 账目审计 `smoke-audit` | 六本账勾稽、试算平衡、差异指向、定价绕过检出、编号唯一、重启可重现 | 22/22 |
| 账目审计页联调 `check-ledger-ui` | 审计页 KPI / 勾稽表 / 差异 / 导出 | 11/11 |
| 业务全链路集成 `check-integration` | 线索→建档→下单→派单→留痕→微信支付→对平→统计→重启 | 10/10 |
| 后台五视图联调 `check-views-ui` | 总览 / 档案 / 获客 / 统计 / 订单台 / 结算页 / 登录 | 7/7 |
| 小程序三态联调 `check-miniprogram-app` | 客户下单 / 陪诊员执行 / 我的资料 / 登录 / 权限 | 8/8 |
| 经营总览同值对拍 `check-overview-consistency` | 总览 ↔ 统计 ↔ 结算台 ↔ 订单台 ↔ 小程序摘要逐项同值、统计明细同范围、切换统计期、空库 | 10/10 |
| 故障隔离与恢复 `smoke-resilience` | 写盘失败 / 半完成状态 / 并发派单 / 投递失败补投 / 快照损坏重启 / 跨重启补投 | 14/14 |

累计 19 套、193 项检查全部实跑通过；事件从落库到对端收到中位 1ms。

### 7.1 陪诊中不中断：故障发生时用户看到什么

| 故障 | 系统行为 | 用户看到 |
|---|---|---|
| 写盘失败（磁盘满 / 进程被杀在写盘途中） | 内存回滚、磁盘保持旧版本、不产生半截数据；返回 503 可重试 | 「订单状态未变更，请稍后重试（本次不会产生重复数据）」，原样重试即成功 |
| 收款流水已入账但订单快照没写成 | 撤销本次流水，订单不前进 | 同上，重试后账目只有一条有效流水（不多收、不少收） |
| 通知投递失败（对端断网 / 传输层异常） | 事件留在待补投箱，每秒补投，收件端按 eventId 去重 | 「已落库，对端同步通知正在补发，可稍后刷新查看」——不会误以为下单失败而重复下单 |
| 过程留痕写盘失败 | 不宣告成功；同一节点重复提交只写一条、版本不递增 | 「本次留痕未写入，请重试（不会产生重复记录）」 |
| 进程崩溃后重启 | 启动自检：快照损坏自动退回上一份备份、动作日志与快照比对、积压通知补投、过程记录与收款流水归属核对 | 服务正常启动；`/api/health` 的 `recovery` 与数据目录 `boot-report.json` 列出需人工核对的订单号 |

## 8. 上线前必须处理的边界

1. **多实例部署**：事件广播目前是单进程内存面。部署两台以上时把 `EventBus.emit` 的内容写入 Redis Pub/Sub
   或消息队列，各实例订阅后推本机连接；`eventId` 由 `bootId:seq` 改为 `orderId:seq` 以跨实例单调。
2. **存储替换**：整表落盘适合单人公司日 10–40 单；上千单/日改 PostgreSQL，`orders.version` 与
   `actions` 幂等键保持同样的唯一约束。
3. **订阅消息兜底**：小程序切后台收不到 WebSocket 推送，客户关键节点（已接单、已结清）应再发一条微信订阅消息。
4. **域名与协议**：小程序正式发布需要已备案的 https 域名并在微信后台配置 socket 合法域名。
5. **账号服务**：账号库在 `backend/src/repos.js` 的 `ACCOUNT_SEED`（仅演示，密码加盐摘要）；正式接入需替换为
   微信手机号快捷登录，并把 `ACCOUNTS` 换成数据库表。
6. **微信支付**：`backend/src/pay-callback.js` 当前用 HMAC 令牌验签（联调用），上线前必须 `setGateways()`
   注入 APIv3 平台证书验签与 `resource` 解密；未注入时回调一律 401，不会误入账。
