// scrape-hull-venues.js
/* ----------------------------- Polyfills ----------------------------- */
// Polyfill for File global (required for undici in Node.js environments)
// MUST run before any imports that use fetch/undici
if (typeof File === "undefined") {
  class FilePolyfill extends Blob {
    constructor(bits, filename, options = {}) {
      super(bits, options);
      this.name = filename;
      this.lastModified = options.lastModified || Date.now();
    }
  }
  globalThis.File = FilePolyfill;
}

/* ----------------------------- Imports ----------------------------- */
import * as cheerio from "cheerio";
import he from "he"; // decode HTML entities like &#8211; and &#8217;
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import customParseFormat from "dayjs/plugin/customParseFormat.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createEvents } from "ics";
import { parseTPRSchedules } from "./tpr-schedules.js";
import { fetchEventListPages, parseMollyListCards } from "./event-list-pages.js";
import { scrapeTPRFacebook } from "./tpr-facebook.js";
import { fetchUMUListPages } from "./umu-list-pages.js";
import { extractRemainingVenue, checkedRemainingVenues, remainingSourceResults } from "./remaining-venue-sources.js";
import { auditSource, auditVenue, recordVenueWarning, resetSourceAudit, sourceChecks, venueChecks, recordCounts, outputSummary } from "./source-audit.js";

/* Enable Day.js plugins once */
dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(customParseFormat);

/* ----------------------------- Config ------------------------------ */
const TZ = "Europe/London";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";
const ACCEPT_LANG = "en-GB,en;q=0.9";
const CSV_DEBUG = process.env.CSV_DEBUG === "1";

/* Start-of-today cutoff in London. We keep today+future, allow undated. */
const CUTOFF = dayjs.tz(dayjs(), TZ).startOf("day");

/* ---------------------- Calendar generation -------------------- */
function generateCalendarFile(events) {
  // Filter to only dated events for calendar export
  const datedEvents = events.filter((e) => e.start);

  if (datedEvents.length === 0) {
    // Return minimal valid calendar
    return [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Find HU5 Events//EN",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH",
      "X-WR-CALNAME:HU5 Events",
      "X-WR-TIMEZONE:Europe/London",
      "END:VCALENDAR",
    ].join("\r\n");
  }

  // Convert events to ics format
  const icsEvents = datedEvents
    .map((evt) => {
      const start = dayjs.utc(evt.start);
      if (!start.isValid()) return null;

      // Default 2-hour duration if no end time
      const end = evt.end ? dayjs.utc(evt.end) : start.add(2, "hour");

      return {
        // ics defaults to the host timezone; end inherits the start input type.
        startInputType: "utc",
        start: [
          start.year(),
          start.month() + 1,
          start.date(),
          start.hour(),
          start.minute(),
        ],
        end: [end.year(), end.month() + 1, end.date(), end.hour(), end.minute()],
        title: evt.title || "Event",
        description: evt.description || "",
        location:
          evt.venue + (evt.address ? ", " + evt.address : "") || "Hull, UK",
        url: evt.url && evt.url.startsWith("http") ? evt.url : undefined,
        uid: evt._id || `${evt.title}-${start.unix()}`,
        status: "CONFIRMED",
      };
    })
    .filter(Boolean);

  // Use ics library to generate calendar
  const { error, value } = createEvents(icsEvents);

  if (error) {
    console.error("[err] Calendar generation failed:", error);
    // Return minimal valid calendar on error
    return [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Find HU5 Events//EN",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH",
      "X-WR-CALNAME:HU5 Events",
      "X-WR-TIMEZONE:Europe/London",
      "END:VCALENDAR",
    ].join("\r\n");
  }

  return value;
}

/* ---------------------- Small general utilities -------------------- */
// Enhanced logging with timestamps and better formatting
const log = (...args) => {
  recordVenueWarning(...args);
  const timestamp = dayjs().tz(TZ).format("HH:mm:ss");
  const levelMatch = args[0]?.match?.(
    /\[(start|cfg|boot|err|warn|ok|info|polar|adelphi|tpr|welly|vox|umu|dive|csv|pave)\]/i,
  );
  const level = levelMatch ? levelMatch[1] : "info";
  const prefix = `[${timestamp}]`;

  // Color codes for better visibility (ANSI)
  const colors = {
    start: "\x1b[1;36m", // cyan bold
    cfg: "\x1b[36m", // cyan
    boot: "\x1b[35m", // magenta
    err: "\x1b[1;31m", // red bold
    warn: "\x1b[1;33m", // yellow bold
    ok: "\x1b[1;32m", // green bold
    info: "\x1b[37m", // white
    polar: "\x1b[34m", // blue
    adelphi: "\x1b[34m", // blue
    tpr: "\x1b[34m", // blue
    welly: "\x1b[34m", // blue
    vox: "\x1b[34m", // blue
    umu: "\x1b[34m", // blue
    dive: "\x1b[34m", // blue
    csv: "\x1b[33m", // yellow
    pave: "\x1b[34m", // blue
  };

  const color = colors[level?.toLowerCase()] || colors.info;
  const reset = "\x1b[0m";

  // Format output with color
  console.error(`${color}${prefix}${reset}`, ...args);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const unique = (arr) => [...new Set((arr || []).filter(Boolean))];

/* Normalize + decode HTML entities; squash whitespace; strip NBSPs */
const normalizeWhitespace = (s = "") =>
  he
    .decode(String(s))
    .replace(/\u00A0/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/* Guarded URL resolution (absolute URL or null) */
const safeNewURL = (href, base) => {
  try {
    return new URL(href, base).toString();
  } catch {
    return null;
  }
};
function isAdelphi(ev) {
  const blob = `${ev?.venue || ""} ${ev?.source || ""}`.toLowerCase();
  return /\badelphi\b/.test(blob);
}

function isPostponed(ev) {
  if (!ev) return false;
  if (!isAdelphi(ev)) return false; // only flag Adelphi
  const fields = [
    ev.title,
    ev.description,
    ev.notes,
    ev.meta,
    ev.badges,
    ...(Array.isArray(ev.tickets)
      ? ev.tickets.flatMap((t) => [t?.label, t?.status, t?.note, t?.text])
      : []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return /\b(postponed|re-?scheduled|date\s+changed|moved\s+to)\b/.test(fields);
}

const isSoldOut = (text = "") =>
  // Check if event description indicates tickets are sold out
  /\b(sold\s*out|tickets?\s*sold\s*out|no\s*tickets\s*left|fully\s*booked)\b/i.test(
    text,
  );

function offersIndicateSoldOut(offers = []) {
  const arr = Array.isArray(offers) ? offers : [offers].filter(Boolean);
  return arr.some((o) =>
    /SoldOut|OutOfStock/i.test(String(o?.availability || "")),
  );
}

function isFreeEntry(str) {
  // Detect if event is advertised as free entry using various common phrasings
  if (!str) return false;
  const s = String(str).toLowerCase();
  return (
    /\bfree\s+(entry|admission|show|gig|event)\b/i.test(s) ||
    /\bno\s+cover\b/i.test(s) ||
    /\bentry\s*[:\-]?\s*£?\s*0\b/i.test(s) ||
    /\bfree\s*admission\b/i.test(s) ||
    /\bfree\s*entry\b/i.test(s) ||
    /\bfree\s*gig\b/i.test(s) ||
    /\b£\s*0\b/i.test(s) ||
    /\bcomplimentary\b/i.test(s) ||
    /\bno\s+bookings?\b/i.test(s)
  );
}

// Detect event type/category from title and description
function detectEventType(title = "", description = "") {
  const text = `${title} ${description}`.toLowerCase();
  const types = [];
  const isOpenDecks = /\bopen[\s-]+decks\b/i.test(title);

  if (/\b(live\s+)?music|gig|band|concert|dj\b/i.test(text))
    types.push("Live Music");
  if (/\bquiz\b/i.test(text)) types.push("Quiz");
  if (/\b(stand.?up\s+)?comedy|comic\b/i.test(text)) types.push("Comedy");
  if (isOpenDecks || /\bopen\s+mic\b/i.test(text)) types.push("Open Mic");
  if (/\b(karaoke|sing|singing)\b/i.test(text)) types.push("Karaoke");
  if (/\b(poetry|spoken\s+word|slam)\b/i.test(text)) types.push("Poetry");
  if (/\b(trivia|bingo|games?\s+night)\b/i.test(text)) types.push("Games");
  if (!isOpenDecks && /\b(theatre|play|production|show)\b/i.test(text)) types.push("Theatre");
  if (/\b(lunch|dinner|brunch|food|eating)\b/i.test(text)) types.push("Food");
  if (/\b(party|dance|club|clubbing)\b/i.test(text)) types.push("Party");
  if (/\bdrag\b/i.test(text)) types.push("Drag");

  return types.length > 0 ? types : null;
}

// Deduplicate events by title, start instant, and venue (keeps first occurrence)
function deduplicateEvents(events) {
  const seen = new Map();
  const kept = [];

  for (const ev of events) {
    // Create a dedup key from normalized title, start date, and venue
    const normalizedTitle = (ev.title || "").toLowerCase().trim();
    // Equivalent timestamps deduplicate without merging distinct performances.
    const dateKey = ev.start ? toISO(ev.start) : `undated:${ev.dateText || ""}`;
    const venueKey = (ev.venue || "").toLowerCase().trim();
    const key = `${normalizedTitle}|${dateKey}|${venueKey}`;

    if (!seen.has(key)) {
      seen.set(key, ev);
      kept.push(ev);
    }
  }

  return kept;
}
/* Dayjs→ISO wrapper that won’t throw */
// Dayjs to ISO (and general) safe converter that never throws
function toISO(d) {
  if (d == null || d === "") return null;
  try {
    if (d && typeof d === "object" && typeof d.isValid === "function") {
      if (!d.isValid()) return null;
      const ms = +d;
      if (!Number.isFinite(ms)) return null;
      const dt = new Date(ms);
      const t = dt.getTime();
      if (!Number.isFinite(t)) return null;
      return dt.toISOString();
    }
    const dt = d instanceof Date ? d : new Date(d);
    const t = dt.getTime();
    if (!Number.isFinite(t)) return null;
    return dt.toISOString();
  } catch {
    return null;
  }
}

function venueClockISO(dateISO, clock) {
  const date = String(dateISO || "").match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  const time = to24h(clock);
  return date && time ? toISO(dayjs.tz(`${date} ${time}`, "YYYY-MM-DD HH:mm", TZ)) : null;
}

// Extract a sane price token from page text
function extractPriceText(text = "") {
  const t = normalizeWhitespace(text || "");
  if (!t) return null;

  // Prefer parenthesized face value: (£14.00)
  const paren = t.match(/\(£\d+(?:\.\d{2})?\)/);
  if (paren) return paren[0].slice(1, -1);

  // Common patterns: "£5", "£5 adv", "£5/£7", "£5 OTD / £7"
  const match = t.match(
    /£\d+(?:\.\d{2})?(?:\s*(?:adv|advance|otd|on the door|door))?(?:\s*\/\s*£\d+(?:\.\d{2})?(?:\s*(?:adv|advance|otd|on the door|door))?)?/i,
  );
  return match ? match[0] : null;
}

async function fetchWithTimeout(
  url,
  {
    method = "GET",
    headers = {},
    body,
    timeoutMs = 15000, // 15s per request
    retries = 1, // retry once on network/timeouts
    retryDelayMs = 500, // backoff baseline
  } = {},
) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { method, headers, body, signal: ctrl.signal });
      clearTimeout(t);
      // Treat 4xx/5xx as failures worth retrying (except 404)
      if (!res.ok && res.status !== 404) {
        throw new Error(`HTTP ${res.status}`);
      }
      return res; // ok (or 404 we still return to let caller decide)
    } catch (e) {
      clearTimeout(t);
      lastErr = e;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr;
}

// Cache ticket price lookups to avoid repeated fetches
const ticketPriceCache = new Map();

async function fetchPriceFromTicketUrl(url, { timeoutMs = 10000 } = {}) {
  if (!url) return null;
  if (ticketPriceCache.has(url)) return ticketPriceCache.get(url);

  try {
    const res = await fetchWithTimeout(url, {
      headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
      timeoutMs,
      retries: 1,
    });
    const html = await res.text();
    const price = extractPriceText(html);
    ticketPriceCache.set(url, price || null);
    return price || null;
  } catch {
    ticketPriceCache.set(url, null);
    return null;
  }
}

// Collect Skiddle event links from anchors, JSON-LD and data-* attributes
function collectSkiddleEventLinks(
  $,
  pageUrl,
  base = "https://www.skiddle.com",
) {
  const links = new Set();

  const add = (u) => {
    try {
      const full = new URL(u, base).toString();
      if (/^https?:\/\/(www\.)?skiddle\.com\//i.test(full)) {
        // Event detail URL patterns we accept:
        if (
          /\/e\/\d+\/?$/i.test(full) || // short form: /e/12345678
          /-\d{4,}\/?$/i.test(full) || // slug ending -12345678
          /\/events?\/\d+/i.test(full) // /event/123456 or /events/123456
        ) {
          const x = new URL(full);
          x.search = "";
          x.hash = "";
          links.add(x.toString());
        }
      }
    } catch {
      /* ignore bad urls */
    }
  };

  // 1) Plain anchors
  $("a[href]").each((_, a) => add($(a).attr("href")));

  // 2) Data attrs commonly used by Skiddle cards
  $("[data-eid], [data-eventid], [data-event-id]").each((_, el) => {
    const id =
      $(el).attr("data-eid") ||
      $(el).attr("data-eventid") ||
      $(el).attr("data-event-id");
    if (id && /^\d{4,}$/.test(id)) add(`${base}/e/${id}`);
  });

  // 3) JSON-LD blocks (ItemList or Event)
  $("script[type='application/ld+json']").each((_, s) => {
    let raw = $(s).contents().text();
    try {
      const json = JSON.parse(raw);
      const nodes = Array.isArray(json) ? json : [json];

      for (const node of nodes) {
        const graphs = Array.isArray(node?.["@graph"])
          ? node["@graph"]
          : [node];

        for (const g of graphs) {
          if (!g || typeof g !== "object") continue;

          const types = Array.isArray(g["@type"]) ? g["@type"] : [g["@type"]];
          const tset = new Set(types.filter(Boolean).map(String));

          // Direct Event
          if (tset.has("Event") && g.url) add(g.url);

          // ItemList with itemListElement containing events or urls
          if (tset.has("ItemList") && Array.isArray(g.itemListElement)) {
            for (const it of g.itemListElement) {
              const item = it?.item || it?.url || it?.["@id"] || it;
              if (typeof item === "string") add(item);
              else if (item?.url) add(item.url);
            }
          }
        }
      }
    } catch {
      /* ignore malformed json */
    }
  });

  return [...links];
}

/* ------------------------ Date/time helpers ------------------------ */
/** Remove ordinals: "2nd Nov 2025" → "2 Nov 2025" */
function stripOrdinals(s = "") {
  return normalizeWhitespace(s).replace(/\b(\d{1,2})(st|nd|rd|th)\b/gi, "$1");
}

/** Extract a plausible time from a text blob (8pm, 20:00, Doors 7:30pm, etc.) */
function extractTimeFrom(text = "") {
  const t = normalizeWhitespace(text);

  // Priority: explicit minutes+am/pm, then 24h, then hour+am/pm, then "doors:"
  const m12a = t.match(/\b\d{1,2}[:.]\d{2}\s*(am|pm)\b/i)?.[0];
  const m24 = t.match(/\b\d{1,2}[:.]\d{2}\b/)?.[0];
  const m12b = t.match(/\b\d{1,2}\s*(am|pm)\b/i)?.[0];
  const mDoors = t.match(
    /\bdoors?\s*[:\-]?\s*(\d{1,2}(?::\d{2})?(?:\s*(am|pm))?)\b/i,
  )?.[1];

  let raw = m12a || m24 || m12b || mDoors || "";
  if (!raw) return "";

  // Clean it (kills price-y tokens; normalises 8.30→8:30; strips "doors"/"late")
  raw = cleanTimeCandidate(raw);

  // Normalise shapes like "8pm" → "8:00 pm"
  raw = raw
    .replace(/\s*(am|pm)$/i, " $1")
    .replace(/^(\d{1,2})(am|pm)$/i, "$1:00 $2")
    .replace(/^(\d{1,2})(?!:)/, "$1:00");

  return raw;
}

function cleanTimeCandidate(input = "") {
  let s = String(input).trim().toLowerCase();

  // Strip obvious prices/ranges first (prevents 20.25 → 20:25)
  s = s
    // £10, £10.25, £10/£12, £10.25/£12.50
    .replace(
      /£\s*\d{1,3}(?:\.\d{2})?(?:\s*\/\s*£?\s*\d{1,3}(?:\.\d{2})?)*/g,
      "",
    )
    // bare decimals that look like prices when followed by fee words
    .replace(
      /\b\d{1,3}\.\d{2}\b(?=\s*(?:adv|otd|door|entry|tickets?|\+?bf|\+?fee|\+?fees))/gi,
      "",
    )
    // price-like ranges without currency (10/12, 8/10 etc.)
    .replace(/\b\d{1,3}(?:\.\d{2})?\s*\/\s*\d{1,3}(?:\.\d{2})?\b/g, "");

  // Convert dotted times (8.30 → 8:30) **after** removing prices
  s = s.replace(/\b(\d{1,2})\.(\d{2})\b/g, "$1:$2");

  // Strip jelly words & trailing range ends
  s = s
    .replace(
      /\b(doors?|from|start(?:s)?|show(?:time)?|music)\b\s*[:\-–]?\s*/g,
      "",
    )
    .replace(/\b(?:till|’?\s*til|til)\s*late\b/g, "")
    .replace(/\blate\b/g, "")
    // remove trailing range ends like " – 11pm"
    .replace(/\s*[–-]\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/g, "")
    .trim();

  return s;
}

/** Normalise many time-ish things to "HH:mm" (24h). Returns null if not parseable. */
function to24h(raw) {
  if (!raw) return null;
  // normalise & strip prices / ranges / jelly words first
  const s = cleanTimeCandidate(raw);

  // 12h with minutes (e.g. "9:30 pm")
  let m = s.match(/\b(\d{1,2})(?::(\d{2}))\s*(am|pm)\b/i);
  if (m) {
    let hh = parseInt(m[1], 10);
    const mm = m[2] || "00";
    const ap = m[3].toLowerCase();
    if (ap === "pm" && hh !== 12) hh += 12;
    if (ap === "am" && hh === 12) hh = 0;
    return String(hh).padStart(2, "0") + ":" + String(mm).padStart(2, "0");
  }

  // 12h hour only (e.g. "9 pm")
  m = s.match(/\b(\d{1,2})\s*(am|pm)\b/i);
  if (m) {
    let hh = parseInt(m[1], 10);
    const ap = m[2].toLowerCase();
    if (ap === "pm" && hh !== 12) hh += 12;
    if (ap === "am" && hh === 12) hh = 0;
    return String(hh).padStart(2, "0") + ":00";
  }

  // range like "7 pm – 11 pm" → take the first time
  m = s.match(
    /\b(\d{1,2}(?::\d{2})?\s*(?:am|pm))\s*[–-]\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/i,
  );
  if (m) return to24h(m[1]);

  // 24h HH:mm (includes dotted times already normalised by cleaner)
  m = s.match(/\b(\d{1,2}):(\d{2})\b/);
  if (m) {
    const hh = Math.min(23, Math.max(0, parseInt(m[1], 10)));
    const mm = Math.min(59, Math.max(0, parseInt(m[2], 10)));
    return String(hh).padStart(2, "0") + ":" + String(mm).padStart(2, "0");
  }

  // No safe guess for bare hours in the scraper
  return null;
}

/** Parse D/M/Y + optional time strictly, return ISO or null. */
function parseDMYWithTime(dateText = "", timeText = "") {
  const d = stripOrdinals(dateText);
  const t = normalizeWhitespace(timeText);
  if (!d) return null;
  const s = t ? `${d} ${t}` : d;

  const fmts = [
    "DD/MM/YYYY HH:mm:ss",
    "D/M/YYYY HH:mm:ss",
    "DD/MM/YYYY HH:mm",
    "D/M/YYYY HH:mm",
    "DD/MM/YYYY h:mm:ss a",
    "D/M/YYYY h:mm:ss a",
    "DD/MM/YYYY h:mm a",
    "D/M/YYYY h:mm a",
    "D MMMM YYYY HH:mm",
    "D MMM YYYY HH:mm",
    "D MMMM YYYY h:mm:ss a",
    "D MMM YYYY h:mm:ss a",
    "D MMMM YYYY h:mm a",
    "D MMM YYYY h:mm a",
    "DD/MM/YYYY",
    "D/M/YYYY",
    "D MMMM YYYY",
    "D MMM YYYY",
  ];
  for (const f of fmts) {
    try {
      const parsed = dayjs.tz(s, f, TZ, true);
      const iso = toISO(parsed);
      if (iso) return iso;
    } catch {
      // keep trying alternative formats
    }
  }
  return null;
}

/** Fuzzy text parser for when strict formats fail. */
function tryParseDateFromText(text) {
  const cleaned = normalizeWhitespace(text);
  if (!cleaned) return null;
  if (
    !/\d/.test(cleaned) &&
    !/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(cleaned)
  )
    return null;

  const formats = [
    "YYYY-MM-DD",
    "YYYY/MM/DD", // <- handles "2025/09/19"
    "D/M/YYYY",
    "DD/M/YYYY",
    "D/MM/YYYY",
    "DD/MM/YYYY",
    "ddd D/M/YYYY",
    "dddd D/M/YYYY",
    "ddd DD/MM/YYYY",
    "dddd DD/MM/YYYY",
    "D MMMM YYYY",
    "DD MMMM YYYY",
    "ddd D MMMM YYYY",
    "dddd D MMMM YYYY",
    "D MMM YYYY",
    "DD MMM YYYY",
    "ddd D MMM YYYY",
    "dddd D MMM YYYY",
  ];

  for (const f of formats) {
    try {
      const d = dayjs.tz(cleaned, f, TZ);
      const iso = toISO(d);
      if (iso) return iso;
    } catch {
      // try next format
    }
  }

  // Try date fragments inside the text
  const fragment =
    cleaned.match(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/)?.[0] ||
    cleaned.match(
      /\b\d{1,2}\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4}\b/i,
    )?.[0] ||
    cleaned.match(
      /\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{1,2}\s+\w+\s+\d{4}\b/i,
    )?.[0];

  if (fragment) {
    for (const f of formats) {
      try {
        const d = dayjs.tz(fragment, f, TZ);
        const iso = toISO(d);
        if (iso) return iso;
      } catch {
        // try next format
      }
    }
    try {
      const d2 = dayjs.tz(fragment, TZ);
      const iso2 = toISO(d2);
      if (iso2) return iso2;
    } catch {
      // continue to final fallback
    }
  }

  try {
    const d3 = dayjs.tz(cleaned, TZ);
    return toISO(d3) || null;
  } catch {
    return null;
  }
}

/* --------------------- JSON-LD Event extractor --------------------- */
function extractEventFromJSONLD($$, pageUrl) {
  try {
    const blocks = $$("script[type='application/ld+json']")
      .map((_, s) => $$(s).contents().text())
      .get();

    for (const raw of blocks) {
      try {
        const json = JSON.parse(raw);
        const items = Array.isArray(json) ? json : [json];
        for (const item of items) {
          const graphs = Array.isArray(item?.["@graph"])
            ? item["@graph"]
            : [item];
          for (const g of graphs) {
            if (!g || typeof g !== "object") continue;
            const types = Array.isArray(g["@type"]) ? g["@type"] : [g["@type"]];
            if (types.includes("Event")) {
              const title = normalizeWhitespace(g.name || g.headline || "");
              const startISO = g.startDate || null;
              const endISO = g.endDate || null;
              const address = normalizeWhitespace(
                g.location?.name ||
                  g.location?.address?.streetAddress ||
                  g.location?.address?.addressLocality ||
                  "",
              );

              const offersRaw = Array.isArray(g.offers)
                ? g.offers
                : g.offers
                  ? [g.offers]
                  : [];

              const tickets = offersRaw
                .map((o) => ({
                  label: normalizeWhitespace(o.name || "Tickets"),
                  url: safeNewURL(o.url || "", pageUrl),
                }))
                .filter((t) => t?.url);

              // keep raw offers so we can inspect availability later
              return {
                title,
                startISO,
                endISO,
                address,
                tickets,
                offers: offersRaw,
              };
            }
          }
        }
      } catch {
        /* continue */
      }
    }
  } catch {}
  return null;
}

// ---- helper: infer year/time for dates missing a year (numeric AND month-name) ----
function inferYearAndTime(dateText = "", timeText = "", tz = TZ) {
  const clean = stripOrdinals(String(dateText || ""))
    .replace(/,/g, " ")
    .trim();
  if (!clean) return { dateText, timeText };

  // already has a year?
  if (/\b\d{4}\b/.test(clean)) return { dateText: clean, timeText };

  const shortYear = clean.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2})$/);
  if (shortYear) {
    return {
      dateText: `${shortYear[1]}/${shortYear[2]}/20${shortYear[3]}`,
      timeText,
    };
  }

  const today = dayjs.tz(dayjs(), tz);

  // (A) numeric D/M or D-M or D.M
  let m = clean.match(/\b(\d{1,2})[\/\-.](\d{1,2})\b/);
  if (m) {
    const d = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) {
      let cand = dayjs.tz(
        `${today.year()}-${String(mo).padStart(2, "0")}-${String(d).padStart(
          2,
          "0",
        )}`,
        "YYYY-MM-DD",
        tz,
        true,
      );
      if (cand.isBefore(CUTOFF)) cand = cand.add(1, "year");
      return {
        dateText: cand.format("D/M/YYYY"),
        timeText: timeText?.trim() || "20:00",
      };
    }
  }

  // (B) month-name formats without year: "5 Nov", "Wed 5 November", etc.
  m = clean.match(
    /\b(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\w*\s+)?(\d{1,2})\s+([A-Za-z]+)\b/i,
  );
  if (m) {
    const d = parseInt(m[1], 10);
    const monName = m[2].toLowerCase();
    const monIndex = [
      "jan",
      "feb",
      "mar",
      "apr",
      "may",
      "jun",
      "jul",
      "aug",
      "sep",
      "oct",
      "nov",
      "dec",
    ].findIndex((s) => monName.startsWith(s));
    if (d >= 1 && d <= 31 && monIndex !== -1) {
      const mo = monIndex + 1;
      let cand = dayjs.tz(
        `${today.year()}-${String(mo).padStart(2, "0")}-${String(d).padStart(
          2,
          "0",
        )}`,
        "YYYY-MM-DD",
        tz,
        true,
      );
      if (cand.isBefore(CUTOFF)) cand = cand.add(1, "year");
      return {
        dateText: cand.format("D/M/YYYY"),
        timeText: timeText?.trim() || "20:00",
      };
    }
  }

  // fallback: return as-is
  return { dateText: clean, timeText };
}

/* ----------------------- Address fallbacks + resolver ---------------------- */
// Expanded aliases so we catch different spellings
const VENUE_ADDR = {
  // Canonical names
  "polar bear music club": "229 Spring Bank, Hull, HU3 1LR",
  "the welly club": "105-107 Beverley Rd, Hull, HU3 1TS",
  "the new adelphi club": "89 De Grey Street, Hull, HU5 2RU",
  "vox box": "64-70 Newland Ave, Hull, HU5 3AB",
  "union mash up": "22-24 Princes Ave, Hull, HU5 3QA",
  "dive hu5": "Unit 1, 78 Princes Ave, Hull HU5 3QJ",
  "the people's republic": "112 Newland Avenue, Hull, HU5 3AA",
  "mr moodys tavern": "6 Newland Ave, Hull HU5 3AF",
  "commun'ull": "178 Chanterlands Avenue, Hull HU5 3TR",
  "commun’ull": "178 Chanterlands Avenue, Hull HU5 3TR",
  underdog: "12a Princes Ave, Hull HU5 3QA",
  "pave bar": "16-20 Princes Ave, Hull HU5 3QA",
  "gardeners arms": "The Gardeners Arms, Hull HU5",
  "gardeners arm": "The Gardeners Arms, Hull HU5",
  "queens hotel": "Queens Hotel, Queens Road, Hull HU5 2RG",
  "soul 45": "45 Newland Ave, Hull HU5 3BE",
  "st john's": "Queens Rd, Hull HU5 2PY",
  "st johns": "Queens Rd, Hull HU5 2PY",

  // Common aliases / signage
  "polar bear": "229 Spring Bank, Hull, HU3 1LR",
  adelphi: "89 De Grey Street, Hull, HU5 2RU",
  "vox box bar": "64-70 Newland Ave, Hull, HU5 3AB",
  umu: "22-24 Princes Ave, Hull, HU5 3QA",
  "union mashup": "22-24 Princes Ave, Hull, HU5 3QA",
  "dive bar": "Unit 1, 78 Princes Ave, Hull HU5 3QJ",
  "mr moody's tavern": "6 Newland Ave, Hull HU5 3AF",
  "the gardeners arms": "The Gardeners Arms, Hull HU5",
  "the queens hotel": "Queens Hotel, Queens Road, Hull HU5 2RG",
};

/** Resolve a postal address using:
 *  1) rawAddress if it already contains a Hull postcode or looks complete
 *  2) fuzzy match of venue/source against known aliases
 */
function resolveAddress(rawAddress = "", venue = "", source = "") {
  const clean = normalizeWhitespace(rawAddress);
  if (/\bHU\d+\s*\d?[A-Z]{2}\b/i.test(clean) || /Hull/i.test(clean)) {
    return clean;
  }
  const v = normalizeWhitespace(venue).toLowerCase();
  const s = normalizeWhitespace(source).toLowerCase();

  // direct hit
  if (VENUE_ADDR[v]) return VENUE_ADDR[v];
  if (VENUE_ADDR[s]) return VENUE_ADDR[s];

  const allKeys = Object.keys(VENUE_ADDR);

  // substring / keyword hits
  const hit =
    allKeys.find((k) => v.includes(k)) ||
    allKeys.find((k) => s.includes(k)) ||
    null;

  return hit ? VENUE_ADDR[hit] : clean; // return clean (possibly empty) if no match
}

function escapeRegexForPattern(text = "") {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripVenueFromTitle(title = "", venue = "", source = "") {
  const original = normalizeWhitespace(title);
  if (!original) return original;

  let cleaned = original;
  const names = unique([
    normalizeWhitespace(venue),
    normalizeWhitespace(source),
    "The Adelphi Club",
    "The New Adelphi Club",
    "Polar Bear",
    "Polar Bear Music Club",
  ]).filter(Boolean);

  for (const name of names) {
    const safeName = escapeRegexForPattern(name);

    // Remove "Event - Venue" / "Event | Venue" style suffixes
    cleaned = cleaned.replace(
      new RegExp(
        `\\s*[\\-|–—|•·:,]\\s*${safeName}(?:\\s+in\\s+hull)?\\s*$`,
        "i",
      ),
      "",
    );

    // Remove "Venue - Event" style prefixes
    cleaned = cleaned.replace(
      new RegExp(`^${safeName}(?:\\s+in\\s+hull)?\\s*[\\-|–—|•·:,]\\s*`, "i"),
      "",
    );

    // Remove trailing duplicate venue without separator (rare)
    cleaned = cleaned.replace(
      new RegExp(`\\s+${safeName}(?:\\s+in\\s+hull)?\\s*$`, "i"),
      "",
    );
  }

  cleaned = normalizeWhitespace(cleaned);
  return cleaned || original;
}

/* ------------------------ Canonical event builder ------------------- */
// - Decodes / normalizes all text
// - Ensures an address using VENUE_ADDR when missing
function buildEvent({
  source,
  venue,
  url,
  title,
  dateText,
  timeText,
  startISO, // optional: trusted ISO (e.g., JSON-LD)
  endISO, // optional
  address, // optional: raw address; resolver will fill if missing
  tickets = [], // optional: [{label, url}]
  tz = "Europe/London",
  soldOut = false,
  freeEntry,
  priceText, // optional: raw price text from page
}) {
  // ---------- Clean / normalise text ----------
  const src = normalizeWhitespace(source || "");
  const ven = normalizeWhitespace(venue || "");
  const href = String(url || "").trim(); // keep as-is; validated elsewhere
  const ttl = stripVenueFromTitle(title || "", ven, src);
  const dTxt = normalizeWhitespace(dateText || "");
  const tTxt = normalizeWhitespace(timeText || "");
  const addr = normalizeWhitespace(address || "");

  // ---------- Start time resolution ----------
  // 1) Trust a valid startISO if provided
  let start = toISO(startISO);
  const hasDateTokens =
    /\d/.test(dTxt) ||
    /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i.test(dTxt);

  // 2) Else strict parse date+time (prefers explicit page time if present)
  if (!start && hasDateTokens) {
    // If we have a clear time, try strict D/M/Y + time first
    const t24 = to24h(tTxt || "");
    if (dTxt && t24) {
      const strict = dayjs.tz(
        `${dTxt} ${t24}`,
        [
          "D/M/YYYY HH:mm",
          "DD/MM/YYYY HH:mm",
          "D MMM YYYY HH:mm",
          "D MMMM YYYY HH:mm",
        ],
        tz,
      );
      start = toISO(strict);
    }
  }

  // 3) Else try general strict helper (covers more formats)
  if (!start && hasDateTokens) {
    start = parseDMYWithTime(dTxt, tTxt); // returns ISO or null
  }

  // 4) Final fallback: fuzzy parse from any combined text (only if we had any date-ish text)
  if (!start && hasDateTokens) {
    start = tryParseDateFromText(`${dTxt} ${tTxt}`); // returns ISO or null
  }

  // ---------- Display helpers ----------
  let displayTime24 = "";
  let displayDateTimeLocal = "";

  // Prefer a computed local time from `start`;
  // if missing, fall back to a parsed "HH:mm" from the provided timeText.
  if (start) {
    const local = dayjs(start).tz(tz);
    if (local.isValid()) {
      displayTime24 = local.format("HH:mm");
      displayDateTimeLocal = local.format("YYYY-MM-DD HH:mm");
    }
  } else {
    const t24 = to24h(tTxt || "");
    if (t24) displayTime24 = t24;
  }

  // ---------- Address (guaranteed when venue/source is known) ----------
  const resolvedAddress = resolveAddress(addr, ven, src);

  // ---------- Tickets: clean + de-dupe by URL ----------
  const seenUrls = new Set();
  const cleanTickets = (tickets || [])
    .filter((t) => t && t.url) // only keep with URL
    .map((t) => ({
      label: normalizeWhitespace(t.label || "Tickets"),
      url: String(t.url).trim(),
    }))
    .filter((t) => {
      if (seenUrls.has(t.url)) return false;
      seenUrls.add(t.url);
      return true;
    });

  // ---------- Return canonical shape ----------
  const ev = {
    source: src,
    venue: ven,
    url: href,
    title: ttl,
    start: start || null,
    end: toISO(endISO) || null,
    dateText: dTxt,
    timeText: tTxt,
    address: resolvedAddress, // ← always filled when recognised
    tickets: cleanTickets,
    scrapedAt: new Date().toISOString(),
    soldOut,
    ...(priceText && { priceText: normalizeWhitespace(priceText) }),
    freeEntry: !!freeEntry,
  };

  // Non-breaking display extras your UI can use if present
  if (displayTime24) ev.displayTime24 = displayTime24; // "HH:mm"
  if (displayDateTimeLocal) ev.displayDateTime24 = displayDateTimeLocal; // "YYYY-MM-DD HH:mm" in TZ

  return ev;
}

/* -------------------------- CSV utilities -------------------------- */
// Split a CSV line into fields (handles quotes and escaped quotes)
function splitCSVLine(line) {
  const out = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } // escaped quote ""
        else inQ = false;
      } else {
        cur += c;
      }
    } else {
      if (c === '"') inQ = true;
      else if (c === ",") {
        out.push(cur);
        cur = "";
      } else cur += c;
    }
  }
  out.push(cur);
  return out;
}
function parseCSV(text) {
  const lines = String(text)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length);
  if (!lines.length) return { headers: [], rows: [] };
  const rawHeaders = splitCSVLine(lines[0]);
  const headers = rawHeaders.map((h) =>
    String(h || "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "_"),
  );
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = splitCSVLine(lines[i]);
    const obj = {};
    headers.forEach((h, idx) => (obj[h] = cols[idx] ?? ""));
    rows.push(obj);
  }
  return { headers, rows };
}
function pick(obj, keys) {
  for (const k of keys) {
    const kk = k.toLowerCase().replace(/[^a-z0-9]+/g, "_");
    if (obj[kk] != null && String(obj[kk]).trim() !== "")
      return String(obj[kk]);
  }
  return "";
}
log("[boot] inferYearAndTime available =", typeof inferYearAndTime);

/* ============================= SCRAPERS ============================ */

// Venue coordinates (lat, lon) for distance calculation from city center
const VENUE_COORDS = {
  "Polar Bear Music Club": { lat: 53.7656, lon: -0.3364 },
  "The New Adelphi Club": { lat: 53.7762, lon: -0.3406 },
  "The Welly Club": { lat: 53.7709, lon: -0.3413 },
  "Molly Mangan's": { lat: 53.7673, lon: -0.3391 },
  "Union Mash Up": { lat: 53.7697, lon: -0.3375 },
  "DIVE HU5": { lat: 53.7701, lon: -0.337 },
  "The People's Republic": { lat: 53.7677, lon: -0.3404 },
  "Mr Moody's Tavern": { lat: 53.7671, lon: -0.3407 },
  "Commun'ull": { lat: 53.7648, lon: -0.3375 },
  "Späti Bar": { lat: 53.7683, lon: -0.3403 },
  Hoi: { lat: 53.7697, lon: -0.3375 },
  "Newland Tap": { lat: 53.769, lon: -0.34 },
  Underdog: { lat: 53.7686, lon: -0.3375 },
  "Pave Bar": { lat: 53.7686, lon: -0.3375 },
  "St John's": { lat: 53.7678, lon: -0.3398 },
};

// Calculate distance between two lat/lon points (in km)
function getDistance(coord1, coord2) {
  if (!coord1 || !coord2) return null;
  const R = 6371; // Earth radius in km
  const dLat = ((coord2.lat - coord1.lat) * Math.PI) / 180;
  const dLon = ((coord2.lon - coord1.lon) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((coord1.lat * Math.PI) / 180) *
      Math.cos((coord2.lat * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// Hull city center coordinates
const HULL_CENTER = { lat: 53.7431, lon: -0.337 };
// ------- Reusable CSV scraper for a single venue -------
/* -------- CSV-driven single-venue scraper (patched) -------- */
async function scrapeCsvVenue({ name, csvUrl, address, tz = TZ }) {
  const TAG = `[csv:${name}]`;
  const rowLog = (...args) => {
    if (CSV_DEBUG) log(...args);
  };
  log(`${TAG} start: ${csvUrl}`);

  // --- fetch CSV ---
  let res;
  try {
    res = await fetchWithTimeout(csvUrl, {
      headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
      timeoutMs: 15000,
      retries: 1,
    });
  } catch (e) {
    log(`${TAG} fetch failed: ${e.message}`);
    return [];
  }

  log(`${TAG} HTTP ${res.status}`);
  if (!res.ok) return [];

  let csv;
  try {
    csv = await res.text();
  } catch (e) {
    log(`${TAG} read body failed: ${e.message}`);
    return [];
  }

  const { headers, rows } = parseCSV(csv);
  if (!rows.length) {
    log(`${TAG} no rows`);
    return [];
  }
  log(`${TAG} headers: ${headers.slice(0, 12).join(", ")}`);

  // --- helpers (minimal) ---
  const norm = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/\u00a0/g, " ")
      .replace(/[()]/g, "")
      .replace(/[/_,.-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const findCol = (names) => {
    const hs = headers.map(norm);
    for (const n of names) {
      const i = hs.indexOf(norm(n));
      if (i !== -1) return i;
    }
    const want = names.map(norm);
    for (let i = 0; i < hs.length; i++) {
      if (want.some((w) => hs[i].includes(w))) return i;
    }
    return -1;
  };

  const readCell = (row, idx) => {
    if (idx < 0) return "";
    if (Array.isArray(row)) return row[idx] ?? "";
    const key = headers[idx];
    return row[key] ?? "";
  };

  const findUrls = (text) =>
    String(text || "").match(/https?:\/\/[^\s,;"]+/gi) || [];

  // 💪 more-forgiving header guesses
  const TIX_HEADERS = [
    "Optional (tickets/link)",
    "optional tickets/link",
    "optional tickets link",
    "tickets",
    "ticket_url",
    "booking",
    "book",
  ];
  const PRICE_HEADERS = [
    "price",
    "cost",
    "admission",
    "entry",
    "ticket_price",
    "price_",
  ];
  const TITLE_HEADERS = ["title", "event", "name", "event_name"];
  const DATE_HEADERS = [
    "date",
    "event_date",
    "when",
    "date_dd_mm_yyyy_",
    "event_date_dd_mm_yyyy_",
    "date_",
  ];
  const TIME_HEADERS = [
    "time",
    "start_time",
    "doors",
    "starts",
    "start_time_hh_mm_",
    "event_time",
    "time_",
  ];
  const URL_HEADERS = [
    "url",
    "link",
    "event_link",
    "page",
    "website",
    "facebook_event",
    "tickets_url",
  ];
  const START_HEADERS = [
    "start",
    "start_iso",
    "starttime",
    "start_time",
    "datetime",
    "date_time",
  ];
  const END_HEADERS = ["end", "end_iso", "endtime", "end_time"];

  const tixCol = findCol(TIX_HEADERS);
  if (tixCol === -1) {
    log(
      `${TAG} [WARN] tickets column not found (looked for: ${TIX_HEADERS.join(
        " | ",
      )})`,
    );
  } else {
    log(`${TAG} tickets column = ${tixCol + 1}: "${headers[tixCol]}"`);
  }

  const priceCol = findCol(PRICE_HEADERS);
  if (priceCol === -1) {
    log(
      `${TAG} [WARN] price column not found (looked for: ${PRICE_HEADERS.join(
        " | ",
      )})`,
    );
  } else {
    log(`${TAG} price column = ${priceCol + 1}: "${headers[priceCol]}"`);
  }

  const out = [];
  let kept = 0,
    skippedPast = 0,
    skippedEmpty = 0,
    errors = 0;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rowTag = `${TAG} row ${i + 1}/${rows.length}`;

    const title = normalizeWhitespace(pick(r, TITLE_HEADERS));
    let dateText = stripOrdinals(pick(r, DATE_HEADERS));

    let url = pick(r, URL_HEADERS);

    if (!dateText) {
      const dayStr = pick(r, ["day"]);
      const monthStr = pick(r, ["month"]);
      const yearStr = pick(r, ["year", "yyyy"]);
      const combo = [dayStr, monthStr, yearStr].filter(Boolean).join(" ");
      if (combo) dateText = combo;
    }

    const timeText = pick(r, TIME_HEADERS);
    const startRaw = pick(r, START_HEADERS);
    const endRaw = pick(r, END_HEADERS);

    rowLog(
      `${rowTag} | date='${dateText}' time='${timeText}' title='${title}'`,
    );

    // 🎟️ Tickets URL(s)
    let ticketsRaw = readCell(r, tixCol);
    let ticketUrls = findUrls(ticketsRaw);

    const rowText = normalizeWhitespace(
      (Array.isArray(r) ? r.join(" ") : Object.values(r).join(" ")) || "",
    );
    if (!rowText) {
      skippedEmpty++;
      continue;
    }

    // mark sold out / free
    const soldOut = isSoldOut(`${title} ${rowText}`);
    const freeEntry = isFreeEntry(`${title} ${rowText} ${ticketsRaw}`);

    // fallback: scan whole row if needed
    if (!ticketUrls.length) {
      const whole = Array.isArray(r) ? r.join(" ") : Object.values(r).join(" ");
      ticketUrls = findUrls(whole);
      if (ticketUrls.length) {
        rowLog(
          `${rowTag} 🎟️ scanned row found URL(s): ${ticketUrls.join(", ")}`,
        );
      }
    }

    if (ticketUrls.length) {
      rowLog(`${rowTag} 🎟️ tickets: ${ticketUrls.join(", ")}`);
      if (!url || !/^https?:\/\//i.test(url)) {
        url = ticketUrls[0];
        rowLog(`${rowTag} 🔗 using tickets link as Open URL: ${url}`);
      }
    } else {
      const prev = (ticketsRaw && String(ticketsRaw).slice(0, 80)) || "(empty)";
      rowLog(`${rowTag} no ticket link. Raw cell preview: ${prev}`);
    }

    const tickets = (ticketUrls.slice(0, 5) || [])
      .map((u) => ({ label: "Tickets", url: safeNewURL(u, url || undefined) }))
      .filter((t) => t.url);

    // 🛡️ Wrap *all* date logic + buildEvent in a try/catch so one bad row
    // can’t kill the whole scraper.
    try {
      // 🧠 Infer year/time when the sheet omits them (e.g., "10/10")
      const { dateText: dateWithYear, timeText: timeWithDefault } =
        inferYearAndTime(dateText, timeText, tz);

      const startISO =
        toISO(startRaw) ||
        (dateWithYear && (parseDMYWithTime(dateWithYear, timeWithDefault) ||
        tryParseDateFromText(`${dateWithYear} ${timeWithDefault}`))) ||
        null;

      const endISO = toISO(endRaw) || null;

      // Extract price from CSV
      const priceText = normalizeWhitespace(readCell(r, priceCol)) || null;

      // Debug: see what we ended up with
      rowLog(
        `${rowTag} parsed startISO=${
          startISO || "(null)"
        } from date='${dateWithYear}' time='${timeWithDefault}'`,
      );
      if (!startISO) rowLog(`${rowTag} [WARN] still undated after inference`);

      const ev = buildEvent({
        source: name,
        venue: name,
        url,
        title,
        dateText,
        timeText,
        startISO,
        endISO,
        address,
        tickets,
        tz,
        soldOut,
        freeEntry,
        ...(priceText && { priceText }),
      });

      if (ev.start) {
        const d = dayjs(ev.start);
        if (d.isValid() && d.isBefore(CUTOFF)) {
          skippedPast++;
          rowLog(`${rowTag} ⏭️ past -> skip`);
          continue;
        }
      }

      if (!ev.title && !ev.url && !ev.start && !ev.venue) {
        skippedEmpty++;
        rowLog(`${rowTag} ⏭️ empty -> skip`);
        continue;
      }

      out.push(ev);
      kept++;
      rowLog(`${rowTag} [OK] kept | ${ev.title?.slice(0, 80) || ""}`);
    } catch (e) {
      errors++;
      log(`${rowTag} [ERR] row-level error: ${e.message}`);
      continue;
    }
  }

  log(
    `${TAG} done: kept=${kept}, skippedPast=${skippedPast}, skippedEmpty=${skippedEmpty}, errors=${errors}`,
  );
  return out;
}

/* -------- QUEENS HOTEL ------------------------------------------- */
// Reads the venue's official dated feed and checked public schedule.
async function scrapeQueensHotel() {
  return scrapeRemainingVenue("Queens Hotel");
}

async function scrapeSoul45() {
  return scrapeRemainingVenue("Soul 45");
}

async function scrapeRemainingVenue(name) {
  const records = await extractRemainingVenue(name);
  const result = remainingSourceResults.get(name);
  for (const note of result.notes) log(`[source:${name}] [warn] ${note}`);
  log(`[source:${name}] extracted event/schedule records: ${records.length} (not a count of independent advertisements)`);
  return records.map(record => {
    const event = buildEvent({ source: name, venue: name, url: record.url,
      title: record.title, dateText: name === "Soul 45" && !record.startISO ? "" : record.dateText, timeText: record.timeText,
      startISO: record.startISO, endISO: record.endISO, freeEntry: record.freeEntry });
    return { ...event, dateText: record.dateText || "", timeText: record.timeText || "",
      description: record.description || "", ...(record.timeText && { displayTime24: record.timeText }) };
  });
}

/* -------- POLAR BEAR ---------------------------------------------- */
// Source List: https://www.polarbearmusicclub.co.uk/whatson
async function scrapePolarBear() {
  log("[polar] list");
  const base = "https://www.polarbearmusicclub.co.uk";
  const listURL = `${base}/whatson`;
  const baseHost = new URL(base).hostname;

  let html;
  try {
    const res = await fetch(listURL, {
      headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
    });
    html = await res.text();
  } catch (e) {
    log("[polar] list fetch failed:", e.message);
    return [];
  }

  const $ = cheerio.load(html);
  const rawLinks = $("a[href]")
    .map((_, a) => $(a).attr("href"))
    .get();

  // Candidate detail links live under /whatson/<slug>
  const eventLinks = unique(
    rawLinks
      .map((h) => safeNewURL(h, base))
      .filter(Boolean)
      .filter((u) => {
        try {
          const uu = new URL(u);
          if (uu.hostname !== baseHost) return false;
          if (!/^\/whatson\/[^/?#]+$/.test(uu.pathname)) return false;
          if (/google|ics|calendar|format=ical/i.test(u)) return false;
          return true;
        } catch {
          return false;
        }
      })
      .map((u) => {
        const x = new URL(u);
        x.search = "";
        x.hash = "";
        return x.toString();
      }),
  );

  log(`[polar] candidate detail links: ${eventLinks.length}`);

  const out = [];
  for (const url of eventLinks) {
    try {
      const r2 = await fetch(url, {
        headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
      });
      const html2 = await r2.text();
      const $$ = cheerio.load(html2);

      // Prefer JSON-LD
      const fromLD = extractEventFromJSONLD($$, url) || {};
      let title =
        fromLD.title ||
        $$("h1").first().text().trim() ||
        $$("title").text().trim();

      const $h1 = $$("h1").first();
      const near = normalizeWhitespace(
        ($h1.text() || "") +
          " " +
          $h1.nextAll().slice(0, 4).text() +
          " " +
          $h1.parent().next().text(),
      );
      const big = normalizeWhitespace(
        $$("main, article, .event, body").first().text(),
      );

      // Date (look in nearby first, then big sweep)
      const dateText =
        near.match(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/)?.[0] ||
        near.match(/\b\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i)?.[0] ||
        near.match(
          /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i,
        )?.[0] ||
        big.match(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/)?.[0] ||
        big.match(/\b\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i)?.[0] ||
        big.match(
          /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i,
        )?.[0] ||
        "";

      const timeText = extractTimeFrom(near) || extractTimeFrom(big) || "";

      const startISO =
        fromLD.startISO ||
        parseDMYWithTime(dateText, timeText) ||
        tryParseDateFromText(stripOrdinals(`${dateText} ${timeText}`));

      const address =
        fromLD.address ||
        $$("a[href*='maps.google'], a[href*='g.page']")
          .parent()
          .text()
          .trim() ||
        big.match(/\bHull\b.*?(HU\d\w?\s*\d\w\w)\b/i)?.[0] ||
        "";

      const tickets = $$("a[href]")
        .filter((_, a) =>
          /(seetickets|fatsoma|ticketweb|ticketmaster|gigantic|skiddle|eventbrite|ticketsource|eventim)/i.test(
            $$(a).attr("href") || "",
          ),
        )
        .map((_, a) => {
          const href = $$(a).attr("href") || "";
          const u = safeNewURL(href, url);
          return u ? { label: $$(a).text().trim() || "Tickets", url: u } : null;
        })
        .get()
        .filter(Boolean);

      const pageText = [near, big, title].join(" ");
      const soldOut =
        isSoldOut(pageText) || offersIndicateSoldOut(fromLD.offers);

      const freeEntry = isFreeEntry([title, near, big].join(" "));

      // Extract price from page text if available
      const priceText = extractPriceText(pageText);

      const ev = buildEvent({
        source: "Polar Bear Music Club",
        venue: "Polar Bear Music Club",
        url,
        title,
        dateText,
        timeText,
        startISO,
        endISO: fromLD.endISO || null,
        address,
        tickets,
        soldOut,
        freeEntry,
        ...(priceText && { priceText }),
      });

      // Filter past if we parsed a date
      if (ev.start) {
        const d = dayjs(ev.start);
        if (d.isValid() && d.isBefore(CUTOFF)) {
          continue;
        }
      }

      out.push(ev);
      await sleep(60);
    } catch (e) {
      log("Polar Bear event error:", e.message, url);
    }
  }

  log(`[polar] done, events: ${out.length}`);
  return out;
}

/* -------- THE NEW ADELPHI CLUB ----------------------------------- */
// Source list: https://www.theadelphi.com/events/
export function parseAdelphiEventDetails(html) {
  const $ = cheerio.load(html);
  const ticketsByURL = new Map();
  const pageText = normalizeWhitespace($("body").text());
  const priceText = extractPriceText(pageText);
  const freeEntry = isFreeEntry(pageText) || /\bfree as always\b/i.test(pageText);

  $("a[href]").each((_, anchor) => {
    const $anchor = $(anchor);
    let ticketURL;
    try {
      ticketURL = new URL($anchor.attr("href"), "https://www.theadelphi.com");
    } catch {
      return;
    }
    if (!["http:", "https:"].includes(ticketURL.protocol)) return;

    const label = normalizeWhitespace($anchor.text());
    const $parent = $anchor.parent();
    const parentTag = $parent.prop("tagName")?.toLowerCase();
    const $context = $anchor.closest("p, li");
    const hasLocalContext =
      $context.length > 0 ||
      ["span", "strong", "em", "button"].includes(parentTag);
    const parentText = normalizeWhitespace(
      hasLocalContext ? ($context.length ? $context.text() : $parent.text()) : "",
    );
    const price =
      extractPriceText(label) ||
      (parentText && extractPriceText(parentText));
    if (
      ticketURL.hostname === "deref-gmx.com" &&
      ticketURL.searchParams.has("to")
    ) {
      try {
        ticketURL = new URL(ticketURL.searchParams.get("to"));
      } catch {
        return;
      }
    }
    if (
      ticketURL.hostname === "theadelphi.com" ||
      ticketURL.hostname.endsWith(".theadelphi.com")
    ) {
      return;
    }
    if (
      !/tickets?|eventim|wegottickets|gigantic|humanitix|dice|eventbrite|skiddle|bigcartel/i.test(
        ticketURL.hostname,
      ) &&
      !/\b(?:tickets here|buy now)\b/i.test(label) &&
      !price
    ) {
      return;
    }

    ticketURL.searchParams.delete("fbclid");
    for (const key of [...ticketURL.searchParams.keys()]) {
      if (/^utm_/i.test(key)) ticketURL.searchParams.delete(key);
    }
    const ticket = { label: label || "Tickets", url: ticketURL.href };
    const existing = ticketsByURL.get(ticketURL.href);
    if (!existing || price) ticketsByURL.set(ticketURL.href, ticket);
  });

  return { tickets: [...ticketsByURL.values()], priceText, freeEntry };
}

async function scrapeAdelphi() {
    const base = "https://www.theadelphi.com";
    const listURL = `${base}/events/`;

    log("[adelphi] list scrape");

    let html;
    try {
        const res = await fetch(listURL, {
            headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
        });
        html = await res.text();
    } catch (err) {
        log("[adelphi] [ERR] failed:", err.message);
        return [];
    }

    const $ = cheerio.load(html);
    const out = [];
    const candidates = [];

    // Target event list items with schema.org markup
    $("ul.tour-dates.current-dates > li.group").each((_, li) => {
        const $li = $(li);

        // Get the date from meta tag
        const startDateMeta = $li.find("meta[itemprop='startDate']").attr("content");

        // Extract date from the <p class="tour-date"> element
        const $dateEl = $li.find("p.tour-date");
        const day = $dateEl.find("span.day").text().trim();
        const monthText = $dateEl.text().replace(day, "").replace(/\d{4}/, "").trim();
        const year = $dateEl.find("span.year").text().trim();
        const timeText = $dateEl.find("span.time").text().trim() || "20:00";

        // Get title and URL from the name span
        const $titleLink = $li.find("span.sub-head[itemprop='name'] a[itemprop='url']");
        const title = normalizeWhitespace($titleLink.text());
        if (!title) return;
        if (/private\s*(?:event|party)/i.test(title)) return;

        const url = safeNewURL($titleLink.attr("href"), base);
        if (!url) return;

        const text = normalizeWhitespace($li.text());

        // Construct date string
        let dateText = "";
        let startISO = null;

        if (startDateMeta && startDateMeta !== "--") {
            // Use the meta tag date (YYYY-MM-DD format)
            const d = dayjs.tz(startDateMeta, "YYYY-MM-DD", TZ);
            if (d.isValid()) {
                // Combine with time to get full ISO
                const time24 = to24h(timeText) || "20:00";
                const [hh, mm] = time24.split(":").map(n => parseInt(n, 10));
                const withTime = d.hour(hh).minute(mm).second(0).millisecond(0);
                startISO = toISO(withTime);
                dateText = d.format("D MMMM YYYY");
            }
        } else if (day && year) {
            // Construct from parsed components (e.g. "23 Jul 2026")
            dateText = `${day} ${monthText} ${year}`.trim();
            startISO = parseDMYWithTime(dateText, timeText) || tryParseDateFromText(dateText);
        }

        const priceText = extractPriceText(text);
        const freeEntry = isFreeEntry(text);

        if (startISO && dayjs(startISO).isBefore(CUTOFF)) return;
        candidates.push({ title, url, dateText, timeText, startISO, text, priceText, freeEntry });
    });

    let nextCandidate = 0;
    const workerCount = Math.min(3, candidates.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
        while (nextCandidate < candidates.length) {
            const candidateIndex = nextCandidate++;
            const candidate = candidates[candidateIndex];
            let tickets = [];
            let detailPriceText = null;
            let detailFreeEntry = false;
            try {
                const detailResponse = await fetchWithTimeout(candidate.url, {
                    headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
                    timeoutMs: 10000,
                    retries: 0,
                });
                ({
                    tickets,
                    priceText: detailPriceText,
                    freeEntry: detailFreeEntry,
                } = parseAdelphiEventDetails(await detailResponse.text()));
            } catch (err) {
                log(`[adelphi] [warn] event details unavailable (${candidate.url}):`, err.message);
            }

            out[candidateIndex] = buildEvent({
                source: "The Adelphi Club",
                venue: "The New Adelphi Club",
                ...candidate,
                tickets,
                soldOut: isSoldOut(candidate.text),
                freeEntry: candidate.freeEntry || detailFreeEntry,
                ...((detailPriceText || candidate.priceText) && {
                    priceText: detailPriceText || candidate.priceText,
                }),
            });
        }
    }));

    log(`[adelphi] done, events: ${out.length}`);
    return out;
}


/* -------- THE PEOPLE'S REPUBLIC (Untappd) -------------------------- */
/* Source List: https://untappd.com/v/the-peoples-republic/4588756/events */
async function scrapeTPR() {
  log("[tpr] list");
  let facebookEvents = [];
  try {
    facebookEvents = (await scrapeTPRFacebook()).map(event => buildEvent({
      source: "The People's Republic",
      venue: "The People's Republic",
      ...event,
    }));
    log(`[tpr] Facebook dated occurrences: ${deduplicateEvents(facebookEvents).length}`);
  } catch (error) {
    log("[tpr] [warn] Facebook source unavailable:", error.message);
  }
  const websiteURL = "http://thepeoplesrepublic.co.uk/";
  const schedules = [];
  try {
    const response = await fetchWithTimeout(websiteURL, {
      headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
      timeoutMs: 15000,
      retries: 1,
    });
    for (const schedule of parseTPRSchedules(await response.text())) {
      const event = buildEvent({
        source: "The People's Republic",
        venue: "The People's Republic",
        url: websiteURL,
        title: schedule.title,
        freeEntry: schedule.freeEntry,
      });
      schedules.push({
        ...event,
        dateText: schedule.dateText,
        timeText: schedule.timeText,
        displayTime24: to24h(schedule.timeText),
        description: schedule.description,
      });
    }
    log(`[tpr] website recurring schedules: ${schedules.length}`);
  } catch (error) {
    log("[tpr] website fetch failed:", error.message);
  }
  const base = "https://untappd.com";
  const listURL = "https://untappd.com/v/the-peoples-republic/4588756/events";
  const baseHost = new URL(base).hostname;

  // -------- helpers --------
  const NOW = dayjs();
  const FUTURE_WINDOW_YEARS = 2;

  const isSaneYear = (iso) => {
    try {
      const d = new Date(iso);
      if (!Number.isFinite(+d)) return false;
      const y = d.getUTCFullYear();
      const yearNow = NOW.year();
      // Keep it relatively tight to avoid 2038 ghosts
      return y >= 2022 && y <= yearNow + FUTURE_WINDOW_YEARS;
    } catch {
      return false;
    }
  };

  const VENUE_NAME = "The People's Republic";

  const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  function cleanTPRTitle(title = "") {
    let x = title;

    // remove “… hosted by The People's Republic” (with/without separators)
    const hostedBy = new RegExp(
      String.raw`\s*(?:[-–—•|·]\s*)?(?:\(?\s*)?hosted by\s+${escapeRegex(
        VENUE_NAME,
      )}\s*\)?\s*$`,
      "i",
    );
    x = x.replace(hostedBy, "");

    // also remove trailing “@ The People's Republic” or “at The People’s Republic”
    const atVenue = new RegExp(
      String.raw`\s*(?:[-–—•|·]\s*)?(?:@|at)\s+${escapeRegex(VENUE_NAME)}\s*$`,
      "i",
    );
    x = x.replace(atVenue, "");

    // tidy leftover trailing separators/spaces
    x = x.replace(/\s*(?:[-–—•|·])\s*$/g, "");
    x = x.replace(/\s{2,}/g, " ").trim();

    // never return empty
    return x || title.trim();
  }

  const isWithinFutureWindow = (iso) => {
    const d = dayjs(iso);
    return (
      d.isValid() &&
      d.isBefore(NOW.add(FUTURE_WINDOW_YEARS, "years").endOf("year"))
    );
  };

  const pickTime = (text = "") => {
    const t = normalizeWhitespace(text);
    return (
      t.match(/\b\d{1,2}[:.]\d{2}\s*(am|pm)\b/i)?.[0] ||
      t.match(/\b\d{1,2}\s*(am|pm)\b/i)?.[0] ||
      t.match(
        /\bdoors?\s*[:\-]?\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i,
      )?.[1] ||
      t.match(/\b\d{1,2}:\d{2}\b/)?.[0] ||
      ""
    );
  };

  function collectEventLinks($$, pageUrl) {
    const links = new Set();
    const add = (u) => {
      const abs = safeNewURL(u, pageUrl);
      if (!abs) return;
      try {
        const x = new URL(abs);
        if (x.hostname !== baseHost) return;
        if (/\/event\/\d+(?:\/|$)/i.test(x.pathname)) {
          x.search = "";
          x.hash = "";
          links.add(x.toString());
        }
      } catch {}
    };
    $$("a[href]").each((_, a) => add($$(a).attr("href")));
    // JSON-LD (ItemList/Event)
    $$("script[type='application/ld+json']").each((_, s) => {
      const raw = $$(s).contents().text();
      try {
        const json = JSON.parse(raw);
        const nodes = Array.isArray(json) ? json : [json];
        for (const node of nodes) {
          const graphs = Array.isArray(node?.["@graph"])
            ? node["@graph"]
            : [node];
          for (const g of graphs) {
            if (!g || typeof g !== "object") continue;
            const types = Array.isArray(g["@type"]) ? g["@type"] : [g["@type"]];
            if (types.includes("Event") && g.url) add(g.url);
            if (
              types.includes("ItemList") &&
              Array.isArray(g.itemListElement)
            ) {
              for (const it of g.itemListElement)
                add(it?.url || it?.item?.url || it?.["@id"]);
            }
          }
        }
      } catch {}
    });
    return [...links];
  }

  // Pull {dateText,timeText} per event id from the LIST (requires 4-digit year)
  // Note: Untappd venue list often lacks a year — so this will usually be empty, which is OK.
  function harvestListHints($, pageUrl) {
    const hints = new Map(); // id -> { dateText, timeText }
    const cards = [
      ...$("li, .event, .item, .card, [class*='event']").toArray(),
    ];
    for (const el of cards) {
      const $el = $(el);
      const text = normalizeWhitespace($el.text() || "");
      if (!text) continue;

      const href = $el.find("a[href*='/event/']").attr("href") || "";
      const abs = safeNewURL(href, pageUrl);
      const id = abs && (abs.match(/\/event\/(\d+)(?:\/|$)/i) || [])[1];
      if (!id) continue;

      const dateText =
        text.match(
          /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\w*,?\s+\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i,
        )?.[0] ||
        text.match(/\b\d{1,2}\s+\w+\s+\d{4}\b/i)?.[0] ||
        text.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] ||
        "";

      const timeText =
        text.match(/\b\d{1,2}[:.]\d{2}\s*(am|pm)\b/i)?.[0] ||
        text.match(/\b\d{1,2}\s*(am|pm)\b/i)?.[0] ||
        text.match(/\b\d{1,2}:\d{2}\b/)?.[0] ||
        "";

      if (/\b\d{4}\b/.test(dateText)) {
        hints.set(id, {
          dateText: normalizeWhitespace(dateText),
          timeText: normalizeWhitespace(timeText),
        });
      }
    }
    log(`[tpr] list hints harvested: ${hints.size}`);
    return hints;
  }

  // Untappd-specific: find start time safely (avoid grabbing the first random epoch)
  function extractUntappdStartISO($$, pageUrl) {
    const rawHtml = $$.root().html() || "";

    // 1) Untappd inline JSON: "event_start_time": "Sat, 06 Sep 2025 19:00:00 +0000"
    const mStart = rawHtml.match(/"event_start_time"\s*:\s*"([^"]+)"/i);
    if (mStart) {
      const iso = toISO(mStart[1]);
      if (iso && isSaneYear(iso)) return iso;
    }

    // 2) <time datetime>
    const dt = $$("time[datetime]").first().attr("datetime");
    if (dt) {
      const iso = toISO(dt);
      if (iso && isSaneYear(iso)) return iso;
    }

    // 3) meta keys (belt-and-braces)
    const keys = [
      "event:start_time",
      "event:start",
      "start_time",
      "start",
      "og:evt:start",
      "og:start",
    ];
    for (const k of keys) {
      const c =
        $$(`meta[property='${k}']`).attr("content") ||
        $$(`meta[name='${k}']`).attr("content");
      if (c) {
        const iso = toISO(c);
        if (iso && isSaneYear(iso)) return iso;
      }
    }

    // 4) (Optional) tightly-scoped epoch fallback near "start/date/time" labels only
    const scoped = rawHtml.match(
      /(?:start|date|time|timestamp)["'\s:]{0,20}(\d{10,13})/i,
    );
    if (scoped) {
      const n = scoped[1].length === 13 ? +scoped[1] : +scoped[1] * 1000;
      if (Number.isFinite(n)) {
        const iso = toISO(new Date(n));
        if (iso && isSaneYear(iso) && isWithinFutureWindow(iso)) return iso;
      }
    }

    // 5) inline JSON keys like startDate/start/dateTime inside scripts
    const cands = [];
    $$("script").each((_, s) => {
      const raw = $$(s).contents().text() || "";
      const a = raw.match(
        /"(startDate|start|dateTime)"\s*:\s*"([\dT:+-]{10,})"/i,
      );
      if (a && a[2]) cands.push(a[2]);
    });
    for (const c of cands) {
      const iso = toISO(c);
      if (iso && isSaneYear(iso)) return iso;
    }

    // 6) loose ISO text
    const isoText = (rawHtml.match(
      /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?\b/,
    ) || [])[0];
    if (isoText) {
      const iso = toISO(isoText);
      if (iso && isSaneYear(iso)) return iso;
    }

    return null;
  }

  // -------- fetch listing --------
  let html;
  try {
    const res = await fetchWithTimeout(listURL, {
      headers: {
        "user-agent": UA,
        "accept-language": ACCEPT_LANG,
        referer: "https://untappd.com/",
      },
      timeoutMs: 15000,
      retries: 1,
    });
    html = await res.text();
    log("[tpr] fetched list:", listURL);
  } catch (e) {
    log("[tpr] list fetch failed:", e.message);
    return facebookEvents.length ? deduplicateEvents(facebookEvents) : schedules;
  }

  const $ = cheerio.load(html);
  const eventLinks = collectEventLinks($, listURL);
  log(`[tpr] candidate detail links: ${eventLinks.length}`);
  const listHints = harvestListHints($, listURL);

  // -------- detail crawl --------
  async function crawlDetailPages(links) {
    const results = [];
    const BATCH = 6;

    for (let i = 0; i < links.length; i += BATCH) {
      const batch = links.slice(i, i + BATCH);
      const settled = await Promise.allSettled(
        batch.map(async (url) => {
          try {
            const r2 = await fetchWithTimeout(url, {
              headers: {
                "user-agent": UA,
                "accept-language": ACCEPT_LANG,
                referer: listURL,
              },
              timeoutMs: 15000,
              retries: 1,
            });
            const html2 = await r2.text();
            const $$ = cheerio.load(html2);
            const fromLD = extractEventFromJSONLD($$, url) || {};

            const idMatch = url.match(/\/event\/(\d+)(?:\/|$)/i);
            const eventId = idMatch ? idMatch[1] : null;
            const hint = eventId ? listHints.get(eventId) : null;

            // Title
            let title =
              fromLD.title ||
              $$("meta[property='og:title']").attr("content") ||
              $$("meta[name='twitter:title']").attr("content") ||
              $$("h1, .title, .page-title, [class*='header'] h1")
                .first()
                .text()
                .trim() ||
              $$("title").text().trim();

            title = cleanTPRTitle(normalizeWhitespace(title || ""));

            const $h1 = $$(
              "h1, .title, .page-title, [class*='header'] h1",
            ).first();
            const near = normalizeWhitespace(
              ($h1.text() || "") + " " + $h1.nextAll().slice(0, 12).text(),
            );
            const big = normalizeWhitespace(
              $$("main, article, .content, body").first().text(),
            );
            const labeled = $$("dt:contains('Date'), dt:contains('When')")
              .next("dd")
              .first()
              .text()
              .trim();

            const pageText = [near, big, labeled, title].join(" ");
            const soldOut =
              isSoldOut(pageText) || offersIndicateSoldOut(fromLD.offers);
            const freeEntry = isFreeEntry([title, near, big].join(" "));

            // Date/time candidates from detail (may be empty)
            let dateText =
              labeled.match(
                /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\w*,?\s+\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i,
              )?.[0] ||
              near.match(/\b\d{1,2}\s+\w+\s+\d{4}\b/i)?.[0] ||
              big.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] ||
              "";

            let timeText =
              pickTime(labeled) || pickTime(near) || pickTime(big) || "";

            // Fallback to list hints if detail lacks them (require year!)
            if (
              (!dateText || !/\b\d{4}\b/.test(dateText)) &&
              hint?.dateText &&
              /\b\d{4}\b/.test(hint.dateText)
            ) {
              dateText = hint.dateText;
            }
            if (!timeText && hint?.timeText) timeText = hint.timeText;

            // Build startISO — prefer Untappd’s own field
            let startISO = null;

            if (fromLD.startISO && isSaneYear(fromLD.startISO)) {
              startISO = toISO(fromLD.startISO);
            }

            if (!startISO) {
              const isoU = extractUntappdStartISO($$, url);
              if (isoU) startISO = isoU;
            }

            const hasYear =
              /\b\d{4}\b/.test(dateText || "") ||
              url.match(/[?&](date|occurrence)=(\d{4}-\d{2}-\d{2})/) != null;

            if (!startISO && hasYear && dateText) {
              const strict = parseDMYWithTime(dateText, timeText);
              if (strict && isSaneYear(strict)) startISO = strict;
            }
            if (!startISO && hasYear && (dateText || timeText)) {
              const loose = tryParseDateFromText(
                stripOrdinals(`${dateText} ${timeText}`),
              );
              if (loose && isSaneYear(loose)) startISO = loose;
            }

            const occurrence = (url.match(
              /[?&](date|occurrence)=(\d{4}-\d{2}-\d{2})/,
            ) || [])[2];
            if (!startISO && occurrence) {
              const hhmm = to24h(timeText || "") || "20:00";
              const forced = dayjs.tz(
                `${occurrence} ${hhmm}`,
                "YYYY-MM-DD HH:mm",
                TZ,
              );
              const iso = toISO(forced);
              if (iso && isSaneYear(iso)) startISO = iso;
            }

            if (startISO && !isWithinFutureWindow(startISO)) {
              // Discard absurd far-future
              startISO = null;
            }

            if (!startISO)
              log("[tpr] no date found", { url, dateText, timeText });

            // Address (fallback map fills if blank)
            const address =
              fromLD.address || big.match(/\bHU\d\w?\s*\d\w\w\b/i)?.[0] || "";

            // Tickets / info
            const tickets = $$("a[href]")
              .filter((_, a) =>
                /(eventbrite|facebook\.com\/events|skiddle|seetickets|ticketsource|ticketweb|gigantic|eventim|fatsoma)/i.test(
                  $$(a).attr("href") || "",
                ),
              )
              .map((_, a) => {
                const href = $$(a).attr("href") || "";
                const u = safeNewURL(href, url);
                return u
                  ? { label: $$(a).text().trim() || "More info", url: u }
                  : null;
              })
              .get()
              .filter(Boolean);

            // Extract price from page text if available
            const pageTextTPR = [labeled, near, big].join(" ");
            const priceTextTPR = extractPriceText(pageTextTPR);

            const ev = buildEvent({
              source: "The People's Republic",
              venue: "The People's Republic",
              url,
              title: normalizeWhitespace(title || "The People's Republic"),
              dateText,
              timeText,
              startISO,
              endISO: null,
              address,
              tickets,
              soldOut,
              freeEntry,
              ...(priceTextTPR && { priceText: priceTextTPR }),
            });

            // If undated, still show a correct time; never provide displayDateTime24
            if (!ev.start) {
              const t24 =
                to24h(timeText || "") ||
                (hint ? to24h(hint.timeText || "") : null) ||
                to24h(near) ||
                to24h(big);
              if (t24) ev.displayTime24 = t24;
              if (ev.displayDateTime24) delete ev.displayDateTime24;
            }

            // Guard bogus & past
            if (ev.start) {
              const d = dayjs(ev.start);
              if (d.isValid() && d.year() < 2020) {
                log(
                  "[tpr] dropping bogus date <2020",
                  ev.title || url,
                  "→",
                  ev.start,
                );
                ev.start = null;
                delete ev.displayDateTime24;
                const t24 =
                  to24h(timeText || "") ||
                  (hint ? to24h(hint.timeText || "") : null) ||
                  to24h(near) ||
                  to24h(big);
                if (t24) ev.displayTime24 = t24;
              } else if (d.isValid() && d.isBefore(CUTOFF)) {
                log(
                  "[tpr] skip past (post-build):",
                  ev.title || url,
                  "→",
                  ev.start,
                );
                return null;
              }
            }

            return ev;
          } catch (e) {
            log("TPR event error:", e.message, url);
            return null;
          }
        }),
      );
      for (const r of settled)
        if (r.status === "fulfilled" && r.value) results.push(r.value);
      await sleep(60);
    }

    log(`[tpr] done (detail), events: ${results.length}`);
    return results;
  }

  // -------- inline fallback (rare) --------
  function scrapeInlineFromList($, pageUrl) {
    const results = [];
    const cards = [
      ...$("li, .event, .item, .card, [class*='event']").toArray(),
    ];
    if (!cards.length) {
      log("[tpr] inline: no obvious cards found");
      return results;
    }
    log(`[tpr] inline: probing ${cards.length} candidates`);

    for (const el of cards) {
      const $el = $(el);
      const text = normalizeWhitespace($el.text() || "");
      if (!text) continue;

      const href = $el.find("a[href]").first().attr("href") || "";
      const url = safeNewURL(href, pageUrl) || pageUrl;

      const title =
        $el.find("h1,h2,h3,h4,strong,b").first().text().trim() ||
        text.split(/[\n•|]+/)[0].trim();
      if (!title) continue;

      const dateText =
        text.match(
          /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\w*,?\s+\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i,
        )?.[0] ||
        text.match(/\b\d{1,2}\s+\w+\s+\d{4}\b/i)?.[0] ||
        text.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] ||
        "";

      const timeText =
        text.match(/\b\d{1,2}[:.]\d{2}\s*(am|pm)\b/i)?.[0] ||
        text.match(/\b\d{1,2}\s*(am|pm)\b/i)?.[0] ||
        text.match(/\b\d{1,2}:\d{2}\b/)?.[0] ||
        "";

      // Only build a date if there is a 4-digit year
      let startISO = null;
      if (/\b\d{4}\b/.test(dateText)) {
        startISO =
          parseDMYWithTime(dateText, timeText) ||
          tryParseDateFromText(stripOrdinals(`${dateText} ${timeText}`));
        if (startISO && !isSaneYear(startISO)) startISO = null;
        if (startISO && !isWithinFutureWindow(startISO)) startISO = null;
      } else {
        log("[tpr] inline: no year in date; leaving undated", {
          url,
          dateText,
          timeText,
        });
      }

      const ev = buildEvent({
        source: "The People's Republic",
        venue: "The People's Republic",
        url,
        title: normalizeWhitespace(title),
        dateText,
        timeText,
        startISO,
        endISO: null,
        address: "",
        tickets: [],
      });

      if (!ev.start) {
        const t24 = to24h(timeText || "");
        if (t24) ev.displayTime24 = t24;
        if (ev.displayDateTime24) delete ev.displayDateTime24;
      } else {
        const d = dayjs(ev.start);
        if (d.isValid() && d.year() < 2020) ev.start = null;
        else if (d.isValid() && d.isBefore(CUTOFF)) continue;
      }

      log("[tpr] + inline event:", ev.title);
      results.push(ev);
    }

    log(`[tpr] done (inline), events: ${results.length}`);
    return results;
  }

  // -------- choose path --------
  if (eventLinks.length > 0) {
    const untappdEvents = await crawlDetailPages(eventLinks);
    return deduplicateEvents([...untappdEvents, ...(facebookEvents.length ? facebookEvents : schedules)]);
  } else {
    log("[tpr] no detail links; attempting inline scrape");
    return deduplicateEvents([...scrapeInlineFromList($, listURL), ...(facebookEvents.length ? facebookEvents : schedules)]);
  }
}

/* -------- WELLY ---------------------------------------------------- */
// Source List: https://www.giveitsomewelly.com/shows/
async function scrapeWelly() {
  log("[welly] list");
  const base = "https://www.giveitsomewelly.com";
  const listURLs = [`${base}/shows/`, `${base}/whats-on/`];
  const baseHost = new URL(base).hostname;

  // Basic sanity check for ISO-ish times we discover on-page
  function isSaneFutureish(iso) {
    const d = new Date(iso);
    if (!Number.isFinite(+d)) return false;
    const y = d.getUTCFullYear();
    return y >= 2020 && y <= 2100;
  }

  // Try to discover a datetime on a detail page (belt and braces; may return null)
  function extractDetailStartISO($$, pageUrl) {
    // 1) <time datetime="...">
    const tAttr = $$("time[datetime]").first().attr("datetime");
    if (tAttr) {
      const iso = toISO(tAttr);
      if (iso && isSaneFutureish(iso)) return iso;
    }

    // 2) meta tags commonly used by event pages
    const metaKeys = [
      "event:start_time",
      "event:start",
      "start_time",
      "start",
      "og:evt:start",
      "og:start",
    ];
    for (const key of metaKeys) {
      const c =
        $$(`meta[property='${key}']`).attr("content") ||
        $$(`meta[name='${key}']`).attr("content");
      if (c) {
        const iso = toISO(c);
        if (iso && isSaneFutureish(iso)) return iso;
      }
    }

    // 3) data-* epoch seconds/millis anywhere in the markup (scoped, first sane)
    const html = $$.root().html() || "";
    const epoch = html.match(/\b(\d{13}|\d{10})\b/);
    if (epoch) {
      const n =
        epoch[1].length === 13 ? Number(epoch[1]) : Number(epoch[1]) * 1000;
      if (Number.isFinite(n)) {
        const iso = toISO(new Date(n));
        if (iso && isSaneFutureish(iso)) return iso;
      }
    }

    // 4) Inline JSON: look for "startDate"/"dateTime" ISO strings
    const jsonCandidates = [];
    $$("script").each((_, s) => {
      const raw = $$(s).contents().text() || "";
      const m = raw.match(
        /"(startDate|start|dateTime)"\s*:\s*"([\dT:+-]{10,})"/i,
      );
      if (m && m[2]) jsonCandidates.push(m[2]);
    });
    for (const cand of jsonCandidates) {
      const iso = toISO(cand);
      if (iso && isSaneFutureish(iso)) return iso;
    }

    // 5) Loose ISO in text
    const isoText = (html.match(
      /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?\b/,
    ) || [])[0];
    if (isoText) {
      const iso = toISO(isoText);
      if (iso && isSaneFutureish(iso)) return iso;
    }

    return null;
  }

  // Fetch both list pages and aggregate links
  const listHtmls = [];
  for (const listURL of listURLs) {
    try {
      const res = await fetch(listURL, {
        headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
      });
      listHtmls.push(await res.text());
    } catch (e) {
      log("[welly] list fetch failed:", e.message, listURL);
    }
    await sleep(60);
  }
  if (!listHtmls.length) return [];

  // Collect candidate detail links from both pages
  const rawEventLinks = [];
  for (const html of listHtmls) {
    const $ = cheerio.load(html);
    const hrefs = $("a[href]")
      .map((_, a) => $(a).attr("href"))
      .get();
    rawEventLinks.push(
      ...hrefs
        .map((h) => safeNewURL(h, base))
        .filter(Boolean)
        .filter((u) => {
          try {
            const uu = new URL(u);
            return (
              uu.hostname === baseHost &&
              /^\/event\/[^/]+\/?$/i.test(uu.pathname) &&
              !/\.(pdf|jpg|jpeg|png|webp|gif|svg)$/i.test(uu.pathname)
            );
          } catch {
            return false;
          }
        })
        .map((u) => {
          const x = new URL(u);
          x.search = ""; // normalise
          x.hash = "";
          return x.toString();
        }),
    );
  }

  // De-dupe by slug
  const seen = new Set();
  const eventLinks = [];
  for (const u of rawEventLinks) {
    const slug = new URL(u).pathname.replace(/\/+$/, "").split("/").pop();
    if (!seen.has(slug)) {
      seen.add(slug);
      eventLinks.push(u);
    }
  }

  log(`[welly] found links: ${eventLinks.length}`);
  if (!eventLinks.length) return [];

  const results = [];
  const BATCH = 6;

  for (let i = 0; i < eventLinks.length; i += BATCH) {
    const batch = eventLinks.slice(i, i + BATCH);
    const settled = await Promise.allSettled(
      batch.map(async (url) => {
        try {
          const r2 = await fetch(url, {
            headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
          });
          const html2 = await r2.text();
          const $$ = cheerio.load(html2);

          const fromLD = extractEventFromJSONLD($$, url) || {};

          let title =
            fromLD.title ||
            $$("h1").first().text().trim() ||
            $$("article h1, .event-title, [class*='title']")
              .first()
              .text()
              .trim() ||
            $$("title").text().trim();

          const big = normalizeWhitespace(
            $$("main, article, .event, .content, .entry-content, body")
              .first()
              .text(),
          );

          // Date/time: prefer page words; fallback to JSON-LD or a heuristic ISO search
          const dateWordy =
            big.match(/\b\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i)?.[0] ||
            big.match(
              /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{1,2}(?:st|nd|rd|th)?\s+\w+\b/i,
            )?.[0] ||
            "";

          const timeWordy =
            big.match(/\b\d{1,2}:\d{2}\s*(am|pm)\b/i)?.[0] ||
            big
              .match(/\bat\s+\d{1,2}:\d{2}\s*(am|pm)\b/i)?.[0]
              ?.replace(/^at\s+/i, "") ||
            "";

          const visibleTimes = normalizeWhitespace($$(".event-single__date").first().text())
            .match(/\d{1,2}:\d{2}\s*(?:am|pm)/gi) || [];
          let startISO =
            venueClockISO(fromLD.startISO, visibleTimes[0]) ||
            fromLD.startISO ||
            parseDMYWithTime(dateWordy, timeWordy) ||
            tryParseDateFromText(stripOrdinals(`${dateWordy} ${timeWordy}`)) ||
            extractDetailStartISO($$, url) ||
            null;

          // Past filter (keep undated)
          if (startISO) {
            const d = dayjs(startISO);
            if (d.isValid() && d.isBefore(CUTOFF)) return null;
          }

          // Address: LD first, then specific known address, then generic Hull+postcode
          const address =
            fromLD.address ||
            big.match(/\b105-107\s+Beverley\s+Rd\b.*?\bHU3\s*1TS\b/i)?.[0] ||
            big.match(/\bHull\b.*?(HU\d\w?\s*\d\w\w)\b/i)?.[0] ||
            "";

          // Tickets
          const tickets = $$("a[href]")
            .filter((_, a) =>
              /(seetickets|fatsoma|ticketweb|ticketmaster|gigantic|skiddle|eventbrite|ticketsource|eventim)/i.test(
                $$(a).attr("href") || "",
              ),
            )
            .map((_, a) => ({
              label: $$(a).text().trim() || "Tickets",
              url: safeNewURL($$(a).attr("href"), url),
            }))
            .get()
            .filter((t) => t && t.url);

          // Sold out?
          const soldOut =
            isSoldOut(big) ||
            (fromLD.offers ? offersIndicateSoldOut(fromLD.offers) : false);
          const freeEntry = isFreeEntry([title, big].join(" "));

          // Extract price from page text if available
          let priceText = extractPriceText(big);

          // If no price found on Welly page, try to fetch first ticket URL to extract price
          if (!priceText && tickets.length > 0) {
            const ticketUrl = tickets[0].url;
            priceText = await fetchPriceFromTicketUrl(ticketUrl);
            if (priceText)
              log("[welly] price extracted from ticket URL:", priceText);
          }

          return buildEvent({
            source: "The Welly Club",
            venue: "The Welly Club",
            url,
            title,
            dateText: dateWordy,
            timeText: timeWordy,
            startISO,
            endISO: venueClockISO(fromLD.endISO, visibleTimes[1]) || fromLD.endISO || null,
            address,
            tickets,
            soldOut,
            freeEntry,
            ...(priceText && { priceText }),
          });
        } catch (e) {
          log("Welly event error:", e.message, url);
          return null;
        }
      }),
    );

    for (const r of settled)
      if (r.status === "fulfilled" && r.value) results.push(r.value);
    await sleep(60);
  }

  log(`[welly] done, events: ${results.length}`);
  return results;
}

/* -------- MOLLY MANGAN'S ------------------------------------------- */
// Scrapes Molly Mangan's Irish Bar events from their website
// URL: https://mollymangans.com/whats-on/
// Hardcoded address: 64-70 Newland Avenue (known reliable address)
// Default: Free entry (added to DEFAULT_FREE_VENUES in frontend)
async function scrapeMollyMangans() {
  log("[molly] list");
  const base = "https://mollymangans.com";
  const listURL = `${base}/whats-on/`;
  const baseHost = new URL(base).hostname;

  let html;
  try {
    const pages = await fetchEventListPages(listURL, async (url) => {
      const response = await fetchWithTimeout(url, {
        headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
        timeoutMs: 15000,
        retries: 1,
      });
      return response.text();
    });
    html = pages.join("\n");
    log(`[molly] listing pages: ${pages.length}`);
  } catch (e) {
    log("[molly] list fetch failed:", e.message);
    return [];
  }

  const $ = cheerio.load(html);
  const listCards = parseMollyListCards(html);
  const rawLinks = $("a[href]")
    .map((_, a) => $(a).attr("href"))
    .get();

  const eventLinks = unique(
    rawLinks
      .map((h) => safeNewURL(h, base))
      .filter(Boolean)
      .filter((u) => {
        try {
          const uu = new URL(u);
          if (uu.hostname !== baseHost) return false;
          if (/^mailto:|^tel:/i.test(u)) return false;
          if (/\.(pdf|jpg|jpeg|png|webp|gif|svg)$/i.test(uu.pathname))
            return false;
          if (!/\/events?\//i.test(uu.pathname)) return false;
          if (/\/whats-on\/calendar-view\/?$/i.test(uu.pathname)) return false;
          if (/\/event\/?$/i.test(uu.pathname)) return false;
          return true;
        } catch {
          return false;
        }
      })
      .map((u) => {
        const x = new URL(u);
        x.hash = "";
        return x.toString();
      }),
  );

  log(`[molly] candidate links: ${eventLinks.length}`);

  const results = [];
  const BATCH = 6;

  for (let i = 0; i < eventLinks.length; i += BATCH) {
    const batch = eventLinks.slice(i, i + BATCH);
    const settled = await Promise.allSettled(
      batch.map(async (url) => {
        try {
          const r2 = await fetchWithTimeout(url, {
            headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
          });
          if (!r2.ok) throw new Error(`HTTP ${r2.status}`);
          const html2 = await r2.text();
          const $$ = cheerio.load(html2);

          const fromLD = extractEventFromJSONLD($$, url) || {};

          let title =
            fromLD.title ||
            $$("h1").first().text().trim() ||
            $$("title").text().trim();

          if (
            /^what(?:'|’)?s\s+on\s*-\s*molly\s+mangan(?:'|’)?s$/i.test(title)
          ) {
            return null;
          }

          const big = normalizeWhitespace(
            $$("main, article, .event, .content, .entry-content, body")
              .first()
              .text(),
          );

          // Date/time extraction
          const dateWordy =
            big.match(/\b\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i)?.[0] ||
            big.match(
              /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{1,2}(?:st|nd|rd|th)?\s+\w+\b/i,
            )?.[0] ||
            "";

          const timeWordy =
            big.match(/\b\d{1,2}:\d{2}\s*(am|pm)\b/i)?.[0] ||
            big
              .match(/\bat\s+\d{1,2}:\d{2}\s*(am|pm)\b/i)?.[0]
              ?.replace(/^at\s+/i, "") ||
            "";

          let startISO =
            fromLD.startISO ||
            parseDMYWithTime(dateWordy, timeWordy) ||
            tryParseDateFromText(stripOrdinals(`${dateWordy} ${timeWordy}`)) ||
            null;

          // Past filter (keep undated)
          if (startISO) {
            const d = dayjs(startISO);
            if (d.isValid() && d.isBefore(CUTOFF)) return null;
          }

          // Address
          const address =
            "Molly Mangan's Irish Bar, 64-70 Newland Avenue, Hull, East Yorkshire, HU5 3AB";

          // Tickets
          const tickets = $$("a[href]")
            .filter((_, a) =>
              /(seetickets|fatsoma|ticketweb|ticketmaster|gigantic|skiddle|eventbrite|ticketsource|eventim)/i.test(
                $$(a).attr("href") || "",
              ),
            )
            .map((_, a) => ({
              label: $$(a).text().trim() || "Tickets",
              url: safeNewURL($$(a).attr("href"), url),
            }))
            .get()
            .filter((t) => t && t.url);

          // Sold out?
          const soldOut =
            isSoldOut(big) ||
            (fromLD.offers ? offersIndicateSoldOut(fromLD.offers) : false);
          const freeEntry = isFreeEntry([title, big].join(" "));

          // Extract price from page text if available
          let priceText = extractPriceText(big);

          // If no price found on page, try to fetch first ticket URL to extract price
          if (!priceText && Array.isArray(tickets) && tickets.length > 0) {
            const ticketUrl = tickets[0].url;
            priceText = await fetchPriceFromTicketUrl(ticketUrl);
            if (priceText)
              log("[molly] price extracted from ticket URL:", priceText);
          }

          return buildEvent({
            source: "Molly Mangan's",
            venue: "Molly Mangan's",
            url,
            title,
            dateText: dateWordy,
            timeText: timeWordy,
            startISO,
            endISO: fromLD.endISO || null,
            address,
            tickets,
            soldOut,
            freeEntry,
            ...(priceText && { priceText }),
          });
        } catch (e) {
          log("[molly] event error:", e.message);
          const card = listCards.get(url);
          if (!card) return null;
          log("[molly] using source listing card:", card.title);
          return buildEvent({
            source: "Molly Mangan's",
            venue: "Molly Mangan's",
            url,
            ...card,
            dateText: stripOrdinals(card.dateText),
            startISO: parseDMYWithTime(stripOrdinals(card.dateText), to24h(card.timeText)),
          });
        }
      }),
    );

    for (const r of settled)
      if (r.status === "fulfilled" && r.value) results.push(r.value);
    await sleep(60);
  }

  log(`[molly] done, events: ${results.length}`);
  return results;
}

/* -------- UNION MASH UP (UMU) ------------------------------------- */
// Source List: https://unionmashup.co.uk/umu-events/

async function scrapeUnionMashUp() {
  log("[umu] list");
  const base = "https://unionmashup.co.uk";
  const listURL = `${base}/umu-events/`;
  const baseHost = new URL(base).hostname;

  // ---------- helpers (safe ISO, validity checks) ----------
  const toISOOrNull = (v) => {
    if (v == null || v === "") return null;
    try {
      // Accept Date, string, number, or Dayjs
      const d = dayjs.isDayjs(v) ? v.toDate() : new Date(v);
      if (!Number.isFinite(+d)) return null;
      const iso = d.toISOString();
      if (!iso || !/^\d{4}-\d{2}-\d{2}T/.test(iso)) return null;
      return iso;
    } catch {
      return null;
    }
  };

  const firstValidISO = (...cands) => {
    for (const c of cands) {
      const iso = toISOOrNull(c);
      if (iso) return iso;
    }
    return null;
  };

  const validParse = (dateText, timeText) => {
    // Whatever your helpers return, normalize to ISO or null
    const a = parseDMYWithTime(dateText, timeText);
    const b = tryParseDateFromText(stripOrdinals(`${dateText} ${timeText}`));
    return firstValidISO(a, b);
  };

  let html;
  try {
    const res = await fetch(listURL, {
      headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
    });
    html = await res.text();
  } catch (e) {
    log("[umu] list fetch failed:", e.message);
    return [];
  }

  try {
    const pages = await fetchUMUListPages(html, async params => {
      const response = await fetchWithTimeout(`${base}/wp-admin/admin-ajax.php`, {
        method: "POST",
        headers: { "user-agent": UA, "content-type": "application/x-www-form-urlencoded" },
        body: params,
        timeoutMs: 15000,
        retries: 1,
      });
      return response.json();
    });
    html = pages.join("\n");
    log(`[umu] list-view pages: ${pages.length}`);
  } catch (error) {
    log("[umu] [warn] calendar pagination failed:", error.message);
  }
  const $ = cheerio.load(html);
  const rawLinks = $("a[href]")
    .map((_, a) => $(a).attr("href"))
    .get();

  const eventLinks = unique(
    rawLinks
      .map((h) => safeNewURL(h, base))
      .filter(Boolean)
      .filter((u) => {
        try {
          const uu = new URL(u);
          if (uu.hostname !== baseHost) return false;
          return /^\/events\/[^/]+\/?/.test(uu.pathname);
        } catch {
          return false;
        }
      })
      .map((u) => {
        const x = new URL(u);
        x.hash = "";
        // Keep ?occurrence=YYYY-MM-DD because UMU uses it
        return x.toString();
      }),
  );

  // De-dupe by occurrence URL.
  const seen = new Set();
  const deduped = [];
  for (const u of eventLinks) {
    const parsed = new URL(u);
    const p = `${parsed.pathname.replace(/\/+$/, "")}|${parsed.searchParams.get("occurrence") || ""}`;
    if (!seen.has(p)) {
      seen.add(p);
      deduped.push(u);
    }
  }

  log(`[umu] found links: ${deduped.length}`);

  const results = [];
  const BATCH = 6;
  for (let i = 0; i < deduped.length; i += BATCH) {
    const batch = deduped.slice(i, i + BATCH);
    const settled = await Promise.allSettled(
      batch.map(async (url) => {
        try {
          const r2 = await fetch(url, {
            headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
          });
          const html2 = await r2.text();
          const $$ = cheerio.load(html2);

          const fromLD = extractEventFromJSONLD($$, url) || {};
          const title =
            fromLD.title ||
            $$("h1, .entry-title").first().text().trim() ||
            $$("title").text().trim();

          // Skip private events by title
          if (/private\s*(?:event|party)/i.test(title)) {
            log("[umu] skipping private event");
            return null;
          }

          // Date/Time blocks sometimes labelled
          const pageDate = (
            $$("h3:contains('Date')").next().text() || ""
          ).trim();
          const pageTime = (
            $$(".mec-single-event-time").clone().find("h3").remove().end().text() ||
            $$("h3:contains('Time')").next().text() || ""
          ).trim();

          // Nearby/body text (for time & private screening)
          const near = normalizeWhitespace(
            ($$("h1, .entry-title").first().text() || "") +
              " " +
              $$("h1, .entry-title").first().nextAll().slice(0, 6).text(),
          );
          const big = normalizeWhitespace(
            $$("main, article, .tribe-events-single-event-description, body")
              .first()
              .text(),
          );

          // Skip private events by body text
          const bodyText = (big || near || "").toLowerCase();
          if (bodyText.includes("private event")) {
            log("[umu] skipping private event (body):", title);
            return null;
          }

          const dateText =
            pageDate ||
            near.match(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/)?.[0] ||
            near.match(/\b\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i)?.[0] ||
            big.match(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/)?.[0] ||
            big.match(/\b\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i)?.[0] ||
            "";

          const timeText =
            pageTime ||
            near.match(/\b\d{1,2}[:.]\d{2}\s*(am|pm)\b/i)?.[0] ||
            near.match(/\b\d{1,2}\s*(am|pm)\b/i)?.[0] ||
            near.match(
              /\bdoors?\s*[:\-]?\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i,
            )?.[1] ||
            big.match(/\b\d{1,2}[:.]\d{2}\s*(am|pm)\b/i)?.[0] ||
            "";

          const pageText = [near, big, title, pageDate, pageTime].join(" ");
          const soldOut =
            isSoldOut(pageText) || offersIndicateSoldOut(fromLD.offers);
          const freeEntry = isFreeEntry([title, near, big].join(" "));

          let startISO =
            firstValidISO(fromLD.startISO) || // from JSON-LD if present
            validParse(dateText, timeText); // from page text

          // Respect ?occurrence=YYYY-MM-DD if present (safe and non-throwing)
          const occurrence = (url.match(/[?&]occurrence=(\d{4}-\d{2}-\d{2})/) ||
            [])[1];
          if (occurrence) {
            const t24 = to24h(timeText || "") || "20:00"; // default evening
            const forced = dayjs.tz(
              `${occurrence} ${t24}`,
              "YYYY-MM-DD HH:mm",
              TZ,
            );
            if (forced.isValid()) {
              const iso = toISOOrNull(forced);
              if (iso) startISO = iso;
            } else {
              log("[umu] invalid forced occurrence datetime:", occurrence, t24);
            }
          }

          // Past filter (only if valid)
          if (startISO) {
            const d = dayjs(startISO);
            if (d.isValid() && d.isBefore(CUTOFF)) return null;
          }

          // Tickets
          const tickets = $$("a[href]")
            .filter((_, a) =>
              /(eventbrite|skiddle|seetickets|ticketsource|ticketweb|gigantic|eventim|fatsoma)/i.test(
                $$(a).attr("href") || "",
              ),
            )
            .map((_, a) => {
              const href = $$(a).attr("href") || "";
              const u = safeNewURL(href, url);
              return u
                ? { label: $$(a).text().trim() || "Tickets", url: u }
                : null;
            })
            .get()
            .filter(Boolean);

          // iCal link (optional)
          const ical =
            $$(
              "a:contains('iCal'), a:contains('iCalendar'), a[href$='.ics']",
            ).attr("href") || null;
          if (ical) tickets.push({ label: "iCal", url: safeNewURL(ical, url) });

          const address = fromLD.address || ""; // fallback map covers if blank

          // Extract price from page text if available
          const priceText = extractPriceText(pageText);

          return buildEvent({
            source: "Union Mash Up",
            venue: "Union Mash Up",
            url,
            title,
            dateText,
            timeText,
            startISO,
            endISO: null,
            address,
            tickets,
            soldOut,
            freeEntry,
            ...(priceText && { priceText }),
          });
        } catch (e) {
          log("UMU event error:", e.message);
          return null;
        }
      }),
    );

    for (const r of settled)
      if (r.status === "fulfilled" && r.value) results.push(r.value);
    await sleep(60);
  }

  log(`[umu] done, events: ${results.length}`);
  return results;
}

/* -------- DIVE HU5 (Skiddle) --------------------------------------- */
// Source List: "https://www.skiddle.com/whats-on/Hull/DIVE-HU5/
async function scrapeDiveHU5() {
  log("[dive] list");
  const base = "https://www.skiddle.com";
  const listURL = "https://www.skiddle.com/whats-on/Hull/DIVE-HU5/";
  // Local Hull postcode matcher (kept local to avoid global churn)
  const HULL_POSTCODE = /\bHU\d{1,2}\s*\d[A-Z]{2}\b/i;

  let html;
  try {
    const res = await fetchWithTimeout(listURL, {
      headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
      timeoutMs: 15000,
      retries: 1,
    });
    html = await res.text();
  } catch (e) {
    log("[dive] list fetch failed:", e.message);
    return [];
  }

  const $ = cheerio.load(html);

  // Try multiple ways to discover event links
  let eventLinks = collectSkiddleEventLinks($, listURL, base);

  // Fallback: sometimes the page is a venue hub without direct details;
  // widen by also accepting /whats-on/ deep links that end with -digits
  if (eventLinks.length === 0) {
    const raw = $("a[href]")
      .map((_, a) => $(a).attr("href"))
      .get();
    eventLinks = [
      ...new Set(
        raw
          .map((h) => safeNewURL(h, base))
          .filter(Boolean)
          .filter((u) => /skiddle\.com/i.test(u) && /-\d{4,}\/?$/.test(u))
          .map((u) => {
            const x = new URL(u);
            x.hash = "";
            x.search = "";
            return x.toString();
          }),
      ),
    ];
  }

  const MAX_DETAIL = 200;
  const toCrawl = eventLinks.slice(0, MAX_DETAIL);
  log(`[dive] candidate links: ${toCrawl.length}`);

  if (toCrawl.length === 0) return [];

  const out = [];
  const BATCH = 6;

  for (let i = 0; i < toCrawl.length; i += BATCH) {
    const batch = toCrawl.slice(i, i + BATCH);

    const settled = await Promise.allSettled(
      batch.map(async (url) => {
        try {
          const r2 = await fetchWithTimeout(url, {
            headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
            timeoutMs: 15000,
            retries: 1,
          });
          const html2 = await r2.text();
          const $$ = cheerio.load(html2);

          // Prefer JSON-LD
          const fromLD = extractEventFromJSONLD($$, url) || {};
          const title =
            fromLD.title ||
            $$("h1, .event-title, .headline").first().text().trim() ||
            $$("title").text().trim();

          const $h1 = $$("h1, .event-title, .headline").first();
          const near = normalizeWhitespace(
            ($h1.text() || "") + " " + $h1.nextAll().slice(0, 8).text(),
          );
          const big = normalizeWhitespace(
            $$("main, article, .content, .entry-content, body").first().text(),
          );

          const dateText =
            near.match(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/)?.[0] ||
            near.match(/\b\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i)?.[0] ||
            big.match(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/)?.[0] ||
            big.match(/\b\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i)?.[0] ||
            "";

          const timeText = extractTimeFrom(near) || extractTimeFrom(big) || "";

          let startISO =
            fromLD.startISO ||
            parseDMYWithTime(dateText, timeText) ||
            tryParseDateFromText(stripOrdinals(`${dateText} ${timeText}`));

          // Filter past (keep undated)
          if (startISO) {
            const d = dayjs(startISO);
            if (d.isValid() && d.isBefore(CUTOFF)) return null;
          }

          const pageText = [near, big, title].join(" ");
          const soldOut =
            isSoldOut(pageText) || offersIndicateSoldOut(fromLD.offers);
          const freeEntry = isFreeEntry([title, near, big].join(" "));

          const address = fromLD.address || big.match(HULL_POSTCODE)?.[0] || ""; // resolver will finalise

          // Ticket links
          const tickets = $$("a[href]")
            .filter((_, a) =>
              /(skiddle|eventbrite|seetickets|ticketsource|ticketweb|gigantic|eventim|fatsoma)/i.test(
                $$(a).attr("href") || "",
              ),
            )
            .map((_, a) => {
              const href = $$(a).attr("href") || "";
              const u = safeNewURL(href, url);
              return u
                ? { label: $$(a).text().trim() || "Tickets", url: u }
                : null;
            })
            .get()
            .filter(Boolean);

          // Extract price from page text if available
          const priceText = extractPriceText(pageText);

          const ev = buildEvent({
            source: "DIVE HU5",
            venue: "DIVE HU5",
            url,
            title,
            dateText,
            timeText,
            startISO,
            endISO: null,
            address,
            tickets,
            soldOut,
            freeEntry: !!freeEntry,
            ...(priceText && { priceText }),
          });

          await sleep(40);
          return ev;
        } catch (e) {
          log("Dive HU5 event error:", e.message, url);
          return null;
        }
      }),
    );

    for (const r of settled)
      if (r.status === "fulfilled" && r.value) out.push(r.value);
  }

  log(`[dive] done, events: ${out.length}`);
  return out.filter(Boolean);
}

function isSundayLunchTitle(s = "") {
  return /\bsunday\s+lunch\b/i.test(s || "");
}

function sameLocalDay(aISO, bISO, tz = TZ) {
  if (!aISO || !bISO) return false;
  const a = dayjs.tz(aISO, tz);
  const b = dayjs.tz(bISO, tz);
  if (!a.isValid() || !b.isValid()) return false;
  return a.format("YYYY-MM-DD") === b.format("YYYY-MM-DD");
}

function normalizeCanonName(s = "") {
  // Force both sources to the same display string
  return /moody/i.test(s) ? "Mr Moody's Tavern" : s;
}

/**
 * Merge duplicate "Sunday Lunch" entries for Mr Moody's Tavern (CSV + synthetic).
 * Prefer the CSV-like entry (has URL/tickets). Union tickets and keep best time.
 */
function mergeMoodysSundayDuplicates(events, tz = TZ) {
  const CANON = "Mr Moody's Tavern";

  // Only consider Mr Moody's Sunday Lunch with a date
  const moodys = events.filter(
    (e) =>
      normalizeCanonName(e?.venue) === CANON &&
      isSundayLunchTitle(e?.title || "") &&
      e?.start,
  );

  // Group by local date
  const buckets = new Map(); // YYYY-MM-DD -> event[]
  for (const ev of moodys) {
    const d = dayjs.tz(ev.start, tz);
    if (!d.isValid()) continue;
    const key = d.format("YYYY-MM-DD");
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(ev);
  }

  const keep = new Set();
  const drop = new Set();

  for (const arr of buckets.values()) {
    if (arr.length === 1) {
      keep.add(arr[0]);
      continue;
    }

    // Prefer entry with a URL or tickets (likely from CSV), else first
    let winner =
      arr.find(
        (e) =>
          (e.url && /^https?:\/\//i.test(e.url)) ||
          (e.tickets && e.tickets.length),
      ) || arr[0];

    // Merge ticket URLs
    const seen = new Set();
    const mergedTickets = [];
    for (const e of arr) {
      for (const t of e.tickets || []) {
        const u = t?.url?.trim();
        if (u && !seen.has(u)) {
          seen.add(u);
          mergedTickets.push({ label: t.label || "Tickets", url: u });
        }
      }
    }

    // Adopt the best 24h display time if winner lacks one
    const bestTime =
      winner.displayTime24 ||
      arr.map((e) => e.displayTime24).find(Boolean) ||
      null;

    // Canonicalise + set merged fields
    winner.venue = CANON;
    winner.source = CANON;
    winner.tickets = mergedTickets;
    if (bestTime && !winner.displayTime24) winner.displayTime24 = bestTime;

    keep.add(winner);
    for (const e of arr) if (e !== winner) drop.add(e);
  }

  // Return original list with duplicates removed (winners mutated in place)
  return events.filter((e) => !drop.has(e));
}

/* -------- PAVE BAR --------------------------------------- */
async function scrapePaveBar() {
  return auditSource({ account: "Pave Bar", sourceType: "website-schedules", sourceURL: "https://www.pavebar.co.uk" }, async check => {
  log("[pave] start");
  const base = "https://www.pavebar.co.uk";
  const address = "16-20 Princes Ave, Hull HU5 3QA";

  let html;
  try {
    const res = await fetchWithTimeout(base, {
      headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
      timeoutMs: 15000,
      retries: 2,
    });
    html = await res.text();
  } catch (e) {
    log("[pave] fetch failed:", e.message);
    throw e;
  }

  const $ = cheerio.load(html);
  const results = [];
  check.itemsExamined = 0;
  check.itemsIgnored = 0;
  check.sourceSchedules = 0;

  // Pave Bar lists all events directly on the homepage.
  // Each event block contains:
  //   - a date line like "Wednesday 30 April 2025" (or "Fridays 2025" for recurring)
  //   - a title (may be a link, but all links resolve back to the homepage)
  //   - an optional time like "7.30pm" or "at 8pm"
  //   - a description paragraph
  //
  // Strategy: walk every element, find those whose text starts with a weekday name
  // followed by either a numeric day+month+year (one-off) or just a year (recurring).

  const MONTHS =
    "January|February|March|April|May|June|July|August|September|October|November|December";
  const DAY_NAMES = "Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday";
  const PLURAL_DAYS =
    "Mondays|Tuesdays|Wednesdays|Thursdays|Fridays|Saturdays|Sundays";

  // Regex: "Wednesday 30 April 2025"
  const ONE_OFF_RE = new RegExp(
    `^(?:${DAY_NAMES})\\s+(\\d{1,2})\\s+(${MONTHS})\\s+(\\d{4})`,
    "i",
  );
  // Regex: "Fridays 2025" (recurring)
  const RECURRING_RE = new RegExp(`^(${PLURAL_DAYS})\\s+(\\d{4})`, "i");

  const DAY_MAP = {
    monday: 1,
    tuesday: 2,
    wednesday: 3,
    thursday: 4,
    friday: 5,
    saturday: 6,
    sunday: 0,
  };

  // Collect candidate container elements - look for text nodes that match
  // the date header patterns. We scan all elements and pick the outermost
  // block whose *direct* text (ignoring child elements) contains the pattern.
  const seen = new Set();

  $("*").each((_, el) => {
    // We want block-level containers that hold an entire event
    const tag = (el.tagName || "").toLowerCase();
    if (!["div", "section", "article", "li", "p"].includes(tag)) return;

    const rawText = normalizeWhitespace($(el).text());
    if (!rawText || rawText.length < 10) return;

    // Must match a date header
    const isOneOff = ONE_OFF_RE.test(rawText);
    const isRecurring = !isOneOff && RECURRING_RE.test(rawText);
    if (!isOneOff && !isRecurring) return;

    // Avoid processing the same text block via an ancestor
    if (seen.has(rawText)) return;

    // Skip if a child element matched the same text (prefer the innermost)
    let hasChildMatch = false;
    $(el)
      .children()
      .each((_, child) => {
        const ct = normalizeWhitespace($(child).text());
        if (ct === rawText) {
          hasChildMatch = true;
        }
      });
    if (hasChildMatch) return;

    seen.add(rawText);
    check.itemsExamined++;

    // --- Extract title ---
    // Prefer the text of any <a> or <h2>/<h3>/<h4> inside the block
    let title = "";
    $(el)
      .find("a, h1, h2, h3, h4, strong")
      .each((_, n) => {
        const t = normalizeWhitespace($(n).text());
        if (
          t &&
          t.length > 3 &&
          !ONE_OFF_RE.test(t) &&
          !RECURRING_RE.test(t) &&
          !/^\d/.test(t)
        ) {
          title = t;
          return false; // break
        }
      });
    // Fallback: strip the date prefix from raw text and use the next sentence
    if (!title) {
      const stripped = rawText
        .replace(ONE_OFF_RE, "")
        .replace(RECURRING_RE, "")
        .trim();
      title = stripped.split(/[.!?\n]/)[0].trim();
    }
    if (!title) {
      check.itemsIgnored++;
      return;
    }

    // --- Extract time ---
    // Patterns: "7.30pm", "7:30pm", "at 8pm", "20:00"
    const timeMatch = rawText.match(
      /\b(\d{1,2})[.:](\d{2})\s*(am|pm)\b|\bat\s+(\d{1,2})\s*(am|pm)\b|\b(\d{2}):(\d{2})\b/i,
    );
    let timeWordy = "";
    let hh = 0,
      mm = 0;
    if (timeMatch) {
      if (timeMatch[1] !== undefined && timeMatch[3]) {
        // "7.30pm"
        hh = parseInt(timeMatch[1], 10);
        mm = parseInt(timeMatch[2], 10);
        const ampm = timeMatch[3].toLowerCase();
        if (ampm === "pm" && hh !== 12) hh += 12;
        if (ampm === "am" && hh === 12) hh = 0;
      } else if (timeMatch[4] !== undefined) {
        // "at 8pm"
        hh = parseInt(timeMatch[4], 10);
        mm = 0;
        const ampm = timeMatch[5].toLowerCase();
        if (ampm === "pm" && hh !== 12) hh += 12;
        if (ampm === "am" && hh === 12) hh = 0;
      } else if (timeMatch[6] !== undefined) {
        // "20:00"
        hh = parseInt(timeMatch[6], 10);
        mm = parseInt(timeMatch[7] || "0", 10);
      }
      timeWordy = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
    }

    // --- Parse date ---
    let dateWordy = "";
    let startISO = null;

    if (isOneOff) {
      const m = ONE_OFF_RE.exec(rawText);
      const day = m[1];
      const month = m[2];
      const year = m[3];
      dateWordy = `${day} ${month} ${year}`;
      const base = dayjs.tz(`${day} ${month} ${year}`, "D MMMM YYYY", TZ);
      if (base.isValid()) {
        startISO = base
          .hour(hh)
          .minute(mm)
          .second(0)
          .millisecond(0)
          .toISOString();
      }
    } else {
      check.sourceSchedules++;
      // Recurring — find next N occurrences (up to 8 weeks)
      const m = RECURRING_RE.exec(rawText);
      const pluralDay = m[1].toLowerCase().replace(/s$/, ""); // "fridays" → "friday"
      const targetDay = DAY_MAP[pluralDay];
      if (targetDay === undefined) return;

      // For the description text extract time if mentioned ("every Friday at 8pm")
      const recurTimeMatch = rawText.match(
        /every\s+\w+\s+(?:at\s+)?(\d{1,2})[.:]?(\d{2})?\s*(am|pm)?/i,
      );
      if (recurTimeMatch) {
        hh = parseInt(recurTimeMatch[1], 10);
        mm = parseInt(recurTimeMatch[2] || "0", 10);
        const ampm = (recurTimeMatch[3] || "").toLowerCase();
        if (ampm === "pm" && hh !== 12) hh += 12;
        if (ampm === "am" && hh === 12) hh = 0;
        timeWordy = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
      }

      const today = dayjs.tz(CUTOFF, TZ);
      let d = today.clone();
      while (d.day() !== targetDay) d = d.add(1, "day");

      for (let i = 0; i < 8; i++) {
        const eventDate = d
          .add(i, "week")
          .hour(hh)
          .minute(mm)
          .second(0)
          .millisecond(0);
        const ev = buildEvent({
          source: "Pave Bar",
          venue: "Pave Bar",
          url: base,
          title: title,
          dateText: eventDate.format("DD MMMM YYYY"),
          timeText: timeWordy || "",
          startISO: eventDate.toISOString(),
          address,
          tickets: [],
          soldOut: false,
          freeEntry: isFreeEntry(rawText),
        });
        if (ev) results.push(ev);
        if (ev) check.generatedOccurrences++;
      }
      return; // recurring events handled inline above
    }

    // Past filter
    if (startISO) {
      const d = dayjs(startISO);
      if (d.isValid() && d.isBefore(CUTOFF)) {
        check.itemsIgnored++;
        return;
      }
    }

    const freeEntry = isFreeEntry(rawText);
    const soldOut = isSoldOut(rawText);

    // Ticket links
    const tickets = $(el)
      .find("a[href]")
      .filter((_, a) =>
        /(seetickets|fatsoma|ticketweb|ticketmaster|gigantic|skiddle|eventbrite|ticketsource|eventim)/i.test(
          $(a).attr("href") || "",
        ),
      )
      .map((_, a) => ({
        label: $(a).text().trim() || "Tickets",
        url: safeNewURL($(a).attr("href"), base),
      }))
      .get()
      .filter((t) => t && t.url);

    const ev = buildEvent({
      source: "Pave Bar",
      venue: "Pave Bar",
      url: base,
      title,
      dateText: dateWordy,
      timeText: timeWordy,
      startISO,
      address,
      tickets,
      soldOut,
      freeEntry,
    });
    if (ev) results.push(ev);
  });

  log(`[pave] done, events: ${results.length}`);
  recordCounts(check, results.map(event => ({ startISO: event.start })));
  check.schedulesExtracted = check.sourceSchedules;
  return results;
  });
}

/* -------- GARDENERS ARMS (DesignMyNight) -------------------------- */
// Source list: https://gardeners-arms.designmynight.com/
async function scrapeGardenersArms() {
  log("[gardeners] list");

  const base = "https://gardeners-arms.designmynight.com";
  const listURL = `${base}/`;
  const baseHost = new URL(base).hostname;

  const dayMap = {
    sunday: 0,
    monday: 1,
    tuesday: 2,
    wednesday: 3,
    thursday: 4,
    friday: 5,
    saturday: 6,
  };

  const toEventPath = (u) => /^\/[a-f0-9]{24}\/[^/?#]+\/?$/i.test(u);
  const foldUnicodeText = (text = "") =>
    normalizeWhitespace(text)
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "");
  const toHourMinute = (raw = "", fallbackMeridiem = "") => {
    const text = normalizeWhitespace(raw);
    if (!text) return null;

    const withMeridiem = text.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
    if (withMeridiem) {
      let hh = parseInt(withMeridiem[1], 10);
      const mm = withMeridiem[2] || "00";
      const meridiem = withMeridiem[3].toLowerCase();
      if (meridiem === "pm" && hh !== 12) hh += 12;
      if (meridiem === "am" && hh === 12) hh = 0;
      return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
    }

    const bare = text.match(/^(\d{1,2})(?::(\d{2}))?$/);
    if (bare) {
      const hh = parseInt(bare[1], 10);
      const mm = bare[2] || "00";
      if (fallbackMeridiem && /^(am|pm)$/i.test(fallbackMeridiem)) {
        return toHourMinute(`${hh}:${mm} ${fallbackMeridiem}`);
      }
      return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
    }

    return to24h(text);
  };

  const extractDealsNote = (text = "") => {
    const folded = foldUnicodeText(text);
    const notes = [];

    if (
      /2-4-1\b/i.test(folded) &&
      /until\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)/i.test(folded)
    ) {
      const until = folded.match(
        /until\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm))/i,
      )?.[1];
      const until24 = toHourMinute(until || "9 pm");
      notes.push(
        until24 ? `2-for-1 pizzas until ${until24}` : "2-for-1 pizzas",
      );
    }

    const happyHour = folded.match(
      /happy\s+hour[^.!?]*?from\s+(\d{1,2}(?::\d{2})?)\s*[-–]\s*(\d{1,2}(?::\d{2})?)\s*(am|pm)/i,
    );
    if (happyHour) {
      const start24 = toHourMinute(happyHour[1], happyHour[3]);
      const end24 = toHourMinute(happyHour[2], happyHour[3]);
      if (start24 && end24) notes.push(`Happy hour ${start24}-${end24}`);
      else notes.push("Happy hour");
    } else if (
      /happy\s+hour/i.test(folded) ||
      /selected\s+drinks\s+just\s+£?3\.25/i.test(folded)
    ) {
      notes.push("Happy hour 17:00-20:00");
    }

    return notes.join(" · ");
  };

  const forceLocalTimeOnDate = (dateLike = "", hhmm = "") => {
    const dayISO = tryParseDateFromText(stripOrdinals(dateLike));
    if (!dayISO || !hhmm) return null;
    const local = dayjs(dayISO).tz(TZ);
    if (!local.isValid()) return null;
    const parts = String(hhmm).split(":");
    const hh = parseInt(parts[0], 10);
    const mm = parseInt(parts[1] || "0", 10);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
    return toISO(local.hour(hh).minute(mm).second(0).millisecond(0));
  };

  const isUsefulGardenersTicket = (href = "", detailUrl = "") => {
    if (!href) return false;
    try {
      const u = new URL(href, detailUrl || base);
      const urlText = u.toString().toLowerCase();
      if (u.hostname === baseHost) {
        return (
          toEventPath(u.pathname) ||
          /\/(book|booking|tickets?)\b/i.test(u.pathname)
        );
      }
      if (
        /facebook\.com\/sharer|twitter\.com\/intent|pinterest\.com\/pin|wa\.me\//i.test(
          urlText,
        )
      )
        return false;
      if (/designmynight\.com/i.test(u.hostname)) return false;
      if (
        /designmynight\.helpscoutdocs\.com|designmynight\.com\/(about|contact-us|frequently-asked-questions|careers-and-jobs|cookie-policy|privacy|terms|uk\/media|rewards|link-affiliate-program|work-with-us)/i.test(
          urlText,
        )
      )
        return false;
      if (/content\.designmynight\.com\/dmn-admin/i.test(urlText)) return false;
      return /eventbrite|skiddle|seetickets|ticketsource|ticketweb|gigantic|eventim|fatsoma/i.test(
        urlText,
      );
    } catch {
      return false;
    }
  };

  let html;
  try {
    const res = await fetchWithTimeout(listURL, {
      headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
      timeoutMs: 15000,
      retries: 1,
    });
    html = await res.text();
  } catch (e) {
    log("[gardeners] list fetch failed:", e.message);
    return [];
  }

  const $ = cheerio.load(html);

  const hints = new Map(); // detailUrl -> { dateText, timeText }
  const links = unique(
    $("a[href]")
      .map((_, a) => $(a).attr("href"))
      .get()
      .map((h) => safeNewURL(h, base))
      .filter(Boolean)
      .filter((u) => {
        try {
          const uu = new URL(u);
          return uu.hostname === baseHost && toEventPath(uu.pathname);
        } catch {
          return false;
        }
      })
      .map((u) => {
        const x = new URL(u);
        x.search = "";
        x.hash = "";
        return x.toString();
      }),
  );

  $("a[href]").each((_, a) => {
    const href = $(a).attr("href") || "";
    const abs = safeNewURL(href, base);
    if (!abs || !links.includes(abs)) return;

    const cardText = normalizeWhitespace(
      $(a).closest("article, li, section, .event, .card, div").text() || "",
    );
    const dateText =
      cardText.match(
        /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\w*,?\s+\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i,
      )?.[0] ||
      cardText.match(/\b\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i)?.[0] ||
      cardText.match(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/)?.[0] ||
      "";
    const timeText = extractTimeFrom(cardText) || "";

    if (dateText || timeText) hints.set(abs, { dateText, timeText });
  });

  log(`[gardeners] candidate links: ${links.length}`);
  if (!links.length) return [];

  const out = [];
  const BATCH = 6;

  for (let i = 0; i < links.length; i += BATCH) {
    const batch = links.slice(i, i + BATCH);
    const settled = await Promise.allSettled(
      batch.map(async (url) => {
        try {
          const r2 = await fetchWithTimeout(url, {
            headers: { "user-agent": UA, "accept-language": ACCEPT_LANG },
            timeoutMs: 15000,
            retries: 1,
          });
          const html2 = await r2.text();
          const $$ = cheerio.load(html2);
          const fromLD = extractEventFromJSONLD($$, url) || {};

          const hint = hints.get(url) || {};

          const title =
            fromLD.title ||
            $$("h1, .event-title, .headline").first().text().trim() ||
            $$("title").text().trim();

          const near = normalizeWhitespace(
            ($$("h1, .event-title, .headline").first().text() || "") +
              " " +
              $$("h1, .event-title, .headline")
                .first()
                .nextAll()
                .slice(0, 8)
                .text(),
          );
          const big = normalizeWhitespace(
            $$("main, article, .content, .entry-content, body").first().text(),
          );

          let dateText =
            hint.dateText ||
            near.match(
              /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\w*,?\s+\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i,
            )?.[0] ||
            near.match(/\b\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i)?.[0] ||
            big.match(/\b\d{1,2}(?:st|nd|rd|th)?\s+\w+\s+\d{4}\b/i)?.[0] ||
            big.match(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/)?.[0] ||
            "";

          let timeText =
            hint.timeText ||
            big.match(/\b\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}\b/)?.[0] ||
            extractTimeFrom(near) ||
            extractTimeFrom(big) ||
            "";

          const pageText = [title, near, big].join(" ");
          const pageTextFolded = foldUnicodeText(pageText);
          const dealsNote = extractDealsNote(pageText);
          const isQuizNight = /\bquiz\b/i.test(foldUnicodeText(title || ""));
          const quizStart24 = isQuizNight ? "20:00" : null;

          let startISO =
            fromLD.startISO ||
            parseDMYWithTime(dateText, timeText) ||
            tryParseDateFromText(stripOrdinals(`${dateText} ${timeText}`));

          const recurringDay = (near + " " + big).match(
            /\bEvery\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i,
          )?.[1];

          // If this is recurring-only (e.g. "Every Monday") and no concrete date parsed,
          // synthesize the next occurrence.
          if (!startISO && recurringDay) {
            const t24 = quizStart24 || to24h(timeText || "") || "19:00";
            const [hh, mm] = t24.split(":").map((n) => parseInt(n, 10));
            const now = dayjs.tz(dayjs(), TZ);
            let next = now.startOf("day");
            const target = dayMap[recurringDay.toLowerCase()];
            while (next.day() !== target) next = next.add(1, "day");
            next = next.hour(hh).minute(mm).second(0).millisecond(0);
            if (next.isBefore(now)) next = next.add(1, "week");
            startISO = toISO(next);
            if (!dateText) dateText = next.format("D/M/YYYY");
            if (!timeText) timeText = t24;
          }

          if (quizStart24) {
            const correctedStart =
              forceLocalTimeOnDate(
                dateText || fromLD.startISO || "",
                quizStart24,
              ) || null;
            if (correctedStart) startISO = correctedStart;
            timeText = quizStart24;
          }

          if (startISO) {
            const d = dayjs(startISO);
            if (d.isValid() && d.isBefore(CUTOFF)) return null;
          }

          // DesignMyNight often shows "No tickets available" for free/non-booked events.
          const soldOut =
            /(sold\s*out|fully\s*booked|at\s*capacity)/i.test(pageText) ||
            offersIndicateSoldOut(fromLD.offers);
          const freeEntry =
            isFreeEntry(pageTextFolded) ||
            /\bno\s+tickets\s+available\b/i.test(pageTextFolded);

          const tickets = $$("a[href]")
            .filter((_, a) =>
              isUsefulGardenersTicket($$(a).attr("href") || "", url),
            )
            .map((_, a) => {
              const href = $$(a).attr("href") || "";
              const u = safeNewURL(href, url);
              return u
                ? { label: $$(a).text().trim() || "Tickets", url: u }
                : null;
            })
            .get()
            .filter(Boolean)
            .filter((t) => t.url !== url);

          const priceText = extractPriceText(pageText);
          const address =
            fromLD.address ||
            big.match(/\bHU\d\w?\s*\d\w\w\b/i)?.[0] ||
            "The Gardeners Arms, Hull HU5";

          const ev = buildEvent({
            source: "Gardeners Arms",
            venue: "Gardeners Arms",
            url,
            title,
            dateText,
            timeText,
            startISO,
            endISO: fromLD.endISO || null,
            address,
            tickets,
            soldOut,
            freeEntry,
            ...(priceText && { priceText }),
          });

          if (dealsNote) ev.notes = dealsNote;

          return ev;
        } catch (e) {
          log("[gardeners] event error:", e.message, url);
          return null;
        }
      }),
    );

    for (const r of settled) {
      if (r.status === "fulfilled" && r.value) out.push(r.value);
    }
    await sleep(50);
  }

  log(`[gardeners] done, events: ${out.length}`);
  return out;
}

/* ============================== MAIN =============================== */
// - Run venue scrapers concurrently (env toggles skip specific ones)
// - Keep today+future (dated), include undated
// - Output *only* JSON to stdout
function wrapScrape(tag, fn) {
  return (async () => {
    const label = String(tag || "scrape");
    log(`[${label}] start`);
    try {
      const res = await auditVenue(label, fn);
      log(`[${label}] done, events: ${Array.isArray(res) ? res.length : 0}`);
      return res || [];
    } catch (e) {
      log(`[${label}] [ERR] ${e?.message || e}`);
      return [];
    }
  })();
}

async function main() {
  try {
    resetSourceAudit();
    checkedRemainingVenues.clear();
    remainingSourceResults.clear();
    const startedAt = new Date().toISOString();
    log("[start] hull scrapers");

    const skipWelly = process.env.SKIP_WELLY === "1";
    const skipUMU = process.env.SKIP_UMU === "1";
    const skipDive = process.env.SKIP_DIVE === "1";
    const skipTPR = process.env.SKIP_TPR === "1";
    const skipMoodys = process.env.SKIP_MOODYS === "1";
    const skipUnderdog = process.env.SKIP_UNDERDOG === "1";
    const skipPave = process.env.SKIP_PAVE === "1";
    const skipSoul45 = process.env.SKIP_SOUL45 === "1";
    const onlyNewland = process.env.ONLY_NEWLAND_TAP === "1";

    log("[cfg] SKIP_WELLY =", skipWelly ? "1" : "0");
    log("[cfg] SKIP_UMU   =", skipUMU ? "1" : "0");
    log("[cfg] SKIP_DIVE  =", skipDive ? "1" : "0");
    log("[cfg] SKIP_TPR   =", skipTPR ? "1" : "0");
    log("[cfg] SKIP_MOODYS =", skipMoodys ? "1" : "0");
    log("[cfg] SKIP_UNDERDOG =", skipUnderdog ? "1" : "0");
    log("[cfg] SKIP_PAVE =", skipPave ? "1" : "0");
    log("[cfg] SKIP_SOUL45 =", skipSoul45 ? "1" : "0");
    log("[cfg] ONLY_NEWLAND_TAP =", onlyNewland ? "1" : "0");

    let tasks;

    if (onlyNewland) {
      // Newland Tap-only mode
      tasks = [
        wrapScrape("source:Newland Tap", () => scrapeRemainingVenue("Newland Tap")),
      ];
    } else {
      // Normal all-venues mode
      tasks = [
        wrapScrape("polar", scrapePolarBear),
        wrapScrape("adelphi", scrapeAdelphi),
      ];
      if (!skipWelly) tasks.push(wrapScrape("welly", scrapeWelly));
      tasks.push(wrapScrape("molly", scrapeMollyMangans));
      tasks.push(wrapScrape("gardeners", scrapeGardenersArms));
      if (!skipUMU) tasks.push(wrapScrape("umu", scrapeUnionMashUp));
      if (!skipDive) tasks.push(wrapScrape("dive", scrapeDiveHU5));
      if (!skipTPR) tasks.push(wrapScrape("tpr", scrapeTPR));

      // Current official sources and remaining maintained CSV feeds.
      tasks.push(
        ...(!skipMoodys ? [wrapScrape("source:Mr Moody's Tavern", () => scrapeRemainingVenue("Mr Moody's Tavern"))] : []),
        wrapScrape("source:Commun'ull", () => scrapeRemainingVenue("Commun'ull")),
        wrapScrape("source:Späti Bar", () => scrapeRemainingVenue("Späti Bar")),
        wrapScrape("source:Hoi", () => scrapeRemainingVenue("Hoi")),
        ...(!skipUnderdog
          ? [
              wrapScrape("source:Underdog", () => scrapeRemainingVenue("Underdog")),
            ]
          : []),
        wrapScrape("source:Newland Tap", () => scrapeRemainingVenue("Newland Tap")),
        wrapScrape("csv:Garbutts Bar", () =>
          scrapeCsvVenue({
            name: "Garbutts Bar",
            csvUrl:
              "https://docs.google.com/spreadsheets/d/e/2PACX-1vRP2OJywOwdda4vxMvMT7uBSNav4B_pssfRlQLUCVCsyYXZhWpHWFNMxDu27-lVHpcwkkGwSBK2hmJX/pub?output=csv",
            address: "50-54 Princes Avenue, Hull, United Kingdom",
            tz: TZ,
          }),
          ),
        wrapScrape("csv:St John's", () =>
          scrapeCsvVenue({
            name: "St John's",
            csvUrl:
              "https://docs.google.com/spreadsheets/d/e/2PACX-1vQUQlqmuWQWMj-hVoo4_mXM8qcoBjifehvDX6tj1dxfqpBFuRBsExOOmJBBmLjHJ4Y9PsIKm-FxioA1/pub?output=csv",
            address: "Queens Rd, Hull HU5 2PY",
            tz: TZ,
          }),
        ),
      );

      tasks.push(wrapScrape("queens", scrapeQueensHotel));
      if (!skipSoul45) tasks.push(wrapScrape("soul45", scrapeSoul45));
      if (!skipPave) tasks.push(wrapScrape("pave", scrapePaveBar));
    }

    const settled = await Promise.allSettled(tasks);

    let events = [];
    for (const r of settled) {
      if (r.status === "fulfilled") events.push(...(r.value || []));
      else log("[scrape] failed:", r.reason?.message || r.reason);
    }

    // Add event types and distance info to each event
    events = events.map((ev) => ({
      ...ev,
      type: detectEventType(ev.title || "", ev.description || ""),
      distance: getDistance(HULL_CENTER, VENUE_COORDS[ev.venue]),
    }));

    // Force Newland Tap events to be free entry
    events = events.map((ev) => {
      const blob = `${ev.venue || ""} ${ev.source || ""}`.toLowerCase();
      if (blob.includes("newland tap")) {
        return { ...ev, freeEntry: true };
      }
      return ev;
    });

    // Merge duplicate Mr Moody's Sunday Lunch (CSV + synthetic)
    events = mergeMoodysSundayDuplicates(events);

    // Canonicalise any stray Mr Moody’s naming
    events = events.map((ev) =>
      normalizeCanonName(ev.venue) === "Mr Moody's Tavern"
        ? { ...ev, venue: "Mr Moody's Tavern", source: "Mr Moody's Tavern" }
        : ev,
    );

    // Deduplicate events by title + start instant + venue
    events = deduplicateEvents(events);

    // Keep cached venues only when there is no nonempty fresh venue result.
    // Note: when stdout is redirected to public/events.json, that file can be empty at startup.
    // We handle this quietly and only merge when valid cached JSON exists.
    const cachedVenues = {};
    try {
      const jsonPath = path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "public",
        "events.json",
      );

      if (fs.existsSync(jsonPath)) {
        const raw = fs.readFileSync(jsonPath, "utf8").trim();
        if (raw) {
          const existingData = JSON.parse(raw);
          if (Array.isArray(existingData) && existingData.length) {
            const refreshedVenues = new Set([...events.map(event => event.venue), ...checkedRemainingVenues]);

            const maintainedEvents = existingData.filter(
              (ev) => (ev.title || ev.url || ev.start) && !refreshedVenues.has(ev.venue),
            );

            if (maintainedEvents.length) {
              for (const event of maintainedEvents) cachedVenues[event.venue] = (cachedVenues[event.venue] || 0) + 1;
              events = [...events, ...maintainedEvents];
              log(
                `[info] Merged ${maintainedEvents.length} cached events with ${events.length - maintainedEvents.length} newly scraped events`,
              );

              // Deduplicate again after merging
              events = deduplicateEvents(events);
            }
          }
        }
      }
    } catch {
      log("[warn] Skipped cached merge (existing events file not valid JSON)");
    }

    // Sort: by distance (closer first), then by date (earlier first)
    events.sort((a, b) => {
      // Primary: sort by distance (null distances go last)
      const distA = a.distance ?? Infinity;
      const distB = b.distance ?? Infinity;
      if (distA !== distB) return distA - distB;

      // Secondary: sort by date (undated last)
      const ta = Date.parse(a?.start || "");
      const tb = Date.parse(b?.start || "");
      const aValid = Number.isFinite(ta);
      const bValid = Number.isFinite(tb);
      if (!aValid && !bValid) return 0;
      if (!aValid) return 1;
      if (!bValid) return -1;
      return ta - tb;
    });

    // Keep now-and-future events; preserve undated events
    const nowMs = Date.now();
    const futureEvents = events.filter((ev) => {
      const t = Date.parse(ev.start || "");
      return Number.isNaN(t) ? true : t >= nowMs;
    });

    // Summary logging
    const venues = Array.from(new Set(futureEvents.map((e) => e.venue))).sort();
    const datedEvents = futureEvents.filter((e) => e.start).length;
    const undatedEvents = futureEvents.length - datedEvents;

    log(`[ok] Processing complete`);
    log(
      `[info] Output records: ${futureEvents.length} (${datedEvents} dated, ${undatedEvents} undated)`,
    );
    log(`[info] Deduped: ${events.length} unique`);
    log(`[info] Future events: ${futureEvents.length}`);
    log(`[info] Venues: ${venues.length} unique`);
    log(`[info] Venue list: ${venues.join(", ")}`);

    // Generate calendar file
    const calendarContent = generateCalendarFile(futureEvents);

    // Write outputs with explicit UTF-8 encoding (fixes Windows/PowerShell issues)
    const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
    const eventsJsonPath = path.join(publicDir, "events.json");
    const eventsIcsPath = path.join(publicDir, "events.ics");

    fs.writeFileSync(eventsJsonPath, JSON.stringify(futureEvents, null, 2), "utf8");
    fs.writeFileSync(eventsIcsPath, calendarContent, "utf8");

    const report = { startedAt, completedAt: new Date().toISOString(),
      sources: sourceChecks, venueRuns: venueChecks, cachedVenues,
      output: outputSummary(futureEvents, calendarContent) };
    const auditPath = process.env.SCRAPER_AUDIT_PATH || path.join(publicDir, "..", ".cache", "scraper-audit.json");
    try {
      fs.mkdirSync(path.dirname(auditPath), { recursive: true });
      fs.writeFileSync(auditPath, JSON.stringify(report, null, 2), "utf8");
      log(`[ok] Written source audit ${auditPath}`);
    } catch (error) {
      log("[warn] Source audit file could not be written:", error.message);
    }
    log(`[output-audit] ${JSON.stringify(report.output)}`);

    log(`[ok] Written ${eventsJsonPath}`);
    log(`[ok] Written ${eventsIcsPath}`);

    // Also output to stdout for server.js compatibility
    process.stdout.write(JSON.stringify(futureEvents, null, 2));
  } catch (e) {
    console.error("[fatal] Scraper crashed:", e.message);
    process.exit(1);
  }
}

export { scrapeTPR, scrapePolarBear, scrapeAdelphi, scrapeQueensHotel, scrapeWelly, scrapeMollyMangans,
  scrapeUnionMashUp, scrapeDiveHU5, scrapeGardenersArms, scrapePaveBar,
  scrapeSoul45, scrapeCsvVenue, deduplicateEvents };
export { toISO, inferYearAndTime, buildEvent, detectEventType };
export { fetchWithTimeout };
export { venueClockISO };
export { generateCalendarFile };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
