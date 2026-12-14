# 美国、澳大利亚外债来源与提取实测

实测日期：2026-12-14。查询：美国、澳大利亚 external debt 2015–2025。

## 结论

官方数据来源确实存在；当前问题包含文件/网页提取和标准观测映射的缺口，并非只能解释成“网上没有数据”。本次测试未调用生产搜索提供商、未登录截图中的用户会话，因此不能据此断言该次线上任务是否真的搜到了这些 URL，或是否运行了最新代码。

## 实测证据

- 世界银行 IDS 指标 `DT.DOD.DECT.CD` 对 USA/AUS 2015–2025 返回 HTTP 200、22 条记录，数值全部为空。这个接口无法提供本次所需序列。
- 美国财政部 Gross External Debt 官方目录含 2015–2025 每年第四季度 Table A 链接。表页直接显示统计日期、单位 U.S. Dollars in Millions 和 Gross External Debt Position 总额；当前 `portalHtmlRows()` 对这些页面返回 0 行。
- 美国 2024 年末表可读到总额 27,629,576（百万美元）；2025 年末为 29,448,233（百万美元）。这是财政部季度末总外债口径，不能未经定义核对就等同于世界银行 IDS 指标。
- 澳大利亚 ABS 发布页通过真实 `SiteDataDiscoveryService` 和 `DocumentParserService` 返回 8 个来源（包含重复时期和部分无关表格，不能都算作外债有效数据）。Table 17 `5302017.xlsx` 返回 190 条解析记录，但 `readAnnualTableRows()` 接受 0 条。
- 直接检查 ABS 原始 workbook，`Data1` 第 1 行才是指标名称，第 2–10 行是单位、频率、系列 ID 等元数据，第 11 行起才是季度观测。当前解析器把第 24 行的一组日期和数值选为表头；同时原表没有标准 countryCode/year/indicatorCode/value/unit 行结构。原始序列确实包含 2015–2025 各年 12 月季度标签的数据。

## 具体代码原因

1. `site-data-discovery.service.ts` 的 `extractLinks()` 只接受引号包围的 href；财政部页面实际有大量合法的无引号 href，因而漏掉正文数据链接。
2. 目录在 `home.treasury.gov`，链接指向 `treasury.gov` 并重定向到 `ticdata.treasury.gov`。现有精确同主机边界会挡住站内发现；直接表页作为独立根来源可以访问，但复杂表格仍解析为 0 行。不能为了修复而无条件放开任意跨站下载。
3. `portal-html-tables.ts` 要求规整表头、列宽和非空唯一列名。财政部表格以空白布局行、标题和单位行开头，不符合当前解析契约。
4. `document-parser.service.ts` 的 `findHeaderRow()` 主要依据非空格数量和有限的语义关键词评分，可能把 Excel 数据行当表头；ABS 实际重现该问题。
5. `annual-observations.ts` 的 `readAnnualTableRows()` 主要校验标准行结构，并不把任意宽表/多行元数据转换为该结构，也不自动推定实体、年末口径或进行 AUD/USD 换算。因此“下载成功/有解析记录”和“可用于年度比较的有效观测”是不同阶段。

## 线上截图的判断边界

截图的 0 个来源不能区分搜索未返回、网络失败、解析拒绝、缓存旧任务等情况。需要该 run 的 `retrievalTrace` 或服务器日志，才能确定截图任务在哪一阶段终止。本地没有可用的生产环境凭据或搜索服务密钥，本次未执行生产提供商请求，也未部署或修改业务提取逻辑。

## 复现与原始记录

在 `apps/api` 执行：

```powershell
node -r ts-node/register/transpile-only scripts/probe-external-debt.cjs
```

脚本只读取公开官方页面，不写应用数据库，不调用付费搜索。完整 URL、HTTP 状态、实际目录链接、原文总额、解析条数、年度校验条数和网络失败记录见同目录 `external-debt-live-probe.json`。脚本中的原文总额和原始 Excel 序列用于诊断，不会作为已核验业务观测写入系统。
