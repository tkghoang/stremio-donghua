const { addonBuilder, serveHTTP } = require("stremio-addon-sdk");

const API_BASE = "https://phimapi.com";
const IMG_BASE = "https://phimimg.com/";

// Cache tạm trong RAM 10 phút để chuyển tập nhanh, tránh gọi API liên tục
const cache = new Map();
const CACHE_TTL = 10 * 60 * 1000;

async function fetchWithCache(url) {
    const now = Date.now();
    if (cache.has(url)) {
        const cached = cache.get(url);
        if (now - cached.time < CACHE_TTL) return cached.data;
    }
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    cache.set(url, { time: now, data });
    return data;
}

function formatPoster(url) {
    if (!url) return "";
    return url.startsWith("http") ? url : `${IMG_BASE}${url}`;
}

// 1. Khai báo thông tin Add-on
const manifest = {
    id: "community.donghua3d.vn",
    version: "1.0.0",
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

// 2. Xử lý danh sách phim & Tìm kiếm
builder.defineCatalogHandler(async ({ id, extra }) => {
    try {
        const skip = parseInt(extra.skip) || 0;
        const page = Math.floor(skip / 24) + 1;
        let url = "";

        if (extra.search) {
            url = `${API_BASE}/v1/api/tim-kiem?keyword=${encodeURIComponent(extra.search)}&limit=24`;
        } else {
            url = `${API_BASE}/v1/api/danh-sach/hoat-hinh?page=${page}&country=trung-quoc&limit=24&sort_field=modified.time`;
        }

        const json = await fetchWithCache(url);
        const items = json?.data?.items || [];

        const metas = items
            .filter(item => {
                // Nếu đang tìm kiếm thì ưu tiên lọc phim Trung Quốc hoặc hoạt hình
                if (!extra.search) return true;
                const countries = item.country || [];
                return countries.some(c => c.slug === "trung-quoc") || item.type === "hoathinh";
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

// 3. Xử lý thông tin chi tiết phim & Danh sách tập
builder.defineMetaHandler(async ({ id }) => {
    try {
        const slug = id.replace("dh3d:", "");
        const json = await fetchWithCache(`${API_BASE}/phim/${slug}`);
        const movie = json?.movie;
        const episodes = json?.episodes || [];

        if (!movie) return { meta: null };

        // Lấy danh sách tập từ server đầu tiên làm chuẩn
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

// 4. Xử lý lấy link phát (.m3u8) khi bấm vào tập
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
