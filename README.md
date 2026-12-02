# 材料装配工单的属性引用与变更扩散

装配工艺的用料表是一棵树：整车配置把**合格供应商**向下传，实际选用的组件把**重量、推荐接口、风险提示**向上汇总。本项目把这些条件实现成一门可被 Node.js / JavaScript 项目编译的用料语言 BOML（Bill-of-Materials Language），并提供三个可被下一条用料线直接调用的入口：**编译、运行、订单复验**。

## 语义保证（对应业务约束）

| 业务情形 | 工具结论 | 说明 |
| --- | --- | --- |
| 约束网络存在且仅有一个一致赋值 | `unique` | 合法固定点，直接生成订单选择 |
| 存在多个有业务差异的固定点 | `multiple` | 列出 `options` 与差异单元，交负责人选择，**绝不擅自挑默认供应商** |
| 接口与供应商互相决定、无法收敛 | `oscillating` | Tarjan 强连通分量给出环上单元路径，不用默认值断环 |
| 材料来源在目录中缺失 | `unresolved` | 记录缺失事实路径，不能用默认供应商把环断开 |
| 固定值与约束冲突 | `contradiction` | 报告矛盾单元 |
| 某变体不走含环路径 | 该变体仍 `unique` | 求解只使用该变体编译后的活动语句，另一个变体的环不阻断本变体 |

## 语言一览

资料目录 `inputs/` 包含 `program.bom`（用料程序）与 `variants.json`（供应商目录、端口目录、替代件清单、事件流、历史档案与振荡对照目录）。

```boml
variant city
variant fleet
node base depends carrier and plug          # 部件树，被引用部件自动登记为叶子
inherit carrier.supply = base.supply         # 父 -> 子：合格供应商向下传
derive base.port = carrier.port              # 子 -> 父：实际接口向上汇总
derive base.supply = if variant=fleet then port.supplier else Atlas
derive carrier.port = spec(carrier.supply).port   # spec() 进入供应商规格目录
choose plug matching base.port               # 在合格替代件间按端口选择
derive base.weight = sum(probe.weight, meter.load)  # 数值聚合
import "./parts.bom" when variant=fleet      # 可导入部件定义，可带变体门控
```

语句都可以追加 `when variant=<名称>` 门控。编译器在编译期判定每条语句在每个变体下是否激活，因此“当前变体没走的依赖”不会要求它真实存在，也不会把别的变体里的环带进来。

表达式支持 `if ... then ... else`、等值比较、`+ - * /`、成员访问 `a.b`、内建函数
`spec()`（供应商规格）、`sum()`（数值汇总）、`union()`（集合汇总）。

## 三个入口

统一从包根导出（`package.json` 的 `exports`）：

```js
import { compile, run, runAll, OrderLedger, validateOrder, impactQuery, FactStore } from './src/index.mjs';
```

1. **编译** `compile(source, { facts, sourceName, loader })`
   展开 import、按变体裁剪语句、构建部件树与每变体的活动语句/外部事实引用/缺失事实。
2. **运行** `run(compiled, variant, { facts, pins })`
   弧一致性剪枝 + 回溯枚举固定点，返回 `unique / multiple / oscillating / unresolved / contradiction`。
   `pins` 用来表达负责人对多解释方案的拍板。
3. **订单复验** `OrderLedger` + `validateOrder` + `impactQuery`
   重放签发事件，把每次签发的选择、负责人固定的单元、事实目录哈希封进签发依据（basis）。

### 命令行

```sh
node src/cli.mjs compile                 # 编译，输出按变体裁剪的结构
node src/cli.mjs run --variant=fleet     # 求解单个变体；缺省求全部
node src/cli.mjs replay                  # 重放 events 并复验已签发订单
node src/cli.mjs impact                  # 变更扩散：哪些订单可照原依据继续
```

也可用 npm 脚本：`npm run compile|run|replay|impact`。

## 订单复验的三类结论

已签发订单冻结的是**当时的供应商、尺寸与可替换项**以及依据的事实哈希。新部件加入后草稿继续计算，复验把变化分成：

- `unchanged`：仅显示名变化或无事实变化，可照原依据继续（显示名走独立别名层，规范 ID 与哈希不变）。
- `interchangeable`：原选择仍被某个可行方案包含、属合格替代，但选择面或依据已变，需要负责人重新同意。
- `incompatible`：原选择在新事实下不再构成可行固定点，相邻订购件不再配套。

`impactQuery` 逐单返回结论、变化的事实路径、受影响单元与相邻订单，回答“哪个部件事实改变了哪些已办事项、哪些订单可照原依据继续”。共享任一单元的已签发订单互为相邻订购件，避免只刷新一页而漏掉另一处依赖。

## 本地运行

使用 Node.js 22 与锁定环境（零运行时依赖）：

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

测试覆盖词法/语法、导入展开、when 门控、唯一固定点、多解释、振荡与变体隔离、未知来源、数值聚合、订单三类复验与变更扩散，共 30 个用例。

## 目录结构

```
src/
  boml/        词法、语法、编译、事实层、求解器、错误类型
  orders/      签发依据（basis）、事件重放与复验、变更扩散
  index.mjs    公共 API
  cli.mjs      命令行入口
test/          node:test 测试与夹具
inputs/        离线资料 program.bom、variants.json
```
