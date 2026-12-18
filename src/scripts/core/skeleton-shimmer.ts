/**
 * X/Twitter 风格 Skeleton Shimmer 控制器
 *
 * 覆盖三个场景：
 * 1. 文章列表（换页 / 容器为空时的占位）
 * 2. 文章切换过程（Swup 内容替换期间）
 * 3. 评论区（Twikoo 客户端初始化完成前）
 *
 * 关键约束：
 * - MutationObserver 单例，页面切换时复用并重置，绝不重复创建
 * - 8 秒兜底：任何原因导致内容未就绪，骨架也会移除，避免永久遮挡
 * - 切换页面时清理上一页的定时器、监听器与状态
 * - 图片加载成功 / 失败 / 懒加载均能正确收敛
 */

interface SkeletonState {
	observer: MutationObserver | null;
	timers: Set<ReturnType<typeof setTimeout>>;
	bound: boolean;
	pending: Map<string, boolean>;
}

declare global {
	interface Window {
		__mizukiSkeleton?: {
			pend: (el: HTMLElement | null) => void;
			resolve: (el: HTMLElement | null) => void;
			check: (el: HTMLElement | null) => void;
			onPageReady: () => void;
		};
		__mizukiSkeletonState?: SkeletonState;
	}
}

// 标记为模块，使上方 declare global 生效
export {};

(function () {
	const FALLBACK_MS = 8000;

	// ---------- 全局单例状态 ----------
	const state: SkeletonState = window.__mizukiSkeletonState ?? {
		observer: null,
		timers: new Set(),
		bound: false,
		pending: new Map(), // 容器 id -> 是否仍在等待
	};
	window.__mizukiSkeletonState = state;

	/** 清理全部定时器（页面切换时调用） */
	function clearTimers() {
		for (const t of state.timers) {
			clearTimeout(t);
		}
		state.timers.clear();
	}

	/** 注册一个受管的定时器 */
	function later(fn: () => void, ms: number) {
		const id = setTimeout(() => {
			state.timers.delete(id);
			fn();
		}, ms);
		state.timers.add(id);
		return id;
	}

	/** 断开观察器（不销毁实例，便于复用） */
	function disconnectObserver() {
		state.observer?.disconnect();
	}

	// ---------- 骨架显示 / 隐藏 ----------
	/** 找到容器对应的骨架包裹层 */
	function wrapperOf(container: HTMLElement): HTMLElement | null {
		const prev = container.previousElementSibling;
		if (
			prev instanceof HTMLElement &&
			prev.classList.contains("mizuki-skeleton-wrapper") &&
			prev.dataset.skeletonFor === container.id
		) {
			return prev;
		}
		return null;
	}

	/** 标记内容已就绪：移除对应骨架 */
	function resolve(container: HTMLElement | null) {
		if (!container || !container.isConnected) {
			return;
		}
		const wrapper = wrapperOf(container);
		if (wrapper) {
			wrapper.hidden = true;
			wrapper.setAttribute("aria-hidden", "true");
		}
		container.removeAttribute("data-skeleton-pending");
		state.pending.delete(container.id);
	}

	/** 标记内容仍在加载：显示骨架 */
	function pend(container: HTMLElement | null) {
		if (!container || !container.id) {
			return;
		}
		const wrapper = wrapperOf(container);
		if (wrapper) {
			wrapper.hidden = false;
			wrapper.removeAttribute("aria-hidden");
		}
		container.setAttribute("data-skeleton-pending", "true");
		state.pending.set(container.id, true);

		// 8 秒兜底：防止骨架永久显示
		const key = container.id;
		later(() => {
			resolve(document.getElementById(key));
		}, FALLBACK_MS);
	}

	// ---------- 内容就绪判定 ----------
	/**
	 * 判定容器内容是否已加载完成。
	 */
	function isContentReady(container: HTMLElement): boolean {
		// 评论区：等待 Twikoo 渲染出实际节点
		if (container.id === "tcomment") {
			return Boolean(
				container.querySelector(".tk-comments, .tk-submit, .tk-row"),
			);
		}
		// 列表 / 文章：至少有一个子节点
		return container.childElementCount > 0;
	}

	/**
	 * 容器内图片是否全部收敛（成功或失败都算就绪）。
	 * 懒加载图片在进入视口前可能尚未开始请求，此时不阻塞。
	 */
	function imagesSettled(container: HTMLElement): boolean {
		const imgs = Array.from(container.querySelectorAll("img"));
		if (imgs.length === 0) {
			return true;
		}
		return imgs.every(
			(img) =>
				img.complete ||
				img.getAttribute("loading") === "lazy" ||
				img.dataset.src !== undefined,
		);
	}

	/** 检查容器并在就绪时移除骨架 */
	function check(container: HTMLElement | null) {
		if (!container || !container.isConnected) {
			return;
		}
		if (isContentReady(container) && imagesSettled(container)) {
			resolve(container);
		}
	}

	// ---------- 观察器 ----------
	function ensureObserver(): MutationObserver {
		if (!state.observer) {
			state.observer = new MutationObserver((mutations) => {
				const touched = new Set<HTMLElement>();
				for (const m of mutations) {
					let node: Node | null = m.target;
					// 向上找到被登记的容器
					while (node && node !== document.body) {
						if (
							node instanceof HTMLElement &&
							node.id &&
							state.pending.has(node.id)
						) {
							touched.add(node);
							break;
						}
						node = node.parentNode;
					}
				}
				for (const c of touched) {
					check(c);
				}
			});
		}
		return state.observer;
	}

	/** 重新挂载观察（页面切换后复用同一个实例） */
	function observeAll() {
		const observer = ensureObserver();
		disconnectObserver();
		for (const id of state.pending.keys()) {
			const el = document.getElementById(id);
			if (el) {
				observer.observe(el, {
					childList: true,
					subtree: true,
					attributes: false,
				});
			}
		}
	}

	// ---------- 生命周期 ----------
	/** 页面切换开始：清理上一页资源 */
	function onLeave() {
		clearTimers();
		disconnectObserver();
		state.pending.clear();
	}

	/**
	 * Swup 过渡期间显示骨架。
	 * 仅在容器为空（内容尚未替换完成）时占位，
	 * 避免对 SSR 直出内容造成闪烁。
	 */
	function onTransitionStart() {
		const targets = document.querySelectorAll<HTMLElement>(
			"[data-skeleton-target]",
		);
		for (const el of targets) {
			if (!el.id) {
				continue;
			}
			// 内容仍在（SSR 直出）时不显示骨架，避免闪烁
			if (isContentReady(el)) {
				continue;
			}
			pend(el);
		}
		observeAll();
	}

	/** 页面就绪：重新登记骨架目标 */
	function onPageReady() {
		clearTimers();
		state.pending.clear();

		const targets = document.querySelectorAll<HTMLElement>(
			"[data-skeleton-target]",
		);
		for (const el of targets) {
			if (!el.id) {
				continue;
			}
			if (isContentReady(el)) {
				resolve(el);
			} else {
				pend(el);
			}
		}
		observeAll();
	}

	function bindOnce() {
		if (state.bound) {
			return;
		}
		state.bound = true;

		// Swup 生命周期
		document.addEventListener("mizuki:page:loaded", onPageReady);
		document.addEventListener("swup:contentReplaced", onPageReady);
		window.addEventListener("popstate", onPageReady);

		if (window.swup?.hooks) {
			window.swup.hooks.on("visit:start", onLeave);
			// 内容替换后立即评估：容器为空则显示骨架，有内容则直接收敛
			window.swup.hooks.on("content:replace", onTransitionStart);
		}

		// 离开页面前彻底清理，避免内存泄漏
		window.addEventListener("beforeunload", () => {
			clearTimers();
			disconnectObserver();
			state.observer = null;
			state.pending.clear();
		});

		// 图片加载完成 / 失败都要收敛骨架（捕获阶段监听以覆盖冒泡不到的 load/error）
		const onImageSettled = (e: Event) => {
			if (e.target instanceof HTMLImageElement) {
				for (const id of Array.from(state.pending.keys())) {
					check(document.getElementById(id));
				}
			}
		};
		document.addEventListener("load", onImageSettled, true);
		document.addEventListener("error", onImageSettled, true);
	}

	bindOnce();

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", onPageReady, {
			once: true,
		});
	} else {
		onPageReady();
	}

	// 供组件登记 / 收敛骨架
	window.__mizukiSkeleton = {
		pend,
		resolve,
		check,
		onPageReady,
	};
})();
