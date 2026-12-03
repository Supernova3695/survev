// Runs a full server-side Game inside a Web Worker so the game can be played
// without any backend, against bots. Talks to the page through WorkerConnection.

import { Config } from "../../../server/src/config.ts";
import type { Client } from "../../../server/src/game/client.ts";
import { Game } from "../../../server/src/game/game.ts";
import { ClientSocket } from "../../../server/src/game/socket.ts";
import { type MapDefKey, MapDefs } from "../../../shared/defs/mapDefs.ts";
import type { TeamMode } from "../../../shared/gameConfig.ts";
import type { GameWsDisconnectReason } from "../../../shared/types/api.ts";
import { OfflineBotManager } from "./offlineBots.ts";
import type { OfflineFromWorker, OfflineToWorker } from "./workerConnection.ts";

function post(msg: OfflineFromWorker, transfer: Transferable[] = []) {
    (self as unknown as Worker).postMessage(msg, transfer);
}

class WorkerSocket extends ClientSocket<Client> {
    _closed = false;

    ip(): string {
        return "127.0.0.1";
    }

    closed(): boolean {
        return this._closed;
    }

    send(data: Uint8Array<ArrayBuffer>): void {
        if (this._closed) return;
        // copy since the server reuses its stream buffers
        const buf = data.slice().buffer;
        post({ type: "data", data: buf }, [buf]);
    }

    close(reason?: GameWsDisconnectReason): void {
        if (this._closed) return;
        this._closed = true;
        post({ type: "close", reason: reason ?? "" });
    }
}

let game: Game | undefined;
let bots: OfflineBotManager | undefined;
let botCount = 0;
let playerJoined = false;
const socket = new WorkerSocket();
const intervals: ReturnType<typeof setInterval>[] = [];

function shutdown() {
    for (const i of intervals) clearInterval(i);
    intervals.length = 0;
    if (game && !game.stopped) game.stop();
}

self.onmessage = (e: MessageEvent<OfflineToWorker>) => {
    const msg = e.data;
    switch (msg.type) {
        case "create": {
            if (game) return;
            const createStart = performance.now();
            // let bot matches go past the map's normal player limit (e.g. 100 for 25v25v25v25).
            // the worker has its own copy of the map defs, so this only affects this match
            const mapDef = MapDefs[msg.mapName as MapDefKey];
            if (mapDef && msg.botCount + 1 > mapDef.gameMode.maxPlayers) {
                mapDef.gameMode.maxPlayers = msg.botCount + 1;
            }
            game = new Game(`offline-${Date.now().toString(16)}`, {
                teamMode: msg.teamMode as TeamMode,
                mapName: msg.mapName as MapDefKey,
            });
            console.log(
                `[offline] created ${msg.mapName} game (${msg.botCount} bots, level ${msg.botLevel}) in ${
                    Math.round(performance.now() - createStart)
                }ms`,
            );
            botCount = msg.botCount;
            bots = new OfflineBotManager(game, msg.botLevel);

            game.joinTokens.set(msg.joinToken, {
                type: "join",
                expiresAt: Number.MAX_SAFE_INTEGER,
                data: {
                    userId: null,
                    findGameIp: "127.0.0.1",
                    groupData: { autoFill: true, playerCount: 1, groupHashToJoin: "" },
                },
            });

            // big lobbies (over 100 players) cost more than a 60 tps budget allows in a browser,
            // so tick less often; the game uses real elapsed time per tick so speed stays the same
            const tickRate = msg.botCount + 1 > 100 ? 30 : Config.gameTps;
            let lastTick = performance.now();
            intervals.push(
                setInterval(() => {
                    if (!game) return;
                    const now = performance.now();
                    const dt = Math.min((now - lastTick) / 1000, 1 / 8);
                    lastTick = now;
                    bots?.update(dt);
                    game.update();
                    if (game.stopped) {
                        socket.close();
                        shutdown();
                    }
                }, 1000 / tickRate),
                setInterval(() => game?.netSync(), 1000 / Config.netSyncTps),
            );

            post({ type: "open" });
            break;
        }
        case "data": {
            if (!game) return;
            game.clientBarn.handleMsg(msg.data, socket);
            // add bots once the human has joined so everyone spawns together
            if (!playerJoined && socket.getUserData()) {
                playerJoined = true;
                const botsStart = performance.now();
                bots?.addBots(botCount);
                console.log(
                    `[offline] added ${bots?.bots.length} bots in ${Math.round(performance.now() - botsStart)}ms`,
                );
            }
            break;
        }
        case "close": {
            if (game && !socket._closed) {
                socket._closed = true;
                game.clientBarn.handleSocketClose(socket);
            }
            shutdown();
            break;
        }
    }
};
