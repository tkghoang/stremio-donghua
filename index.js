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

    merged.sort((a, b) => {
        if (!Number.isNaN(a.num) && !Number.isNaN(b.num)) {
            if (a.num !== b.num) return b.num - a.num;
        }
        return String(b.name).localeCompare(String(a.name), undefined, { numeric: true });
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
    id: "community.donghua3d.vn",
    version: "3.0.5",
    name: "Hoạt Hình 3D Trung Quốc (4K Torrent + Vietsub)",
    description: "Gộp Nyaa.si (4K/1080p gốc) + NguonC + OPhim + KKPhim",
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

// 1. DANH MỤC & TÌM KIẾM (GỘP CHUNG NGUONC + OPHIM + KKPHIM VÀO DANH MỤC ĐẦU)
builder.defineCatalogHandler(async ({ id, extra }) => {
    try {
        const skip = parseInt(extra.skip) || 0;
        const page = Math.floor(skip / PAGE_LIMIT) + 1;

        if (extra.search) {
            const kw = encodeURIComponent(extra.search);
            const [kkRes, opRes, ncRes] = await Promise.allSettled([
                fetchWithCache(`${SOURCES.kkphim.api}/v1/api/tim-kiem?keyword=${kw}&limit=24`),
                fetchWithCache(`${SOURCES.ophim.api}/v1/api/tim-kiem?keyword=${kw}&limit=24`),
                fetchWithCache(`${SOURCES.nguonc.api}/films/search?keyword=${kw}`)
            ]);

            const mergedMap = new Map();
            const addItems = (items, imgBase, sourceTag, isNguonC = false) => {
                for (const item of items) {
                    if (!item?.slug || mergedMap.has(item.slug)) continue;
                    const isChina = isNguonC ? true : (isChineseDonghua(item) || item.type === "hoathinh");
                    if (!isChina) continue;

                    const epText = item.episode_current || item.current_episode || "";
                    const origText = item.origin_name || item.original_name || "";
                    mergedMap.set(item.slug, {
                        id: `dh3d:${item.slug}`,
                        type: "series",
                        name: item.name,
                        poster: formatPoster(item.poster_url || item.thumb_url, imgBase),
                        description: `[${sourceTag}] ${origText}${epText ? ` - ${epText}` : ""}`
                    });
                }
            };

            if (ncRes.status === "fulfilled") addItems(ncRes.value?.items || [], "", "NguonC", true);
            if (opRes.status === "fulfilled") addItems(opRes.value?.data?.items || [], SOURCES.ophim.img, "OPhim");
            if (kkRes.status === "fulfilled") addItems(kkRes.value?.data?.items || [], SOURCES.kkphim.img, "KKPhim");

            return { metas: Array.from(mergedMap.values()) };
        }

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

        // Catalog chính "donghua-moi-cap-nhat": gộp NguonC + OPhim + KKPhim để có đầy đủ phim từ cả 3 nguồn
        const perSourceLimit = Math.max(12, Math.ceil(PAGE_LIMIT / 3));
        const [ncRes, opRes, kkRes] = await Promise.allSettled([
            fetchWithCache(`${SOURCES.nguonc.api}/films/danh-sach/hoat-hinh?page=${page}`),
            fetchWithCache(`${SOURCES.ophim.api}/v1/api/danh-sach/hoat-hinh?page=${page}&country=trung-quoc&limit=${perSourceLimit}`),
            fetchWithCache(`${SOURCES.kkphim.api}/v1/api/danh-sach/hoat-hinh?page=${page}&country=trung-quoc&limit=${perSourceLimit}`)
        ]);

        const mergedCatalog = new Map();
        const pushMerged = (items, imgBase, sourceTag, isNguonC = false) => {
            let count = 0;
            for (const item of items) {
                if (!item?.slug) continue;
                const isChina = isNguonC ? true : (isChineseDonghua(item) || item.type === "hoathinh");
                if (!isChina) continue;

                if (!mergedCatalog.has(item.slug)) {
                    const epText = item.episode_current || item.current_episode || "";
                    const origText = item.origin_name || item.original_name || "";
                    mergedCatalog.set(item.slug, {
                        id: `dh3d:${item.slug}`,
                        type: "series",
                        name: item.name,
                        poster: formatPoster(item.poster_url || item.thumb_url, imgBase),
                        description: `[${sourceTag}] ${origText}${epText ? ` - ${epText}` : ""}`
                    });
                }
                count++;
                if (!isNguonC && count >= perSourceLimit) break;
            }
        };

        if (ncRes.status === "fulfilled") pushMerged((ncRes.value?.items || []).slice(0, perSourceLimit), "", "NguonC", true);
        if (opRes.status === "fulfilled") pushMerged(opRes.value?.data?.items || [], SOURCES.ophim.img, "OPhim");
        if (kkRes.status === "fulfilled") pushMerged(kkRes.value?.data?.items || [], SOURCES.kkphim.img, "KKPhim");

        return { metas: Array.from(mergedCatalog.values()) };
    } catch (err) {
        console.error("Catalog Error:", err.message);
        return { metas: [] };
    }
});

// 2. CHI TIẾT PHIM: GỘP TẬP TỪ CẢ 3 NGUỒN & TẬP MỚI NHẤT NẰM TRÊN ĐẦU (episode: 1)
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

        const mergedEpisodes = mergeEpisodesFromAllSources(kkData, opData, ncData);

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
                poster: formatPoster(movie.poster_url, imgBase),
                background: formatPoster(movie.thumb_url || movie.poster_url, imgBase),
                description: (movie.content || movie.description || "").replace(/<[^>]*>?/gm, ""),
                releaseInfo: `${movie.year || ""}`,
                genres: (movie.category || []).map(c => c.name),
                videos
            },
            cacheMaxAge: 0
        };
    } catch (err) {
        console.error("Meta Error:", err.message);
        return { meta: null };
    }
});

// 3. GỘP STREAM: NYAA TORRENT (4K/1080p) -> NGUONC -> OPHIM -> KKPHIM
builder.defineStreamHandler(async ({ id }) => {
    try {
        const [, slug, epSlug] = id.split(":");
        const targetEpNum = normalizeEp(epSlug);

        const [kkRes, opRes, ncRes] = await Promise.allSettled([
            fetchWithCache(`${SOURCES.kkphim.api}/phim/${slug}`),
            fetchWithCache(`${SOURCES.ophim.api}/phim/${slug}`),
            fetchWithCache(`${SOURCES.nguonc.api}/film/${slug}`)
        ]);

        const kkVal = kkRes.status === "fulfilled" ? kkRes.value : null;
        const opVal = opRes.status === "fulfilled" ? opRes.value : null;
        const ncVal = ncRes.status === "fulfilled" ? ncRes.value : null;

        const originName =
            kkVal?.movie?.origin_name ||
            opVal?.movie?.origin_name ||
            ncVal?.movie?.original_name ||
            "";

        const nyaaStreams = await searchNyaaTorrents(originName, targetEpNum);
        const streams = [...nyaaStreams];

        if (ncVal?.movie?.episodes) {
            for (const server of ncVal.movie.episodes) {
                const found = (server.items || []).find(
                    ep => ep.slug === epSlug || normalizeEp(ep.name) === targetEpNum
                );
                if (found?.m3u8) {
                    const epLabel = cleanEpisodeTitle(found.name) || targetEpNum;
                    streams.push({
                        name: "NguonC Vietsub",
                        title: `🇻🇳 ${server.server_name} - Tập ${epLabel} (1080p)`,
                        url: found.m3u8
                    });
                }
            }
        }

        if (opVal?.episodes) {
            for (const server of opVal.episodes) {
                const found = (server.server_data || []).find(
                    ep => ep.slug === epSlug || normalizeEp(ep.name) === targetEpNum
                );
                if (found?.link_m3u8) {
                    const epLabel = cleanEpisodeTitle(found.name) || targetEpNum;
                    streams.push({
                        name: "OPhim Vietsub",
                        title: `🇻🇳 ${server.server_name} - Tập ${epLabel} (1080p)`,
                        url: found.link_m3u8
                    });
                }
            }
        }

        if (kkVal?.episodes) {
            for (const server of kkVal.episodes) {
                const found = (server.server_data || []).find(
                    ep => ep.slug === epSlug || normalizeEp(ep.name) === targetEpNum
                );
                if (found?.link_m3u8) {
                    const epLabel = cleanEpisodeTitle(found.name) || targetEpNum;
                    streams.push({
                        name: "KKPhim Vietsub",
                        title: `🇻🇳 ${server.server_name} - Tập ${epLabel} (1080p)`,
                        url: found.link_m3u8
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
