# typo-proof v0.3 · 扩大可检错误类型

- 版本：v0.3 定稿（阶段一 · 待在闸门1 确认）
- 日期：2026-11-18
- 前置：`PLAN.md`（v0.2，已实现并验收）。本文件只写增量。
- 目标产物：`@local/typo-proof` 升级，仍是一个插件、一个工具、一个面板。

---

## 0. 一句话

在现有「只认单字替换」之外补三条能力：**漏字能补、多字能删、标点与空格能检出**。前两条走「三采样 + 盲复核」，后两条**移植日记项目里那两套已经跑熟的确定性规则**，不进模型。

---

## 1. 背景：现有盲区

| 现象 | 根因（代码位置） |
|---|---|
| 漏字 / 多字检不出 | `diff.extractEdits` 只把「删一字 + 紧邻插一字」认成编辑；纯插入、纯删除没有配对，`edits` 为空，该样本被当成「没改动」 |
| 标点 / 空格检不出 | ① 提示词明令「不改标点」；② `candidates` 要求 `orig`/`sugg` 都是汉字，一个标点编辑让**整次采样**作废 |
| 复核层救不回 | `pipeline.reviewCandidate` 复用同一个 `compare`，复核模型补的字同样落不进 `edits` |
| 写入层表达不了 | `docx-write.sliceParagraph` 只产出「del 原字 + ins 新字」一对 |

**实测规模**（`C:\Users\autod\Documents\GitHub\ChromaTest\uploads`，13 个日记 docx，25944 段，172 万汉字）：

| 类别 | 命中 | 说明 |
|---|---|---|
| 汉字间半角 `,;:!?` | 7 | 真错 |
| 汉字紧邻半角括号 | 33 | 多数真错 |
| 汉字间空格 | 34 | 混着列表分隔（合法）与误打（真错） |
| 连续空格 `{2,}` | 624 | 575 处在 2023，几乎全是行首缩进 |
| 段末无终止标点 | 14176 | 绝大多数是标题/列表 |

这组数字说明：**规则必须带语境白名单**，否则误报会压过真错。日记项目里那两套技能已经把这套白名单磨过了。

---

## 2. 规则来源与融合方式

### 2.1 来源

| 来源 | 路径 | 内容 |
|---|---|---|
| 标点 | `C:\Users\autod\OneDrive\旧事重提\日记\.claude\skills\docx-punct-check\scripts\check_punct.py` | 五类规则 + 误报白名单 |
| 空格 | `...\docx-space-check\scripts\check_spaces.py` | R1~R4 + 段首标题行两级分类 |
| 回归用例 | `...\docx-punct-check\scripts\test_rules.py` | 28 条自造正反例 |

### 2.2 标点五类（优先级照抄）

| 类 | 优先级 | 内容 |
|---|---|---|
| 中英标点混用 | 高 | 中文语境里的半角 `, ; : ? ! . ( ) " '`，建议换全角 |
| 配对错误 | 高 | `“” ‘’ 《》 （） 【】 〔〕 「」 『』 〈〉` 未闭合、多一个、方向反 |
| 连续标点 | 中/低 | `，，` `。。` `？？。` `。，`；`！！` `？？` 记低 |
| 省略号/破折号 | 中 | `...`→`……`、`--`→`——`、单个 `…`、单个 `—` |
| 段末缺标点 | 低 | 段内有 `。！？` 却以文字结尾，段长 ≥15 |

**必须照搬的误报白名单**（少一条就会满屏噪声）：

- 两侧都是英文字母数字：`3.5`、`ASP.NET`、`12:30`、`a, b`
- `.` 后紧跟英文字母：`.NET`、`.com`；`.` 前是字母数字：`etc.`
- 段内无汉字（纯英文段）；英文字母 > 2×汉字（英文为主段）
- `...` / `--` 附近 4 字内无汉字
- 两个数字之间的单个 `—`（`10—20`）
- 网址、邮箱、代码片段、命令行参数（`--without-verbs`）
- 纯英文/代码的括注：`(pdd)`、`(ABC)`
- 英文撇号：`doesn’t`
- 跨段引号（上一段未闭合、下一段接着引）
- `##…##` 加密段（可跨段）
- 目录、标题样式整段跳过
- 科研/技术段落单独归类（代码、公式、路径、数据密度）
- 同编号连续 ≥20 段的「按日一句话」月列表，跳过段末标点

### 2.3 空格 R1~R4

命中 = 一个空格串（半角 / 全角 `　` / 不换行 `\xa0`，**制表符不算**）两侧落在：

| 规则 | 两侧 |
|---|---|
| R1 | 中文 ↔ 中文 |
| R2 | 中文 ↔ 中文标点 |
| R3 | 中文 ↔ 英文 |
| R4 | 中文 ↔ 数字 |

**两级分类**：空格在段首前 12 字符内且全段 <80 字 → 「段首标题行」（`20 重装平板`、`眼睛 眼镜 专业课考试`），默认只计数不报；其余进正文清单。

### 2.4 移植方式

- Python → JS，逐条对齐，**常量与正则原样搬**（`ASCII_SWAP`、`PAIRS`、`TERMINAL`、`MIN_LEN_ENDS`、`HEAD_POS/HEAD_LEN`、`RULES`、`CPUNCT`、技术段落的一组正则）。
- `test_rules.py` 的 28 条用例原样转成 `test/mechanics.test.js` 的断言表，作为回归基线。
- 不引第三方依赖，不调 Python。

### 2.5 不融合

`docx-structure-check`（日期结构、目录一致性）不融合：它查的是时间线，不是文字对错，属于另一件事。需要时继续用那个技能。

---

## 3. 功能需求

| # | 需求 | 验收方式 |
|---|---|---|
| REQ-19 | **漏字**：句级三次采样中 ≥2 次在**同一插入点**给出**同一个** 1~3 字字符串 → `type=insert` 候选 | 单测：3 次同点同字、2 次、不同点、跨字 |
| REQ-20 | **多字**：≥2 次在**同一位置删掉同一个** 1~3 字字符串 → `type=delete` 候选 | 同上 |
| REQ-21 | 增删类用**结构判定**替代相似度：全句只允许一处编辑，且是纯插入或纯删除、长度 1~3、其余逐字相同；多字增删不因 `similarity < 0.8` 被误判改写 | 单测：删 3 字不被作废；删 4 字作废 |
| REQ-22 | **标点**：移植 2.2 五类，含全部白名单 | `test/mechanics.test.js` 28 条 + 补充 12 条 |
| REQ-23 | **空格**：移植 2.3 R1~R4 + 段首分类 | 单测 10 条 |
| REQ-24 | 机械类（标点/空格）**不采样、不投票、不过盲复核**，直接 `review.status=confirmed`、`review.note=规则检出`、`source=rule` | 报告断言 `samples === []`、模型调用次数为 0 |
| REQ-25 | 修订形态三种：`insert` 只写 `w:ins`；`delete` 只写 `w:del`；`replace` 沿用 v0.2；`punct`/`space` 按替换写 | 解 XML 断言 |
| REQ-26 | 修订作者：语义类 `typo-proof`，机械类 `typo-format` | 解 XML 断言 `w:author` |
| REQ-27 | 面板 / CSV / report 增加 `type`（错字/补字/删字/标点/空格）、`source`（llm/rule）、`rule`（规则名） | CSV 列断言 + 面板冒烟 |
| REQ-28 | 开关：`checkInsert` / `checkDelete` / `checkFormat`，面板可改 | 设置单测 |
| REQ-29 | 现有 5 条 known-typos 仍全中；移植的 28 条标点用例全过 | 回归 |
| REQ-30 | 提示词变更必须升 `PROMPT_VERSION` | 单测：旧版本键不命中 |
| REQ-31 | 测试样本**全部新造**，不读真实日记（你要求） | 测试只依赖 `test/fixtures/` 下的自造文件 |
| REQ-32 | 低优先级（段末缺标点、连续标点）只进报告/面板/CSV，**不写入副本** | 断言副本 XML 里不含这两类的 `w:ins`/`w:del` |
| REQ-33 | 月列表：同 `numId` 连续 ≥20 段，跳过段末缺标点 | 单测：20 段同编号不报、19 段报 |

---

## 4. 技术方案

### 4.1 两条通道、两种粒度

```
docx → 解析段落
        ├── 语义通道（错字/补字/删字）：按句切分 → 三次采样 → 候选 → 盲复核
        └── 机械通道（标点/空格）：按段扫描（沿用 docx-read 的 paragraph.text）
                     ↓ 映射回句（用 sentence.start）
              按位置合并 → 写修订副本 → 报告
```

**为什么机械类按段**：配对、段末缺标点、月列表、段首分类都依赖整段；按句扫描会把一个句子的引号拆到两句，误报立刻上来。

### 4.2 为什么机械类不进模型

- 模型对半角逗号不敏感，三次采样大概率一个字都不改；改了也会被 `isHanzi` 拦掉。
- 这类判断是可判定的，不需要语义。
- 规则已经在你日记上跑过几轮，白名单是磨出来的；重写一遍不如照搬。

### 4.3 被否决的方案

| 方案 | 理由 |
|---|---|
| 把标点/空格塞进采样提示词 | 模型不认为这是错；170 万字多烧几千次调用，收益个位数 |
| 用简单正则直接报 | 会报出 `.NET`、`3.5`、`10—20`、英文段落，噪声压过真错 |
| 机械类也走盲复核 | 复核提示词是「只改错别字」，模型会把半角逗号判成没错，全部 rejected |
| 一次支持任意长度增删 | 长度 ≥4 几乎必然是改写 |

---

## 5. 系统结构

```
docx-read（改：补 numId 可选）
  ├─ segment（不变）
  ├─ mechanics（新：标点 + 空格，来自日记项目两套规则）
  ├─ diff（改：insert/delete）
  ├─ candidates（改：按 kind 投票）
  ├─ prompts（改：放开 1~3 字增删）
  ├─ pipeline（改：合流、低优先级处理、报告）
  └─ docx-write（改：三种形态、双作者名）
```

---

## 6. 数据结构

```js
Edit = {
  kind: 'replace' | 'insert' | 'delete',
  pos: number,      // replace/delete：被改字位置；insert：插入点（pos === 句长表示句末）
  orig: string,     // 1~3 字；insert 为 ""
  sugg: string,     // 1~3 字；delete 为 ""
}

Candidate = {
  id, type: 'replace'|'insert'|'delete'|'punct'|'space',
  kind, paraIndex, sentenceIndex, pos, paragraphPos,
  orig, sugg, votes, source: 'llm'|'rule',
  rule: string,     // 机械类：half-comma / pair / repeat / ellipsis / no-end / R1..R4
  prio: 'high'|'mid'|'low',
  sentence, context, samples, review,
}
```

---

## 7. 模块划分

| 模块 | 新增职责 | 不负责 |
|---|---|---|
| `lib/mechanics.js`（新） | 标点五类 + 空格 R1~R4 + 全部白名单 + 段级跳过 | 不调模型、不写 XML |
| `lib/tech.js`（新，或并入 mechanics） | `isTechnical(text)` 的 JS 移植 | 不做判定 |
| `lib/diff.js` | 三种 kind，增删走结构判定 | 不判合法性 |
| `lib/candidates.js` | 按 kind 投票，门槛统一 2 | 不判规则类 |
| `lib/prompts.js` | 放开 1~3 字增删，仍禁改写；升版本 | 不管调用 |
| `lib/pipeline.js` | 两通道合流、冲突、低优先级处理 | 不碰 XML |
| `lib/docx-write.js` | 三种修订形态、双作者名 | 不决定改什么 |
| `lib/segment.js` | 增加「段级跳过」导出（标题/目录/加密/月列表） | 不扫标点 |
| `client.js` | 类型徽标、开关 | 不做判定 |
| `index.js` | 配置与工具参数 | 不含算法 |

---

## 8. 交互逻辑

1. 「开始检查」→ 解析 → 段级过滤（目录/标题/加密/英文为主/技术段落）。
2. 机械扫描先跑（零成本）：标点、空格 → 候选，`source=rule`，`review=confirmed`。
3. 语义采样照旧（仅对被检句子）。
4. 盲复核只跑 `source=llm`。
5. 合并：同 `pos` 机械类内部 `punct > space`；机械与语义同 `pos` 保留语义类，机械记 `superseded`。
6. 写入：语义类与高/中优先级机械类写副本；段末缺标点、连续标点只进报告（REQ-32）。
7. 报告/CSV/面板带类型、来源、规则名、优先级。

---

## 9. 异常情况

| 场景 | 处理 |
|---|---|
| 规则命中落在超链接内 | 写入跳过，记 `hyperlink` |
| 插入点在段末 | 挂到最后一个非空 run 末尾 |
| 插入点跨 run 边界 | 挂到左侧 run |
| 同一位置两条候选（删 vs 换） | 换优先，删进 `alternatives` |
| 机械类同位置多条（`，` 同时命中半角与缺空格） | 取 `punct > space` |
| 技术段落误判为正文 | 报告里 `tech` 表单列，可人工复核 |
| 缓存里是 v0.2 采样 | `PROMPT_VERSION` 升到 `2026-11-18.1` 后不命中 |
| 文档有 `##…##` 跨段加密 | 沿用 v0.2 跳过，机械通道同样屏蔽 |

---

## 10. 边界条件

| 边界 | 处理 |
|---|---|
| 月列表（同 numId 连续 ≥20 段） | `docx-read` 补解析段落直接的 `w:numPr/w:numId`，只跳过段末缺标点；样式间接继承的编号读不到时退化为不跳过 |
| 段首缩进空格 | 归「段首标题行」，只计数 |
| 段首空格在 12 字内但段长 ≥80 | 归正文，照报 |
| 数字小数点、`12:30`、`3.5` | 不报 |
| 英文为主段（英文 > 2×汉字） | 整段跳过 |
| 技术段落（路径/代码/公式） | 单列 `tech`，不进主清单 |
| 纯英文段 | 跳过 |
| 段末以 `，、；：` 结尾 | 不报（引出下文） |
| 段末是英文/代码 | 不报 |
| 全文无命中 | 报告照生成，副本不生成 |

---

## 11. 修改范围（基线）

```
plugins/typo-proof/
  PLAN-v0.3-扩检测范围.md
  lib/diff.js
  lib/mechanics.js            （新增）
  lib/tech.js                 （新增）
  lib/candidates.js
  lib/prompts.js
  lib/pipeline.js
  lib/segment.js
  lib/docx-read.js            （改：numId）
  lib/docx-write.js
  lib/settings.js
  index.js
  client.js
  README.md
  test/diff.test.js
  test/candidates.test.js
  test/mechanics.test.js      （新增，28 条移植 + 补充）
  test/tech.test.js           （新增）
  test/docx-write.test.js
  test/pipeline.test.js
  test/settings.test.js
  test/known-typos.test.js
  test/fixtures/synthetic/*.json   （新增，自造样本）
```

仓库外不动，不重启 dsh。

---

## 12. 实现步骤

| # | 步骤 | 验证 |
|---|---|---|
| 1 | `diff` 三种 kind + 结构判定 | `test/diff.test.js` |
| 2 | `candidates` 按 kind 投票 | `test/candidates.test.js` |
| 3 | `prompts` 放开 1~3 字增删 + 升版本 | 单测 |
| 4 | `mechanics` 标点五类 + 白名单 | `test/mechanics.test.js` 28 条 |
| 5 | `mechanics` 空格 R1~R4 + 段首分类 | 单测 10 条 |
| 6 | `tech` 技术段落判断 | `test/tech.test.js` |
| 7 | `docx-read` 补 `numId` + `segment` 段级跳过（标题/目录/月列表） | `test/segment.test.js` 月列表用例 |
| 8 | `docx-write` 三形态 + 双作者 | 解 XML |
| 9 | `pipeline` 合流 + 报告 + CSV | `test/pipeline.test.js` |
| 10 | `client` / `settings` / `index` 开关与徽标 | 面板冒烟 |
| 11 | `README` 更新 | 人工 |
| 12 | 自造样本端到端 | `test/fixtures/synthetic` |

---

## 13. 测试方案

- 框架：`node --test`，单线程。
- 维度：
  1. 标点 28 条移植 + 12 条补充（技术段落、跨段引号、月列表）
  2. 空格 10 条（含 `\xa0`、全角、段首分类）
  3. 技术段落 6 条（照搬 `test_rules.py`）
  4. diff：增删 1~3 字、4 字作废、句末插入
  5. candidates：2 票同点同字、混票、不同点
  6. docx-write：纯插入、纯删除、段末插入、run 边界、双作者
  7. pipeline：两通道合流、superseded、低优先级不写副本
  8. known-typos 5 条回归
  9. 月列表：20 段同 `numId` 跳过、19 段不跳过、中间插入无编号段后重新计数
- **自造样本**（REQ-31）：`test/fixtures/synthetic/` 下用 JSON 存「干净句 + 注入错误 + 期望候选」，覆盖漏字、多字、半角、空格各 10 条，不引用任何真实日记。
- 端到端：自造一份 docx（用现有 `test/fixtures/mini-docx.js` 生成），跑完整管线，断言副本修订数与报告一致。

---

## 附：已定决策（环节3 追问闭环）

| # | 决策 | 落点 |
|---|---|---|
| Q1 | 连续多字增删支持 1~3 字 | REQ-19/20/21 |
| Q2 | 增删投票门槛 2 票，与错字一致 | `candidates` |
| Q3 | 机械类修订用独立作者名 `typo-format` | REQ-26 |
| Q4 | 列表/段首标题行归「段首分类」，只计数不报 | §2.3 |
| Q9 | 低优先级（段末缺标点、连续标点）只报告，不写副本 | REQ-32 |
| Q10 | 只融合标点 + 空格，不含结构检查 | §2.5 |
| Q11 | 本轮补 `numId` 解析，精确跳过月列表 | REQ-33 |
| Q6 | 不用已有日记做样本，测例全部新造 | REQ-31 |

未决：无。
