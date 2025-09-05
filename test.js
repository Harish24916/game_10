const express = require("express");
const app = express();
const path = require("path");
const http = require("http");
const socketIo = require("socket.io");

const server = http.createServer(app);
const io = socketIo(server);

app.use(express.static(path.resolve("")));

// Game state storage
const rooms = new Map();

// Generate a random room ID
function generateRoomId() {
    return Math.random().toString(36).substring(2, 8).toUpperCase();
}

// Calculate the results of a round
function calculateRoundResults(room) {
    const guesses = room.guesses;
    const playerIds = Object.keys(guesses);
    
    if (playerIds.length === 0) return null;
    
    // Calculate average
    const sum = playerIds.reduce((acc, id) => acc + guesses[id], 0);
    const average = sum / playerIds.length;
    const target = average * 0.8;
    
    // Find closest guess
    let winnerId = null;
    let closestDiff = Infinity;
    let winningGuess = 0;
    
    for (const [playerId, guess] of Object.entries(guesses)) {
        const diff = Math.abs(guess - target);
        if (diff < closestDiff) {
            closestDiff = diff;
            winnerId = playerId;
            winningGuess = guess;
        }
    }
    
    // Update scores
    const scores = room.scores;
    for (const playerId of playerIds) {
        if (scores[playerId] <= -10) continue; // Skip eliminated players
        
        if (playerId === winnerId) {
            scores[playerId] += 1;
        } else {
            scores[playerId] -= 1;
        }
    }
    
    // Check for final round (duel)
    const activePlayers = room.players.filter(p => scores[p.id] > -10);
    if (activePlayers.length === 2) {
        const [p1, p2] = activePlayers;
        
        // Apply special duel rules
        if (guesses[p1.id] === 0 && guesses[p2.id] === 100) {
            scores[p2.id] += 2;
            scores[p1.id] -= 2;
            winnerId = p2.id;
            winningGuess = 100;
        } else if (guesses[p1.id] === 100 && guesses[p2.id] === 0) {
            scores[p1.id] += 2;
            scores[p2.id] -= 2;
            winnerId = p1.id;
            winningGuess = 100;
        } else if (guesses[p1.id] === guesses[p2.id]) {
            scores[p1.id] -= 1;
            scores[p2.id] -= 1;
            // In case of tie, no one gets the point
            winnerId = null;
        }
    }
    
    return {
        average,
        target,
        winnerId,
        winningGuess,
        scores
    };
}

// Socket.IO connection handling
io.on("connection", (socket) => {
    console.log("User connected:", socket.id);
    
    // Create a new room
    socket.on("create-room", (data) => {
        const roomId = generateRoomId();
        const room = {
            id: roomId,
            password: data.password,
            host: socket.id,
            players: [{ id: socket.id, name: data.playerName, isHost: true }],
            scores: { [socket.id]: 0 },
            status: "waiting"
        };
        
        rooms.set(roomId, room);
        socket.join(roomId);
        
        socket.emit("room-created", { 
            roomId, 
            players: room.players 
        });
    });
    
    // Join an existing room
    socket.on("join-room", (data) => {
        const room = rooms.get(data.roomId);
        
        if (!room) {
            socket.emit("error", { message: "Room not found" });
            return;
        }
        
        if (room.password !== data.password) {
            socket.emit("error", { message: "Incorrect password" });
            return;
        }
        
        if (room.status !== "waiting") {
            socket.emit("error", { message: "Game already in progress" });
            return;
        }
        
        // Add player to room
        room.players.push({ id: socket.id, name: data.playerName, isHost: false });
        room.scores[socket.id] = 0;
        socket.join(room.id);
        
        socket.emit("room-joined", { 
            roomId: room.id, 
            players: room.players 
        });
        
        // Notify other players
        socket.to(room.id).emit("player-joined", { 
            players: room.players 
        });
    });
    
    // Start the game
    socket.on("start-game", () => {
        // Find the room this socket is in
        let roomId;
        for (const [id, room] of rooms.entries()) {
            if (room.players.some(p => p.id === socket.id)) {
                roomId = id;
                break;
            }
        }
        
        if (!roomId) return;
        
        const room = rooms.get(roomId);
        if (room.host !== socket.id) return; // Only host can start the game
        
        room.status = "playing";
        room.round = 1;
        room.guesses = {};
        
        // Generate random number for the round
        const randomNumber = Math.floor(Math.random() * 101);
        room.currentRandomNumber = randomNumber;
        
        // Start round timer
        room.timeLeft = 60;
        room.timer = setInterval(() => {
            room.timeLeft--;
            io.to(roomId).emit("round-update", { timeLeft: room.timeLeft });
            
            if (room.timeLeft <= 0) {
                clearInterval(room.timer);
                endRound(room);
            }
        }, 1000);
        
        io.to(roomId).emit("game-started", { 
            randomNumber,
            scores: room.scores
        });
    });
    
    // Submit a guess
    socket.on("submit-guess", (data) => {
        // Find the room this socket is in
        let roomId;
        for (const [id, room] of rooms.entries()) {
            if (room.players.some(p => p.id === socket.id)) {
                roomId = id;
                break;
            }
        }
        
        if (!roomId) return;
        
        const room = rooms.get(roomId);
        room.guesses[socket.id] = data.guess;
        
        // Check if all players have submitted their guesses
        const activePlayers = room.players.filter(p => room.scores[p.id] > -10);
        if (Object.keys(room.guesses).length === activePlayers.length) {
            clearInterval(room.timer);
            endRound(room);
        }
    });
    
    // End the current round and calculate results
    function endRound(room) {
        const results = calculateRoundResults(room);
        
        if (!results) return;
        
        const winner = room.players.find(p => p.id === results.winnerId);
        
        io.to(room.id).emit("round-ended", {
            average: results.average,
            target: results.target,
            winnerId: results.winnerId,
            winnerName: winner ? winner.name : "No one",
            winningGuess: results.winningGuess,
            scores: results.scores
        });
        
        room.scores = results.scores;
        
        // Check if game is over
        const activePlayers = room.players.filter(p => room.scores[p.id] > -10);
        if (activePlayers.length <= 1) {
            const winner = activePlayers[0] || null;
            io.to(room.id).emit("game-ended", {
                winner: winner ? winner.name : "No one",
                scores: room.scores
            });
            room.status = "finished";
        }
    }
    
    // Start next round
    socket.on("next-round", () => {
        // Find the room this socket is in
        let roomId;
        for (const [id, room] of rooms.entries()) {
            if (room.players.some(p => p.id === socket.id)) {
                roomId = id;
                break;
            }
        }
        
        if (!roomId) return;
        
        const room = rooms.get(roomId);
        if (room.host !== socket.id) return; // Only host can start next round
        
        room.round++;
        room.guesses = {};
        
        // Generate random number for the round
        const randomNumber = Math.floor(Math.random() * 101);
        room.currentRandomNumber = randomNumber;
        
        // Start round timer
        room.timeLeft = 60;
        room.timer = setInterval(() => {
            room.timeLeft--;
            io.to(roomId).emit("round-update", { timeLeft: room.timeLeft });
            
            if (room.timeLeft <= 0) {
                clearInterval(room.timer);
                endRound(room);
            }
        }, 1000);
        
        io.to(roomId).emit("next-round", { 
            round: room.round,
            randomNumber,
            scores: room.scores
        });
    });
    
    // Handle player disconnection
    socket.on("disconnect", () => {
        console.log("User disconnected:", socket.id);
        
        // Find and remove the player from their room
        for (const [roomId, room] of rooms.entries()) {
            const playerIndex = room.players.findIndex(p => p.id === socket.id);
            
            if (playerIndex !== -1) {
                // If host disconnected, assign new host or close room
                if (room.host === socket.id) {
                    if (room.players.length > 1) {
                        // Assign new host
                        const newHost = room.players.find(p => p.id !== socket.id);
                        room.host = newHost.id;
                        newHost.isHost = true;
                    } else {
                        // Close the room if only host was there
                        rooms.delete(roomId);
                        return;
                    }
                }
                
                // Remove player from room
                room.players.splice(playerIndex, 1);
                delete room.scores[socket.id];
                
                // Notify other players
                socket.to(roomId).emit("player-left", { players: room.players });
                
                // If game is in progress and no players left, end game
                if (room.players.length === 0) {
                    clearInterval(room.timer);
                    rooms.delete(roomId);
                }
                
                break;
            }
        }
    });
    
    // Handle player leaving room voluntarily
    socket.on("leave-room", () => {
        // Find and remove the player from their room
        for (const [roomId, room] of rooms.entries()) {
            const playerIndex = room.players.findIndex(p => p.id === socket.id);
            
            if (playerIndex !== -1) {
                // If host left, assign new host
                if (room.host === socket.id) {
                    if (room.players.length > 1) {
                        // Assign new host
                        const newHost = room.players.find(p => p.id !== socket.id);
                        room.host = newHost.id;
                        newHost.isHost = true;
                    } else {
                        // Close the room if only host was there
                        rooms.delete(roomId);
                        return;
                    }
                }
                
                // Remove player from room
                room.players.splice(playerIndex, 1);
                delete room.scores[socket.id];
                
                // Notify other players
                socket.to(roomId).emit("player-left", { players: room.players });
                
                break;
            }
        }
        
        socket.leaveAll();
    });
});

app.get("/", (req, res) => {
    return res.sendFile("index.html");
});

server.listen(3000, () => {
    console.log("Server running on port 3000");
});