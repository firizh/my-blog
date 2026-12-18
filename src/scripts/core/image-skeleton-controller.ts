/**
 * 图片动态骨架控制器
 *
 * 覆盖范围：正文图片、封面图、相册 / 友链等所有 http(s) 外链图片。
 * 行为：
 * - 加载期给 <img> 加扫光背景（复用 --skeleton-base / --skeleton-highlight），
 *   加载完成后平滑淡入并移除骨架类。
 * - load 与 error 双事件都会收敛：外链裂图不会一直无限扫光。
 * - 防隐形守卫：扫描到时已 complete（命中缓存 naturalWidth>0，或已失败
 *   naturalWidth=0）的图片直接跳过，避免给已显示图片叠加骨架闪烁。
 * - WeakSet 记录已绑定元素，Swup 切页重复扫描不会重复监听。
 * - 首次直开 + Swup 无刷新切页（content:replace / page:view）+ 动态插入图片
 *   （MutationObserver 兜底）全部覆盖。
 */

interface ImageSkeletonState {
	bound: WeakSet<HTMLImageElement>;
	hooksBound: boolean;
	observer: MutationObserver | null;
}

declare global {
	interface Window {
		__mizukiImageSkeletonState?: ImageSkeletonState;
		__mizukiImageSkeleton?: { scan: () => void };
	}
}

// 标记为模块，使上方 declare global 生效
export {};

(function () {
	const SKELETON_CLASS = "mizuki-img-skeleton";
	const FADE_MS = 280;
	const prefersReduced =
		typeof window.matchMedia === "function" &&
		window.matchMedia("(prefers-reduced-motion: reduce)").matches;

	const state: ImageSkeletonState = window.__mizukiImageSkeletonState ?? {
		bound: new WeakSet<HTMLImageElement>(),
		hooksBound: false,
		observer: null,
	};
	window.__mizukiImageSkeletonState = state;

	/** 收敛：移除骨架类并淡入（成功 / 失败都走这里） */
	function settle(img: HTMLImageElement) {
		img.classList.remove(SKELETON_CLASS);
		img.removeAttribute("data-img-skeleton-pending");
		if (
			!prefersReduced &&
			typeof img.animate === "function" &&
			img.isConnected
		) {
			img.animate([{ opacity: 0 }, { opacity: 1 }], {
				duration: FADE_MS,
				easing: "ease-out",
			});
		}
	}

	/** 绑定单个图片：已处理 / 已完成则跳过，否则挂骨架 + 双事件 */
	function bind(img: HTMLImageElement) {
		if (state.bound.has(img)) {
			return;
		}
		// 防隐形守卫：complete=true 表示已加载完成（缓存命中）或已失败，
		// 两者都不应再叠加骨架，否则已显示图片会闪一下或裂图无限扫光。
		if (img.complete) {
			state.bound.add(img);
			return;
		}
		state.bound.add(img);
		img.classList.add(SKELETON_CLASS);
		img.setAttribute("data-img-skeleton-pending", "true");

		const onDone = () => {
			img.removeEventListener("load", onDone);
			img.removeEventListener("error", onDone);
			settle(img);
		};
		img.addEventListener("load", onDone);
		img.addEventListener("error", onDone);
	}

	/** 扫描根节点的全部图片 */
	function scan(root: ParentNode = document) {
		root.querySelectorAll("img").forEach((el) => {
			if (el instanceof HTMLImageElement) {
				bind(el);
			}
		});
	}

	function run() {
		scan(document);
	}

	/** 动态插入图片兜底：Twikoo 头像、Swup 新 DOM 中延迟出现的图片 */
	function bindObserver() {
		if (state.observer) {
			return;
		}
		state.observer = new MutationObserver((records) => {
			let needFullScan = false;
			for (const record of records) {
				for (const node of record.addedNodes) {
					if (node instanceof HTMLImageElement) {
						bind(node);
					} else if (
						node instanceof HTMLElement &&
						node.querySelector("img")
					) {
						needFullScan = true;
					}
				}
			}
			if (needFullScan) {
				scan(document);
			}
		});
		state.observer.observe(document.documentElement, {
			childList: true,
			subtree: true,
		});
	}

	/** Swup 生命周期：内容替换 / 视图就绪后重新扫描 */
	function bindHooks(): boolean {
		if (state.hooksBound) {
			return true;
		}
		const swup = (window as unknown as { swup?: { hooks?: {
			on: (name: string, cb: () => void) => void;
		} } }).swup;
		if (!swup?.hooks) {
			return false;
		}
		swup.hooks.on("content:replace", run);
		swup.hooks.on("page:view", run);
		state.hooksBound = true;
		return true;
	}

	function bindOnce() {
		document.addEventListener("mizuki:page:loaded", () => {
			run();
			bindHooks();
		});
		window.addEventListener("popstate", run);
		bindObserver();
		// initSwupManager 异步：轮询等待 swup.hooks 就绪
		if (!bindHooks()) {
			let tries = 0;
			const timer = window.setInterval(() => {
				if (bindHooks() || ++tries >= 50) {
					window.clearInterval(timer);
				}
			}, 100);
		}
	}

	bindOnce();

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", run, { once: true });
	} else {
		run();
	}

	window.__mizukiImageSkeleton = { scan: run };
})();
