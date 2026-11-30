
const http = require("http");
const crypto = require("crypto");
const WebSocket = require("ws");

const PORT = process.env.PORT || 10000;

const MAX_PLAYERS_PER_ROOM = 2;
const MAX_MESSAGE_SIZE = 32 * 1024;
const PLAYER_TIMEOUT = 30000;
const MAX_STATE_RATE = 30;
const RACE_START_DELAY = 4000;
const MAX_USERNAME_LENGTH = 20;
const MAX_CAR_PATH_LENGTH = 200;

const rooms = new Map();
const clients = new Map();

const ALLOWED_RACE_EVENTS = [
    "staging",
    "reaction_time",
    "false_start",
    "launch"
];


// ==================================================
// HTTP SERVER
// ==================================================

const server = http.createServer((req, res) => {

    if (req.url === "/") {

        res.writeHead(200, {
            "Content-Type": "application/json"
        });

        res.end(JSON.stringify({
            name: "Vortex Drag Racing Multiplayer",
            status: "online",
            rooms: rooms.size,
            players: clients.size,
            max_players_per_room: MAX_PLAYERS_PER_ROOM
        }));

        return;
    }

    res.writeHead(404);
    res.end("Not found");
});


const wss = new WebSocket.Server({
    server,
    maxPayload: MAX_MESSAGE_SIZE
});


// ==================================================
// BASIC FUNCTIONS
// ==================================================

function send(ws, data) {

    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(data));
        return true;
    }

    return false;
}


function broadcast(room, data, exclude = null) {

    for (const player of room.players.values()) {

        if (player.ws !== exclude) {
            send(player.ws, data);
        }
    }
}


function generatePlayerId() {
    return crypto.randomUUID();
}


function getRoom(code) {
    return rooms.get(code);
}


function getPlayerList(room) {

    return Array.from(room.players.values()).map(player => ({

        player_id: player.id,
        username: player.username,
        is_host: player.id === room.host_id,

        race_index: room.race_index,
        ready: player.ready,

        car_scene: player.car_scene,
        car_uid: player.car_uid,
        car_name: player.car_name,
        car_tuning: player.car_tuning,

        car_state: player.car_state,

        staged: player.staged,
        launched: player.launched,
        disqualified: player.disqualified,
        reaction_time: player.reaction_time,

        finished: player.finished,
        race_result: player.race_result
    }));
}


function sendRoomState(room) {

    broadcast(room, {
        type: "room_state",
        room_code: room.code,
        host_id: room.host_id,
        race_index: room.race_index,

        race_started: room.race_started,
        race_start_timestamp: room.race_start_timestamp,

        players: getPlayerList(room)
    });
}


function createPlayer(client, ws) {

    return {

        id: client.id,
        ws,
        username: client.username,

        ready: false,

        car_scene: "",
        car_uid: "",
        car_name: "",
        car_tuning: {},

        car_state: null,
        last_state_time: 0,

        staged: false,
        launched: false,
        disqualified: false,
        reaction_time: -1,

        finished: false,
        race_result: null
    };
}


// ==================================================
// RESET PLAYER RACE DATA
// ==================================================

function resetPlayerRaceData(player) {

    player.ready = false;

    player.staged = false;
    player.launched = false;
    player.disqualified = false;
    player.reaction_time = -1;

    player.finished = false;
    player.race_result = null;

    player.car_state = null;
    player.last_state_time = 0;
}


// ==================================================
// REMOVE PLAYER
// ==================================================

function removePlayerFromRoom(ws) {

    const client = clients.get(ws);

    if (!client || !client.room_code) {
        return;
    }

    const room = getRoom(client.room_code);

    if (!room) {
        client.room_code = null;
        return;
    }

    const player = room.players.get(client.id);

    if (!player) {
        client.room_code = null;
        return;
    }

    room.players.delete(client.id);
    client.room_code = null;

    console.log(
        "[ROOM] Player left:",
        client.id,
        room.code
    );

    broadcast(room, {
        type: "player_left",
        player_id: client.id,
        username: client.username
    });

    if (room.players.size === 0) {

        rooms.delete(room.code);

        console.log("[ROOM] Room deleted:", room.code);
        return;
    }

    if (room.host_id === client.id) {

        const nextHost = room.players.values().next().value;

        room.host_id = nextHost.id;

        broadcast(room, {
            type: "host_changed",
            host_id: room.host_id
        });
    }

    if (room.race_started) {

        room.race_started = false;
        room.race_start_timestamp = 0;

        for (const remaining of room.players.values()) {
            resetPlayerRaceData(remaining);
        }

        broadcast(room, {
            type: "race_cancelled",
            reason: "A player left the race."
        });

    } else {

        for (const remaining of room.players.values()) {
            remaining.ready = false;
            remaining.staged = false;
        }
    }

    sendRoomState(room);
}


function disconnectPlayer(ws) {

    removePlayerFromRoom(ws);
    clients.delete(ws);
}


// ==================================================
// VALIDATION
// ==================================================

function validateCode(code) {

    return typeof code === "string" &&
        /^[A-Z0-9]{4,12}$/.test(code);
}


function cleanString(value, maxLength) {

    if (typeof value !== "string") {
        return "";
    }

    return value.trim().slice(0, maxLength);
}


function validNumber(value, min, max) {

    return typeof value === "number" &&
        Number.isFinite(value) &&
        value >= min &&
        value <= max;
}


function cleanVector(value, limit = 100000) {

    if (!Array.isArray(value) || value.length !== 3) {
        return null;
    }

    const result = [];

    for (const number of value) {

        if (!validNumber(number, -limit, limit)) {
            return null;
        }

        result.push(number);
    }

    return result;
}


function cleanCarTuning(value) {

    if (!value || typeof value !== "object" ||
        Array.isArray(value)) {
        return {};
    }

    const json = JSON.stringify(value);

    if (json.length > 8000) {
        return {};
    }

    const result = {};

    for (const [key, val] of Object.entries(value)) {

        if (typeof key !== "string" || key.length > 50) {
            continue;
        }

        if (typeof val === "number" && Number.isFinite(val)) {

            result[key] = Math.max(
                -1000000,
                Math.min(1000000, val)
            );

        } else if (
            typeof val === "boolean" ||
            typeof val === "string"
        ) {

            result[key] = typeof val === "string"
                ? val.slice(0, 200)
                : val;
        }
    }

    return result;
}


// ==================================================
// AUTOMATIC RACE START
// ==================================================

function tryStartRace(room, reason = "unknown") {

    if (!room) return false;

    if (room.race_started) {
        return false;
    }

    if (room.players.size !== MAX_PLAYERS_PER_ROOM) {

        console.log(
            "[RACE] Waiting for players:",
            room.players.size,
            "/",
            MAX_PLAYERS_PER_ROOM
        );

        return false;
    }

    const playerList = Array.from(room.players.values());

    // Check that both players have selected cars.

    for (const player of playerList) {

        if (!player.car_scene) {

            console.log(
                "[RACE] Waiting for car selection:",
                player.username
            );

            return false;
        }
    }

    // Check that both players are staged.

    for (const player of playerList) {

        if (!player.staged) {

            console.log(
                "[RACE] Waiting for staging:",
                player.username,
                "| Staged:",
                player.staged
            );

            return false;
        }
    }

    // Both players have cars and both are staged.
    // Start automatically without waiting for a host request.

    room.race_started = true;

    room.race_start_timestamp =
        Date.now() + RACE_START_DELAY;

    for (const player of playerList) {

        player.launched = false;
        player.disqualified = false;
        player.reaction_time = -1;

        player.finished = false;
        player.race_result = null;
    }

    console.log("");
    console.log("========================================");
    console.log("[RACE] AUTOMATIC RACE START");
    console.log("[RACE] Room:", room.code);
    console.log("[RACE] Trigger:", reason);
    console.log("[RACE] Players:", playerList.length);

    for (const player of playerList) {

        console.log(
            "[RACE] Player:",
            player.username,
            "| Car:",
            player.car_name,
            "| Staged:",
            player.staged
        );
    }

    console.log("[RACE] Race index:", room.race_index);
    console.log("[RACE] Host:", room.host_id);
    console.log("[RACE] Shared start timestamp:", room.race_start_timestamp);
    console.log("[RACE] Countdown delay:", RACE_START_DELAY, "ms");
    console.log("========================================");
    console.log("");

    // Both clients receive the exact same timestamp.

    broadcast(room, {
        type: "race_started",
        room_code: room.code,
        race_index: room.race_index,
        host_id: room.host_id,
        players: getPlayerList(room),
        start_timestamp: room.race_start_timestamp
    });

    sendRoomState(room);

    return true;
}


// ==================================================
// CREATE ROOM
// ==================================================

function createRoom(ws, data) {

    const client = clients.get(ws);

    if (!client) return;

    const code = String(data.room_code || "").toUpperCase();

    if (!validateCode(code)) {

        return send(ws, {
            type: "error",
            message: "Invalid room code."
        });
    }

    if (client.room_code) {

        return send(ws, {
            type: "error",
            message: "You are already in a room."
        });
    }

    if (rooms.has(code)) {

        return send(ws, {
            type: "error",
            message: "That room code is already in use."
        });
    }

    const raceIndex = Number(data.race_index);

    if (!Number.isInteger(raceIndex) || raceIndex < 0) {

        return send(ws, {
            type: "error",
            message: "Invalid race selection."
        });
    }

    const room = {

        code,
        host_id: client.id,
        race_index: raceIndex,

        players: new Map(),

        created_at: Date.now(),

        race_started: false,
        race_start_timestamp: 0
    };

    rooms.set(code, room);

    client.room_code = code;

    room.players.set(
        client.id,
        createPlayer(client, ws)
    );

    send(ws, {
        type: "room_created",
        room_code: code,
        player_id: client.id,
        host_id: room.host_id,
        race_index: room.race_index
    });

    sendRoomState(room);

    console.log("[ROOM] Created:", code);
}


// ==================================================
// JOIN ROOM
// ==================================================

function joinRoom(ws, data) {

    const client = clients.get(ws);

    if (!client) return;

    const code = String(data.room_code || "").toUpperCase();

    if (!validateCode(code)) {

        return send(ws, {
            type: "error",
            message: "Invalid room code."
        });
    }

    if (client.room_code) {

        return send(ws, {
            type: "error",
            message: "You are already in a room."
        });
    }

    const room = getRoom(code);

    if (!room) {

        return send(ws, {
            type: "error",
            message: "Room does not exist."
        });
    }

    if (room.race_started) {

        return send(ws, {
            type: "error",
            message: "The race has already started."
        });
    }

    if (room.players.size >= MAX_PLAYERS_PER_ROOM) {

        return send(ws, {
            type: "error",
            message: "Room is full. Drag races support only 2 players."
        });
    }

    client.room_code = code;

    room.players.set(
        client.id,
        createPlayer(client, ws)
    );

    send(ws, {
        type: "room_joined",
        room_code: code,
        player_id: client.id,
        host_id: room.host_id,
        race_index: room.race_index
    });

    broadcast(room, {
        type: "player_joined",
        player_id: client.id,
        username: client.username,
        is_host: false
    }, ws);

    sendRoomState(room);

    console.log("[ROOM] Player joined:", client.id, code);
}


// ==================================================
// USERNAME
// ==================================================

function setUsername(ws, data) {

    const client = clients.get(ws);

    if (!client) return;

    const username = cleanString(
        data.username,
        MAX_USERNAME_LENGTH
    );

    if (!username) {

        return send(ws, {
            type: "error",
            message: "Invalid username."
        });
    }

    client.username = username;

    const room = client.room_code
        ? getRoom(client.room_code)
        : null;

    if (room) {

        const player = room.players.get(client.id);

        if (player) {
            player.username = username;
        }

        sendRoomState(room);
    }

    send(ws, {
        type: "username_set",
        username
    });
}


// ==================================================
// SELECTED CAR AND TUNING
// ==================================================

function setPlayerCar(ws, data) {

    const client = clients.get(ws);

    if (!client || !client.room_code) return;

    const room = getRoom(client.room_code);

    if (!room) return;

    if (room.race_started) {

        return send(ws, {
            type: "error",
            message: "You cannot change cars during a race."
        });
    }

    const player = room.players.get(client.id);

    if (!player) return;

    const carScene = cleanString(
        data.car_scene,
        MAX_CAR_PATH_LENGTH
    );

    const carUid = cleanString(data.car_uid, 100);
    const carName = cleanString(data.car_name, 60);

    if (!carScene.startsWith("res://") ||
        carScene.includes("..")) {

        return send(ws, {
            type: "error",
            message: "Invalid car scene path."
        });
    }

    if (!carName) {

        return send(ws, {
            type: "error",
            message: "Invalid car name."
        });
    }

    const carChanged =
        player.car_scene !== carScene ||
        player.car_uid !== carUid;

    player.car_scene = carScene;
    player.car_uid = carUid;
    player.car_name = carName;
    player.car_tuning = cleanCarTuning(data.car_tuning);

    player.car_state = null;

    if (carChanged) {
        player.ready = false;
        player.staged = false;
    }

    broadcast(room, {
        type: "player_car_updated",
        player_id: client.id,
        car_scene: player.car_scene,
        car_uid: player.car_uid,
        car_name: player.car_name,
        car_tuning: player.car_tuning
    });

    sendRoomState(room);

    console.log(
        "[CAR] Registered:",
        player.username,
        player.car_name,
        player.car_scene
    );

    // A car registration may have been the last missing
    // requirement for an already-staged player.

    tryStartRace(room, "car registration");
}


// ==================================================
// RACE SELECTION
// ==================================================

function setRace(ws, data) {

    const client = clients.get(ws);

    if (!client || !client.room_code) return;

    const room = getRoom(client.room_code);

    if (!room) return;

    if (room.host_id !== client.id) {

        return send(ws, {
            type: "error",
            message: "Only the host can change the race."
        });
    }

    if (room.race_started) return;

    const raceIndex = Number(data.race_index);

    if (!Number.isInteger(raceIndex) || raceIndex < 0) {

        return send(ws, {
            type: "error",
            message: "Invalid race selection."
        });
    }

    room.race_index = raceIndex;

    for (const player of room.players.values()) {
        player.ready = false;
        player.staged = false;
    }

    broadcast(room, {
        type: "race_selection_changed",
        race_index: raceIndex
    });

    sendRoomState(room);

    console.log("[ROOM] Race changed:", raceIndex);
}


// ==================================================
// PLAYER READY
// ==================================================

function setPlayerReady(ws, data) {

    const client = clients.get(ws);

    if (!client || !client.room_code) return;

    const room = getRoom(client.room_code);

    if (!room || room.race_started) return;

    const player = room.players.get(client.id);

    if (!player) return;

    if (data.ready === true) {

        if (!player.car_scene) {

            return send(ws, {
                type: "error",
                message: "Select a car before getting ready."
            });
        }

        if (room.players.size !== 2) {

            return send(ws, {
                type: "error",
                message: "Waiting for another player."
            });
        }
    }

    player.ready = data.ready === true;

    broadcast(room, {
        type: "player_ready",
        player_id: client.id,
        ready: player.ready
    });

    sendRoomState(room);
}


// ==================================================
// VEHICLE MOVEMENT SYNCHRONIZATION
// ==================================================

function updatePlayerState(ws, data) {

    const client = clients.get(ws);

    if (!client || !client.room_code) return;

    const room = getRoom(client.room_code);

    if (!room) return;

    const player = room.players.get(client.id);

    if (!player) return;

    const now = Date.now();

    if (now - player.last_state_time < 1000 / MAX_STATE_RATE) {
        return;
    }

    player.last_state_time = now;

    const state = data.state;

    if (!state || typeof state !== "object" ||
        Array.isArray(state)) {
        return;
    }

    const cleanState = {};

    const position = cleanVector(state.position);
    const rotation = cleanVector(state.rotation, 100000);
    const linearVelocity = cleanVector(state.linear_velocity);
    const angularVelocity = cleanVector(state.angular_velocity, 100000);

    if (!position || !rotation) {
        return;
    }

    cleanState.position = position;
    cleanState.rotation = rotation;

    if (linearVelocity) {
        cleanState.linear_velocity = linearVelocity;
    }

    if (angularVelocity) {
        cleanState.angular_velocity = angularVelocity;
    }

    if (validNumber(state.engine_rpm, 0, 50000)) {
        cleanState.engine_rpm = state.engine_rpm;
    }

    if (validNumber(state.gear, -1, 20)) {
        cleanState.gear = state.gear;
    }

    if (validNumber(state.throttle, 0, 1)) {
        cleanState.throttle = state.throttle;
    }

    if (validNumber(state.brake, 0, 1)) {
        cleanState.brake = state.brake;
    }

    if (typeof state.is_nitro === "boolean") {
        cleanState.is_nitro = state.is_nitro;
    }

    if (typeof state.is_staged === "boolean") {
        cleanState.is_staged = state.is_staged;
    }

    if (typeof state.is_launched === "boolean") {
        cleanState.is_launched = state.is_launched;
    }

    player.car_state = cleanState;

    if (state.is_launched === true) {
        player.launched = true;
    }

    broadcast(room, {
        type: "player_state",
        player_id: client.id,
        state: cleanState,
        timestamp: now
    }, ws);
}


// ==================================================
// MULTIPLAYER RACE EVENTS
// ==================================================

function relayRaceEvent(ws, data) {

    const client = clients.get(ws);

    if (!client || !client.room_code) return;

    const room = getRoom(client.room_code);

    if (!room) return;

    const player = room.players.get(client.id);

    if (!player) return;

    const eventData = data.data &&
        typeof data.data === "object" &&
        !Array.isArray(data.data)
        ? data.data
        : {};

    const eventName = cleanString(
        eventData.event,
        40
    );

    const payload = eventData.payload &&
        typeof eventData.payload === "object" &&
        !Array.isArray(eventData.payload)
        ? eventData.payload
        : {};

    if (!ALLOWED_RACE_EVENTS.includes(eventName)) {

        console.log("[RACE EVENT] Rejected:", eventName);
        return;
    }

    const cleanPayload = {};

    // --------------------------------------------------
    // STAGING
    // --------------------------------------------------

    if (eventName === "staging") {

        if (room.race_started) {
            console.log(
                "[RACE] Ignored staging event because race is active:",
                player.username
            );
            return;
        }

        if (typeof payload.staged !== "boolean") {

            console.log(
                "[RACE] Invalid staging payload from:",
                player.username
            );

            return;
        }

        // Accept staging status and store it on the server.

        player.staged = payload.staged;

        cleanPayload.staged = player.staged;

        console.log(
            "[RACE] STAGING UPDATE:",
            player.username,
            "| Staged:",
            player.staged,
            "| Room:",
            room.code
        );

        // Send the staging event to BOTH clients,
        // including the player who sent it.

        broadcast(room, {
            type: "race_event",
            player_id: client.id,
            data: {
                event: "staging",
                payload: cleanPayload
            },
            timestamp: Date.now()
        });

        // Send the updated player staged values.

        sendRoomState(room);

        // THIS IS THE IMPORTANT FIX:
        // The server automatically starts when both are staged.

        tryStartRace(room, "both players staged");

        return;
    }

    // Other events require an active race.

    if (!room.race_started) {
        console.log(
            "[RACE EVENT] Ignored event before race start:",
            eventName
        );
        return;
    }

    // --------------------------------------------------
    // REACTION TIME
    // --------------------------------------------------

    if (eventName === "reaction_time") {

        if (!validNumber(payload.seconds, 0, 30)) {
            return;
        }

        player.reaction_time = payload.seconds;

        cleanPayload.seconds = payload.seconds;

        console.log(
            "[RACE] Reaction time:",
            player.username,
            payload.seconds
        );
    }

    // --------------------------------------------------
    // FALSE START
    // --------------------------------------------------

    else if (eventName === "false_start") {

        player.disqualified = true;

        cleanPayload.disqualified = true;

        console.log(
            "[RACE] FALSE START:",
            player.username
        );
    }

    // --------------------------------------------------
    // LAUNCH
    // --------------------------------------------------

    else if (eventName === "launch") {

        if (typeof payload.launched !== "boolean") {
            return;
        }

        player.launched = payload.launched;

        cleanPayload.launched = player.launched;

        console.log(
            "[RACE] Launch:",
            player.username,
            player.launched
        );
    }

    broadcast(room, {
        type: "race_event",
        player_id: client.id,
        data: {
            event: eventName,
            payload: cleanPayload
        },
        timestamp: Date.now()
    });
}


// ==================================================
// RACE START REQUEST
// ==================================================

function startRace(ws) {

    const client = clients.get(ws);

    if (!client || !client.room_code) {

        console.log(
            "[RACE] Start rejected: player is not in a room."
        );

        return;
    }

    const room = getRoom(client.room_code);

    if (!room) return;

    if (room.host_id !== client.id) {

        return send(ws, {
            type: "error",
            message: "Only the host can start the race."
        });
    }

    if (room.race_started) {

        console.log(
            "[RACE] Start request ignored. Race already started:",
            room.code
        );

        return;
    }

    console.log(
        "[RACE] Host requested start:",
        room.code
    );

    // Same validation and start logic as automatic staging.

    const started = tryStartRace(room, "host request");

    if (!started && !room.race_started) {

        const players = Array.from(room.players.values());

        for (const player of players) {

            if (!player.car_scene) {

                return send(ws, {
                    type: "error",
                    message: player.username + " has not selected a car."
                });
            }

            if (!player.staged) {

                return send(ws, {
                    type: "error",
                    message: player.username + " has not staged their car."
                });
            }
        }

        return send(ws, {
            type: "error",
            message: "Race could not start. Check the server logs."
        });
    }
}


// ==================================================
// RACE FINISH
// ==================================================

function finishRace(ws, data) {

    const client = clients.get(ws);

    if (!client || !client.room_code) return;

    const room = getRoom(client.room_code);

    if (!room || !room.race_started) return;

    const player = room.players.get(client.id);

    if (!player || player.finished) return;

    const result = cleanCarTuning(data.data);

    player.finished = true;

    player.race_result = {
        ...result,
        disqualified: player.disqualified,
        reaction_time: player.reaction_time
    };

    console.log(
        "[RACE] Player finished:",
        player.username,
        "Disqualified:",
        player.disqualified,
        "Reaction:",
        player.reaction_time
    );

    broadcast(room, {
        type: "race_finished",
        player_id: client.id,
        username: player.username,
        data: player.race_result
    }, ws);

    sendRoomState(room);

    const allFinished = Array.from(room.players.values())
        .every(player => player.finished);

    if (allFinished) {

        const results = {
            room_code: room.code,
            race_index: room.race_index,
            players: getPlayerList(room),
            completed_at: Date.now()
        };

        broadcast(room, {
            type: "race_complete",
            results
        });

        console.log("[RACE] Both players finished:", room.code);
    }
}


// ==================================================
// CHAT
// ==================================================

function relayChatMessage(ws, data) {

    const client = clients.get(ws);

    if (!client || !client.room_code) return;

    const room = getRoom(client.room_code);

    if (!room) return;

    const messageData = data.data &&
        typeof data.data === "object" &&
        !Array.isArray(data.data)
        ? data.data
        : {};

    const messageText = cleanString(
        messageData.text,
        200
    );

    if (!messageText) return;

    broadcast(room, {
        type: "chat_message",
        player_id: client.id,
        username: client.username,
        data: {
            text: messageText
        },
        timestamp: Date.now()
    });
}


// ==================================================
// RESET RACE
// ==================================================

function resetRace(ws) {

    const client = clients.get(ws);

    if (!client || !client.room_code) return;

    const room = getRoom(client.room_code);

    if (!room) return;

    if (room.host_id !== client.id) {

        return send(ws, {
            type: "error",
            message: "Only the host can reset the race."
        });
    }

    if (!room.race_started) return;

    const allFinished = Array.from(room.players.values())
        .every(player => player.finished);

    if (!allFinished) {

        return send(ws, {
            type: "error",
            message: "Both players must finish before resetting."
        });
    }

    room.race_started = false;
    room.race_start_timestamp = 0;

    for (const player of room.players.values()) {
        resetPlayerRaceData(player);
    }

    broadcast(room, {
        type: "race_reset"
    });

    sendRoomState(room);

    console.log("[RACE] Reset complete:", room.code);
}


// ==================================================
// MESSAGE HANDLER
// ==================================================

function handleMessage(ws, rawMessage) {

    let data;

    try {
        data = JSON.parse(rawMessage);
    } catch {

        return send(ws, {
            type: "error",
            message: "Invalid JSON."
        });
    }

    if (!data || typeof data !== "object" ||
        Array.isArray(data)) {
        return;
    }

    const client = clients.get(ws);

    if (!client) return;

    switch (data.type) {

        case "set_username":
            setUsername(ws, data);
            break;

        case "create_room":
            createRoom(ws, data);
            break;

        case "join_room":
            joinRoom(ws, data);
            break;

        case "set_player_car":
            setPlayerCar(ws, data);
            break;

        case "set_race":
            setRace(ws, data);
            break;

        case "player_state":
            updatePlayerState(ws, data);
            break;

        case "player_ready":
            setPlayerReady(ws, data);
            break;

        case "start_race":
            startRace(ws);
            break;

        case "reset_race":
            resetRace(ws);
            break;

        case "leave_room":
            removePlayerFromRoom(ws);
            break;

        case "race_event":
            relayRaceEvent(ws, data);
            break;

        case "race_finished":
            finishRace(ws, data);
            break;

        case "chat_message":
            relayChatMessage(ws, data);
            break;

        case "ping":

            send(ws, {
                type: "pong",
                timestamp: Date.now(),
                server_timestamp: Date.now(),
                client_timestamp: data.client_timestamp || 0
            });

            break;

        default:

            send(ws, {
                type: "error",
                message: "Unknown message type."
            });
    }
}


// ==================================================
// CONNECTIONS
// ==================================================

wss.on("connection", ws => {

    const id = generatePlayerId();

    clients.set(ws, {

        id,
        username: "Player",
        room_code: null,
        last_seen: Date.now()
    });

    send(ws, {
        type: "connected",
        player_id: id,
        server_timestamp: Date.now()
    });

    console.log("[SERVER] New connection:", id);

    ws.on("message", message => {

        const client = clients.get(ws);

        if (client) {
            client.last_seen = Date.now();
        }

        handleMessage(ws, message.toString());
    });

    ws.on("close", () => {
        disconnectPlayer(ws);
    });

    ws.on("error", error => {

        console.log("[SERVER] WebSocket error:", error.message);

        disconnectPlayer(ws);
    });
});


// ==================================================
// STALE CONNECTION CLEANUP
// ==================================================

setInterval(() => {

    const now = Date.now();

    for (const [ws, client] of clients) {

        if (now - client.last_seen > PLAYER_TIMEOUT) {

            console.log(
                "[SERVER] Connection timed out:",
                client.id
            );

            ws.terminate();

            disconnectPlayer(ws);
        }

    }

}, 10000);


// ==================================================
// START SERVER
// ==================================================

server.listen(PORT, "0.0.0.0", () => {

    console.log(
        "Vortex Drag Racing Multiplayer server running on port " + PORT
    );

});
