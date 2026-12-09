# Render Perception 验收提示词

把下面任意一段提示词原样粘贴给 Nexus 桌面端的 Agent（新会话、允许工具调用），
即可验证 render perception（渲染感知 / 视觉验收）是否真的生效。

- **提示词 A**：完整验收（推荐）——覆盖整副 deck 的逐页测量、focus 钻取、
  缓存命中、修复前后 `render_compare`、docx 分页 QA、pptx 双轨、pdf 原生包几何 QA。
- **提示词 B**：30 秒冒烟——只验证「逐页测量 + focus + 缓存」三条核心链路。

> 关键语义（先读）：`ok:true` 只代表「渲染与测量成功」；
> `blocking:true` 代表「坏布局被验收门拦住了」。两者同时为 true 是正确的，
> 不要为了让 `blocking` 变 false 去删掉故意做坏的页面。

环境前提：当前项目目录已授权给工具；`docx.write` / `pptx.write` / `pdf.write` 需要
Settings → Native Packages 里的 office-write 原生包，未安装会返回 `needs_package`
（该项标 SKIP，不算感知能力失败）；PDF 视觉 QA 由 pdf-qa 原生包提供（Settings → Native
Packages 一键安装、离线优先、无需 npm），未安装时 `render_inspect` 的 .pdf 会返回明确的
`needs_package` 结构化错误而非静默失败。

---

## 提示词 A（完整验收）

```text
你是验收执行者。请严格按步骤调用工具，不要跳过步骤，也不要用文字描述代替真实工具结果。
所有产物写在当前项目根目录的 render-verify/ 下（用绝对路径），不要修改仓库源码。
最后输出验收表，每行必须附工具返回的原始数字/字段。

准备：调用 slides.write 生成 render-verify/acceptance-bad.html，slides 必须是这 5 页：
1) title="Render Perception Acceptance", bullets=["deck-wide QA","focus drill-down","cache"], layout="title"
2) title="Clean slide", bullets=["alpha","beta","gamma"], layout="content"
3) title="Broken: overflow", bullets=至少 32 条长句（每条 20 词以上，故意把内容顶出 540px 画布）, layout="content"
4) title="Broken: missing image", bullets=["hero image is intentionally missing"], image={path:"render-verify/does-not-exist.png", position:"right"}, layout="content"
5) title="Another clean slide", bullets=["delta","epsilon"], layout="content"

第 1 步（整副 deck 逐页测量）：
调用 render_inspect，参数只用 { source:"file", path:"<绝对路径>/render-verify/acceptance-bad.html", kind:"slide" }。
不要传 pageSelector，也不要传 focus。
记录：body.ok、body.blocking、body.pages、body.summary.errors、body.summary.top（id/severity/page）、
body.screenshotPath、body.ahash、body.fonts（未传 fonts 参数时省略/为空属正常）。
期望：ok=true；pages=5（证明不是只测第 1 页）；blocking=true；
summary.top 中至少有 page=2 的 content-out-of-bounds，以及 failed-media（文档级 finding，无 page）。
（summary.top 每个「规则+页码」只保留一条，25 条同类溢出不会把 failed-media 挤出去。）

第 2 步（focus 钻取隔离）：
2a) render_inspect({ source:"file", path:"<同上>", kind:"slide", focus:'section[data-index="2"]' })
    期望 blocking=true，body.focus 回显该选择器，summary.top 里的 finding 都属于这一页，screenshotPath 存在。
2b) render_inspect({ source:"file", path:"<同上>", kind:"slide", focus:'section[data-index="4"]' })
    期望 blocking=false（干净页不应被别的坏页连坐）。
记录两次的 blocking、body.focus、top 里的 id/page。

第 3 步（文件缓存命中）：
把第 1 步的参数原样再调用一次，记录第二次的 durationMs、screenshotPath、ahash。
期望：screenshotPath 与 ahash 与第 1 步完全一致；durationMs 明显更小（缓存命中，而不是重新渲染）。

第 4 步（修复后重新验收）：
调用 slides.write 生成 render-verify/acceptance-fixed.html：仍是 5 页，
但第 4 页去掉 image，第 3 页 bullets 减到 4 条。
再 render_inspect({ source:"file", path:"<fixed 绝对路径>", kind:"slide" })。
期望：ok=true；pages=5；blocking=false；summary.errors=0。

第 5 步（前后对比）：
render_compare({ a:{source:"file",path:"<bad 绝对路径>",kind:"slide"},
                 b:{source:"file",path:"<fixed 绝对路径>",kind:"slide"} })。
期望：b.ok=true、b.blocking=false；resolvedInB（只存在于修复前、现已消失的 finding）包含
content-out-of-bounds / failed-media；newFindingsInB（只在修复后出现）为空或只有 warning。
记录 resolvedInB、newFindingsInB 的 id 列表。
注意：similar/hashDistance 只是像素级参考，白底页面可能算出 distance=0，不要用它判断修复是否生效，
以 resolvedInB 是否消除了旧 finding、以及 b.blocking 是否变 false 为准。

第 6 步（docx 分页视觉 QA，需要 office-write 原生包）：
调用 docx.write 写 render-verify/acceptance.docx，
content.blocks = 1 个 heading + 6 段较长正文 + 1 个 4 列 5 行表格（其中一格放长段落）。
然后 render_inspect({ source:"file", path:"<docx 绝对路径>" })（kind 可省略）。
期望：ok=true；body.pages>=1；screenshotPath 与 ahash 存在；docx 走 .docx__page 分页预览（docx 规则包）。
若 docx.write 返回 needs_package：把本步标记 SKIP 并写明原因，继续后续步骤。

第 7 步（PPTX 双轨导出，需要同一个原生包）：
pptx.write 用与 fixed deck 相同的 5 页 slides 写 render-verify/acceptance.pptx；
期望返回 artifact type=ppt 且文件真实存在。若 needs_package 同样标记 SKIP。

第 8 步（PDF 几何 QA）：
如果第 6 步可用，用 pdf.write 生成 render-verify/acceptance.pdf 并 render_inspect 它；
否则在项目里找一个现成 .pdf 来测；都找不到就 SKIP。
若 pdf-qa 原生包未安装：先在桌面端 Settings → Native Packages → PDF QA 一键安装
（离线优先、无需 npm、无需重启；该包是桌面自持安装器，不在 nexus CLI 的 CATALOG 里），
再 render_inspect；安装前调用应返回 ok=false、
errorCode='needs_package' 与安装指引（诚实降级，不是静默失败）。
期望（已安装且启用）：ok=true、report/summary 由 pdfjs 文本层几何驱动、pages 等于页数、
且无 offscreen 截图（screenshotPath 缺省）。坏页（文本出界/超小字号/空页）会触发
pdf-empty-page / pdf-text-outside-page / pdf-tiny-font finding。

最后输出：
1) 表格：检查项 | 期望 | 实测 | PASS/FAIL/SKIP
2) 一行结论：能力是否生效
3) 不要修改源码、不要删除产物；任何工具报错都贴出原始 error 文本

判定规则：
- ok=true 且 blocking=true = 感知成功、验收门拦截，判 PASS。
- 只有以下情况判 FAIL：body.pages 少于页数、focus 没有隔离到单页、
  修复后仍 blocking、compare 没有消除旧 finding、或缓存没有命中。
```

---

## 提示词 B（30 秒冒烟）

```text
请在当前项目根的 render-verify/ 下做一次渲染感知冒烟测试，全程用真实工具调用：

1) slides.write 写 smoke.html，3 页：
   - {title:"Smoke", bullets:["one","two"], layout:"title"}
   - {title:"Overflow", bullets: 至少 30 条长句, layout:"content"}
   - {title:"Clean", bullets:["ok"], layout:"content"}
2) render_inspect({source:"file", path:"<smoke 绝对路径>", kind:"slide"})
   报告 body.ok / blocking / pages / summary.errors / summary.top[].page / screenshotPath / ahash。
   期望：ok=true、pages=3、blocking=true，且 top 里有 page=1 的溢出 finding。
3) render_inspect 同一文件，加 focus:'section[data-index="2"]'
   期望 blocking=false，body.focus 回显该选择器。
4) 把第 2 步参数原样再调用一次，报告 durationMs 与 screenshotPath/ahash。
   期望：screenshotPath/ahash 与第 2 步完全相同，durationMs 明显更小（缓存命中）。

最后给出 PASS/FAIL 结论。注意：ok=true + blocking=true 表示“感知成功且门拦住了坏页”，是 PASS。
```

---

## 判定速查

| 现象 | 含义 |
| --- | --- |
| `body.pages` 等于 slide 数 | 整副 deck 逐页测量生效（不再是只看第 1 页） |
| `summary.top[].page` 指向坏页 | 模型知道该修第几页 |
| `focus` 回显 + 只返回该页 finding | 钻取隔离生效 |
| 修复后 `blocking=false`、`resolvedInB` 含旧 finding | 验收门与前后对比生效 |
| 第二次相同调用 `durationMs` 骤降、`screenshotPath`/`ahash` 不变 | 文件缓存（`~/.nexus/render/cache/`）命中 |
| `.pdf`（已装 pdf-qa）`ok=true` + `pages` + pdf finding | 几何 QA 生效；未装则 `errorCode='needs_package'` + 安装指引，诚实降级不是静默失败 |
| `docx.write` / `pptx.write` 返回 `needs_package` | 原生包未安装，标 SKIP；与感知能力无关 |

产物位置：截图在 `~/.nexus/render/captures/`，缓存条目在 `~/.nexus/render/cache/`。
