import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { constants as constants$1 } from "node:os";
// src/relay.ts
function join(one, other) {
	one.pipe(other);
	one.on("error", () => other.destroy());
	one.on("close", () => {
		other.destroySoon();
	});
}
function listen(port, socket) {
	return new Promise((resolve, reject) => {
		const server = createServer((incoming) => {
			if (socket === void 0) {
				incoming.end();
				return;
			}
			const outgoing = connect(socket);
			join(incoming, outgoing);
			join(outgoing, incoming);
		});
		server.once("error", reject);
		server.unref();
		server.listen(port, "127.0.0.1", resolve);
	});
}
function connects(host, port) {
	return new Promise((resolve) => {
		const attempt = connect({
			host,
			port,
			timeout: 2e3
		});
		const done = (connected) => () => {
			attempt.destroy();
			resolve(connected);
		};
		attempt.on("connect", done(true));
		attempt.on("error", done(false));
		attempt.on("timeout", done(false));
	});
}
async function check(port) {
	await listen(port);
	if (!await connects("127.0.0.1", port)) throw new Error("the local network does not work");
	if (await connects("1.1.1.1", 443)) throw new Error("the internet is within reach");
	if (readFileSync("/proc/1/environ").length > 0) throw new Error("the sandbox shows its own process's environment");
	const nested = spawnSync("/usr/bin/unshare", ["--user", "/usr/bin/true"], { timeout: 1e4 });
	if (nested.error) throw nested.error;
	if (nested.status === 0) throw new Error("a program can start a sandbox of its own");
}
async function run(port, socket, program, args) {
	await listen(port, socket);
	return new Promise((resolve, reject) => {
		spawn(program, args, { stdio: "inherit" }).on("error", reject).on("exit", (code, signal) => {
			resolve(code ?? 128 + constants$1.signals[signal]);
		});
	});
}
var [port = "", socket, program, ...args] = process.argv.slice(2);
try {
	if (socket === void 0 || program === void 0) await check(Number(port));
	else process.exitCode = await run(Number(port), socket, program, args);
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
}
export {};
