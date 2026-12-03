import { GameConfig } from "../../gameConfig.ts";
import { util } from "../../utils/util.ts";
import type { MapDef } from "../mapDefs.ts";
import type { PartialMapDef } from "./baseDefs.ts";
import { Faction } from "./factionDefs.ts";

/**
 * 25v25v25v25: four factions of 25 (made of squads of 4).
 *
 * Everything comes from the 50v50 faction mode (map generation, loot, promotions / roles,
 * airstrikes, airdrops and golden airdrops), except that there is no river splitting the map in two:
 * each team spawns in its own corner instead. Teams 3 (green) and 4 (yellow) get recolored
 * versions of the red/blue faction outfits (see EXTRA_FACTION_TEAMS in outfitDefs.ts).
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

export const Teams4 = util.mergeDeep({}, Faction, mapDef) as MapDef;
