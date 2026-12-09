const { addonBuilder, serveHTTP } = require("stremio-addon-sdk");

const KKPHIM = {
    name: "KKPhim",
    api: "https://phimapi.com",
    img: "https://phimimg.com/"
};

const PAGE_LIMIT = 60;
const cache = new Map();
const CACHE_TTL = 20 * 1000;

async function fetchData(url, isText = false, timeoutMs = 6000) {
    const now = Date.now();
    const key = `${isText ? "TXT:" : "JSON:"}${url}`;
    const hit = cache.get(key);
    if (hit && now - hit.time < CACHE_TTL) {
        return hit.data;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
                "Accept": isText ? "application/rss+xml, text/xml, */*" : "application/json"
            }
        });
        clearTimeout(timer);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = isText ? await res.text() : await res.json();
        cache.set(key, { time: now, data });
        return data;
    } catch (err) {
        clearTimeout(timer);
        throw err;
    }
}

function formatPoster(url) {
    if (!url) return "";
    if (url.startsWith("http")) return url;
    return `${KKPHIM.img}${url.replace(/^\/+/, "")}`;
}

function extractGenres(category) {
    if (!Array.isArray(category)) return [];
    return category.map(c => (typeof c === "string" ? c : c?.name)).filter(Boolean);
}

function isChineseDonghua(item) {
    if (!item || typeof item !== "object") return false;
    const countries = Array.isArray(item.country) ? item.country : [];
    if (countries.some(c =>
        c?.slug === "trung-quoc" ||
        (typeof c?.name === "string" && c.name.toLowerCase().includes("trung quốc"))
    )) {
        return true;
    }
    const text = `${item.name || ""} ${item.origin_name || ""}`.toLowerCase();
    return /[\u4e00-\u9fff]/.test(text);
}

function cleanEpisodeTitle(name) {
    return String(name || "")
        .replace(/^tập\s*/i, "")
        .replace(/^tap-\s*/i, "")
        .trim();
}

function extractEpisodeNumber(val) {
    if (val === undefined || val === null) return NaN;
    const str = String(val)
        .replace(/^tập\s*/i, "")
        .replace(/^tap-\s*/i, "")
        .replace(/^ep(?:isode)?\s*/i, "")
        .trim();
    const match = str.match(/(\d+(?:\.\d+)?)/);
    return match ? parseFloat(match[1]) : NaN;
}

function getMovieObj(data) {
    if (!data || typeof data !== "object") return null;
    if (data.status === false && !data.movie && !data.data) return null;
    return data.movie || data.data?.item || data.data?.movie || null;
}

function getServersList(data) {
    if (!data || typeof data !== "object") return [];
    const raw = data.episodes || data.data?.episodes || data.movie?.episodes || [];
    return Array.isArray(raw) ? raw : [];
}

function extractKKPhimEpisodes(data) {
    const servers = getServersList(data);
    const rawList = [];

    for (const srv of servers) {
        const list = srv?.server_data || srv?.items || [];
        if (!Array.isArray(list)) continue;
        for (const ep of list) {
            if (!ep || typeof ep !== "object") continue;
            const streamUrl = ep.link_m3u8 || ep.m3u8 || ep.url || "";
            if (ep.name || ep.slug || streamUrl) {
                rawList.push({
                    name: ep.name || ep.slug || "",
                    slug: ep.slug || "",
                    streamUrl
                });
            }
        }
    }

    const epMap = new Map();

    rawList.forEach((ep, idx) => {
        const displayName = cleanEpisodeTitle(ep.name) || cleanEpisodeTitle(ep.slug) || `Tập ${idx + 1}`;
        const epNum = extractEpisodeNumber(displayName) ?? extractEpisodeNumber(ep.slug);
        const safeSlug = String(ep.slug || (!Number.isNaN(epNum) ? epNum : displayName))
            .replace(/[^a-zA-Z0-9_-]+/g, "-")
            .replace(/^-+|-+$/g, "") || `ep-${idx + 1}`;

        const key = !Number.isNaN(epNum)
            ? `num:${epNum}`
            : `txt:${displayName.toLowerCase()}|${safeSlug.toLowerCase()}`;

        if (!epMap.has(key)) {
            epMap.set(key, {
                name: displayName,
                slug: safeSlug,
                num: epNum,
                idx
            });
        }
    });

    const merged = Array.from(epMap.values());

    merged.sort((a, b) => {
        const aNum = !Number.isNaN(a.num);
        const bNum = !Number.isNaN(b.num);
        if (aNum && bNum) {
            if (b.num !== a.num) return b.num - a.num;
            return a.idx - b.idx;
        }
        if (!aNum && bNum) return -1;
        if (aNum && !bNum) return 1;
        return a.idx - b.idx;
    });

    return merged;
}

// Tìm nguồn bản gốc / chất lượng cao từ Nyaa.si (bổ sung cho nguồn chính KKPhim)
async function searchChinaRawNyaaStreams(originName, epNum) {
    if (!originName || epNum === undefined || epNum === null || Number.isNaN(parseFloat(epNum))) {
        return [];
    }
    try {
        const numInt = parseInt(epNum, 10);
        const cleanTitle = String(originName).replace(/\([^)]*\)/g, "").trim();
        const paddedEp = String(numInt).padStart(2, "0");
        const queries = [
            `${cleanTitle} ${paddedEp}`,
            `${cleanTitle} ${numInt}`
        ];

        const seenHashes = new Set();
        const results = [];

        for (const q of queries) {
            const rssUrl = `https://nyaa.si/?page=rss&q=${encodeURIComponent(q)}&c=1_0&f=0`;
            const xml = await fetchData(rssUrl, true, 5000).catch(() => "");
            if (!xml) continue;

            const itemBlocks = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
            for (const block of itemBlocks) {
                const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/);
                const hashMatch = block.match(/<nyaa:infoHash>([a-fA-F0-9]{40})<\/nyaa:infoHash>/);
                const seedersMatch = block.match(/<nyaa:seeders>(\d+)<\/nyaa:seeders>/);
                const sizeMatch = block.match(/<nyaa:size>([\s\S]*?)<\/nyaa:size>/);

                if (!titleMatch || !hashMatch) continue;

                const infoHash = hashMatch[1].toLowerCase();
                if (seenHashes.has(infoHash)) continue;
                seenHashes.add(infoHash);

                const title = titleMatch[1].trim();
                const seeders = seedersMatch ? parseInt(seedersMatch[1], 10) : 0;
                const size = sizeMatch ? sizeMatch[1].trim() : "";

                if (seeders <= 0) continue;

                const epRegex = new RegExp(`(?:^|[\\s\\[\\-_E])0*${numInt}(?:v\\d)?(?:[\\s\\]\\-_\\.]|$)`, "i");
                if (!epRegex.test(title)) continue;

                const is4K = /2160p|4k/i.test(title);
                const qualityTag = is4K ? "4K 2160p" : (/1080p/i.test(title) ? "1080p Gốc" : "HD");

                results.push({
                    name: `CN/Nyaa ${qualityTag}`,
                    title: `🇨🇳 ${title}\n👤 Seeders: ${seeders} | 📦 ${size}`,
                    infoHash,
                    seeders,
                    is4K
                });
            }
        }

        results.sort((a, b) => (b.is4K - a.is4K) || (b.seeders - a.seeders));
        return results.slice(0, 6).map(({ name, title, infoHash }) => ({ name, title, infoHash }));
    } catch (_) {
        return [];
    }
}

const manifest = {
    id: "community.donghua3d.vn",
    version: "3.5.0",
    name: "Hoạt Hình 3D Trung Quốc (KKPhim + Nguồn Trung Quốc)",
    description: "KKPhim nguồn chính Vietsub + Nguồn bản gốc/4K Trung Quốc (Nyaa)",
    resources: ["catalog", "meta", "stream"],
    types: ["series"],
    idPrefixes: ["dh3d:"],
    catalogs: [
        {
            type: "series",
            id: "donghua-kkphim",
            name: "Hoạt Hình 3D (KKPhim)",
            extra: [
                { name: "search", isRequired: false },
                { name: "skip", isRequired: false }
            ]
        }
    ]
};

const builder = new addonBuilder(manifest);

// 1. DANH MỤC & TÌM KIẾM (NGUỒN CHÍNH KKPHIM)
builder.defineCatalogHandler(async ({ extra }) => {
    try {
        const skip = parseInt(extra?.skip, 10) || 0;
        const page = Math.floor(skip / PAGE_LIMIT) + 1;

        const url = extra?.search
            ? `${KKPHIM.api}/v1/api/tim-kiem?keyword=${encodeURIComponent(extra.search)}&limit=${PAGE_LIMIT}`
            : `${KKPHIM.api}/v1/api/danh-sach/hoat-hinh?page=${page}&country=trung-quoc&limit=${PAGE_LIMIT}`;

        const json = await fetchData(url, false);
        const items = Array.isArray(json?.data?.items) ? json.data.items : [];

        const seen = new Set();
        const metas = [];

        for (const item of items) {
            if (!item?.slug || seen.has(item.slug)) continue;
            if (!extra?.search && !isChineseDonghua(item) && item.type !== "hoathinh") continue;
            seen.add(item.slug);

            const epText = item.episode_current || "";
            const origText = item.origin_name || "";
            metas.push({
                id: `dh3d:${item.slug}`,
                type: "series",
                name: item.name,
                poster: formatPoster(item.poster_url || item.thumb_url),
                description: `[KKPhim] ${origText}${epText ? ` - ${epText}` : ""}`
            });
        }

        return { metas, cacheMaxAge: 20 };
    } catch (err) {
        console.error("Catalog Error:", err.message);
        return { metas: [], cacheMaxAge: 0 };
    }
});

// 2. CHI TIẾT PHIM (NGUỒN CHÍNH KKPHIM, TẬP MỚI NHẤT LÊN ĐẦU)
builder.defineMetaHandler(async ({ id }) => {
    try {
        const slug = String(id || "").replace(/^dh3d:/, "");
        const raw = await fetchData(`${KKPHIM.api}/phim/${slug}`, false);
        const movie = getMovieObj(raw);
        if (!movie) return { meta: null, cacheMaxAge: 0 };

        const episodes = extractKKPhimEpisodes(raw);

        const videos = episodes.map((ep, index) => ({
            id: `dh3d:${slug}:${ep.slug}`,
            title: `Tập ${ep.name}`,
            season: 1,
            episode: index + 1,
            released: new Date(Date.now() - index * 60000).toISOString()
        }));

        return {
            meta: {
                id,
                type: "series",
                name: movie.name,
                poster: formatPoster(movie.poster_url || movie.thumb_url),
                background: formatPoster(movie.thumb_url || movie.poster_url),
                description: String(movie.content || movie.description || "").replace(/<[^>]*>?/gm, ""),
                releaseInfo: `${movie.year || ""}`,
                genres: extractGenres(movie.category),
                videos
            },
            cacheMaxAge: 20
        };
    } catch (err) {
        console.error("Meta Error:", err.message);
        return { meta: null, cacheMaxAge: 0 };
    }
});

// 3. STREAM: KKPHIM VIETSUB CHÍNH + NGUỒN BẢN GỐC / 4K TRUNG QUỐC
builder.defineStreamHandler(async ({ id }) => {
    try {
        const parts = String(id || "").split(":");
        const slug = parts[1] || "";
        const epSlug = parts.slice(2).join(":");

        const raw = await fetchData(`${KKPHIM.api}/phim/${slug}`, false);
        const movie = getMovieObj(raw);
        if (!movie) return { streams: [], cacheMaxAge: 0 };

        const epList = extractKKPhimEpisodes(raw);
        const matchedMetaEp = epList.find(e => e.slug === epSlug);
        const targetNum = matchedMetaEp && !Number.isNaN(matchedMetaEp.num)
            ? matchedMetaEp.num
            : extractEpisodeNumber(epSlug);

        const streams = [];

        const isEpMatch = (ep) => {
            const epCleanSlug = String(ep?.slug || "").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
            if (ep?.slug && ep.slug === epSlug) return true;
            if (epCleanSlug && epCleanSlug === epSlug) return true;
            if (matchedMetaEp && cleanEpisodeTitle(ep?.name) === matchedMetaEp.name) return true;
            if (!Number.isNaN(targetNum)) {
                const n = extractEpisodeNumber(ep?.name) ?? extractEpisodeNumber(ep?.slug);
                if (!Number.isNaN(n) && n === targetNum) return true;
            }
            return false;
        };

        for (const srv of getServersList(raw)) {
            const list = srv?.server_data || srv?.items || [];
            if (!Array.isArray(list)) continue;
            const found = list.find(isEpMatch);
            const streamUrl = found?.link_m3u8 || found?.m3u8 || found?.url;
            if (streamUrl) {
                const epText = cleanEpisodeTitle(found.name) || (!Number.isNaN(targetNum) ? targetNum : epSlug);
                streams.push({
                    name: "KKPhim Vietsub",
                    title: `🇻🇳 ${srv.server_name || "KKPhim"} - Tập ${epText}`,
                    url: streamUrl
                });
            }
        }

        const originName = movie.origin_name || "";
        const cnNyaaStreams = await searchChinaRawNyaaStreams(originName, targetNum);
        streams.push(...cnNyaaStreams);

        return { streams, cacheMaxAge: 20 };
    } catch (err) {
        console.error("Stream Error:", err.message);
        return { streams: [], cacheMaxAge: 0 };
    }
});

const PORT = process.env.PORT || 7000;
serveHTTP(builder.getInterface(), { port: PORT });
