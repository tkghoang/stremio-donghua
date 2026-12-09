const { addonBuilder, serveHTTP } = require("stremio-addon-sdk");

const NGUONC = {
    name: "NguonC",
    api: "https://phim.nguonc.com/api"
};

const KKPHIM = {
    name: "KKPhim",
    api: "https://phimapi.com",
    img: "https://phimimg.com/"
};

const PAGE_LIMIT = 60;
const cache = new Map();
const CACHE_TTL = 15 * 1000;

async function fetchData(url, isText = false) {
    const now = Date.now();
    const key = `${isText ? "TXT:" : "JSON:"}${url}`;
    const hit = cache.get(key);
    if (hit && now - hit.time < CACHE_TTL) {
        return hit.data;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5500);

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

function formatPoster(url, isKK = false) {
    if (!url) return "";
    if (url.startsWith("http")) return url;
    if (isKK) return `${KKPHIM.img}${url.replace(/^\/+/, "")}`;
    return `https://phim.nguonc.com${url.startsWith("/") ? "" : "/"}${url}`;
}

function extractGenres(category) {
    if (!category) return [];
    if (Array.isArray(category)) {
        return category.map(c => (typeof c === "string" ? c : c?.name)).filter(Boolean);
    }
    if (typeof category === "object") {
        const list = [];
        for (const k of Object.keys(category)) {
            const grp = category[k];
            if (grp?.group?.name === "Thể loại" && Array.isArray(grp?.list)) {
                for (const item of grp.list) {
                    if (item?.name) list.push(item.name);
                }
            }
        }
        return list;
    }
    return [];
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
    return data.movie || data.data?.item || data.data?.movie || data.film || null;
}

function getServersList(data) {
    if (!data || typeof data !== "object") return [];
    const movie = getMovieObj(data);
    const raw = movie?.episodes || data.episodes || data.data?.episodes || [];
    return Array.isArray(raw) ? raw : [];
}

function extractEpisodesFromData(data) {
    const servers = getServersList(data);
    const list = [];
    for (const srv of servers) {
        const items = srv?.items || srv?.server_data || [];
        if (!Array.isArray(items)) continue;
        for (const ep of items) {
            if (!ep || typeof ep !== "object") continue;
            const streamUrl = ep.m3u8 || ep.link_m3u8 || ep.url || "";
            if (ep.name || ep.slug || streamUrl) {
                list.push({
                    name: ep.name || ep.slug || "",
                    slug: ep.slug || "",
                    streamUrl
                });
            }
        }
    }
    return list;
}

// Ưu tiên tập của NguonC trước, gộp thêm KKPhim nếu có tập mới hơn, sắp xếp giảm dần
function mergeEpisodesPriorityNguonC(ncData, kkData) {
    const combined = [
        ...extractEpisodesFromData(ncData),
        ...extractEpisodesFromData(kkData)
    ];

    const map = new Map();

    combined.forEach((ep, idx) => {
        const displayName = cleanEpisodeTitle(ep.name) || cleanEpisodeTitle(ep.slug) || `Tập ${idx + 1}`;
        const epNum = extractEpisodeNumber(displayName) ?? extractEpisodeNumber(ep.slug);
        const safeSlug = String(ep.slug || (!Number.isNaN(epNum) ? epNum : displayName))
            .replace(/[^a-zA-Z0-9_-]+/g, "-")
            .replace(/^-+|-+$/g, "") || `ep-${idx + 1}`;

        const key = !Number.isNaN(epNum)
            ? `num:${epNum}`
            : `txt:${displayName.toLowerCase()}|${safeSlug.toLowerCase()}`;

        if (!map.has(key)) {
            map.set(key, {
                name: displayName,
                slug: safeSlug,
                num: epNum,
                idx
            });
        }
    });

    const list = Array.from(map.values());

    list.sort((a, b) => {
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

    return list;
}

async function searchNyaaTorrents(originName, epNum) {
    if (!originName || epNum === undefined || epNum === null || Number.isNaN(parseFloat(epNum))) {
        return [];
    }
    try {
        const numInt = parseInt(epNum, 10);
        const cleanTitle = String(originName).replace(/\([^)]*\)/g, "").trim();
        const paddedEp = String(numInt).padStart(2, "0");
        const query = `${cleanTitle} ${paddedEp}`;
        const rssUrl = `https://nyaa.si/?page=rss&q=${encodeURIComponent(query)}&c=1_0&f=0`;

        const xml = await fetchData(rssUrl, true);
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

            const epRegex = new RegExp(`(?:^|[\\s\\[\\-_E])0*${numInt}(?:v\\d)?(?:[\\s\\]\\-_\\.]|$)`, "i");
            if (!epRegex.test(title)) continue;

            const is4K = /2160p|4k/i.test(title);
            const qualityTag = is4K ? "4K 2160p" : (/1080p/i.test(title) ? "1080p Gốc" : "HD");

            results.push({
                name: `Nyaa ${qualityTag}`,
                title: `🧲 ${title}\n👤 Seeders: ${seeders} | 📦 ${size}`,
                infoHash,
                seeders,
                is4K
            });
        }

        results.sort((a, b) => (b.is4K - a.is4K) || (b.seeders - a.seeders));
        return results.slice(0, 6).map(({ name, title, infoHash }) => ({ name, title, infoHash }));
    } catch (_) {
        return [];
    }
}

const manifest = {
    id: "community.donghua3d.vn",
    version: "3.4.1",
    name: "Hoạt Hình 3D Trung Quốc (NguonC + 4K Torrent)",
    description: "Ưu tiên NguonC Vietsub + KKPhim dự phòng + Nyaa.si 4K/1080p",
    resources: ["catalog", "meta", "stream"],
    types: ["series"],
    idPrefixes: ["dh3d:"],
    catalogs: [
        {
            type: "series",
            id: "donghua-nguonc",
            name: "Hoạt Hình 3D (NguonC)",
            extra: [
                { name: "search", isRequired: false },
                { name: "skip", isRequired: false }
            ]
        }
    ]
};

const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ extra }) => {
    try {
        const skip = parseInt(extra?.skip, 10) || 0;
        const page = Math.floor(skip / PAGE_LIMIT) + 1;

        const url = extra?.search
            ? `${NGUONC.api}/films/search?keyword=${encodeURIComponent(extra.search)}`
            : `${NGUONC.api}/films/danh-sach/hoat-hinh?page=${page}`;

        const json = await fetchData(url, false);
        const items = Array.isArray(json?.items) ? json.items : (Array.isArray(json?.data?.items) ? json.data.items : []);

        const seen = new Set();
        const metas = [];

        for (const item of items) {
            if (!item?.slug || seen.has(item.slug)) continue;
            seen.add(item.slug);

            const epText = item.current_episode || item.episode_current || "";
            const origText = item.original_name || item.origin_name || "";
            metas.push({
                id: `dh3d:${item.slug}`,
                type: "series",
                name: item.name,
                poster: formatPoster(item.poster_url || item.thumb_url, false),
                description: `[NguonC] ${origText}${epText ? ` - ${epText}` : ""}`
            });
        }

        return { metas, cacheMaxAge: 15 };
    } catch (err) {
        console.error("Catalog Error:", err.message);
        return { metas: [], cacheMaxAge: 0 };
    }
});

builder.defineMetaHandler(async ({ id }) => {
    try {
        const slug = String(id || "").replace(/^dh3d:/, "");

        const [ncRes, kkRes] = await Promise.allSettled([
            fetchData(`${NGUONC.api}/film/${slug}`, false),
            fetchData(`${KKPHIM.api}/phim/${slug}`, false)
        ]);

        const ncData = ncRes.status === "fulfilled" && getMovieObj(ncRes.value) ? ncRes.value : null;
        const kkData = kkRes.status === "fulfilled" && getMovieObj(kkRes.value) ? kkRes.value : null;

        const movie = getMovieObj(ncData) || getMovieObj(kkData);
        if (!movie) return { meta: null, cacheMaxAge: 0 };

        const isKKOnly = !ncData && !!kkData;
        const mergedEpisodes = mergeEpisodesPriorityNguonC(ncData, kkData);

        const videos = mergedEpisodes.map((ep, index) => ({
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
                poster: formatPoster(movie.poster_url || movie.thumb_url, isKKOnly),
                background: formatPoster(movie.thumb_url || movie.poster_url, isKKOnly),
                description: String(movie.description || movie.content || "").replace(/<[^>]*>?/gm, ""),
                releaseInfo: `${movie.year || ""}`,
                genres: extractGenres(movie.category),
                videos
            },
            cacheMaxAge: 15
        };
    } catch (err) {
        console.error("Meta Error:", err.message);
        return { meta: null, cacheMaxAge: 0 };
    }
});

builder.defineStreamHandler(async ({ id }) => {
    try {
        const parts = String(id || "").split(":");
        const slug = parts[1] || "";
        const epSlug = parts.slice(2).join(":");

        const [ncRes, kkRes] = await Promise.allSettled([
            fetchData(`${NGUONC.api}/film/${slug}`, false),
            fetchData(`${KKPHIM.api}/phim/${slug}`, false)
        ]);

        const ncData = ncRes.status === "fulfilled" && getMovieObj(ncRes.value) ? ncRes.value : null;
        const kkData = kkRes.status === "fulfilled" && getMovieObj(kkRes.value) ? kkRes.value : null;

        const movie = getMovieObj(ncData) || getMovieObj(kkData);
        if (!movie) return { streams: [], cacheMaxAge: 0 };

        const mergedList = mergeEpisodesPriorityNguonC(ncData, kkData);
        const matchedMetaEp = mergedList.find(e => e.slug === epSlug);
        const targetNum = matchedMetaEp && !Number.isNaN(matchedMetaEp.num)
            ? matchedMetaEp.num
            : extractEpisodeNumber(epSlug);

        const originName = movie.original_name || movie.origin_name || "";
        const nyaaStreams = await searchNyaaTorrents(originName, targetNum);
        const streams = [...nyaaStreams];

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

        for (const srv of getServersList(ncData)) {
            const list = srv?.items || srv?.server_data || [];
            if (!Array.isArray(list)) continue;
            const found = list.find(isEpMatch);
            const streamUrl = found?.m3u8 || found?.link_m3u8 || found?.url;
            if (streamUrl) {
                const epText = cleanEpisodeTitle(found.name) || (!Number.isNaN(targetNum) ? targetNum : epSlug);
                streams.push({
                    name: "NguonC Vietsub",
                    title: `🇻🇳 ${srv.server_name || "NguonC"} - Tập ${epText}`,
                    url: streamUrl
                });
            }
        }

        for (const srv of getServersList(kkData)) {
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

        return { streams, cacheMaxAge: 15 };
    } catch (err) {
        console.error("Stream Error:", err.message);
        return { streams: [], cacheMaxAge: 0 };
    }
});

const PORT = process.env.PORT || 7000;
serveHTTP(builder.getInterface(), { port: PORT });
