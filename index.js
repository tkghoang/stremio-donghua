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

const PAGE_LIMIT = 100;
const cache = new Map();
const CACHE_TTL = 15 * 1000;

async function fetchWithCache(url, isText = false, bypassCache = false) {
    const now = Date.now();
    const cacheKey = `${isText ? "TXT:" : "JSON:"}${url}`;
    if (!bypassCache && cache.has(cacheKey)) {
        const cached = cache.get(cacheKey);
        if (now - cached.time < CACHE_TTL) return cached.data;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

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
    if (countries.some(c =>
        c.slug === "trung-quoc" ||
        (c.name && c.name.toLowerCase().includes("trung quốc"))
    )) {
        return true;
    }
    const text = `${item.name || ""} ${item.origin_name || ""} ${item.original_name || ""}`.toLowerCase();
    return /[\u4e00-\u9fff]/.test(text);
}

function extractEpisodeNumber(val) {
    if (!val) return NaN;
    const str = String(val)
        .replace(/^tập\s*/i, "")
        .replace(/^tap-\s*/i, "")
        .replace(/^ep(?:isode)?\s*/i, "")
        .trim();
    const match = str.match(/(\d+(?:\.\d+)?)/);
    return match ? parseFloat(match[1]) : NaN;
}

function normalizeEp(val) {
    if (!val) return "";
    const num = extractEpisodeNumber(val);
    if (!Number.isNaN(num)) return String(num);
    return String(val).toLowerCase().replace(/^tap-|^tập\s*/i, "").trim();
}

function cleanEpisodeTitle(name) {
    return String(name || "").replace(/^tập\s*/i, "").trim();
}

function normalizeTitleForMatch(str) {
    return String(str || "")
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d")
        .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
        .trim();
}

function getNguonCMovie(data) {
    return data?.movie || data?.data?.movie || data?.film || null;
}

function getNguonCServers(data) {
    const movie = getNguonCMovie(data);
    return movie?.episodes || data?.episodes || data?.data?.episodes || [];
}

function getStandardServers(data) {
    return data?.episodes || data?.data?.episodes || data?.movie?.episodes || [];
}

function getStandardMovie(data) {
    return data?.movie || data?.data?.item || data?.data?.movie || null;
}

async function findMatchingSlug(sourceKey, titleCandidates) {
    const cleanCandidates = titleCandidates
        .map(t => (t || "").replace(/\([^)]*\)/g, "").trim())
        .filter(Boolean);

    for (const kwRaw of cleanCandidates) {
        try {
            const kw = encodeURIComponent(kwRaw);
            let items = [];
            if (sourceKey === "kkphim") {
                const res = await fetchWithCache(`${SOURCES.kkphim.api}/v1/api/tim-kiem?keyword=${kw}&limit=10`, false, true);
                items = res?.data?.items || [];
            } else if (sourceKey === "ophim") {
                const res = await fetchWithCache(`${SOURCES.ophim.api}/v1/api/tim-kiem?keyword=${kw}&limit=10`, false, true);
                items = res?.data?.items || [];
            } else if (sourceKey === "nguonc") {
                const res = await fetchWithCache(`${SOURCES.nguonc.api}/films/search?keyword=${kw}`, false, true);
                items = res?.items || res?.data?.items || [];
            }

            if (items.length > 0) {
                const targetNorms = cleanCandidates.map(normalizeTitleForMatch).filter(Boolean);
                const exact = items.find(it => {
                    const n1 = normalizeTitleForMatch(it.name);
                    const n2 = normalizeTitleForMatch(it.origin_name || it.original_name);
                    return targetNorms.some(tn =>
                        (n1 && (n1 === tn || n1.includes(tn) || tn.includes(n1))) ||
                        (n2 && (n2 === tn || n2.includes(tn) || tn.includes(n2)))
                    );
                });
                return (exact || items[0])?.slug || null;
            }
        } catch (_) {}
    }
    return null;
}

async function fetchAllMovieDetails(slug, bypassCache = true) {
    const [kkInit, opInit, ncInit] = await Promise.allSettled([
        fetchWithCache(`${SOURCES.kkphim.api}/phim/${slug}`, false, bypassCache),
        fetchWithCache(`${SOURCES.ophim.api}/phim/${slug}`, false, bypassCache),
        fetchWithCache(`${SOURCES.nguonc.api}/film/${slug}`, false, bypassCache)
    ]);

    let kkData = kkInit.status === "fulfilled" && getStandardMovie(kkInit.value) ? kkInit.value : null;
    let opData = opInit.status === "fulfilled" && getStandardMovie(opInit.value) ? opInit.value : null;
    let ncData = ncInit.status === "fulfilled" && getNguonCMovie(ncInit.value) ? ncInit.value : null;

    const baseMovie = getStandardMovie(kkData) || getStandardMovie(opData) || getNguonCMovie(ncData);
    const titleCandidates = baseMovie
        ? [baseMovie.name, baseMovie.origin_name, baseMovie.original_name].filter(Boolean)
        : [slug.replace(/-/g, " ")];

    const fallbackTasks = [];
    if (!kkData && titleCandidates.length > 0) {
        fallbackTasks.push(
            findMatchingSlug("kkphim", titleCandidates).then(foundSlug => {
                if (foundSlug && foundSlug !== slug) {
                    return fetchWithCache(`${SOURCES.kkphim.api}/phim/${foundSlug}`, false, bypassCache)
                        .then(d => { if (getStandardMovie(d)) kkData = d; })
                        .catch(() => {});
                }
            })
        );
    }
    if (!opData && titleCandidates.length > 0) {
        fallbackTasks.push(
            findMatchingSlug("ophim", titleCandidates).then(foundSlug => {
                if (foundSlug && foundSlug !== slug) {
                    return fetchWithCache(`${SOURCES.ophim.api}/phim/${foundSlug}`, false, bypassCache)
                        .then(d => { if (getStandardMovie(d)) opData = d; })
                        .catch(() => {});
                }
            })
        );
    }
    if (!ncData && titleCandidates.length > 0) {
        fallbackTasks.push(
            findMatchingSlug("nguonc", titleCandidates).then(foundSlug => {
                if (foundSlug && foundSlug !== slug) {
                    return fetchWithCache(`${SOURCES.nguonc.api}/film/${foundSlug}`, false, bypassCache)
                        .then(d => { if (getNguonCMovie(d)) ncData = d; })
                        .catch(() => {});
                }
            })
        );
    }

    if (fallbackTasks.length > 0) {
        await Promise.allSettled(fallbackTasks);
    }

    return { kkData, opData, ncData };
}

function extractAllEpisodesFromSource(data, isNguonC = false) {
    if (!data) return [];
    const rawList = [];
    const servers = isNguonC ? getNguonCServers(data) : getStandardServers(data);

    for (const server of servers) {
        const list = server.items || server.server_data || [];
        for (const ep of list) {
            if (ep?.slug || ep?.name) {
                rawList.push({
                    name: ep.name,
                    slug: ep.slug || normalizeEp(ep.name)
                });
            }
        }
    }

    return rawList;
}

function mergeEpisodesFromAllSources(kkData, opData, ncData) {
    const allRaw = [
        ...extractAllEpisodesFromSource(kkData, false),
        ...extractAllEpisodesFromSource(opData, false),
        ...extractAllEpisodesFromSource(ncData, true)
    ];

    const epMap = new Map();

    allRaw.forEach((ep, idx) => {
        const cleanedName = cleanEpisodeTitle(ep.name) || String(ep.slug || idx + 1);
        const epNum = extractEpisodeNumber(cleanedName) ?? extractEpisodeNumber(ep.slug);
        const safeSlug = String(ep.slug || (!Number.isNaN(epNum) ? epNum : cleanedName))
            .replace(/[^a-zA-Z0-9_-]+/g, "-")
            .replace(/^-+|-+$/g, "") || `ep-${idx + 1}`;

        const key = !Number.isNaN(epNum)
            ? `num:${epNum}`
            : `raw:${cleanedName.toLowerCase()}|${safeSlug.toLowerCase()}`;

        if (!epMap.has(key)) {
            epMap.set(key, {
                name: cleanedName,
                slug: safeSlug,
                num: epNum,
                order: idx
            });
        }
    });

    const merged = Array.from(epMap.values());

    merged.sort((a, b) => {
        const aHasNum = !Number.isNaN(a.num);
        const bHasNum = !Number.isNaN(b.num);

        if (aHasNum && bHasNum) {
            if (b.num !== a.num) return b.num - a.num;
            return a.order - b.order;
        }
        if (!aHasNum && bHasNum) return -1;
        if (aHasNum && !bHasNum) return 1;
        return a.order - b.order;
    });

    return merged;
}

async function searchNyaaTorrents(originName, epNum) {
    if (!originName || !epNum || Number.isNaN(parseFloat(epNum))) return [];
    try {
        const cleanTitle = originName.replace(/\([^)]*\)/g, "").trim();
        const paddedEp = String(parseInt(epNum, 10)).padStart(2, "0");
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

            const epRegex = new RegExp(`(?:^|[\\s\\[\\-_E])0*${parseInt(epNum, 10)}(?:v\\d)?(?:[\\s\\]\\-_\\.]|$)`, "i");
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
    version: "3.1.0",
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

// 1. DANH MỤC & TÌM KIẾM
builder.defineCatalogHandler(async ({ id, extra }) => {
    try {
        const skip = parseInt(extra.skip) || 0;
        const page = Math.floor(skip / PAGE_LIMIT) + 1;

        if (extra.search) {
            const kw = encodeURIComponent(extra.search);
            const [kkRes, opRes, ncRes] = await Promise.allSettled([
                fetchWithCache(`${SOURCES.kkphim.api}/v1/api/tim-kiem?keyword=${kw}&limit=60`),
                fetchWithCache(`${SOURCES.ophim.api}/v1/api/tim-kiem?keyword=${kw}&limit=60`),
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

            return { metas: Array.from(mergedMap.values()), cacheMaxAge: 0 };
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
                })),
                cacheMaxAge: 0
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
                })),
                cacheMaxAge: 0
            };
        }

        const [ncRes, opRes, kkRes] = await Promise.allSettled([
            fetchWithCache(`${SOURCES.nguonc.api}/films/danh-sach/hoat-hinh?page=${page}`),
            fetchWithCache(`${SOURCES.ophim.api}/v1/api/danh-sach/hoat-hinh?page=${page}&country=trung-quoc&limit=${PAGE_LIMIT}`),
            fetchWithCache(`${SOURCES.kkphim.api}/v1/api/danh-sach/hoat-hinh?page=${page}&country=trung-quoc&limit=${PAGE_LIMIT}`)
        ]);

        const mergedCatalog = new Map();
        const pushMerged = (items, imgBase, sourceTag, isNguonC = false) => {
            for (const item of items) {
                if (!item?.slug || mergedCatalog.has(item.slug)) continue;
                const isChina = isNguonC ? true : (isChineseDonghua(item) || item.type === "hoathinh");
                if (!isChina) continue;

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
        };

        if (ncRes.status === "fulfilled") pushMerged(ncRes.value?.items || [], "", "NguonC", true);
        if (opRes.status === "fulfilled") pushMerged(opRes.value?.data?.items || [], SOURCES.ophim.img, "OPhim");
        if (kkRes.status === "fulfilled") pushMerged(kkRes.value?.data?.items || [], SOURCES.kkphim.img, "KKPhim");

        return { metas: Array.from(mergedCatalog.values()), cacheMaxAge: 0 };
    } catch (err) {
        console.error("Catalog Error:", err.message);
        return { metas: [] };
    }
});

// 2. CHI TIẾT PHIM
builder.defineMetaHandler(async ({ id }) => {
    try {
        const slug = id.replace("dh3d:", "");
        const { kkData, opData, ncData } = await fetchAllMovieDetails(slug, true);

        const movie = getStandardMovie(kkData) || getStandardMovie(opData) || getNguonCMovie(ncData);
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

        const { kkData: kkVal, opData: opVal, ncData: ncVal } = await fetchAllMovieDetails(slug, true);

        const originName =
            getStandardMovie(kkVal)?.origin_name ||
            getStandardMovie(opVal)?.origin_name ||
            getNguonCMovie(ncVal)?.original_name ||
            "";

        const nyaaStreams = await searchNyaaTorrents(originName, targetEpNum);
        const streams = [...nyaaStreams];

        const matchesEpisode = (ep) => {
            const epNorm = normalizeEp(ep?.name || ep?.slug);
            return ep?.slug === epSlug || (targetEpNum && epNorm === targetEpNum);
        };

        for (const server of getNguonCServers(ncVal)) {
            const found = (server.items || server.server_data || []).find(matchesEpisode);
            const url = found?.m3u8 || found?.link_m3u8;
            if (url) {
                const epLabel = cleanEpisodeTitle(found.name) || targetEpNum;
                streams.push({
                    name: "NguonC Vietsub",
                    title: `🇻🇳 ${server.server_name || "NguonC"} - Tập ${epLabel} (1080p)`,
                    url
                });
            }
        }

        for (const server of getStandardServers(opVal)) {
            const found = (server.server_data || server.items || []).find(matchesEpisode);
            const url = found?.link_m3u8 || found?.m3u8;
            if (url) {
                const epLabel = cleanEpisodeTitle(found.name) || targetEpNum;
                streams.push({
                    name: "OPhim Vietsub",
                    title: `🇻🇳 ${server.server_name || "OPhim"} - Tập ${epLabel} (1080p)`,
                    url
                });
            }
        }

        for (const server of getStandardServers(kkVal)) {
            const found = (server.server_data || server.items || []).find(matchesEpisode);
            const url = found?.link_m3u8 || found?.m3u8;
            if (url) {
                const epLabel = cleanEpisodeTitle(found.name) || targetEpNum;
                streams.push({
                    name: "KKPhim Vietsub",
                    title: `🇻🇳 ${server.server_name || "KKPhim"} - Tập ${epLabel} (1080p)`,
                    url
                });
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
