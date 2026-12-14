# 美国、澳大利亚外债：QEDS 与当前取数链路差异

日期：2026-12-14。

## 原因

1. 研究问题先被映射成业务指标 `external_debt_stocks_usd`，原固定官方指标是 IDS 的 `DT.DOD.DECT.CD`。USA/AUS 2015–2025 接口返回 22 条 null，不能据此推断 QEDS 也没数据。
2. 用户给出的 QEDS 是另一个数据库 source=22、另一个指标 `DT.DOD.DECT.CD.AR.US`，API 返回季度、美元计价的全经济体外债存量。
3. QEDS 实际响应 `countryiso3code=""`，国家 ISO3 在 `country.id`；期间为 `2015Q4` 等。原世界银行标准化分支只接受非空 countryiso3code 和四位年份，即使改了 URL 仍会过滤这些观测。
4. 原跨站搜索和模型网页/Excel 提取不能自动更改官方 API 的上述固定接收条件。截图来源为 UNdata，来源数量不等于已取得正确 QEDS 的数值。未访问生产该用户的任务日志，不能据截图判定当前服务器是否运行新版本或返回了旧任务缓存。

## 已实现与实测

- 已核实 QEDS 官方接口补查：`https://api.worldbank.org/v2/country/USA;AUS/indicator/DT.DOD.DECT.CD.AR.US?source=22&format=json&date=2015Q4:2025Q4&per_page=100`。
- 已通过真实 `WorldBankDataService → AnnualResearchService → assessAnnualCoverage` 链路取回 22/22 项，2015–2025 两国每年 Q4；与用户表中 22 个四舍五入到三位小数的十亿美元数值逐项一致。
- 实测约 11.9 秒，包含一次公开 API 8 秒超时及重试。该时长只代表本机本次取数，不含线上模型规划、网络搜索、存储或前端展示。
- 大模型通用布局引擎增加 JSON 支持：从任意包装和嵌套字段中选择真实国家、期间、数值、指标和单位字段，可在有明确证据时声明年末存量选择；不按网站增加字段名规则。该模型分支使用模拟模型方案测试，本地没有真实千问凭据，未做实际模型验收。
- 未部署。本次真实验收只读公开 API，并以空仓储替身跳过应用缓存，不读写应用数据库。

## 数据与出处

统一来源：[World Bank QEDS SDDS](https://databank.worldbank.org/source/quarterly-external-debt-statistics-sdds)。单位美元；CSV 展示单位十亿美元，保留三位小数。数据更新标记 2026-10-30。美国 2025 年 Q4=29,427.410 十亿美元，澳大利亚=1,847.172 十亿美元。

`qeds-year-end-2015-2025.csv` 是完整 11 年比较表；`qeds-year-end-acceptance.json` 保留实际覆盖、逐项对照、原始美元值、季度/指标/接口引用与检索轨迹。

需纠正用户转述中的一个结论：当前[美国财政部 2025 Q4 Table A](https://ticdata.treasury.gov/resource-center/data-chart-center/tic/Documents/debta2025q4.html)给出的总额为 29,448,233 百万美元，即 29,448.233 十亿美元，与 QEDS 的 29,427.410 相差 20.823 十亿美元。两个发布源当前并不一致；可能涉及版本/修订，但本次没有核实差异形成原因，不能直接宣称已交叉核对一致。统一比较表应明确使用 QEDS 的同版本数据。

复现：在 apps/api 下运行 `node -r ts-node/register/transpile-only scripts/probe-qeds-year-end.cjs`。不需要模型/联网搜索密钥，也不写业务库。
