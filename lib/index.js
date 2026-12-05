/**
 * dsh-tether-relay —— 把电脑上的 DSH 会话接到手机。
 *
 * ## 为什么是「代理」而不是「镜像」
 *
 * 旧做法是在手机上建一份本地会话、把电脑的事件抄进去。那条路必然脆弱：
 * 抄写的一方要额外维护 `seq` 对齐与 turn 闭合，任何一处偏差都会让引擎的
 * v4 校验器拒绝整条日志（`dsh-session-format-v3-to-v4` 对格式错误只重抛、不恢复），
 * 表现就是会话从列表里消失。
 *
 * 这里换一条路：**手机端不持有会话数据**。它只把「读这个会话」的调用转发给电脑，
 * 拿回电脑上的真实数据再交还给前端。没有副本，就没有副本与源不一致的问题。
 *
 * ## 角色
 *
 * 同一个包在两个角色下运行：
 * - `desktop`：在电脑上把真实会话用 HTTP 暴露出去（配 cloudflared 快速隧道）。
 * - `mobile`：在手机上包装本地服务，把对远程会话的访问转发给电脑。
 *
 * 角色由配置显式指定优先，否则按平台推断。
 */

import { existsSync, readFileSync } from 'node:fs';

import { ADMIN_PREFIX, createAdminHandler } from './admin.js';
import { createAskQueue } from './ask-queue.js';
import { wireLog } from './log.js';
import { loadConfig } from './config.js';
import { startRuntime } from './runtime.js';
import { setStatus } from './status.js';

export const name = 'dsh-tether-relay';
/**
 * 服务依赖。
 *
 * 全部声明为可选：这个插件在两端职责完全不同，写死 required 会让它在
 * 不需要那一半的环境里装不上（例如手机上根本没有 `webServer` 之外的东西）。
 * 真正缺什么在 `apply()` 里按角色判定并给出明确日志。
 */
export const inject = {
	webServer: { required: false },
	sessions: { required: false },
	sessionController: { required: false },
	sessionQuery: { required: false },
	workspaceController: { required: false },
	// 只传 cwd 建的会话核心不会挂进工作区，电脑端侧边栏按工作区分组渲染，
	// 于是平板建的会话在电脑上"看不见"。`server.js` 用这个注册表把会话补
	// 挂到对应分组（见 `attachToWorkspaceByCwd`）。可选：老核心没有时只跳过。
	workspaceRegistry: { required: false },
	userQuestions: { required: false },
	connection: { required: false },
	// 可选：核心的 workspace-files 服务。注册得晚一点时不该让插件起来失败，
	// 真缺了由 /file 端点自己回 unsupported。
	workspaceFiles: { required: false },
	// 手机端要接管 `workspaceFileScope` 这个 lookup，否则远程会话的文件预览
	// 在网关解析阶段就被判成「查无此人」。`mobile.js` 的 `wrapWorkspaceFiles`
	// 要用到 `ctx.typert.lookups`，所以必须在这里声明——Cordis 在未声明的
	// 服务上取值会直接抛 `cannot get property "typert" without inject`。
	typert: { required: false },
	// 轮询要给手机端报"谁在跑"（侧边栏转圈）。这个状态只有 agent 服务知道：
	// 核心自己也是用 `agents.get(id)?.status === 'running'` 判的。
	// Cordis 的属性代理在未声明的服务上会**直接抛**
	// `cannot get property "agents" without inject`——连 `ctx?.agents` 都挡不住，
	// 所以必须在 inject 里声明，否则整个 poll 端点 500。
	agents: { required: false }
};

/**
 * 本进程是不是跑在 Android 上。
 *
 * **不能只看 `process.platform`**：安卓上的 Node 是跑在 App 沙箱里的 Linux
 * 二进制，这里返回的是 `'linux'`，跟桌面机一模一样。只看平台的话，手机端会被
 * 判成电脑端——起来就建隧道、生成配对码，方向完全反了。
 *
 * 也不能看 `/system/build.prop`：Android 10+ 对应用进程直接 DENIED。
 *
 * 可靠的办法是看路径：安卓上 HOME / PREFIX / execPath 必然落在
 * `/data/data/<包名>` 或 `/data/user/0/<包名>` 下面，桌面机不会。
 *
 * **HarmonyOS（本插件在平板上的实际运行环境）要单独认。** 实测
 * （`home/runtime-facts.json`）它的 Node 报 `platform: 'openharmony'`，
 * 而沙箱里的进程看到的是普通 Linux：`process.platform === 'linux'`，
 * `ANDROID_ROOT` / `ANDROID_DATA` 都没有，`/system/build.prop` 也不存在。
 * 唯一稳定的特征是 HOME 落在应用沙箱 `/data/storage/el2/base/haps/` 下——
 * 那是鸿蒙给每个 HAP 分配的私有目录，桌面 Linux 上不会出现。
 *
 * @returns {boolean} 是否为 Android 或同类移动设备。
 */
function looksLikeAndroid() {
	if (process.platform === 'android') return true;
	// Android 上一定有这两个环境变量，和 HOME 长什么样无关。
	if (process.env.ANDROID_ROOT !== undefined || process.env.ANDROID_DATA !== undefined) return true;
	// 鸿蒙：platform 可能是 'openharmony'，也可能（沙箱内）是 'linux'。
	if (process.platform === 'openharmony' || process.platform === 'ohos') return true;
	const marks = [process.env.HOME, process.env.PREFIX, process.env.TMPDIR, process.execPath, process.cwd()];
	const byPath = marks.some((value) => {
		if (typeof value !== 'string' || value === '') return false;
		return value.startsWith('/data/data/')
			|| value.startsWith('/data/user/')
			|| value.includes('com.termux')
			// 鸿蒙 HAP 沙箱：/data/storage/el2/base/haps/<bundle>/…
			|| value.startsWith('/data/storage/el2/base/haps/');
	});
	if (byPath) return true;
	// 兜底：Android 一定有这个文件，桌面 Linux 没有。
	try {
		return existsSync('/system/build.prop');
	} catch {
		return false;
	}
}

/**
 * 判定本进程的角色。
 *
 * 显式配置永远优先——自动化测试和"电脑上模拟手机"都需要这个逃生口。
 *
 * @param {{role?: string}} [config] 插件配置。
 * @returns {'desktop' | 'mobile'} 角色。
 */
export function detectRole(config) {
	const explicit = config?.role;
	if (explicit === 'desktop' || explicit === 'mobile') return explicit;
	return looksLikeAndroid() ? 'mobile' : 'desktop';
}

/**
 * 插件入口。
 *
 * @param {any} ctx cordis 上下文。
 * @param {any} [config] 插件配置。
 */
export function apply(ctx, config = {}) {
	// 先合并配置文件再判角色：`role` 写在 `~/.dsh/dsh-tether-relay/config.json` 里必须算数，
	// 否则手机端会按平台推断成 desktop，起隧道、生成配对码，与用户意图完全相反。
	const merged = loadConfig(config);
	const role = detectRole(merged);
	// 设置页上要显示版本号：让人一眼看出装的是哪一版，省得"升级了没生效"互相猜。
	try {
		const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
		setStatus({ version: String(pkg.version ?? '0.0.0') });
	} catch {
		// 读不到就保持默认值，不影响任何主链路。
	}
	// 同步接线：`inject` / `effect` 必须在 apply 返回前注册好，
	// 否则插件被快速卸载时这些注册会漏接，表现为"装上了但没有任何反应"。
	// 提问队列：电脑推来的问题先落在这儿，等手机上的浮层来取。
	// desktop 侧不用它，但同一个入口传下去，免得两套接线。
	const askQueue = createAskQueue();
	startRuntime(ctx, merged, role, askQueue).catch((error) => {
		// 启动失败必须写进插件自己的日志：只交给 logger 的话，用户在设置页和
		// wire.log 里都看不到，只会觉得"装上了但没反应"。
		wireLog(`[boot] 启动失败: ${error?.stack ?? error?.message ?? error}`);
		ctx.logger?.warn?.(`[dsh-tether-relay] 启动失败: ${error?.message ?? error}`);
	});

	// 设置页要的数据接口。
	//
	// `webServer` 是可选依赖：缺席时插件照常工作，只是页面上看不到状态——
	// 这也是为什么状态查询失败不能影响主链路。
	ctx.inject(['webServer'], (scoped) => {
		// 没有 webServer 就没有设置页可挂，主链路照常工作。
		if (scoped.webServer === undefined) return;
		scoped.effect(
			() =>
				scoped.webServer.register({
					kind: 'prefix',
					path: ADMIN_PREFIX,
					handler: createAdminHandler(askQueue)
				}),
			'dsh-tether-relay: 设置页接口'
		);
	});
}
