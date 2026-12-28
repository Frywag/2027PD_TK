import {watch,statSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import readExcel from 'read-excel-file/node';

export function normalizeExport(table, result) {
 const header=table.findIndex(r=>r.includes('商品Id'));
 if(header<0) throw Error('未找到商品表头');
 const keys=table[header], expected=Math.min(200,Number(result.total));
 for(const k of ['商品Id','商品名称','封面图片','价格','近90天销量','近90天GMV($)','TikTok商品链接']) if(!keys.includes(k))throw Error('导出缺少字段：'+k);
 const rows=table.slice(header+1).filter(r=>r.some(v=>v!=null&&v!=='')).map(r=>{
  const get=k=>r[keys.indexOf(k)], id=get('商品Id')?.trim?.();
  if(!/^\d{10,25}$/.test(id)||!String(get('TikTok商品链接')).split(/\D+/).includes(id))throw Error('商品ID精度或链接不符');
  if(!/^https:\/\//.test(get('封面图片'))||!get('商品名称')||!Number.isInteger(get('近90天销量'))||!Number.isFinite(get('近90天GMV($)'))||!Number.isFinite(get('价格')))throw Error('导出字段无效：'+id);
  return {product_id:id,product_name:get('商品名称'),cover_url:get('封面图片'),real_price:get('价格'),total_sale_nd_cnt:get('近90天销量'),total_sale_gmv_nd_amt:get('近90天GMV($)'),total_sale_cnt:get('总销量'),total_sale_gmv_amt:get('总销售额($)'),category:get('分类'),commission:get('佣金率'),product_rating:get('商品评分'),review_count:get('评论数'),seller:{seller_name:get('店铺名称')}};
 });
 if(!rows.length||rows.length!==expected||new Set(rows.map(r=>r.product_id)).size!==expected||!result.firstIds?.length||result.firstIds.some((id,i)=>rows[i]?.product_id!==id))throw Error('导出数量、首屏商品或唯一性不符');
 return {...result,pages:[{page:1,state:'ok',status:200,code:0,meta:{total:result.total,last_page:result.total>200?2:1},rows}]};
}
export async function collectExport(start,dir=process.env.ECHOTIK_DOWNLOAD_DIR||join(homedir(),'Downloads')){
 const files=new Set(), since=Date.now(), watcher=watch(dir,(_,name)=>{if(/^商品列表_\d{14}(?: ?\(\d+\))?\.xlsx$/i.test(name))files.add(join(dir,name));});
 let failure;watcher.on('error',e=>failure=e);
 try {
  const result=await start();
  if(result.exportPath) return normalizeExport(await readExcel(result.exportPath),result);
  let reason=(result.popupSeen?'已检测到弹窗':'未检测到弹窗')+'，没有收到本次商品列表文件';
  for(let n=0;n<60;n++){
   if(failure)throw failure;
   for(const path of files)try{
    const st=lstatSync(path);if(!st.isFile()||st.birthtimeMs<since-1000||!st.size||st.size>20000000)continue;
    await delay(400);if(statSync(path).size!==st.size)continue;
    return normalizeExport(await readExcel(path),result);
   }catch(e){reason=e.message;}
   await delay(500);
  }
  throw Error(reason+'；已提交过导出，请勿重复扣额');
 }finally{watcher.close();}
}
