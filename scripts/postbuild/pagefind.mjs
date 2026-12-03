import { execFileSync } from "node:child_process";

execFileSync("pagefind", ["--site", "dist"], {
	stdio: "inherit",
	shell: process.platform === "win32",
});