// 打包 dsh-tether-relay：node 手写 ustar + gzip。
//
// 为什么不用 tar：Android / HarmonyOS 上只有 busybox tar，不认 `--exclude`，
// 且 `tar -czf` 在部分版本上会产出 0 字节。手搓没有依赖，哪台机器都能打。
//
// 用法：
//   node pack.mjs                       → ../dsh-tether-relay-0.1.0.tar.gz
//   node pack.mjs . dist/xxx.tar.gz     → 指定输出
//
// 打完务必跑 `node verify-pack.mjs <输出>`：它换目录解开、逐个语法检查、
// 再从解包副本跑一遍测试——手搓的归档格式错，在自己机器上是看不出来的。
import { gzipSync } from 'node:zlib';
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, relative, sep, dirname } from 'node:path';

const SRC = process.argv[2] ?? '.';
const OUT = process.argv[3] ?? join('dist', 'dsh-tether-relay-0.1.0.tar.gz');

/**
 * ustar 的路径分隔符**只认 `/`**，而 Windows 的 `relative()` 给的是 `\`。
 * 不换的话解包端（Linux/鸿蒙）会得到一个名叫 `lib\admin.js` 的单文件，
 * 插件根本加载不起来——而且 tar 不会报错，是最难查的那类失败。
 */
const posix = (p) => p.split(sep).join('/');

/** 要打进去的顶层条目（与 package.json 的 `files` 一致）。 */
const INCLUDE = [
	'README.md',
	'LICENSE',
	'cordis.patch.yml',
	'package.json',
	'lib',
	'server',
	'tests',
	'pack.mjs',
	'verify-pack.mjs'
];

/** 跳过的东西：本地备份、消息草稿、打包产物。 */
const SKIP = /\.(bak|orig|tmp)(-|$)|\.bak$|\.deployed\.js$|^msg\d*\.txt$|^send\.mjs$/;

/**
 * 递归收集文件。
 * @param {string} dir 起始目录。
 * @param {string[]} [out] 累积结果。
 * @returns {string[]} 相对 SRC 的 POSIX 路径。
 */
function walk(dir, out = []) {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		const rel = posix(relative(SRC, full));
		if (SKIP.test(name) || SKIP.test(rel)) continue;
		const st = statSync(full);
		if (st.isDirectory()) walk(full, out);
		else if (st.isFile()) out.push(rel);
	}
	return out;
}

const files = INCLUDE.flatMap((entry) => {
	const full = join(SRC, entry);
	let st;
	try {
		st = statSync(full);
	} catch {
		throw new Error(`缺少必需条目: ${entry}`);
	}
	if (st.isDirectory()) return walk(full);
	return SKIP.test(entry) ? [] : [posix(entry)];
}).sort();

/**
 * 八进制字段。
 * @param {number} value 值。
 * @param {number} width 字段宽度（含结尾 NUL）。
 * @returns {string} 定长字符串。
 */
function octal(value, width) {
	return value.toString(8).padStart(width - 1, '0') + '\0';
}

/**
 * 写一个 ustar 头。
 * @param {string} name 归档内路径（必须已 POSIX 化）。
 * @param {number} size 字节数。
 * @param {number} mode 权限位。
 * @param {number} mtime 秒级时间戳。
 * @returns {Buffer} 512 字节头。
 */
function header(name, size, mode, mtime) {
	const buf = Buffer.alloc(512, 0);
	const write = (str, off, len) => buf.write(str, off, len, 'utf8');
	// ustar 名字段只有 100 字节。我们的路径都很短，超了就直接报错而不是悄悄截断。
	if (Buffer.byteLength(name) > 100) throw new Error(`路径过长: ${name}`);
	write(name, 0, 100);
	write(octal(mode, 8), 100, 8);
	write(octal(0, 8), 108, 8);
	write(octal(0, 8), 116, 8);
	write(octal(size, 12), 124, 12);
	write(octal(mtime, 12), 136, 12);
	buf.write('        ', 148, 8, 'ascii'); // 校验和先填空格
	buf.write('0', 156, 1, 'ascii');
	buf.write('ustar\0', 257, 6, 'ascii');
	buf.write('00', 263, 2, 'ascii');
	let sum = 0;
	for (const byte of buf) sum += byte;
	buf.write(octal(sum, 7), 148, 7);
	buf.write(' ', 155, 1, 'ascii');
	return buf;
}

const chunks = [];
let total = 0;
const manifest = [];
while (files.length > 0) {
	const rel = files.shift();
	const full = join(SRC, rel);
	const data = readFileSync(full);
	const st = statSync(full);
	const mode = 0o664;
	const mt = Math.floor(st.mtimeMs / 1000);
	chunks.push(header(rel, data.length, mode, mt), data);
	const pad = (512 - (data.length % 512)) % 512;
	if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
	total += data.length;
	manifest.push(`${rel} (${data.length} B)`);
}

chunks.push(Buffer.alloc(1024, 0)); // 归档结束标记
const tarBuf = Buffer.concat(chunks);
const gz = gzipSync(tarBuf, { level: 9 });
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, gz);

console.log(`打包完成: ${OUT}`);
console.log(`文件数: ${manifest.length}，原始 ${total} B，压缩后 ${gz.length} B`);
console.log(manifest.map((line) => '  ' + line).join('\n'));
