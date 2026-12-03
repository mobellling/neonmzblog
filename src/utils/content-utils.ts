import { type CollectionEntry, getCollection } from "astro:content";
import I18nKey from "@i18n/i18nKey";
import { i18n } from "@i18n/translation";
import { getCategoryUrl } from "@utils/url-utils.ts";

async function getRawAboutMultiLanguage() {
	const allLanguages = await getCollection("about");

	return allLanguages; //.filter((entry) => entry.id.startsWith("about/"));
}

export async function getAboutMultiLanguage(): Promise<
	CollectionEntry<"about">[]
> {
	const allAboutPages = await getRawAboutMultiLanguage();
	const languages = allAboutPages.map((entry) => entry.id);
	for (let i = 0; i < allAboutPages.length - 1; i++) {
		allAboutPages[i].data.languages = languages;
	}
	return allAboutPages;
}

export async function getStatusPages(): Promise<CollectionEntry<"http">[]> {
	const statusPages = await getCollection("http");

	return statusPages;
}

// // Retrieve posts and sort them by publication date
// Naming aligned with PR #29 (Mobell / mobellling/neonmzblog):
// locked posts are simply the negated public filter.
function isPublicPost({
	data,
}: Pick<CollectionEntry<"posts">, "data">): boolean {
	// Encrypted posts live in the same collection; never expose them through
	// listings, prev/next, tags or categories.
	const unlocked = !data.algorithm || data.algorithm.toLowerCase() === "none";
	return (import.meta.env.PROD ? data.draft !== true : true) && unlocked;
}

async function getRawSortedPosts() {
	const allBlogPosts = await getCollection("posts", isPublicPost);

	const sorted = allBlogPosts.sort((a, b) => {
		const dateA = new Date(a.data.published);
		const dateB = new Date(b.data.published);
		return dateA > dateB ? -1 : 1;
	});
	return sorted;
}

let _getSortedPosts = async () => {
	const sorted = await getRawSortedPosts();

	for (let i = 1; i < sorted.length; i++) {
		sorted[i].data.nextSlug = sorted[i - 1].id;
		sorted[i].data.nextTitle = sorted[i - 1].data.title;
	}
	for (let i = 0; i < sorted.length - 1; i++) {
		sorted[i].data.prevSlug = sorted[i + 1].id;
		sorted[i].data.prevTitle = sorted[i + 1].data.title;
	}
	if (import.meta.env.PROD) _getSortedPosts = async () => sorted;

	return sorted;
};
export async function getSortedPosts(): Promise<CollectionEntry<"posts">[]> {
	return await _getSortedPosts();
}

export type PostForList = {
	slug: string;
	data: CollectionEntry<"posts">["data"];
};
export async function getSortedPostsList(): Promise<PostForList[]> {
	const sortedFullPosts = await getRawSortedPosts();

	// delete post.body
	const sortedPostsList = sortedFullPosts.map((post) => ({
		slug: post.id,
		data: post.data,
	}));

	return sortedPostsList;
}
export type Tag = {
	name: string;
	count: number;
};

export async function getTagList(): Promise<Tag[]> {
	const allBlogPosts = await getCollection("posts", isPublicPost);

	const countMap: { [key: string]: number } = {};
	allBlogPosts.forEach((post: { data: { tags: string[] } }) => {
		post.data.tags.forEach((tag: string) => {
			if (!countMap[tag]) countMap[tag] = 0;
			countMap[tag]++;
		});
	});

	// sort tags
	const keys: string[] = Object.keys(countMap).sort((a, b) => {
		return a.toLowerCase().localeCompare(b.toLowerCase());
	});

	return keys.map((key) => ({ name: key, count: countMap[key] }));
}

export type Category = {
	name: string;
	count: number;
	I18nKey: string;
	url: string;
};

export async function getCategoryList(): Promise<Category[]> {
	const allBlogPosts = await getCollection("posts", isPublicPost);
	const count: { [key: string]: { count: number; I18nKey: string } } = {};
	allBlogPosts.forEach((post: { data: { category: string | null } }) => {
		if (!post.data.category) {
			const ucKey = i18n(I18nKey.uncategorized);
			count[ucKey] ??= { count: 0, I18nKey: I18nKey.uncategorized };
			count[ucKey].count += 1;
			return;
		}

		const categoryName =
			typeof post.data.category === "string"
				? post.data.category.trim()
				: String(post.data.category).trim();

		count[categoryName] ??= { count: 0, I18nKey: "" };
		count[categoryName].count += 1;
	});

	const lst = Object.keys(count).sort((a, b) => {
		return a.toLowerCase().localeCompare(b.toLowerCase());
	});

	const ret: Category[] = [];
	for (const c of lst) {
		ret.push({
			name: c,
			count: count[c].count,
			I18nKey: count[c].I18nKey,
			url: getCategoryUrl(c),
		});
	}
	return ret;
}
