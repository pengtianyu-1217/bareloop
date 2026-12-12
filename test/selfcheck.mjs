import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Agent, sessionDay } from '../src/agent.js';
import { appendEntries, readIndex, isDuplicate, normalizeFact, indexEntries } from '../src/model.js';
import { buildMessages, foldPoint, repair, estimateTokens, SessionStore, isSessionId } from '../src/model.js';
import { INFORMATIONAL_TOOLS, PARALLEL_TOOLS, SOURCE_WRITING_TOOLS } from '../src/agent.js';
import { toolDefinitions, extractDocument } from '../src/tools.js';
import { compress, compressNote } from '../src/model.js';
import {
  IS_WIN,
  readRegistry,
  loadConfig,
  saveProvider,
  saveModelEntry,
  deleteModelEntry,
  deleteProvider,
  selectModel,
  addModels,
  modelInfo,
  pricingTable,
} from '../src/config.js';

// 自检在两个平台都跑：命令按平台给出；PowerShell 语法喂给 bash 会失败
const BIG_CMD = IS_WIN
  ? '1..400 | ForEach-Object { "sample " + $_ + " abcdefghijklmnopqrstuvwxyz" }'
  : 'i=1; while [ $i -le 400 ]; do echo "sample $i abcdefghijklmnopqrstuvwxyz"; i=$((i+1)); done';
const QUICK_CMD = IS_WIN ? "Start-Sleep -Milliseconds 300; 'READY-1'" : 'sleep 0.3; echo READY-1';
const SLEEPER_CMD = IS_WIN ? "'READY-2'; Start-Sleep -Seconds 30" : 'echo READY-2; sleep 30';

const base = path.join(os.tmpdir(), 'bareloop-selfcheck-' + process.pid);
await fs.rm(base, { recursive: true, force: true });
const dirs = {
  workspaceDir: path.join(base, 'workspace'),
  notebookDir: path.join(base, 'notebook'),
  memoryDir: path.join(base, 'memory'),
  miniDir: path.join(base, '.mini'),
};
const mk = () => new Agent({ config: { model: 'stub' }, cwd: base, ...dirs });
const ok = (msg) => console.log('  ok  ' + msg);

// ── 1. 一会话一本，路径由会话 id 推出来 ─────────────────────────
const a = mk();
await a.init();
assert.match(path.basename(a.notebookFile), /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-\d{3}\.md$/, '笔记本名应是会话时间戳');
assert.strictEqual(path.dirname(a.notebookFile), dirs.notebookDir);
ok('笔记本路径 = notebook/<会话时间戳>.md');

const p0 = a.systemPrompt('');
assert.ok(p0.includes(a.notebookFile), 'system prompt 应给出本会话笔记本的路径');
assert.ok(p0.includes('（还没有内容'), '未创建时应说明还没有内容');
ok('system prompt 里带着笔记本指针（未创建状态）');

// ── 2. 不传 name 就写本会话那本，首次创建带标题 ────────────────
const w1 = await a.execute('notebook_append', { content: '- 决定：用 krea2_turbo，8 步 / cfg 1.0\n- 产物：workspace/2026-12-10/krea2/' });
assert.ok(w1.ok, '追加应成功：' + w1.text);
const nb0 = await fs.readFile(a.notebookFile, 'utf8');
assert.ok(nb0.startsWith('# 会话笔记本 '), '首次创建应带会话标题，实际：' + nb0.slice(0, 40));
ok('notebook_append 默认落到本会话这本，并自动加标题');

// ── 3. 指针整个会话恒定：写多少条笔记，prompt 都逐字节不变 ─────
await a.prepare();
const p1 = a.systemPrompt('');
assert.strictEqual(p1, p0, '写过笔记再 prepare，system prompt 必须逐字节不变（否则前缀缓存整段失效）');
await a.execute('notebook_append', { content: '- 下一步：把 9 张图落盘' });
await a.prepare();
assert.strictEqual(a.systemPrompt(''), p0, '笔记写到第几条都不动 system prompt');
ok('笔记本存在性会话开头冻结 → 写笔记不让前缀失效');

// 恢复旧会话：会话开头算一次，那句「已有内容」才对得上
const resumed = mk();
await resumed.openSession(a.session.id);
assert.ok(resumed.systemPrompt('').includes('（已有内容'), '重新打开有笔记的会话应提示已有内容');
ok('恢复旧会话时认得出「已有内容」');

// ── 4. 读回、越界拒绝、项目级笔记 ──────────────────────────────
const r1 = await a.execute('notebook_read', {});
assert.ok(r1.ok && r1.text.includes('krea2_turbo'), '不传 name 应读回本会话笔记');
ok('notebook_read 不传 name 读回本会话这本');

const bad = await a.execute('notebook_read', { name: '../escape.md' });
assert.strictEqual(bad.ok, false); ok('越出 notebook/ 的路径被拒');

const proj = await a.execute('notebook_write', { name: 'krea2-出图.md', content: '# 我的项目笔记\n\n- 固定参数：euler/simple\n' });
assert.ok(proj.ok);
const projText = await fs.readFile(path.join(dirs.notebookDir, 'krea2-出图.md'), 'utf8');
assert.strictEqual(projText, '# 我的项目笔记\n\n- 固定参数：euler/simple\n', '项目级笔记不该被强行改成会话标题');
ok('name 指定项目级笔记，不被套会话标题');

const list = await a.execute('notebook_list', {});
assert.ok(list.text.includes('← 本会话')); ok('notebook_list 标出本会话那本');

// 并行会话：路径不撞
const b = mk();
await b.init();
await b.startNew(); // 同一秒里另起一个会话，不能和历史会话共用一本笔记
assert.notStrictEqual(a.notebookFile, b.notebookFile);
ok('两个会话各有各的笔记本');

// ── 4b. 记忆模块是独立开关，默认关 ────────────────────────────
assert.strictEqual(a.memoryOn, false, '记忆默认应该是关的');
assert.ok(!a.systemPrompt('').includes('长期记忆索引'), '关掉时不该有「长期记忆索引」这一段');
assert.ok(!a.toolDefs.some((d) => d.function?.name === 'memory_write'), '关掉时 memory_write 不该发给接口');
const finishDef = toolDefinitions.find((d) => d.function?.name === 'finish');
assert.ok(!finishDef.function.parameters.properties.memory, 'finish 不该再有 memory 参数：写入只走 memory_write');
ok('记忆默认关闭：不读索引、不给工具、finish 不自动写');

// 打开开关走真实设置路径（.mini/settings.json → applySettings）
await fs.mkdir(dirs.miniDir, { recursive: true });
await fs.writeFile(path.join(dirs.miniDir, 'settings.json'), JSON.stringify({ memoryOn: true }), 'utf8');
a.applySettings();
assert.strictEqual(a.memoryOn, true);
assert.ok(a.toolDefs.some((d) => d.function?.name === 'memory_write'), '打开后 memory_write 应重新发给接口');
ok('记忆开关从设置文件生效，工具清单跟着变');

// ── 5. 记忆：去重 + 稀缺上限 + topics 出路 ─────────────────────
const mem1 = await appendEntries(dirs.memoryDir, ['用户要求所有出图提示词用英文写']);
assert.deepStrictEqual([mem1.added, mem1.skipped], [1, 0]);
const mem2 = await appendEntries(dirs.memoryDir, ['用户要求所有出图提示词用英文写']);
assert.deepStrictEqual([mem2.added, mem2.skipped], [0, 1], '同一条事实写两遍应被跳过');
ok('记忆写入按归一化去重（原样重复）');

// 真实的一对重复：换说法也应该被挡
const pairA = 'mini 内核的 sources/index.json 有读-改-写竞争：web_search 和 fetch_url 被误列为只读工具（agent.js:20），并行时会互相覆盖来源库条目。';
const pairB = 'mini 内核里 web_search / fetch_url 被列进 READONLY_TOOLS 但会写 sources/index.json，并行执行时来源库互相覆盖、sN 编号丢失。';
assert.ok(!isDuplicate(normalizeFact(pairA), normalizeFact(pairB)), '换说法的两条不自动合并：保留多余条目，不静默丢事实');
assert.ok(isDuplicate(normalizeFact('索引上限 40 条且每次注入'), normalizeFact('索引上限 40 条且每次注入 / 2 KB，超了先合并')), '被完整包含的短事实算重复');
ok('去重只挡「一模一样」和「被包含」，不猜语义');
const distinct = '在本机无头验证 pygame 游戏：先设 SDL_VIDEODRIVER=dummy 再 import。';
assert.ok(!isDuplicate(normalizeFact(pairA), normalizeFact(distinct)), '不同事实不该被误判成重复');
ok('不同事实不会误判');

// 索引满：整批拒绝，并把出路指向 topics/
const many = Array.from({ length: 45 }, (_, i) => '第 ' + i + ' 条互不相同的长期事实：编号 ' + (i * 7919 % 100003) + ' 的约定');
const full = await appendEntries(dirs.memoryDir, many);
assert.ok(full.error && full.error.includes('上限'), '超上限应拒绝');
const w = await a.execute('memory_write', { name: 'MEMORY.md', content: '# 记忆索引\n' + many.map((x) => '- ' + x).join('\n') });
assert.strictEqual(w.ok, false);
assert.ok(w.text.includes('topics/'), '拒绝时应指出把细节搬到 topics/：' + w.text);
ok('索引超上限被拒绝，错误里给出 topics/ 出路');

// 索引回到正常后：注入 + topics 细节可读
await a.execute('memory_write', { name: 'MEMORY.md', content: '# 记忆索引\n- 出图偏好 → topics/出图偏好.md\n' });
await a.execute('memory_write', { name: 'topics/出图偏好.md', content: '# 出图偏好\n\n- 结构：主体→环境→光线→镜头→构图→色调\n' });
await a.prepare();
const p3 = a.systemPrompt('');
assert.ok(p3.includes('topics/出图偏好.md'), '索引指针应注入 system prompt');
const t = await a.execute('memory_read', { name: 'topics/出图偏好.md' });
assert.ok(t.ok && t.text.includes('主体→环境')); ok('索引只留指针，细节在 topics/ 按需读');

const idx = await readIndex(dirs.memoryDir);
assert.strictEqual(indexEntries(idx).length, 1);
ok('索引条数可数、可审计');

// ── 6. 压缩：摘要上记锚点，绝不能把当前这一轮切空 ──────────────
const turn = (r, steps) => {
  const out = [{ type: 'user', content: '第 ' + r + ' 轮任务' }];
  for (let s = 0; s < steps; s++) {
    const id = 'c' + r + '_' + s;
    out.push({
      type: 'assistant',
      message: { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    });
    out.push({ type: 'tool', tool_call_id: id, content: 'x'.repeat(2000) });
  }
  return out;
};
const sEvents = [];
for (let r = 0; r < 10; r++) sEvents.push(...turn(r, 3));

const sView = buildMessages(sEvents, { keepRounds: 8 });
assert.strictEqual(sView.messages.filter((m) => m.role === 'user').length, 8, '超过 keepRounds 时只留最近 8 轮');
assert.ok(sView.dropped.length > 0, '多出来的轮次要被折叠');

const sSum = { type: 'summary', content: '（摘要）', from: sView.keepIndex };
const sAfter = buildMessages([...sEvents, sSum], { keepRounds: 8 });
assert.ok(sAfter.messages.length > 0, '摘要追加在末尾后，上下文不能变成空的');
assert.strictEqual(sAfter.messages[0].role, 'user');
assert.strictEqual(sAfter.messages.filter((m) => m.role === 'user').length, 8);
assert.ok(sAfter.messages[sAfter.messages.length - 1].role === 'tool', '最近一轮的工具结果还要在');
assert.strictEqual(buildMessages([...sEvents, sSum], { keepRounds: 8 }).dropped.length, 0, '折过一次就不该再有可折叠的历史');
ok('摘要记锚点 → 压缩后当前这一轮还在，且不会重复折叠');

// 旧写法只取最后一个摘要之后会切空：摘要本身就在末尾
let badStart = 0;
[...sEvents, sSum].forEach((ev, i) => {
  if (ev.type === 'summary') badStart = i + 1;
});
assert.strictEqual([...sEvents, sSum].length - badStart, 0);
ok('旧写法按「最后一个摘要之后」切会切出 0 个事件，被吞掉的就是当前这一轮');

// 老会话的摘要没有锚点：整段重新带上，内容保留
const sLegacy = buildMessages([...sEvents, { type: 'summary', content: '（老格式）' }], { keepRounds: 8 });
assert.strictEqual(sLegacy.messages.length, sView.messages.length, '没有锚点的老摘要不能少给模型内容');
ok('老格式摘要（没有锚点）不会丢历史');

// 单轮任务：轮数不满 keepRounds，按轮折叠永远失败，只能在轮内折
const sOne = turn(0, 20);
const sCut = foldPoint(sOne, 0);
assert.ok(sCut != null, '单轮超过阈值时应该能在轮内找到切点');
const sOneAfter = buildMessages([...sOne, { type: 'summary', content: '（摘要）', from: sCut, keepUser: 0 }], { keepRounds: 8 });
assert.strictEqual(sOneAfter.messages[0].role, 'user');
assert.strictEqual(sOneAfter.messages[0].content, '第 0 轮任务', '轮内折叠必须留下这一轮的用户消息');
assert.ok(estimateTokens(sOneAfter.messages) * 4 < estimateTokens(sOne), '轮内折叠要真的把上下文压下来');
const sFixed = repair(sOneAfter.messages);
const sNeed = new Set(sOneAfter.messages.filter((m) => m.role === 'assistant' && m.tool_calls).flatMap((m) => m.tool_calls.map((c) => c.id)));
const sGot = new Set(sFixed.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
assert.ok([...sNeed].every((id) => sGot.has(id)), '切点必须落在整组边界上，工具调用和结果不能分家');
assert.strictEqual(sFixed.filter((m) => m.role === 'tool' && String(m.content).includes('会话中断')).length, 0, '整组边界上不该需要补占位');
ok('单轮任务也能折叠：用户消息留着，切点落在整组边界、不需要补占位');

assert.strictEqual(foldPoint(sOne, 0, { keepGroups: 19 }), null, '不够整组丢就不折，只提示');
ok('整组不够丢时返回 null，不切出半截工具调用');

// ── 7. 上下文估算要把 tools schema 算进去 ──────────────────────
assert.ok(a.estimate([]) > 4000, '空上下文的估算也该有 tools schema 的量级（约 3.8k×1.2），实际 ' + a.estimate([]));
assert.ok(a.estimate([{ role: 'user', content: 'x'.repeat(400) }]) > a.estimate([]) + 100, '消息很少时也不能把 tools 漏掉');
ok('上下文估算包含 tools schema（空上下文 ' + a.estimate([]) + ' token）');

// ── 8. 出口压缩：判断依据那一行不能在压缩里丢掉 ────────────────
const filler = (n, tag) => Array.from({ length: n }, (_, i) => tag + ' 第 ' + i + ' 行 普通输出 abcdefghij');
// 原故障场景：netstat 查 UDP 443，端口行夹在一大堆普通行中间
const netstatLike = [...filler(120, 'ESTAB'), '  UDP    0.0.0.0:443          *:*          4884', ...filler(120, 'WAIT')].join('\n');
const cz = compress(netstatLike, 3000);
assert.ok(cz.meta, '超过预算要给出压缩说明');
assert.ok(cz.text.includes('0.0.0.0:443'), '中间那行端口必须留下，它就是判断依据：' + cz.text.slice(0, 200));
assert.ok(compressNote(cz.meta).includes('省略'), '说明里要写清省略了多少行：' + compressNote(cz.meta));
ok('压缩保住中间的 0.0.0.0:443（原故障场景），并交代省略多少行');

// 报错要排在普通地址行前面抢预算，不能被一串带时间戳的行挤掉
const noisy = [];
for (let i = 0; i < 200; i++) noisy.push('2026-12-10 10:' + String(i % 60).padStart(2, '0') + ':00 INFO 心跳 127.0.0.' + (i % 250));
noisy.splice(120, 0, '2026-12-10 10:20:00 ERROR 连接被拒绝 ECONNREFUSED 117.36.132.200:8787');
const ce = compress(noisy.join('\n'), 3000);
assert.ok(ce.text.includes('ECONNREFUSED'), '报错行必须留下：' + ce.text.slice(0, 200));
ok('报错行优先于普通地址行进入关键行');

assert.strictEqual(compress(netstatLike, 3000).text, cz.text, '同样输入必须同样输出（否则缓存和复现都废）');
const cl = compress('x'.repeat(9000), 800);
assert.ok(cl.text.trim().length > 0, '不能压成空：空输出会让模型以为命令没跑');
assert.ok(cl.meta && cl.meta.long, '超长行被截断也要在说明里交代');
ok('压缩确定性、永不为空，超长行截断有交代');

const smallOut = compress('Listening on 8787\nok', 6000);
assert.strictEqual(smallOut.text, 'Listening on 8787\nok');
assert.strictEqual(smallOut.meta, null);
ok('装得下的输出原样通过，不加压缩说明');

// 大 shell 输出必须落盘：说明里写的「省略 N 行」得有条路回去，否则只是把丢数据说出来了
a.filterOff = true; // 这一段只验工程层和落盘，不去连模型
const bigShell = await a.execute('shell', { command: BIG_CMD });
assert.ok(bigShell.text.length > 12000, '这段输出应当超预算，实际 ' + bigShell.text.length);
const fitted = await a.fit(bigShell, 'shell');
assert.ok(fitted.includes('完整内容已存到'), '超预算要给落盘路径：' + fitted.slice(0, 200));
const savedPath = (fitted.match(/完整内容已存到 (.+?)，/) || [])[1];
const savedText = await fs.readFile(savedPath, 'utf8');
assert.ok(savedText.includes('sample 350 '), '落盘的必须是完整输出，中间那段也在');
assert.ok(fitted.includes('0.0.0.0') || fitted.includes('保留') || fitted.includes('sample 1 '), '落盘之余仍要留首段');
ok('大 shell 输出落盘 + 首段保留，被省略的行有路径可回');

// ── 9. job wait：等得到结束，也等得到关键字 ────────────────────
const jq = await a.execute('job', { action: 'start', command: QUICK_CMD, name: 'quick' });
assert.ok(jq.ok, '起后台任务应成功：' + jq.text);
const jw = await a.execute('job', { action: 'wait', id: 'quick', timeout: 30 });
assert.ok(jw.ok && jw.text.includes('已结束'), 'wait 应等到进程结束：' + jw.text);
assert.ok(jw.text.includes('READY-1'), 'wait 返回时要把尾部输出带上：' + jw.text);
ok('job wait 等到进程结束，并带回尾部输出');

const jq2 = await a.execute('job', { action: 'start', command: SLEEPER_CMD, name: 'sleeper' });
assert.ok(jq2.ok, '起第二个任务应成功：' + jq2.text);
const t1 = Date.now();
const jw2 = await a.execute('job', { action: 'wait', id: 'sleeper', timeout: 12, until: 'READY-2' });
assert.ok(jw2.ok && jw2.text.includes('日志里已经出现'), 'until 命中应提前返回：' + jw2.text);
assert.ok(Date.now() - t1 < 8000, 'until 命中就该立刻返回，实际等了 ' + (Date.now() - t1) + ' ms');
await a.execute('job', { action: 'stop', id: 'sleeper' });
ok('job wait 命中 until 立刻返回，不等进程退出（卡住时也能拿到尾巴）');

const jw3 = await a.execute('job', { action: 'wait', timeout: 5 });
assert.strictEqual(jw3.ok, false, '不给 id 应当拒绝');
const jw4 = await a.execute('job', { action: 'wait', id: '没有这个任务', timeout: 5 });
assert.strictEqual(jw4.ok, false, '找不到任务应当说清楚');
ok('job wait 缺 id / 找不到任务都直接说清，不干等');

// ── 10. 主循环收尾：失败的写不算产物、只读不催落盘 ────────────
// 覆写全局 fetch 按脚本回放 SSE，就能在自检里真的跑 a.run()
const cRealFetch = globalThis.fetch;
let cScript = [];
const cBodies = [];
function cSse(chunks) {
  const payload = chunks.map((c) => 'data: ' + JSON.stringify(c) + '\n\n').join('') + 'data: [DONE]\n\n';
  const bytes = new TextEncoder().encode(payload);
  let sent = false;
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true, value: undefined };
          sent = true;
          return { done: false, value: bytes };
        },
      }),
    },
  };
}
function cFrames(step) {
  const tail = [{ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }];
  if (step.text != null) return [{ choices: [{ delta: { content: step.text } }] }, ...tail];
  const call = { index: 0, id: 'call_1', type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args || {}) } };
  return [{ choices: [{ delta: { tool_calls: [call] } }] }, ...tail];
}
globalThis.fetch = async (url, init) => {
  cBodies.push(JSON.parse(init.body));
  return cSse(cFrames(cScript.shift() || { text: '（脚本用完了）' }));
};
const cWatch = (agent) => {
  const seen = { end: [], notice: [] };
  agent.on('end', (e) => seen.end.push(e));
  agent.on('notice', (t) => seen.notice.push(String(t)));
  return seen;
};

const lag = mk();
await lag.init();
cScript = [{ tool: 'edit_file', args: { path: path.join(lag.workDir, 'nope.txt'), old: 'a', new: 'b' } }, { text: '改好了' }];
const cw1 = cWatch(lag);
await lag.run('把 nope.txt 改掉');
assert.ok(cw1.end.length, '应当有结束事件');
assert.strictEqual(cw1.end.at(-1).done, false, '失败的 edit 不该把整轮标成完成');
ok('写文件失败不算产物：整轮不判完成');

const rag = mk();
await rag.init();
const cSrc = path.join(rag.workDir, 'src.txt');
await fs.writeFile(cSrc, 'hello\n', 'utf8');
cScript = [{ tool: 'read_file', args: { path: cSrc } }, { text: '内容是 hello' }];
cBodies.length = 0;
const cw2 = cWatch(rag);
await rag.run('读一下 src.txt，告诉我内容');
assert.strictEqual(cBodies.length, 2, '只读一轮不该被追加提醒，实际调用模型 ' + cBodies.length + ' 次');
assert.strictEqual(cw2.notice.filter((t) => t.includes('动过磁盘')).length, 0, '只读一轮不该催落盘');
ok('只读的一轮不催落盘，也不写文件');

const sag = mk();
await sag.init();
const cListDir = async (agent) => (await fs.readdir(agent.workDir, { withFileTypes: true })).map((d) => d.name).sort().join(',');
const cFilesBefore = await cListDir(sag);
cScript = [{ tool: 'shell', args: { command: 'echo hi' } }, { text: '输出是 hi' }];
const cw3 = cWatch(sag);
await sag.run('跑一下 echo hi');
assert.strictEqual(cw3.notice.filter((t) => t.includes('动过磁盘')).length, 1, '动过磁盘但没产物：应当只提醒一次');
assert.strictEqual(await cListDir(sag), cFilesBefore, '提醒之后不该凭空多出文件');
assert.strictEqual(cw3.end.at(-1).done, false);
ok('动过磁盘但没产物：只提醒一次，允许直接给结论');

const iag = mk();
await iag.init();
await fs.writeFile(
  path.join(iag.workDir, 'shot.png'),
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
);
cScript = [{ text: '看见了。' }];
cBodies.length = 0;
await iag.run('这张图是什么', { images: [{ name: 'shot.png' }] });
const iUser = cBodies[0].messages.find((m) => m.role === 'user' && Array.isArray(m.content));
assert.ok(iUser, '贴的图应当直接嵌在 user 消息里');
const iShot = iUser.content.find((p) => p.type === 'image_url');
assert.ok(iShot && iShot.image_url.url.startsWith('data:image/png;base64,'), '图片以 data URL 发送');
assert.strictEqual(cBodies.length, 1, '看图不该额外调视觉模型，实际 ' + cBodies.length + ' 次');
ok('贴的图直接进对话：一次请求，不额外调视觉模型');

const vag = new Agent({
  config: { model: 'stub', baseURL: 'http://stub/v1', apiKey: 'k' },
  cwd: base,
  ...dirs,
});
await vag.init();
await fs.writeFile(
  path.join(vag.workDir, 'shot.png'),
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
);
const vSeen = [];
const cFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  vSeen.push(body);
  if (!body.tools) {
    return new Response(JSON.stringify({ choices: [{ message: { content: '图里是一张训练表' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (body.messages.some((m) => Array.isArray(m.content))) {
    return new Response(JSON.stringify({ error: { message: 'invalid content: image_url is not supported' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }
  return cSse([{ choices: [{ delta: { content: '看完了。' } }] }]);
};
try {
  await vag.run('这张图是什么', { images: [{ name: 'shot.png' }] });
} finally {
  globalThis.fetch = cFetch;
}
const vLast = vSeen.at(-1);
const vUser = vLast.messages.filter((m) => m.role === 'user').at(-1);
assert.strictEqual(typeof vUser.content, 'string', '降级之后不该再带 image_url');
assert.ok(
  vUser.content.includes('图里是一张训练表'),
  '降级应当把视觉模型的描述放进消息：' + JSON.stringify(vUser.content).slice(0, 300) + ' / 调用 ' + vSeen.length + ' 次'
);
assert.strictEqual(vSeen.length, 3, '主请求被拒 → 视觉模型 → 重试，共 3 次，实际 ' + vSeen.length);
ok('模型不收图片时自动降级到视觉模型，不中断这一轮');

const blindDirs = {
  workspaceDir: path.join(base, 'bw'),
  notebookDir: path.join(base, 'bn'),
  memoryDir: path.join(base, 'bm'),
  miniDir: path.join(base, '.mini-blind'),
};
const blindProv = saveProvider(blindDirs.miniDir, { name: 'blind', baseURL: 'http://blind.example/v1' });
assert.ok(saveModelEntry(blindDirs.miniDir, blindProv.provider.id, { name: 'text-only', vision: false }).ok);
const bag = new Agent({
  config: { model: 'text-only', providerId: blindProv.provider.id, baseURL: 'http://blind.example/v1', apiKey: 'k' },
  cwd: base,
  ...blindDirs,
});
await bag.init();
await fs.writeFile(
  path.join(bag.workDir, 'shot.png'),
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
);
const bSeen = [];
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  const kind = !body.tools ? 'vision' : body.messages.some((m) => Array.isArray(m.content)) ? 'main-image' : 'main-text';
  bSeen.push(kind);
  if (kind === 'vision') {
    return new Response(JSON.stringify({ choices: [{ message: { content: '图里是一张训练表' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  const sse = 'data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' } }] }) + '\n\ndata: [DONE]\n\n';
  return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
};
try {
  await bag.run('这张图是什么', { images: [{ name: 'shot.png' }] });
} finally {
  globalThis.fetch = cFetch;
}
assert.deepStrictEqual(bSeen, ['vision', 'main-text'], '标了不能看图的模型：先视觉模型、再纯文本请求，实际 ' + bSeen.join(' → '));
ok('标了不能看图的模型直接走视觉模型，不会先撞一次 400');

const wag = mk();
await wag.init();
cScript = [{ tool: 'write_file', args: { path: 'out.txt', content: 'x' } }, { text: '写好了' }];
const cw4 = cWatch(wag);
await wag.run('把 x 写进 out.txt');
assert.strictEqual(cw4.end.at(-1).done, true, '成功的写入应当判完成');
ok('写成功仍判完成（回归保护）');

const cag = mk();
await cag.init();
for (let i = 0; i < 20; i++) {
  await cag.session.append({ type: 'user', content: '问题' + i });
  await cag.session.append({ type: 'assistant', message: { role: 'assistant', content: '回答' + i + '：' + 'x'.repeat(2000) } });
}
cag.keepRounds = 8;
cBodies.length = 0;
cScript = Array.from({ length: 6 }, (_, i) => ({ text: '摘要' + i }));
const cCr = await cag.compact();
assert.ok(cCr.compacted, '长历史应当折得动：' + (cCr.reason || ''));
const cSummaries = cag.session.events.filter((e) => e.type === 'summary');
assert.ok(cSummaries.length >= 2, '超过一块时应分块折，实际 ' + cSummaries.length + ' 段');
for (let i = 1; i < cSummaries.length; i++) assert.ok(cSummaries[i].from > cSummaries[i - 1].from, '锚点必须逐块前移');
const cPrompts = cBodies.map((b) => JSON.stringify(b.messages)).join('\n');
assert.ok(!cPrompts.includes('更早的内容已省略'), '不许再切掉头部');
assert.ok(cPrompts.includes('问题0'), '最早那段也必须进过摘要，不能被静默丢掉');
const cKeep = buildMessages(cag.session.events, { keepRounds: 8 });
assert.ok(JSON.stringify(cKeep.messages).includes('问题19'), '当前这一轮必须还在');
ok('压缩分块折：锚点逐块前移，最早那段也进了摘要');

const dag = mk();
await dag.init();
assert.strictEqual(path.basename(path.dirname(dag.workDir)), sessionDay(dag.session.id), '目录日期段应当取会话创建日');
const cOldId = '2026-12-11T02-00-00-000Z';
dag.session.id = cOldId;
await dag.prepare();
assert.strictEqual(path.basename(path.dirname(dag.workDir)), sessionDay(cOldId), '恢复旧会话时目录不跟着今天走');
ok('会话目录锚在创建日：跨午夜或恢复旧会话都不会换目录');

const fag = mk();
await fag.init();
await fag.execute('notebook_append', { content: '- 一条笔记' });
const cFirstId = fag.session.id;
await fag.startNew();
assert.strictEqual(fag.notebookExists, false, '新会话的笔记本不可能已存在');
const cRr = await fag.resume(cFirstId);
assert.ok(cRr.ok, '恢复应成功：' + (cRr.reason || ''));
assert.strictEqual(fag.notebookExists, true, 'resume 之后要按新会话重算笔记本状态');
await fag.newSession();
assert.strictEqual(fag.notebookExists, false, 'newSession 之后笔记本不可能已存在');
ok('resume / newSession 都重算了笔记本状态');

globalThis.fetch = cRealFetch;

// ── 11. 会话安全与并发、工具分类、文档类型 ─────────────────────
const guard = new SessionStore(dirs.miniDir);
assert.ok(!isSessionId('../escape') && !isSessionId('a/../../b'), '非法 id 不应通过校验');
await assert.rejects(() => guard.open('../escape'), /不合法/, 'open 必须拒绝路径穿越');
ok('会话 open 拒绝非法 id（路径穿越）');

await guard.init();
const guardId = guard.id;
await Promise.all(Array.from({ length: 20 }, (_, i) => guard.append({ type: 'user', content: '并发 ' + i })));
const guardRaw = await fs.readFile(path.join(dirs.miniDir, 'sessions', guardId + '.jsonl'), 'utf8');
const guardLines = guardRaw.trim().split('\n');
assert.ok(guardLines.length >= 21, '并发 append 不能丢事件，实际 ' + guardLines.length + ' 行');
for (const line of guardLines) JSON.parse(line);
ok('并发 append 串行化：JSONL 不交错、事件不丢');

assert.ok(INFORMATIONAL_TOOLS.has('read_file'), 'read_file 属于只读信息工具');
assert.ok(!INFORMATIONAL_TOOLS.has('web_search'), 'web_search 会写来源库，不算只读');
assert.ok(SOURCE_WRITING_TOOLS.has('web_search') && PARALLEL_TOOLS.has('web_search'), '来源写入工具仍允许并行');
assert.ok(PARALLEL_TOOLS.has('fetch_url') && !INFORMATIONAL_TOOLS.has('fetch_url'), 'fetch_url 分类一致');
ok('工具分类：来源写入不算只读，但保留并行');

const abortAsk = new AbortController();
const pendingAsk = a.askApproval({ id: 'selfcheck-approval', name: 'shell', args: {} }, abortAsk.signal);
abortAsk.abort();
assert.strictEqual(await pendingAsk, false, '中断必须按拒绝处理');
assert.strictEqual(a.pendingApprovals().length, 0, '中断后不能留下待审批');
ok('审批中断按拒绝处理并清空待审批状态');

const noteFile = path.join(base, 'note.txt');
await fs.writeFile(noteFile, 'hello', 'utf8');
const noteDoc = await extractDocument(noteFile);
assert.strictEqual(noteDoc.text, 'hello');
const junkFile = path.join(base, 'junk.bin');
await fs.writeFile(junkFile, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
await assert.rejects(() => extractDocument(junkFile), /还不支持这个格式/, '未知二进制格式要明确拒绝');
ok('read_doc：文本照读，未知扩展名明确报不支持');

// ── 12. 文件工具：读、写、改、grep、glob ──────────────────────
const filesAgent = mk();
await filesAgent.init();
const fileDir = filesAgent.workDir;
await fs.writeFile(path.join(fileDir, 'a.txt'), 'alpha\nbeta\n', 'utf8');
await fs.writeFile(path.join(fileDir, 'b.js'), 'const beta = 1;\n', 'utf8');
const readBack = await filesAgent.execute('read_file', { path: 'a.txt' }, { workDir: fileDir });
assert.ok(readBack.ok && readBack.text.includes('1│alpha'), 'read_file 应带行号：' + readBack.text);
const grepped = await filesAgent.execute('grep', { pattern: 'beta', path: fileDir }, { workDir: fileDir });
assert.ok(grepped.ok && grepped.text.includes('a.txt:2') && grepped.text.includes('b.js:1'), 'grep 应返回 文件:行号: 内容：' + grepped.text);
const globbed = await filesAgent.execute('glob', { pattern: '*.js', path: fileDir }, { workDir: fileDir });
assert.ok(globbed.ok && globbed.text.includes('b.js'), 'glob 应列出匹配文件：' + globbed.text);
const wrote = await filesAgent.execute('write_file', { path: 'c.md', content: '# title' }, { workDir: fileDir });
assert.ok(wrote.ok);
const edited = await filesAgent.execute('edit_file', { path: 'c.md', old: '# title', new: '# changed' }, { workDir: fileDir });
assert.ok(edited.ok, 'edit_file 应成功：' + edited.text);
assert.ok((await fs.readFile(path.join(fileDir, 'c.md'), 'utf8')).includes('# changed'));
ok('read_file / grep / glob / write_file / edit_file 正常');

// ── 13. web_search 处理器与来源库写入 ──────────────────────────
const webRealFetch = globalThis.fetch;
const rss =
  '<?xml version="1.0"?><rss><channel><item><title>Selfcheck Result</title><link>https://example.com/selfcheck</link><description>hello</description><pubDate>Tue, 01 Jan 2030 00:00:00 GMT</pubDate></item></channel></rss>';
globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/rss+xml' : null) },
  text: async () => rss,
});
try {
  const webQuery = 'selfcheck-' + Date.now();
  const webResult = await a.execute('web_search', { query: webQuery }, { workDir: a.workDir, runId: 'selfcheck-web' });
  assert.ok(webResult.ok, 'web_search 应成功：' + webResult.text);
  assert.ok(webResult.text.includes('s1'), '索引卡应带稳定编号：' + webResult.text.slice(0, 120));
  const sourcesFile = path.join(a.workDir, 'sources', 'index.json');
  const store = JSON.parse(await fs.readFile(sourcesFile, 'utf8'));
  assert.strictEqual(store.items.s1.url, 'https://example.com/selfcheck', '来源应写入 index.json');
  ok('web_search 写入来源库并返回稳定编号');
} finally {
  globalThis.fetch = webRealFetch;
}

// ── 14. 模型注册表：旧配置迁移、增删、选择 ────────────────────
const regDir = path.join(base, 'registry');
await fs.mkdir(regDir, { recursive: true });
await fs.writeFile(
  path.join(regDir, 'provider.json'),
  JSON.stringify({ baseURL: 'https://legacy.example.com/v1/', apiKey: 'sk-legacy', model: 'legacy-model' })
);
await fs.writeFile(path.join(regDir, 'pricing.json'), JSON.stringify({ 'legacy-model': { in: 1, cached: 0.5, out: 2 } }));
const reg0 = readRegistry(regDir);
assert.strictEqual(reg0.current.model, 'legacy-model');
assert.deepStrictEqual(reg0.providers[0].models[0].price, { in: 1, cached: 0.5, out: 2 });
const envKeys = ['MINI_BASE_URL', 'MINI_API_KEY', 'MINI_MODEL'];
const envSaved = envKeys.map((k) => process.env[k]);
for (const k of envKeys) delete process.env[k];
try {
  assert.strictEqual(loadConfig({ miniDir: regDir }).model, 'legacy-model');
} finally {
  envKeys.forEach((k, i) => {
    if (envSaved[i] == null) delete process.env[k];
    else process.env[k] = envSaved[i];
  });
}
ok('旧 provider.json / pricing.json 迁移成模型注册表');

const local = saveProvider(regDir, { name: 'local', baseURL: 'http://127.0.0.1:11434/v1' });
assert.ok(local.ok && local.provider.apiKey === '', '本地服务商可以不带密钥');
assert.ok(saveModelEntry(regDir, local.provider.id, { name: 'qwen', context: 32768, output: 8192, toolCall: true, price: null }).ok);
assert.ok(selectModel(regDir, local.provider.id, 'qwen').ok);
assert.strictEqual(readRegistry(regDir).current.model, 'qwen');
assert.strictEqual(modelInfo('qwen', regDir).context, 32768);
ok('多服务商/模型注册、选择与窗口信息');

assert.ok(
  saveModelEntry(regDir, local.provider.id, {
    original: 'qwen',
    name: 'qwen3',
    context: 65536,
    output: 8192,
    toolCall: true,
    price: { in: 2, cached: 1, out: 4 },
  }).ok
);
assert.strictEqual(readRegistry(regDir).current.model, 'qwen3', '改名后 current 要跟着走');
assert.deepStrictEqual(pricingTable(regDir).qwen3, { in: 2, cached: 1, out: 4 });
assert.strictEqual(addModels(regDir, local.provider.id, ['qwen3', 'llama3', 'llama3']).added, 1, '拉取模型要去重');
ok('模型改名、单价表与拉取去重');

assert.strictEqual(saveProvider(regDir, { name: 'x', baseURL: 'ftp://x' }).ok, false);
assert.strictEqual(saveModelEntry(regDir, local.provider.id, { name: 'bad', price: { in: 1 } }).ok, false);
assert.ok(deleteModelEntry(regDir, local.provider.id, 'qwen3').ok);
assert.ok(deleteProvider(regDir, local.provider.id).ok);
assert.strictEqual(readRegistry(regDir).current.model, 'legacy-model', '删除后 current 回落到剩余模型');
ok('非法输入被拒，删除后回落到剩余模型');

const modelDirs = {
  workspaceDir: path.join(base, 'mw'),
  notebookDir: path.join(base, 'mn'),
  memoryDir: path.join(base, 'mm'),
  miniDir: path.join(base, '.mini-model'),
};
const mkModelAgent = () => new Agent({ config: { model: 'stub' }, cwd: base, ...modelDirs });
const restoreProvider = saveProvider(modelDirs.miniDir, { name: 'restore', baseURL: 'http://restore.example/v1' });
assert.ok(saveModelEntry(modelDirs.miniDir, restoreProvider.provider.id, { name: 'demo', context: 4096 }).ok);
const ma = mkModelAgent();
await ma.init();
await ma.session.append({ type: 'model', model: 'demo', provider: restoreProvider.provider.id });
const mb = mkModelAgent();
await mb.openSession(ma.session.id);
assert.strictEqual(mb.config.model, 'demo');
assert.strictEqual(mb.config.providerId, restoreProvider.provider.id);
assert.strictEqual(mb.config.baseURL, 'http://restore.example/v1');
ok('恢复会话时沿用它最后用过的模型');

await fs.rm(base, { recursive: true, force: true });
console.log('\n全部通过');
