const { addonBuilder, serveHTTP } = require("stremio-addon-sdk");

const API_BASE = "https://phimapi.com";
const IMG_BASE = "https://phimimg.com/";

const cache = new Map();
const CACHE_TTL = 10 * 60 * 1000;

async function fetchWithCache(url) {
    const now = Date.now();
    if (cache.has(url)) {
        const cached = cache.get(url);
        if (now - cached.time < CACHE_TTL) return cached.data;
    }
    const res = await fetch(url, {
        headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Accept": "application/json"
        }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    cache.set(url, { time: now, data });
    return data;
}

function formatPoster(url) {
    if (!url) return "";
    return url.startsWith("http") ? url : `${IMG_BASE}${url}`;
}

const manifest = {
    id: "community.donghua3d.vn",
    version: "1.0.1",
    name: "Hoạt Hình 3D Trung Quốc",
    description: "Tổng hợp Tu Tiên, Huyền Huyễn 3D Vietsub không quảng cáo",
    resources: ["catalog", "meta", "stream"],
    types: ["series"],
    idPrefixes: ["dh3d:"],
    catalogs: [
        {
            type: "series",
            id: "donghua-moi-cap-nhat",
            name: "Hoạt Hình 3D Mới Cập Nhật",
            extra: [
                { name: "search", isRequired: false },
                { name: "skip", isRequired: false }
            ]
        }
    ]
};

const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ id, extra }) => {
    try {
        const skip = parseInt(extra.skip) || 0;
        const page = Math.floor(skip / 24) + 1;
        let url = "";

        if (extra.search) {
            url = `${API_BASE}/v1/api/tim-kiem?keyword=${encodeURIComponent(extra.search)}&limit=24`;
        } else {
            // Bỏ tham số country=trung-quoc để tránh API trả về rỗng, lọc trực tiếp bằng JS bên dưới
            url = `${API_BASE}/v1/api/danh-sach/hoat-hinh?page=${page}&limit=24`;
        }

        console.log("Fetching URL:", url);
        const json = await fetchWithCache(url);
        const items = json?.data?.items || json?.items || [];
        console.log("Items count:", items.length);

        const metas = items
            .filter(item => {
                const countries = item.country || [];
                const isChina = countries.some(c => c.slug === "trung-quoc" || c.name?.includes("Trung Quốc"));
                return extra.search ? (isChina || item.type === "hoathinh") : isChina;
            })
            .map(item => ({
                id: `dh3d:${item.slug}`,
                type: "series",
                name: item.name,
                poster: formatPoster(item.poster_url || item.thumb_url),
                description: `${item.origin_name || ""} (${item.year || ""}) - ${item.episode_current || ""}`
            }));

        return { metas };
    } catch (err) {
        console.error("Catalog Error:", err.message);
        return { metas: [] };
    }
});

builder.defineMetaHandler(async ({ id }) => {
    try {
        const slug = id.replace("dh3d:", "");
        const json = await fetchWithCache(`${API_BASE}/phim/${slug}`);
        const movie = json?.movie;
        const episodes = json?.episodes || [];

        if (!movie) return { meta: null };

        const primaryServer = episodes[0]?.server_data || [];
        const videos = primaryServer.map((ep, index) => ({
            id: `dh3d:${slug}:${ep.slug}`,
            title: `Tập ${ep.name}`,
            season: 1,
            episode: index + 1,
            released: new Date(movie.modified?.time || Date.now()).toISOString()
        }));

        return {
            meta: {
                id,
                type: "series",
                name: movie.name,
                poster: formatPoster(movie.poster_url),
                background: formatPoster(movie.thumb_url),
                description: (movie.content || "").replace(/<[^>]*>?/gm, ""),
                releaseInfo: `${movie.year || ""}`,
                genres: (movie.category || []).map(c => c.name),
                videos
            }
        };
    } catch (err) {
        console.error("Meta Error:", err.message);
        return { meta: null };
    }
});

builder.defineStreamHandler(async ({ id }) => {
    try {
        const [, slug, epSlug] = id.split(":");
        const json = await fetchWithCache(`${API_BASE}/phim/${slug}`);
        const episodes = json?.episodes || [];
        const streams = [];

        episodes.forEach(server => {
            const found = (server.server_data || []).find(ep => ep.slug === epSlug);
            if (found && found.link_m3u8) {
                streams.push({
                    name: "Donghua 3D",
                    title: `${server.server_name} - Tập ${found.name} (HD/1080p)`,
                    url: found.link_m3u8
                });
            }
        });

        return { streams };
    } catch (err) {
        console.error("Stream Error:", err.message);
        return { streams: [] };
    }
});

const PORT = process.env.PORT || 7000;
serveHTTP(builder.getInterface(), { port: PORT });
