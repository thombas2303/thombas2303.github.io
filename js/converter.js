
const SPOTIFY_CLIENT_ID = "YOUR_SPOTIFY_CLIENT_ID";

const REDIRECT_URI = "https://converter.leimont.co.uk/";

const $ = id => document.getElementById(id);

let spotifyToken = null;
let appleToken = null;
let musicUserToken = null;

function status(message) {
    $("status").textContent = message;
}

function updateButtons() {
    $("convert").disabled =
        !spotifyToken || !musicUserToken;
}

async function request(url, options = {}) {
    const response = await fetch(url, options);

    if (!response.ok) {
        throw new Error(
            `API request failed (${response.status})`
        );
    }

    if (response.status === 204) return null;

    return response.json();
}


// SPOTIFY AUTHENTICATION

function base64url(buffer) {
    return btoa(
        String.fromCharCode(...new Uint8Array(buffer))
    )
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}

async function connectSpotify() {
    const verifier = base64url(
        crypto.getRandomValues(new Uint8Array(64))
    );

    const state = crypto.randomUUID();

    const hash = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(verifier)
    );

    sessionStorage.setItem("verifier", verifier);
    sessionStorage.setItem("state", state);
    sessionStorage.setItem("playlist", $("playlist").value);

    const params = new URLSearchParams({
        client_id: SPOTIFY_CLIENT_ID,
        response_type: "code",
        redirect_uri: REDIRECT_URI,
        scope: "playlist-read-private playlist-read-collaborative",
        code_challenge_method: "S256",
        code_challenge: base64url(hash),
        state
    });

    window.location.href =
        "https://accounts.spotify.com/authorize?" + params;
}

async function spotifyCallback() {
    const params = new URLSearchParams(location.search);
    const code = params.get("code");

    if (params.has("error")) {
        throw new Error("Spotify authorisation denied.");
    }

    if (!code) return;

    if (
        !sessionStorage.getItem("state") ||
        params.get("state") !== sessionStorage.getItem("state")
    ) {
        throw new Error("Invalid authentication state.");
    }

    const result = await request(
        "https://accounts.spotify.com/api/token",
        {
            method: "POST",
            headers: {
                "Content-Type":
                    "application/x-www-form-urlencoded"
            },
            body: new URLSearchParams({
                client_id: SPOTIFY_CLIENT_ID,
                grant_type: "authorization_code",
                code,
                redirect_uri: REDIRECT_URI,
                code_verifier:
                    sessionStorage.getItem("verifier")
            })
        }
    );

    spotifyToken = result.access_token;

    $("playlist").value =
        sessionStorage.getItem("playlist") || "";

    sessionStorage.removeItem("verifier");
    sessionStorage.removeItem("state");
    sessionStorage.removeItem("playlist");

    history.replaceState({}, "", REDIRECT_URI);

    $("spotify").textContent = "Spotify connected";
    status("Spotify connected successfully.");

    updateButtons();
}


// APPLE MUSIC AUTHENTICATION

async function initialiseApple() {
    const result = await request("/api/apple-token");

    appleToken = result.token;

    await MusicKit.configure({
        developerToken: appleToken,
        app: {
            name: "Playlist Converter",
            build: "1.0.0"
        }
    });

    $("apple").disabled = false;
}

async function connectApple() {
    const music = MusicKit.getInstance();

    musicUserToken = await music.authorize();

    $("apple").textContent = "Apple Music connected";

    updateButtons();
}


// API HELPERS

async function spotifyAPI(path) {
    return request(
        "https://api.spotify.com/v1" + path,
        {
            headers: {
                Authorization: `Bearer ${spotifyToken}`
            }
        }
    );
}

async function appleAPI(path, method = "GET", body) {
    return request(
        "https://api.music.apple.com/v1" + path,
        {
            method,
            headers: {
                Authorization: `Bearer ${appleToken}`,
                "Music-User-Token": musicUserToken,
                "Content-Type": "application/json"
            },
            ...(body ? {
                body: JSON.stringify(body)
            } : {})
        }
    );
}


// RETRIEVE SPOTIFY PLAYLIST

function getPlaylistID(link) {
    const url = new URL(link);

    if (url.origin !== "https://open.spotify.com") {
        throw new Error("Invalid Spotify URL.");
    }

    const match = url.pathname.match(
        /\/playlist\/([a-zA-Z0-9]{22})\/?$/
    );

    if (!match) {
        throw new Error("Invalid Spotify playlist link.");
    }

    return match[1];
}

async function getSpotifyPlaylist(id) {
    const playlist = await spotifyAPI(`/playlists/${id}`);

    const tracks = [];

    let path = `/playlists/${id}/items?limit=50`;

    while (path) {
        const page = await spotifyAPI(path);

        for (const entry of page.items) {
            const track = entry.item ?? entry.track;

            tracks.push(track);
        }

        path = page.next
            ? page.next.replace(
                "https://api.spotify.com/v1", ""
              )
            : null;
    }

    return {
        name: playlist.name,
        tracks
    };
}


// MATCH SONGS

function normalise(value) {
    return value
        .toLowerCase()
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .replace(/[^\p{L}\p{N}]/gu, "");
}

async function matchTrack(track, storefront) {
    if (!track || track.is_local || track.type !== "track") {
        return null;
    }

    const isrc = track.external_ids?.isrc;

    if (isrc) {
        const params = new URLSearchParams({
            "filter[isrc]": isrc
        });

        const result = await appleAPI(
            `/catalog/${storefront}/songs?${params}`
        );

        if (result.data?.length) {
            const exact = result.data.find(song =>
                song.attributes?.isrc === isrc
            );

            if (exact) return exact.id;
        }
    }

    const artist = track.artists[0].name;

    const params = new URLSearchParams({
        term: `${track.name} ${artist}`,
        types: "songs",
        limit: "10"
    });

    const result = await appleAPI(
        `/catalog/${storefront}/search?${params}`
    );

    const songs = result.results?.songs?.data || [];

    const match = songs.find(song => {
        const attributes = song.attributes;

        return (
            normalise(attributes.name) ===
                normalise(track.name) &&
            normalise(attributes.artistName).includes(
                normalise(artist)
            ) &&
            Math.abs(
                attributes.durationInMillis -
                track.duration_ms
            ) < 5000
        );
    });

    return match?.id || null;
}


// CONVERT PLAYLIST

async function convertPlaylist() {
    $("convert").disabled = true;
    $("progress").value = 0;

    let createdPlaylistID = null;
    let added = 0;

    try {
        status("Retrieving Spotify playlist...");

        const id = getPlaylistID($("playlist").value);
        const playlist = await getSpotifyPlaylist(id);

        const region = await appleAPI("/me/storefront");
        const storefront = region.data[0].id;

        const matched = [];
        const unmatched = [];

        for (let i = 0; i < playlist.tracks.length; i++) {
            const track = playlist.tracks[i];

            status(
                `Matching track ${i + 1} of ` +
                `${playlist.tracks.length}\n` +
                `${track?.name || "Unavailable track"}`
            );

            const appleID = await matchTrack(
                track, storefront
            );

            if (appleID) {
                matched.push({
                    id: appleID,
                    type: "songs"
                });
            } else {
                unmatched.push(
                    track?.name || "Unavailable track"
                );
            }

            $("progress").value =
                ((i + 1) / playlist.tracks.length) * 100;
        }

        if (matched.length === 0) {
            throw new Error("No matching songs found.");
        }

        status("Creating Apple Music playlist...");

        const result = await appleAPI(
            "/me/library/playlists",
            "POST",
            {
                attributes: {
                    name: playlist.name,
                    description: "Transferred from Spotify",
                    isPublic: false
                }
            }
        );

        createdPlaylistID = result.data[0].id;

        for (let i = 0; i < matched.length; i += 50) {
            const batch = matched.slice(i, i + 50);

            await appleAPI(
                `/me/library/playlists/${createdPlaylistID}/tracks`,
                "POST",
                { data: batch }
            );

            added += batch.length;
        }

        status(
            `Playlist created: ${playlist.name}\n` +
            `${added} of ${playlist.tracks.length} tracks transferred.\n` +
            `Open Apple Music to view your playlist.` +
            (unmatched.length
                ? "\n\nUnmatched tracks:\n" +
                  unmatched.join("\n")
                : "")
        );

    } catch (error) {
        status(
            error.message +
            (createdPlaylistID
                ? `\nPlaylist created with at least ${added} tracks. ` +
                  "Check Apple Music before retrying."
                : "")
        );
    } finally {
        updateButtons();
    }
}


// BUTTON EVENTS

$("spotify").onclick = () =>
    connectSpotify().catch(e => status(e.message));

$("apple").onclick = () =>
    connectApple().catch(e => status(e.message));

$("convert").onclick = convertPlaylist;

document.addEventListener("musickitloaded", () => {
    initialiseApple().catch(e => status(e.message));
});

spotifyCallback().catch(e => status(e.message));
