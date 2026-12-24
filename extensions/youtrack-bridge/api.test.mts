// api.test.mts — 用本地 http.createServer 测试桩验证 API 客户端行为。

import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { createYouTrackApi, HttpError } from "./api.ts";

interface RecordedRequest {
	method: string;
	pathname: string;
	query: URLSearchParams;
	authorization?: string;
	body: string;
}

async function withServer(
	handler: (req: http.IncomingMessage, res: http.ServerResponse, rec: RecordedRequest) => void,
	run: (baseUrl: string, requests: RecordedRequest[]) => Promise<void>,
): Promise<void> {
	const requests: RecordedRequest[] = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.setEncoding("utf8");
		req.on("data", (c: string) => (body += c));
		req.on("end", () => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			const rec: RecordedRequest = {
				method: req.method ?? "",
				pathname: parsed.pathname,
				query: parsed.searchParams,
				authorization: req.headers.authorization,
				body,
			};
			requests.push(rec);
			handler(req, res, rec);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;
	try {
		await run(`http://127.0.0.1:${port}`, requests);
	} finally {
		server.closeAllConnections?.();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

test("UTF-8 多字节字符跨分块不产生乱码，且携带 Bearer token", async () => {
	const text = "你好世界🌍".repeat(20);
	await withServer(
		(_req, res) => {
			const buf = Buffer.from(JSON.stringify([{ id: "c-1", text, created: 123, author: { login: "me" } }]), "utf8");
			// 找到汉字「你」的第 2 个字节位置切开，强制拆分一个 UTF-8 码点
			const idx = buf.indexOf("你", 0, "utf8");
			const cut = idx + 1;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.write(buf.subarray(0, cut));
			setTimeout(() => {
				res.end(buf.subarray(cut));
			}, 10);
		},
		async (baseUrl, requests) => {
			const api = createYouTrackApi({ baseUrl, token: "secret-token" });
			const list = await api.listCommentsPage("DEMO-1", 100, 0);
			assert.equal(list.length, 1);
			assert.equal(list[0].text, text);
			assert.ok(!list[0].text.includes("�"));
			assert.equal(list[0].authorLogin, "me");
			assert.equal(requests[0].authorization, "Bearer secret-token");
		},
	);
});

test("查询参数 $top / $skip 与 fields 正确，getIssueSummary 字段正确", async () => {
	await withServer(
		(req, res) => {
			res.writeHead(200, { "Content-Type": "application/json" });
			if (req.url?.includes("/comments")) {
				res.end(JSON.stringify([]));
			} else {
				res.end(JSON.stringify({ idReadable: "DEMO-9", summary: "标题", description: "描述" }));
			}
		},
		async (baseUrl, requests) => {
			const api = createYouTrackApi({ baseUrl, token: "tok" });
			await api.listCommentsPage("DEMO-9", 50, 150);
			assert.equal(requests[0].pathname, "/api/issues/DEMO-9/comments");
			assert.equal(requests[0].query.get("$top"), "50");
			assert.equal(requests[0].query.get("$skip"), "150");
			assert.equal(requests[0].query.get("fields"), "id,text,created,author(login)");

			const info = await api.getIssueSummary("DEMO-9");
			assert.equal(requests[1].pathname, "/api/issues/DEMO-9");
			assert.equal(requests[1].query.get("fields"), "idReadable,summary,description");
			assert.deepEqual(info, { idReadable: "DEMO-9", summary: "标题", description: "描述" });
		},
	);
});

test("createComment POST JSON 正文并返回评论 id", async () => {
	await withServer(
		(_req, res) => {
			res.writeHead(201, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ id: "77-42" }));
		},
		async (baseUrl, requests) => {
			const api = createYouTrackApi({ baseUrl, token: "tok" });
			const out = await api.createComment("DEMO-1", "首行信封\n\n正文");
			assert.equal(out.id, "77-42");
			assert.equal(requests[0].method, "POST");
			assert.equal(requests[0].pathname, "/api/issues/DEMO-1/comments");
			assert.equal(requests[0].query.get("fields"), "id");
			assert.deepEqual(JSON.parse(requests[0].body), { text: "首行信封\n\n正文" });
		},
	);
});

test("401 与 500 映射为携带状态码的 HttpError，错误文案不含 token", async () => {
	for (const status of [401, 500]) {
		await withServer(
			(_req, res) => {
				res.writeHead(status, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "bad", detail: "token=topsecret" }));
			},
			async (baseUrl) => {
				const api = createYouTrackApi({ baseUrl, token: "topsecret" });
				await assert.rejects(
					() => api.listCommentsPage("DEMO-1", 100, 0),
					(err: unknown) => {
						assert.ok(err instanceof HttpError);
						assert.equal(err.status, status);
						assert.ok(!err.message.includes("topsecret"), "错误信息不得泄露 token");
						assert.ok(err.message.includes(`HTTP ${status}`));
						return true;
					},
				);
			},
		);
	}
});

test("请求超时后主动断开并 reject", async () => {
	await withServer(
		() => {
			// 故意不写响应，等待客户端超时断开
		},
		async (baseUrl) => {
			const api = createYouTrackApi({ baseUrl, token: "tok", timeoutMs: 120 });
			const start = Date.now();
			await assert.rejects(() => api.getIssueSummary("DEMO-1"), /超时/);
			assert.ok(Date.now() - start < 3000);
		},
	);
});
