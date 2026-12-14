/* Read-only live acceptance: no model, search service, Redis or application DB. */
require('reflect-metadata');
process.env.OFFICIAL_DATA_CACHE_ENABLED = 'false';
const fs = require('node:fs');
const path = require('node:path');
const { ConfigService } = require('@nestjs/config');
const { WorldBankDataService } = require('../src/research/world-bank-data.service');
const { AnnualResearchService } = require('../src/research/annual-research.service');
const pasted = [
[2015,17710.435,1428.418],[2016,18025.120,1422.055],[2017,19020.976,1570.191],
[2018,19669.422,1516.515],[2019,20600.666,1545.767],[2020,21417.490,1678.467],
[2021,23467.324,1645.685],[2022,24691.746,1537.970],[2023,26151.134,1604.310],
[2024,27629.576,1663.213],[2025,29427.410,1847.172]];
async function main() {
 const scope = { version: 1, entities: [{kind:'country',code:'USA',name:'美国'}, {kind:'country',code:'AUS',name:'澳大利亚'}],
  years:pasted.map(x=>x[0]),metrics:['external_debt_stocks_usd'],sources:['https://data.worldbank.org'],sourcePolicy:'prefer' };
 const service = new AnnualResearchService({findCachedStructuredSources:async()=>[]}, new WorldBankDataService(), {}, new ConfigService(),
  {discover:async()=>{throw new Error('Unexpected web fallback');}}, {configured:false,isConfigured:()=>false});
 const start=Date.now(); const result=await service.retrieve('read-only-probe',scope);
 const table=pasted.map(([year,...expected])=>({year,rows:['USA','AUS'].map((code,i)=>{
  const row=result.observations.find(x=>x.entityCode===code&&x.year===year);
  return {code,valueUsd:row?.value,billionUsd:row?Number((row.value/1e9).toFixed(3)):null,expectedBillion:expected[i],matches:!!row&&Number((row.value/1e9).toFixed(3))===expected[i],citation:row?.citation,sourceUrl:row?.sourceUrl};
 })}));
 const treasuryUrl='https://ticdata.treasury.gov/resource-center/data-chart-center/tic/Documents/debta2025q4.html';
 let treasury;
 try {const r=await fetch(treasuryUrl,{signal:AbortSignal.timeout(15000)});const text=(await r.text()).replace(/<[^>]+>/g,' ').replace(/\s+/g,' ');treasury={url:treasuryUrl,status:r.status,period:text.match(/as of December 31, \d{4}/i)?.[0],unit:text.match(/U\.S\. Dollars in Millions/i)?.[0],grossDebtMillions:text.match(/Gross External Debt Position\s+([\d,]+)/i)?.[1]};}catch(e){treasury={url:treasuryUrl,error:e.message};}
 const output={measuredAt:new Date().toISOString(),durationMs:Date.now()-start,coverage:result.coverage,
  trace:result.trace,pastedCellsMatched:table.flatMap(x=>x.rows).filter(x=>x.matches).length,table,treasury};
 const folder=path.resolve(__dirname,'../../../docs/diagnostics');fs.mkdirSync(folder,{recursive:true});
 fs.writeFileSync(path.join(folder,'qeds-year-end-acceptance.json'),JSON.stringify(output,null,2)+'\n');
 fs.writeFileSync(path.join(folder,'qeds-year-end-2015-2025.csv'),'year,USA_USD_billion,AUS_USD_billion\n'+table.map(t=>[t.year,...t.rows.map(r=>r.billionUsd?.toFixed(3)??'')].join(',')).join('\n')+'\n');
 console.log(JSON.stringify({durationMs:output.durationMs,coverage:{status:result.coverage.status,verified:result.coverage.verified,expected:result.coverage.expected},pastedCellsMatched:output.pastedCellsMatched,table:table.map(t=>({year:t.year,USA:t.rows[0].billionUsd,AUS:t.rows[1].billionUsd})),treasury},null,2));
 if(result.coverage.status!=='complete'||output.pastedCellsMatched!==22) process.exitCode=1;
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
