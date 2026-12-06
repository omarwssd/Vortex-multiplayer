
const http = require("http");
const crypto = require("crypto");
const WebSocket = require("ws");

const PORT = process.env.PORT || 10000;

const MAX_PLAYERS_PER_ROOM = 2;
const MAX_MESSAGE_SIZE = 32 * 1024;
const PLAYER_TIMEOUT = 45000;
const MAX_STATE_RATE = 30;
const RACE_START_DELAY = 4000;
const MAX_USERNAME_LENGTH = 20;
const MAX_CAR_PATH_LENGTH = 200;
const HEARTBEAT_INTERVAL = 15000;

const rooms = new Map();
const clients = new Map();

const ALLOWED_RACE_EVENTS = [
    "staging",
    "reaction_time",
    "false_start",
    "launch",
    "race_points_checkpoint",
    "race_points_reaction",
    "race_points_finish",
    "tree_light"
];

const ALLOWED_CHECKPOINTS = [
    "60ft",
    "330ft",
    "1/8 Mile",
    "1/4 Mile",
    "1/2 Mile"
];

const TIE_THRESHOLD = 0.0005;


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


function getPlayerRole(room, player) {
    return player.id === room.host_id ? "HOST" : "JOINER";
}


function getPlayerList(room) {
    return Array.from(room.players.values()).map(player => ({
        player_id: player.id,
        username: player.username,
        is_host: player.id === room.host_id,
        role: getPlayerRole(room, player),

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
        race_completed: room.race_completed,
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
// STAGING DEBUG
// ==================================================

function logStagingState(room, reason = "") {
    console.log("");
    console.log("========== STAGING STATUS ==========");
    console.log("[STAGING] Room:", room.code);
    console.log("[STAGING] Reason:", reason);

    for (const player of room.players.values()) {
        console.log(
            `[STAGING] ${getPlayerRole(room, player)} | ` +
            `Username: ${player.username} | ` +
            `ID: ${player.id} | ` +
            `Car: ${player.car_name || "NONE"} | ` +
            `Staged: ${player.staged}`
        );
    }

    const bothStaged =
        room.players.size === MAX_PLAYERS_PER_ROOM &&
        Array.from(room.players.values()).every(p => p.staged);

    console.log("[STAGING] Both players staged:", bothStaged);
    console.log("====================================");
    console.log("");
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

    const leavingRole = getPlayerRole(room, player);

    room.players.delete(client.id);
    client.room_code = null;

    console.log(
        `[ROOM] ${leavingRole} left:`,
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

        console.log(
            "[ROOM] New host:",
            nextHost.username,
            nextHost.id
        );
    }

    // Only cancel a race if it is still active.
    // A completed race must keep its results.

    if (room.race_started && !room.race_completed) {
        room.race_started = false;
        room.race_completed = false;
        room.race_start_timestamp = 0;

        for (const remaining of room.players.values()) {
            resetPlayerRaceData(remaining);
        }

        broadcast(room, {
            type: "race_cancelled",
            reason: "A player left the race."
        });
    } else if (!room.race_started) {
        for (const remaining of room.players.values()) {
            remaining.ready = false;
            remaining.staged = false;
        }
    }

    logStagingState(room, "Player disconnected");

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
// CLEAN RACE RESULTS
// ==================================================

function cleanRaceResult(value) {
    if (!value || typeof value !== "object" ||
        Array.isArray(value)) {
        return {};
    }

    const result = {};

    const finishDistance = cleanString(
        value.finish_distance,
        30
    );

    if (ALLOWED_CHECKPOINTS.includes(finishDistance)) {
        result.finish_distance = finishDistance;
    }

    if (validNumber(value.total_time, 0, 3600)) {
        result.total_time = value.total_time;
    }

    if (value.distances &&
        typeof value.distances === "object" &&
        !Array.isArray(value.distances)) {

        result.distances = {};

        for (const distance of ALLOWED_CHECKPOINTS) {
            const seconds = value.distances[distance];

            if (validNumber(seconds, 0, 3600)) {
                result.distances[distance] = seconds;
            }
        }
    }

    return result;
}


// ==================================================
// DETERMINE RACE WINNER
// ==================================================

function determineRaceWinner(room) {
    const players = Array.from(room.players.values());

    const validPlayers = players.filter(player =>
        player.finished &&
        !player.disqualified &&
        player.race_result &&
        validNumber(player.race_result.total_time, 0, 3600)
    );

    // Nobody has a valid result.

    if (validPlayers.length === 0) {
        return {
            winner: null,
            is_tie: false,
            reason: "no_valid_finish"
        };
    }

    // Only one player has a valid result.

    if (validPlayers.length === 1) {
        const player = validPlayers[0];

        return {
            winner: {
                player_id: player.id,
                username: player.username,
                total_time: player.race_result.total_time,
                finish_distance: player.race_result.finish_distance || "",
                reaction_time: player.reaction_time
            },
            is_tie: false,
            reason: "only_one_valid_result"
        };
    }

    const first = validPlayers[0];
    const second = validPlayers[1];

    const firstTime = first.race_result.total_time;
    const secondTime = second.race_result.total_time;

    // Tie detection.

    if (Math.abs(firstTime - secondTime) < TIE_THRESHOLD) {
        return {
            winner: null,
            is_tie: true,
            reason: "equal_times"
        };
    }

    const winner = firstTime < secondTime ? first : second;

    return {
        winner: {
            player_id: winner.id,
            username: winner.username,
            total_time: winner.race_result.total_time,
            finish_distance: winner.race_result.finish_distance || "",
            reaction_time: winner.reaction_time
        },
        is_tie: false,
        reason: "fastest_time"
    };
}


// ==================================================
// AUTOMATIC RACE START
// ==================================================

function tryStartRace(room, reason = "unknown") {
    if (!room || room.race_started) {
        return false;
    }

    if (room.players.size !== MAX_PLAYERS_PER_ROOM) {
        console.log(
            `[RACE] Waiting for players: ${room.players.size}/2`
        );

        return false;
    }

    const playerList = Array.from(room.players.values());

    for (const player of playerList) {
        if (!player.car_scene) {
            console.log(
                `[RACE] Waiting for car: ${getPlayerRole(room, player)} | ` +
                player.username
            );

            return false;
        }
    }

    const notStaged = playerList.filter(player => !player.staged);

    if (notStaged.length > 0) {
        for (const player of notStaged) {
            console.log(
                `[RACE] Waiting for staging: ${getPlayerRole(room, player)} | ` +
                `Username: ${player.username} | ` +
                `ID: ${player.id} | ` +
                `Staged: ${player.staged}`
            );
        }

        return false;
    }

    // BOTH PLAYERS ARE STAGED.

    room.race_started = true;
    room.race_completed = false;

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
    console.log("[RACE] BOTH PLAYERS STAGED!");
    console.log("[RACE] AUTOMATIC RACE START");
    console.log("[RACE] Room:", room.code);
    console.log("[RACE] Trigger:", reason);

    for (const player of playerList) {
        console.log(
            `[RACE] ${getPlayerRole(room, player)} | ` +
            `${player.username} | ` +
            `${player.car_name} | STAGED`
        );
    }

    console.log("[RACE] Race index:", room.race_index);
    console.log("[RACE] Host:", room.host_id);
    console.log("[RACE] Shared timestamp:", room.race_start_timestamp);
    console.log("[RACE] Countdown delay:", RACE_START_DELAY, "ms");
    console.log("========================================");
    console.log("");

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
        race_completed: false,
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
    console.log("[ROOM] HOST:", client.username, client.id);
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

    console.log(
        "[ROOM] JOINER:",
        client.username,
        client.id,
        code
    );

    logStagingState(room, "Player joined");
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

    console.log("[PLAYER] Username set:", username, client.id);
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

        console.log(
            `[CAR] ${getPlayerRole(room, player)} changed car. ` +
            "Staging reset."
        );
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
        `[CAR] ${getPlayerRole(room, player)} registered:`,
        player.username,
        player.car_name,
        player.car_scene
    );

    logStagingState(room, "Car registered");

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

    if (room.race_started) {
        return send(ws, {
            type: "error",
            message: "You cannot change the race during an active race."
        });
    }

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

    logStagingState(room, "Race selection changed");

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

    const role = getPlayerRole(room, player);
    const cleanPayload = {};

    // STAGING

    if (eventName === "staging") {
        if (room.race_started) {
            console.log(
                "[STAGING] Ignored during active race:",
                role
            );

            return;
        }

        if (!player.car_scene) {
            return;
        }

        let staged = payload.staged;

        if (typeof staged !== "boolean") {
            staged = payload.is_staged;
        }

        if (typeof staged !== "boolean") {
            console.log(
                "[STAGING] INVALID PAYLOAD:",
                role,
                player.id,
                JSON.stringify(payload)
            );

            return;
        }

        player.staged = staged;

        cleanPayload.staged = staged;

        console.log(
            `[STAGING UPDATE] ${role} | ` +
            `Username: ${player.username} | ` +
            `ID: ${player.id} | ` +
            `Staged: ${staged} | ` +
            `Room: ${room.code}`
        );

        broadcast(room, {
            type: "race_event",
            player_id: player.id,
            data: {
                event: "staging",
                payload: cleanPayload
            },
            timestamp: Date.now()
        });

        sendRoomState(room);

        logStagingState(room, "Staging event received");

        tryStartRace(room, "both players staged");

        return;
    }

    // OTHER EVENTS REQUIRE ACTIVE RACE.

    if (!room.race_started || room.race_completed) {
        console.log(
            "[RACE EVENT] Ignored outside active race:",
            eventName
        );

        return;
    }

    // REACTION TIME

    if (eventName === "reaction_time" ||
        eventName === "race_points_reaction") {

        if (!validNumber(payload.seconds, 0, 30)) {
            return;
        }

        player.reaction_time = payload.seconds;

        cleanPayload.seconds = payload.seconds;

        console.log(
            `[REACTION] ${role}: ${payload.seconds}`
        );
    }

    // FALSE START

    else if (eventName === "false_start") {
        player.disqualified = true;

        cleanPayload.disqualified = true;

        console.log(`[FALSE START] ${role}`);
    }

    // LAUNCH

    else if (eventName === "launch") {
        const launched =
            typeof payload.launched === "boolean"
                ? payload.launched
                : true;

        player.launched = launched;

        cleanPayload.launched = launched;

        console.log(
            `[LAUNCH] ${role} | Launched: ${launched}`
        );
    }

    // CHECKPOINT TIMES

    else if (eventName === "race_points_checkpoint") {
        const distance = cleanString(payload.distance, 30);

        if (!ALLOWED_CHECKPOINTS.includes(distance)) {
            return;
        }

        if (!validNumber(payload.seconds, 0, 3600)) {
            return;
        }

        cleanPayload.distance = distance;
        cleanPayload.seconds = payload.seconds;

        console.log(
            `[CHECKPOINT] ${role} | ` +
            `${distance}: ${payload.seconds}`
        );
    }

    // FINISH INFORMATION RELAY

    else if (eventName === "race_points_finish") {
        const finishDistance = cleanString(
            payload.finish_distance,
            30
        );

        if (!ALLOWED_CHECKPOINTS.includes(finishDistance) ||
            !validNumber(payload.total_time, 0, 3600)) {
            return;
        }

        cleanPayload.finish_distance = finishDistance;
        cleanPayload.total_time = payload.total_time;

        console.log(
            `[RACE POINTS FINISH] ${role} | ` +
            `${finishDistance} | ${payload.total_time}`
        );
    }

    // TREE LIGHT SYNCHRONIZATION

    else if (eventName === "tree_light") {
        const index = payload.index;
        const visible = payload.visible;

        if (!Number.isInteger(index) || index < 0 || index > 20) {
            return;
        }

        if (typeof visible !== "boolean") {
            return;
        }

        cleanPayload.index = index;
        cleanPayload.visible = visible;

        console.log(
            `[TREE LIGHT] ${role} | ` +
            `Light ${index} | Visible: ${visible}`
        );
    }

    // RELAY EVENT TO BOTH PLAYERS

    broadcast(room, {
        type: "race_event",
        player_id: player.id,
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

    console.log("[RACE] Host requested start:", room.code);

    const started = tryStartRace(room, "host request");

    if (!started && !room.race_started) {
        const players = Array.from(room.players.values());

        for (const player of players) {
            if (!player.car_scene) {
                return send(ws, {
                    type: "error",
                    message: player.username +
                        " has not selected a car."
                });
            }

            if (!player.staged) {
                return send(ws, {
                    type: "error",
                    message: player.username +
                        " has not staged their car."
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

    if (!room || !room.race_started || room.race_completed) {
        return;
    }

    const player = room.players.get(client.id);

    if (!player || player.finished) {
        return;
    }

    // Sanitize results without removing checkpoint data.

    const result = cleanRaceResult(data.data);

    player.finished = true;

    // The server controls disqualification and reaction time.
    // A client cannot submit its own disqualification status.

    player.race_result = {
        ...result,
        disqualified: player.disqualified,
        reaction_time: player.reaction_time
    };

    console.log(
        `[RACE FINISH] ${getPlayerRole(room, player)} | ` +
        `${player.username} | ` +
        "Time:",
        player.race_result.total_time ?? "INVALID",
        "| Disqualified:",
        player.disqualified,
        "| Reaction:",
        player.reaction_time
    );

    // Tell the opponent this player has finished.

    broadcast(room, {
        type: "race_finished",
        player_id: client.id,
        username: player.username,
        data: player.race_result
    }, ws);

    sendRoomState(room);

    // Wait until both players submit their results.

    const allFinished = Array.from(room.players.values())
        .every(p => p.finished);

    if (!allFinished) {
        console.log(
            "[RACE] Waiting for remaining player:",
            room.code
        );

        return;
    }

    // LOCK THE RESULTS.
    // This prevents duplicate race_complete messages.

    room.race_completed = true;

    // SERVER DETERMINES THE WINNER.

    const winnerData = determineRaceWinner(room);

    const results = {
        room_code: room.code,
        race_index: room.race_index,

        players: getPlayerList(room),

        winner: winnerData.winner,

        winner_id: winnerData.winner
            ? winnerData.winner.player_id
            : "",

        winner_name: winnerData.winner
            ? winnerData.winner.username
            : "",

        is_tie: winnerData.is_tie,
        result_reason: winnerData.reason,

        completed_at: Date.now()
    };

    // Both players receive identical results.

    broadcast(room, {
        type: "race_complete",
        results: results
    });

    sendRoomState(room);

    if (winnerData.winner) {
        console.log("");
        console.log("========================================");
        console.log("[RACE] RACE COMPLETED!");
        console.log("[RACE] WINNER:", winnerData.winner.username);
        console.log("[RACE] WINNER ID:", winnerData.winner.player_id);
        console.log("[RACE] WINNING TIME:", winnerData.winner.total_time);
        console.log("[RACE] ROOM:", room.code);
        console.log("========================================");
        console.log("");
    } else if (winnerData.is_tie) {
        console.log("[RACE] RESULT: TIE");
    } else {
        console.log("[RACE] RESULT: NO VALID WINNER");
    }

    console.log("[RACE] Both players finished:", room.code);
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

    if (!room.race_started || !room.race_completed) {
        return send(ws, {
            type: "error",
            message: "The race must be completed before resetting."
        });
    }

    const allFinished = Array.from(room.players.values())
        .every(player => player.finished);

    if (!allFinished) {
        return send(ws, {
            type: "error",
            message: "Both players must finish before resetting."
        });
    }

    room.race_started = false;
    room.race_completed = false;
    room.race_start_timestamp = 0;

    for (const player of room.players.values()) {
        resetPlayerRaceData(player);
    }

    broadcast(room, {
        type: "race_reset"
    });

    sendRoomState(room);

    logStagingState(room, "Race reset");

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

    const client = {
        id,
        username: "Player",
        room_code: null,
        last_seen: Date.now()
    };

    clients.set(ws, client);

    ws.isAlive = true;

    send(ws, {
        type: "connected",
        player_id: id,
        server_timestamp: Date.now()
    });

    console.log("[SERVER] New connection:", id);

    ws.on("pong", () => {
        ws.isAlive = true;
        client.last_seen = Date.now();
    });

    ws.on("message", message => {
        client.last_seen = Date.now();
        ws.isAlive = true;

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
// WEBSOCKET HEARTBEAT
// ==================================================

const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
        if (ws.readyState !== WebSocket.OPEN) {
            continue;
        }

        if (ws.isAlive === false) {
            const client = clients.get(ws);

            console.log(
                "[SERVER] WebSocket heartbeat timeout:",
                client ? client.id : "Unknown"
            );

            ws.terminate();
            continue;
        }

        ws.isAlive = false;

        ws.ping();
    }
}, HEARTBEAT_INTERVAL);


// ==================================================
// STALE CONNECTION CLEANUP
// ==================================================

setInterval(() => {
    const now = Date.now();

    for (const [ws, client] of clients) {
        if (now - client.last_seen > PLAYER_TIMEOUT) {
            console.log(
                "[SERVER] Application timeout:",
                client.id
            );

            ws.terminate();
            disconnectPlayer(ws);
        }
    }
}, 10000);


// ==================================================
// SERVER SHUTDOWN
// ==================================================

server.on("close", () => {
    clearInterval(heartbeat);
});


// ==================================================
// START SERVER
// ==================================================

server.listen(PORT, "0.0.0.0", () => {
    console.log(
        "Vortex Drag Racing Multiplayer server running on port " +
        PORT
    );

    console.log("[SERVER] Maximum players per room:", MAX_PLAYERS_PER_ROOM);
    console.log("[SERVER] Race start delay:", RACE_START_DELAY);
    console.log("[SERVER] WebSocket heartbeat:", HEARTBEAT_INTERVAL);
    console.log("[SERVER] Race points synchronization: ENABLED");
    console.log("[SERVER] Tree light synchronization: ENABLED");
    console.log("[SERVER] Server-side winner detection: ENABLED");
});
