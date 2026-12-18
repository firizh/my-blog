/**
 * 「最新评论」侧边栏卡片控制器（打包模块）
 *
 * 数据源：复用站点已本地化的 Twikoo 客户端 `window.twikoo.getRecentComments()`，
 * 请求自建后端 https://twikoo.irisfish.qzz.io（pageSize=5, includeReply=true）。
 * 该 API 内部走 GET_RECENT_COMMENTS 事件，返回数组；字段含 id / url / nick /
 * avatar / commentText / created（详见 Twikoo 2.0 客户端实现）。
 *
 * 关键约束：
 * - 全局单例：脚本只加载一次，评论只请求一次（5 分钟 TTL 缓存）
 * - 幂等渲染：侧边栏在 mobile/tablet/desktop 各渲染一份，按 root 标记跳过重复
 * - Swup 兼容：#sidebar 是持久化元素，切页不重建；新插入的 root 用缓存立即填充
 * - 容错：接口异常 / 无评论均显示简洁空状态，不抛错、不留白
 */

interface RecentComment {
	id?: string;
	url?: string;
	nick?: string;
	avatar?: string;
	commentText?: string;
	comment?: string;
	created?: number;
}

interface Labels {
	justNow: string;
	minutesAgo: string;
	hoursAgo: string;
	daysAgo: string;
	empty: string;
	error: string;
}

interface RecentCommentsState {
	comments: RecentComment[] | null;
	fetchedAt: number;
	loading: Promise<RecentComment[]> | null;
	scriptPromise: Promise<void> | null;
	bound: boolean;
}

/** Twikoo 客户端类型扩展；仅在本模块内使用，避免与 twikoo-controller 的声明冲突 */
interface TwikooClient {
	getRecentComments?: (
		options: Record<string, unknown>,
	) => Promise<RecentComment[] | { data: RecentComment[] }>;
}

declare global {
	interface Window {
		__mizukiRecentComments?: RecentCommentsState;
	}
}

const TTL_MS = 5 * 60 * 1000;
const FADE_MS = 240;
const SCRIPT_ID = "twikoo-script-loaded";
const SCRIPT_URL = "/assets/js/twikoo.all.min.js";

function getState(): RecentCommentsState {
	if (!window.__mizukiRecentComments) {
		window.__mizukiRecentComments = {
			comments: null,
			fetchedAt: 0,
			loading: null,
			scriptPromise: null,
			bound: false,
		};
	}
	return window.__mizukiRecentComments;
}

function getClient(): TwikooClient | undefined {
	return (window as unknown as { twikoo?: TwikooClient }).twikoo;
}

/** 复用评论区已本地化的 Twikoo 脚本，避免重复加载 */
function ensureScript(state: RecentCommentsState): Promise<void> {
	if (state.scriptPromise) {
		return state.scriptPromise;
	}
	if (typeof getClient()?.getRecentComments === "function") {
		state.scriptPromise = Promise.resolve();
		return state.scriptPromise;
	}
	state.scriptPromise = new Promise<void>((resolve, reject) => {
		const existing = document.getElementById(SCRIPT_ID);
		if (existing) {
			// 脚本可能已被 twikoo-controller 加载完成（load 事件已过），
			// 此时直接检查客户端；否则挂事件等待。
			if (typeof getClient()?.getRecentComments === "function") {
				resolve();
				return;
			}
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
	state.scriptPromise.catch(() => {
		state.scriptPromise = null;
	});
	return state.scriptPromise;
}

/** 读取 endpoint / pageSize / 文案配置（取第一个 root 即可，全站一致） */
function readRootConfig(root: HTMLElement): {
	endpoint: string;
	pageSize: number;
	labels: Labels;
} {
	let endpoint = "https://twikoo.irisfish.qzz.io";
	let pageSize = 5;
	let labels: Labels = {
		justNow: "刚刚",
		minutesAgo: "分钟前",
		hoursAgo: "小时前",
		daysAgo: "天前",
		empty: "暂无最新评论",
		error: "评论加载失败",
	};
	try {
		if (root.dataset.rcEndpoint) {
			endpoint = root.dataset.rcEndpoint;
		}
		if (root.dataset.rcPagesize) {
			pageSize = Number(root.dataset.rcPagesize) || 5;
		}
		if (root.dataset.rcLabels) {
			labels = { ...labels, ...JSON.parse(root.dataset.rcLabels) };
		}
	} catch {
		/* 配置损坏时使用默认值 */
	}
	return { endpoint, pageSize, labels };
}

/** 规范化 Twikoo 存的相对路径，确保以 / 开头 */
function normalizePath(raw: string): string {
	const path = (raw || "/").trim();
	if (/^https?:\/\//i.test(path)) {
		return path;
	}
	return path.startsWith("/") ? path : `/${path}`;
}

/** 相对时间：刚刚 / N分钟前 / N小时前 / MM-DD（跨年为 YYYY-MM-DD） */
function relativeTime(created: number | undefined, labels: Labels): string {
	if (!created || !Number.isFinite(created)) {
		return "";
	}
	const diff = Math.max(0, Date.now() - created);
	const minute = 60_000;
	const hour = 60 * minute;
	const day = 24 * hour;
	if (diff < minute) {
		return labels.justNow;
	}
	if (diff < hour) {
		return `${Math.floor(diff / minute)} ${labels.minutesAgo}`;
	}
	if (diff < day) {
		return `${Math.floor(diff / hour)} ${labels.hoursAgo}`;
	}
	const date = new Date(created);
	const pad = (n: number) => String(n).padStart(2, "0");
	const md = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
	return date.getFullYear() === new Date().getFullYear()
		? md
		: `${date.getFullYear()}-${md}`;
}

/** 去掉评论 HTML 标签得到纯文本摘要（带兜底） */
function plainText(item: RecentComment): string {
	if (typeof item.commentText === "string" && item.commentText.trim()) {
		return item.commentText.replace(/\s+/g, " ").trim();
	}
	if (typeof item.comment === "string" && item.comment.trim()) {
		const div = document.createElement("div");
		div.innerHTML = item.comment;
		return (div.textContent || "").replace(/\s+/g, " ").trim();
	}
	return "";
}

/** 用 DOM API 构造一条评论，textContent 赋值避免 XSS */
function buildItem(item: RecentComment, labels: Labels): HTMLAnchorElement {
	const link = document.createElement("a");
	link.className = "rc-item";
	const href = `${normalizePath(item.url || "/")}#${item.id || ""}`;
	link.setAttribute("href", href);
	link.setAttribute("aria-label", `${item.nick || ""}：${plainText(item)}`);

	const avatarWrap = document.createElement("span");
	avatarWrap.className = "rc-avatar";
	if (item.avatar) {
		const img = document.createElement("img");
		img.src = item.avatar;
		img.alt = "";
		img.loading = "lazy";
		img.referrerPolicy = "no-referrer";
		avatarWrap.appendChild(img);
	} else {
		avatarWrap.textContent = (item.nick || "?").slice(0, 1).toUpperCase();
	}

	const body = document.createElement("span");
	body.className = "rc-body";

	const meta = document.createElement("span");
	meta.className = "rc-meta";
	const nick = document.createElement("span");
	nick.className = "rc-nick";
	nick.textContent = item.nick || "匿名";
	const time = document.createElement("span");
	time.className = "rc-time";
	time.textContent = relativeTime(item.created, labels);
	meta.append(nick, time);

	const text = document.createElement("span");
	text.className = "rc-text";
	text.textContent = plainText(item);

	body.append(meta, text);
	link.append(avatarWrap, body);
	return link;
}

/** 骨架淡出（复用 skeleton.css 的 wrapper 淡出类），与控制器 FADE_MS 对齐 */
function hideSkeleton(root: HTMLElement) {
	const skeleton = root.querySelector<HTMLElement>("[data-rc-skeleton]");
	if (skeleton && !skeleton.hidden) {
		skeleton.classList.add("mizuki-skeleton-wrapper--hiding");
		window.setTimeout(() => {
			skeleton.hidden = true;
			skeleton.setAttribute("aria-hidden", "true");
			skeleton.classList.remove("mizuki-skeleton-wrapper--hiding");
		}, FADE_MS);
	}
}

/**
 * 把评论（或空/错误态）渲染进单个 root，幂等。
 * 用「状态签名」而非布尔标记：加载中保持骨架，结论落地后才标记，
 * 数据刷新（TTL 过期重新请求）时签名变化可再次渲染。
 */
function renderRoot(
	root: HTMLElement,
	state: RecentCommentsState,
	failed: boolean,
) {
	const comments = state.comments;
	// 决定当前状态签名；pending 表示尚无结论，保持骨架不落地
	let signature: string;
	if (comments && comments.length > 0) {
		signature = `data:${state.fetchedAt}`;
	} else if (comments) {
		signature = "empty";
	} else if (failed) {
		signature = "error";
	} else {
		return; // 仍在加载：骨架继续占位，避免空窗闪烁
	}
	if (root.dataset.rcState === signature) {
		return;
	}

	const { labels } = readRootConfig(root);
	const list = root.querySelector<HTMLElement>("[data-rc-list]");
	const empty = root.querySelector<HTMLElement>("[data-rc-empty]");
	if (!list || !empty) {
		return;
	}

	const valid = (comments || []).filter((c) => c && plainText(c));
	if (valid.length > 0) {
		const frag = document.createDocumentFragment();
		for (const item of valid) {
			frag.appendChild(buildItem(item, labels));
		}
		list.replaceChildren(frag);
		list.removeAttribute("data-skeleton-pending");
		list.hidden = false;
		empty.hidden = true;
	} else {
		list.hidden = true;
		empty.textContent = signature === "error" ? labels.error : labels.empty;
		empty.hidden = false;
	}

	hideSkeleton(root);
	root.dataset.rcState = signature;
}

/** 渲染所有卡片；签名未变则跳过，缓存命中时零请求 */
function renderAll(state: RecentCommentsState, failed = false) {
	const roots = document.querySelectorAll<HTMLElement>(
		"[data-recent-comments-root]",
	);
	for (const root of roots) {
		renderRoot(root, state, failed);
	}
}

/** 请求最新评论（全局仅一次，TTL 内复用缓存） */
function fetchComments(state: RecentCommentsState): Promise<RecentComment[]> {
	if (state.loading) {
		return state.loading;
	}
	if (state.comments && Date.now() - state.fetchedAt < TTL_MS) {
		return Promise.resolve(state.comments);
	}

	const firstRoot = document.querySelector<HTMLElement>(
		"[data-recent-comments-root]",
	);
	const { endpoint, pageSize } = firstRoot
		? readRootConfig(firstRoot)
		: { endpoint: "https://twikoo.irisfish.qzz.io", pageSize: 5 };

	state.loading = (async () => {
		await ensureScript(state);
		const client = getClient();
		if (!client || typeof client.getRecentComments !== "function") {
			throw new Error("Twikoo 客户端未就绪");
		}
		const result = await client.getRecentComments({
			envId: endpoint,
			pageSize,
			includeReply: true,
		});
		const list = Array.isArray(result) ? result : result?.data || [];
		state.comments = list;
		state.fetchedAt = Date.now();
		return list;
	})();

	state.loading
		.catch(() => {
			/* 标记失败交由 renderAll 显示空状态 */
		})
		.finally(() => {
			state.loading = null;
		});

	return state.loading;
}

/** 页面就绪：先渲染缓存，再按需请求 */
function onPageReady(state: RecentCommentsState) {
	// 缓存命中时立即填充新插入的 root（Swup 换页 / 前进后退）
	if (state.comments) {
		renderAll(state, false);
	}
	void fetchComments(state)
		.then(() => renderAll(state, false))
		.catch(() => renderAll(state, true));
}

/** 初始化入口（模块脚本执行时调用一次） */
export function initRecentCommentsController() {
	const state = getState();
	if (state.bound) {
		// 已绑定：仅补渲染新插入的 root（如 Swup 换页后的新节点）
		onPageReady(state);
		return;
	}
	state.bound = true;

	document.addEventListener("mizuki:page:loaded", () => onPageReady(state));
	window.addEventListener("popstate", () => onPageReady(state));

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", () => onPageReady(state), {
			once: true,
		});
	} else {
		onPageReady(state);
	}
}

// 由 Layout.astro 直接 import，立即执行（与 skeleton-shimmer / vercount 同模式）
initRecentCommentsController();
