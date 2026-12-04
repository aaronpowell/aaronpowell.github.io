import { test } from "node:test";
import assert from "node:assert/strict";
import { buildListResponse, createTools, registerWebMCPTools, validateInput } from "../src/themes/aaronpowell/assets/js/webmcp.mjs";

const BASE = "https://www.aaron-powell.com/";

function post(slug, date, extra = {}) {
    return { url: `${BASE}posts/${slug}/`, title: `Post ${slug}`, date, description: `About ${slug}`, tags: ["dotnet"], readingTime: 3, ...extra };
}

const catalog = {
    posts: [
        post("a", "2024-01-01", { series: "iot", tags: ["dotnet", "IoT"] }),
        post("b", "2024-02-01", { series: "iot", tags: ["IoT"] }),
        post("c", "2023-05-01", { tags: ["javascript"] }),
        post("d", "2022-05-01", { title: "Searching with GraphQL" }),
    ],
    tags: [
        { name: "dotnet", url: `${BASE}tags/dotnet/`, count: 2, first: "2022-05-01", latest: "2024-01-01" },
        { name: "IoT", url: `${BASE}tags/iot/`, count: 2, first: "2024-01-01", latest: "2024-02-01" },
        { name: "javascript", url: `${BASE}tags/javascript/`, count: 1, first: "2023-05-01", latest: "2023-05-01" },
    ],
    talks: [],
    engagements: [
        { date: "2025-01-01", name: "Past talk", event: "Conf A", link: "" },
        { date: "2030-01-01", name: "Future talk", event: "Conf B", link: "" },
    ],
    social: [
        { name: "GitHub", platform: "github", url: "https://github.com/aaronpowell" },
        { name: "LinkedIn", platform: "linkedin", url: "https://www.linkedin.com/in/powell-aaron/" },
    ],
    bio: { name: "Aaron Powell", pronouns: "he/him", short: "Short bio.", long: "Long bio." },
};

function tools(deps = {}) {
    const list = createTools({}, { base: BASE, loadCatalog: async () => catalog, loadPagefind: async () => { throw new Error("no pagefind"); }, ...deps });
    return Object.fromEntries(list.map((t) => [t.name, t]));
}

const run = async (tool, input) => JSON.parse(await tool.execute(input, {}));

test("validateInput applies defaults, normalises enums and rejects bad input", () => {
    const schema = {
        properties: { q: { type: "string", minLength: 2 }, sort: { type: "string", enum: ["newest", "oldest"], default: "newest" }, limit: { type: "integer", minimum: 1, maximum: 10, default: 5 } },
        required: ["q"],
    };
    assert.deepEqual(validateInput(schema, { q: " hi ", sort: "OLDEST" }), { q: "hi", sort: "oldest", limit: 5 });
    assert.throws(() => validateInput(schema, { q: "hi", extra: 1 }), /Unknown argument/);
    assert.throws(() => validateInput(schema, {}), /Missing required/);
    assert.throws(() => validateInput(schema, { q: "hi", limit: 11 }), /<= 10/);
    assert.throws(() => validateInput(schema, { q: "hi", limit: 1.5 }), /integer/);
});

test("buildListResponse drops optional fields, then items, keeping a resumable cursor", () => {
    const items = Array.from({ length: 5 }, (_, i) => ({ id: i, body: "x".repeat(900) }));
    const text = buildListResponse({ items, cursors: [10, 11, 12, 13, 14], hasMore: false, nextOffset: 15, optionalFields: ["body"], limit: 100 });
    const result = JSON.parse(text);
    assert.ok(text.length <= 100);
    assert.equal(result.trimmed, true);
    assert.equal(result.items[0].body, undefined);
    assert.equal(result.hasMore, true);
    assert.equal(result.nextOffset, 10 + result.items.length);
});

test("list-posts filters by tag and series and paginates", async () => {
    const { "list-posts": listPosts } = tools();
    const byTag = await run(listPosts, { tag: "iot", sort: "oldest", limit: 1 });
    assert.equal(byTag.total, 2);
    assert.equal(byTag.items[0].title, "Post a");
    assert.equal(byTag.hasMore, true);
    const next = await run(listPosts, { tag: "iot", sort: "oldest", limit: 1, offset: byTag.nextOffset });
    assert.equal(next.items[0].title, "Post b");
    assert.equal(next.hasMore, false);

    const unknown = await run(listPosts, { series: "nope" });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.code, "unknown_series");
});

test("search-posts skips Pagefind hits not in the public catalog and cursors over candidates", async () => {
    const hits = ["posts/draft/", "posts/a/", "posts/draft2/", "posts/b/", "posts/c/"].map((path) => ({
        data: async () => ({ url: `/${path}`, excerpt: `<mark>hit</mark> ${path}`, sub_results: [] }),
    }));
    const { "search-posts": search } = tools({ loadPagefind: async () => ({ search: async () => ({ results: hits }) }) });

    const first = await run(search, { query: "hit", limit: 1 });
    assert.equal(first.engine, "pagefind");
    assert.deepEqual(first.items.map((i) => i.title), ["Post a"]);
    assert.equal(first.items[0].excerpt, "hit posts/a/");
    assert.equal(first.nextOffset, 3);

    const second = await run(search, { query: "hit", limit: 5, offset: first.nextOffset });
    assert.deepEqual(second.items.map((i) => i.title), ["Post b", "Post c"]);
    assert.equal(second.hasMore, false);
});

test("search-posts falls back to catalog keyword search without Pagefind", async () => {
    const result = await run(tools()["search-posts"], { query: "graphql" });
    assert.equal(result.engine, "catalog-keyword");
    assert.deepEqual(result.items.map((i) => i.title), ["Searching with GraphQL"]);
});

test("list-speaking-engagements splits upcoming and past", async () => {
    const t = tools({ now: () => new Date("2026-01-01T00:00:00Z") })["list-speaking-engagements"];
    assert.deepEqual((await run(t, { when: "upcoming" })).items.map((i) => i.name), ["Future talk"]);
    assert.deepEqual((await run(t, { when: "past" })).items.map((i) => i.name), ["Past talk"]);
});

test("get-social-links filters by platform and reports unknown platforms", async () => {
    const t = tools()["get-social-links"];
    assert.equal((await run(t, {})).count, 2);
    assert.deepEqual((await run(t, { platform: "GitHub" })).items.map((i) => i.url), ["https://github.com/aaronpowell"]);
    assert.equal((await run(t, { platform: "myspace" })).error.code, "unknown_platform");
});

test("get-presenter-bio returns the requested bio length", async () => {
    const t = tools()["get-presenter-bio"];
    const short = await run(t, { length: "short" });
    assert.equal(short.short, "Short bio.");
    assert.equal(short.long, undefined);
    assert.equal(short.pronouns, "he/him");
    const both = await run(t, {});
    assert.deepEqual([both.short, both.long], ["Short bio.", "Long bio."]);
});

test("tools rethrow cancellation instead of returning an error payload", async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(tools()["list-posts"].execute({}, controller.signal), { name: "AbortError" });
});

test("registerWebMCPTools unregisters everything when registration partially fails", async () => {
    const registered = [];
    const api = {
        registerTool(tool, { signal }) {
            if (registered.length === 2) {
                throw new Error("boom");
            }
            registered.push(tool.name);
            signal.addEventListener("abort", () => registered.splice(registered.indexOf(tool.name), 1));
        },
    };
    await assert.rejects(registerWebMCPTools(api, {}, { base: BASE, loadCatalog: async () => catalog }), /boom/);
    assert.deepEqual(registered, []);
});
