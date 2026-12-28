const { EventEmitter } = require("events");

jest.mock("../lib/sleeveCache.js");
jest.mock("https");
jest.mock("debug", () => () => jest.fn());

// Re-acquired after every jest.resetModules(): resetting the registry hands
// the module under test a fresh copy of each mock, so holding references from
// the top of the file would configure the wrong objects.
let https;
let sleeveCache;

/**
 * Queue up responses, handed out in order to successive https.get calls.
 * @param {Array<object>} responses - { status, body } or { status, location }
 * @returns {undefined}
 */
const queueResponses = (responses) => {
    let call = 0;
    https.get.mockImplementation((url, options, callback) => {
        const spec = responses[call] || responses[responses.length - 1];
        call++;

        const res = new EventEmitter();
        res.statusCode = spec.status || 200;
        res.headers = spec.location ? { location: spec.location } : (spec.headers || {});
        res.setEncoding = jest.fn();
        res.resume = jest.fn();

        // Deliver on the next tick, so the caller has attached its listeners.
        process.nextTick(() => {
            callback(res);
            if (!spec.location && spec.status !== 404) {
                res.emit("data", JSON.stringify(spec.body || {}));
                res.emit("end");
            }
        });

        return { setTimeout: jest.fn(), on: jest.fn() };
    });
};

const image = (types, id) => ({
    types: types,
    image: `http://coverartarchive.org/release/x/${id}.jpg`,
    thumbnails: { "1200": `http://coverartarchive.org/release/x/${id}-1200.jpg` }
});

describe("Sleeve Module", () => {
    let sleeve;

    beforeEach(() => {
        // Reset the module so its rate-limiter clock starts fresh and the
        // first MusicBrainz call of each test fires without waiting.
        jest.resetModules();
        https = require("https");
        sleeveCache = require("../lib/sleeveCache.js");
        sleeve = require("../lib/sleeve.js");
        jest.clearAllMocks();
        sleeveCache.get.mockResolvedValue(null);
        sleeveCache.set.mockResolvedValue(undefined);
        // Failed lookups report themselves on the console; keep test output clean.
        jest.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
        console.warn.mockRestore();
    });

    describe("buildKey", () => {
        test("normalises case, punctuation and spacing", () => {
            expect(sleeve.buildKey("Bruce Springsteen", "Born to Run"))
                .toBe("bruce-springsteen_born-to-run");
            expect(sleeve.buildKey("BRUCE  SPRINGSTEEN!", "Born To Run"))
                .toBe("bruce-springsteen_born-to-run");
        });

        test("strips smart quotes so the same album keys alike", () => {
            expect(sleeve.buildKey("Guns N’ Roses", "Appetite for Destruction"))
                .toBe(sleeve.buildKey("Guns N Roses", "Appetite for Destruction"));
        });
    });

    describe("stripEdition", () => {
        test("drops the edition wrapper a library adds", () => {
            expect(sleeve.stripEdition("Bad (Remastered)")).toBe("Bad");
            expect(sleeve.stripEdition("Watermark (2009 Remaster)")).toBe("Watermark");
            expect(sleeve.stripEdition("Led Zeppelin IV (Deluxe Edition)")).toBe("Led Zeppelin IV");
            expect(sleeve.stripEdition("Soul Junction - Remastered 2026")).toBe("Soul Junction");
            expect(sleeve.stripEdition("Ghostbusters (2016)")).toBe("Ghostbusters");
        });

        test("keeps a re-recording, which is a different album", () => {
            // Matching this to the original would show the wrong sleeve.
            expect(sleeve.stripEdition("1989 (Taylor's Version)")).toBe("1989 (Taylor's Version)");
        });

        test("leaves a plain title alone", () => {
            expect(sleeve.stripEdition("Skin")).toBe("Skin");
            expect(sleeve.stripEdition("Born to Run")).toBe("Born to Run");
        });
    });

    describe("primaryArtist", () => {
        test("reduces a credit to the headline artist", () => {
            expect(sleeve.primaryArtist("Taylor Swift feat. Post Malone")).toBe("Taylor Swift");
            expect(sleeve.primaryArtist("Eurythmics, Annie Lennox, Dave Stewart")).toBe("Eurythmics");
            expect(sleeve.primaryArtist("Denis Solee & The Beegie Adair Trio")).toBe("Denis Solee");
        });

        test("does not split a name that merely contains a joining word", () => {
            expect(sleeve.primaryArtist("Rag'n'Bone Man")).toBe("Rag'n'Bone Man");
        });
    });

    describe("getSleeveArt", () => {
        test("does nothing without an artist and album", async () => {
            const result = await sleeve.getSleeveArt("", "");
            expect(result.status).toBe("no-metadata");
            expect(https.get).not.toHaveBeenCalled();
        });

        test("returns a cached answer without touching the network", async () => {
            sleeveCache.get.mockResolvedValue({
                status: "ok", format: 2, images: [{ url: "u", type: "Back" }]
            });

            const result = await sleeve.getSleeveArt("Radiohead", "Kid A");

            expect(result.status).toBe("ok");
            expect(https.get).not.toHaveBeenCalled();
        });

        test("a failed lookup is reported as an error and never cached", async () => {
            // A throttled or unreachable MusicBrainz must not be recorded as
            // "this album has no artwork" - that would persist for weeks.
            queueResponses([{ status: 503 }]);

            const result = await sleeve.getSleeveArt("Michael Jackson", "Thriller");

            expect(result.status).toBe("error");
            expect(sleeveCache.set).not.toHaveBeenCalled();
        }, 30000);

        test("caches a genuine miss", async () => {
            queueResponses([{ body: { releases: [] } }]);

            const result = await sleeve.getSleeveArt("Nobody", "Nothing");

            expect(result.status).toBe("not-found");
            expect(sleeveCache.set).toHaveBeenCalledWith(
                "nobody_nothing",
                expect.objectContaining({ status: "not-found" })
            );
        });

        test("retries a throttle body rather than reading it as a miss", async () => {
            queueResponses([
                { body: { error: "The MusicBrainz web server is currently busy." } },
                { body: { releases: [] } }
            ]);

            const result = await sleeve.getSleeveArt("Fleetwood Mac", "Rumours");

            expect(https.get).toHaveBeenCalledTimes(2);
            expect(result.status).toBe("not-found");
        }, 20000);

        test("keeps the printed package and drops the disc, front and strips", async () => {
            queueResponses([
                { body: { releases: [{ id: "r1", title: "Kid A", "release-group": { id: "g1" } }] } },
                {
                    body: {
                        images: [
                            image(["Front"], "front"),
                            image(["Back"], "back"),
                            image(["Medium"], "disc"),
                            image(["Spine"], "spine"),
                            image([], "untyped"),
                            image(["Other"], "other"),
                            image(["Back"], "back-again"),
                            image(["Booklet"], "b1"),
                            image(["Booklet"], "b2"),
                            image(["Booklet"], "b3"),
                            image(["Booklet"], "b4")
                        ]
                    }
                }
            ]);

            const result = await sleeve.getSleeveArt("Radiohead", "Kid A");

            expect(result.status).toBe("ok");
            expect(result.hasBack).toBe(true);

            const types = result.images.map((i) => i.type);
            expect(types[0]).toBe("Back"); // the back leads
            expect(types).not.toContain("Front"); // that is the other panel
            expect(types).not.toContain("Medium"); // the disc is not the point
            expect(types).not.toContain("Spine"); // a sliver across half a screen
            expect(types).not.toContain("Other"); // no way to tell what it is
            expect(types.filter((t) => t === "Back")).toHaveLength(1); // one back, not two scans of it
            expect(result.images).toHaveLength(4); // back plus three booklet pages
            expect(types.filter((t) => t === "Booklet")).toHaveLength(3); // capped

            // Fetched over https, whatever the archive advertised.
            result.images.forEach((i) => expect(i.url.startsWith("https://")).toBe(true));
        }, 20000);

        test("falls back to other pressings when the match has no back", async () => {
            // The common case by a distance: the closest title match has only a
            // front scanned, and a reissue of the same record has the package.
            queueResponses([
                { body: { releases: [{ id: "r1", title: "Kid A", "release-group": { id: "g1" } }] } },
                { body: { images: [image(["Front"], "front")] } },
                { body: { releases: [{ id: "r1" }, { id: "r2", title: "Kid A reissue" }] } },
                { body: { images: [image(["Front"], "f2"), image(["Back"], "back2")] } }
            ]);

            const result = await sleeve.getSleeveArt("Radiohead", "Kid A");

            expect(result.status).toBe("ok");
            expect(result.hasBack).toBe(true);
            expect(result.release.id).toBe("r2");
        }, 20000);

        test("keeps printed artwork even when no pressing has a back", async () => {
            queueResponses([
                { body: { releases: [{ id: "r1", title: "Some Album" }] } },
                { body: { images: [image(["Front"], "front"), image(["Booklet"], "b1")] } }
            ]);

            const result = await sleeve.getSleeveArt("Some Artist", "Some Album");

            expect(result.status).toBe("ok");
            expect(result.hasBack).toBe(false);
            expect(result.images.map((i) => i.type)).toEqual(["Booklet"]);
        }, 20000);

        test("an album whose only extra is the disc gets no second panel", async () => {
            queueResponses([
                { body: { releases: [{ id: "r1", title: "Disc Only" }] } },
                { body: { images: [image(["Front"], "front"), image(["Medium"], "disc")] } },
                { body: { releases: [] } }
            ]);

            const result = await sleeve.getSleeveArt("Some Artist", "Disc Only");

            expect(result.status).toBe("not-found");
        }, 20000);

        test("retries with the edition stripped when the exact title misses", async () => {
            queueResponses([
                { body: { releases: [] } },                                   // "Bad (Remastered)"
                { body: { releases: [{ id: "r1", title: "Bad" }] } },         // "Bad"
                { body: { images: [image(["Front"], "f"), image(["Back"], "b")] } }
            ]);

            const result = await sleeve.getSleeveArt("Michael Jackson", "Bad (Remastered)");

            expect(result.status).toBe("ok");
            expect(result.hasBack).toBe(true);
        }, 30000);

        test("looks at every release group among the hits, not just the first", async () => {
            // A search for a reissue often puts a compilation at the top;
            // stopping there meant never reaching the group holding the album.
            queueResponses([
                { body: { releases: [
                    { id: "r1", title: "Hits", "release-group": { id: "gCompilation" } },
                    { id: "r2", title: "The Album", "release-group": { id: "gAlbum" } }
                ] } },
                { body: { images: [image(["Front"], "f1")] } },  // r1: nothing useful
                { body: { images: [image(["Front"], "f2")] } },  // r2: nothing useful
                { body: { releases: [{ id: "r3" }] } },          // first group
                { body: { images: [image(["Front"], "f3")] } },  // still nothing
                { body: { releases: [{ id: "r4" }] } },          // second group
                { body: { images: [image(["Back"], "b4")] } }    // found here
            ]);

            const result = await sleeve.getSleeveArt("Some Artist", "The Album");

            expect(result.status).toBe("ok");
            expect(result.release.id).toBe("r4");
        }, 30000);

        test("ignores an entry cached under older curation rules", async () => {
            // Otherwise a change to what the panel shows would never reach the
            // albums already looked up.
            sleeveCache.get.mockResolvedValue({
                status: "ok", format: 1, images: [{ url: "u", type: "Medium" }]
            });
            queueResponses([{ body: { releases: [] } }]);

            const result = await sleeve.getSleeveArt("Radiohead", "Kid A");

            expect(https.get).toHaveBeenCalled(); // looked it up again
            expect(result.status).toBe("not-found");
        }, 20000);

        test("follows the archive's redirect instead of failing on it", async () => {
            // The Cover Art Archive never serves its own JSON; it is always a
            // 307 on to archive.org.
            queueResponses([
                { body: { releases: [{ id: "r1", title: "Kid A" }] } },
                { status: 307, location: "http://archive.org/download/mbid-r1/index.json" },
                { body: { images: [image(["Back"], "back")] } }
            ]);

            const result = await sleeve.getSleeveArt("Radiohead", "Kid A");

            expect(result.status).toBe("ok");
            expect(result.hasBack).toBe(true);
        }, 20000);
    });

    describe("getSleeveArt when a request fails part-way", () => {
        // A failed request is not an album with nothing scanned. Reading one as
        // the other is what cached albums with full packages as empty, for a
        // fortnight at a time.

        test("an archive request that keeps failing is an error, not a miss", async () => {
            queueResponses([
                { body: { releases: [{ id: "r1", title: "Unplugged" }] } },
                { status: 503 } // every archive attempt from here on
            ]);

            const result = await sleeve.getSleeveArt("Alice In Chains", "Unplugged");

            expect(result.status).toBe("error");
            expect(result.key).toBe("alice-in-chains_unplugged");
            expect(sleeveCache.set).not.toHaveBeenCalled();
            expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("HTTP 503"));
        }, 30000);

        test("retries an archive request that fails once", async () => {
            queueResponses([
                { body: { releases: [{ id: "r1", title: "Unplugged" }] } },
                { status: 503 },
                { body: { images: [image(["Front"], "f"), image(["Back"], "b")] } }
            ]);

            const result = await sleeve.getSleeveArt("Alice In Chains", "Unplugged");

            expect(https.get).toHaveBeenCalledTimes(3);
            expect(result.status).toBe("ok");
            expect(result.hasBack).toBe(true);
        }, 30000);

        test("not being able to list the other pressings is an error, not a miss", async () => {
            queueResponses([
                { body: { releases: [{ id: "r1", title: "Unplugged", "release-group": { id: "g1" } }] } },
                { body: { images: [image(["Front"], "f")] } }, // the match has only a front
                { status: 503 } // and the group's pressings cannot be listed
            ]);

            const result = await sleeve.getSleeveArt("Alice In Chains", "Unplugged");

            expect(result.status).toBe("error");
            expect(sleeveCache.set).not.toHaveBeenCalled();
        }, 45000);

        test("shows what was found before a failure, without caching it", async () => {
            // A booklet page is worth showing now, but a pressing that could not
            // be checked might have had the whole package.
            queueResponses([
                { body: { releases: [{ id: "r1", title: "Some Album", "release-group": { id: "g1" } }] } },
                { body: { images: [image(["Front"], "f"), image(["Booklet"], "b1")] } },
                { body: { releases: [{ id: "r1" }, { id: "r2" }] } },
                { status: 503 } // r2 cannot be checked
            ]);

            const result = await sleeve.getSleeveArt("Some Artist", "Some Album");

            expect(result.status).toBe("ok");
            expect(result.images.map((i) => i.type)).toEqual(["Booklet"]);
            expect(sleeveCache.set).not.toHaveBeenCalled();
        }, 30000);
    });

    describe("getSleeveArt and earlier misses", () => {
        test("looks again at a miss recorded before failures were told apart", async () => {
            sleeveCache.get.mockResolvedValue({
                status: "not-found", format: 2, key: "alice-in-chains_unplugged", images: []
            });
            queueResponses([{ body: { releases: [] } }, { body: { recordings: [] } }]);

            await sleeve.getSleeveArt("Alice In Chains", "Unplugged", "No Excuses");

            expect(https.get).toHaveBeenCalled();
            // The new answer is recorded as trustworthy, so it is not redone.
            expect(sleeveCache.set).toHaveBeenCalledWith(
                "alice-in-chains_unplugged",
                expect.objectContaining({ status: "not-found", missVersion: 3 })
            );
        }, 20000);

        test("looks again at a miss recorded before the track search existed", async () => {
            sleeveCache.get.mockResolvedValue({
                status: "not-found", format: 2, missVersion: 2, key: "george-michael_the-final", images: []
            });
            queueResponses([{ body: { releases: [] } }, { body: { recordings: [] } }]);

            await sleeve.getSleeveArt("George Michael", "The Final", "Careless Whisper");

            expect(https.get).toHaveBeenCalled();
        }, 20000);

        test("trusts a miss recorded since", async () => {
            sleeveCache.get.mockResolvedValue({
                status: "not-found", format: 2, missVersion: 3, key: "nobody_nothing", images: []
            });

            const result = await sleeve.getSleeveArt("Nobody", "Nothing");

            expect(result.status).toBe("not-found");
            expect(https.get).not.toHaveBeenCalled();
        });
    });

    describe("getSleeveArt with several screens", () => {
        test("screens asking about the same album at once share one lookup", async () => {
            queueResponses([
                { body: { releases: [{ id: "r1", title: "Kid A" }] } },
                { body: { images: [image(["Back"], "b"), image(["Booklet"], "b1"), image(["Booklet"], "b2"), image(["Booklet"], "b3")] } }
            ]);

            const [first, second] = await Promise.all([
                sleeve.getSleeveArt("Radiohead", "Kid A"),
                sleeve.getSleeveArt("Radiohead", "Kid A")
            ]);

            expect(https.get).toHaveBeenCalledTimes(2); // one search, one archive request
            expect(second).toBe(first);
        }, 20000);
    });

    describe("getSleeveArt for an album credited to someone else", () => {
        // The device reports the track's artist. When that is not who the album
        // is credited to - "Careless Whisper" by George Michael, on Wham!'s
        // The Final - a search on artist and album finds nothing at all.

        const finalPressing = {
            id: "r1",
            title: "The Final: 14 Greatest Hits",
            "release-group": { id: "g1", title: "The Final" }
        };

        test("finds it through the track that is playing", async () => {
            queueResponses([
                { body: { releases: [] } }, // nothing by George Michael called The Final
                { body: { recordings: [{ releases: [
                    { id: "r2", title: "Make It Big", "release-group": { id: "g2", title: "Make It Big" } },
                    finalPressing
                ] }] } },
                { body: { images: [image(["Back"], "b"), image(["Booklet"], "b1"), image(["Booklet"], "b2"), image(["Booklet"], "b3")] } }
            ]);

            const result = await sleeve.getSleeveArt("George Michael", "The Final", "Careless Whisper");

            expect(result.status).toBe("ok");
            expect(result.hasBack).toBe(true);
            expect(result.release.id).toBe("r1"); // not Make It Big, which also has the song
            expect(result.key).toBe("george-michael_the-final");

            const trackSearch = decodeURIComponent(https.get.mock.calls[1][0]);
            expect(trackSearch).toContain("recording/?query=");
            expect(trackSearch).toContain('recording:"Careless Whisper"');
            expect(trackSearch).toContain('release:"The Final"');
        }, 20000);

        test("does not settle for another album that has the song", async () => {
            // A generic title must not land on someone else's record, and nor
            // must a compilation that merely carries the track.
            queueResponses([
                { body: { releases: [] } },
                { body: { recordings: [{ releases: [
                    { id: "r2", title: "Make It Big", "release-group": { id: "g2", title: "Make It Big" } },
                    { id: "r3", title: "The Finale", "release-group": { id: "g3", title: "The Finale" } }
                ] }] } }
            ]);

            const result = await sleeve.getSleeveArt("George Michael", "The Final", "Careless Whisper");

            expect(result.status).toBe("not-found");
            expect(https.get).toHaveBeenCalledTimes(2); // no archive requests for the wrong albums
            expect(sleeveCache.set).toHaveBeenCalledWith(
                "george-michael_the-final",
                expect.objectContaining({ status: "not-found", missVersion: 3 })
            );
        }, 20000);

        test("an album found under its own artist does not need the track", async () => {
            queueResponses([
                { body: { releases: [finalPressing] } },
                { body: { images: [image(["Back"], "b"), image(["Booklet"], "b1"), image(["Booklet"], "b2"), image(["Booklet"], "b3")] } }
            ]);

            const result = await sleeve.getSleeveArt("Wham!", "The Final", "Careless Whisper");

            expect(result.status).toBe("ok");
            expect(https.get).toHaveBeenCalledTimes(2); // no track search
        }, 20000);

        test("without a track title, a miss is not taken as final", async () => {
            // The next screen that can say what is playing should look again.
            queueResponses([{ body: { releases: [] } }]);

            const result = await sleeve.getSleeveArt("George Michael", "The Final");

            expect(result.status).toBe("not-found");
            expect(https.get).toHaveBeenCalledTimes(1);
            expect(sleeveCache.set).toHaveBeenCalledWith(
                "george-michael_the-final",
                expect.objectContaining({ status: "not-found", missVersion: undefined })
            );
        });

        test("a failed track search is an error, not a miss", async () => {
            queueResponses([
                { body: { releases: [] } },
                { status: 503 } // the track search, and every retry of it
            ]);

            const result = await sleeve.getSleeveArt("George Michael", "The Final", "Careless Whisper");

            expect(result.status).toBe("error");
            expect(sleeveCache.set).not.toHaveBeenCalled();
        }, 45000);
    });

    describe("when MusicBrainz is too busy to answer", () => {
        const MINUTE = 60 * 1000;
        const busy = { status: 503, headers: { "x-ratelimit-zone": "global" } };
        const fullPackage = [
            { body: { releases: [{ id: "r1", title: "Thriller" }] } },
            { body: { images: [image(["Back"], "b"), image(["Booklet"], "b1"), image(["Booklet"], "b2"), image(["Booklet"], "b3")] } }
        ];

        // These cover hours, so the clock is a pretend one. nextTick stays
        // real because the mocked responses are delivered on it.
        beforeEach(() => {
            jest.useFakeTimers({ doNotFake: ["nextTick"] });
            jest.spyOn(console, "log").mockImplementation(() => {});
        });

        afterEach(() => {
            jest.clearAllTimers();
            jest.useRealTimers();
            console.log.mockRestore();
        });

        /** Ask as a screen would, and let the quick retries run out. */
        const ask = async (artist, album, title) => {
            const pending = sleeve.getSleeveArt(artist, album, title);
            await jest.advanceTimersByTimeAsync(40000);
            return pending;
        };

        test("logs the reason it was given, not just that it failed", async () => {
            queueResponses([busy, busy, { status: 503, headers: { "x-ratelimit-zone": "search" } }, { status: 500 }]);

            await ask("Michael Jackson", "Thriller");

            expect(console.warn).toHaveBeenCalledTimes(1);
            expect(console.warn.mock.calls[0][0]).toContain(
                "michael-jackson_thriller: MusicBrainz search failed (HTTP 503 global limit x2, HTTP 503 search limit, HTTP 500)"
            );
        });

        test("logs the reason when it is sent in the body of a 200", async () => {
            queueResponses([{ body: { error: "The server is currently busy" } }]);

            await ask("Michael Jackson", "Thriller");

            expect(console.warn.mock.calls[0][0]).toContain("(The server is currently busy x4)");
        });

        test("does not blame a refusal that a quick retry got past", async () => {
            queueResponses([busy, fullPackage[0], { status: 500 }]);

            await ask("Michael Jackson", "Thriller");

            expect(console.warn.mock.calls[0][0]).toContain("archive request for r1 failed (HTTP 500 x3)");
        });

        test("finds the artwork later without being asked again", async () => {
            queueResponses([busy]);
            const first = await ask("Michael Jackson", "Thriller");
            expect(first.status).toBe("error");

            queueResponses(fullPackage);
            https.get.mockClear();
            await jest.advanceTimersByTimeAsync(13 * MINUTE);
            expect(https.get).not.toHaveBeenCalled();

            await jest.advanceTimersByTimeAsync(3 * MINUTE);
            expect(sleeveCache.set).toHaveBeenCalledWith(
                "michael-jackson_thriller", expect.objectContaining({ status: "ok", hasBack: true })
            );

            // Answered, so it is off the list.
            https.get.mockClear();
            await jest.advanceTimersByTimeAsync(48 * 60 * MINUTE);
            expect(https.get).not.toHaveBeenCalled();
        });

        test("completes a sleeve that was only partly found", async () => {
            // Shown as "ok" at the time, but not the final answer.
            queueResponses([
                { body: { releases: [{ id: "r1", title: "Thriller" }, { id: "r2", title: "Thriller" }] } },
                { body: { images: [image(["Booklet"], "b1")] } },
                { status: 500 }
            ]);
            const first = await ask("Michael Jackson", "Thriller");
            expect(first.status).toBe("ok");
            expect(sleeveCache.set).not.toHaveBeenCalled();

            queueResponses(fullPackage);
            await jest.advanceTimersByTimeAsync(16 * MINUTE);

            expect(sleeveCache.set).toHaveBeenCalledWith(
                "michael-jackson_thriller", expect.objectContaining({ status: "ok", hasBack: true })
            );
        });

        test("remembers the track, which some albums are found by", async () => {
            queueResponses([busy]);
            await ask("George Michael", "The Final", "Careless Whisper");

            queueResponses([{ body: { releases: [] } }, { body: { recordings: [] } }]);
            https.get.mockClear();
            await jest.advanceTimersByTimeAsync(16 * MINUTE);

            expect(decodeURIComponent(https.get.mock.calls[1][0])).toContain('recording:"Careless Whisper"');
        });

        test("gives up in the end, and starts over when the album is played again", async () => {
            queueResponses([busy]);
            await ask("Michael Jackson", "Thriller");
            https.get.mockClear();

            await jest.advanceTimersByTimeAsync(48 * 60 * MINUTE);
            expect(https.get).toHaveBeenCalledTimes(6 * 4); // six tries, of four requests each
            expect(console.warn).toHaveBeenLastCalledWith(expect.stringContaining("giving up until it is played again"));

            await ask("Michael Jackson", "Thriller");
            https.get.mockClear();
            await jest.advanceTimersByTimeAsync(16 * MINUTE);
            expect(https.get).toHaveBeenCalledTimes(4);
        });

        test("holds back while a screen is still asking for itself", async () => {
            queueResponses([busy]);
            await ask("Michael Jackson", "Thriller");
            await jest.advanceTimersByTimeAsync(10 * MINUTE);
            await ask("Michael Jackson", "Thriller"); // the screen's own retry
            https.get.mockClear();

            await jest.advanceTimersByTimeAsync(13 * MINUTE);
            expect(https.get).not.toHaveBeenCalled();
            await jest.advanceTimersByTimeAsync(3 * MINUTE);
            expect(https.get).toHaveBeenCalledTimes(4);
        });

        test("tries waiting albums one at a time, with a gap between", async () => {
            queueResponses([busy]);
            await Promise.all([ask("Michael Jackson", "Thriller"), ask("Radiohead", "Kid A")]);
            await jest.advanceTimersByTimeAsync(MINUTE);
            https.get.mockClear();

            const seen = [];
            https.get.mockImplementation(((respond) => (url, ...rest) => {
                seen.push({ at: Date.now(), album: decodeURIComponent(url).includes("Thriller") ? "Thriller" : "Kid A" });
                return respond(url, ...rest);
            })(https.get.getMockImplementation()));
            await jest.advanceTimersByTimeAsync(18 * MINUTE);

            expect(seen.map((r) => r.album)).toEqual([...Array(4).fill("Thriller"), ...Array(4).fill("Kid A")]);
            expect(seen[4].at - seen[3].at).toBeGreaterThanOrEqual(MINUTE);
        });

        test("waits its turn while a screen has a lookup under way", async () => {
            queueResponses([busy]);
            await ask("Michael Jackson", "Thriller");
            await jest.advanceTimersByTimeAsync(14 * MINUTE);

            // The screen's first request is still unanswered when the retry
            // falls due. Its next one must not have to queue behind the retry.
            queueResponses(fullPackage);
            const respond = https.get.getMockImplementation();
            https.get.mockClear();
            https.get.mockImplementationOnce((url, options, callback) => {
                setTimeout(() => respond(url, options, callback), 5 * MINUTE);
                return { setTimeout: jest.fn(), on: jest.fn() };
            });
            sleeve.getSleeveArt("Radiohead", "Kid A");
            await jest.advanceTimersByTimeAsync(8 * MINUTE);

            const urls = https.get.mock.calls.map((call) => decodeURIComponent(call[0]));
            expect(urls[0]).toContain("Kid A");
            expect(urls[1]).toContain("coverartarchive.org/release/r1");
            expect(urls[2]).toContain("Thriller"); // and then the retry gets its turn
        });
    });
});
