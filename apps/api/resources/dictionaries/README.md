# 地区中文展示数据

`world-region-names.zh-CN.json` 是按现有地区编码关联的中文名称快照。
来源：[Countries States Cities Database](https://github.com/dr5hn/countries-states-cities-database)，
`json/states.json`，检索日期 2026-12-09，最近文件提交
`d7699db0d34808a9d7dcc8240cd20c910840191b`。
该名称数据库及 `world-regions.json` 中由其衍生的中文翻译部分依照
[ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) 提供；版权归原作者及贡献者。
原许可证全文保存在 `world-region-names.LICENSE.txt`。
原有 country-region-data 编码和地区信息仍遵守其 MIT 许可。

当前仓库有 4387 条地区记录，3922 条含中文名，465 条暂缺可靠中文名称。
优先按同一国家内的名称匹配，其次按地区 ISO 编码匹配。
中文快照不代表所有行政区的官方译名；上游行政区边界和编码可能变更，更新时应复核。
同步脚本使用本地快照，保留原名为别名，不在运行时请求翻译服务。

用户筛选接口只替换 label 并增加 group，不替换 value 或上游查询编码。
中国香港、中国澳门、中国台湾归入“中国”分组，不与顶层国家并列。
其他地区按所属国家分组，未译地区单独标记“地区名称待译”。

启动新版本 API 即可修复旧数据库的筛选展示；若需同步后台字典名称，执行
`pnpm --filter @agent/api prisma:seed-countries`。该命令更新既有记录并保留原英文别名。
当前变更未执行线上数据库更新或部署。
