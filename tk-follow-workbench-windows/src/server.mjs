// 服务入口：Windows 主机上由 deploy/windows/安装并启动.bat 装成登录后自动启动的后台进程（run-service.ps1 看护），也可以 npm start 临时跑。
import { loadConfig, SERVICE_NAME } from './config.mjs';
import { createApp } from './app.mjs';
import { lanUrls } from './host/monitor.mjs';

const config = loadConfig();
const app = createApp(config);
app.start();
app.server.listen(config.port, config.host, () => {
  console.log(`${SERVICE_NAME} 已启动`);
  for (const url of [`http://127.0.0.1:${config.port}`, ...lanUrls(config.port)]) console.log(`  ${url}`);
  console.log(`  数据库：${config.dbFile}`);
  if (!config.seedream.keys.length) console.log('  提示：还没有配置 ARK_API_KEYS，溶图页不能生图');
});

let stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  app.diag.log('shutdown', { signal });
  app.stop();
  app.server.close(() => { app.store.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => { app.diag.log('unhandledRejection', { error: String(reason?.stack || reason) }, 'ERROR'); console.error('unhandledRejection', reason); });
process.on('uncaughtException', (error) => {
  app.diag.log('uncaughtException', { error: error.stack || error.message }, 'ERROR');
  console.error('uncaughtException', error);
  // 状态可能不一致：退出，交给 run-service.ps1 拉起新进程
  process.exit(1);
});
