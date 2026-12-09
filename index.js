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

// Gom tất cả server_data / items của mọi server trong 1 nguồn API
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

// Gộp tập từ cả 3 nguồn, loại bỏ trùng lặp theo khóa chuẩn hóa
function mergeEpisodesFromAllSources(kkData, opData, ncData) {
    const allRaw = [
        ...extractAllEpisodesFromSource(kkData, false),
        ...extractAllEpisodesFromSource(opData, false),
        ...extractAllEpisodesFromSource(ncData, true)
    ];

    const epMap = new Map();

    for (const ep of allRaw) {
        const cleanedName = cleanEpisodeTitle(ep.name);
        const normNum = normalizeEp(cleanedName || ep.slug);
        const key = normNum ? `ep:${normNum}` : `slug:${String(ep.slug).toLowerCase()}`;

        if (!epMap.has(key)) {
            epMap.set(key, {
                name: cleanedName || ep.slug,
                slug: ep.slug || normNum,
                num: normNum ? parseInt(normNum, 10) : NaN
            });
        }
    }

    const merged = Array.from(epMap.values());

    // Sắp xếp theo số tập tăng dần trước, rồi mới đảo ngược để tập mới nhất nằm trên đầu
    merged.sort((a, b) => {
        if (!Number.isNaN(a.num) && !Number.isNaN(b.num)) {
            if (a.num !== b.num) return a.num - b.num;
        }
        return String(a.name).localeCompare(String(b.name), undefined, { numeric: true });
    });

    return merged;
}

async function searchNyaaTorrents(originName, epNum) {
    if (!originName || !epNum) return [];
    try {
        const cleanTitle = originName.replace(/\([^)]*\)/g, "").trim();
        const paddedEp = String(epNum).padStart(2, "0");
        const query = `${cleanTitle} ${paddedEp}`;
        const rssUrl = `https://nyaa.si/?page=rss&q=${encodeURIComponent(query)}&c=1_0&f=0`;

        const xml = await fetchWithCache(rssUrl, true);
        const itemBlocks = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
        const results = [];

        for (const block of itemBlocks) {
            const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/);
            const hashMatch = block.match(/<nyaa:infoHash>([a-fA-F0-9]{40})<\/nyaa:infoHash>/);
            const seedersMatch = block.match(/<nyaa:seeders>(\d+)<\/nyaa:seeders>/);
            const sizeMatch = block.match(/<nyaa:size>([\s\S]*?)<\/nyaa:size>/);

            if (!titleMatch || !hashMatch) continue;

            const title = titleMatch[1].trim();
            const infoHash = hashMatch[1].toLowerCase();
            const seeders = seedersMatch ? parseInt(seedersMatch[1], 10) : 0;
            const size = sizeMatch ? sizeMatch[1].trim() : "";

            if (seeders <= 0) continue;

            const epRegex = new RegExp(`(?:^|[\\s\\[\\-_E])0*${epNum}(?:v\\d)?(?:[\\s\\]\\-_\\.]|$)`, "i");
            if (!epRegex.test(title)) continue;

            const is4K = /2160p|4k/i.test(title);
            const qualityTag = is4K ? "4K 2160p" : (/1080p/i.test(title) ? "1080p Gốc" : "HD");

            results.push({
                name: `Nyaa ${qualityTag}`,
                title: `🧲 ${title}\n👤 Seeders: ${seeders} | 📦 ${size}`,
                infoHash: infoHash,
                seeders: seeders,
                is4K: is4K
            });
        }

        results.sort((a, b) => (b.is4K - a.is4K) || (b.seeders - a.seeders));
        return results.slice(0, 6).map(({ name, title, infoHash }) => ({ name, title, infoHash }));
    } catch (err) {
        console.error("Nyaa Error:", err.message);
        return [];
    }
}

const manifest = {
    id: "community.dong
