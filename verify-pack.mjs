/**
 * 解包自检：把打好的 tar.gz 用纯 Node 解开，逐文件校验，再从解包副本跑一遍测试。
 *
 * 为什么值得单独写：`pack.mjs` 手搓 ustar，任何一处偏移/校验和/路径分隔符错了，
 * 在自己机器上完全看不出来（文件还在原地，测试也照过），只有对方解包时才炸。
 * 所以发布前必须"自己先当一次对方"：换目录解、从解出来的那份跑测试。
 *
 * 用法：node verify-pack.mjs <tar.gz> [期望的 sha256]
 */

import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const archive = resolve(process.argv[2]);
const expected = process.argv[3];

const raw = readFileSync(archive);
const sha256 = createHash('sha256').update(raw).digest('hex');
console.log(`归档: ${archive}`);
console.log(`大小: ${raw.length} B`);
console.log(`sha256: ${sha256}`);
if (expected !== undefined && expected !== sha256) {
	console.error(`!! sha256 不符，期望 ${expected}`);
	process.exit(1);
}

const tar = gunzipSync(raw);

/* ---------- 解析 ustar ---------- */
const entries = [];
let pos = 0;
while (pos + 512 <= tar.length) {
	const header = tar.subarray(pos, pos + 512);
	if (header.every((byte) => byte === 0)) break;

	const field = (off, len) => {
		const slice = header.subarray(off, off + len);
		const nul = slice.indexOf(0);
		return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
	};
	const name = field(0, 100);
	const size = parseInt(field(124, 12).trim() || '0', 8);
	const stored = parseInt(field(148, 8).trim() || '0', 8);

	/* 校验和：算的时候把 checksum 字段当 8 个空格 */
	let sum = 0;
	for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
	if (sum !== stored) {
		console.error(`!! ${name} 校验和错：算出 ${sum}，记录 ${stored}`);
		process.exit(1);
	}

	pos += 512;
	const data = tar.subarray(pos, pos + size);
	entries.push({ name, size, data });
	pos += Math.ceil(size / 512) * 512;
}

console.log(`条目数: ${entries.length}`);

/* ---------- 路径形态 ---------- */
const badSep = entries.filter((e) => e.name.includes('\\'));
if (badSep.length > 0) {
	console.error('!! 有反斜杠路径，解包端会得到一个平铺的怪文件：');
	for (const e of badSep) console.error('   ' + e.name);
	process.exit(1);
}
console.log('路径分隔符: 全部为 /');

/* ---------- 解到一个临时目录 ---------- */
const out = join(tmpdir(), 'tether-verify-' + Date.now());
mkdirSync(out, { recursive: true });
try {
	for (const entry of entries) {
		const target = join(out, entry.name);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, entry.data);
	}
	console.log(`解包到: ${out}`);

	/* ---------- 逐个 node --check ---------- */
	const jsFiles = entries.filter((e) => e.name.endsWith('.js') || e.name.endsWith('.mjs'));
	let syntaxFail = 0;
	for (const entry of jsFiles) {
		const result = spawnSync(process.execPath, ['--check', join(out, entry.name)], { encoding: 'utf8' });
		if (result.status !== 0) {
			syntaxFail++;
			console.error(`!! ${entry.name} 语法错:\n${result.stderr}`);
		}
	}
	console.log(`node --check: ${jsFiles.length - syntaxFail}/${jsFiles.length} 通过`);
	if (syntaxFail > 0) process.exit(1);

	/* ---------- 从解包副本跑测试 ---------- */
	console.log('\n=== 从解包副本跑测试 ===');
	const test = spawnSync(process.execPath, [join(out, 'tests', 'run.mjs')], {
		encoding: 'utf8',
		cwd: out
	});
	process.stdout.write(test.stdout ?? '');
	if (test.status !== 0) {
		process.stderr.write(test.stderr ?? '');
		console.error('!! 解包副本的测试没通过');
		process.exit(1);
	}
	console.log('\n解包自检: 全部通过');
} finally {
	rmSync(out, { recursive: true, force: true });
}
