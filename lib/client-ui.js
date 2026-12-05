// dsh-tether-relay — 远程配对设置页（browser half）
//
// 由 dsh-client-modules 作为 /plugins/dsh-tether-relay/client.js 加载，走 vendored cordis
// Loader 的 lazy-CJS 模块表（window.__ModuleLoader__.load）。
//
// 与 host 半只通过同源 fetch 通信：
//   GET  /dsh-tether-relay-admin/state     当前状态
//   POST /dsh-tether-relay-admin/pair      { pairCode } 手机端提交配对码（保存后立即重连）
//   POST /dsh-tether-relay-admin/refresh   电脑端重新生成配对码
//
// 设计取向：**一屏看完全部状态**，不需要用户去翻日志。
//   · 电脑端：配对码大字 + 倒计时 + 隧道地址 + 手机是否在线
//   · 手机端：一个输入框填 6 位码，连不上时直接显示原因
window.__ModuleLoader__.load({
	id: 'dsh-tether-relay',
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
		var React = require('react');
		var h = React.createElement;

		var BASE = '/dsh-tether-relay-admin';
		var POLL_MS = 2000;

		/**
		 * 取一次状态。
		 * @returns {Promise<any>} 状态对象；失败时带 error。
		 */
		function fetchState() {
			return fetch(BASE + '/state', { headers: { accept: 'application/json' } })
				.then(function (r) { return r.json(); })
				.catch(function (error) { return { ok: false, error: String(error && error.message || error) }; });
		}

		/**
		 * 发一个 POST。
		 * @param {string} path 路径。
		 * @param {any} body 请求体。
		 * @returns {Promise<any>} 响应对象。
		 */
		function post(path, body) {
			return fetch(BASE + path, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body || {})
			})
				.then(function (r) { return r.json(); })
				.catch(function (error) { return { ok: false, message: String(error && error.message || error) }; });
		}


		// ---------- 提问浮层（手机端）----------
		//
		// DSH 自带的提问卡片绑在会话上，而手机端不持有会话，所以那条路走不通
		// （`answerQuestion` 里 `sessions.scopeOf(owner)` 拿不到就直接 next）。
		// 这里用自绘浮层展示：轮询队列，有问题就盖一层，答完回传。
		var ASK_POLL_MS = 1500;

		/**
		 * 把一条提问渲染成浮层。
		 * @param {any} ask 提问。
		 * @param {HTMLElement} host 容器。
		 * @param {Function} onAnswer 提交答案。
		 * @returns {void}
		 */
		function renderAsk(ask, host, onAnswer) {
			host.innerHTML = '';

			var mask = document.createElement('div');
			mask.className = 'dw-ask-mask';

			var card = document.createElement('div');
			card.className = 'dw-ask-card';

			// 顶部小横条：手机上这个形状一眼就是"可以往下推走"的面板
			var grip = document.createElement('div');
			grip.className = 'dw-ask-grip';
			card.appendChild(grip);

			// 顶部：类型 + 来源。手机上看不到电脑的标签页，来源是唯一的线索。
			var head = document.createElement('div');
			head.className = 'dw-ask-head';
			var badge = document.createElement('span');
			badge.className = 'dw-ask-badge';
			badge.textContent = ask.kind === 'approval' ? '权限申请' : '选择';
			head.appendChild(badge);
			// 题数。内容长的时候要滚动才看得到后面的题，先告诉用户一共有几道，
			// 免得他只答了第一道就以为完事了。
			var total = Array.isArray(ask.questions) ? ask.questions.length : 0;
			if (total > 1) {
				var count = document.createElement('span');
				count.className = 'dw-ask-count';
				count.textContent = '共 ' + total + ' 题';
				head.appendChild(count);
			}
			var src = ask.source && (ask.source.title || ask.source.sessionId);
			if (src) {
				var from = document.createElement('span');
				from.className = 'dw-ask-from';
				from.textContent = '来自 ' + src;
				from.title = ask.source.sessionId || '';
				head.appendChild(from);
			}
			card.appendChild(head);

			var body = document.createElement('div');
			body.className = 'dw-ask-body';
			card.appendChild(body);

			var actions = document.createElement('div');
			actions.className = 'dw-ask-actions';
			card.appendChild(actions);

			if (ask.kind === 'approval') {
				renderApproval(ask, body, actions, onAnswer);
			} else {
				renderQuestions(ask, body, actions, onAnswer);
			}

			mask.appendChild(card);
			host.appendChild(mask);
		}

		/**
		 * 审批形态：工具名 + 理由，两个按钮。
		 * @param {any} ask 审批。
		 * @param {HTMLElement} body 正文容器。
		 * @param {HTMLElement} actions 按钮容器。
		 * @param {Function} onAnswer 提交。
		 * @returns {void}
		 */
		function renderApproval(ask, body, actions, onAnswer) {
			var tool = document.createElement('div');
			tool.className = 'dw-ask-tool';
			tool.textContent = ask.toolName || '未知工具';
			body.appendChild(tool);

			if (ask.reason) {
				var why = document.createElement('div');
				why.className = 'dw-ask-reason';
				why.textContent = ask.reason;
				body.appendChild(why);
			}

			var note = document.createElement('div');
			note.className = 'dw-ask-note';
			note.textContent = '允许只会生效这一次。';
			body.appendChild(note);

			var allow = document.createElement('button');
			allow.className = 'dw-btn dw-btn-primary';
			allow.textContent = '允许一次';
			allow.addEventListener('click', function () {
				onAnswer(ask.id, { outcome: 'allowed-once' });
				document.querySelectorAll('.dw-ask-mask').forEach(function (n) { n.remove(); });
			});
			actions.appendChild(allow);

			var deny = document.createElement('button');
			deny.className = 'dw-btn';
			deny.textContent = '拒绝';
			deny.addEventListener('click', function () {
				onAnswer(ask.id, { outcome: 'rejected' });
				document.querySelectorAll('.dw-ask-mask').forEach(function (n) { n.remove(); });
			});
			actions.appendChild(deny);
		}

		/**
		 * 提问形态：选项 + 「其他」输入。
		 *
		 * 「其他」不是额外功能——DSh 的答案项本来就有 `custom`，很多问题只有
		 * 选不到合适答案时才能推进，所以每道题都留一个自由输入。
		 *
		 * @param {any} ask 提问。
		 * @param {HTMLElement} body 正文容器。
		 * @param {HTMLElement} actions 按钮容器。
		 * @param {Function} onAnswer 提交。
		 * @returns {void}
		 */
		/**
		 * 切换一个选项的选中态（含勾选标记）。
		 * @param {HTMLElement} btn 选项按钮。
		 * @param {boolean} on 是否选中。
		 * @returns {void}
		 */
		function setOn(btn, on) {
			btn.classList.toggle('dw-ask-opt-on', on);
			var label = btn.getAttribute('data-label') || '';
			btn.textContent = (on ? '\u2713 ' : '') + label;
		}

		function renderQuestions(ask, body, actions, onAnswer) {
			/** @type {Object<string, {selected: string[], custom: string}>} */
			var picked = {};

			var questions = ask.questions || [];
			questions.forEach(function (q) {
				picked[q.id] = { selected: [], custom: '' };

				var block = document.createElement('div');
				block.className = 'dw-ask-block';

				if (q.header) {
					var hd = document.createElement('div');
					hd.className = 'dw-ask-qhead';
					hd.textContent = q.header;
					block.appendChild(hd);
				}
				var text = document.createElement('div');
				text.className = 'dw-ask-q';
				text.textContent = q.question || '';
				block.appendChild(text);
				if (q.detail) {
					var detail = document.createElement('div');
					detail.className = 'dw-ask-note';
					detail.textContent = q.detail;
					block.appendChild(detail);
				}

				var opts = q.options || [];
				opts.forEach(function (opt) {
					var btn = document.createElement('button');
					btn.type = 'button';
					btn.className = 'dw-ask-opt';
					btn.setAttribute('data-label', opt.label || '');
					btn.textContent = opt.label || '';
					if (opt.description) btn.title = opt.description;
					btn.addEventListener('click', function () {
						var state = picked[q.id];
						var label = opt.label || '';
						if (q.multiSelect) {
							var at = state.selected.indexOf(label);
							if (at >= 0) { state.selected.splice(at, 1); setOn(btn, false); }
							else { state.selected.push(label); setOn(btn, true); }
						} else {
							state.selected = [label];
							Array.prototype.forEach.call(block.querySelectorAll('.dw-ask-opt'), function (b) {
								setOn(b, b === btn);
							});
						}
						if (customInput) customInput.value = '';
					});
					block.appendChild(btn);
				});

				// 「其他」：和选项并列的一个自由输入框。
				var otherRow = document.createElement('div');
				otherRow.className = 'dw-ask-other';
				var otherLabel = document.createElement('span');
				otherLabel.className = 'dw-ask-note';
				otherLabel.textContent = opts.length > 0 ? '其他：' : '回答：';
				otherRow.appendChild(otherLabel);
				var customInput = document.createElement('input');
				customInput.type = 'text';
				customInput.className = 'dw-ask-input';
				customInput.placeholder = opts.length > 0 ? '不在上面就写这里' : '输入回答';
				customInput.addEventListener('input', function () {
					var state = picked[q.id];
					state.custom = customInput.value;
					if (customInput.value !== '' && !q.multiSelect) {
						state.selected = [];
						Array.prototype.forEach.call(block.querySelectorAll('.dw-ask-opt'), function (b) {
							setOn(b, false);
						});
					}
				});
				otherRow.appendChild(customInput);
				block.appendChild(otherRow);

				body.appendChild(block);
			});

			var send = document.createElement('button');
			send.className = 'dw-btn dw-btn-primary';
			send.textContent = '提交';
			// "跳过"给不想答的人一条立刻脱身的出路：
			// 不发答案而是声明放弃，电脑端马上交回本机前端，不必干等 60 秒。
			var skip = document.createElement('button');
			skip.className = 'dw-btn';
			skip.textContent = '跳过';
			// 和 DSH 原生 Skip 完全一致：每道题回一个空选择，模型据此跳过本题继续干活。
			//
			// 这里绝不能"交回电脑端"——用户在手机上远程操作，电脑本来就不在身边，
			// 交回去等于让模型干等着，远程操控就断了。
			skip.addEventListener('click', function () {
				var answers = questions.map(function (q) {
					return { id: q.id, selected: [] };
				});
				onAnswer(ask.id, { answers: answers });
				document.querySelectorAll('.dw-ask-mask').forEach(function (n) { n.remove(); });
			});
			actions.appendChild(skip);

			send.addEventListener('click', function () {
				var answers = questions.map(function (q) {
					var state = picked[q.id];
					var item = { id: q.id, selected: state.selected.slice() };
					if (state.custom !== '') item.custom = state.custom;
					return item;
				});
				onAnswer(ask.id, { answers: answers });
				document.querySelectorAll('.dw-ask-mask').forEach(function (n) { n.remove(); });
			});
			actions.appendChild(send);
		}

		/**
		 * 挂上浮层并开始轮询。
		 * @returns {() => void} 卸载函数。
		 */
		function mountAskOverlay() {
			var host = document.createElement('div');
			host.setAttribute('data-dsh-tether-relay-ask', '1');
			document.body.appendChild(host);
			var current = null;

			function onAnswer(askId, payload) {
				current = null;
				fetch(BASE + '/ask-answer', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(Object.assign({ askId: askId }, payload || {}))
				}).catch(function () {});
			}

			/**
			 * 拉一次待决项。
			 *
			 * 用 setTimeout 链而不是 setInterval：手机锁屏或切到后台时，
			 * 浏览器会把定时器压到一分钟一次甚至暂停，回来时 setInterval
			 * 还会把积压的几次一口气补上。自排链没有这个问题。
			 */
			var stopped = false;
			var timer = null;
			function pump() {
				if (stopped) return;
				fetch(BASE + '/pending', { headers: { accept: 'application/json' } })
					.then(function (r) { return r.json(); })
					.then(function (data) {
						var ask = data && Array.isArray(data.asks) ? data.asks[0] : null;
						if (!ask) {
							if (current !== null) { current = null; host.innerHTML = ''; }
							return;
						}
						if (current !== null && current.id === ask.id) return;
						current = ask;
						renderAsk(ask, host, onAnswer);
					})
					.catch(function () {})
					.then(function () {
						if (stopped) return;
						timer = setTimeout(pump, ASK_POLL_MS);
					});
			}

			/**
			 * 页面重新可见时立刻拉一次。
			 *
			 * 用户锁屏期间电脑端可能已经提过问，等他解锁回来，靠下一轮定时器
			 * 还要再等一个周期才看得到。这里直接戳一下，卡片立刻出现。
			 */
			function onVisible() {
				if (document.visibilityState !== 'visible') return;
				if (stopped) return;
				clearTimeout(timer);
				pump();
			}

			pump();
			document.addEventListener('visibilitychange', onVisible);
			window.addEventListener('pageshow', onVisible);

			return function () {
				stopped = true;
				clearTimeout(timer);
				document.removeEventListener('visibilitychange', onVisible);
				window.removeEventListener('pageshow', onVisible);
				host.remove();
			};
		}

		function copy(text) {
			if (navigator.clipboard && navigator.clipboard.writeText) {
				navigator.clipboard.writeText(text).catch(function () {});
			}
		}

		// ---------- 样式（全部走主题 token，亮/暗通用）----------
		var CSS =
			'.dw-page{display:flex;flex-direction:column;gap:14px;padding:4px 2px 28px;max-width:720px;width:100%;box-sizing:border-box}' +
			'.dw-page *{box-sizing:border-box}' +
			'.dw-card{border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));border-radius:13px;padding:14px 16px;background:var(--dsw-alias-bg-layer-1,transparent)}' +
			'.dw-label{font-size:10.5px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--dsw-alias-label-secondary,inherit);opacity:.85}' +
			'.dw-code{font-size:34px;line-height:1.15;font-weight:700;letter-spacing:.16em;font-variant-numeric:tabular-nums;margin-top:6px;color:var(--dsw-alias-label-primary,inherit)}' +
			'.dw-hint{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,inherit);margin-top:6px;overflow-wrap:anywhere}' +
			'.dw-ask-mask{position:fixed;top:0;right:0;bottom:0;left:0;z-index:9999;display:flex;align-items:flex-end;justify-content:center;padding:12px 12px calc(12px + env(safe-area-inset-bottom,0px));background:rgba(0,0,0,.45);animation:dw-fade .14s ease-out}' +
			'@keyframes dw-fade{from{opacity:0}to{opacity:1}}' +
			'@keyframes dw-rise{from{transform:translateY(14px);opacity:0}to{transform:none;opacity:1}}' +
			'.dw-ask-card{width:100%;max-width:440px;max-height:82vh;display:flex;flex-direction:column;box-sizing:border-box;border-radius:18px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#111);box-shadow:0 18px 56px rgba(0,0,0,.34),0 2px 8px rgba(0,0,0,.12);animation:dw-rise .2s cubic-bezier(.22,1,.36,1);overflow:hidden}' +
			'.dw-ask-grip{flex:none;width:38px;height:4px;border-radius:999px;background:currentColor;opacity:.16;margin:8px auto 2px}' +
			'.dw-ask-head{display:flex;align-items:center;gap:8px;padding:6px 18px 12px;flex-wrap:wrap}' +
			'.dw-ask-badge{flex:none;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:var(--dsw-alias-brand-primary,#4d6bfe);color:#fff}' +
			'.dw-ask-count{flex:none;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:500;background:rgba(127,127,127,.12);opacity:.75}' +
			'.dw-ask-from{font-size:12px;opacity:.62;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}' +
			'.dw-ask-body{padding:0 18px;overflow-y:auto;flex:1 1 auto;-webkit-overflow-scrolling:touch}' +
			'.dw-ask-actions{display:flex;gap:10px;justify-content:flex-end;padding:12px 18px 16px;flex:none;border-top:1px solid rgba(127,127,127,.12);margin-top:4px}' +
			'.dw-ask-mask .dw-ask-actions .dw-btn{min-height:38px;flex:none;width:auto;padding:0 18px;font-size:13.5px;font-weight:500;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));background:transparent;color:inherit;cursor:pointer;-webkit-tap-highlight-color:transparent}' +
			'.dw-ask-mask .dw-ask-actions .dw-btn-primary{border-color:transparent;background:var(--dsw-alias-brand-primary,#4d6bfe);color:#fff}' +
			'.dw-ask-mask .dw-ask-actions .dw-btn:active{transform:scale(.98)}' +
			'.dw-ask-block{margin-bottom:14px}' +
			'.dw-ask-qhead{font-size:11px;opacity:.6;margin-bottom:4px}' +
			'.dw-ask-q{font-size:14.5px;line-height:1.5;margin-bottom:8px}' +
			'.dw-ask-note{font-size:11.5px;line-height:1.5;opacity:.6;margin:4px 0}' +
			'.dw-ask-tool{font-family:var(--dsw-font-mono,monospace);font-size:13px;padding:8px 10px;border-radius:8px;background:rgba(127,127,127,.12);margin-bottom:8px;overflow-wrap:anywhere}' +
			'.dw-ask-reason{font-size:13px;line-height:1.55;margin-bottom:6px}' +
			'.dw-ask-opt{display:block;width:100%;text-align:left;box-sizing:border-box;margin:7px 0;padding:12px 14px;font-size:14px;line-height:1.4;border-radius:11px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));background:transparent;color:inherit;cursor:pointer;transition:border-color .14s,box-shadow .14s,background .14s;-webkit-tap-highlight-color:transparent}' +
			'.dw-ask-opt:active{transform:scale(.99)}' +
			'.dw-ask-opt-on{border-color:var(--dsw-alias-brand-primary,#4d6bfe);background:rgba(77,107,254,.07);box-shadow:inset 0 0 0 1px var(--dsw-alias-brand-primary,#4d6bfe);font-weight:500}' +
			'.dw-ask-other{display:flex;align-items:center;gap:8px;margin-top:8px}' +
			'.dw-ask-input{flex:1 1 auto;min-width:0;box-sizing:border-box;padding:9px 11px;font-size:13.5px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));background:transparent;color:inherit;outline:none}' +
			'.dw-ask-input:focus{border-color:var(--dsw-alias-brand-primary,#4d6bfe)}' +
			'.dw-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:10px}' +
			'.dw-dot{width:8px;height:8px;border-radius:50%;flex:none}' +
			'.dw-btn{appearance:none;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.3));background:transparent;color:inherit;font:inherit;font-size:12.5px;padding:6px 13px;border-radius:8px;cursor:pointer}' +
			'.dw-btn:hover{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12))}' +
			'.dw-btn:disabled{opacity:.45;cursor:default}' +
			'.dw-btn-primary{background:var(--dsw-alias-brand-primary,#3b6cf6);border-color:transparent;color:#fff}' +
			// 不再 uppercase：这个框现在也能粘贴局域网直连串，强制大写会把地址弄坏。
			// 字距也收窄了——原来 .2em 在窄屏上会把 6 位码顶出框外。
			'.dw-input{font:inherit;font-size:17px;letter-spacing:.04em;width:100%;min-width:0;padding:11px 13px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.3));background:transparent;color:inherit;outline:none}' +
			'.dw-input:focus{border-color:var(--dsw-alias-brand-primary,#3b6cf6)}' +
			'.dw-err{font-size:12px;line-height:1.5;color:#d33;margin-top:8px;overflow-wrap:anywhere}' +
			'.dw-ok{font-size:12px;line-height:1.5;color:#189f5b;margin-top:8px}' +
			'.dw-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;overflow-wrap:anywhere}' +
			'.dw-tap{font-size:11.5px;color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;text-decoration:underline;text-underline-offset:2px}';

		/**
		 * 设置页主体。
		 * @returns {any} React 节点。
		 */
		function WireSettings() {
			var state = React.useState(null);
			var st = state[0], setSt = state[1];
			var input = React.useState('');
			var code = input[0], setCode = input[1];
			// 令牌单独一个输入框：它和配对码是两种东西，混在一个框里
			// 用户会不知道该粘哪个。令牌填一次，地址以后自动发现。
			var tokenInput = React.useState('');
			var token = tokenInput[0], setToken = tokenInput[1];
			var busy = React.useState('');
			var busyKind = busy[0], setBusy = busy[1];
			var notice = React.useState('');
			var msg = notice[0], setMsg = notice[1];

			React.useEffect(function () {
				var alive = true;
				var tick = function () {
					fetchState().then(function (next) { if (alive) setSt(next); });
				};
				tick();
				var timer = setInterval(tick, POLL_MS);
				return function () { alive = false; clearInterval(timer); };
			}, []);

			if (st === null) {
				return h('div', { className: 'dw-page' },
					h('div', { className: 'dw-card' }, h('div', { className: 'dw-hint' }, '正在读取状态…')));
			}

			var isDesktop = st.role === 'desktop';
			var connected = isDesktop ? st.phoneOnline === true : st.connected === true;

			var statusText;
			if (isDesktop) statusText = st.phoneOnline ? '手机已连接' : '手机未连接';
			else if (st.connected) statusText = '已连上电脑';
			else statusText = '尚未连上电脑';

			var dotColor = connected ? '#189f5b' : (st.error ? '#d33' : 'var(--dsw-alias-label-secondary,#999)');

			/**
			 * 电脑端：重新生成配对码。
			 * @returns {Promise<void>} 完成。
			 */
			var onRefresh = function () {
				setBusy('refresh');
				setMsg('');
				post('/refresh', {}).then(function (r) {
					setBusy('');
					if (r && r.ok) setSt(r);
					else setMsg((r && r.message) || '生成失败');
				});
			};

			/**
			 * 手动纠正角色。
			 *
			 * 正常情况下按平台自动判断就够了，但真机上万一没认出来（比如某个
			 * 安卓发行版路径不像 Termux），用户会看到"这个设置页只有配对码、
			 * 没有输入框"，完全不知道该怎么办。给他一个能自救的开关。
			 * @returns {Promise<void>} 完成。
			 */
			/**
			 * 重新跑一遍逐项检查。
			 * @returns {void}
			 */
			var onDiagnose = function () {
				setBusy('diag');
				post('/diagnose', {}).then(function () {
					setBusy('');
				});
			};

			var onSwitchRole = function () {
				var next = isDesktop ? 'mobile' : 'desktop';
				setBusy('role');
				post('/role', { role: next }).then(function (r) {
					setBusy('');
					setMsg((r && r.message) || '已保存，重启 DSH 后生效');
				});
			};

			/**
			 * 电脑端：下载 cloudflared。
			 * @returns {Promise<void>} 完成。
			 */
			var onDownloadCloudflared = function () {
				setBusy('cloudflared');
				setMsg('');
				post('/cloudflared', {}).then(function (r) {
					setBusy('');
					if (r && r.ok) setMsg('cloudflared 装好了，正在建隧道…');
					else setMsg((r && r.message) || '下载失败');
					if (r) setSt(r);
				});
			};

			/**
			 * 手机端：提交配对码。
			 * @returns {Promise<void>} 完成。
			 */
			var onPair = function () {
				setBusy('pair');
				setMsg('');
				post('/pair', { pairCode: code }).then(function (r) {
					setBusy('');
					if (r && r.ok && r.connected) {
						setSt(r);
						// 连上之后把输入框清掉：那行长地址在窄屏上只能显示半截，
						// 留着会让人以为没填完整。电脑地址在下面「连接信息」里能看到。
						setCode('');
						setMsg('已连上电脑');
					} else if (r && r.ok) {
						setSt(r);
						setMsg((r && r.message) || '配对码已保存，但还没连上，确认电脑端是否在线');
					} else {
						setMsg((r && r.message) || '配对失败');
					}
				});
			};

			/**
			 * 手机端：提交电脑令牌。
			 *
			 * 地址不在这里填：保存后由消息板自动发现，隧道换域名也不用再动。
			 * @returns {void}
			 */
			var onToken = function () {
				setBusy('token');
				setMsg('');
				post('/token', { token: token }).then(function (r) {
					setBusy('');
					if (r && r.ok && r.connected) {
						setSt(r);
						setToken('');
						setMsg('已连上电脑');
					} else if (r && r.ok) {
						setSt(r);
						setMsg((r && r.message) || '令牌已保存，但还没连上：确认电脑开着、隧道已建立');
					} else {
						setMsg((r && r.message) || '令牌没保存成功');
					}
				});
			};

			// 用户看完成功/失败之后，下一个念头永远是「所以我现在该做什么」。			// 下面的信息卡片很全，但全是技术名词（隧道地址、中转服务、局域网网卡…），
			// 不该让他自己从里面挑。这里直接给结论。
			var nextStep = null;
			if (isDesktop) {
				if (st.phoneOnline === true) {
					nextStep = null;
				} else if (st.pairCode) {
					nextStep = '下一步：手机打开 DSH → 设置 → 远程配对，输入上面的配对码。';
				} else if (st.cloudflared && st.cloudflared.found === false) {
					nextStep = '下一步：点下面的「下载 cloudflared」；不想装的话，把局域网直连串复制到手机端也行。';
				} else if (st.tunnelUrl) {
					nextStep = '下一步：点「重新生成配对码」，然后在手机端输入它。';
				} else if (st.lanUrl) {
					nextStep = '下一步：公网隧道还没就绪。手机和电脑在同一 WiFi 时，复制上面的局域网直连串到手机端就能用。';
				}
			} else if (st.connected !== true) {
				if (st.desktopOrigin) {
					// 已经配对过了，只是这一刻连不上。让他重新配对是错的。
					nextStep = '已经配对过，正在自动重连。电脑开机后会自动连上，不用你操作。';
				} else if (code.length === 0) {
					nextStep = '下一步：在电脑端设置页拿到配对码，填到上面。';
				}
			}

			var children = [];

			// ── 状态条 ──
			children.push(
				h('div', { className: 'dw-card', key: 'status' },
					h('div', { className: 'dw-row', style: { marginTop: 0 } },
						h('span', { className: 'dw-dot', style: { background: dotColor } }),
						h('span', { style: { fontSize: 13.5, fontWeight: 600 } }, statusText),
						h('span', { className: 'dw-hint', style: { marginTop: 0, marginLeft: 'auto' } }, 'v' + st.version)
					),
					st.error ? h('div', { className: 'dw-err' }, st.error) : null,
					msg ? h('div', { className: 'dw-ok' }, msg) : null,
					nextStep
						? h('div', { className: 'dw-hint', style: { marginTop: 8, fontWeight: 600 } }, nextStep)
						: null
				)
			);

			// ── 逐项检查（只在隧道起不来时出现）──
			if (isDesktop && st.diagnosis && Array.isArray(st.diagnosis.steps)) {
				var statusColor = { ok: '#189f5b', warn: '#e8590c', bad: '#d33', skip: '#999' };
				var statusText2 = { ok: '正常', warn: '注意', bad: '不通', skip: '跳过' };
				children.push(
					h('div', { className: 'dw-card', key: 'diag' },
						h('div', { className: 'dw-label' }, '逐项检查'),
						h('div', { className: 'dw-hint', style: { marginTop: 4 } }, st.diagnosis.summary),
						h('div', { style: { marginTop: 10 } },
							st.diagnosis.steps.map(function (step) {
								return h('div', { key: step.id, style: { marginBottom: 10 } },
									h('div', { style: { display: 'flex', alignItems: 'center', gap: 7 } },
										h('span', {
											className: 'dw-dot',
											style: { background: statusColor[step.status] || '#999', marginTop: 0 }
										}),
										h('span', { style: { fontSize: 13, fontWeight: 600 } }, step.title),
										h('span', {
											className: 'dw-hint',
											style: { marginTop: 0, marginLeft: 'auto', color: statusColor[step.status] || '#999' }
										}, statusText2[step.status] || step.status)
									),
									h('div', { className: 'dw-hint', style: { marginTop: 3, marginLeft: 15 } }, step.detail),
									step.hint
										? h('div', {
												className: 'dw-hint',
												style: { marginTop: 2, marginLeft: 15, fontWeight: 600, color: 'var(--dsw-alias-label-primary,#222)' }
											}, '→ ' + step.hint)
										: null
								);
							})
						),
						h('button', {
							className: 'dw-btn',
							style: { marginTop: 4 },
							onClick: busyKind === 'diag' ? undefined : onDiagnose
						}, busyKind === 'diag' ? '检查中…' : '重新检查')
					)
				);
			}

			// ── 电脑端：配对码 ──
			if (isDesktop) {
				var codeBlock;
				if (st.pairCode) {
					var secs = st.pairCodeExpiresIn;
					codeBlock = h('div', { key: 'code' },
						h('div', { className: 'dw-label' }, '手机配对码'),
						h('div', {
							className: 'dw-code',
							title: '点击复制',
							style: { cursor: 'pointer' },
							onClick: function () { copy(st.pairCode); setMsg('已复制配对码'); }
						}, st.pairCode),
						h('div', { className: 'dw-hint' },
							secs !== null && secs > 0
								? '在手机端 DSH 的这个设置页里输入它，' + Math.floor(secs / 60) + ' 分 ' + (secs % 60) + ' 秒内有效'
								: '这个码已经过期了，点下面「重新生成」')
					);
				} else {
					codeBlock = h('div', { key: 'code' },
						h('div', { className: 'dw-label' }, '手机配对码'),
						h('div', { className: 'dw-hint', style: { marginTop: 8 } },
							st.phoneOnline === true && st.rendezvous
								? '已经有一台手机连着，不需要配对码。要再连一台，点「重新生成配对码」。'
								: st.rendezvous
								? (st.tunnelUrl
									? '还没有配对码。点「重新生成」，中转会发一个新码。'
									: '配对码要靠公网隧道拿到地址才会出现，而隧道现在没起来'
										+ (st.cloudflared && st.cloudflared.found === false ? '（缺少 cloudflared）' : '')
										+ '。现在请用上面「连接信息」里的局域网直连串，那个不需要隧道。')
								: '还没配置中转地址，手机找不到这台电脑。可以用上面「连接信息」里的局域网直连串。')
					);
				}
				// ── 电脑端：连接信息 ──
				// 放在最前面：局域网直连不依赖隧道，隧道使不上劲时只有它还能用，
				// 不该让用户滚到最后才发现。
				children.push(
					h('div', { className: 'dw-card', key: 'addr' },
						h('div', { className: 'dw-label' }, '连接信息'),
						h('div', {
							className: 'dw-hint',
							style: { marginTop: 8, color: st.lanUrl ? '#189f5b' : '#d33' }
						},
							h('span', null, '局域网地址：'),
							h('span', { className: 'dw-mono' }, st.lanUrl || '（没找到可用网卡）')
						),
						st.lanLink
							? h('div', { key: 'lanlink' },
								h('div', { className: 'dw-hint' },
									'不用 cloudflared、也不用公网：手机和电脑连同一个 WiFi 时，' +
									'点下面这行复制，粘贴到手机端输入框里，直接就能连上。'
								),
								h('div', {
									className: 'dw-mono',
									title: '点击复制',
									style: { cursor: 'pointer', wordBreak: 'break-all', fontSize: 11 },
									onClick: function () { copy(st.lanLink); setMsg('已复制局域网直连串'); }
								}, st.lanLink)
							)
							: null,
						h('div', { className: 'dw-hint' },
							h('span', null, '隧道地址：'),
							h('span', { className: 'dw-mono' }, st.tunnelUrl || '（还没建立）')
						),
						h('div', { className: 'dw-hint' },
							h('span', null, '中转服务：'),
							h('span', { className: 'dw-mono' }, st.rendezvous || '（未配置）')
						),
						h('div', { className: 'dw-hint' },
							h('span', null, '本机端口：'),
							h('span', { className: 'dw-mono' }, st.localOrigin || '（未监听）')
						)
					)
				);
				children.push(
					h('div', { className: 'dw-card', key: 'pair' },
						codeBlock,
						h('div', { className: 'dw-row' },
							h('button', {
								className: 'dw-btn',
								disabled: busyKind === 'refresh',
								onClick: onRefresh
							}, busyKind === 'refresh' ? '生成中…' : '重新生成配对码')
						)
					)
				);

				// ── 电脑端：cloudflared ──
				// 公网隧道全靠这个外部程序。缺了它，用户看到的只是「隧道地址（还没建立）」，
				// 完全不知道自己缺什么、该干什么，所以这里明说，并给一个能点的下载入口。
				var cf = st.cloudflared;
				var dl = st.cloudflaredDownload || { phase: 'idle', received: 0, total: 0, message: null };
				var cfChildren = [];
				if (cf === null || cf === undefined) {
					cfChildren.push(h('div', { className: 'dw-hint' }, '正在检测…'));
				} else if (cf.found === true) {
					cfChildren.push(h('div', { className: 'dw-hint', style: { color: '#189f5b' } },
						'已找到：' + (cf.version || '版本未知') +
						(cf.source === 'managed' ? '（插件下载的）' : cf.source === 'configured' ? '（配置指定）' : '（系统 PATH）')
					));
					if (cf.path) {
						cfChildren.push(h('div', { className: 'dw-hint' },
							h('span', null, '路径：'), h('span', { className: 'dw-mono' }, cf.path)));
					}
				} else {
					cfChildren.push(
						h('div', { className: 'dw-hint', style: { color: '#d33' } },
							'没找到 cloudflared — 公网隧道需要它，缺了它隧道地址会一直是空的。'),
						h('div', { className: 'dw-hint' },
							'点下面的按钮自动下载；或者先不管它，用上面的局域网直连串（那个不需要它）。')
					);
					if (dl.phase === 'downloading') {
						var pct = dl.total > 0 ? Math.floor((dl.received / dl.total) * 100) : null;
						cfChildren.push(h('div', { className: 'dw-hint' },
							pct === null
								? '下载中… ' + Math.round(dl.received / 1048576) + ' MB'
								: '下载中… ' + pct + '%（' + Math.round(dl.received / 1048576) + ' / ' + Math.round(dl.total / 1048576) + ' MB）'));
					}
					if (dl.phase === 'failed' && dl.message) {
						cfChildren.push(h('div', { className: 'dw-hint', style: { color: '#d33' } },
							'上次下载失败：' + dl.message));
						cfChildren.push(h('div', { className: 'dw-hint' },
							'连不上 GitHub 的话，可以自己下载 cloudflared 放进系统 PATH，' +
							'或者走局域网直连。'));
					}
					cfChildren.push(h('div', { className: 'dw-row' },
						h('button', {
							className: 'dw-btn',
							disabled: busyKind === 'cloudflared' || dl.phase === 'downloading',
							onClick: onDownloadCloudflared
						}, busyKind === 'cloudflared' || dl.phase === 'downloading' ? '下载中…' : '下载 cloudflared')));
				}
				children.push(h('div', { className: 'dw-card', key: 'cf' },
					h('div', { className: 'dw-label' }, 'cloudflared'),
					cfChildren,
					st.tunnelOutput
						? h('div', { className: 'dw-label', style: { marginTop: 12 } }, 'cloudflared 最后说的话')
						: null,
					st.tunnelOutput
						? h('pre', {
								style: {
									margin: '6px 0 0',
									padding: '8px 10px',
									background: 'rgba(127,127,127,.10)',
									borderRadius: 8,
									fontSize: 11.5,
									lineHeight: 1.5,
									whiteSpace: 'pre-wrap',
									wordBreak: 'break-all',
									maxHeight: 180,
									overflow: 'auto',
									fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace'
								}
							}, st.tunnelOutput)
						: null
				));

			} else {
				// ── 手机端：填令牌（推荐）──
				//
				// 放在配对码上面，因为这是现在**唯一能用**的路：中转已下线，
				// 配对码换不出地址。把还能用的放最上面，别让人先撞一次墙。
				children.push(
					h('div', { className: 'dw-card', key: 'token' },
						h('div', { className: 'dw-label' }, '粘贴电脑令牌（填一次就行）'),
						h('div', { style: { marginTop: 9 } },
							h('input', {
								className: 'dw-input',
								value: token,
								placeholder: '电脑上 token.txt 的内容',
								autoComplete: 'off',
								spellCheck: false,
								onChange: function (e) { setToken(String(e.target.value || '').trim()); },
								onKeyDown: function (e) { if (e.key === 'Enter') onToken(); }
							})
						),
						h('div', { className: 'dw-row' },
							h('button', {
								className: 'dw-btn dw-btn-primary',
								disabled: busyKind === 'token' || token.length < 16,
								onClick: onToken
							}, busyKind === 'token' ? '连接中…' : '连接')
						),
						h('div', { className: 'dw-hint' },
							'电脑上这个文件的内容：~/.dsh/dsh-tether-relay/token.txt（Windows 是 %USERPROFILE%\\.dsh\\dsh-tether-relay\\token.txt）。'),
						h('div', { className: 'dw-hint' },
							'只需填这一次。电脑的隧道地址会自动去找，以后换域名也不用你改。')
					)
				);

				// ── 手机端：填配对码 ──
				children.push(
					h('div', { className: 'dw-card', key: 'pair' },
						h('div', { className: 'dw-label' }, '输入配对码，或粘贴电脑端给的局域网直连串'),
						h('div', { style: { marginTop: 9 } },
							h('input', {
								className: 'dw-input',
								value: code,
								placeholder: 'ABC123 或 http://192.168.1.5:12345/?t=…',
								autoComplete: 'off',
								spellCheck: false,
								onChange: function (e) {
									var raw = String(e.target.value || '');
									// 粘贴进来的直连串要原样保留：按配对码的字符集过滤会把
									// 里面的 . / : ? = 全删掉，那就再也连不上了。
									if (/^https?:\/\//i.test(raw) || raw.indexOf('/') !== -1 || raw.indexOf(':') !== -1) {
										setCode(raw.trim());
									} else {
										setCode(raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6));
									}
								},
								onKeyDown: function (e) { if (e.key === 'Enter') onPair(); }
							})
						),
						h('div', { className: 'dw-row' },
							h('button', {
								className: 'dw-btn dw-btn-primary',
								disabled: busyKind === 'pair' || !(code.length === 6 || /^https?:\/\//i.test(code) || /:\d+/.test(code)),
								onClick: onPair
							}, busyKind === 'pair' ? '连接中…' : '连接')
						),
						h('div', { className: 'dw-hint' },
							'电脑端打开 DSH 的这个设置页就能看到配对码。填好后点连接，不用重启。'),
						h('div', { className: 'dw-hint' },
							'公网隧道用不了（比如没装 cloudflared）时，用电脑端「连接信息」里那行局域网直连串：' +
							'复制它粘到上面，手机和电脑连同一个 WiFi 就能直接用。')
					)
				);

				children.push(
					h('div', { className: 'dw-card', key: 'addr' },
						h('div', { className: 'dw-label' }, '连接信息'),
						h('div', { className: 'dw-hint', style: { marginTop: 8 } },
							h('span', null, '电脑地址：'),
							h('span', { className: 'dw-mono' }, st.desktopOrigin || '（还没拿到）')
						),
						h('div', { className: 'dw-hint' },
							h('span', null, '中转服务：'),
							h('span', { className: 'dw-mono' }, st.rendezvous || '（未配置）')
						)
					)
				);
			}

			children.push(
				h('div', { className: 'dw-hint', key: 'role', style: { marginTop: 2 } },
					'当前按' + (isDesktop ? '电脑端' : '手机端') + '运行。',
					h('span', {
						className: 'dw-tap',
						onClick: busyKind === 'role' ? undefined : onSwitchRole
					}, busyKind === 'role' ? '切换中…' : '认错了？点这里换过来（重启 DSH 生效）')
				)
			);

			return h('div', { className: 'dw-page' }, children);
		}

		exports.inject = ['slots'];
		exports.apply = function apply(ctx) {
			var slots = ctx.get('slots');
			if (slots === undefined) return;

			ctx.effect(function () {
				var style = document.createElement('style');
				style.setAttribute('data-dsh-tether-relay', '1');
				style.textContent = CSS;
				document.head.appendChild(style);
				return function () { style.remove(); };
			}, 'dsh-tether-relay: settings styles');

			// 提问浮层：不依赖任何 slot，直接挂在 body 上，
			// 这样无论用户停在哪个页面都能看到电脑端发来的提问。
			ctx.effect(function () { return mountAskOverlay(); }, 'dsh-tether-relay: 提问浮层');

			ctx.effect(function () {
				return slots.inject('settings.section', function () {
					return slots.register(
						{ name: 'settings.section', id: 'dsh-tether-relay', order: 19, label: '远程配对' },
						WireSettings
					);
				});
			}, 'dsh-tether-relay: 远程配对设置页');
		};

		return module.exports;
	}
});
