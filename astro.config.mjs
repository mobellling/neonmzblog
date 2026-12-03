import svelte from "@astrojs/svelte";
import { pluginCollapsibleSections } from "@expressive-code/plugin-collapsible-sections";
import { pluginLineNumbers } from "@expressive-code/plugin-line-numbers";
import swup from "@swup/astro";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";
import expressiveCode from "astro-expressive-code";
import icon from "astro-icon";
import rehypeAutolinkHeadings from "rehype-autolink-headings";
import rehypeComponents from "rehype-components";/* Render the custom directive content */
import rehypeKatex from "rehype-katex";
import rehypeSlug from "rehype-slug";
import remarkDirective from "remark-directive";/* Handle directives */
import remarkGithubAdmonitionsToDirectives from "remark-github-admonitions-to-directives";
import remarkMath from "remark-math";
import remarkSectionize from "remark-sectionize";
import rehypeExternalLinks from 'rehype-external-links';
import htmlMinifier from "astro-html-minifier-next";
import { iconifyBundlePlugin } from '@kirchdev/vite-plugin-iconify-bundle';
import { expressiveCodeConfig } from "./src/config.ts";
import { pluginCustomCopyButton } from "./src/plugins/expressive-code/custom-copy-button.js";
import { pluginLanguageBadge } from "./src/plugins/expressive-code/language-badge.ts";
import { AdmonitionComponent } from "./src/plugins/rehype-component-admonition.mjs";
import { GithubCardComponent } from "./src/plugins/rehype-component-github-card.mjs";
import { parseDirectiveNode } from "./src/plugins/remark-directive-rehype.js";
import { remarkExcerpt } from "./src/plugins/remark-excerpt.js";
import { remarkReadingTime } from "./src/plugins/remark-reading-time.mjs";

import sitemap from "@astrojs/sitemap";

import vue from "@astrojs/vue";
import { lockedBuild } from "./scripts/locked-build.mjs";

// const site =
// 	process.env.SITE ||
// 	(process.env.GITHUB_ACTIONS === "true"
// 		? "https://zjhcx.github.io"
// 		: "https://cx12.pages.dev");
// const base =
// 	process.env.SITE_BASE ||
// 	process.env.BASE_PATH ||
// 	(process.env.GITHUB_ACTIONS === "true" ? "/blog" : "/");

const site = "https://neonmz.github.io"

// https://astro.build/config
export default defineConfig({
    site,
    // base,
    trailingSlash: "ignore",
    integrations: [swup({
        theme: false,
        animationClass: "transition-swup-", // see https://swup.js.org/options/#animationselector
        // the default value `transition-` cause transition delay
        // when the Tailwind class `transition-all` is used
        containers: ["main", "#TOC-sidebar-wrapper"],
        smoothScrolling: true,
        cache: true,
        preload: true,
        ignore: (url) => url.startsWith("/locked/") || location.pathname.startsWith("/locked/"),
        accessibility: true,
        updateHead: false,
        updateBodyClass: false,
        globalInstance: true,
        }), icon({
        include: {
            "preprocess: vitePreprocess(),": ["*"],
            "fa6-brands": ["*"],
            "fa6-regular": ["*"],
            "fa6-solid": ["*"],
        },
        }), expressiveCode({
        themes: [expressiveCodeConfig.theme, expressiveCodeConfig.theme],
        plugins: [
            pluginCollapsibleSections(),
            pluginLineNumbers(),
            pluginLanguageBadge(),
            pluginCustomCopyButton(),
        ],
        defaultProps: {
            wrap: true,
            overridesByLang: {
                shellsession: {
                    showLineNumbers: false,
                },
            },
        },
        styleOverrides: {
            codeBackground: "var(--codeblock-bg)",
            borderRadius: "0.75rem",
            borderColor: "none",
            codeFontSize: "0.875rem",
            codeFontFamily:
                "'JetBrains Mono Variable', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
            codeLineHeight: "1.5rem",
            frames: {
                editorBackground: "var(--codeblock-bg)",
                terminalBackground: "var(--codeblock-bg)",
                terminalTitlebarBackground: "var(--codeblock-topbar-bg)",
                editorTabBarBackground: "var(--codeblock-topbar-bg)",
                editorActiveTabBackground: "none",
                editorActiveTabIndicatorBottomColor: "var(--primary)",
                editorActiveTabIndicatorTopColor: "none",
                editorTabBarBorderBottomColor: "var(--codeblock-topbar-bg)",
                terminalTitlebarBorderBottomColor: "none",
            },
            textMarkers: {
                delHue: 0,
                insHue: 180,
                markHue: 250,
            },
        },
        frames: {
            showCopyToClipboardButton: false,
        },
        }), svelte({
        compilerOptions: {
            experimental: {
                async: true,
            },
        },
        }), htmlMinifier({
            removeComments: true,
            collapseWhitespace: true,
            minifyCSS: true,
            minifyJS: true,
            minifySVG: true,
        }), sitemap({
            filter: (page) => !/^\/(http|locked)\//.test(new URL(page).pathname),
        }), vue(), lockedBuild()],
    markdown: {
        remarkPlugins: [
            remarkMath,
            remarkReadingTime,
            remarkExcerpt,
            remarkGithubAdmonitionsToDirectives,
            remarkDirective,
            remarkSectionize,
            parseDirectiveNode,
        ],
        rehypePlugins: [
            [rehypeExternalLinks, {
                target: '_blank',
                rel: ['noopener', 'noreferrer'],
            }],
            rehypeKatex,
            rehypeSlug,
            [
                rehypeComponents,
                {
                    components: {
                        github: GithubCardComponent,
                        note: (x, y) => AdmonitionComponent(x, y, "note"),
                        tip: (x, y) => AdmonitionComponent(x, y, "tip"),
                        important: (x, y) => AdmonitionComponent(x, y, "important"),
                        caution: (x, y) => AdmonitionComponent(x, y, "caution"),
                        warning: (x, y) => AdmonitionComponent(x, y, "warning"),
                    },
                },
            ],
            [
                rehypeAutolinkHeadings,
                {
                    behavior: "append",
                    properties: {
                        className: ["anchor"],
                    },
                    content: {
                        type: "element",
                        tagName: "span",
                        properties: {
                            className: ["anchor-icon"],
                            "data-pagefind-ignore": true,
                        },
                        children: [
                            {
                                type: "text",
                                value: "#",
                            },
                        ],
                    },
                },
            ],
        ],
    },
    vite: {
        plugins: [
            tailwindcss(),
            iconifyBundlePlugin({
                sourceDir: 'src',
                collections: ['material-symbols', 'fa6-solid', 'fa6-brands', 'fa6-regular'],
                extensions: ['.svelte'],
                runtime: '@iconify/svelte',
            }),
        ],
        build: {
            minify: "terser",
            sourcemap: false,
            terserOptions: {
                format: {
                    comments: false,
                },
                compress: {
                    drop_console: true,
                    drop_debugger: true,
                    passes: 2,
                },
            },
            assetsInlineLimit: 0,
            cssCodeSplit: false,
            cssMinify: 'lightningcss',
            rollupOptions: {
                onwarn(warning, warn) {
                    // temporarily suppress this warning
                    if (
                        warning.message.includes("is dynamically imported by") &&
                        warning.message.includes("but also statically imported by")
                    ) {
                        return;
                    }
                    // zod 4.6 源码里有 rollup 无法解析的注释标注，来自依赖本身，改不了
                    if (warning.code === "INVALID_ANNOTATION") {
                        return;
                    }
                    warn(warning);
                },
            },
        },
    },
});