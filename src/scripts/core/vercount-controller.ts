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

import { createVercount } from "@vercount/core";

/** 统计数值键与页面元素 id 后缀一致（vercount_value_page_pv 等） */
type StatKey = "page_pv" | "site_pv" | "site_uv";

interface VercountState {
	counter: ReturnType<typeof createVercount> | null;
	bound: boolean;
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
 * 把当前快照填充到页面所有对应统计元素。
 * 同时兼容官方 id 写法（#vercount_value_*）与 data-vercount 属性写法。
 * data 全为 0 说明接口尚未成功返回（默认值），保持 "--" 占位不动。
 */
function applySnapshot(counter: NonNullable<VercountState["counter"]>) {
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
		const targets = document.querySelectorAll(
			`#vercount_value_${key}, [data-vercount="${key}"]`,
		);
		for (const el of targets) {
			el.textContent = String(value);
			el.classList.add("vercount-loaded");
		}
	}
}

/** 页面就绪（首次加载、Swup 切页、前进后退）后上报当前路径 */
function onPageReady(state: VercountState) {
	if (!state.counter) {
		return;
	}
	// 上报新路径触发计数；同一 pathname 重复上报不会重复计数（core 内置去重）
	void state.counter.visit(currentPath()).catch(() => {
		/* 静默：广告拦截 / 网络失败时保持占位 */
	});
	// 立即用缓存快照填充新页面的占位节点（前进/后退时无感知刷新）
	applySnapshot(state.counter);
}

/** 初始化入口（模块脚本执行时调用一次） */
export function initVercountController() {
	const state: VercountState =
		window.__mizukiVercount ?? { counter: null, bound: false };
	window.__mizukiVercount = state;

	if (!state.counter) {
		try {
			state.counter = createVercount({
				// 拦截插件导致接口失败时不抛错、不上报，占位 "--" 自然保留
				onError: () => undefined,
			});
			state.counter.subscribe(() => applySnapshot(state.counter!));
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
