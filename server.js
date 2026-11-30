
const http = require("http");
const crypto = require("crypto");
const WebSocket = require("ws");

const PORT = process.env.PORT || 10000;

const MAX_PLAYERS_PER_ROOM = 6;
const MAX_MESSAGE_SIZE = 32 * 1024;
const PLAYER_TIMEOUT = 30000;
const MAX_STATE_RATE = 30;

const rooms = new Map();
const clients = new Map();

const server = http.createServer((req, res) => {
    if (req.url === "/") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
            name: "Vortex Drag Racing Multiplayer",
            status: "online",
            rooms: rooms.size,
            players: clients.size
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

function send(ws, data) {
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(data));
    }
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
        race_index: player.race_index,
        ready: player.ready,
        car_state: player.car_state
    }));
}

function sendRoomState(room) {
    broadcast(room, {
        type: "room_state",
        room_code: room.code,
        host_id: room.host_id,
        race_index: room.race_index,
        players: getPlayerList(room)
    });
}

function removePlayer(ws) {
    const client = clients.get(ws);

    if (!client) return;

    clients.delete(ws);

    if (!client.room_code) return;

    const room = getRoom(client.room_code);

    if (!room) return;

    room.players.delete(client.id);

    console.log(
        "Player disconnected:",
        client.id,
        "Room:",
        room.code
    );

    broadcast(room, {
        type: "player_left",
        player_id: client.id,
        username: client.username
    });

    if (room.players.size === 0) {
        rooms.delete(room.code);

        console.log("Room deleted:", room.code);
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

    sendRoomState(room);
}

function validateCode(code) {
    return typeof code === "string" &&
        /^[A-Z0-9]{4,12}$/.test(code);
}

function createRoom(ws, data) {
    const client = clients.get(ws);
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
        race_started: false
    };

    rooms.set(code, room);

    client.room_code = code;

    room.players.set(client.id, {
        id: client.id,
        ws,
        username: client.username,
        race_index: raceIndex,
        ready: false,
        car_state: null,
        last_state_time: 0
    });

    send(ws, {
        type: "room_created",
        room_code: code,
        player_id: client.id,
        host_id: room.host_id,
        race_index: room.race_index
    });

    sendRoomState(room);

    console.log("Room created:", code);
}

function joinRoom(ws, data) {
    const client = clients.get(ws);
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
            message: "Room is full."
        });
    }

    const player = {
        id: client.id,
        ws,
        username: client.username,
        race_index: room.race_index,
        ready: false,
        car_state: null,
        last_state_time: 0
    };

    client.room_code = code;

    room.players.set(client.id, player);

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

    console.log("Player joined:", client.id, "Room:", code);
}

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

    if (!state || typeof state !== "object" || Array.isArray(state)) {
        return;
    }

    const allowed = [
        "position",
        "rotation",
        "linear_velocity",
        "angular_velocity",
        "steering",
        "engine_rpm",
        "gear",
        "throttle",
        "brake",
        "is_nitro"
    ];

    const cleanState = {};

    for (const key of allowed) {
        if (state[key] !== undefined) {
            cleanState[key] = state[key];
        }
    }

    player.car_state = cleanState;

    broadcast(room, {
        type: "player_state",
        player_id: client.id,
        state: cleanState,
        timestamp: now
    }, ws);
}

function setPlayerReady(ws, data) {
    const client = clients.get(ws);

    if (!client || !client.room_code) return;

    const room = getRoom(client.room_code);

    if (!room) return;

    const player = room.players.get(client.id);

    if (!player) return;

    player.ready = data.ready === true;

    broadcast(room, {
        type: "player_ready",
        player_id: client.id,
        ready: player.ready
    });

    sendRoomState(room);
}

function startRace(ws) {
    const client = clients.get(ws);

    if (!client || !client.room_code) return;

    const room = getRoom(client.room_code);

    if (!room) return;

    if (room.host_id !== client.id) {
        return send(ws, {
            type: "error",
            message: "Only the host can start the race."
        });
    }

    if (room.race_started) return;

    room.race_started = true;

    broadcast(room, {
        type: "race_started",
        room_code: room.code,
        race_index: room.race_index,
        host_id: room.host_id,
        players: getPlayerList(room),
        start_timestamp: Date.now() + 3000
    });
}

function relayGameMessage(ws, data) {
    const client = clients.get(ws);

    if (!client || !client.room_code) return;

    const room = getRoom(client.room_code);

    if (!room) return;

    const allowedTypes = [
        "race_countdown",
        "race_finished",
        "chat_message"
    ];

    if (!allowedTypes.includes(data.type)) return;

    if (data.type === "race_countdown" &&
        room.host_id !== client.id) {
        return;
    }

    broadcast(room, {
        type: data.type,
        player_id: client.id,
        data: data.data || {}
    }, ws);
}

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

    if (!data || typeof data !== "object") return;

    const client = clients.get(ws);

    if (!client) return;

    switch (data.type) {
        case "create_room":
            createRoom(ws, data);
            break;

        case "join_room":
            joinRoom(ws, data);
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

        case "leave_room":
            removePlayer(ws);
            break;

        case "race_countdown":
        case "race_finished":
        case "chat_message":
            relayGameMessage(ws, data);
            break;

        case "ping":
            send(ws, {
                type: "pong",
                timestamp: Date.now()
            });
            break;

        default:
            send(ws, {
                type: "error",
                message: "Unknown message type."
            });
    }
}

wss.on("connection", (ws) => {
    const id = generatePlayerId();

    clients.set(ws, {
        id,
        username: "Player",
        room_code: null,
        last_seen: Date.now()
    });

    send(ws, {
        type: "connected",
        player_id: id
    });

    console.log("New connection:", id);

    ws.on("message", (message) => {
        const client = clients.get(ws);

        if (client) {
            client.last_seen = Date.now();
        }

        handleMessage(ws, message.toString());
    });

    ws.on("close", () => {
        removePlayer(ws);
    });

    ws.on("error", (error) => {
        console.log("WebSocket error:", error.message);
        removePlayer(ws);
    });
});

// Remove stale connections.
setInterval(() => {
    const now = Date.now();

    for (const [ws, client] of clients) {
        if (now - client.last_seen > PLAYER_TIMEOUT) {
            ws.terminate();
            removePlayer(ws);
        }
    }
}, 10000);

server.listen(PORT, "0.0.0.0", () => {
    console.log("Vortex multiplayer server running on port " + PORT);
});
