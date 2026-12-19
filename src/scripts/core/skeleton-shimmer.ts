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
	/** Swup 正处在换页过渡中（visit:start → onPageReady） */
	swupTransition: boolean;
	/** Swup 过渡 hook 是否已注册（异步初始化，需轮询） */
	swupHooksBound: boolean;
	/** 容器替换观察器是否已绑定 */
	containerObserverBound: boolean;
	containerObserver: MutationObserver | null;
	/** 每个骨架包裹层对应的淡出定时器，便于 pend 时取消 */
	fades: Map<HTMLElement, ReturnType<typeof setTimeout>>;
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
	/** 评论区兜底：Twikoo 客户端异常时也要隐藏，不允许永久残留 */
	const FALLBACK_MS = 4000;
	/** 列表 / 归档骨架兜底：HTML 替换后应尽快收敛，避免盖住真实内容 */
	const LIST_FALLBACK_MS = 1800;
	/** 骨架淡出时长，需与 CSS 中 .mizuki-skeleton-wrapper--hiding 的 transition 对齐 */
	const FADE_MS = 240;

	// ---------- 全局单例状态 ----------
	const state: SkeletonState = window.__mizukiSkeletonState ?? {
		observer: null,
		timers: new Set(),
		bound: false,
		pending: new Map(), // 容器 id -> 是否仍在等待
		swupTransition: false,
		swupHooksBound: false,
		containerObserverBound: false,
		containerObserver: null,
		fades: new Map(),
	};
	window.__mizukiSkeletonState = state;

	/** 清理全部定时器（页面切换时调用） */
	function clearTimers() {
		for (const t of state.timers) {
			clearTimeout(t);
		}
		state.timers.clear();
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

	/** 强制隐藏骨架：hidden + display:none，杜绝任何情况下的永久残留 */
	function forceHide(wrapper: HTMLElement) {
		wrapper.hidden = true;
		wrapper.style.display = "none";
		wrapper.setAttribute("aria-hidden", "true");
		wrapper.classList.remove("mizuki-skeleton-wrapper--hiding");
	}

	/** 标记内容已就绪：平滑淡出后强制隐藏对应骨架 */
	function resolve(container: HTMLElement | null) {
		if (!container || !container.isConnected) {
			return;
		}
		const wrapper = wrapperOf(container);
		if (wrapper && !wrapper.hidden) {
			// 先淡出，再真正隐藏，避免骨架与内容切换时的闪跳
			wrapper.classList.add("mizuki-skeleton-wrapper--hiding");
			const existing = state.fades.get(wrapper);
			if (existing) {
				clearTimeout(existing);
			}
			// 用原生定时器而非受管 later()：切页 clearTimers 时也不取消淡出收敛，
			// 保证骨架一定会被隐藏（这是卡死 Bug 的核心修复点之一）。
			const fade = setTimeout(() => {
				state.fades.delete(wrapper);
				forceHide(wrapper);
			}, FADE_MS);
			state.fades.set(wrapper, fade);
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
			// 取消进行中的淡出，确保骨架立即重新可见（快速来回切页场景）
			const fade = state.fades.get(wrapper);
			if (fade) {
				clearTimeout(fade);
				state.fades.delete(wrapper);
			}
			wrapper.classList.remove("mizuki-skeleton-wrapper--hiding");
			wrapper.hidden = false;
			// 复原 resolve 中 forceHide 写入的 inline display:none
			wrapper.style.display = "";
			wrapper.removeAttribute("aria-hidden");
		}
		container.setAttribute("data-skeleton-pending", "true");
		state.pending.set(container.id, true);

		// 懒加载场景下 pend 可能发生在 observeAll 之后（如 Twikoo 滚动触发），
		// 这里确保观察器存在并补挂该容器，保证 Tk DOM 落地时能触发 check。
		// 用 ensureObserver() 而非仅判断 state.observer：beforeunload 会置空实例，
		// 若此时重新 pend，必须有实例才能观测，否则骨架只能等兜底定时器收敛。
		ensureObserver().observe(container, {
			childList: true,
			subtree: true,
			attributes: false,
		});

		// 兜底定时器：防止骨架永久显示（每次 pend 重置）。
		// 用原生 setTimeout 而非 later()：不受切页 clearTimers 影响，绝对可靠。
		// 列表 / 归档骨架用更短的 LIST_FALLBACK_MS，HTML 替换后应尽快收敛。
		// 守卫容器同一性：Swup 快速切页时，旧定时器的 key 可能指向新页同 id 节点，
		// 避免误隐藏新页骨架；若新页已重新 pend，也不会被旧定时器抢先收敛。
		const key = container.id;
		const isTransition = container.hasAttribute("data-skeleton-transition");
		const timeout = isTransition ? LIST_FALLBACK_MS : FALLBACK_MS;
		setTimeout(() => {
			const current = document.getElementById(key);
			if (current === container && state.pending.has(key)) {
				resolve(container);
			}
		}, timeout);
	}

	// ---------- 内容就绪判定 ----------
	/**
	 * 判定容器内容是否已加载完成。
	 */
	function isContentReady(container: HTMLElement): boolean {
		// 评论区：必须等 Twikoo 真正渲染出可识别节点，不能只看 childElementCount。
		// Twikoo 2.0 在「暂无评论」时渲染的是 .tk-comments-no / .tk-footer，
		// 而无评论的文章页可能只有 .tk-submit；任一出现即代表评论区已就绪。
		if (container.id === "tcomment") {
			return Boolean(
				container.querySelector(
					".tk-comments, .tk-submit, .tk-comments-no, .tk-footer",
				),
			);
		}
		// 列表 / 文章 / 归档：至少有一个子节点
		return container.childElementCount > 0;
	}

	/**
	 * 容器内图片是否收敛（成功 / 失败都算就绪）。
	 * 视口内（含下方一屏预加载区）的封面图必须等 complete，
	 * 避免骨架在封面加载完成前就消失；视口外的懒加载图不阻塞。
	 */
	function imagesSettled(container: HTMLElement): boolean {
		const imgs = Array.from(container.querySelectorAll("img"));
		if (imgs.length === 0) {
			return true;
		}
		const nearViewportBottom = window.innerHeight + 300;
		return imgs.every((img) => {
			if (img.complete) {
				return true;
			}
			// 视口下方一屏之外的图片尚未开始请求，不阻塞骨架收敛
			if (img.getBoundingClientRect().top > nearViewportBottom) {
				return true;
			}
			return false;
		});
	}

	/** 检查容器并在就绪时移除骨架 */
	function check(container: HTMLElement | null) {
		if (!container || !container.isConnected) {
			return;
		}
		// 列表 / 归档过渡骨架：SSR HTML 已在 DOM 中，内容节点到位即收敛。
		// 不再等待图片 load——封面的加载由独立图片骨架负责，避免外链大图卡死整块列表。
		if (container.hasAttribute("data-skeleton-transition")) {
			if (isContentReady(container)) {
				resolve(container);
			}
			return;
		}
		// 评论区骨架：Twikoo 节点到位即收敛，头像外链图不阻塞（防卡死）。
		if (container.id === "tcomment") {
			if (isContentReady(container)) {
				resolve(container);
			}
			return;
		}
		// 其他容器：内容 + 视口内图片都就绪才收敛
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
	/** Swup 导航开始：标记过渡中，准备展示骨架 */
	function onLeave() {
		state.swupTransition = true;
		clearTimers();
		disconnectObserver();
		state.pending.clear();
	}

	/**
	 * Swup 内容替换前显示骨架：
	 * - 带 data-skeleton-transition 的容器（主页列表 / 归档时间线）强制覆盖显示，
	 *   直到内容 + 视口内封面图就绪；
	 * - 评论容器若未渲染出 tk 节点也显示骨架。
	 */
	function onTransitionStart() {
		const targets = document.querySelectorAll<HTMLElement>(
			"[data-skeleton-target]",
		);
		for (const el of targets) {
			if (!el.id) {
				continue;
			}
			if (el.hasAttribute("data-skeleton-transition") || !isContentReady(el)) {
				pend(el);
			}
		}
		observeAll();
	}

	/** 页面就绪：登记骨架目标并尝试收敛 */
	function onPageReady() {
		const targets = document.querySelectorAll<HTMLElement>(
			"[data-skeleton-target]",
		);
		for (const el of targets) {
			if (!el.id) {
				continue;
			}
			// 过渡型容器：被 pend 过（切页中）就尝试收敛。
			// 用 pending 状态而非 swupTransition 标志判定——后者会被首次 hook 调用
			// 置为 false，导致 page:view / visit:end 的后续收敛失效（卡死成因之一）。
			if (el.hasAttribute("data-skeleton-transition")) {
				if (state.pending.has(el.id)) {
					check(el);
				}
				continue;
			}
			// 首次直开 / 其他容器：内容未就绪才显示骨架，就绪则直接收敛
			if (isContentReady(el)) {
				resolve(el);
			} else {
				pend(el);
			}
		}
		observeAll();
		state.swupTransition = false;
	}

	function bindSwupHooks(): boolean {
		if (!window.swup?.hooks) {
			return false;
		}
		// 避免与模块重入 / 单例重复注册
		if (state.swupHooksBound) {
			return true;
		}
		state.swupHooksBound = true;
		window.swup.hooks.on("visit:start", onLeave);
		// 内容替换前显示骨架：必须在 hook 中注册，mizuki:page:loaded 太晚
		window.swup.hooks.on("content:replace", onTransitionStart);
		// 新 DOM 已在 content:replace 就位；page:view / visit:end 立即收敛过渡骨架。
		// 主页无评论容器，mizuki:page:loaded 不派发，必须靠这两个 hook 兜底收敛。
		window.swup.hooks.on("page:view", onPageReady);
		window.swup.hooks.on("visit:end", onPageReady);
		return true;
	}

	/**
	 * 观察 #swup-container 内容替换：不依赖 Swup hook 注册时机（initSwupManager 异步，
	 * 且 mizuki:page:loaded 只在有评论容器的页面派发，主页/归档页收不到）。
	 *  URL 变化时立即 pend 过渡骨架，DOM 替换完成后再收敛。
	 */
	function bindContainerObserver() {
		const host = document.getElementById("swup-container");
		if (!host || state.containerObserverBound) {
			return;
		}
		state.containerObserverBound = true;
		// 用 pathname + search 作为标识：/?page=3 与 / 的 pathname 相同，
		// 仅比较 pathname 会漏掉分页切换，导致切页骨架永不收敛。
		let lastPath = window.location.pathname + window.location.search;
		state.containerObserver = new MutationObserver(() => {
			const path = window.location.pathname + window.location.search;
			if (path === lastPath) {
				return;
			}
			lastPath = path;
			// URL 已变、新 DOM 正在替换：显示过渡骨架并登记收敛判定
			onLeave();
			onTransitionStart();
			onPageReady();
		});
		state.containerObserver.observe(host, { childList: true, subtree: true });
	}

	function bindOnce() {
		if (state.bound) {
			return;
		}
		state.bound = true;

		// Swup 生命周期（DOM 事件兜底）
		document.addEventListener("mizuki:page:loaded", onPageReady);
		window.addEventListener("popstate", () => {
			onTransitionStart();
			onPageReady();
		});

		// initSwupManager 是异步的，本模块执行时 window.swup 可能尚未就绪。
		// 轮询等待 hook 注册；同时用容器观察器兜底，覆盖无评论容器的页面。
		if (!bindSwupHooks()) {
			let tries = 0;
			const timer = window.setInterval(() => {
				if (bindSwupHooks() || ++tries >= 50) {
					window.clearInterval(timer);
				}
			}, 100);
		}
		bindContainerObserver();
		// 容器可能延迟插入，轮询补绑
		let hostTries = 0;
		const hostTimer = window.setInterval(() => {
			bindContainerObserver();
			if (state.containerObserverBound || ++hostTries >= 50) {
				window.clearInterval(hostTimer);
			}
		}, 100);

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
