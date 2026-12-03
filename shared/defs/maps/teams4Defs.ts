import { GameConfig } from "../../gameConfig.ts";
import { util } from "../../utils/util.ts";
import type { MapDef } from "../mapDefs.ts";
import { Main, type PartialMapDef } from "./baseDefs.ts";

/**
 * 25v25v25v25: four factions of 25 (made of squads of 4) on the normal map.
 * Teams spawn in the four corners of the map; last team standing wins.
 */
const mapDef: PartialMapDef = {
    mapId: GameConfig.MapId.Teams4,
    desc: {
        name: "25v25v25v25",
        icon: "img/gui/star.svg",
        buttonCss: "btn-mode-faction",
        buttonText: "25v25v25v25",
    },
    gameMode: {
        maxPlayers: 100,
        factionMode: true,
        factions: 4,
    },
};

export const Teams4 = util.mergeDeep({}, Main, mapDef) as MapDef;
