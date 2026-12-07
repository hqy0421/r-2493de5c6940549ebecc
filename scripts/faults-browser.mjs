// 坏触点标记的端到端冒烟脚本（零第三方依赖，直连 CDP）。
// 运行：CHROMIUM_BIN=/usr/bin/chromium CHROMIUM_NO_SANDBOX=1 npm run test:faults-browser
// 也可用 APP_URL 指向已启动的 server.mjs（默认 http://127.0.0.1:4173/）。
// 流程对应需求：在原排练台标记坏触点 -> 目标恰在坏格时开练前拦下并保留原目标
// -> 试按给出阻断视图 -> 装入练习器后练习页同样拦下 -> 恢复触点 -> 原目标可重新演练。
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';

async function waitFor(action, description, timeout = 8000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const result = await action();
    if (result) return result;
    await sleep(35);
  }
  throw new Error('Timed out waiting for ' + description);
}

async function optionalText(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function devTools(socket) {
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const response = JSON.parse(event.data);
    const callback = pending.get(response.id);
    if (!callback) return;
    pending.delete(response.id);
    clearTimeout(callback.timer);
    if (response.error) callback.reject(new Error(response.error.message));
    else callback.resolve(response.result);
  });
  return (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Chromium did not answer ' + method));
    }, 6000);
    pending.set(id, {resolve, reject, timer});
    socket.send(JSON.stringify({id, method, params}));
  });
}

const profileDir = await mkdtemp(join(tmpdir(), 'switchscan-faults-'));
const chromium = process.env.CHROMIUM_BIN ?? 'chromium';
const rootUrl = process.env.APP_URL ?? 'http://127.0.0.1:4173/';
const studioUrl = new URL('/studio/', rootUrl).href;
const launch = ['--headless=new', '--disable-dev-shm-usage', '--no-first-run',
  '--remote-debugging-port=0', '--user-data-dir=' + profileDir, 'about:blank'];
if (process.env.CHROMIUM_NO_SANDBOX === '1') launch.unshift('--no-sandbox');

const browser = spawn(chromium, launch, {stdio: 'ignore'});
const browserDone = new Promise(resolve => {
  browser.once('error', resolve);
  browser.once('exit', () => resolve(null));
});
let socket;
try {
  const portInfo = await waitFor(async () => {
    const message = await Promise.race([browserDone, sleep(1, 'running')]);
    if (message !== 'running') throw message ?? new Error('Chromium exited during launch');
    return optionalText(join(profileDir, 'DevToolsActivePort'));
  }, 'Chromium debugger');
  const port = Number(portInfo.split('\n')[0]);
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open', {signal: AbortSignal.timeout(5000)});
  const command = devTools(socket);
  const evaluate = async expression => {
    const response = await command('Runtime.evaluate', {expression, returnByValue: true});
    if (response.exceptionDetails) {
      throw new Error('page error: ' + (response.exceptionDetails.exception?.description
        ?? response.exceptionDetails.text));
    }
    return response.result.value;
  };
  const clickId = id => evaluate('document.getElementById(' + JSON.stringify(id) + ').click()');
  const clickSelector = selector => evaluate(
    'document.querySelector(' + JSON.stringify(selector) + ')?.click()');
  const text = selector => evaluate(
    'document.querySelector(' + JSON.stringify(selector) + ')?.textContent ?? ""');
  const exists = selector => evaluate(
    'Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
  const attr = (selector, name) => evaluate(
    'document.querySelector(' + JSON.stringify(selector) + ')?.getAttribute(' + JSON.stringify(name) + ')');
  const className = selector => evaluate(
    'document.querySelector(' + JSON.stringify(selector) + ')?.className ?? ""');
  const disabled = id => evaluate('document.getElementById(' + JSON.stringify(id) + ').disabled');

  // ---- 打开排练台并收录示例板面（全新浏览器配置目录，方案架只有这一条记录）----
  await command('Page.navigate', {url: studioUrl});
  await waitFor(() => evaluate('document.querySelector("#capture input[name=name]")?.value.length > 0'),
    'studio loaded');
  await evaluate(`(() => {
    const input = document.querySelector("#capture input[name=name]");
    input.value = "坏触点E2E盘";
    document.querySelector("#capture button").click();
  })()`);
  await waitFor(() => evaluate('document.getElementById("record-title")?.textContent === "坏触点E2E盘"'),
    'board captured');
  await evaluate(`document.querySelector('[data-page="plan"]').click()`);
  await waitFor(() => exists('#blueprint [data-cell="strip"]'), 'blueprint strip cell');

  // ---- 标记 strip（示例目标序列首个就是灯带）----
  await clickSelector('#blueprint [data-fault-toggle="strip"]');
  await waitFor(() => exists('#fault-panel .fault-block[role="alert"]'), 'blocked fault alert');
  const alertText = await text('#fault-panel .fault-block');
  assert.match(alertText, /第 1 个目标「灯带」第 1 行第 3 列/);
  assert.match(alertText, /原目标已保留/);
  assert.match(await className('#blueprint .cell-slot:has([data-cell="strip"])'), /is-fault/);
  assert.equal(await attr('#blueprint [data-fault-toggle="strip"]', 'aria-pressed'), 'true');
  assert.equal(await attr('#blueprint [data-cell="strip"]', 'aria-pressed'), 'false');
  assert.match(await text('#budget-summary'), /1 \/ 3 个目标在坏格/);
  assert.ok(await exists('[data-restore-fault="strip"]'), 'restore action in fault table');

  // ---- 原生试按被拦下，且不产生模拟轨迹/下载 ----
  await clickId('rehearse');
  await waitFor(() => exists('#rehearsal-steps .fault-block'), 'blocked rehearsal view');
  const blockedView = await text('#rehearsal-steps');
  assert.match(blockedView, /未启动试按/);
  assert.match(blockedView, /全部保留，未改动目标序列/);
  assert.equal(await disabled('save-rehearsal'), true);

  // ---- 装入练习器：练习页开练前同样拦下，原目标序列不变 ----
  await clickId('fault-activate');
  await waitFor(() => evaluate(
    '/已将.*坏触点标记.*装入练习器/.test(document.getElementById("status")?.textContent ?? "")'),
    'activate status');
  await command('Page.navigate', {url: rootUrl});
  await waitFor(() => evaluate('document.querySelector("#start")?.disabled === false'), 'trainer ready');
  await waitFor(() => exists('#fault-notice.is-blocked'), 'trainer blocking notice');
  assert.equal(await attr('#fault-notice', 'role'), 'alert');
  assert.match(await text('#fault-notice'), /「灯带」/);
  assert.match(await text('#fault-notice'), /原目标不会被删除/);
  await clickId('start');
  await sleep(400);
  assert.equal(await text('#phase'), '准备', 'blocked start must not enter running phase');
  assert.match(await text('#save-status'), /开练已阻止/);
  assert.equal(await evaluate('document.querySelectorAll("[data-active]").length'), 0);
  assert.match(await text('#target'), /灯带/, 'original first target preserved');

  // ---- 回到排练台（刷新后方案架唯一记录自动选中，坏标记仍在），恢复触点 ----
  await command('Page.navigate', {url: studioUrl});
  await waitFor(() => evaluate('document.querySelector("#capture input[name=name]")?.value.length > 0'),
    'studio reloaded');
  await evaluate(`document.querySelector('[data-page="plan"]').click()`);
  await waitFor(() => exists('#blueprint [data-fault-toggle="strip"].is-fault'), 'fault mark persisted after reload');
  await clickSelector('[data-restore-fault="strip"]');
  await waitFor(() => exists('#fault-panel p.empty'), 'fault panel empty after restore');
  await waitFor(() => evaluate(
    'document.querySelector(\'#blueprint [data-fault-toggle="strip"]\')?.classList.contains("is-fault") === false'),
    'board clears fault styling');

  // ---- 恢复后原目标序列可完整试按，时间核对一致 ----
  await clickId('rehearse');
  await waitFor(() => evaluate(
    '/全部到达/.test(document.querySelector("#rehearsal-steps")?.textContent ?? "")'),
    'rehearsal completes after restore');
  assert.match(await text('#rehearsal-steps'), /与估算一致/);
  assert.equal(await disabled('save-rehearsal'), false);
  await clickId('fault-activate');
  await waitFor(() => evaluate(
    '/装入练习器/.test(document.getElementById("status")?.textContent ?? "")'),
    're-activate after restore');

  // ---- 练习页恢复正常开练并能扫描、停止 ----
  await command('Page.navigate', {url: rootUrl});
  await waitFor(() => evaluate('document.querySelector("#start")?.disabled === false'), 'trainer ready 2');
  await waitFor(() => evaluate('document.getElementById("fault-notice")?.hidden === true'),
    'fault notice cleared');
  await clickId('start');
  await waitFor(() => evaluate('document.getElementById("phase")?.textContent === "扫描中"'), 'running phase');
  await waitFor(() => evaluate('document.querySelectorAll("[data-active]").length > 0'), 'scan highlights');
  await clickId('stop');
  await waitFor(() => evaluate('document.getElementById("phase")?.textContent === "已结束"'), 'stopped phase');

  console.log('SwitchScan faults-browser PASS: mark -> blocked rehearsal/trainer guard -> preserve targets -> restore -> replay -> start.');
} finally {
  socket?.close();
  if (browser.pid && browser.exitCode === null && browser.signalCode === null) browser.kill();
  await browserDone;
  await rm(profileDir, {recursive: true, force: true, maxRetries: 3});
}
