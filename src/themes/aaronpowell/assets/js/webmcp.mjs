// WebMCP tools for aaron-powell.com.
// Read-only tools backed by the Hugo-generated public catalog (/webmcp/index.json)
// and the Pagefind index. Loaded only when the browser exposes document.modelContext.

export const RESPONSE_CHAR_LIMIT = 4000;
export const DEFAULT_LIMIT = 5;
export const MAX_LIMIT = 10;

const READ_ONLY = { readOnlyHint: true };

export class ToolError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "ToolError";
        this.code = code;
    }
}

function paginationProperties({ defaultLimit = DEFAULT_LIMIT, maxLimit = MAX_LIMIT } = {}) {
    return {
        limit: {
            type: "integer",
            minimum: 1,
            maximum: maxLimit,
            default: defaultLimit,
            description: `Maximum number of items to return (1-${maxLimit}, default ${defaultLimit}). Responses may return fewer to stay within ${RESPONSE_CHAR_LIMIT} characters.`,
        },
        offset: {
            type: "integer",
            minimum: 0,
            default: 0,
            description: "Continuation cursor. Pass nextOffset from the previous response unchanged, with the same filters.",
        },
    };
}

export function validateInput(schema, input) {
    let value = input ?? {};
    if (typeof value === "string") {
        try {
            value = value.trim() ? JSON.parse(value) : {};
        } catch {
            throw new ToolError("invalid_input", "Input must be a JSON object.");
        }
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new ToolError("invalid_input", "Input must be an object.");
    }

    const properties = schema.properties ?? {};
    for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) {
            throw new ToolError("invalid_input", `Unknown argument "${key}". Allowed: ${Object.keys(properties).join(", ") || "none"}.`);
        }
    }

    const result = {};
    for (const [key, prop] of Object.entries(properties)) {
        let v = value[key];
        if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) {
            if ((schema.required ?? []).includes(key)) {
                throw new ToolError("invalid_input", `Missing required argument "${key}".`);
            }
            if (Object.hasOwn(prop, "default")) {
                result[key] = prop.default;
            }
            continue;
        }

        if (prop.type === "string") {
            if (typeof v !== "string") {
                throw new ToolError("invalid_input", `"${key}" must be a string.`);
            }
            v = v.trim();
            if (prop.minLength && v.length < prop.minLength) {
                throw new ToolError("invalid_input", `"${key}" must be at least ${prop.minLength} characters.`);
            }
            if (prop.maxLength && v.length > prop.maxLength) {
                throw new ToolError("invalid_input", `"${key}" must be at most ${prop.maxLength} characters.`);
            }
            if (prop.enum) {
                const match = prop.enum.find((option) => option.toLowerCase() === v.toLowerCase());
                if (!match) {
                    throw new ToolError("invalid_input", `"${key}" must be one of: ${prop.enum.join(", ")}.`);
                }
                v = match;
            }
        } else if (prop.type === "integer") {
            if (!Number.isInteger(v)) {
                throw new ToolError("invalid_input", `"${key}" must be an integer.`);
            }
            if (prop.minimum !== undefined && v < prop.minimum) {
                throw new ToolError("invalid_input", `"${key}" must be >= ${prop.minimum}.`);
            }
            if (prop.maximum !== undefined && v > prop.maximum) {
                throw new ToolError("invalid_input", `"${key}" must be <= ${prop.maximum}.`);
            }
        }
        result[key] = v;
    }
    return result;
}

export function errorResponse(error) {
    const code = error instanceof ToolError ? error.code : "internal_error";
    const message = error?.message || "Unexpected error.";
    return JSON.stringify({ ok: false, error: { code, message } });
}

/**
 * Serialises a page of results within RESPONSE_CHAR_LIMIT.
 * cursors[i] is the offset that resumes at items[i]; it becomes nextOffset
 * when items are dropped so continuation never skips a record.
 */
export function buildListResponse({ items, cursors, hasMore, nextOffset, meta = {}, optionalFields = [], limit = RESPONSE_CHAR_LIMIT }) {
    let list = items;
    let trimmed = false;
    let more = hasMore;
    let next = hasMore ? nextOffset : null;
    const render = () => JSON.stringify({ ok: true, ...meta, count: list.length, hasMore: more, nextOffset: next, trimmed, items: list });

    let text = render();
    for (const field of optionalFields) {
        if (text.length <= limit) {
            break;
        }
        list = list.map(({ [field]: _omitted, ...rest }) => rest);
        trimmed = true;
        text = render();
    }
    while (text.length > limit && list.length > 0) {
        list = list.slice(0, -1);
        more = true;
        next = cursors[list.length];
        trimmed = true;
        text = render();
    }
    return text;
}

function paginate(records, { offset, limit }, mapItem, extra = {}) {
    const page = records.slice(offset, offset + limit);
    const hasMore = offset + limit < records.length;
    return buildListResponse({
        items: page.map(mapItem),
        cursors: page.map((_, i) => offset + i),
        hasMore,
        nextOffset: offset + page.length,
        meta: { total: records.length, ...extra.meta },
        optionalFields: extra.optionalFields,
    });
}

function abortError(signal) {
    return signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function isAbort(error, signal) {
    return error?.name === "AbortError" || Boolean(signal?.aborted);
}

export function withSignal(promise, signal) {
    if (!signal) {
        return promise;
    }
    if (signal.aborted) {
        return Promise.reject(abortError(signal));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(abortError(signal));
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            }
        );
    });
}

// Shares one in-flight load between callers; a failed load can be retried.
export function createLoader(load) {
    let pending = null;
    return (signal) => {
        if (!pending) {
            pending = Promise.resolve()
                .then(load)
                .catch((error) => {
                    pending = null;
                    throw error;
                });
        }
        return withSignal(pending, signal);
    };
}

export function normalizePath(url, base = globalThis.location?.href ?? "https://localhost/") {
    try {
        let path = new URL(url, base).pathname.replace(/index\.html$/, "");
        if (!path.endsWith("/")) {
            path += "/";
        }
        return decodeURIComponent(path).toLowerCase();
    } catch {
        return "";
    }
}

function stripHtml(value) {
    return String(value ?? "")
        .replace(/<[^>]*>/g, "")
        .replace(/&nbsp;/g, " ")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&")
        .replace(/\s+/g, " ")
        .trim();
}

function byDateDesc(a, b) {
    return b.date.localeCompare(a.date) || a.title.localeCompare(b.title);
}

export function prepareCatalog(raw, base) {
    const posts = (raw.posts ?? []).map((post) => ({ ...post, tags: post.tags ?? [], path: normalizePath(post.url, base) })).sort(byDateDesc);
    const byPath = new Map(posts.map((post) => [post.path, post]));

    const tags = (raw.tags ?? []).map((tag) => ({ ...tag, slug: normalizePath(tag.url, base).split("/").filter(Boolean).pop() }));
    const tagBySlug = new Map(tags.map((tag) => [tag.slug, tag]));
    const tagByName = new Map(tags.map((tag) => [tag.name.toLowerCase(), tag]));
    const findTag = (value) => {
        const v = value.toLowerCase();
        return tagByName.get(v) ?? tagBySlug.get(v) ?? tagBySlug.get(v.replace(/\s+/g, "-"));
    };

    const series = new Map();
    for (const post of [...posts].reverse()) {
        if (!post.series) {
            continue;
        }
        const key = post.series.toLowerCase();
        if (!series.has(key)) {
            series.set(key, { series: post.series, title: post.seriesTitle, parts: [] });
        }
        series.get(key).parts.push(post);
    }

    return {
        posts,
        byPath,
        tags,
        findTag,
        series,
        talks: (raw.talks ?? []).map((talk) => ({ ...talk, tags: talk.tags ?? [], path: normalizePath(talk.url, base) })),
        engagements: [...(raw.engagements ?? [])].sort((a, b) => b.date.localeCompare(a.date)),
        social: raw.social ?? [],
        bio: raw.bio ?? null,
    };
}

function postSummary(post) {
    const item = { title: post.title, url: post.url, date: post.date, tags: post.tags };
    if (post.series) {
        item.series = post.series;
    }
    if (post.description) {
        item.description = post.description;
    }
    return item;
}

function textMatches(query, ...fields) {
    if (!query) {
        return true;
    }
    const haystack = fields.flat().filter(Boolean).join(" ").toLowerCase();
    return query
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
        .every((term) => haystack.includes(term));
}

export function keywordSearch(posts, query) {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    return posts
        .map((post) => {
            const title = post.title.toLowerCase();
            const tags = post.tags.join(" ").toLowerCase();
            const description = (post.description ?? "").toLowerCase();
            let score = 0;
            for (const term of terms) {
                const termScore = (title.includes(term) ? 3 : 0) + (tags.includes(term) ? 2 : 0) + (description.includes(term) ? 1 : 0);
                if (termScore === 0) {
                    return null;
                }
                score += termScore;
            }
            return { post, score };
        })
        .filter(Boolean)
        .sort((a, b) => b.score - a.score || byDateDesc(a.post, b.post))
        .map(({ post }) => post);
}

async function fetchJSON(url, fetchImpl, signal) {
    const response = await fetchImpl(url, { credentials: "same-origin", signal });
    if (!response.ok) {
        throw new ToolError("catalog_unavailable", `Failed to load ${url} (HTTP ${response.status}).`);
    }
    return response.json();
}

export function createTools(options = {}, deps = {}) {
    const doc = deps.document ?? globalThis.document;
    const base = deps.base ?? globalThis.location?.href;
    const now = deps.now ?? (() => new Date());
    const fetchImpl = deps.fetch ?? ((...args) => globalThis.fetch(...args));

    const catalog = createLoader(async () => {
        const raw = deps.loadCatalog ? await deps.loadCatalog() : await fetchJSON(options.catalogURL, fetchImpl);
        return prepareCatalog(raw, base);
    });

    const pagefind = createLoader(
        deps.loadPagefind ??
            (async () => {
                if (!options.pagefindURL) {
                    throw new Error("Pagefind is not configured.");
                }
                const module = await import(/* webpackIgnore: true */ options.pagefindURL);
                await module.init?.();
                return module;
            })
    );

    const tool = (name, description, properties, required, handler) => {
        const inputSchema = { type: "object", properties, required, additionalProperties: false };
        return {
            name,
            description,
            inputSchema,
            annotations: READ_ONLY,
            execute: async (input, context) => {
                const signal = typeof AbortSignal !== "undefined" && context instanceof AbortSignal ? context : context?.signal;
                try {
                    const args = validateInput(inputSchema, input);
                    return await handler(args, signal);
                } catch (error) {
                    if (isAbort(error, signal)) {
                        throw error;
                    }
                    return errorResponse(error);
                }
            },
        };
    };

    const query = { type: "string", maxLength: 200, description: "Optional case-insensitive text filter." };

    async function searchWithPagefind(data, input, signal) {
        let search;
        try {
            search = await (await pagefind(signal)).search(input.query);
        } catch (error) {
            if (isAbort(error, signal)) {
                throw error;
            }
            return null;
        }

        // Pagefind can index preview-only pages, so only return candidates present in the public catalog.
        // The cursor counts Pagefind candidates, not returned items.
        const found = [];
        const results = search?.results ?? [];
        for (let i = input.offset; i < results.length && found.length <= input.limit; i++) {
            const hit = await withSignal(results[i].data(), signal);
            const post = data.byPath.get(normalizePath(hit.url, base));
            if (!post) {
                continue;
            }
            const headings = (hit.sub_results ?? [])
                .filter((sub) => sub.url?.includes("#") && sub.title && sub.title !== post.title)
                .slice(0, 3)
                .map((sub) => ({ title: stripHtml(sub.title), url: new URL(sub.url, post.url).href }));
            const item = { title: post.title, url: post.url, date: post.date, tags: post.tags, excerpt: stripHtml(hit.excerpt) };
            if (headings.length) {
                item.headings = headings;
            }
            found.push({ cursor: i, item });
        }
        const page = found.slice(0, input.limit);
        const hasMore = found.length > input.limit;
        return buildListResponse({
            items: page.map((f) => f.item),
            cursors: page.map((f) => f.cursor),
            hasMore,
            nextOffset: hasMore ? found[input.limit].cursor : null,
            meta: { query: input.query, engine: "pagefind" },
            optionalFields: ["headings", "excerpt"],
        });
    }

    return [
        tool(
            "search-posts",
            "Full-text search of Aaron Powell's published blog posts. Returns ranked posts with excerpts and links to matching sections.",
            {
                query: { type: "string", minLength: 2, maxLength: 200, description: "Search terms." },
                ...paginationProperties(),
            },
            ["query"],
            async (input, signal) => {
                const data = await catalog(signal);
                const result = await searchWithPagefind(data, input, signal);
                if (result) {
                    return result;
                }
                return paginate(keywordSearch(data.posts, input.query), input, postSummary, {
                    meta: { query: input.query, engine: "catalog-keyword" },
                    optionalFields: ["description"],
                });
            }
        ),
        tool(
            "list-posts",
            "List published blog posts filtered by tag, series, year or title/description text. Newest first by default. Use list-tags or list-series to discover filter values.",
            {
                tag: { type: "string", maxLength: 100, description: 'Tag name or slug, e.g. "dotnet" or "github-copilot".' },
                series: { type: "string", maxLength: 100, description: 'Series id from list-series, e.g. "home-grown-iot".' },
                year: { type: "integer", minimum: 2000, maximum: 2100, description: "Publication year." },
                query,
                sort: { type: "string", enum: ["newest", "oldest"], default: "newest", description: "Publication date order." },
                ...paginationProperties(),
            },
            [],
            async (input, signal) => {
                const data = await catalog(signal);
                let tag = null;
                if (input.tag) {
                    tag = data.findTag(input.tag);
                    if (!tag) {
                        throw new ToolError("unknown_tag", `No published posts use the tag "${input.tag}". Use list-tags to find tags.`);
                    }
                }
                const seriesKey = input.series?.toLowerCase();
                if (seriesKey && !data.series.has(seriesKey)) {
                    throw new ToolError("unknown_series", `No published series "${input.series}". Use list-series to find series.`);
                }
                let posts = data.posts.filter(
                    (post) =>
                        (!tag || post.tags.some((t) => data.findTag(t) === tag)) &&
                        (!seriesKey || post.series?.toLowerCase() === seriesKey) &&
                        (!input.year || post.date.startsWith(`${input.year}-`)) &&
                        textMatches(input.query, post.title, post.description)
                );
                if (input.sort === "oldest") {
                    posts = [...posts].reverse();
                }
                return paginate(posts, input, postSummary, { optionalFields: ["description"] });
            }
        ),
        tool(
            "list-tags",
            "List tags used by published blog posts, with post counts and first/latest publication dates. Most used first by default.",
            {
                query,
                sort: { type: "string", enum: ["count", "latest", "name"], default: "count", description: "Order by post count, most recent use, or name." },
                ...paginationProperties({ defaultLimit: 10, maxLimit: 25 }),
            },
            [],
            async (input, signal) => {
                const data = await catalog(signal);
                const sorters = {
                    count: (a, b) => b.count - a.count || a.name.localeCompare(b.name),
                    latest: (a, b) => b.latest.localeCompare(a.latest) || b.count - a.count,
                    name: (a, b) => a.name.localeCompare(b.name),
                };
                const tags = data.tags.filter((tag) => textMatches(input.query, tag.name, tag.slug)).sort(sorters[input.sort]);
                return paginate(tags, input, ({ name, url, count, first, latest }) => ({ name, url, count, first, latest }));
            }
        ),
        tool(
            "list-series",
            "List multi-part blog post series with part counts and first/latest parts. Use list-posts with series and sort=oldest to read the parts in order.",
            { query, ...paginationProperties() },
            [],
            async (input, signal) => {
                const data = await catalog(signal);
                const series = [...data.series.values()]
                    .filter((s) => textMatches(input.query, s.series, s.title, s.parts.map((p) => p.title)))
                    .sort((a, b) => b.parts.at(-1).date.localeCompare(a.parts.at(-1).date));
                return paginate(series, input, ({ series: id, title, parts }) => {
                    const item = { series: id };
                    if (title) {
                        item.title = title;
                    }
                    return {
                        ...item,
                        parts: parts.length,
                        first: { title: parts[0].title, url: parts[0].url, date: parts[0].date },
                        latest: { title: parts.at(-1).title, url: parts.at(-1).url, date: parts.at(-1).date },
                    };
                });
            }
        ),
        tool(
            "get-current-page",
            "Describe the page open in this tab: metadata, section headings, series position and related published posts that share tags.",
            {},
            [],
            async (_input, signal) => {
                const data = await catalog(signal);
                const url = doc?.location?.href ?? base;
                const path = normalizePath(url, base);
                const post = data.byPath.get(path);
                const talk = post ? null : data.talks.find((t) => t.path === path);
                const page = {
                    ok: true,
                    url,
                    type: post ? "post" : talk ? "talk" : "page",
                    title: post?.title ?? talk?.title ?? doc?.querySelector?.("h1")?.textContent?.trim() ?? doc?.title ?? "",
                };

                if (post) {
                    Object.assign(page, { date: post.date, tags: post.tags, readingTime: post.readingTime, description: post.description });
                    if (post.series) {
                        const parts = data.series.get(post.series.toLowerCase())?.parts ?? [];
                        const index = parts.indexOf(post);
                        const link = (p) => (p ? { title: p.title, url: p.url } : null);
                        page.series = { series: post.series, part: index + 1, of: parts.length, previous: link(parts[index - 1]), next: link(parts[index + 1]) };
                    }
                } else if (talk) {
                    Object.assign(page, { tags: talk.tags, duration: talk.duration, abstract: talk.abstract });
                }

                const pageUrl = String(url).split("#")[0];
                const headings = [...(doc?.querySelectorAll?.(".article-content h2[id], .article-content h3[id]") ?? [])]
                    .slice(0, 20)
                    .map((h) => ({ level: Number(h.tagName.slice(1)), title: h.textContent.trim(), url: `${pageUrl}#${h.id}` }));
                if (headings.length) {
                    page.headings = headings;
                }

                const tags = new Set((post?.tags ?? talk?.tags ?? []).map((t) => t.toLowerCase()));
                if (tags.size) {
                    const related = data.posts
                        .filter((p) => p !== post)
                        .map((p) => ({ p, shared: p.tags.filter((t) => tags.has(t.toLowerCase())).length }))
                        .filter((r) => r.shared > 0)
                        .sort((a, b) => b.shared - a.shared || byDateDesc(a.p, b.p))
                        .slice(0, 5)
                        .map(({ p }) => ({ title: p.title, url: p.url, date: p.date }));
                    if (related.length) {
                        page.related = related;
                    }
                }

                let text = JSON.stringify(page);
                for (const field of ["related", "headings", "description", "abstract"]) {
                    if (text.length <= RESPONSE_CHAR_LIMIT) {
                        break;
                    }
                    delete page[field];
                    page.trimmed = true;
                    text = JSON.stringify(page);
                }
                return text;
            }
        ),
        tool(
            "list-talks",
            "List the conference talks and workshops Aaron offers, with abstracts, tags and durations. For dated appearances use list-speaking-engagements.",
            {
                query,
                tag: { type: "string", maxLength: 100, description: 'Talk tag, e.g. "graphql".' },
                ...paginationProperties(),
            },
            [],
            async (input, signal) => {
                const data = await catalog(signal);
                const tag = input.tag?.toLowerCase();
                const talks = data.talks
                    .filter((talk) => (!tag || talk.tags.some((t) => t.toLowerCase() === tag)) && textMatches(input.query, talk.title, talk.abstract, talk.tags))
                    .sort((a, b) => a.title.localeCompare(b.title));
                return paginate(talks, input, ({ title, url, tags, duration, audience, abstract }) => ({ title, url, tags, duration, audience, abstract }), {
                    optionalFields: ["abstract"],
                });
            }
        ),
        tool(
            "list-speaking-engagements",
            "List dated speaking appearances recorded on the site (event, session name, date and link). This is a historical record and may not include every appearance.",
            {
                when: { type: "string", enum: ["all", "upcoming", "past"], default: "all", description: "Filter relative to today. Upcoming are soonest first; others newest first." },
                year: { type: "integer", minimum: 2000, maximum: 2100, description: "Year of the engagement." },
                query,
                ...paginationProperties(),
            },
            [],
            async (input, signal) => {
                const data = await catalog(signal);
                const today = now().toISOString().slice(0, 10);
                let engagements = data.engagements.filter(
                    (e) =>
                        (input.when === "all" || (input.when === "upcoming" ? e.date >= today : e.date < today)) &&
                        (!input.year || e.date.startsWith(`${input.year}-`)) &&
                        textMatches(input.query, e.name, e.event)
                );
                if (input.when === "upcoming") {
                    engagements = [...engagements].reverse();
                }
                return paginate(engagements, input, ({ date, name, event, link }) => ({ date, name, event, link }), { meta: { today } });
            }
        ),
        tool(
            "get-social-links",
            "Get Aaron Powell's official social media and profile links (e.g. GitHub, LinkedIn, Bluesky, Mastodon, YouTube).",
            {
                platform: { type: "string", maxLength: 50, description: 'Optional platform filter, e.g. "github" or "linkedin".' },
            },
            [],
            async (input, signal) => {
                const data = await catalog(signal);
                const platform = input.platform?.toLowerCase();
                const links = data.social.filter((link) => !platform || link.platform.toLowerCase() === platform || link.name.toLowerCase().includes(platform));
                if (platform && !links.length) {
                    throw new ToolError("unknown_platform", `No social link for "${input.platform}". Available: ${data.social.map((l) => l.platform).join(", ")}.`);
                }
                return JSON.stringify({ ok: true, count: links.length, items: links });
            }
        ),
        tool(
            "get-presenter-bio",
            "Get Aaron Powell's presenter bio for event organisers: name, pronouns, tagline, short and/or long bio, headshot URLs and speaking page.",
            {
                length: { type: "string", enum: ["short", "long", "both"], default: "both", description: "Which bio text to include." },
            },
            [],
            async (input, signal) => {
                const data = await catalog(signal);
                if (!data.bio) {
                    throw new ToolError("bio_unavailable", "No presenter bio is published on this site.");
                }
                const { short, long, ...rest } = data.bio;
                const bio = { ok: true, ...rest };
                if (input.length !== "long") {
                    bio.short = short;
                }
                if (input.length !== "short") {
                    bio.long = long;
                }
                return JSON.stringify(bio);
            }
        ),
    ];
}

export async function registerWebMCPTools(api, options = {}, deps = {}) {
    const controller = new AbortController();
    const tools = createTools(options, deps);
    try {
        for (const tool of tools) {
            await api.registerTool(tool, { signal: controller.signal });
        }
    } catch (error) {
        controller.abort();
        throw error;
    }
    return { tools: tools.map((t) => t.name), unregister: () => controller.abort() };
}
