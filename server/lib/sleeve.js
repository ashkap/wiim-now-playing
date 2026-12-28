// ===========================================================================
// sleeve.js

/**
 * Sleeve artwork module.
 * Finds scans of the printed package for the album that is playing - the back
 * cover first, then the tray card, booklet and liner notes - so Sleeve mode can
 * show the record as an object rather than just its front cover. Photographs of
 * the disc itself are deliberately left out; this panel is for the paper.
 *
 * Resolution goes MusicBrainz (which release is this?) then Cover Art Archive
 * (what has been scanned for it?). The device itself only ever gives us a
 * front cover, so there is no shortcut around the lookup.
 * @module
 */

const https = require("https");
const sleeveCache = require("./sleeveCache.js");
const log = require("debug")("lib:sleeve");

const MB_HOST = "https://musicbrainz.org/ws/2/";
const CAA_HOST = "https://coverartarchive.org/";

// MusicBrainz requires a User-Agent that identifies the application.
const USER_AGENT = "wiim-now-playing/1.9.11 ( https://github.com/cvdlinden/wiim-now-playing )";

// MusicBrainz asks for no more than one request per second and starts handing
// back "server is busy" bodies well before that if you burst.
const MB_MIN_INTERVAL_MS = 1200;
const MB_RETRIES = 3;
const MB_BACKOFF_MS = 3000;

// The archive's JSON is served from the same address as MusicBrainz, so its
// requests go through the same queue and spacing. A failed one is retried a
// couple of times; archive.org is slow and occasionally drops a request.
const CAA_RETRIES = 2;
const CAA_BACKOFF_MS = 2000;

// A screen asks again for about ten minutes and then gives up. MusicBrainz can
// stay too busy to answer for far longer than that, so an album whose lookup
// failed is also tried again here, less and less often, whether or not it is
// still playing. The answer is cached, ready for the next time it is.
const RETRY_MINUTES = [15, 30, 60, 120, 240, 480];
const RETRY_GAP_MS = 60 * 1000; // at least this long between two of these
const MAX_WAITING = 50;         // albums; the longest-waiting is dropped first

// The archive redirects its JSON and its images on to archive.org.
const MAX_REDIRECTS = 4;

// How far to look before giving up. Each step is a network round trip, so
// these caps are what keep a miss from taking a minute.
const MAX_SEARCH_RELEASES = 3;  // candidates from the initial title search
const MAX_SIBLING_RELEASES = 14; // other pressings checked, across all groups
const MAX_GROUPS = 3;           // distinct release groups among the search hits
const MAX_PANELS = 12;          // images handed to the client to cycle through
// How many of each type are worth cycling through. A record has one back
// cover and one tray card, so extras are duplicate scans of the same thing;
// booklets, digipak panels and inner sleeves are genuinely different pages.
const MAX_PER_TYPE = { Back: 1, Tray: 1, Poster: 1, Booklet: 3, Panel: 3, Liner: 3 };
const MAX_PER_TYPE_DEFAULT = 1;

// Bump when the curation rules change: entries cached under the old rules
// would otherwise keep serving images the new rules exclude. Widening the
// search is not a reason to bump it - that changes which albums are found,
// not what is shown for one already found, so the successful entries stay
// valid and only the misses are worth discarding.
const CACHE_FORMAT = 2;

// Bump when a fix means earlier misses can no longer be trusted; those are
// looked up again the next time they play.
//   2 - misses before this could not tell "nothing scanned" from "the
//       request failed", so albums with full packages were cached as empty.
//   3 - misses before this never tried finding the album through the track
//       playing, so albums credited to someone other than the track's artist
//       (a Wham! album reported under George Michael) were never found.
const MISS_VERSION = 3;

// The printed parts of the package, in the order they are worth looking at.
// An allow-list rather than a list of things to drop: the archive has types
// this was never written against, and the cost of letting an unknown one
// through is a photograph of a disc appearing in a panel meant for the paper.
//
// Left out on purpose: Front (that is the other panel), Medium (the disc or
// record itself), Spine, Obi, Sticker, Top and Bottom (strips that would be
// stretched across half a screen as a sliver), Matrix/Runout and Raw/Unedited
// (collector documentation, not artwork), and Other and untyped scans, which
// give no clue what they are. Across 300 albums, allowing Other added no
// albums at all - everything that has one also has proper printed artwork.
const TYPE_ALLOW = ["Back", "Tray", "Booklet", "Liner", "Panel", "Poster"];

/**
 * Promise-friendly delay.
 * @param {number} ms
 * @returns {Promise<undefined>}
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fetch and parse JSON over https, forcing IPv4.
 * Matches the album art proxy: these hosts advertise IPv6, and on a network
 * with no working IPv6 route the request fails rather than falling back.
 *
 * Follows redirects, because the Cover Art Archive does not serve its own
 * JSON - every request is a 307 on to archive.org.
 * @param {string} url
 * @param {number} timeoutMs
 * @param {number} hops - Redirects already followed.
 * @param {Array<string>|null} failures - If given, why a request failed is
 *     added to it, so a lookup can report what went wrong.
 * @returns {Promise<object|null>} Parsed body, { notFound: true } for a 404,
 *     or null when the request failed.
 */
const fetchJson = (url, timeoutMs = 15000, hops = 0, failures = null) => {
    let reported = false;
    const fail = (reason) => {
        // Giving up on a slow request also raises an error on it; only the
        // first reason is the real one.
        if (failures && !reported) {
            failures.push(reason);
        }
        reported = true;
        return null;
    };
    return new Promise((resolve) => {
        const options = {
            family: 4,
            headers: {
                "User-Agent": USER_AGENT,
                "Accept": "application/json"
            }
        };

        const request = https.get(url, options, (resp) => {
            // Cover Art Archive answers 404 for a release it holds nothing for,
            // which is an answer rather than a failure.
            if (resp.statusCode === 404) {
                resp.resume();
                resolve({ notFound: true });
                return;
            }

            if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
                resp.resume();
                if (hops >= MAX_REDIRECTS) {
                    resolve(fail("too many redirects"));
                    return;
                }
                // Upgrade rather than follow in the clear: the archive answers
                // on https, and these hops are otherwise plain http.
                const next = new URL(resp.headers.location, url);
                if (next.protocol === "http:") {
                    next.protocol = "https:";
                }
                resolve(fetchJson(next.href, timeoutMs, hops + 1, failures));
                return;
            }

            if (resp.statusCode < 200 || resp.statusCode >= 300) {
                resp.resume();
                // MusicBrainz names the limit that refused the request. "global"
                // is its documented limit across all users, so not this server
                // asking too often; "search" has been seen too but is not
                // documented.
                const zone = resp.headers["x-ratelimit-zone"];
                resolve(fail("HTTP " + resp.statusCode + (zone ? " " + zone + " limit" : "")));
                return;
            }

            let body = "";
            resp.setEncoding("utf8");
            resp.on("data", (chunk) => { body += chunk; });
            resp.on("end", () => {
                try {
                    resolve(JSON.parse(body));
                } catch (err) {
                    resolve(fail("unreadable response"));
                }
            });
        });

        request.setTimeout(timeoutMs, () => {
            request.destroy();
            resolve(fail("timed out"));
        });
        request.on("error", (err) => resolve(fail(err.code || err.message || "network error")));
    });
};

// MusicBrainz and archive requests are serialised through this chain so the
// whole server makes at most one per MB_MIN_INTERVAL_MS, no matter how many
// screens ask. The two share it because they share an address: the archive's
// JSON is answered by MusicBrainz's own servers before it redirects.
let mbChain = Promise.resolve();
let mbLastAt = 0;

/**
 * Run a task on the shared request chain.
 * The chain deliberately never rejects: one failed lookup must not break
 * every lookup queued behind it.
 * @param {Function} task - Async function; its result is passed through.
 * @returns {Promise<*>}
 */
const enqueue = (task) => {
    return new Promise((resolve) => {
        mbChain = mbChain.then(async () => {
            let result = null;
            try {
                result = await task();
            } catch (err) {
                result = null;
            }
            resolve(result);
        });
    });
};

/**
 * Fetch, keeping the polite interval from the previous request.
 * Only call from inside an enqueued task, so the spacing holds server-wide.
 * @param {string} url
 * @param {Array<string>|null} failures
 * @returns {Promise<object|null>}
 */
const spacedFetch = async (url, failures = null) => {
    const wait = MB_MIN_INTERVAL_MS - (Date.now() - mbLastAt);
    if (wait > 0) {
        await sleep(wait);
    }
    const body = await fetchJson(url, 15000, 0, failures);
    mbLastAt = Date.now();
    return body;
};

/**
 * Describe why requests failed, counting repeats rather than listing them.
 * @param {Array<string>} failures
 * @returns {string} For example "HTTP 503 global limit x3, timed out".
 */
const summarise = (failures) => {
    const counts = new Map();
    failures.forEach((reason) => counts.set(reason, (counts.get(reason) || 0) + 1));
    return Array.from(counts, ([reason, n]) => reason + (n > 1 ? " x" + n : "")).join(", ");
};

/**
 * Queue a MusicBrainz request, spacing it from the previous one.
 * The whole retry loop runs inside one queued task, so a busy MusicBrainz
 * holds every other request back while it recovers rather than being hit by
 * the next one in line.
 * @param {string} path - Path and query below the ws/2 root.
 * @param {Array<string>} failures - Collects why, if every attempt failed.
 * @returns {Promise<object|null>} The body, or null if every attempt failed.
 */
const musicBrainz = (path, failures) => {
    return enqueue(async () => {
        const reasons = [];
        for (let attempt = 0; attempt <= MB_RETRIES; attempt++) {
            const body = await spacedFetch(MB_HOST + path, reasons);

            // MusicBrainz signals throttling with a 503, or with a 200 and an
            // error body, so an empty result is not by itself evidence of no
            // match.
            if (body && !body.error) {
                return body;
            }
            if (body && body.error) {
                log("MusicBrainz busy, backing off:", body.error);
                reasons.push(String(body.error));
            }
            // A busy MusicBrainz stays busy for longer than the polite
            // interval, so back off hard rather than burning the retries.
            // No point waiting after the last attempt.
            if (attempt < MB_RETRIES) {
                await sleep(MB_BACKOFF_MS * (attempt + 1));
            }
        }
        failures.push(...reasons);
        return null;
    });
};

/**
 * Ask the Cover Art Archive what has been scanned for a release.
 *
 * "Nothing scanned" and "could not ask" are different answers and must stay
 * that way. Treating a failed request as an empty release is what had albums
 * with full packages cached as having nothing, for a fortnight at a time.
 * @param {string} mbid
 * @param {Array<string>} failures - Collects why, if every attempt failed.
 * @returns {Promise<Array<object>|null>} Raw image entries (empty if the
 *     release has none), or null if the archive could not be asked.
 */
const coverArtFor = (mbid, failures) => {
    return enqueue(async () => {
        const reasons = [];
        for (let attempt = 0; attempt <= CAA_RETRIES; attempt++) {
            const body = await spacedFetch(CAA_HOST + "release/" + encodeURIComponent(mbid), reasons);
            if (body && body.notFound) {
                return [];
            }
            if (body) {
                return Array.isArray(body.images) ? body.images : [];
            }
            if (attempt < CAA_RETRIES) {
                await sleep(CAA_BACKOFF_MS * (attempt + 1));
            }
        }
        failures.push(...reasons);
        return null;
    });
};

/**
 * Pick the best available size and make sure it is https.
 * The archive hands back http URLs, and these are fetched through the art
 * proxy, which only accepts https.
 * @param {object} image
 * @returns {string|null}
 */
const imageUrl = (image) => {
    const thumbs = image.thumbnails || {};
    // 1200 is comfortably more than a half-screen panel needs and keeps the
    // decode cheap on a Pi; the full-size scans can be several thousand pixels.
    const chosen = thumbs["1200"] || thumbs.large || thumbs["500"] || image.image;
    if (!chosen) {
        return null;
    }
    return String(chosen).replace(/^http:\/\//i, "https://");
};

/**
 * Turn raw archive entries into an ordered list of panels worth showing.
 * @param {Array<object>} images
 * @returns {Array<object>}
 */
const orderImages = (images) => {
    const usable = [];

    images.forEach((image) => {
        const types = Array.isArray(image.types) ? image.types : [];
        const allowed = types.filter((t) => TYPE_ALLOW.indexOf(t) !== -1);
        if (!allowed.length) {
            return;
        }
        const url = imageUrl(image);
        if (!url) {
            return;
        }

        // Rank by the best-placed type this image carries. Untyped scans are
        // usually package shots, so they are kept but sorted to the end.
        // Rank by the best-placed type this image carries.
        let rank = TYPE_ALLOW.length;
        allowed.forEach((t) => {
            const at = TYPE_ALLOW.indexOf(t);
            if (at < rank) {
                rank = at;
            }
        });

        usable.push({
            url: url,
            type: TYPE_ALLOW[rank],
            rank: rank
        });
    });

    usable.sort((a, b) => a.rank - b.rank);

    // Cap each type, so neither a dozen booklet pages nor three scans of the
    // same back cover crowd out everything else. Variety is the point.
    const perType = {};
    return usable.filter((i) => {
        const cap = Object.prototype.hasOwnProperty.call(MAX_PER_TYPE, i.type)
            ? MAX_PER_TYPE[i.type]
            : MAX_PER_TYPE_DEFAULT;
        perType[i.type] = (perType[i.type] || 0) + 1;
        return perType[i.type] <= cap;
    }).map((i) => ({ url: i.url, type: i.type }));
};

/**
 * Whether this set of archive entries includes an actual back cover.
 * @param {Array<object>} images
 * @returns {boolean}
 */
const hasBack = (images) => images.some(
    (i) => Array.isArray(i.types) && i.types.indexOf("Back") !== -1
);

/**
 * Build the payload handed to the client.
 * @param {object} release
 * @param {Array<object>} images
 * @param {string} key
 * @returns {object}
 */
const buildResult = (release, images, key) => {
    return {
        status: "ok",
        format: CACHE_FORMAT,
        key: key,
        release: {
            id: release.id,
            title: release.title || "",
            date: release.date || "",
            country: release.country || ""
        },
        hasBack: hasBack(images),
        images: orderImages(images).slice(0, MAX_PANELS)
    };
};

/**
 * Normalise artist and album into a stable cache key.
 * @param {string} artist
 * @param {string} album
 * @returns {string}
 */
const buildKey = (artist, album) => {
    const clean = (s) => String(s || "")
        .toLowerCase()
        .replace(/[\u2018\u2019\u201c\u201d]/g, "")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80);
    return clean(artist) + "_" + clean(album);
};

/**
 * Escape a value for a Lucene field query.
 * @param {string} s
 * @returns {string}
 */
const escapeQuery = (s) => String(s || "").replace(/["\\]/g, " ").trim();

/**
 * Drop the edition wrapper from an album title.
 * The device reports what the library calls the record - "Bad (Remastered)",
 * "Watermark (2009 Remaster)" - while the archive catalogues it under the
 * plain title. Any pressing will do here, so the suffix is noise.
 *
 * Note what is deliberately not stripped: "(Taylor's Version)" and the like
 * name a genuinely different recording, not a reissue of the same one, and
 * matching those to the original would show the wrong sleeve.
 * @param {string} album
 * @returns {string}
 */
const stripEdition = (album) => {
    const editionWords = "remaster|remastered|deluxe|expanded|anniversary|edition|reissue|mono|stereo|bonus|special|collector|super";
    return String(album || "")
        // "(Deluxe Edition)", "[2009 Remaster]", "(25th Anniversary)"
        .replace(new RegExp("\\s*[\\(\\[][^)\\]]*(?:" + editionWords + ")[^)\\]]*[\\)\\]]", "gi"), "")
        // A bare year in brackets: "(2016)"
        .replace(/\s*[\(\[](?:19|20)\d{2}[\)\]]/g, "")
        // Trailing "- Remastered 2011", "- 2009 Remaster", "- Deluxe Edition"
        .replace(new RegExp("\\s*[-\u2013\u2014]\\s*(?:(?:19|20)\\d{2}\\s*)?(?:" + editionWords + ")[^,]*$", "i"), "")
        .replace(/\s{2,}/g, " ")
        .trim();
};

/**
 * Reduce a credit string to the primary artist.
 * The device reports the full credit - "Taylor Swift feat. Post Malone" -
 * which matches nothing, because the archive files the release under the
 * headline artist.
 * @param {string} artist
 * @returns {string}
 */
const primaryArtist = (artist) => {
    return String(artist || "")
        .split(/\s*(?:feat\.|featuring|ft\.|,|&|\bwith\b|\bvs\.?\b|\band\b)\s*/i)[0]
        .trim();
};

/**
 * The searches to try, in order, stopping at the first that matches.
 * @param {string} artist
 * @param {string} album
 * @returns {Array<string>}
 */
const buildQueries = (artist, album) => {
    const a = escapeQuery(artist);
    const b = escapeQuery(album);
    const queries = [`artist:"${a}" AND release:"${b}"`];

    const a2 = primaryArtist(a);
    const b2 = stripEdition(b);
    if (a2 && b2 && (a2 !== a || b2 !== b)) {
        queries.push(`artist:"${a2}" AND release:"${b2}"`);
    }
    return queries;
};

/**
 * Reduce a title to its words, for comparing titles that are punctuated or
 * capitalised differently.
 * @param {string} s
 * @returns {string}
 */
const titleWords = (s) => String(s || "")
    .toLowerCase()
    .replace(/[\u2018\u2019\u201c\u201d']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * Whether a release is the album the device reported.
 * The same title, or the same title with a subtitle added - "The Final" is
 * catalogued as "The Final: 14 Greatest Hits". The release group is checked
 * too, since it carries the plain album name when a pressing does not.
 * @param {object} release
 * @param {string} album
 * @returns {boolean}
 */
const isAlbum = (release, album) => {
    const want = titleWords(stripEdition(album));
    if (!want) {
        return false;
    }
    const group = release["release-group"] || {};
    return [release.title, group.title].some((t) => {
        const have = titleWords(t);
        return have === want || have.startsWith(want + " ");
    });
};

/**
 * Find the album through the track that is playing on it.
 * For when the track's artist is not the album's: the device reports
 * "Careless Whisper" by George Michael on "The Final", which is a Wham!
 * album, so a search on artist and album finds nothing. Asking which releases
 * of that name carry this song does not depend on who the album is credited
 * to - and needing both the song and the album to match keeps a generic
 * title from landing on someone else's record.
 * @param {string} title
 * @param {string} album
 * @param {Array<string>} failures - Collects why, if the search failed.
 * @returns {Promise<Array<object>|null>} The matching releases, closest
 *     titles first (possibly none), or null if the search failed.
 */
const releasesForTrack = async (title, album, failures) => {
    const query = `recording:"${escapeQuery(stripEdition(title))}" AND release:"${escapeQuery(stripEdition(album))}"`;
    const search = await musicBrainz(
        "recording/?query=" + encodeURIComponent(query) + "&fmt=json&limit=10",
        failures
    );
    if (!search) {
        return null;
    }

    const want = titleWords(stripEdition(album));
    const found = [];
    (Array.isArray(search.recordings) ? search.recordings : []).forEach((recording) => {
        (Array.isArray(recording.releases) ? recording.releases : []).forEach((release) => {
            if (release.id && isAlbum(release, album) && !found.some((r) => r.id === release.id)) {
                found.push(release);
            }
        });
    });

    // Pressings titled exactly as reported before the ones with a subtitle.
    const exact = (r) => (titleWords(r.title) === want ? 0 : 1);
    return found.sort((a, b) => exact(a) - exact(b));
};

/**
 * Find scans of the physical package for an album.
 *
 * Looks at the closest title matches first, then at other pressings in the
 * same release group. That second step matters more than it sounds: the first
 * match often has nothing scanned while a reissue of the same record has a
 * full set, and without it most albums come back empty.
 *
 * Only a lookup that asked every question it meant to is allowed to conclude
 * "nothing scanned". If a request fails part-way, the answer is incomplete:
 * it is returned as an error (or as whatever was found so far) and not
 * cached, so it is looked up again rather than the album going without its
 * sleeve for a fortnight.
 *
 * @param {string} artist
 * @param {string} album
 * @param {string} title - The track playing, if known.
 * @param {string} key - Cache key for this album.
 * @param {object} outcome - Its failed is set if the lookup was incomplete,
 *     which the status cannot say: a partial result is still "ok" to show.
 * @returns {Promise<object>} Always resolves; status says what was found.
 */
const lookUp = async (artist, album, title, key, outcome) => {
    const cached = await sleeveCache.get(key);
    if (cached && cached.format === CACHE_FORMAT
        && (cached.status !== "not-found" || cached.missVersion === MISS_VERSION)) {
        return cached;
    }

    log("Looking up sleeve artwork for:", artist, "-", album);

    const failures = [];
    const seen = [];
    let best = null;
    // A miss is only final if every way of finding the album was tried. When
    // nothing matched the artist and there was no track title to search by,
    // it is cached without the current version so the next screen that can
    // say what is playing looks again.
    const miss = (final) => ({
        status: "not-found", format: CACHE_FORMAT, missVersion: final ? MISS_VERSION : undefined, key: key, images: []
    });

    /**
     * Give up on an incomplete lookup without caching it.
     * Whatever printed artwork turned up before the failure is still worth
     * showing; it just is not trusted as the final answer.
     * @param {string} where
     * @returns {object}
     */
    const incomplete = (where) => {
        outcome.failed = true;
        const shown = best ? buildResult(best.release, best.images, key) : null;
        console.warn("sleeve: " + key + ": " + where + " failed (" + summarise(failures) + "); "
            + (shown ? "showing a partial result" : "nothing to show") + ", not cached, will retry");
        return shown || { status: "error", key: key, images: [] };
    };

    // The exact title first, then a relaxed one with the edition wrapper and
    // any featured artists removed. Libraries name records more specifically
    // than the archive catalogues them, and any pressing will do here.
    let releases = [];
    for (const query of buildQueries(artist, album)) {
        const search = await musicBrainz(
            "release/?query=" + encodeURIComponent(query) + "&fmt=json&limit=8",
            failures
        );
        // A null search is a failed request, not an album nobody has heard of.
        // Caching that as a miss would keep the screen empty for a fortnight
        // over one throttled lookup, so it is returned uncached and retried.
        if (!search) {
            return incomplete("MusicBrainz search");
        }
        releases = Array.isArray(search.releases) ? search.releases : [];
        log("Search returned", releases.length, "releases for", key, "via", query);
        if (releases.length) {
            break;
        }
    }

    // Nothing under this artist: the album may be credited to someone else,
    // so look for it through the track instead.
    if (!releases.length && title) {
        const byTrack = await releasesForTrack(title, album, failures);
        if (byTrack === null) {
            return incomplete("searching by track");
        }
        releases = byTrack;
        log("Track search found", releases.length, "releases for", key, "via", title);
    }

    if (!releases.length) {
        const none = miss(Boolean(title));
        await sleeveCache.set(key, none);
        return none;
    }

    // Track the best pressing seen rather than taking the first acceptable
    // one. Plenty of releases have a lone back cover scanned while another
    // pressing of the same record has the whole package, and for this mode
    // the richer one is the better answer.
    const consider = (release, images) => {
        const usable = orderImages(images).length;
        if (!usable) {
            return false;
        }
        const back = hasBack(images);
        const better = !best
            || (back && !best.back)
            || (back === best.back && usable > best.usable);
        if (better) {
            best = { release: release, images: images, back: back, usable: usable };
        }
        // Good enough to stop looking: a back cover and the rest of the package.
        return back && usable >= 4;
    };

    for (const release of releases.slice(0, MAX_SEARCH_RELEASES)) {
        if (!release.id) {
            continue;
        }
        seen.push(release.id);
        const images = await coverArtFor(release.id, failures);
        if (images === null) {
            return incomplete("archive request for " + release.id);
        }
        log("  candidate", release.id, "->", images.length, "images");
        if (consider(release, images)) {
            const found = buildResult(best.release, best.images, key);
            await sleeveCache.set(key, found);
            return found;
        }
    }

    // Nothing on the obvious matches; try the other pressings of the same
    // record. This is where most back covers actually turn up.
    //
    // Every distinct group among the hits, not just the first: a search for a
    // reissue often puts a compilation or a different edition at the top, and
    // stopping there meant never looking at the group that holds the album.
    const groupIds = [];
    releases.forEach((release) => {
        const id = release["release-group"] && release["release-group"].id;
        if (id && groupIds.indexOf(id) === -1 && groupIds.length < MAX_GROUPS) {
            groupIds.push(id);
        }
    });

    // One budget across all the groups, so widening the search cannot turn a
    // miss into a minute of requests.
    let checked = 0;
    for (const groupId of groupIds) {
        if (checked >= MAX_SIBLING_RELEASES) {
            break;
        }
        const group = await musicBrainz(
            "release?release-group=" + encodeURIComponent(groupId) + "&fmt=json&limit=25",
            failures
        );
        // Not knowing a group's pressings is not the same as it having none.
        if (!group) {
            return incomplete("listing the pressings of " + groupId);
        }
        const siblings = Array.isArray(group.releases) ? group.releases : [];
        log("  release group", groupId, "->", siblings.length, "other pressings");
        for (const sibling of siblings) {
            if (!sibling.id || seen.indexOf(sibling.id) !== -1) {
                continue;
            }
            if (checked >= MAX_SIBLING_RELEASES) {
                break;
            }
            checked++;
            const images = await coverArtFor(sibling.id, failures);
            if (images === null) {
                return incomplete("archive request for " + sibling.id);
            }
            log("  sibling", sibling.id, "->", images.length, "images, back:", hasBack(images));
            if (consider(sibling, images)) {
                const found = buildResult(best.release, best.images, key);
                await sleeveCache.set(key, found);
                return found;
            }
        }
    }

    // Nothing ideal, but whatever package artwork turned up beats an empty
    // panel - a disc face or a booklet page is still the object.
    if (best) {
        const partial = buildResult(best.release, best.images, key);
        await sleeveCache.set(key, partial);
        return partial;
    }

    // Every question was answered, and none of the answers had anything.
    const none = miss(true);
    await sleeveCache.set(key, none);
    return none;
};

// Lookups in progress, by key. Several screens in Sleeve mode ask about the
// same album at the same moment; they share one lookup rather than each
// sending its own round of requests.
const inFlight = new Map();

// Albums whose lookup failed, by key, waiting to be tried again. Kept in
// memory only: after a restart an album waits until it is next played.
const waiting = new Map();
let retryTimer = null;
let retrying = false;

/**
 * Set the timer for whichever waiting album is due first.
 * @returns {undefined}
 */
const scheduleRetry = () => {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (retrying || !waiting.size) {
        return;
    }
    const due = Math.min(...Array.from(waiting.values(), (entry) => entry.dueAt));
    retryTimer = setTimeout(retryNext, Math.max(due - Date.now(), RETRY_GAP_MS));
    retryTimer.unref(); // never the reason the process stays alive
};

/**
 * Try the waiting album that is due, one at a time.
 * @returns {Promise<undefined>}
 */
const retryNext = async () => {
    const [entry] = Array.from(waiting.values()).sort((a, b) => a.dueAt - b.dueAt);
    // A screen is waiting on a lookup of its own, and they share one queue.
    if (!entry || inFlight.size || entry.dueAt > Date.now()) {
        scheduleRetry();
        return;
    }

    retrying = true;
    entry.tries++;
    log("Trying again for", entry.artist, "-", entry.album, "try", entry.tries);
    try {
        await getSleeveArt(entry.artist, entry.album, entry.title);
    } catch (err) {
        log("Retry failed:", err.message);
    }
    retrying = false;
    scheduleRetry();
};

/**
 * Put an album whose lookup failed on the waiting list, or back on it.
 * Each failure pushes the next try back, so this stays out of the way while
 * a screen is still asking for itself.
 * @param {string} artist
 * @param {string} album
 * @param {string} title
 * @param {string} key
 * @returns {undefined}
 */
const retryLater = (artist, album, title, key) => {
    const before = waiting.get(key);
    const tries = before ? before.tries : 0;
    waiting.delete(key); // so that it goes back on at the end

    if (tries >= RETRY_MINUTES.length) {
        console.warn("sleeve: " + key + ": still failing after " + tries
            + " background retries; giving up until it is played again");
        return;
    }

    waiting.set(key, {
        artist: artist,
        album: album,
        title: title || (before ? before.title : ""),
        tries: tries,
        dueAt: Date.now() + RETRY_MINUTES[tries] * 60 * 1000
    });
    if (waiting.size > MAX_WAITING) {
        waiting.delete(waiting.keys().next().value);
    }
    scheduleRetry();
};

/**
 * Find scans of the physical package for an album, sharing a lookup already
 * under way for the same one. One that fails is tried again later.
 * @param {string} artist
 * @param {string} album
 * @param {string} [title] - The track playing; finds the album when it is
 *     credited to someone other than the track's artist.
 * @returns {Promise<object>} Always resolves; status says what was found.
 */
const getSleeveArt = async (artist, album, title = "") => {
    if (!artist || !album) {
        return { status: "no-metadata", images: [] };
    }

    const key = buildKey(artist, album);
    if (inFlight.has(key)) {
        return inFlight.get(key);
    }

    const outcome = { failed: false };
    const pending = lookUp(artist, album, title, key, outcome).then((result) => {
        if (outcome.failed) {
            retryLater(artist, album, title, key);
        }
        else if (waiting.delete(key)) {
            console.log("sleeve: " + key + ": answered after failing earlier (" + result.status + ")");
        }
        return result;
    }).finally(() => {
        inFlight.delete(key);
    });
    inFlight.set(key, pending);
    return pending;
};

module.exports = {
    getSleeveArt,
    buildKey,
    // Exported for testing: these two decide whether an album is found at all.
    stripEdition,
    primaryArtist
};
