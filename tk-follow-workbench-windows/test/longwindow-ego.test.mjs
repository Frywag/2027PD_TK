import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildLongwindow, legacyParse, main } from '../scripts/collect-longwindow-ego.mjs';
import { parseFreight, mergeBatchRow, collectBatch } from '../scripts/collect-longwindow-batch-ego.mjs';
import { buildActionScript } from '../src/providers/ego-adapter.mjs';
const candidate = { id: '1731101092538978473', q90: 90, gmv90: 900, q: 90, gmv: 900, _raw: { shipping_price: '0', is_free_shipping: 1 } };
const window = { start_date: '2025-12-17', end_date: '2026-12-17', start_time: 1, end_time: 2, label_days: 366 };
function fixture() {
  const daily = [];
  for (let d = new Date('2025-12-17T00:00:00Z'); d.toISOString().slice(0,10) <= window.end_date; d.setUTCDate(d.getUTCDate()+1)) daily.push({ date: d.toISOString().slice(0,10), daily_sale_cnt: 1, total_sale_cnt: 1000 });
  const monthly = [...new Set(daily.map(r=>r.date.slice(0,7)))].map(month=>({ month, days: daily.filter(r=>r.date.startsWith(month)).length, sale_cnt: daily.filter(r=>r.date.startsWith(month)).length }));
  const ok = data=>({ state: 'ok', status: 200, code: 0, data });
  return { trend: { daily, monthly }, response: { ok: true, productId: candidate.id, window: { startTime: 1, endTime: 2 }, overview: ok([{ key:'sales_increment', value:366 },{ key:'gmv_increment', value:3660 }]), trend: ok(daily.map(r=>({ axis_x:r.date, axis_y:1, legend:'日销量' }))) } };
}
test('366天桥接：含首尾366天，13自然月，90天不混用，未知运费不回退列表0',()=>{
  const f=fixture(), r=buildLongwindow(candidate,f.response,window,f.trend,'now');
  assert.equal(r.trend_complete,true); assert.equal(r.rows[0].q,366); assert.equal(r.rows[0].q90,90);
  assert.equal(r.rows[0].sales_trend_monthly.length,13); assert.equal(r.rows[0].ship_amount,null); assert.equal(r.rows[0].is_free_shipping,null); assert.equal(r.pricing_ready,false);
  assert.deepEqual(r.rows[0]._raw_90d,candidate._raw);
});
test('366天桥接：拒绝失败响应、ID错位、缺失汇总，不从90天或累计值补数',()=>{
  for(const change of [r=>r.productId='wrong',r=>r.window.startTime=9,r=>r.overview.code=10004,r=>r.overview.data=[],r=>r.trend.status=403]){
    const f=fixture(); change(f.response); assert.throws(()=>buildLongwindow(candidate,f.response,window,f.trend,'now'));
  }
});
test('366天桥接：缺日、重复、窗口外或汇总不一致只标记部分趋势，真实0有效',()=>{
  for(const change of [f=>f.response.trend.data.pop(),f=>f.response.trend.data.push(f.response.trend.data[0]),f=>f.response.trend.data.push({axis_x:'2024-01-01',legend:'日销量',axis_y:1}),f=>f.response.overview.data[0].value=10]){
    const f=fixture(); change(f); assert.equal(buildLongwindow(candidate,f.response,window,f.trend,'now').trend_complete,false);
  }
  const f=fixture(); f.response.overview.data[0].value=0; f.response.overview.data[1].value=0;
  assert.equal(buildLongwindow(candidate,f.response,window,f.trend,'now').rows[0].q,0);
});
test('批量长周期：保留官方趋势差异、采集运费、逐款输出原下游字段',()=>{
  const f=fixture();
  const rawTrend=f.response.trend.data.map(r=>({...r}));
  rawTrend[0].axis_x='2025-12-16'; rawTrend.at(-1).axis_x='2026-12-16';
  const adjusted={...f.response,trend:{...f.response.trend,data:rawTrend}};
  const parsed={daily:rawTrend.filter(r=>r.legend==='日销量').map(r=>({date:r.axis_x,daily_sale_cnt:Number(r.axis_y),total_sale_cnt:null})),monthly:[{month:'2025-12',sale_cnt:300,days:15},{month:'2026-12',sale_cnt:66,days:17}]};
  const row=mergeBatchRow(candidate,{productId:candidate.id,window:{startTime:1,endTime:2},overview:adjusted.overview,trend:adjusted.trend,freight:{page:{status:200,shipping:'$7.99'}}},window,parsed,'now');
  assert.equal(row.q366,366);assert.equal(row.q90,90);  assert.equal(row.ship_amount,7.99);assert.equal(row.shipping_verified,true);assert.equal(row.trend_complete,false);assert.equal(row.overview_window_verified,false);assert.equal(row.request_window_matches_official_pattern,true);assert.ok(row._raw_overview.length);assert.ok(row._raw_sales_trend.length);
  const fallback=mergeBatchRow(candidate,{productId:candidate.id,window:{startTime:1,endTime:2},overview:adjusted.overview,trend:adjusted.trend,freight:{page:{status:200,shipping:''}}},window,parsed,'now');
  assert.equal(fallback.ship_amount,0);assert.equal(fallback.is_free_shipping,1);assert.match(fallback.ship_source_detail,/列表API原始字段/);
  assert.deepEqual(parseFreight({status:200,shipping:'包邮'}),{ship_amount:0,is_free_shipping:1,display:'包邮',source:'详情页SSR'});
  assert.equal(parseFreight({status:200,shipping:''}).ship_amount,null);
});
test('批量补数：成功逐款落盘；失败断点续跑且拒绝窗口、输入错配',async()=>{
  const d=mkdtempSync(join(tmpdir(),'tkf-batch-')),input=join(d,'candidates.json'),out=join(d,'longwindow.json');
  const rows=[candidate,{...candidate,id:'1731101092538978474'},{...candidate,id:'1731101092538978475'}];writeFileSync(input,JSON.stringify({rows}));
  const parse=(_bin,x)=>x.action==='window'?{...window,end_date:x.base_date,start_date:x.base_date==='2026-12-16'?'2025-12-16':window.start_date,start_time:x.base_date==='2026-12-16'?0:window.start_time}:fixture().trend;let calls=0;
  const failedAdapter={echotikLongwindow:async ({productIds})=>{calls++;if(productIds[0]===rows[1].id)throw Error('ECHOTIK_QUOTA');const f=fixture();return {items:[{productId:productIds[0],window:{startTime:1,endTime:2},overview:f.response.overview,trend:f.response.trend,freight:{page:{status:200,shipping:'$5.25'}}}]};}};
  let r=await collectBatch({input,out,space:'x',baseDate:'2026-12-17',limit:3,ego:failedAdapter,parse});assert.equal(r.n,1);assert.equal(r.complete,false);
  const saved=JSON.parse(readFileSync(out,'utf8'));assert.deepEqual(saved.candidate_ids,rows.map(x=>x.id));assert.equal(saved.rows[0].ship_amount,5.25);assert.equal(saved.failures[0].id,rows[1].id);
  const adapter={echotikLongwindow:async ({productIds})=>{calls++;const f=fixture();return {items:[{productId:productIds[0],window:{startTime:1,endTime:2},overview:f.response.overview,trend:f.response.trend,freight:{page:{status:200,shipping:'包邮'}}}]};}};
  r=await collectBatch({input,out,space:'x',baseDate:'2026-12-17',limit:3,ego:adapter,parse});assert.equal(r.n,3);assert.equal(r.complete,true);assert.equal(calls,4);assert.equal(JSON.parse(readFileSync(out,'utf8')).rows[1].is_free_shipping,1);
  await assert.rejects(collectBatch({input,out,space:'x',baseDate:'2026-12-16',limit:3,ego:adapter,parse}),/窗口不一致/);
  const changed=join(d,'changed.json');writeFileSync(changed,JSON.stringify({rows:[...rows,{id:'1731101092538978476'}]}));await assert.rejects(collectBatch({input:changed,out,space:'x',baseDate:'2026-12-17',limit:4,ego:adapter,parse}),/输入文件不一致/);
});
test('366天动作：批量ID顺序采集汇总/趋势/详情，拒绝存储令牌回退',()=>{
  const s=buildActionScript('echotik-longwindow',{productIds:[candidate.id],startTime:1,endTime:2,freight:true});
  assert.ok(s.includes('basic.overview')); assert.ok(s.includes('basic.sales.trending')); assert.ok(s.includes('ECHOTIK_QUOTA')); assert.ok(s.includes('if (!result.headers.has)'));
  assert.ok(s.includes('productPageSource')); assert.ok(s.includes('result.items.push(item)'));
  assert.ok(!s.includes('/videos?')); assert.ok(!s.includes('365 * 86400'));
  new (Object.getPrototypeOf(async()=>{}).constructor)(s);
});
test('366天CLI：单款限定、拒绝覆盖、失败不落成功产物',async()=>{
  const d=mkdtempSync(join(tmpdir(),'tkf-long-')),input=join(d,'input.json'),output=join(d,'out.json');
  writeFileSync(input,JSON.stringify({date_range_days:90,long_window_collected:false,base_date:'2026-12-17',rows:[candidate]}));
  const args=['--input',input,'--out',output,'--id',candidate.id,'--space','test'];
  const parse=(_bin,x)=>x.action==='window'?window:fixture().trend;
  await assert.rejects(main(args,{parse,ego:{echotikLongwindow:async()=>{throw Error('QUOTA');}}}),/QUOTA/); assert.equal(existsSync(output),false);
  const report=await main(args,{parse,ego:{echotikLongwindow:async p=>{assert.equal(p.productId,candidate.id);return fixture().response;}}});
  assert.equal(report.n,1); await assert.rejects(main(args,{parse}),/覆盖/);
});
