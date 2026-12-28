// ===========================================================================
// index.js
//
// The server to handle the communication between the selected media renderer and the ui client(s)

// Express modules
const express = require("express");
const cors = require("cors");
const { rateLimit } = require("express-rate-limit");
const app = express();

// Node.js modules
const http = require("http");
const https = require("https");
const server = http.createServer(app);

// Socket.io modules, with CORS
const { Server } = require("socket.io");
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

// Other (custom) modules
const ssdp = require("./lib/ssdp.js"); // SSDP functionality
const upnp = require("./lib/upnpClient.js"); // UPnP Client functionality
const httpApi = require("./lib/httpApi.js"); // HTTP API functionality
const sockets = require("./lib/sockets.js"); // Sockets.io functionality
const shell = require("./lib/shell.js"); // Shell command functionality
const lib = require("./lib/lib.js"); // Generic functionality
const lyrics = require("./lib/lyrics.js"); // Lyrics functionality
const sleeve = require("./lib/sleeve.js"); // Sleeve artwork functionality
const lyricsCache = require("./lib/lyricsCache.js");
const log = require("debug")("index"); // See the documentation on debugging

// For versionioning purposes
// Load the package.json files to get the version numbers
const packageJsonServer = require('../package.json'); // Server package.json
const packageJsonClient = require('../client/package.json'); // Client package.json

// ===========================================================================
// Server constants & variables

// Port 80 is the default www port, if the server won't start then choose another port i.e. 3000, 8000, 8080
// Use PORT environment variable or default to 80
log("process.env.PORT:", process.env.PORT);
const port = process.env.PORT || 80;

// Server side placeholders for data:
let deviceList = []; // Placeholder for found devices through SSDP
let deviceInfo = { // Placeholder for the currently selected device info
    state: null, // Keeps the device state updates
    metadata: null, // Keeps the device metadata updates
    client: null, // Keeps the UPnP client object
    lyrics: null // Keeps the lyrics object
};
let serverSettings = { // Placeholder for current server settings
    "selectedDevice": { // The selected device properties, a placeholder for now. Will be filled once a (default) device selection has been made.
        "friendlyName": null,
        "manufacturer": null,
        "modelName": null,
        "location": null,
        "actions": {}
    },
    "os": lib.getOS(), // Initially grab the environment we are running in. Things may not have settled yet, so we update this later.
    "timeouts": {
        "immediate": 250, // Timeout for 'immediate' updates in milliseconds. Quarter of a second.
        "state": 1000, // Timeout for state updates in milliseconds. Every second.
        "metadata": 4 * 1000, // Timeout for metadata updates in milliseconds. Every 4 seconds.
        "rescan": 10 * 1000 // Timeout for possible rescan of devices in milliseconds. Every 10 seconds.
    },
    "features": {
        "lyrics": {
            "enabled": false, // Whether the lyrics feature is enabled or not
            "offsetMs": 0 // The offset in milliseconds to apply to the synced lyrics, can be positive or negative, default is 0.
        },
        "display": {
            "artFit": "full", // Art mode (/art) fit: "full" shows the whole cover, "crop" fills the screen
            "pureArt": false // Art mode: show only the elapsed bar, with track details appearing briefly on a change
        }
    },
    "server": null, // Placeholder for the express server (port) information
    "version": { // Version information for the server and client
        "server": packageJsonServer.version,
        "client": packageJsonClient.version
    }
};

// Interval placeholders:
let pollState = null; // For the renderer state
let pollMetadata = null; // For the renderer metadata

// ===========================================================================
// Get the server settings from local file storage, if any.
lib.getSettings(serverSettings);

// ===========================================================================
// Initial SSDP scan for devices.
ssdp.scan(deviceList, serverSettings);

// Check after a while whether any device has been found.
// Due to wifi initialisation delay the scan may have failed.
// Not aware of a method of knowing whether wifi connection has been established fully.
setTimeout(() => {
    log("Rescanning devices...");
    // Start new device scan, if first scan failed...
    if (deviceList.length === 0) {
        ssdp.scan(deviceList, serverSettings);
        // The client may not be aware of any devices and have an empty list, waiting for rescan results and send the device list again
        setTimeout(() => {
            sockets.getDevices(io, deviceList);
        }, serverSettings.timeouts.metadata)
    }
    // Node.js may have started before the wifi connection was established, so we rescan after a while
    serverSettings.os = lib.getOS(); // Update the OS information
    io.emit("server-settings", serverSettings); // And resend to clients
}, serverSettings.timeouts.rescan);

// ===========================================================================
// Set Express functionality
// Use CORS
app.use(cors());

// Set up rate limiter: maximum 1000 requests per 15 minutes per IP
// As static file serving can be quite intensive we set a limit here
// As suggested by Github code scanning tools
// As suggested by: https://www.npmjs.com/package/express-rate-limit
const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 1000, // limit each IP to 1000 requests per windowMs
});

// Apply rate limiter to static/file-serving routes
app.use(limiter);

// By default reroute all clients to the /public server folder
app.use(express.static(__dirname + "/public"));

// Exceptions:
app.get("/tv", limiter, function (req, res) { // TV Mode
    res.sendFile(__dirname + "/public/tv.html");
});
app.get("/art", limiter, function (req, res) { // Art Mode
    res.sendFile(__dirname + "/public/art.html");
});
app.get("/sleeve", limiter, function (req, res) { // Sleeve Mode
    res.sendFile(__dirname + "/public/sleeve.html");
});
app.get("/debug", limiter, function (req, res) { // Debug page
    res.sendFile(__dirname + "/public/debug.html");
});
app.get("/res", limiter, function (req, res) { // Resolution test page
    res.sendFile(__dirname + "/public/res.html");
});
app.get("/assets", limiter, function (req, res) { // Assets test page
    res.sendFile(__dirname + "/public/assets.html");
});

// The Cover Art Archive answers every image request with a redirect on to
// archive.org, which redirects again to whichever node holds the file.
const MAX_ART_REDIRECTS = 4;

// Proxy https album art requests through this app, because this could be a https request with a self signed certificate.
// If the device does not have a valid (self-signed) certificate the browser cannot load the album art, hence we ignore the self signed certificate.
app.get("/proxy-art", limiter, function (req, res) {
    log("Album Art Proxy request:", req.query.url, req.query.ts);

    // Validate URL
    let targetUrl;
    try {
        targetUrl = new URL(req.query.url);
    } catch (e) {
        res.status(400).send("<div>Invalid URL</div>");
        return;
    }
    if (targetUrl.protocol !== "https:") {
        res.status(400).send("<div>Invalid protocol</div>");
        return;
    }

    const options = {
        rejectUnauthorized: false, // Ignore self-signed certificate
        family: 4, // Force IPv4. Art CDNs (e.g. Spotify's i.scdn.co) advertise
        // IPv6 (AAAA) addresses, but many home networks/devices have no working
        // IPv6 route to the internet, so IPv6 connection attempts fast-fail and
        // album art intermittently falls back to the generic image.
    };
    let identified = false;
    let request = null;

    /**
     * Fetch the artwork, following redirects.
     * The Cover Art Archive never serves an image itself - every URL is a
     * redirect on to archive.org - so Sleeve mode artwork only arrives if this
     * proxy follows them.
     * @param {URL} url - Where to fetch from.
     * @param {number} hops - Redirects already followed.
     * @returns {undefined}
     */
    const fetchUpstream = (url, hops) => {

    // Make the request to the target URL
    request = https.get(url.href, options, (resp) => {

        // Follow a redirect rather than handing the client the 307 body.
        if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
            resp.resume();
            if (hops >= MAX_ART_REDIRECTS) {
                if (!res.writableEnded) { res.status(502).send("<div>Too Many Redirects</div>"); }
                return;
            }
            let next;
            try {
                next = new URL(resp.headers.location, url);
            } catch (e) {
                if (!res.writableEnded) { res.status(502).send("<div>Bad Redirect</div>"); }
                return;
            }
            // Upgrade rather than follow in the clear: the archive redirects
            // over http, and this proxy only speaks https by design.
            if (next.protocol === "http:") {
                next.protocol = "https:";
            }
            if (next.protocol !== "https:") {
                if (!res.writableEnded) { res.status(502).send("<div>Bad Redirect</div>"); }
                return;
            }
            fetchUpstream(next, hops + 1);
            return;
        }

        // What content type do we have?
        let contentType = resp.headers['content-type'];
        // console.log("Content type:", contentType);

        // Wait for the first chunk to inspect the content if no content type is provided or if the content type does not start with image/,
        // to check if it's a valid image and determine the content type based on the magic bytes,
        // as some devices do not provide a content-type header or provide an incorrect one.
        resp.once('data', (chunk) => {
            identified = true;

            if (!contentType || !contentType.startsWith('image/')) {
                const magicBytes = chunk.toString('hex', 0, 4).toUpperCase();
                // console.log("Magic bytes:", magicBytes);

                switch (true) {
                    case magicBytes.startsWith('FFD8FF'):
                        contentType = 'image/jpeg';
                        break;
                    case magicBytes.startsWith('89504E47'):
                        contentType = 'image/png';
                        break;
                    case magicBytes.startsWith('47494638'):
                        contentType = 'image/gif';
                        break;
                    case magicBytes.startsWith('52494646'): // RIFF (WebP)
                        contentType = 'image/webp';
                        break;
                    case magicBytes.startsWith('3C737667'): // <svg
                    case magicBytes.startsWith('3C3F786D'): // <?xm
                        contentType = 'image/svg+xml';
                        break;
                    case magicBytes.startsWith('424D'): // BMP (Bitmap)
                        contentType = 'image/bmp';
                        break;
                }
                // console.log("Determined content type:", contentType);
            }

            // If the response is invalid, not an image, tell the client and stop processing the response
            if (!contentType || !contentType.startsWith('image/')) {
                res.status(415).send("<div>Unsupported Media Type</div>");
                resp.destroy(); // Stop receiving data
                return;
            }

            // Update the content-type header for the response to the client.
            // Also make it cacheable: the artwork is requested twice for the
            // same URL - once by the <img> and once as the blurred backdrop's
            // CSS background - and without a cache header the browser fetches
            // it twice, doubling the upstream work and leaving the backdrop
            // blank whenever that second fetch fails.
            const headers = {
                ...resp.headers,
                'content-type': contentType,
                'cache-control': 'public, max-age=3600'
            };
            delete headers['pragma'];
            delete headers['expires'];

            // Pipe the response to the client
            res.writeHead(resp.statusCode, headers);
            res.write(chunk); // Write the first chunk that we already received
            resp.pipe(res); // Pipe the rest of the response chunks directly to the client

        });

        // If the response ends without us being able to identify the content type, we return an error
        resp.once('end', () => {
            if (!identified && !res.writableEnded) {
                res.status(415).send("<div>Empty or Unsupported Response</div>");
            }
        });

        // Handle errors in the response stream
        resp.on('error', (e) => {
            if (res.headersSent) {
                res.destroy(); // Already streaming; just tear down the client connection.
            } else if (!res.writableEnded) {
                res.status(502).send("<div>Gateway Error</div>");
            }
        });

    })

    // Don't let a hung upstream connection linger forever; free it after a while.
    request.setTimeout(8000, () => {
        request.destroy(new Error("Album art proxy timeout"));
    });

    // Handle errors in the request to the target URL
    request.on('error', function (e) {
        // console.error("Error fetching album art:", e);
        if (res.headersSent) {
            res.destroy(); // Headers already sent; can't send a status, just tear down.
        } else if (!res.writableEnded) {
            res.status(404).send("<div>404 Not Found</div>");
        }
    });

    };

    // Abort the upstream fetch if the client disconnects before we finish.
    // The browser swaps the album-art <img> on every track change, which would
    // otherwise leave the connection to the art CDN (e.g. Spotify's i.scdn.co)
    // open. Over time these orphaned sockets accumulate until the process can no
    // longer make new outbound requests, at which point album art silently fails
    // for every track until the server is restarted.
    res.on('close', () => {
        if (!res.writableFinished && request) { request.destroy(); }
    });

    fetchUpstream(targetUrl, 0);

});

// ===========================================================================
// Socket.io definitions

/**
 * On (new) client connection.
 * If first client to connect, then start polling and streaming.
 * @returns {undefined}
 */
io.on("connection", (socket) => {
    log("Client connected");

    // On connection check if this is the first client to connect.
    // If so, start polling the device and streaming to the device(s).
    log("No. of sockets:", io.sockets.sockets.size);
    if (io.sockets.sockets.size === 1) {
        // Start polling the selected device
        pollMetadata = upnp.startMetadata(io, deviceInfo, serverSettings);
        pollState = upnp.startState(io, deviceInfo, serverSettings);
    }
    else if (io.sockets.sockets.size >= 1) {
        // If new client, send current state and metadata 'immediately'
        // When sending directly after a reboot things get wonky
        socket.emit("state", deviceInfo.state);
        socket.emit("metadata", deviceInfo.metadata);
        if (deviceInfo.lyrics) {
            socket.emit("lyrics-get", deviceInfo.lyrics);
            lyrics.getLyricsCacheStats(io);
        }
    }

    /**
     * On client disconnect.
     * If no clients are connected stop polling and streaming.
     * @returns {undefined}
     */
    socket.on("disconnect", () => {
        log("Client disconnected");

        // On disconnection we check the amount of connected clients.
        // If there is none, the streaming and polling are stopped.
        log("No. of sockets:", io.sockets.sockets.size);
        if (io.sockets.sockets.size === 0) {
            log("No sockets are connected!");
            // Stop polling the selected device
            upnp.stopPolling(pollState, "pollState");
            upnp.stopPolling(pollMetadata, "pollMetadata");
        }

    });

    // ======================================
    // Device(s) related

    /**
     * Listener for devices get.
     * @returns {undefined}
     */
    socket.on("devices-get", () => {
        log("Socket event", "devices-get");
        sockets.getDevices(io, deviceList);
    });

    /**
     * Listener for devices refresh.
     * @returns {undefined}
     */
    socket.on("devices-refresh", () => {
        log("Socket event", "devices-refresh");
        sockets.scanDevices(io, ssdp, deviceList, serverSettings);
    });

    /**
     * Listener for device selection.
     * @param {string} msg - The selected device location URI.
     * @returns {undefined}
     */
    socket.on("device-set", (msg) => {
        log("Socket event", "device-set", msg);
        sockets.setDevice(io, deviceList, deviceInfo, serverSettings, msg);
        // Immediately get new metadata and state from new device
        upnp.updateDeviceMetadata(io, deviceInfo, serverSettings);
        upnp.updateDeviceState(io, deviceInfo, serverSettings);
    });

    /**
     * Listener for device actions. I.e. Play, Stop, Pause, ...
     * @param {string} msg - The action to perform on the device.
     * @returns {undefined}
     */
    socket.on("device-action", (msg) => {
        log("Socket event", "device-action", msg);
        upnp.callDeviceAction(io, msg, deviceInfo, serverSettings);
    });

    /**
     * Listener for HTTP API commands.
     * @param {string} msg - The API command to perform on the device.
     * @returns {undefined}
     */
    socket.on("device-api", (msg) => {
        log("Socket event", "device-api", msg);
        httpApi.callApi(io, msg, serverSettings);
    });

    // ======================================
    // Lyrics related

    /**
     * Listener for lyrics get.
     * Returns the lyrics for the currently playing track, if any and if the feature is enabled.
     * @returns {undefined}
     */
    socket.on("lyrics-get", () => {
        log("Socket event", "lyrics-get");
        if (serverSettings.features.lyrics.enabled && deviceInfo.lyrics) {
            socket.emit("lyrics-get", deviceInfo.lyrics);
            lyrics.getLyricsCacheStats(io);
        }
    });

    /**
     * Listener for sleeve artwork get.
     * Looks up scans of the physical package - back cover, disc, booklet - for
     * an album. Client driven rather than pushed on every track, because only
     * Sleeve mode wants it and a lookup costs rate-limited external requests.
     * @param {object} msg - Expected to carry artist and album, and the track
     *     title, which finds the album when the track's artist is not its own.
     * @returns {undefined}
     */
    socket.on("sleeve-get", async (msg) => {
        log("Socket event", "sleeve-get", msg && msg.artist, "-", msg && msg.album);
        const artist = (msg && msg.artist) ? String(msg.artist) : "";
        const album = (msg && msg.album) ? String(msg.album) : "";
        const title = (msg && msg.title) ? String(msg.title) : "";

        if (!artist || !album) {
            socket.emit("sleeve-get", { status: "no-metadata", images: [] });
            return;
        }

        try {
            const result = await sleeve.getSleeveArt(artist, album, title);
            // The album may well have changed while we were waiting on the
            // network, so the reply carries the key it answers for and the
            // client decides whether it is still relevant.
            socket.emit("sleeve-get", result);
        } catch (error) {
            log("Sleeve lookup error:", error.message);
            socket.emit("sleeve-get", { status: "error", key: sleeve.buildKey(artist, album), images: [] });
        }
    });

    /**
     * Listener for lyrics cache stats get.
     * Returns the current stats of the lyrics cache, such as the number of items in cache.
     * @returns {undefined}
     */
    socket.on("lyrics-cache-stats", () => {
        log("Socket event", "lyrics-cache-stats");
        lyrics.getLyricsCacheStats(io);
    });

    /**
     * Listener for lyrics cache clear.
     * Clears the lyrics cache and sends back the updated cache stats.
     * @returns {undefined}
     */
    socket.on("lyrics-cache-clear", async () => {
        log("Socket event", "lyrics-cache-clear");
        await lyricsCache.clear();
        // Send back the updated cache stats
        lyrics.getLyricsCacheStats(io);
    });

    /**
     * Listener for lyrics settings updates.
     * Sets the lyrics related settings and saves them to the local storage.
     * @param {object} msg - The updated settings.
     * @returns {undefined}
     */
    socket.on("lyrics-settings", (msg) => {
        log("Socket event", "lyrics-settings", msg);
        if (msg && msg.features && msg.features.lyrics) {

            var shouldRefreshLyrics = false;

            // Lyrics enabled/disabled setting
            if (typeof msg.features.lyrics.enabled === "boolean") {
                serverSettings.features.lyrics.enabled = msg.features.lyrics.enabled;
                shouldRefreshLyrics = true;
            }

            // Lyrics offset in ms setting
            if (typeof msg.features.lyrics.offsetMs === "number") {
                serverSettings.features.lyrics.offsetMs = msg.features.lyrics.offsetMs;
            }

            // Save settings and send updated settings to clients
            lib.saveSettings(serverSettings);
            sockets.getServerSettings(io, serverSettings);

            // Should the lyrics be refreshed? Only if the enabled setting is changed, 
            // not for offset changes, as the offset is applied on the client side and does not require new lyrics to be fetched.
            if (shouldRefreshLyrics) {
                lyrics.getLyricsForMetadata(io, deviceInfo, serverSettings);
            }

        }
    });

    /**
     * Listener for display settings updates.
     * Sets the display related settings, saves them and broadcasts to all
     * clients so every screen switches together.
     * @param {object} msg - The updated settings.
     * @returns {undefined}
     */
    socket.on("display-settings", (msg) => {
        log("Socket event", "display-settings", msg);
        if (msg && msg.features && msg.features.display) {

            // Art mode fit: "full" or "crop"
            if (["full", "crop", "kenburns", "zoomout"].indexOf(msg.features.display.artFit) !== -1) {
                serverSettings.features.display.artFit = msg.features.display.artFit;
            }

            // Pure art: hide everything but the elapsed bar, showing the track
            // details only briefly on a change.
            if (typeof msg.features.display.pureArt === "boolean") {
                serverSettings.features.display.pureArt = msg.features.display.pureArt;
            }

            // Save settings and send updated settings to clients
            lib.saveSettings(serverSettings);
            sockets.getServerSettings(io, serverSettings);

        }
    });

    // ======================================
    // Server related

    /**
     * Listener for server settings.
     * @returns {undefined}
     */
    socket.on("server-settings", () => {
        log("Socket event", "server-settings");
        sockets.getServerSettings(io, serverSettings);
    });

    /**
     * Listener for a UI reload request.
     * Broadcasts to every connected client so all screens - including the
     * kiosk across the room - reload and pick up new client assets.
     * @returns {undefined}
     */
    socket.on("ui-reload", () => {
        log("Socket event", "ui-reload");
        io.emit("ui-reload");
    });

    /**
     * Listener for server reboot.
     * @returns {undefined}
     */
    socket.on("server-reboot", () => {
        log("Socket event", "server-reboot");
        shell.reboot(io);
    });

    /**
     * Listener for server shutdown.
     * @returns {undefined}
     */
    socket.on("server-shutdown", () => {
        log("Socket event", "server-shutdown");
        shell.shutdown(io);
    });

    /**
     * Listener for server update (git pull).
     * @returns {undefined}
     */
    socket.on("server-update", () => {
        log("Socket event", "server-update");
        shell.update(io);
    });

});

// Start the webserver and listen for traffic
server.listen(port, () => {
    serverSettings.server = server.address();
    console.log("Web Server started at http://localhost:%s", server.address().port);
});

// Caching related, so is this still required?
// const shutdownServer = (signal) => {
//     log("Shutdown signal received:", signal);
//     try {
//         lyricsCache.closeCache();
//     } finally {
//         process.exit(0);
//     }
// };

// process.on("SIGINT", () => shutdownServer("SIGINT"));
// process.on("SIGTERM", () => shutdownServer("SIGTERM"));
