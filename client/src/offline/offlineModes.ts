// Game modes offered in the "Play vs Bots" menu on the home screen.

import { type MapDefKey, MapDefs } from "../../../shared/defs/mapDefs.ts";
import { TeamMode } from "../../../shared/gameConfig.ts";

export interface BotMatchMode {
    label: string;
    mapName: MapDefKey;
    teamMode: TeamMode;
}

export const BOT_MATCH_MODES: BotMatchMode[] = [
    { label: "Solo", mapName: "main", teamMode: TeamMode.Solo },
    { label: "Duo", mapName: "main", teamMode: TeamMode.Duo },
    { label: "Squad", mapName: "main", teamMode: TeamMode.Squad },
    { label: "50v50", mapName: "faction", teamMode: TeamMode.Squad },
    { label: "25v25v25v25", mapName: "faction_multi", teamMode: TeamMode.Squad },
    { label: "Winter 25v25v25v25", mapName: "faction_multi_snow", teamMode: TeamMode.Squad },
    { label: "Woods (Solo)", mapName: "woods", teamMode: TeamMode.Solo },
    { label: "Desert (Solo)", mapName: "desert", teamMode: TeamMode.Solo },
    { label: "Savannah (Solo)", mapName: "savannah", teamMode: TeamMode.Solo },
    { label: "Snow (Solo)", mapName: "snow", teamMode: TeamMode.Solo },
    { label: "Potato (Solo)", mapName: "potato", teamMode: TeamMode.Solo },
];

/**
 * Most players an offline match can hold, on any map (the worker raises the map's own limit to fit).
 * Hard ceiling is 255: faction modes send every player's status in one list with an 8 bit length.
 */
export const MAX_MATCH_PLAYERS = 200;

/** Most bots a mode can hold (everyone but the human player). */
export function maxBotsFor(_mapName: string): number {
    return MAX_MATCH_PLAYERS - 1;
}

/** Bot count used when the player doesn't pick one: a full lobby feel without melting the CPU. */
export function defaultBotsFor(mapName: string, teamMode: number): number {
    const def = MapDefs[mapName as MapDefKey];
    if (def?.gameMode.factionMode) return Math.max(1, def.gameMode.maxPlayers - 1);
    return teamMode === TeamMode.Solo ? 29 : 31;
}
