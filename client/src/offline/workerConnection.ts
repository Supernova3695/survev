// A Connection that talks to a game running in a Web Worker (offline mode)
// instead of a game server over a WebSocket.

import { type MapDefKey, MapDefs } from "../../../shared/defs/mapDefs.ts";
import { Connection, ConnectionState } from "../../../shared/net/connection.ts";

export type OfflineToWorker =
    | { type: "create"; teamMode: number; mapName: string; botCount: number; joinToken: string }
    | { type: "data"; data: ArrayBuffer }
    | { type: "close" };

export type OfflineFromWorker =
    | { type: "open" }
    | { type: "data"; data: ArrayBuffer }
    | { type: "close"; reason: string };

export const OFFLINE_URL_PREFIX = "offline://";

/** Builds the pseudo game URL that makes Game.tryJoinGame start an offline match. */
export function makeOfflineUrl(teamMode: number, mapName = "main", botCount = 0) {
    const params = new URLSearchParams({ teamMode: `${teamMode}`, map: mapName });
    if (botCount > 0) params.set("bots", `${botCount}`);
    return `${OFFLINE_URL_PREFIX}game?${params.toString()}`;
}

export function isOfflineUrl(url: string) {
    return url.startsWith(OFFLINE_URL_PREFIX);
}

export class WorkerConnection extends Connection {
    private worker: Worker;
    private _state = ConnectionState.Connecting;

    get state(): ConnectionState {
        return this._state;
    }

    get bufferedAmount(): number {
        return 0;
    }

    constructor(url: string, joinToken: string) {
        super();

        const params = new URL(url.replace(OFFLINE_URL_PREFIX, "http://offline/")).searchParams;
        const teamMode = Number(params.get("teamMode")) || 1;
        const mapName = params.get("map") || "main";
        // more teams need more bots to feel like a full match; big faction modes get filled up completely
        const mapDef = MapDefs[mapName as MapDefKey];
        const defaultBots = mapDef?.gameMode.factionMode
            ? mapDef.gameMode.maxPlayers - 1
            : teamMode === 1
            ? 29
            : 31;
        const botCount = Number(params.get("bots")) || defaultBots;

        this.worker = new Worker(new URL("./offlineWorker.ts", import.meta.url), {
            type: "module",
            name: "survev-offline-game",
        });

        this.worker.onmessage = (e: MessageEvent<OfflineFromWorker>) => {
            const msg = e.data;
            switch (msg.type) {
                case "open":
                    this._state = ConnectionState.Open;
                    this.onOpen();
                    break;
                case "data":
                    this.onMessage(msg.data);
                    break;
                case "close":
                    this.finish(1000, msg.reason);
                    break;
            }
        };
        this.worker.onerror = (e) => {
            console.error("Offline game worker error:", e.message);
            this.onError();
            this.finish(1011, "server_crashed");
        };

        this.post({ type: "create", teamMode, mapName, botCount, joinToken });
    }

    private post(msg: OfflineToWorker, transfer: Transferable[] = []) {
        this.worker.postMessage(msg, transfer);
    }

    private finish(code: number, reason: string) {
        if (this._state === ConnectionState.Closed) return;
        this._state = ConnectionState.Closed;
        this.worker.terminate();
        this.onClose(code, reason);
    }

    send(data: BufferSource): void {
        if (this._state !== ConnectionState.Open) return;
        let buf: ArrayBuffer;
        if (ArrayBuffer.isView(data)) {
            buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
        } else {
            buf = (data as ArrayBuffer).slice(0);
        }
        this.post({ type: "data", data: buf }, [buf]);
    }

    close(_reason?: string): void {
        if (this._state === ConnectionState.Closed) return;
        this.post({ type: "close" });
        this.finish(1000, "");
    }
}
