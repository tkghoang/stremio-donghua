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

const PAGE_LIMIT = 60;
const cache = new Map();
const CACHE_TTL = 15 * 1000;

async function fetchJsonOrText(url, isText = false, bypassCache = false) {
    const now = Date.now();
    const key = `${isText ? "TXT:" : "JSON:"}${url}`;
    if (!bypassCache && cache.has(key)) {
        const hit = cache.get(key);
        if (now - hit.time < CACHE_TTL) return hit.data;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);

    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
                "Accept": isText ? "application/rss+xml, text/xml, */*" : "application/json"
            }
        });
        clearTimeout(timer);
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        const data = isText ? await res.text() : await res.json();
        cache.set(key, { time: now, data });
        return data;
    } catch (err) {
        clearTimeout(timer);
        throw err;
    }
}

function formatPoster(url, imgBase = "") {
    if (!url) return "";
    if (url.startsWith("http")) return url;
    return `${imgBase}${url.replace(/^\/+/, "")}`;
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

function isChineseDonghua(item) {
    if (!item || typeof item !== "object") return false;
    const countries = Array.isArray(item.country) ? item.country : [];
    if (countries.some(c =>
        c?.slug === "trung-quoc" ||
        (typeof c?.name === "string" && c.name.toLowerCase().includes("trung quốc"))
    )) {
        return true;
    }
    const text = `${item.name || ""} ${item.origin_name || ""} ${item.original_name || ""}`.toLowerCase();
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

function normalizeEpKey(val) {
    const num = extractEpisodeNumber(val);
    if (!Number.isNaN(num)) return `num:${num}`;
    const cleaned = String(val || "")
        .toLowerCase()
        .replace(/^tập\s*|^tap-\s*/i, "")
        .trim();
    return cleaned ? `txt:${cleaned}` : "";
}

function normalizeTitle(str) {
    return String(str || "")
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d")
        .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
        .trim();
}

function getMovieObj(data) {
    if (!data || typeof data !== "object") return null;
    if (data.status && data.status !== "success" && !data.movie && !data.data) return null;
    return data.movie || data.data?.item || data.data?.movie || data.film || null;
}

function getServersList(data) {
    if (!data || typeof data !== "object") return [];
    const movie = getMovieObj(data);
    const raw = movie?.episodes || data.episodes || data.data?.episodes || [];
    return Array.isArray(raw) ? raw : [];
}

function extractRawEpisodes(data) {
    const servers = getServersList(data);
    const out = [];
    for (const srv of servers) {
        const items = srv?.items || srv?.server_data || [];
        if (!Array.isArray(items)) continue;
        for (const ep of items) {
            if (!ep || typeof ep !== "object") continue;
            const streamUrl = ep.m3u8 || ep.link_m3u8 || ep.url || ep.link_embed || ep.embed || "";
            if (ep.name || ep.slug || streamUrl) {
                out.push({
                    name: ep.name || ep.slug || "",
                    slug: ep.slug || "",
                    streamUrl
                });
            }
        }
    }
    return out;
}

function getHighestEpisodeNum(data) {
    const eps = extractRawEpisodes(data);
    let maxNum = -1;
    for (const ep of eps) {
        const n = extractEpisodeNumber(ep.name) ?? extractEpisodeNumber(ep.slug);
        if (!Number.isNaN(n) && n > maxNum) maxNum = n;
    }
    return maxNum;
}

async function searchSourceSlug(sourceKey, candidates) {
    const cleanList = candidates
        .map(c => String(c || "").replace(/\([^)]*\)/g, "").trim())
        .filter(Boolean);

    for (const kwRaw of cleanList) {
        try {
            const kw = encodeURIComponent(kwRaw);
            let items = [];
            if (sourceKey === "kkphim") {
                const res = await fetchJsonOrText(`${SOURCES.kkphim.api}/v1/api/tim-kiem?keyword=${kw}&limit=15`, false, true);
                items = res?.data?.items || [];
            } else if (sourceKey === "ophim") {
                const res = await fetchJsonOrText(`${SOURCES.ophim.api}/v1/api/tim-kiem?keyword=${kw}&limit=15`, false, true);
                items = res?.data?.items || [];
            } else if (sourceKey === "nguonc") {
                const res = await fetchJsonOrText(`${SOURCES.nguonc.api}/films/search?keyword=${kw}`, false, true);
                items = res?.items || res?.data?.items || [];
            }

            if (Array.isArray(items) && items.length > 0) {
                const targetNorms = cleanList.map(normalizeTitle).filter(Boolean);
                const matched = items.find(it => {
                    const n1 = normalizeTitle(it?.name);
                    const n2 = normalizeTitle(it?.origin_name || it?.original_name);
                    return targetNorms.some(tn =>
                        (n1 && (n1 === tn || n1.includes(tn) || tn.includes(n1))) ||
                        (n2 && (n2 === tn || n2.includes(tn) || tn.includes(n2)))
                    );
                });
                const chosen = matched || items[0];
                if (chosen?.slug) return chosen.slug;
            }
        } catch (_) {}
    }
    return null;
}

async function loadAllSourcesForSlug(slug) {
    const [kkDirect, opDirect, ncDirect] = await Promise.allSettled([
        fetchJsonOrText(`${SOURCES.kkphim.api}/phim/${slug}`, false, true),
        fetchJsonOrText(`${SOURCES.ophim.api}/phim/${slug}`, false, true),
        fetchJsonOrText(`${SOURCES.nguonc.api}/film/${slug}`, false, true)
    ]);

    let kkData = kkDirect.status === "fulfilled" && getMovieObj(kkDirect.value) ? kkDirect.value : null;
    let opData = opDirect.status === "fulfilled" && getMovieObj(opDirect.value) ? opDirect.value : null;
    let ncData = ncDirect.status === "fulfilled" && getMovieObj(ncDirect.value) ? ncDirect.value : null;

    const baseMovie = getMovieObj(kkData) || getMovieObj(opData) || getMovieObj(ncData);
    const candidates = baseMovie
        ? [baseMovie.name, baseMovie.origin_name, baseMovie.original_name].filter(Boolean)
        : [slug.replace(/-/g, " ")];

    // Luôn thử dò slug ở nguồn nào chưa có dữ liệu hoặc có số tập thấp hơn rõ rệt
    const maxCurrent = Math.max(
        getHighestEpisodeNum(kkData),
        getHighestEpisodeNum(opData),
        getHighestEpisodeNum(ncData)
    );

    const extraChecks = [];

    if (!kkData || (maxCurrent > 0 && getHighestEpisodeNum(kkData) < maxCurrent)) {
        extraChecks.push(
            searchSourceSlug("kkphim", candidates).then(async found => {
                if (found && found !== slug) {
                    const alt = await fetchJsonOrText(`${SOURCES.kkphim.api}/phim/${found}`, false, true).catch(() => null);
                    if (getMovieObj(alt) && getHighestEpisodeNum(alt) >= getHighestEpisodeNum(kkData)) {
                        kkData = alt;
                    }
                }
            })
        );
    }

    if (!opData || (maxCurrent > 0 && getHighestEpisodeNum(opData) < maxCurrent)) {
        extraChecks.push(
            searchSourceSlug("ophim", candidates).then(async found => {
                if (found && found !== slug) {
                    const alt = await fetchJsonOrText(`${SOURCES.ophim.api}/phim/${found}`, false, true).catch(() => null);
                    if (getMovieObj(alt) && getHighestEpisodeNum(alt) >= getHighestEpisodeNum(opData)) {
                        opData = alt;
                    }
                }
            })
        );
    }

    if (!ncData || (maxCurrent > 0 && getHighestEpisodeNum(ncData) < maxCurrent)) {
        extraChecks.push(
            searchSourceSlug("nguonc", candidates).then(async found => {
                if (found && found !== slug) {
                    const alt = await fetchJsonOrText(`${SOURCES.nguonc.api}/film/${found}`, false, true).catch(() => null);
                    if (getMovieObj(alt) && getHighestEpisodeNum(alt) >= getHighestEpisodeNum(ncData)) {
                        ncData = alt;
                    }
                }
            })
        );
    }

    if (extraChecks.length > 0) {
        await Promise.allSettled(extraChecks);
    }

    return { kkData, opData, ncData };
}

function mergeEpisodesDescending(kkData, opData, ncData) {
    // Đưa nguồn có tập cao nhất lên trước khi gộp để ưu tiên tên/slug chuẩn nhất
    const sources = [
        { key: "kk", data: kkData, max: getHighestEpisodeNum(kkData) },
        { key: "op", data: opData, max: getHighestEpisodeNum(opData) },
        { key: "nc", data: ncData, max: getHighestEpisodeNum(ncData) }
    ].sort((a, b) => b.max - a.max);

    const combined = [];
    for (const s of sources) {
        combined.push(...extractRawEpisodes(s.data));
    }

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

    // Sắp xếp giảm dần để tập mới nhất / số tập lớn nhất nằm trên cùng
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

        const xml = await fetchJsonOrText(rssUrl, true, false);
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
    version: "3.2.0",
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

// 1. DANH MỤC & TÌM KIẾM (BẮT LỖI RIÊNG TỪNG NGUỒN ĐỂ TRÁNH HTTP 400 LÀM VỠ DANH MỤC)
builder.defineCatalogHandler(async ({ id, extra }) => {
    try {
        const skip = parseInt(extra?.skip, 10) || 0;
        const page = Math.floor(skip / PAGE_LIMIT) + 1;

        const safeFetch = async (url, bypass = false) => {
            try {
                return await fetchJsonOrText(url, false, bypass);
            } catch (_) {
                return null;
            }
        };

        if (extra?.search) {
            const kw = encodeURIComponent(extra.search);
            const [kkJson, opJson, ncJson] = await Promise.all([
                safeFetch(`${SOURCES.kkphim.api}/v1/api/tim-kiem?keyword=${kw}&limit=60`, true),
                safeFetch(`${SOURCES.ophim.api}/v1/api/tim-kiem?keyword=${kw}&limit=60`, true),
                safeFetch(`${SOURCES.nguonc.api}/films/search?keyword=${kw}`, true)
            ]);

            const mergedMap = new Map();
            const collect = (items, imgBase, tag, forceChina = false) => {
                if (!Array.isArray(items)) return;
                for (const item of items) {
                    if (!item?.slug || mergedMap.has(item.slug)) continue;
                    const ok = forceChina || isChineseDonghua(item) || item.type === "hoathinh";
                    if (!ok) continue;

                    const epText = item.episode_current || item.current_episode || "";
                    const origText = item.origin_name || item.original_name || "";
                    mergedMap.set(item.slug, {
                        id: `dh3d:${item.slug}`,
                        type: "series",
                        name: item.name,
                        poster: formatPoster(item.poster_url || item.thumb_url, imgBase),
                        description: `[${tag}] ${origText}${epText ? ` - ${epText}` : ""}`
                    });
                }
            };

            collect(ncJson?.items || ncJson?.data?.items || [], "", "NguonC", true);
            collect(opJson?.data?.items || [], SOURCES.ophim.img, "OPhim", false);
            collect(kkJson?.data?.items || [], SOURCES.kkphim.img, "KKPhim", false);

            return { metas: Array.from(mergedMap.values()), cacheMaxAge: 0 };
        }

        if (id === "donghua-ophim") {
            const opJson =
                (await safeFetch(`${SOURCES.ophim.api}/v1/api/danh-sach/hoat-hinh?page=${page}&country=trung-quoc&limit=${PAGE_LIMIT}`)) ||
                (await safeFetch(`${SOURCES.ophim.api}/v1/api/danh-sach/hoat-hinh?page=${page}`));
            const items = Array.isArray(opJson?.data?.items) ? opJson.data.items : [];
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
            const ncJson = await safeFetch(`${SOURCES.nguonc.api}/films/danh-sach/hoat-hinh?page=${page}`);
            const items = Array.isArray(ncJson?.items) ? ncJson.items : [];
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

        const [ncJson, opJson, kkJson] = await Promise.all([
            safeFetch(`${SOURCES.nguonc.api}/films/danh-sach/hoat-hinh?page=${page}`),
            safeFetch(`${SOURCES.ophim.api}/v1/api/danh-sach/hoat-hinh?page=${page}&country=trung-quoc&limit=${PAGE_LIMIT}`),
            safeFetch(`${SOURCES.kkphim.api}/v1/api/danh-sach/hoat-hinh?page=${page}&country=trung-quoc&limit=${PAGE_LIMIT}`)
        ]);

        const mergedCatalog = new Map();
        const pushList = (items, imgBase, tag, forceChina = false) => {
            if (!Array.isArray(items)) return;
            for (const item of items) {
                if (!item?.slug || mergedCatalog.has(item.slug)) continue;
                const ok = forceChina || isChineseDonghua(item) || item.type === "hoathinh";
                if (!ok) continue;

                const epText = item.episode_current || item.current_episode || "";
                const origText = item.origin_name || item.original_name || "";
                mergedCatalog.set(item.slug, {
                    id: `dh3d:${item.slug}`,
                    type: "series",
                    name: item.name,
                    poster: formatPoster(item.poster_url || item.thumb_url, imgBase),
                    description: `[${tag}] ${origText}${epText ? ` - ${epText}` : ""}`
                });
            }
        };

        pushList(ncJson?.items || [], "", "NguonC", true);
        pushList(opJson?.data?.items || [], SOURCES.ophim.img, "OPhim", false);
        pushList(kkJson?.data?.items || [], SOURCES.kkphim.img, "KKPhim", false);

        return { metas: Array.from(mergedCatalog.values()), cacheMaxAge: 0 };
    } catch (err) {
        console.error("Catalog Error:", err.message);
        return { metas: [], cacheMaxAge: 0 };
    }
});

// 2. CHI TIẾT PHIM: GỘP TẬP ĐA NGUỒN, TỰ DÒ SLUG, ĐƯA TẬP MỚI NHẤT LÊN ĐẦU
builder.defineMetaHandler(async ({ id }) => {
    try {
        const slug = String(id || "").replace(/^dh3d:/, "");
        const { kkData, opData, ncData } = await loadAllSourcesForSlug(slug);

        const movie = getMovieObj(kkData) || getMovieObj(opData) || getMovieObj(ncData);
        if (!movie) return { meta: null, cacheMaxAge: 0 };

        const imgBase = kkData ? SOURCES.kkphim.img : (opData ? SOURCES.ophim.img : "");
        const mergedEpisodes = mergeEpisodesDescending(kkData, opData, ncData);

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
                poster: formatPoster(movie.poster_url || movie.thumb_url, imgBase),
                background: formatPoster(movie.thumb_url || movie.poster_url, imgBase),
                description: String(movie.content || movie.description || "").replace(/<[^>]*>?/gm, ""),
                releaseInfo: `${movie.year || ""}`,
                genres: extractGenres(movie.category),
                videos
            },
            cacheMaxAge: 0
        };
    } catch (err) {
        console.error("Meta Error:", err.message);
        return { meta: null, cacheMaxAge: 0 };
    }
});

// 3. GỘP STREAM: NYAA TORRENT (4K/1080p) -> NGUONC -> OPHIM -> KKPHIM
builder.defineStreamHandler(async ({ id }) => {
    try {
        const parts = String(id || "").split(":");
        const slug = parts[1] || "";
        const epSlug = parts.slice(2).join(":");

        const { kkData, opData, ncData } = await loadAllSourcesForSlug(slug);
        const mergedList = mergeEpisodesDescending(kkData, opData, ncData);

        const matchedMetaEp = mergedList.find(e => e.slug === epSlug);
        const targetNum = matchedMetaEp && !Number.isNaN(matchedMetaEp.num)
            ? matchedMetaEp.num
            : extractEpisodeNumber(epSlug);

        const originName =
            getMovieObj(kkData)?.origin_name ||
            getMovieObj(opData)?.origin_name ||
            getMovieObj(ncData)?.original_name ||
            "";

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

        const pushSourceStreams = (data, labelPrefix, icon) => {
            for (const srv of getServersList(data)) {
                const list = srv?.items || srv?.server_data || [];
                if (!Array.isArray(list)) continue;
                const found = list.find(isEpMatch);
                const streamUrl = found?.m3u8 || found?.link_m3u8 || found?.url;
                if (streamUrl) {
                    const epText = cleanEpisodeTitle(found.name) || (!Number.isNaN(targetNum) ? targetNum : epSlug);
                    streams.push({
                        name: labelPrefix,
                        title: `${icon} ${srv.server_name || labelPrefix} - Tập ${epText}`,
                        url: streamUrl
                    });
                }
            }
        };

        pushSourceStreams(ncData, "NguonC Vietsub", "🇻🇳");
        pushSourceStreams(opData, "OPhim Vietsub", "🇻🇳");
        pushSourceStreams(kkData, "KKPhim Vietsub", "🇻🇳");

        return { streams, cacheMaxAge: 0 };
    } catch (err) {
        console.error("Stream Error:", err.message);
        return { streams: [], cacheMaxAge: 0 };
    }
});

const PORT = process.env.PORT || 7000;
serveHTTP(builder.getInterface(), { port: PORT });
