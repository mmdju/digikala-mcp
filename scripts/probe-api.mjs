// Digikala public API probe: which endpoints are alive, how big the
// responses are, and what shape the data has. The server is built from
// what this prints - run it before changing any projection.
// Usage: npm run probe
const H = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
  Accept: "application/json",
  Referer: "https://www.digikala.com/",
  "X-Web-Client-Id": "web",
  "X-Web-Client": "desktop",
  "X-Web-Optimize-Response": "1",
};

// DigiCDN answers with 307 + Set-Cookie: digicdn_cookie=... when it wants a
// client that keeps cookies (fetch keeps none). Harvest it and resend;
// without this every request looks like an infinite redirect loop.
let challengeCookie = null;

async function get(url) {
  const withCookie = (c) => ({ ...H, ...(c ? { Cookie: `digicdn_cookie=${c}` } : {}) });
  let res = await fetch(url, { headers: withCookie(challengeCookie), redirect: "manual" });
  if (res.status === 307 || res.status === 308) {
    const m = (res.headers.get("set-cookie") || "").match(/digicdn_cookie=([^;\s]+)/);
    if (m) {
      challengeCookie = m[1];
      res = await fetch(url, { headers: withCookie(challengeCookie), redirect: "manual" });
    }
  }
  return res;
}

const CASES = [
  // Current endpoints (checked 2026-12-18). Search moved to discovery v2 (the
  // widget envelope the site calls); v1 still answers as a legacy fallback.
  ["search-v2", "https://api.digikala.com/discovery/api/v2/search?columns_per_page=2&q=laptop"],
  ["search-v1-legacy", "https://api.digikala.com/discovery/api/v1/search?q=laptop"],
  ["autocomplete", "https://api.digikala.com/discovery/api/v1/autocomplete?q=laptop"],
  // Category: a leaf category listing and a parent landing page.
  ["category-leaf", "https://api.digikala.com/discovery/api/v1/category-container/11?columns_per_page=2&page=1"],
  ["category-landing", "https://api.digikala.com/discovery/api/v1/category-container/1?columns_per_page=2&page=1"],
  // Product pages live in the product/v1 namespace now.
  ["product-v1", "https://api.digikala.com/product/v1/products/15889042/"],
  ["comments", "https://api.digikala.com/v1/product/15889042/comments/"],
  ["questions", "https://api.digikala.com/v1/product/15889042/questions/"],
  ["price-chart", "https://api.digikala.com/v1/product/15889042/price-chart/"],
  ["recommendation", "https://api.digikala.com/v1/product/15889042/recommendation/"],
  // Deals moved to the amazing API: main listing, category tabs, one shelf.
  ["amazing-deals", "https://api.digikala.com/amazing/v1/page/0?no_widgets=1&page=1&sort=4"],
  ["amazing-categories", "https://api.digikala.com/amazing/v1/categories"],
  ["amazing-carousel", "https://api.digikala.com/amazing/v1/page/0?carousel=running_out_incredible_products"],
  // Tags and brands are addressed by code; their index endpoints are gone.
  ["tag-products", "https://api.digikala.com/discovery/api/v1/product-tags/spongebob/products?page=1"],
  ["brand-products", "https://api.digikala.com/discovery/api/v1/brands/samsung/products?page=1"],
  ["best-selling", "https://api.digikala.com/v1/best-selling/"],
  // Retired addresses stay visible so a probe run shows if any returns.
  ["legacy-product-v2", "https://api.digikala.com/v2/product/15889042/"],
  ["legacy-category-v2", "https://api.digikala.com/v2/category/22/"],
  ["legacy-search-v1", "https://api.digikala.com/v1/search/?q=laptop"],
  ["legacy-autocomplete-v1", "https://api.digikala.com/v1/autocomplete/?q=laptop"],
  ["legacy-offers", "https://api.digikala.com/v1/incredible-offers/"],
  ["legacy-brands", "https://api.digikala.com/v1/brands/"],
  ["legacy-tags", "https://api.digikala.com/v1/tags/"],
];

const kind = (v) =>
  Array.isArray(v) ? `array(${v.length})` : v === null ? "null" : typeof v;

function shape(o, prefix, out, depth, max) {
  if (!o || typeof o !== "object" || depth > max) return out;
  for (const [k, v] of Object.entries(o)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (Array.isArray(v) && v.length && typeof v[0] === "object" && v[0]) {
      out.push(`${p}[] ${kind(v)} -> {${Object.keys(v[0]).slice(0, 45).join(",")}}`);
    } else if (v && typeof v === "object") {
      if (depth < max) shape(v, p, out, depth + 1, max);
      else out.push(`${p} ${kind(v)}`);
    } else {
      out.push(`${p} = ${JSON.stringify(v)?.slice(0, 60)}`);
    }
  }
  return out;
}

// Sequential probes add up to ~25s, so run them in a small pool instead.
// 4 in flight keeps us well under any polite-usage threshold.
const only = process.argv.slice(2);
const wanted = only.length
  ? CASES.filter(([n]) => only.some((o) => n.includes(o)))
  : CASES;

async function probeOne([name, url]) {
  const lines = [];
  try {
    const res = await get(url);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not json */
    }
    lines.push(`\n=== ${name} | HTTP ${res.status} | ${text.length}B`);
    if (!json) {
      lines.push("  (not JSON)");
      return lines.join("\n");
    }
    const data = json.data ?? json;
    lines.push("  data keys: " + Object.keys(data).join(", "));
    for (const line of shape(data, "data", [], 0, 2).slice(0, 28))
      lines.push("  " + line);
  } catch (err) {
    lines.push(`\n=== ${name} | ERR | ${err.message}`);
  }
  return lines.join("\n");
}

const reports = new Array(wanted.length);
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(4, wanted.length) }, async () => {
    while (next < wanted.length) {
      const idx = next++;
      reports[idx] = await probeOne(wanted[idx]);
    }
  })
);
console.log(reports.join("\n"));
console.log("\nPROBE-DONE");
