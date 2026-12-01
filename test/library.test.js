import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assembleIssue, librarianJobs, monthNow, readIssue, refreshIssue, renderLibrary } from "../src/newspaper/library.js";
import { articlesFromIssue, desk, linkedArticles, weekStart } from "../src/newspaper/library-articles.js";
import { renderLibraryPage } from "../src/newspaper/library-page.js";
import { validScannerAction } from "../src/newspaper/library.js";

test("every LIBRARIAN job is included, including silent and failed runs, within the London month", () => {
  const jobs = [
    { id: "a", name: "librarian-digest-daily", enabled: true },
    { id: "b", name: "librarian-phone-triage", enabled: true },
    { id: "c", name: "reporter-morning", enabled: true },
  ];
  assert.equal(monthNow(new Date("2026-09-30T23:30:00Z")), "2026-10");
  const chosen = librarianJobs(jobs);
  const issue = assembleIssue("2026-10", chosen, {
    a: [{ action: "finished", runAtMs: Date.parse("2026-09-30T23:30:00Z"), status: "ok", summary: "Paper" }],
    b: [{ action: "finished", runAtMs: Date.parse("2026-10-01T08:00:00Z"), status: "error" },
      { action: "finished", runAtMs: Date.parse("2026-09-30T08:00:00Z"), status: "ok" }],
  }, null);
  assert.equal(issue.jobs.length, 2);
  assert.deepEqual(issue.jobs.map((j) => j.runs.length), [1, 1]);
  assert.equal(issue.jobs[1].runs[0].summary, "No user-facing result recorded.");
});

test("publication escapes cron and SCANNER text", () => {
  const issue = assembleIssue("2026-10", [{ id: "a", name: "librarian-digest", enabled: true }], {
    a: [{ action: "finished", runAtMs: Date.parse("2026-10-01T12:00:00Z"), summary: "<script>alert(1)</script>" }],
  }, { available: true, items: [{ title: "<img src=x>", status: "REVIEW_REQUIRED" }], metrics: {}, config: {}, sources: [] });
  const html = renderLibrary(issue, { link: (p) => `/news/library${p}`, css: "/news/style.css" });
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&lt;img src=x&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /SCANNER/);
});

test("complete archival copy replaces the scheduler's shortened summary", () => {
  const at = Date.parse("2026-10-01T20:00:00Z");
  const issue = assembleIssue("2026-10", [{ id: "a", name: "librarian-digest", enabled: true }], {
    a: [{ action: "finished", runAtMs: at, summary: "Short…" }],
  }, null, { a: [{ started_at: "2026-10-01T20:00:10Z", content: "Complete report with every item" }] });
  assert.equal(issue.jobs[0].runs[0].summary, "Complete report with every item");
});

test("curated items render as linked reports with source, summary and analysis", () => {
  const at = Date.parse("2026-10-01T20:00:00Z");
  const issue = assembleIssue("2026-10", [{ id: "a", name: "librarian-digest", enabled: true }], {
    a: [{ action: "finished", runAtMs: at, summary: "Short" }],
  }, { available: true, items: [], metrics: {}, config: {}, sources: [] }, {
    a: [{ started_at: "2026-10-01T20:00:10Z", content: "Complete", items: [
      { title: "A useful paper", url: "https://example.org/paper", source: "Journal", summary: "Findings", analysis: "Relevant to Jeeves", limitations: "Small sample", priority: 5 },
      { title: "No source", summary: "Must not invent a link" },
    ] }],
  });
  const edition = articlesFromIssue(issue);
  assert.equal(edition.storyCount, 1);
  const html = renderLibraryPage(issue, { link: (p) => `/news/library${p}`, css: "/news/style.css", scannerCss: "/news/library/scanner.css" });
  assert.match(html, /A useful paper/);
  assert.match(html, /Findings/);
  assert.match(html, /https:\/\/example.org\/paper/);
  assert.match(html, /id="scanner-app"/);
  assert.match(html, /Run archive/);
  assert.doesNotMatch(html, /No source/);
  assert.equal(edition.lead.why_it_matters, "Relevant to Jeeves");
});

test("SCANNER action endpoint accepts only Manor actions", () => {
  assert.equal(validScannerAction({ action: "feedback", key: "candidate", signal: "very_relevant" }), true);
  assert.equal(validScannerAction({ action: "deepdive", key: "candidate" }), true);
  assert.equal(validScannerAction({ action: "status", key: "candidate", status: "ADOPTED" }), true);
  assert.equal(validScannerAction({ action: "status", key: "candidate", status: "DELETED" }), false);
  assert.equal(validScannerAction({ action: "feedback", key: "candidate", signal: "erase" }), false);
});

test("old ranked newsletter entries keep each article's own link", () => {
  const items = linkedArticles("## TLDR Data\n* **[5/5] First paper**\n  * **Link:** https://example.org/one\n  * **Summary:** First summary\n* **[4/5] Second paper**\n  * **Link:** https://example.org/two\n  * **Summary:** Second summary");
  assert.deepEqual(items.map((item) => [item.title, item.url]), [
    ["First paper", "https://example.org/one"], ["Second paper", "https://example.org/two"],
  ]);
});

test("weekly feed resets at Sunday 23:00 London time through DST changes", () => {
  assert.equal(weekStart(new Date("2026-10-04T21:59:59Z")), "2026-09-27T22:00:00.000Z");
  assert.equal(weekStart(new Date("2026-10-04T22:00:00Z")), "2026-10-04T22:00:00.000Z");
  assert.equal(weekStart(new Date("2026-10-25T22:59:59Z")), "2026-10-18T22:00:00.000Z");
  assert.equal(weekStart(new Date("2026-10-25T23:00:00Z")), "2026-10-25T23:00:00.000Z");
  assert.equal(weekStart(new Date("2026-03-29T22:00:00Z")), "2026-03-29T22:00:00.000Z");
});

test("current week includes prior-month runs and drops earlier articles", () => {
  const run = (at, title) => ({ at, summary: "", items: [{ title, url: `https://example.org/${title}`, summary: title }] });
  const current = { month: "2026-10", jobs: [{ runs: [run("2026-10-01T12:00:00Z", "october")] }] };
  const previous = { month: "2026-09", jobs: [{ runs: [run("2026-09-29T12:00:00Z", "september"), run("2026-09-25T12:00:00Z", "older")] }] };
  const edition = articlesFromIssue(current, { since: "2026-09-27T22:00:00.000Z", extraIssues: [previous] });
  assert.deepEqual([...edition.bySlug.values()].map((item) => item.headline).sort(), ["october", "september"]);
  assert.equal(articlesFromIssue(current, { since: "2026-10-04T22:00:00.000Z", extraIssues: [previous] }).storyCount, 0);
});

test("refresh writes the monthly snapshot from scheduler and SCANNER", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "jr-"));
  try {
    const calls = [];
    const run = async (argv) => {
      calls.push(argv);
      if (argv.includes("list")) return { jobs: [{ id: "a", name: "librarian-digest-daily", enabled: true }] };
      if (argv.includes("runs")) return { entries: [{ action: "finished", runAtMs: Date.parse("2026-10-01T20:00:00Z"), summary: "Full result" }] };
      return { available: true, items: [], metrics: {}, config: {}, sources: [] };
    };
    const issue = await refreshIssue(ws, "2026-10", run);
    assert.equal(issue.jobs[0].runs[0].summary, "Full result");
    assert.equal(readIssue(ws, "2026-10").scanner.available, true);
    assert.equal(calls.length, 3);
    assert.ok(calls[1].includes("200"));
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test("the Review page does not inline SCANNER data; scanner.js fetches it", () => {
  const issue = assembleIssue("2026-10", [], {}, { available: true, items: Array.from({ length: 400 }, (_, i) => ({ key: `k${i}`, title: "x".repeat(2000) })) });
  const html = renderLibraryPage(issue, { link: (p) => `/news/library${p}`, css: "/news/style.css", scannerCss: "/news/library/scanner.css" });
  assert.doesNotMatch(html, /scanner-data/);
  assert.ok(html.length < 100_000, `page is ${html.length} bytes`);
  assert.match(html, /\/news\/library\/scanner\.js/);
});

test("free-form LIBRARIAN categories fold into fixed desks", () => {
  assert.equal(desk("AI / Data engineering"), "AI & AGENTS");
  assert.equal(desk("Neuroscience / Clinical neurology"), "NEUROSCIENCE & BCI");
  assert.equal(desk("AI / Neuroscience"), "NEUROSCIENCE & BCI");
  assert.equal(desk("Application security"), "TECH & ENGINEERING");
  assert.equal(desk("Climate"), "SCIENCE & NATURE");
  assert.equal(desk("", "Do birds enjoy flying? Scientists asked cockatoos"), "SCIENCE & NATURE");
  assert.equal(desk("Article"), "MORE READING");
});

test("the Review leads with recent reading, not an old high-priority paper", () => {
  const at = Date.parse("2026-10-17T11:00:00Z");
  const issue = { month: "2026-10", refreshed_at: "2026-10-18T12:00:00Z", jobs: [{ id: "a", name: "librarian-digest", runs: [{ at: "2026-10-17T11:00:00Z", status: "ok", summary: "", items: [
    { title: "Old sleep review", url: "https://example.org/old", category: "Neuroscience", published_at: "2026-05-21", summary: "Old", priority: 5 },
    { title: "Fresh agent paper", url: "https://example.org/new", category: "AI agents", published_at: "2026-10-16", summary: "New", priority: 5 },
    { title: "Fresh minor note", url: "https://example.org/minor", category: "AI", published_at: "2026-10-17", summary: "Minor", priority: 2 },
  ] }] }] };
  void at;
  const edition = articlesFromIssue(issue);
  assert.equal(edition.lead.headline, "Fresh agent paper");
  assert.deepEqual(edition.orderedSections, ["AI & AGENTS", "NEUROSCIENCE & BCI"]);
  assert.equal(edition.sections["AI & AGENTS"][0].deck, "AI agents");
});

test("the Daily's From the Review section links Review articles and hides when empty", async () => {
  const { reviewSection } = await import("../src/newspaper/render.js");
  const issue = { month: "2026-11", refreshed_at: "2026-11-23T12:00:00Z", jobs: [{ id: "a", name: "librarian-digest", runs: [{ at: "2026-11-22T11:00:00Z", status: "ok", summary: "", items: [
    { title: "Agent paper", url: "https://example.org/a", category: "AI agents", summary: "A", priority: 5 },
    { title: "Sleep study", url: "https://example.org/b", category: "Neuroscience", summary: "B", priority: 3 },
  ] }] }] };
  const ctx = { date: "2026-11-01", link: (p) => `/news/library${p}` };
  const html = reviewSection(articlesFromIssue(issue), ctx);
  assert.match(html, /From the Review/);
  assert.match(html, /href="\/news\/library\/2026-11-01\/s\/agent-paper/);
  assert.ok(html.indexOf("Agent paper") < html.indexOf("Sleep study"), "highest priority first");
  assert.equal(reviewSection(articlesFromIssue({ ...issue, jobs: [] }), ctx), "");
});

test("Review teasers carry a reading time and articles get a rating bar with the saved vote", async () => {
  const { reviewSection, renderArticle } = await import("../src/newspaper/render.js");
  const long = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
  const issue = { month: "2026-12", refreshed_at: "2026-12-01T12:00:00Z", jobs: [{ id: "a", name: "librarian-digest", runs: [{ at: "2026-12-01T12:00:00Z", status: "ok", summary: "", items: [
    { title: "Deep read", url: "https://example.org/deep", source: "Quanta", category: "Science & nature", summary: long, priority: 5 },
  ] }] }] };
  const edition = articlesFromIssue(issue);
  const ctx = { date: "2026-12-01", link: (p) => `/news/library${p}`, css: "/news/style.css" };
  assert.match(reviewSection(edition, ctx), /\(2 min read\)/);
  const story = [...edition.bySlug.values()][0];
  const page = renderArticle(edition, story, { ...ctx, compiler: "LIBRARIAN", rate: "/news/library/rate", vote: "up" });
  assert.match(page, /data-to="\/news\/library\/rate"/);
  assert.match(page, /data-vote="up" aria-pressed="true"/);
  assert.match(page, /data-vote="down" aria-pressed="false"/);
  assert.doesNotMatch(renderArticle(edition, story, ctx), /class="rate"/);   // the Daily's own articles: no bar
});

test("rating endpoint appends valid votes and rejects bad ones", async () => {
  const express = (await import("express")).default;
  const { createNewspaperRouter } = await import("../src/newspaper/index.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rate-"));
  const app = express();
  app.use(express.json());
  app.use("/news", createNewspaperRouter({ workspaceDir: dir, stateDir: dir, setupPassword: "" }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/news/library/rate`;
  const post = (body) => fetch(base, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ url: "https://example.org/a", title: "A", vote: "up" })).status, 200);
    assert.equal((await post({ url: "javascript:alert(1)", vote: "up" })).status, 400);
    assert.equal((await post({ url: "https://example.org/a", vote: "meh" })).status, 400);
    const lines = fs.readFileSync(path.join(dir, "data", "library", "ratings.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).vote, "up");
  } finally {
    server.close();
  }
});
