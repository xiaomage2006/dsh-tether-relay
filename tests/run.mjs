/**
 * 测试入口：把 DSH_HOME 指到一个临时目录再跑，避免污染真实的 `~/.dsh`。
 *
 * 为什么需要这一层：`lib/log.js` 在模块加载时就算出 `STATE_DIR`，
 * 而 ESM 的 import 是提升的，测试文件里在正文写 `process.env.DSH_HOME = ...`
 * 根本来不及生效。所以只能在**启动子进程之前**把环境变量设好。
 *
 * 不这么做的后果很具体：跑一次测试就往用户的 `~/.dsh/dsh-tether-relay/wire.log`
 * 里写进几百 KB 的假日志（`page(s1) 往回翻 beforeSeq=0 失败: 模拟电脑端故障` 之类），
 * 真出故障时翻日志会被这些行误导。
 *
 * 用法：`node tests/run.mjs`（`npm test` 走的就是这条）。
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-tether-relay-test-'));

const child = spawn(
	process.execPath,
	[
		'--test',
		join(here, 't_all.mjs'),
		join(here, 't_follow.mjs'),
		join(here, 't_page.mjs'),
		join(here, 't_dir.mjs'),
		join(here, 't_file.mjs'),
		join(here, 't_running.mjs'),
		join(here, 't_endpoints.mjs')
	],
	{
		stdio: 'inherit',
		env: { ...process.env, DSH_HOME: fakeHome },
	}
);

child.on('exit', (code, signal) => {
	try {
		rmSync(fakeHome, { recursive: true, force: true });
	} catch {
		/* 临时目录清不掉不影响测试结论 */
	}
	if (signal !== null) {
		console.error(`测试进程被信号 ${signal} 中止`);
		process.exit(1);
	}
	process.exit(code ?? 1);
});
