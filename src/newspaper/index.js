// THE JEEVES DAILY — web routes.
//
// Mounted at /news by src/server.js, ahead of the dashboard catch-all.
// Reads editions REPORTER wrote to the workspace volume and renders them.
// Nothing here calls a model.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import express from "express";

import { ensureImages } from "./images.js";
import { listIssues, monthNow, readIssue, refreshIssue, scannerOp, validScannerAction, MONTH } from "./library.js";
import { libraryEdition, renderLibraryPage } from "./library-page.js";
import { weekStart } from "./library-articles.js";
import { renderArchive, renderArticle, renderEmpty, renderFrontPage, reviewSection } from "./render.js";
import {
  DATE_RE,
  findStory,
  listEditions,
  londonToday,
  newspaperDir,
  pruneEditions,
  readEdition,
  readLatestEdition,
  readNewswire,
} from "./store.js";

const COOKIE = "jd_key";
const COOKIE_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;
const FIRST_EDITION = "2026-09-23";

function resolveNewsToken(stateDir) {
  const fromEnv = process.env.NEWS_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const tokenPath = path.join(stateDir, "news.token");
  try {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing) return existing;
  } catch {
    // fall through and mint one
  }
  const generated = crypto.randomBytes(24).toString("base64url");
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(tokenPath, generated, { encoding: "utf8", mode: 0o600 });
  } catch {
    // best-effort; an ephemeral token still works until restart
  }
  return generated;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readCookie(req, name) {
  const raw = req.headers.cookie;
  if (!raw) return "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}

/** Publicly reachable base URL, used only to write the link REPORTER pastes. */
function publicBase() {
  const explicit = process.env.NEWS_BASE_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const domain = process.env.RAILWAY_PUBLIC_DOMAIN?.trim();
  return domain ? `https://${domain}` : "";
}

// Archive rows need each edition's lead headline; memoise on mtime so the
// archive page does not re-parse every file on every load.
const summaryCache = new Map();

function editionSummary(workspaceDir, date) {
  let stamp = 0;
  try {
    stamp = fs.statSync(path.join(newspaperDir(workspaceDir), `${date}.json`)).mtimeMs;
  } catch {
    return null;
  }
  const hit = summaryCache.get(date);
  if (hit && hit.stamp === stamp) return hit.value;
  const ed = readEdition(workspaceDir, date);
  if (!ed) return null;
  const value = { date, headline: ed.lead?.headline ?? "", storyCount: ed.storyCount };
  summaryCache.set(date, { stamp, value });
  return value;
}

export function createNewspaperRouter({ workspaceDir, stateDir, setupPassword, mountPath = "/news" }) {
  const router = express.Router();
  const token = resolveNewsToken(stateDir);

  // Publish the reading link where REPORTER can read it, so the token never
  // has to live in the prompt repo.
  const base = publicBase();
  if (base) {
    try {
      fs.mkdirSync(newspaperDir(workspaceDir), { recursive: true });
      fs.writeFileSync(
        path.join(newspaperDir(workspaceDir), "link.txt"),
        `${base}${mountPath}?k=${token}\n`,
        "utf8",
      );
      fs.mkdirSync(path.join(workspaceDir, "data", "library"), { recursive: true });
      fs.writeFileSync(path.join(workspaceDir, "data", "library", "link.txt"), `${base}${mountPath}/library?k=${token}\n`, "utf8");
    } catch {
      // non-fatal
    }
  }

  // Installable app: one home-screen icon, Daily and Review as tabs (render.js shell).
  // Served before the access check: nothing private in them, and Chrome fetches icons without the cookie.
  router.get("/manifest.webmanifest", (_req, res) => {
    res.type("application/manifest+json").send(JSON.stringify({
      name: "The Jeeves Daily & Review",
      short_name: "Jeeves Daily",
      start_url: `${mountPath}/`,
      scope: mountPath,
      display: "standalone",
      background_color: "#faf7f0",
      theme_color: "#faf7f0",
      icons: [192, 512].map((n) => ({ src: `${mountPath}/icon-${n}.png`, sizes: `${n}x${n}`, type: "image/png", purpose: "any maskable" })),
      shortcuts: [
        { name: "Jeeves Daily", url: `${mountPath}/` },
        { name: "Jeeves Review", url: `${mountPath}/library` },
      ],
    }));
  });
  router.get(/^\/icon-(192|512)\.png$/, (req, res) => {
    res.type("png").set("Cache-Control", "public, max-age=604800").send(fs.readFileSync(new URL(`./icon-${req.params[0]}.png`, import.meta.url)));
  });
  router.get("/sw.js", (_req, res) => {
    res.type("text/javascript").set({ "Service-Worker-Allowed": mountPath, "Cache-Control": "no-cache" }).send(fs.readFileSync(new URL("./sw.js", import.meta.url), "utf8"));
  });

  // --- access -------------------------------------------------------------
  // Same posture as the rest of the wrapper: open when no password is set.
  // Otherwise a long-lived reading key (shareable in a Telegram link) or the
  // existing dashboard password both work.
  router.use((req, res, next) => {
    if (!setupPassword) return next();

    const supplied = typeof req.query.k === "string" ? req.query.k : "";
    if (supplied && safeEqual(supplied, token)) {
      res.cookie(COOKIE, token, {
        httpOnly: true,
        sameSite: "lax",
        secure: req.secure || req.get("x-forwarded-proto") === "https",
        maxAge: COOKIE_MAX_AGE_MS,
      });
      return next();
    }
    if (readCookie(req, COOKIE) && safeEqual(readCookie(req, COOKIE), token)) {
      // Sliding expiry: the installed app opens without ?k, so keep the cookie fresh while it is used.
      res.cookie(COOKIE, token, {
        httpOnly: true,
        sameSite: "lax",
        secure: req.secure || req.get("x-forwarded-proto") === "https",
        maxAge: COOKIE_MAX_AGE_MS,
      });
      return next();
    }

    const header = req.headers.authorization ?? "";
    const [scheme, encoded] = header.split(" ");
    if (scheme === "Basic" && encoded) {
      const decoded = Buffer.from(encoded, "base64").toString("utf8");
      const pw = decoded.slice(decoded.indexOf(":") + 1);
      if (safeEqual(pw, setupPassword)) return next();
    }

    res.set("WWW-Authenticate", 'Basic realm="The Jeeves Daily"');
    return res.status(401).type("text/plain").send("The Jeeves Daily is private.");
  });

  // Stylesheet URL is versioned by file mtime, so a redeploy that changes the
  // design is picked up immediately instead of after the cache expires.
  const cssPath = new URL("./theme.css", import.meta.url);
  let cssVersion = "1";
  try {
    cssVersion = Math.round(fs.statSync(cssPath).mtimeMs).toString(36);
  } catch {
    // keep the default
  }

  // Per-request rendering context. Carries the reading key through links when
  // the reader arrived by key and cookies were not accepted.
  function context(req, date) {
    const key = typeof req.query.k === "string" && req.query.k ? encodeURIComponent(req.query.k) : "";
    const carry = key ? `?k=${key}` : "";
    let editionNo = null;
    if (date) {
      // Old editions are pruned after RETAIN_DAYS, so count from the first issue, not the oldest file.
      const days = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${FIRST_EDITION}T00:00:00Z`)) / 86400000);
      if (Number.isFinite(days) && days >= 0) editionNo = (days + 1).toLocaleString("en-GB");
    }
    return {
      date: date ?? londonToday(),
      editionNo,
      css: `${mountPath}/style.css?v=${cssVersion}${key ? `&k=${key}` : ""}`,
      link: (p) => `${mountPath}${p === "/" ? "" : p}${carry}`,
    };
  }

  router.get("/style.css", (_req, res) => {
    res.type("text/css").set("Cache-Control", "public, max-age=86400").send(fs.readFileSync(cssPath, "utf8"));
  });

  router.get("/archive", (req, res) => {
    const entries = listEditions(workspaceDir)
      .map((d) => editionSummary(workspaceDir, d))
      .filter(Boolean);
    res.type("html").set("Cache-Control", "private, max-age=60").send(renderArchive(entries, context(req, entries[0]?.date)));
  });
  router.get("/library/scanner.css", (_req, res) => res.type("text/css").send(fs.readFileSync(new URL("./scanner.css", import.meta.url), "utf8")));
  router.get("/library/scanner.js", (_req, res) => res.type("text/javascript").send(fs.readFileSync(new URL("./scanner-client.js", import.meta.url), "utf8")));

  // LIBRARIAN's monthly companion to the Daily, under the same private reading key.
  let libraryRefresh = null;
  let libraryCheckedAt = 0;
  async function currentLibrary() {
    const month = monthNow();
    if (Date.now() - libraryCheckedAt > 5 * 60_000) {
      if (!libraryRefresh) libraryRefresh = refreshIssue(workspaceDir, month)
        .then((issue) => { libraryCheckedAt = Date.now(); return issue; })
        .finally(() => { libraryRefresh = null; });
      try { return await libraryRefresh; } catch (err) {
        console.error(`[library] refresh failed: ${String(err)}`);
      }
    }
    return readIssue(workspaceDir, month);
  }
  // Keep snapshots current even if nobody opens the page. At rollover, take
  // one final snapshot of the previous month before starting the new issue.
  let libraryMonth = monthNow();
  const syncLibrary = async () => {
    const now = monthNow();
    if (now !== libraryMonth) {
      const previous = libraryMonth;
      libraryMonth = now;
      libraryCheckedAt = 0;
      try { await refreshIssue(workspaceDir, previous); } catch (err) { console.error(`[library] final ${previous} sync failed: ${String(err)}`); }
    }
    await currentLibrary();
  };
  setTimeout(() => { void (async () => {
    const now = monthNow();
    const previous = new Date(Date.UTC(Number(now.slice(0, 4)), Number(now.slice(5)) - 2, 1)).toISOString().slice(0, 7);
    if (!readIssue(workspaceDir, previous)) {
      try { await refreshIssue(workspaceDir, previous); } catch (err) { console.error(`[library] initial ${previous} sync failed: ${String(err)}`); }
    }
    await syncLibrary();
  })(); }, 10_000).unref();
  setInterval(() => { if (monthNow() !== libraryMonth) void syncLibrary(); }, 60_000).unref();
  setInterval(() => { void syncLibrary(); }, 30 * 60_000).unref();
  const libraryContext = (req) => {
    const key = typeof req.query.k === "string" && req.query.k ? `?k=${encodeURIComponent(req.query.k)}` : "";
    return {
      css: `${mountPath}/style.css${key}`,
      scannerCss: `${mountPath}/library/scanner.css${key}`,
      link: (suffix) => suffix === "/daily" ? `${mountPath}${key}` : `${mountPath}/library${suffix}${key}`,
    };
  };
  const activeLibraryContext = (req, month) => {
    const since = weekStart();
    const previousMonth = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 2, 1)).toISOString().slice(0, 7);
    return {
      ...libraryContext(req), since,
      extraIssues: since.slice(0, 7) === previousMonth ? [readIssue(workspaceDir, previousMonth)].filter(Boolean) : [],
    };
  };
  router.get("/library", async (req, res) => {
    const issue = await currentLibrary();
    if (!issue) return res.status(503).type("text/plain").send("The Jeeves Review is waiting for its first scheduler sync.");
    res.type("html").set("Cache-Control", "private, no-cache").send(renderLibraryPage(issue, activeLibraryContext(req, issue.month)));
  });
  router.get("/library/archive", (req, res) => {
    const ctx = libraryContext(req);
    const links = listIssues(workspaceDir).map((m) => `<li><a href="${ctx.link(`/${m}`)}">${m}</a></li>`).join("");
    res.type("html").send(`<!doctype html><html lang="en"><head><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1"><title>The Jeeves Review archive</title><link rel="stylesheet" href="${ctx.css}"></head><body><div class="sheet"><a class="masthead" href="${ctx.link("")}"><span class="the">The</span>Jeeves Review</a><div class="rule-double"></div><main class="archive"><h2>Monthly editions</h2><ul>${links || "<li>No editions yet</li>"}</ul></main></div></body></html>`);
  });
  router.get("/library/scanner/data", async (req, res) => {
    let body;
    try { body = JSON.stringify(await scannerOp(workspaceDir, { op: "scanner" })); }
    catch (error) { return res.status(503).json({ ok: false, error: String(error) }); }
    // ~800 KB of JSON: gzip it (no compression middleware in this app).
    res.type("json").set("Vary", "Accept-Encoding");
    if (!/\bgzip\b/.test(req.get("accept-encoding") ?? "")) return res.send(body);
    res.set("Content-Encoding", "gzip").send(zlib.gzipSync(body));
  });
  router.post("/library/scanner/action", async (req, res) => {
    if (!validScannerAction(req.body)) return res.status(400).json({ ok: false, error: "Invalid SCANNER action" });
    try { res.json(await scannerOp(workspaceDir, { op: "scanner_action", ...req.body })); }
    catch (error) { res.status(503).json({ ok: false, error: String(error) }); }
  });
  // Ji's thumbs up/down on Review pieces: one JSON line per tap in data/library/ratings.jsonl (LIBRARIAN reads it).
  const ratingsFile = path.join(workspaceDir, "data", "library", "ratings.jsonl");
  const clip = (v, n) => String(v ?? "").slice(0, n);
  router.post("/library/rate", (req, res) => {
    const { url, title, source, category, vote } = req.body ?? {};
    if (!["up", "down", "none"].includes(vote) || !/^https?:\/\/\S{3,800}$/.test(String(url ?? ""))) {
      return res.status(400).json({ ok: false, error: "Invalid rating" });
    }
    const line = { url, title: clip(title, 300), source: clip(source, 120), category: clip(category, 120), vote,
                   at: new Date().toISOString() };
    try {
      fs.mkdirSync(path.dirname(ratingsFile), { recursive: true });
      fs.appendFileSync(ratingsFile, `${JSON.stringify(line)}\n`);
    } catch (error) {
      return res.status(503).json({ ok: false, error: String(error) });
    }
    res.json({ ok: true });
  });
  // The latest vote for a URL ("up", "down" or null); the file stays small (a few taps a day).
  function currentVote(url) {
    let vote = null;
    try {
      for (const l of fs.readFileSync(ratingsFile, "utf8").split("\n")) {
        if (!l) continue;
        const r = JSON.parse(l);
        if (r.url === url) vote = r.vote === "none" ? null : r.vote;
      }
    } catch {
      // no ratings yet
    }
    return vote;
  }
  router.get("/library/:date/s/:slug", async (req, res, next) => {
    const { date, slug } = req.params;
    if (!DATE_RE.test(date) || date.slice(8) !== "01") return next();
    const month = date.slice(0, 7);
    const issue = month === monthNow() ? await currentLibrary() : readIssue(workspaceDir, month);
    const ctx = month === monthNow() ? activeLibraryContext(req, month) : libraryContext(req);
    // Whole month plus the one before, not just this week: the Daily's "From the Review" links a rolling 7 days.
    const previousMonth = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 2, 1)).toISOString().slice(0, 7);
    const edition = issue && libraryEdition(issue, { extraIssues: [readIssue(workspaceDir, previousMonth)].filter(Boolean) });
    const story = findStory(edition, slug);
    if (!story) return res.status(404).type("text/plain").send("This report is unavailable.");
    res.type("html").send(renderArticle(edition, story, { ...ctx, date, publication: "Jeeves Review", compiler: "LIBRARIAN", extraCss: ctx.scannerCss,
                                                          rate: ctx.link("/rate"), vote: currentVote(story.url) }));
  });
  router.get("/library/:month", async (req, res, next) => {
    if (!MONTH.test(req.params.month)) return next();
    const issue = req.params.month === monthNow() ? await currentLibrary() : readIssue(workspaceDir, req.params.month);
    if (!issue) return res.status(404).type("text/plain").send("No edition for that month.");
    const ctx = req.params.month === monthNow() ? activeLibraryContext(req, issue.month) : libraryContext(req);
    res.type("html").set("Cache-Control", req.params.month === monthNow() ? "private, no-cache" : "private, max-age=60").send(renderLibraryPage(issue, ctx));
  });

  // Last 7 days of LIBRARIAN reading for the Daily (a rolling week, so Monday mornings are not empty). Reads the
  // snapshot syncLibrary keeps fresh; never blocks the Daily on a refresh.
  function fromTheReview(req) {
    try {
      const month = monthNow();
      const issue = readIssue(workspaceDir, month);
      if (!issue) return "";
      const since = new Date(Date.now() - 7 * 86400000).toISOString();
      const previousMonth = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 2, 1)).toISOString().slice(0, 7);
      const extraIssues = since.slice(0, 7) === previousMonth ? [readIssue(workspaceDir, previousMonth)].filter(Boolean) : [];
      return reviewSection(libraryEdition(issue, { since, extraIssues }), { ...libraryContext(req), date: `${month}-01` });
    } catch (err) {
      console.error(`[library] Daily review section failed: ${String(err)}`);
      return "";
    }
  }

  router.get("/", async (req, res, next) => {
    try {
      const edition = readLatestEdition(workspaceDir);
      if (!edition) {
        return res
          .status(404)
          .type("html")
          .send(renderEmpty(context(req, null), "REPORTER has not filed an edition yet."));
      }
      pruneEditions(workspaceDir, edition.date);
      await ensureImages(workspaceDir, edition, { prune: true });
      const review = fromTheReview(req);
      const ctx = {
        ...context(req, edition.date), newswire: readNewswire(workspaceDir),
        afterSections: review, extraIndex: review ? '<a href="#sec-from-the-review">Reading</a>' : undefined,
      };
      res.type("html").set("Cache-Control", "private, max-age=60").send(renderFrontPage(edition, ctx));
    } catch (err) {
      next(err);
    }
  });

  router.get("/:date", async (req, res, next) => {
    const { date } = req.params;
    if (!DATE_RE.test(date)) return next();
    try {
      const edition = readEdition(workspaceDir, date);
      if (!edition) {
        return res
          .status(404)
          .type("html")
          .send(renderEmpty(context(req, date), "No edition was published on this date."));
      }
      await ensureImages(workspaceDir, edition);
      res.type("html").set("Cache-Control", "private, max-age=300").send(renderFrontPage(edition, context(req, date)));
    } catch (err) {
      next(err);
    }
  });

  router.get("/:date/s/:slug", async (req, res, next) => {
    const { date, slug } = req.params;
    if (!DATE_RE.test(date)) return next();
    try {
      const edition = readEdition(workspaceDir, date);
      const story = findStory(edition, slug);
      if (!story) {
        return res
          .status(404)
          .type("html")
          .send(renderEmpty(context(req, date), "That story is not in this edition."));
      }
      await ensureImages(workspaceDir, edition, { budgetMs: 2500 });
      res.type("html").set("Cache-Control", "private, max-age=300").send(renderArticle(edition, story, context(req, date)));
    } catch (err) {
      next(err);
    }
  });

  return router;
}
