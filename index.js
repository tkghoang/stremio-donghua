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

async function fetchWithCache(url) {
    const now = Date.now();
    if (cache.has(url)) {
        const cached = cache.get(url);
        if (now - cached.time < CACHE_TTL) return cached.data;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000); // Giới hạn 8s tránh treo nếu 1 nguồn chậm

    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
                "Accept": "application/json"
            }
        });
        clearTimeout(timeout);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        cache.set(url, { time: now, data });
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

// Chuẩn hóa số tập (ví dụ: "Tap 170", "tap-170", "170", "Tập 170 END" -> "170") để khớp giữa 3 nguồn
function normalizeEp(val) {
    if (!val) return "";
    const str = String(val).toLowerCase().replace(/^tap-|^tập\s*/i, "").trim();
    const numMatch = str.match(/^0*(\d+)/);
    return numMatch ? numMatch[1] : str;
}

const manifest = {
    id: "community.donghua3d.vn",
    version: "2.0.0",
    name: "Hoạt Hình 3D Trung Quốc (Multi-Source)",
    description: "Gộp 3 nguồn KKPhim + OPhim + NguonC - Tự động tổng hợp server Vietsub",
    resources: ["catalog", "meta", "stream"],
    types: ["series"],
    idPrefixes: ["dh3d:"],
    catalogs: [
        {
            type: "series",
            id: "donghua-moi-cap-nhat",
            name: "Hoạt Hình 3D (KKPhim + Tổng Hợp)",
            extra: [
                { name: "search", isRequired: false },
                { name: "skip", isRequired: false }
            ]
        },
        {
            type: "series",
            id: "donghua-ophim",
            name: "Hoạt Hình 3D (Nguồn OPhim)",
            extra: [{ name: "skip", isRequired: false }]
        },
        {
            type: "series",
            id: "donghua-nguonc",
            name: "Hoạt Hình 3D (Nguồn NguonC)",
            extra: [{ name: "skip", isRequired: false }]
        }
    ]
};

const builder = new addonBuilder(manifest);

// 1. XỬ LÝ DANH MỤC & TÌM KIẾM GỘP 3 NGUỒN
builder.defineCatalogHandler(async ({ id, extra }) => {
    try {
        const skip = parseInt(extra.skip) || 0;
        const page = Math.floor(skip / PAGE_LIMIT) + 1;

        // Tìm kiếm đồng thời trên cả 3 nguồn và gộp kết quả trùng slug
        if (extra.search) {
            const kw = encodeURIComponent(extra.search);
            const [kkRes, opRes, ncRes] = await Promise.allSettled([
                fetchWithCache(`${SOURCES.kkphim.api}/v1/api/tim-kiem?keyword=${kw}&limit=24`),
                fetchWithCache(`${SOURCES.ophim.api}/v1/api/tim-kiem?keyword=${kw}&limit=24`),
                fetchWithCache(`${SOURCES.nguonc.api}/films/search?keyword=${kw}`)
            ]);

            const mergedMap = new Map();

            const addItems = (items, imgBase, isNguonC = false) => {
                for (const item of items) {
                    if (!item?.slug || mergedMap.has(item.slug)) continue;
                    // Ưu tiên phim Trung Quốc hoặc thể loại hoạt hình
                    const isChina = isNguonC ? true : (isChineseDonghua(item) || item.type === "hoathinh");
                    if (!isChina) continue;

                    mergedMap.set(item.slug, {
                        id: `dh3d:${item.slug}`,
                        type: "series",
                        name: item.name,
                        poster: formatPoster(item.poster_url || item.thumb_url, imgBase),
                        description: `${item.origin_name || item.original_name || ""} - ${item.episode_current || item.current_episode || ""}`
                    });
                }
            };

            if (kkRes.status === "fulfilled") addItems(kkRes.value?.data?.items || [], SOURCES.kkphim.img);
            if (opRes.status === "fulfilled") addItems(opRes.value?.data?.items || [], SOURCES.ophim.img);
            if (ncRes.status === "fulfilled") addItems(ncRes.value?.items || [], "", true);

            return { metas: Array.from(mergedMap.values()) };
        }

        // Duyệt danh mục OPhim
        if (id === "donghua-ophim") {
            const json = await fetchWithCache(`${SOURCES.ophim.api}/v1/api/danh-sach/hoat-hinh?page=${page}&country=trung-quoc&limit=${PAGE_LIMIT}`);
            const items = json?.data?.items || [];
            return {
                metas: items.map(item => ({
                    id: `dh3d:${item.slug}`,
                    type: "series",
                    name: item.name,
                    poster: formatPoster(item.poster_url || item.thumb_url, SOURCES.ophim.img),
                    description: `${item.origin_name || ""} (${item.year || ""}) - ${item.episode_current || ""}`
                }))
            };
        }

        // Duyệt danh mục NguonC
        if (id === "donghua-nguonc") {
            const json = await fetchWithCache(`${SOURCES.nguonc.api}/films/danh-sach/hoat-hinh?page=${page}`);
            const items = json?.items || [];
            return {
                metas: items.map(item => ({
                    id: `dh3d:${item.slug}`,
                    type: "series",
                    name: item.name,
                    poster: formatPoster(item.poster_url || item.thumb_url),
                    description: `${item.original_name || ""} - ${item.current_episode || ""}`
                }))
            };
        }

        // Duyệt danh mục chính: KKPhim (có dự phòng gom trang nếu thiếu)
        const json = await fetchWithCache(`${SOURCES.kkphim.api}/v1/api/danh-sach/hoat-hinh?page=${page}&country=trung-quoc&limit=${PAGE_LIMIT}`);
        let items = json?.data?.items || [];

        if (items.length === 0) {
            const startPage = (page - 1) * 3 + 1;
            const pages = await Promise.all([
                fetchWithCache(`${SOURCES.kkphim.api}/v1/api/danh-sach/hoat-hinh?page=${startPage}&limit=64`),
                fetchWithCache(`${SOURCES.kkphim.api}/v1/api/danh-sach/hoat-hinh?page=${startPage + 1}&limit=64`),
                fetchWithCache(`${SOURCES.kkphim.api}/v1/api/danh-sach/hoat-hinh?page=${startPage + 2}&limit=64`)
            ]);
            items = pages.flatMap(p => p?.data?.items || []).filter(isChineseDonghua);
        }

        return {
            metas: items.map(item => ({
                id: `dh3d:${item.slug}`,
                type: "series",
                name: item.name,
                poster: formatPoster(item.poster_url || item.thumb_url, SOURCES.kkphim.img),
                description: `${item.origin_name || ""} (${item.year || ""}) - ${item.episode_current || ""}`
            }))
        };
    } catch (err) {
        console.error("Catalog Error:", err.message);
        return { metas: [] };
    }
});

// 2. XỬ LÝ THÔNG TIN PHIM & CHỌN DANH SÁCH TẬP ĐẦY ĐỦ NHẤT TỪ 3 NGUỒN
builder.defineMetaHandler(async ({ id }) => {
    try {
        const slug = id.replace("dh3d:", "");
        const [kkRes, opRes, ncRes] = await Promise.allSettled([
            fetchWithCache(`${SOURCES.kkphim.api}/phim/${slug}`),
            fetchWithCache(`${SOURCES.ophim.api}/phim/${slug}`),
            fetchWithCache(`${SOURCES.nguonc.api}/film/${slug}`)
        ]);

        const kkData = kkRes.status === "fulfilled" && kkRes.value?.movie ? kkRes.value : null;
        const opData = opRes.status === "fulfilled" && opRes.value?.movie ? opRes.value : null;
        const ncData = ncRes.status === "fulfilled" && ncRes.value?.movie ? ncRes.value : null;

        const movie = kkData?.movie || opData?.movie || ncData?.movie;
        if (!movie) return { meta: null };

        const imgBase = kkData ? SOURCES.kkphim.img : (opData ? SOURCES.ophim.img : "");

        // Lấy danh sách tập của từng nguồn để chọn bên nào có nhiều tập nhất làm danh sách chuẩn
        const kkEps = kkData?.episodes?.[0]?.server_data || [];
        const opEps = opData?.episodes?.[0]?.server_data || [];
        const ncEps = (ncData?.movie?.episodes?.[0]?.items || []).map(ep => ({
            name: ep.name,
            slug: ep.slug
        }));

        let bestEpisodes = kkEps;
        if (opEps.length > bestEpisodes.length) bestEpisodes = opEps;
        if (ncEps.length > bestEpisodes.length) bestEpisodes = ncEps;

        const videos = bestEpisodes.map((ep, index) => ({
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
                poster: formatPoster(movie.poster_url, imgBase),
                background: formatPoster(movie.thumb_url || movie.poster_url, imgBase),
                description: (movie.content || movie.description || "").replace(/<[^>]*>?/gm, ""),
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

// 3. GỘP LINK PHÁT TỪ CẢ 3 NGUỒN (KKPHIM + OPHIM + NGUONC) KHI BẤM VÀO TẬP
builder.defineStreamHandler(async ({ id }) => {
    try {
        const [, slug, epSlug] = id.split(":");
        const targetEpNum = normalizeEp(epSlug);

        const [kkRes, opRes, ncRes] = await Promise.allSettled([
            fetchWithCache(`${SOURCES.kkphim.api}/phim/${slug}`),
            fetchWithCache(`${SOURCES.ophim.api}/phim/${slug}`),
            fetchWithCache(`${SOURCES.nguonc.api}/film/${slug}`)
        ]);

        const streams = [];

        // 1. Lấy link từ KKPhim
        if (kkRes.status === "fulfilled" && kkRes.value?.episodes) {
            for (const server of kkRes.value.episodes) {
                const found = (server.server_data || []).find(
                    ep => ep.slug === epSlug || normalizeEp(ep.name) === targetEpNum
                );
                if (found?.link_m3u8) {
                    streams.push({
                        name: "KKPhim",
                        title: `${server.server_name} - Tập ${found.name} (HD/1080p)`,
                        url: found.link_m3u8
                    });
                }
            }
        }

        // 2. Lấy link từ OPhim
        if (opRes.status === "fulfilled" && opRes.value?.episodes) {
            for (const server of opRes.value.episodes) {
                const found = (server.server_data || []).find(
                    ep => ep.slug === epSlug || normalizeEp(ep.name) === targetEpNum
                );
                if (found?.link_m3u8) {
                    streams.push({
                        name: "OPhim",
                        title: `${server.server_name} - Tập ${found.name} (HD/1080p)`,
                        url: found.link_m3u8
                    });
                }
            }
        }

        // 3. Lấy link từ NguonC
        if (ncRes.status === "fulfilled" && ncRes.value?.movie?.episodes) {
            for (const server of ncRes.value.movie.episodes) {
                const found = (server.items || []).find(
                    ep => ep.slug === epSlug || normalizeEp(ep.name) === targetEpNum
                );
                if (found?.m3u8) {
                    streams.push({
                        name: "NguonC",
                        title: `${server.server_name} - Tập ${found.name} (HD/1080p)`,
                        url: found.m3u8
                    });
                }
            }
        }

        return { streams };
    } catch (err) {
        console.error("Stream Error:", err.message);
        return { streams: [] };
    }
});

const PORT = process.env.PORT || 7000;
serveHTTP(builder.getInterface(), { port: PORT });
