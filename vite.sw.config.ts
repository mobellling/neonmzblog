import { defineConfig } from "vite";

/**
 * Service Worker 的编译配置（从 packages/sw-ts/vite.config.ts 移植）。
 *
 * SW 必须是 IIFE：运行时不能 import，且老 Safari 不支持 type:'module' 注册。
 * terser 最高强度压缩（passes:10 + unsafe 系列 + toplevel mangle）——
 * esbuild 的 minifier 弱一档，同样的源码体积会大不少。
 *
 * 只负责 sw.js；register.ts 由 Astro/Vite 随页面正常打包，不走此配置。
 *
 * 构建：scripts/postbuild/generate-sw.mjs 调用 vite build（programmatic API）
 * 生成 dist/sw.js，随后遍历 dist 生成 _hash 清单。
 */
export default defineConfig({
	build: {
		target: "es2022",
		outDir: "dist",
		// dist 由 astro 构建产出，绝不能被 vite 清空
		emptyOutDir: false,
		sourcemap: false,
		reportCompressedSize: true,
		cssMinify: false,

		// —— 最高等级压缩 ——
		minify: "terser",
		terserOptions: {
			ecma: 2022,
			compress: {
				passes: 10,
				sequences: true,
				// 让引擎用整数代替布尔做短路判断（体积更小）
				booleans_as_integers: true,
				drop_debugger: true,
				drop_console: true,
				// unsafe 系列：假设代码不使用 getter 副作用 / 不依赖原型链动态特性
				unsafe: true,
				unsafe_arrows: true,
				unsafe_comps: true,
				unsafe_math: true,
				unsafe_methods: true,
				unsafe_proto: true,
				unsafe_regexp: true,
				unsafe_undefined: true,
				pure_getters: true,
				module: true,
				toplevel: true,
				top_retain: [],
				hoist_funs: true,
				hoist_props: true,
				hoist_vars: true,
				if_return: true,
				inline: 3,
				join_vars: true,
				collapse_vars: true,
				reduce_funcs: true,
				reduce_vars: true,
				side_effects: true,
				switches: true,
				keep_fargs: false,
				keep_classnames: false,
				arguments: true,
				arrows: true,
				evaluate: true,
				comparisons: true,
				conditionals: true,
				dead_code: true,
				directives: true,
			},
			mangle: {
				toplevel: true,
				module: true,
				eval: true,
				safari10: false,
				keep_fnames: false,
				// 只压缩下划线开头的「私有」属性，避免破坏公开字段名
				properties: { regex: /^__?[a-z]/, reserved: [], keep_quoted: false },
			},
			format: {
				comments: false,
				ascii_only: false,
				ecma: 2022,
				semicolons: true,
				webkit: false,
			},
		},

		lib: {
			entry: "src/sw/sw.ts",
			formats: ["iife"],
			name: "SW",
			fileName: () => "sw",
		},

		rollupOptions: {
			// 关键：不 external 任何东西 —— 依赖全部内联
			external: [],
			output: {
				entryFileNames: "sw.js",
				inlineDynamicImports: true,
				generatedCode: {
					constBindings: true,
					objectShorthand: true,
					arrowFunctions: true,
					reservedNamesAsProps: false,
				},
			},
			treeshake: {
				moduleSideEffects: false,
				propertyReadSideEffects: false,
				tryCatchDeletion: true,
				unknownGlobalSideEffects: false,
			},
		},
	},
});
