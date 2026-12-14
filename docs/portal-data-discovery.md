# 动态门户数据接口与下载发现

## 行为

站内数据发现沿用 `SiteDataDiscoveryService.discover()`，接入现有联网检索、来源补充和年度检索流程。触发判断使用数据／数值／排名诉求、时间范围、年度／季度／月度序列和语义规划中的指标查询意图，不依赖特定指标白名单。光伏装机、专利申请、医院床位、铁路里程等未专门编码的指标同样可以触发。普通定义、政策解释问题不会仅因出现指标名或年份而触发（明确要求数据的除外）。

目录与下载排序使用中英文分词、URL 主题词、链接的 aria-label/title、所在列表项／表格行的标题，以及既有指标别名和规划器给出的翻译。语义规划中的指标、时期、意图会传到站内发现；未知指标按原词匹配，跨语言未知指标需要规划器提供对应翻译，不凭空猜测语义。没有外债专用加分。目录页同层优先访问更相关的主题链接，减少无关目录耗尽预算。

除原有 HTML 链接外，支持：

- `data-download-url`、`data-export-url`、`data-api-url`、`data-data-url` 按钮属性。
- 页面和同源 JS 中的具体 `dataUrl/downloadUrl/exportUrl/apiUrl` 配置、字面量 `fetch()` / `axios.get()` 地址，以及 CSV、JSON、XLS、XLSX 地址。
- 无文件扩展名的接口／下载响应，根据 Content-Type 进入现有文档解析器。
- 通过 Content-Disposition 文件名和 format/fileType 参数识别二进制下载的类型；结合链接的 aria-label/title 和查询词优先下载相关表格，避免只取页面最前面的文件。
- JSON 数组及 `data/results/records/observations/items` 数据包装，转换为数据行数组；保留原字段，并将 `iso3/location/timeLabel/unitLabel` 映射到现有范围校验支持的字段。
- `rows/payload/response` 包装，以及 `columns/fields` 列名与 `data/rows` 二维数组的表格响应；拒绝不齐整、重复列名的二维表。
- HTML 内直接显示的数值表格：保留列名、单位文本、caption、空值，展开明确的 rowspan/colspan 多层表头。不从散文或图形推测数值；嵌套布局表、列名重复或结构不齐整的表格跳过。
- 响应中的 `nextPage/next/links.next/pagination.next` 或 HTTP `Link: <...>; rel="next"` 分页链接。

不执行网页 JavaScript，也不拼接不完整的 JS 表达式、猜测国家或指标编号。必须登录、带签名、需 POST 参数、WebSocket 或专有 SDMX 格式的接口需要单独适配。外部 JS 只扫描前 3 个同源脚本；动态加载的模块不会递归执行。

## 联合国人口门户

对于 `https://population.un.org/dataportal/data/indicators/{ids}/locations/{ids}/start/{year}/end/{year}/...`，保持页面中明确的指标、地区、年份范围，调用同源官方 `/dataportalapi/api/v1/data/...` 接口。

在 API 环境配置中填写可选的 `UN_POPULATION_API_TOKEN`（官方人口数据 API 令牌，与千问密钥不同）。令牌只发送到 HTTPS `population.un.org/dataportalapi/api/v1/`，不会发送到网页、其他网站或跨站重定向。配置后需要重启 API 服务。未配置或令牌无效导致的 401 不会被当成数据；现有网页来源及 WPP 官方文件获取路径继续保留。

## 限制与完整性

国家年度检索（`AnnualResearchService`）在缓存和世界银行 API 之后若仍有缺口，也会执行网站搜索与通用下载发现；之前该步骤仅在地区数据分支内执行。这个补查循环按未覆盖的实体、年份和指标重新生成查询，默认最多 3 轮，可用 `RESEARCH_MAX_ROUNDS` 调整到 1—5 轮；首选网站返回无关页面时，后续轮次会释放站点限制并寻找其他公开来源。该逻辑适用于所有年度指标，不为外债设置专用分支。优先使用 Exa，未配置时可使用 DeepSeek；无可用服务时在检索轨迹明确标记未执行。限定来源（`sourcePolicy=only`）使用定向搜索和逐 URL 检查，禁止放开全网搜索；优先来源（`prefer`）可补充其他网站。取得原表后用 `readAnnualTableRows()` 核对国家、指标、年份和单位；不符合年度／币种口径的文件保留为待核验来源，不冒充有效观测。

2026-12-14 实际请求 `DT.DOD.DECT.CD` 的 USA、AUS 2015—2025 世界银行接口，HTTP 200，返回 22 条记录但数值全部为 null。因此这一具体请求不能由该接口形成年度序列；成功请求与取得可用观测是不同状态。网站补查也不保证其他机构具有相同统计口径，不能直接拿季度 AUD 外债表代替年度 USD 序列。

沿用站内页面数、深度、20 秒根站点预算、7 秒单请求超时和默认 8 MB 下载限制。同源 API 每个候选最多读取 5 页，分页累计字节同样受大小限制；超限、下一页失败、无效地址、循环、跨站或调用方禁止的地址会停止翻页，保留此前已取得的行。

来源元数据新增 `discoveryPageUrls` 和 `paginationComplete`。后者表示已耗尽接口明确提供的分页链接；如果接口声明更多记录但没有可用下一页，也为 false。它不等于问题所需的所有指标／地区／年份均已覆盖，完整覆盖仍由既有范围和观测校验判断。没有数值的元数据目录不会作为 JSON 观测表发布。

所有页面、脚本、下载和分页继续校验公开地址、DNS 私网地址及调用方 URL 限制；跨域接口和下载链接不自动放行。访问令牌不可写入来源元数据或日志。

## 验证

运行 `pnpm --filter @agent/api test -- --runInBand site-data-discovery.service.spec.ts` 和 `pnpm --filter @agent/api typecheck`。测试覆盖英文触发、脚本接口、按钮下载、分页、真实解析器与范围校验、鉴权边界和大小限制。生产门户的成功获取仍取决于真实接口权限及可达性；测试中的接口响应不构成生产数据获取证明。

2026-12-14 实际联网验证：使用真实 `DocumentParserService`，从 ABS 的 Balance of Payments and International Investment Position 最新发布页出发，查询 `Australia external debt2015-2025`，页面预算设为 1 页。在约 4.4 秒内下载并解析 6 个 XLSX，首个为 Table 17（`5302017.xlsx`，Gross external debt liabilities: levels - quarter），解析器返回 190 条记录。此验证证明目录链接排序、真实下载与 Excel 解析已贯通；表格为季度数据，不构成 2015—2025 年度外债序列已完成口径核验的证明。起始地址是具体统计发布页，不是 ABS 首页。

同日通用化后，真实访问 ABS CPI 最新发布页，以 `consumer price index 2020-2025` 运行同一服务（页面预算 1 页）：约 6.3 秒取得网页内 23 行数值表格，以及多个 CPI Excel 文件，例如 `640101.xlsx`（37 条解析记录）、`640102.xlsx`（43 条解析记录）。这验证了非外债主题的网页表格发现和文件下载，未核验这些解析记录是否完全覆盖查询时间和年度口径。

同一流程以 `employment 2020-2025` 访问 ABS Labour Force 最新发布页，约 8.8 秒下载并解析 4 个就业主题文件，例如 `62020019.xlsx`（507 条解析记录）、`SEM2.xlsx`（21,181 条解析记录）。没有为 CPI 或就业增加专用抓取分支。

## 大模型驱动的布局提取

2026-12-14 新增 `AdaptiveDataExtractionService`，默认随已有 `AI_API_KEY`、`OPENAI_BASE_URL`、`OPENAI_MODEL` 的千问配置启用；`SITE_DISCOVERY_MODEL_ENABLED=false` 可关闭。沿用模型选择和用量记录，不需要另一套模型密钥。

新流程：页面/工作簿的原始单元格与链接 → 千问分析结构、选择数据入口、生成行列映射 → 程序复制原始值并记录单元格证据 → 既有指标/地区/年份/单位校验 → 缺口继续跨来源补查。模型不返回统计数值、抓取代码或猜测接口地址。指标不设白名单；年度模式把当前请求的指标编码和实体编码交给模型约束映射。通用研究模式可识别目录外指标。

HTML 使用标准解析器读取实体、无引号属性、缺省结束标签、实际单元格，不要求先识别规则表头。Excel 提供物理单元格坐标和多行元数据，模型直接返回列式或转置行式映射，不依赖原有 `findHeaderRow()` 的猜测。模型选择的实际链接优先访问，有限支持同一注册域内的官方子域/下载域；独立域名需作为新的检索来源处理。公共后缀与私有租户边界、DNS 私网检查、调用方来源限制、HTTPS 降级保护与人口接口令牌隔离继续生效。

模型输出只能引用提供过的表格、单元格和链接。越界区域、缺失证据、非请求指标/实体编码会被拒绝，反馈给模型最多修复一次。每次发现共享最多 8 次模型调用，年度补查各轮共享同一额度，单次模型请求最多 25 秒，受原发现总预算约束。输入有工作表、行列、样本字符和链接额度，截断记录在诊断中；不声称截断文档完整覆盖。

成功记录保留 `citation` 原值、原单位、期间、实体、指标和单元格引用。来源元数据 `adaptiveExtraction` 区分 `extracted`、`partial`、`no_observations`、`model_failed`、`invalid_plan`、`budget_exhausted`。模型失败保留规则解析；HTML 无法提取且没有后续入口时保留待核验原文来源。季度/月度/时点数据不能默认为年度，单独 `$` 不推断为美元；有歧义的数据不计入年度覆盖。当前不执行任意 JS、POST/登录操作、汇率转换、自动季度转年度，模型计划也不能突破这些边界。

验证：新增模型方案执行与站点流程测试，覆盖不规则 HTML、宽表/转置表、其他指标、无引号链接、同域子站、调用方限制、私有后缀租户、越界方案反馈修复、伪造证据、频率/币种和预算失败。自动测试中模型响应为模拟方案，不能替代真实千问验收。本地当前未配置模型凭据，真实验收须在配置好的 API 环境执行：

```powershell
node -r ts-node/register/transpile-only scripts/probe-adaptive-data.cjs "https://ticdata.treasury.gov/resource-center/data-chart-center/tic/Documents/debta2025q4.html" "United States gross external debt 2025"
```

该脚本调用真实配置的模型及公开来源，只输出提取结果和诊断，不写应用数据库。

## JSON字段自适配与显式年末存量选择

2026-12-14：模型布局提取已覆盖 JSON 原始响应，保留任意包装层、嵌套字段路径和元数据，模型不必使用固定的 `countryiso3code/year/value` 字段名。`entityIndex/metricIndex/unitIndex/periodIndex/valueIndex` 选择实际字段位置，混合国家/指标数组逐行筛选，空 `countryiso3code` 可以改用有值的 `country.id`。新增测试使用不同的包装层、国家字段和期间字段验证同一流程；没有新增这些字段的站点白名单。

年度检索可明确允许模型声明 `annualSelection=year_end_stock`，但必须提供原文存量定义的 `measureTypeRef`，并保持原始季度/月度频率、期间和单元格引用。执行器只选取 Q4/12 月期末标签，不能对季度求和、平均，也不能用 Q3 代替缺失的 Q4。流量、增速、比率或无存量定义证据的序列拒绝此操作。保留现有四位年度校验，同时允许有完整存量选取说明的年度比较值。模型 JSON 的分页未经遍历时 `paginationComplete=false`，不声称全接口记录都已取完。

另补齐世界银行已核实的官方 QEDS SDDS 契约：IDS 年度指标 `DT.DOD.DECT.CD` 缺项时，用 source=22 的 `DT.DOD.DECT.CD.AR.US` 补查 Q4 存量。原指标代码、国家、单位、季度和选取规则保留在年度观测引用中；原有 IDS 值不覆盖，其他指标不触发该补查，来源限制继续有效。该已知官方接口路径不依赖模型密钥。实测及完整 CSV 见 `docs/diagnostics/qeds-year-end-comparison.md`。
