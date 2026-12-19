/**
 * Vercount 浏览量(PV) / 访客数(UV) 统计控制器（打包模块）
 *
 * 数据源：官方 @vercount/core，与 <script src="https://events.vercount.one/js">
 * 走同一个 Vercount 后端（https://events.vercount.one/api/v2/log），
 * 但 core 提供 visit()/subscribe() 编程接口，可在 Swup 无刷新切页后
 * 重新上报当前路径并刷新数字，避免只有首次整页加载才计数。
 *
 * 关键约束：
 * - 全局单例：监听器只注册一次，counter 复用，杜绝重复上报
 * - 订阅回调会刷新页面中所有统计元素：Swup 换页后新插入的占位节点
 *   也会被下一次快照（或本地缓存）立即填充
 * - 广告拦截 / 接口超时（core 内置 5s 超时）：静默降级为 "--" 占位，
 *   不报错、不破版；占位脉冲动画自带有限次数，JS 完全不可用时也会自然停止
 */

import {
	createVercount,
	extractCounterData,
	CACHE_KEY,
} from "@vercount/core";

/** 统计数值键与页面元素 id 后缀一致（vercount_value_page_pv 等） */
type StatKey = "page_pv" | "site_pv" | "site_uv";

/** 全站累计型指标（单调递增），需要防旧缓存回退 */
type MonotonicKey = "site_pv" | "site_uv";

interface VercountState {
	counter: ReturnType<typeof createVercount> | null;
	bound: boolean;
	/** 已展示过的全站指标最大值，用于抑制旧路径缓存 / 乱序响应回放 */
	best: Record<MonotonicKey, number>;
}

declare global {
	interface Window {
		__mizukiVercount?: VercountState;
	}
}

/** 当前页面路径（去掉结尾斜杠），与评论区 path 口径保持一致 */
function currentPath(): string {
	const p = window.location.pathname;
	return p.endsWith("/") && p.length > 1 ? p.slice(0, -1) : p;
}

/**
 * 从 localStorage 中所有 Vercount 缓存取全站指标的最大值作为初始基准。
 *
 * core 按 `visitorCountData:{origin}{pathname}` 分路径缓存接口响应，
 * 久未访问的路径（如早期访问过的 /guestbook/）缓存的是当时的旧全站值；
 * 取所有路径缓存的最大值，可让刷新直开旧路径时也不闪旧数字。
 */
function seedBestFromCache(): Record<MonotonicKey, number> {
	const best: Record<MonotonicKey, number> = { site_pv: 0, site_uv: 0 };
	try {
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i);
			if (!key || !key.startsWith(CACHE_KEY)) {
				continue;
			}
			const raw = localStorage.getItem(key);
			if (!raw) {
				continue;
			}
			const data = extractCounterData(JSON.parse(raw));
			best.site_pv = Math.max(best.site_pv, data.site_pv || 0);
			best.site_uv = Math.max(best.site_uv, data.site_uv || 0);
		}
	} catch {
		/* localStorage 不可用 / 缓存损坏时静默，best 从 0 起步 */
	}
	return best;
}

/**
 * 把当前快照填充到页面所有对应统计元素。
 * 同时兼容官方 id 写法（#vercount_value_*）与 data-vercount 属性写法。
 * data 全为 0 说明接口尚未成功返回（默认值），保持 "--" 占位不动。
 *
 * 全站累计型指标（site_pv/site_uv）做单调保护：
 * core 的 visit() 会先回放缓存快照再等网络响应，久未访问路径的缓存
 * 是旧全站值，直接回放会让侧边栏数字「闪旧值再跳变」；
 * 严格小于已展示基准的更新一律忽略（相等值重复写入也跳过）。
 */
function applySnapshot(
	state: VercountState,
	counter: NonNullable<VercountState["counter"]>,
) {
	const { data } = counter.getSnapshot();
	const pairs: Array<[StatKey, number]> = [
		["page_pv", data.page_pv],
		["site_pv", data.site_pv],
		["site_uv", data.site_uv],
	];
	for (const [key, value] of pairs) {
		if (!Number.isFinite(value) || value <= 0) {
			continue;
		}
		if (key === "site_pv" || key === "site_uv") {
			if (value < state.best[key]) {
				// 旧路径缓存 / 乱序响应：不得回退覆盖已展示的最新值
				continue;
			}
			state.best[key] = value;
		}
		const text = String(value);
		const targets = document.querySelectorAll(
			`#vercount_value_${key}, [data-vercount="${key}"]`,
		);
		for (const el of targets) {
			if (el.textContent === text) {
				continue;
			}
			el.textContent = text;
			el.classList.add("vercount-loaded");
		}
	}
}

/** 页面就绪（首次加载、Swup 切页、前进后退）后上报当前路径 */
function onPageReady(state: VercountState) {
	const { counter } = state;
	if (!counter) {
		return;
	}
	// 上报新路径触发计数；同一 pathname 重复上报不会重复计数（core 内置去重）
	void counter.visit(currentPath()).catch(() => {
		/* 静默：广告拦截 / 网络失败时保持占位 */
	});
	// 立即用缓存快照填充新页面的占位节点（前进/后退时无感知刷新）
	applySnapshot(state, counter);
}

/** 初始化入口（模块脚本执行时调用一次） */
export function initVercountController() {
	const state: VercountState =
		window.__mizukiVercount ??
		{ counter: null, bound: false, best: seedBestFromCache() };
	window.__mizukiVercount = state;

	if (!state.counter) {
		try {
			state.counter = createVercount({
				// 拦截插件导致接口失败时不抛错、不上报，占位 "--" 自然保留
				onError: () => undefined,
			});
			state.counter.subscribe(() => applySnapshot(state, state.counter!));
		} catch {
			/* 初始化失败则整个功能静默不可用，页面不受影响 */
			return;
		}
	}

	if (state.bound) {
		return;
	}
	state.bound = true;

	// 项目约定的页面就绪事件（Swup page:view 后派发）
	document.addEventListener("mizuki:page:loaded", () => onPageReady(state));
	// 浏览器前进/后退兜底
	window.addEventListener("popstate", () => onPageReady(state));

	if (document.readyState === "loading") {
		document.addEventListener(
			"DOMContentLoaded",
			() => onPageReady(state),
			{ once: true },
		);
	} else {
		onPageReady(state);
	}
}

// 模块被 Layout.astro 直接 import，立即执行初始化（与 skeleton-shimmer 同模式）
initVercountController();
