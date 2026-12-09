const { addonBuilder, serveHTTP } = require("stremio-addon-sdk");

const SOURCES = {
    kkphim: {
        name: "KKPhim",
        api: "https://phimapi.com",
        img: "https://phimimg.com/"
    },
    ophim: {
        name: "OPhim",
        api: "https://ophim1.com",
        img: "https://img.ophim.live/uploads/movies/"
    },
    nguonc: {
        name: "NguonC",
        api: "https://phim.nguonc.com/api"
    }
};

const PAGE_LIMIT = 48;
const cache = new Map();
const CACHE_TTL = 10 * 60 * 1000;

async function fetchWithCache(url, isText = false) {
    const now = Date.now();
    const cacheKey = `${isText ? "TXT:" : "JSON:"}${url}`;
    if (cache.has(cacheKey)) {
        const cached = cache.get(cacheKey);
        if (now - cached.time < CACHE_TTL) return cached.data;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
                "Accept": isText ? "application/rss+xml, text/xml, */*" : "application/json"
            }
        });
        clearTimeout(timeout);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = isText ? await res.text() : await res.json();
        cache.set(cacheKey, { time: now, data });
        return data;
    } catch (err) {
        clearTimeout(timeout);
        throw err;
    }
}

function formatPoster(url, imgBase = "") {
    if (!url) return "";
    if (url.startsWith("http")) return url;
    return `${imgBase}${url.replace(/^\/+/, "")}`;
}

function isChineseDonghua(item) {
    const countries = item.country || [];
    return countries.some(c =>
        c.slug === "trung-quoc" ||
        (c.name && c.name.toLowerCase().includes("trung quốc"))
    );
}

function normalizeEp(val) {
    if (!val) return "";
    const str = String(val).toLowerCase().replace(/^tap-|^tập\s*/i, "").trim();
    const numMatch = str.match(/^0*(\d+)/);
    return numMatch ? numMatch[1] : str;
}

function cleanEpisodeTitle(name) {
    return String(name || "").replace(/^tập\s*/i, "").trim();
}

function extractAllEpisodesFromSource(data, isNguonC = false) {
    if (!data) return [];
    const rawList = [];

    if (isNguonC) {
        const servers = data?.movie?.episodes || [];
        for (const server of servers) {
            for (const ep of (server.items || [])) {
                if (ep?.slug || ep?.name) {
                    rawList.push({ name: ep.name, slug: ep.slug || normalizeEp(ep.name) });
                }
            }
        }
    } else {
        const servers = data?.episodes || [];
        for (const server of servers) {
            for (const ep of (server.server_data || [])) {
                if (ep?.slug || ep?.name) {
                    rawList.push({ name: ep.name, slug: ep.slug || normalizeEp(ep.name) });
                }
            }
        }
    }

    return rawList;
}

// Gộp tập từ cả 3 nguồn và sắp xếp GIẢM DẦN (tập mới nhất / số lớn nhất nằm trên đầu)
function mergeEpisodesFromAllSources(kkData, opData, ncData) {
    const allRaw = [
        ...extractAllEpisodesFromSource(kkData, false),
        ...extractAllEpisodesFromSource(opData, false),
        ...extractAllEpisodesFromSource(ncData, true)
    ];

    const epMap = new Map();

    for (const ep of allRaw) {
        const cleanedName = cleanEpisodeTitle(
