import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runRecall, recallRow } from '../scripts/recall-pricing-ego.mjs';
import { buildActionScript } from '../src/providers/ego-adapter.mjs';
const raw = {product_id:'1731101092538978473',product_name:'Dress',total_sale_nd_cnt:0,shipping_price:'0'};
function setup(){const d=mkdtempSync(join(tmpdir(),'tkf-recall-'));const tags=join(d,'tags.json');writeFileSync(tags,JSON.stringify({keywords_en:['dress']}));return {outdir:d,tags,image:'unused.png',space:'test',python:'unused'};}
test('显式本地候选池断点：校验379个ID并禁止任何Ego采集',async()=>{
  const o=setup(), rows=Array.from({length:379},(_,i)=>({id:String(1731000000000000000n+BigInt(i)),name:'Dress '+i,q90:i,gmv90:i*10,cover_url:'https://example.invalid/'+i+'.webp',recall_sources:['local-pool']}));
  const poolInput=join(o.outdir,'input.json');writeFileSync(poolInput,JSON.stringify({n:379,rows}));
  let calls=0;
  const r=await runRecall({...o,poolInput},{collect:async()=>{calls++;throw Error('must not collect');},ego:{echotikRecallPage:async()=>{calls++;throw Error('must not search');}}});
  const pool=JSON.parse(readFileSync(join(o.outdir,'expanded_pool.json'),'utf8'));
  assert.equal(r.complete,true);assert.equal(pool.n,379);assert.equal(pool.rows.length,379);assert.equal(calls,0);
});
test('原默认召回：图搜8页、关键词各2页、5种子各2页，ID合并并保留多来源',async()=>{ 
  const o=setup(),calls=[];
  const seeds=Array.from({length:5},(_,i)=>'173110109253897847'+i);
  const r=await runRecall(o,{collect:async args=>{assert.equal(args.at(-1),'8');},plan:()=>({keywords:['dress','tiered dress'],seeds}),ego:{echotikRecallPage:async p=>{calls.push(p);return {ok:true,page:{page:p.page,state:'ok',status:200,code:0,rows:Array(p.kind==='similar'?10:30).fill(raw)}};}}});
  assert.equal(r.complete,true);assert.equal(calls.length,14);assert.equal(r.defaults.image_pages,8);
  const data=JSON.parse(readFileSync(join(o.outdir,'expanded_pool.json'),'utf8'));assert.equal(data.n,1);assert.equal(data.rows[0].recall_sources.length,7);assert.equal(data.rows[0].shipping_price,null);assert.equal(data.rows[0].q90,0);
});
test('原默认召回：相似不足10停止该种子，配额失败保存已完成页并停止后续请求',async()=>{
  const o=setup();let calls=0;
  await assert.rejects(runRecall(o,{collect:async()=>{},plan:()=>({keywords:['dress'],seeds:[]}),ego:{echotikRecallPage:async p=>{if(++calls===2)throw Error('ECHOTIK_QUOTA');return {page:{page:p.page,state:'ok',status:200,code:0,rows:[raw]}};}}}),/QUOTA/);
  const s=JSON.parse(readFileSync(join(o.outdir,'recall_status.json'),'utf8'));assert.equal(s.stopped,true);assert.equal(s.complete,false);assert.equal(s.completed_requests.length,1);assert.ok(existsSync(join(o.outdir,'recall-page-001.json')));
  const o2=setup();let n=0;await runRecall(o2,{collect:async()=>{},plan:()=>({keywords:[],seeds:[raw.product_id]}),ego:{echotikRecallPage:async p=>{n++;return {page:{page:p.page,state:'ok',status:200,code:0,rows:[raw]}};}}});assert.equal(n,1);
});
test('原默认召回：图搜中断只留原始部分页，不执行扩展，拒绝重复覆盖',async()=>{
  const o=setup();const err=Object.assign(Error('rate'),{result:{pages:[{page:1,rows:[raw]}],upload:{url:'demo'}}});
  await assert.rejects(runRecall(o,{collect:async()=>{throw err;},ego:{}}),/rate/);assert.ok(existsSync(join(o.outdir,'image_partial.json')));assert.equal(existsSync(join(o.outdir,'expanded_pool.json')),false);
  await assert.rejects(runRecall(o),/覆盖/);assert.throws(()=>recallRow({...raw,product_id:42},[]),/ID/);
});
test('原召回动作：复用原keyword和similar参数，不误补dateRange90',()=>{
  const s=buildActionScript('echotik-recall-page',{});assert.ok(s.includes("sort_mode: 'relevance'"));assert.ok(s.includes("per_page: '10'"));assert.ok(s.includes('ECHOTIK_QUOTA'));new (Object.getPrototypeOf(async()=>{}).constructor)(s);
});
test('召回行补齐90天GMV：解析万元字符串，不把真实GMV记成空',()=>{
  const r=recallRow({...raw,total_sale_nd_cnt:393,total_sale_gmv_nd_amt:'$1.48万'},['keyword:dress']);
  assert.equal(r.q90,393);assert.equal(r.gmv90,14800);
  assert.equal(recallRow({...raw},[]).gmv90,'');
  assert.equal(recallRow({...raw,total_sale_gmv_nd_amt:144200},[]).gmv90,144200);
});
test('原款优先融合召回：原款自带入池 + 原款相似商品为主 + 全量以图搜款(8页·不导出) + 高销二跳 + 核心词',async()=>{
  const o=setup();
  const imgFile=join(o.outdir,'target.jpg');
  writeFileSync(imgFile,Buffer.from([0xff,0xd8,0xff,0xd9]));
  writeFileSync(o.tags,JSON.stringify({target_id:'1731101092538978473',keywords_en:['halter mini dress','floral dress','summer dress']}));
  const sim1={product_id:'1731101092538978474',product_name:'Similar Top',total_sale_cnt:2000,total_sale_nd_cnt:500};
  const img1={product_id:'1731101092538978477',product_name:'Visual Match',total_sale_cnt:1500,total_sale_nd_cnt:400};
  const sim2={product_id:'1731101092538978475',product_name:'Similar Hop',total_sale_cnt:800,total_sale_nd_cnt:200};
  const kw1={product_id:'1731101092538978476',product_name:'Keyword Dress',total_sale_cnt:600,total_sale_nd_cnt:150};
  const called=[];
  const r=await runRecall(
    {...o,image:imgFile,targetFirst:true,targetRow:raw,similarLimit:50,includeImageSearch:true,maxSeeds:2,maxKeywords:2},
    {
      collect:async()=>{throw Error('should not call heavy 200-export collect');},
      ego:{echotikRecallBatch:async p=>{
        called.push({kind:p.kind,productId:p.productId,keyword:p.keyword,limit:p.limit,pages:p.pages,pageOnly:p.pageOnly});
        if(p.kind==='similar' && p.productId==='1731101092538978473') return {ok:true,pages:[{page:1,rows:[sim1]}]};
        if(p.kind==='image') return {ok:true,pages:[{page:1,rows:[img1]}]};
        if(p.kind==='similar' && p.productId==='1731101092538978474') return {ok:true,pages:[{page:1,rows:[sim2]}]};
        return {ok:true,pages:[{page:1,rows:[kw1]}]};
      }},
    },
  );
  assert.equal(r.complete,true);
  assert.equal(r.mode,'target-similar-first');
  assert.equal(called[0].kind,'similar');assert.equal(called[0].productId,'1731101092538978473');assert.equal(called[0].limit,50);
  assert.equal(called[1].kind,'image');assert.equal(called[1].pages,8);assert.equal(called[1].pageOnly,true);
  assert.equal(called[2].kind,'similar');assert.equal(called[2].productId,'1731101092538978474');
  assert.equal(called[3].kind,'keyword');assert.equal(called[3].pageOnly,true);
  assert.equal(called.length,5);
  const pool=JSON.parse(readFileSync(join(o.outdir,'expanded_pool.json'),'utf8'));
  assert.ok(pool.rows.some(x=>x.id==='1731101092538978473' && x.recall_sources.includes('target:self')));
  assert.ok(pool.rows.some(x=>x.id==='1731101092538978477' && x.recall_sources.includes('image:full')));
  assert.equal(pool.n,5);
});
