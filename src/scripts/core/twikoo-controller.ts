/**
 * Twikoo 评论区控制器（打包模块）
 *
 * 之所以不用组件内联脚本：Cloudflare Rocket Loader 会把内联 <script> 改写成
 * `type="<hash>-text/javascript"` 并延迟到 load 之后执行，导致评论区迟迟不初始化
 * （模块脚本不受其影响）。同时打包模块天然只执行一次，便于做全局单例。
 *
 * 关键约束：
 * - 全局单例：监听器只注册一次，Observer 复用，杜绝重复初始化
 * - 切换页面时清空挂载点并重置路径标记，防止评论串台
 * - path 始终取当前 URL，兼容 Swup 前进 / 后退 / 直接打开
 */

/** 评论区全局状态 */
interface TwikooState {
	scriptPromise: Promise<void> | null;
	observer: IntersectionObserver | null;
	initializedPath: string | null;
	bound: boolean;
}

declare global {
	interface Window {
		__mizukiTwikoo?: TwikooState;
		twikoo?: {
			init: (options: Record<string, unknown>) => Promise<void>;
			version?: string;
		};
	}
}

const CONTAINER_ID = "twikoo-container";
const MOUNT_ID = "tcomment";
const SCRIPT_ID = "twikoo-script-loaded";
const SCRIPT_URL = "/assets/js/twikoo.all.min.js";
const ROOT_MARGIN = "200px";

/** 当前页面路径（去掉结尾斜杠），作为评论归属标识 */
function currentPath(): string {
	const p = window.location.pathname;
	return p.endsWith("/") && p.length > 1 ? p.slice(0, -1) : p;
}

/** 从容器读取构建期注入的配置 */
function readConfig(container: HTMLElement): Record<string, unknown> {
	const raw = container.dataset.twikooConfig;
	if (!raw) {
		return {};
	}
	try {
		return JSON.parse(raw) as Record<string, unknown>;
	} catch {
		console.warn("[Twikoo] 配置解析失败，使用默认值");
		return {};
	}
}

/** 释放上一页遗留的观察器，避免内存泄漏 */
function releaseResources(state: TwikooState) {
	state.observer?.disconnect();
	state.observer = null;
}

/** 加载 Twikoo 客户端脚本（同一页面生命周期内只加载一次） */
function loadScript(state: TwikooState): Promise<void> {
	if (state.scriptPromise) {
		return state.scriptPromise;
	}
	if (typeof window.twikoo !== "undefined") {
		state.scriptPromise = Promise.resolve();
		return state.scriptPromise;
	}
	state.scriptPromise = new Promise<void>((resolve, reject) => {
		const existing = document.getElementById(SCRIPT_ID);
		if (existing) {
			existing.addEventListener("load", () => resolve(), { once: true });
			existing.addEventListener(
				"error",
				() => reject(new Error("Twikoo 脚本加载失败")),
				{ once: true },
			);
			return;
		}
		const script = document.createElement("script");
		script.id = SCRIPT_ID;
		script.src = SCRIPT_URL;
		script.async = true;
		script.onload = () => resolve();
		script.onerror = () => reject(new Error("Twikoo 脚本加载失败"));
		document.head.appendChild(script);
	});
	// 失败后允许重试，避免一次网络抖动导致评论区永久不可用
	state.scriptPromise.catch(() => {
		state.scriptPromise = null;
	});
	return state.scriptPromise;
}

/**
 * 初始化评论区。
 * 2.0 客户端的 render() 内部会先 unmount 上一个 Vue 实例，
 * 因此重复调用 init 是安全的；但必须先清空挂载点，
 * 否则 Swup 残留的旧节点会造成评论串台。
 */
async function initTwikoo(state: TwikooState) {
	const container = document.getElementById(CONTAINER_ID);
	const mount = document.getElementById(MOUNT_ID);
	if (!container || !mount) {
		return;
	}

	const path = currentPath();
	// 同一路径已初始化且节点仍在文档中，直接复用
	if (state.initializedPath === path && mount.childElementCount > 0) {
		return;
	}

	try {
		await loadScript(state);

		if (typeof window.twikoo === "undefined") {
			console.warn("[Twikoo] 客户端脚本未就绪");
			return;
		}

		// 懒加载场景：滚动到评论区时骨架可能已被首屏兜底隐藏，
		// 这里重新 pend（显示骨架 + 挂观察器 + 重置兜底），避免加载期空白闪烁。
		window.__mizukiSkeleton?.pend(mount);

		// 清空挂载点，确保不残留上一页的评论 DOM
		mount.innerHTML = "";

		await window.twikoo.init({
			...readConfig(container),
			// 始终以当前 URL 为准，避免 A→B 切换后仍用 A 的标识
			path,
			el: `#${MOUNT_ID}`,
		});

		state.initializedPath = path;
		document.documentElement.setAttribute("data-twikoo-path", path);

		// 不能在此直接 resolve：init() 可能在 Tk DOM 落地前就返回，
		// 立即隐藏骨架会造成「#tcomment 仍为空」的空白窗口。
		// 交给 MutationObserver 检测 .tk-comments / .tk-submit 后再隐藏。
		window.__mizukiSkeleton?.check(mount);
	} catch (error) {
		console.error("[Twikoo] 初始化失败:", error);
	}
}

/** 进入视口附近时才真正初始化，缩短首屏开销 */
function observeAndInit(state: TwikooState) {
	const container = document.getElementById(CONTAINER_ID);
	if (!container) {
		return;
	}

	releaseResources(state);

	if (!("IntersectionObserver" in window)) {
		void initTwikoo(state);
		return;
	}

	state.observer = new IntersectionObserver(
		(entries) => {
			if (entries[0]?.isIntersecting) {
				releaseResources(state);
				void initTwikoo(state);
			}
		},
		{ rootMargin: ROOT_MARGIN },
	);
	state.observer.observe(container);
}

/** 页面就绪（含直接打开、刷新、前进后退）后触发 */
function onPageReady(state: TwikooState) {
	// Swup 的 page:view 之后 DOM 已替换，重置路径标记以便重新初始化
	state.initializedPath = null;
	observeAndInit(state);
}

/** 全局监听只注册一次，避免多次导航叠加监听器 */
function bindGlobalListeners(state: TwikooState) {
	if (state.bound) {
		return;
	}
	state.bound = true;

	// 项目约定的页面就绪事件（Swup page:view 后派发）
	document.addEventListener("mizuki:page:loaded", () =>
		onPageReady(state),
	);
	// 浏览器前进/后退（Swup 未接管时兜底）
	window.addEventListener("popstate", () => onPageReady(state));

	// 离开页面前释放观察器
	window.addEventListener("beforeunload", () => releaseResources(state));

	// 导航开始即卸载上一页资源，避免旧评论区继续可见
	if (window.swup?.hooks) {
		window.swup.hooks.on("visit:start", () => releaseResources(state));
	}
}

/** 初始化入口（模块脚本执行时调用一次） */
export function initTwikooController() {
	const state: TwikooState = window.__mizukiTwikoo ?? {
		scriptPromise: null,
		observer: null,
		initializedPath: null,
		bound: false,
	};
	window.__mizukiTwikoo = state;

	bindGlobalListeners(state);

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
