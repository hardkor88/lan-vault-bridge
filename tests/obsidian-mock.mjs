export const Platform = {
	isDesktop: true,
	isMobile: false,
	isAndroidApp: false,
	isIosApp: false,
	isMacOS: false,
	isWin: true,
	isLinux: false,
};

export function normalizePath(value) {
	return String(value).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
}

export class TFile {}
export class TFolder {}
export const moment = { locale: () => 'en' };

/** Минимальная замена Obsidian requestUrl для интеграционного теста. */
export async function requestUrl(options) {
	const headers = { ...(options.headers ?? {}) };
	if (options.contentType && !headers['Content-Type'] && !headers['content-type']) {
		headers['Content-Type'] = options.contentType;
	}
	const response = await fetch(options.url, {
		method: options.method,
		headers,
		body: options.body,
	});
	const data = await response.arrayBuffer();
	const text = new TextDecoder().decode(data);
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {
		json = null;
	}
	return {
		status: response.status,
		headers: Object.fromEntries(response.headers.entries()),
		arrayBuffer: data,
		text,
		json,
	};
}
export default {};
