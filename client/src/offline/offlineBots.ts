// Server-side bot AI for offline mode.
// Bots are real players in the server Game (with a no-op socket); every tick we
// build an InputMsg for them and feed it through player.handleInput, the same path
// a human's inputs take, so they obey all the normal game rules.
//
// Bot level (1-10) scales reaction time, aim accuracy, target leading, aim turn speed,
// bullet dodging, healing discipline, looting priorities and tactical decisions.

import type { Client } from "../../../server/src/game/client.ts";
import type { Game } from "../../../server/src/game/game.ts";
import type { Loot } from "../../../server/src/game/objects/loot.ts";
import type { Obstacle } from "../../../server/src/game/objects/obstacle.ts";
import type { Player } from "../../../server/src/game/objects/player.ts";
import { NoOpSocket } from "../../../server/src/game/socket.ts";
import type { BulletDef } from "../../../shared/defs/gameObjects/bulletDefs.ts";
import type { GunDef } from "../../../shared/defs/gameObjects/gunDefs.ts";
import type { MeleeDef } from "../../../shared/defs/gameObjects/meleeDefs.ts";
import { MeleeDefs } from "../../../shared/defs/gameObjects/meleeDefs.ts";
import { OutfitDefs } from "../../../shared/defs/gameObjects/outfitDefs.ts";
import { UnlockDefs } from "../../../shared/defs/gameObjects/unlockDefs.ts";
import type { ObstacleDef } from "../../../shared/defs/mapObjects/obstacles/obstacleDefs.ts";
import { GameObjectDefs, MapObjectDefs } from "../../../shared/defs/register.ts";
import { GameConfig, GasMode } from "../../../shared/gameConfig.ts";
import * as net from "../../../shared/net/net.ts";
import { ObjectType } from "../../../shared/net/objectSerializeFns.ts";
import { collider } from "../../../shared/utils/collider.ts";
import { math } from "../../../shared/utils/math.ts";
import { util } from "../../../shared/utils/util.ts";
import { v2, type Vec2 } from "../../../shared/utils/v2.ts";

const BOT_NAMES = [
    "Ace",
    "Blaze",
    "Bolt",
    "Cobra",
    "Comet",
    "Dash",
    "Echo",
    "Falcon",
    "Frost",
    "Ghost",
    "Hawk",
    "Jinx",
    "Kilo",
    "Lynx",
    "Mako",
    "Nova",
    "Onyx",
    "Pike",
    "Quill",
    "Raven",
    "Rex",
    "Rogue",
    "Sable",
    "Scout",
    "Shade",
    "Slate",
    "Spike",
    "Storm",
    "Talon",
    "Viper",
    "Volt",
    "Wolf",
    "Wren",
    "Zed",
    "Zephyr",
    "Jade",
    "Ember",
    "Flint",
    "Gale",
    "Ivy",
];

const outfits = Object.keys(OutfitDefs).filter((o) => UnlockDefs.unlock_default.unlocks.includes(o));
const melees = Object.keys(MeleeDefs).filter((m) => UnlockDefs.unlock_default.unlocks.includes(m));

const { WeaponSlot, Input } = GameConfig;
const GUN_SLOTS = [WeaponSlot.Primary, WeaponSlot.Secondary];
const SCOPES = ["1xscope", "2xscope", "4xscope", "8xscope", "15xscope"];

/**
 * Bot mastery per level. Each row has one value per level, 1 → 10.
 *
 * Rough intent:
 *   1-2  beginner: slow to react, sprays wide, walks straight at you, barely heals, no teamwork
 *   3-4  casual: decent loot sense, heals, starts dodging and backing off when hurt
 *   5-6  average: leads targets, swaps guns, uses cover, follows squad calls, flanks
 *   7-8  skilled: quick and accurate, dodges most shots, fights smart when outnumbered
 *   9-10 expert: near-instant reactions, tight aim, full teamwork; 10 is meant to be hard
 */
const LEVEL_TABLE = {
    // --- reflexes & aim ------------------------------------------------------
    /** seconds before reacting to a newly spotted enemy */
    reaction: [0.85, 0.72, 0.6, 0.5, 0.42, 0.34, 0.26, 0.19, 0.13, 0.08],
    /** seconds between decisions */
    thinkInterval: [0.45, 0.4, 0.35, 0.3, 0.26, 0.22, 0.18, 0.14, 0.11, 0.08],
    /** aim error radius (world units) at 10 units of distance */
    aimError: [4.5, 3.7, 3.0, 2.45, 2.0, 1.6, 1.2, 0.85, 0.55, 0.3],
    /** 0..1, how well the bot leads moving targets */
    lead: [0, 0.1, 0.25, 0.4, 0.55, 0.65, 0.75, 0.85, 0.93, 1],
    /** max aim rotation speed (radians/sec) */
    turnSpeed: [2.5, 3.5, 4.8, 6.2, 7.6, 9.2, 11.5, 14.5, 18, 24],
    /** extra random delay between taps with semi-auto guns */
    tapDelay: [0.5, 0.4, 0.32, 0.25, 0.18, 0.13, 0.08, 0.05, 0.02, 0],
    /**
     * 0..1 chance of pacing shots at range so the gun's recoil resets between them
     * (a shot after a full recoil reset has no spread at all)
     */
    pacing: [0, 0, 0, 0.1, 0.25, 0.4, 0.55, 0.7, 0.85, 1],
    /** 0..1 chance of standing still for the instant of a shot at range (moving adds spread) */
    plantToShoot: [0, 0, 0, 0, 0, 0.2, 0.4, 0.6, 0.8, 1],
    /** how far the bot notices enemies */
    sight: [26, 30, 33, 36, 39, 42, 45, 48, 51, 54],

    // --- movement in fights --------------------------------------------------------
    /** 0..1 chance per check of noticing and sidestepping a bullet */
    dodge: [0, 0, 0.1, 0.2, 0.28, 0.38, 0.5, 0.64, 0.8, 0.95],
    /** 0..1 chance of noticing an enemy grenade and running */
    grenadeSense: [0, 0.2, 0.35, 0.5, 0.6, 0.7, 0.8, 0.88, 0.95, 1],
    /** how hard the bot strafes while shooting (0..1) */
    strafe: [0.3, 0.4, 0.5, 0.6, 0.68, 0.76, 0.84, 0.9, 0.95, 1],
    /** multiplier on time between strafe direction changes (lower = jukier) */
    strafePeriod: [1.7, 1.55, 1.4, 1.25, 1.12, 1.0, 0.92, 0.85, 0.8, 0.75],
    /** 0..1, how well the bot keeps its gun's ideal fighting distance */
    spacing: [0, 0.1, 0.2, 0.32, 0.45, 0.55, 0.65, 0.75, 0.88, 1],
    /** sideways zig-zag when rushing with melee */
    meleeZig: [0, 0, 0.1, 0.15, 0.22, 0.28, 0.33, 0.38, 0.44, 0.5],

    // --- targeting -----------------------------------------------------------------
    /** how strongly the bot prefers weakened enemies */
    finisher: [0, 0.01, 0.02, 0.035, 0.05, 0.065, 0.08, 0.095, 0.11, 0.12],
    /** how much the bot avoids wasting time on downed enemies when others are around */
    downedPenalty: [16, 15, 14, 13, 12, 11, 10, 9, 8, 7],

    // --- survival --------------------------------------------------------------------
    /** health below which the bot heals when safe */
    healAt: [30, 38, 45, 52, 58, 64, 70, 75, 80, 85],
    /** health below which the bot disengages to heal (0 = fights to the death) */
    retreatAt: [0, 0, 15, 20, 24, 27, 30, 32, 34, 35],
    /** boost level the bot tops up to with soda/pills (0 = never uses boosts) */
    boostTarget: [0, 0, 25, 35, 45, 55, 62, 70, 75, 80],
    /** backs off below this health when outnumbered by one (0 = never) */
    outnumberedAt: [0, 0, 0, 30, 35, 40, 44, 47, 50, 52],
    /** backs off below this health when outnumbered by two or more (0 = never) */
    swarmedAt: [0, 0, 0, 45, 50, 55, 59, 63, 66, 68],

    // --- looting -------------------------------------------------------------------------
    /** how far the bot looks for loot */
    lootRange: [18, 20, 23, 26, 28, 30, 33, 36, 38, 40],
    /** how far the bot goes to break open crates */
    crateRange: [8, 10, 12, 15, 17, 19, 21, 24, 26, 28],

    // --- teamwork ------------------------------------------------------------------------
    /** score bonus per teammate already shooting an enemy (focus fire) */
    focusFire: [0, 0, 1, 2, 3, 4, 5, 6, 7, 8],
    /** how far the bot goes to help a teammate's fight (0 = doesn't) */
    assistRange: [0, 0, 25, 30, 35, 40, 44, 48, 52, 55],
} as const;

/** Abilities that switch on from a given level. */
const UNLOCK_LEVEL = {
    /** picks up a downed teammate */
    revives: 2,
    /** sends pings and team emotes, answers teammates' "danger" pings */
    pings: 2,
    /** values loot by usefulness instead of just grabbing the closest item */
    smartLoot: 3,
    /** heads into the next safe zone before the gas starts closing */
    zoneAware: 3,
    /** tops up magazines whenever nothing is happening */
    topOffReload: 4,
    /** swaps to the other gun instead of reloading mid fight */
    quickSwap: 5,
    /** spreads around a target teammates are shooting */
    flanks: 5,
    /** stays in to finish a nearly dead enemy instead of retreating */
    finishesKills: 7,
} as const;

export const MIN_BOT_LEVEL = 1;
export const MAX_BOT_LEVEL = 10;

type LevelStats = { -readonly [K in keyof typeof LEVEL_TABLE]: number };
type Unlocks = { -readonly [K in keyof typeof UNLOCK_LEVEL]: boolean };

/** Everything a bot's level controls, read from the tables above. */
type BotSkill = LevelStats & Unlocks & { level: number };

function makeSkill(level: number): BotSkill {
    const lvl = math.clamp(Math.round(level), MIN_BOT_LEVEL, MAX_BOT_LEVEL);
    const skill = { level: lvl } as BotSkill;
    for (const key of Object.keys(LEVEL_TABLE) as Array<keyof typeof LEVEL_TABLE>) {
        skill[key] = LEVEL_TABLE[key][lvl - 1];
    }
    for (const key of Object.keys(UNLOCK_LEVEL) as Array<keyof typeof UNLOCK_LEVEL>) {
        skill[key] = lvl >= UNLOCK_LEVEL[key];
    }
    return skill;
}

function gunDef(type: string): GunDef | undefined {
    const def = GameObjectDefs.typeToDefSafe(type);
    return def?.type === "gun" ? (def as GunDef) : undefined;
}

function bulletDef(gun: GunDef): BulletDef | undefined {
    return GameObjectDefs.typeToDefSafe(gun.bulletType) as BulletDef | undefined;
}

/** Rotates `from` towards `to` by at most `maxAngle` radians. */
function rotateTowards(from: Vec2, to: Vec2, maxAngle: number): Vec2 {
    const a = Math.atan2(from.y, from.x);
    const b = Math.atan2(to.y, to.x);
    let diff = b - a;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    const ang = a + math.clamp(diff, -maxAngle, maxAngle);
    return v2.create(Math.cos(ang), Math.sin(ang));
}

function obstacleDef(o: Obstacle): ObstacleDef | undefined {
    return MapObjectDefs.typeToDefSafe(o.type) as ObstacleDef | undefined;
}

/** Obstacles a bot can reasonably smash with its melee weapon (crates, wood, furniture...), never explosives. */
function isBreakable(o: Obstacle): boolean {
    if (o.dead || !o.destructible || o.isDoor || o.isButton) return false;
    const def = obstacleDef(o);
    if (!def || def.explosion || def.armorPlated || def.stonePlated) return false;
    return o.health <= 250;
}

/** Breakable obstacles that drop loot when destroyed. */
function isLootContainer(o: Obstacle): boolean {
    if (!isBreakable(o)) return false;
    return (obstacleDef(o)?.loot.length ?? 0) > 0;
}

// ----------------------------------------------------------------------
// Local grid pathfinding (A*) around the bot
// ----------------------------------------------------------------------

const NAV_CELL = 1.25;
const NAV_HALF = 18;
const NAV_SIZE = NAV_HALF * 2 + 1;
const NAV_CELLS = NAV_SIZE * NAV_SIZE;
const NAV_MAX_EXPANSIONS = 1400;
/** extra path cost of walking through a breakable obstacle (we have to smash it first) */
const NAV_BREAK_COST = 6;
const NAV_DIRS = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
    [1, 1, Math.SQRT2],
    [1, -1, Math.SQRT2],
    [-1, 1, Math.SQRT2],
    [-1, -1, Math.SQRT2],
] as const;

// shared scratch buffers: planning is synchronous so every bot can reuse them
const navState = new Uint8Array(NAV_CELLS); // 0 unknown, 1 free, 2 blocked, 3 breakable
const navG = new Float32Array(NAV_CELLS);
const navFrom = new Int32Array(NAV_CELLS);
const navClosed = new Uint8Array(NAV_CELLS);
const heapIds: number[] = [];
const heapKeys: number[] = [];

function heapPush(id: number, key: number) {
    let i = heapIds.length;
    heapIds.push(id);
    heapKeys.push(key);
    while (i > 0) {
        const parent = (i - 1) >> 1;
        if (heapKeys[parent] <= key) break;
        heapIds[i] = heapIds[parent];
        heapKeys[i] = heapKeys[parent];
        i = parent;
    }
    heapIds[i] = id;
    heapKeys[i] = key;
}

function heapPop(): number {
    const top = heapIds[0];
    const lastId = heapIds.pop()!;
    const lastKey = heapKeys.pop()!;
    const n = heapIds.length;
    if (n > 0) {
        let i = 0;
        while (true) {
            let child = i * 2 + 1;
            if (child >= n) break;
            if (child + 1 < n && heapKeys[child + 1] < heapKeys[child]) child++;
            if (heapKeys[child] >= lastKey) break;
            heapIds[i] = heapIds[child];
            heapKeys[i] = heapKeys[child];
            i = child;
        }
        heapIds[i] = lastId;
        heapKeys[i] = lastKey;
    }
    return top;
}

// ----------------------------------------------------------------------
// Loot ownership: who a piece of loot "belongs" to, so bots don't steal it
// ----------------------------------------------------------------------

interface LootClaim {
    owner: Player;
    until: number;
}

/**
 * Tracks who each newly spawned piece of loot belongs to:
 *  - items a player dropped, or that came out of something they broke, belong to them
 *  - a dead player's items belong to whoever killed them
 * Claims last a minute and end early when the owner dies or walks away.
 */
export class LootClaims {
    time = 0;
    private scanTimer = 0;
    private seen = new WeakSet<Loot>();
    private claims = new WeakMap<Loot, LootClaim>();
    private deadSeen = new WeakSet<Player>();
    private deaths: Array<{ pos: Vec2; layer: number; killer?: Player; time: number }> = [];
    /** spots where a bot is about to drop something for a teammate */
    private reservations: Array<{ pos: Vec2; layer: number; owner: Player; until: number }> = [];
    private initialized = false;

    /** Loot appearing at `pos` in the next moment belongs to `owner` (used when bots hand items over). */
    reserve(pos: Vec2, layer: number, owner: Player) {
        this.reservations.push({ pos: v2.copy(pos), layer, owner, until: this.time + 1 });
    }

    constructor(readonly game: Game) {}

    update(dt: number) {
        this.time += dt;
        this.scanTimer -= dt;
        if (this.scanTimer > 0 && !this.reservations.length) return;
        this.scanTimer = 0.05;

        for (const p of this.game.playerBarn.players) {
            if (!p.dead || this.deadSeen.has(p)) continue;
            this.deadSeen.add(p);
            const killer = p.killedBy && p.killedBy !== p ? p.killedBy : p.downedBy;
            this.deaths.push({ pos: v2.copy(p.pos), layer: p.layer, killer, time: this.time });
        }
        this.deaths = this.deaths.filter((d) => this.time - d.time < 3);

        for (const loot of this.game.lootBarn.loots) {
            if (this.seen.has(loot)) continue;
            this.seen.add(loot);
            // loot that was on the map from the start belongs to nobody
            if (!this.initialized || loot.destroyed) continue;
            const owner = this.findOwner(loot);
            if (owner) this.claims.set(loot, { owner, until: this.time + 60 });
        }
        this.initialized = true;
    }

    private findOwner(loot: Loot): Player | undefined {
        this.reservations = this.reservations.filter((r) => r.until > this.time);
        for (const r of this.reservations) {
            if (util.sameLayer(r.layer, loot.layer) && v2.distance(r.pos, loot.pos) < 5) return r.owner;
        }
        if (loot.ownerId) {
            const obj = this.game.objectRegister.getById(loot.ownerId);
            if (obj?.__type === ObjectType.Player) return obj;
        }
        // a dead player's stuff goes to their killer
        for (const d of this.deaths) {
            if (util.sameLayer(d.layer, loot.layer) && v2.distance(d.pos, loot.pos) < 6) {
                return d.killer && !d.killer.dead ? d.killer : undefined;
            }
        }
        // whoever is standing right there dropped it or broke open the crate it came from
        let best: Player | undefined;
        let bestDist = 7;
        for (const p of this.game.playerBarn.livingPlayers) {
            if (!util.sameLayer(p.layer, loot.layer)) continue;
            const d = v2.distance(p.pos, loot.pos);
            if (d < bestDist) {
                bestDist = d;
                best = p;
            }
        }
        return best;
    }

    ownerOf(loot: Loot): Player | undefined {
        const claim = this.claims.get(loot);
        if (!claim) return undefined;
        const owner = claim.owner;
        if (this.time > claim.until || owner.dead || owner.disconnected || v2.distance(owner.pos, loot.pos) > 35) {
            this.claims.delete(loot);
            return undefined;
        }
        return owner;
    }
}

// ----------------------------------------------------------------------
// Squad communication: pings, emotes, shared enemy sightings, focus fire
// ----------------------------------------------------------------------

type CallType = "danger" | "coming" | "help" | "medical" | "ammo";

interface SquadCall {
    id: number;
    type: CallType;
    pos: Vec2;
    from: Player;
    time: number;
    /** the bot that answered it (for requests only one teammate should handle) */
    handledBy?: Player;
}

interface Sighting {
    enemy: Player;
    pos: Vec2;
    time: number;
    by: Player;
}

const PING_TO_CALL: Record<string, CallType> = {
    ping_danger: "danger",
    ping_coming: "coming",
    ping_help: "help",
    emote_medical: "medical",
};

/**
 * Everything squads share: pings and team emotes (from humans and bots alike), where
 * teammates have seen enemies, and who each bot is shooting at.
 */
export class SquadComms {
    time = 0;
    /** what every bot is currently fighting, for focus fire */
    targets = new Map<Player, Player | undefined>();
    private calls = new Map<number, SquadCall[]>();
    private sightings = new Map<number, Map<Player, Sighting>>();
    private lastGroupPing = new Map<string, number>();
    private seenEmotes = new WeakSet<object>();
    private leaders = new Map<number, { leader?: Player; time: number }>();
    private nextId = 1;
    private pruneTimer = 0;

    constructor(readonly game: Game) {}

    update(dt: number) {
        this.time += dt;

        // turn new pings / team emotes into calls the bots of that group can react to
        for (const e of this.game.playerBarn.emotes) {
            if (this.seenEmotes.has(e)) continue;
            this.seenEmotes.add(e);
            const type = e.type.startsWith("emote_ammo") ? "ammo" : PING_TO_CALL[e.type];
            if (!type) continue;
            const from = this.game.objectRegister.getById(e.playerId);
            if (from?.__type !== ObjectType.Player || from.dead) continue;
            const list = this.calls.get(from.groupId) ?? [];
            list.push({
                id: this.nextId++,
                type,
                pos: e.isPing ? v2.copy(e.pos) : v2.copy(from.pos),
                from,
                time: this.time,
            });
            this.calls.set(from.groupId, list);
        }

        this.pruneTimer -= dt;
        if (this.pruneTimer <= 0) {
            this.pruneTimer = 1;
            for (const [group, list] of this.calls) {
                const kept = list.filter((c) => this.time - c.time < 15);
                if (kept.length) this.calls.set(group, kept);
                else this.calls.delete(group);
            }
            for (const map of this.sightings.values()) {
                for (const [enemy, s] of map) {
                    if (enemy.dead || this.time - s.time > 6) map.delete(enemy);
                }
            }
            for (const [p] of this.targets) {
                if (p.dead) this.targets.delete(p);
            }
        }
    }

    callsFor(groupId: number, afterId: number): SquadCall[] {
        const list = this.calls.get(groupId);
        return list ? list.filter((c) => c.id > afterId) : [];
    }

    /** Sends a map ping (or team emote) from a bot, rate limited per group and kind so squads don't spam. */
    ping(from: Player, type: string, pos: Vec2, minGap: number): boolean {
        if (!this.game.isTeamMode || from.dead) return false;
        const key = `${from.groupId}:${type}`;
        const last = this.lastGroupPing.get(key);
        if (last !== undefined && this.time - last < minGap) return false;
        this.lastGroupPing.set(key, this.time);
        const msg = new net.EmoteMsg();
        msg.type = type;
        msg.isPing = type.startsWith("ping_");
        msg.pos = v2.create(math.clamp(pos.x, 0, 1024), math.clamp(pos.y, 0, 1024));
        from.emoteFromMsg(msg);
        return true;
    }

    report(by: Player, enemy: Player) {
        let map = this.sightings.get(by.teamId);
        if (!map) {
            map = new Map();
            this.sightings.set(by.teamId, map);
        }
        map.set(enemy, { enemy, pos: v2.copy(enemy.pos), time: this.time, by });
    }

    /** True if someone on the team (other than `me`) already spotted this enemy recently. */
    knownByTeam(me: Player, enemy: Player, within: number) {
        const s = this.sightings.get(me.teamId)?.get(enemy);
        return !!s && s.by !== me && this.time - s.time < within;
    }

    sightingsFor(teamId: number): Iterable<Sighting> {
        return this.sightings.get(teamId)?.values() ?? [];
    }

    /** How many of my groupmates are shooting at `enemy`. */
    focusOn(me: Player, enemy: Player) {
        let n = 0;
        for (const [mate, t] of this.targets) {
            if (t === enemy && mate !== me && mate.groupId === me.groupId && !mate.dead) n++;
        }
        return n;
    }

    /** The player a squad follows: a human in the squad if there is one, otherwise its first bot. */
    leaderOf(p: Player): Player | undefined {
        if (!this.game.isTeamMode) return undefined;
        const cached = this.leaders.get(p.groupId);
        if (cached && this.time - cached.time < 0.5 && cached.leader && !cached.leader.dead) return cached.leader;
        let leader: Player | undefined;
        for (const other of this.game.playerBarn.livingPlayers) {
            if (other.groupId !== p.groupId || other.downed) continue;
            if (!leader) leader = other;
            else if (!other.bot && leader.bot) leader = other;
            else if (other.bot === leader.bot && other.__id < leader.__id) leader = other;
        }
        this.leaders.set(p.groupId, { leader, time: this.time });
        return leader;
    }
}

class OfflineBot {
    skill: BotSkill;

    target?: Player;
    targetVisible = false;
    lastSeenPos?: Vec2;
    lootTarget?: Loot;
    crateTarget?: Obstacle;
    crateTimer = 0;
    /** a breakable obstacle in our way that we're smashing through */
    clearTarget?: Obstacle;
    clearSince = 0;
    reviveTarget?: Player;
    ignored = new Set<number>();
    lootTimer = 0;
    /** grabbing a weapon mid fight because we have nothing to shoot with */
    urgentLoot = false;

    path?: Vec2[];
    pathGoal?: Vec2;
    pathTimer = 0;
    planCooldown = 0;
    directClear = true;
    directCheckTimer = 0;
    doorTimer = 0;

    wanderDir = v2.randomUnit();
    wanderTimer = 0;

    strafeSign = Math.random() < 0.5 ? 1 : -1;
    strafeTimer = 0;
    dodgeDir?: Vec2;
    dodgeTimer = 0;

    thinkTimer = Math.random() * 0.3;
    reactionTimer = 0;
    tapTimer = 0;
    aimOffset = v2.create(0, 0);
    aimOffsetGoal = v2.create(0, 0);

    lastPos: Vec2;
    stuckTimer = 0;
    unstuckTimer = 0;
    unstuckDir = v2.create(1, 0);

    retreating = false;
    /** this fight's shooting habits, re-rolled every decision from the level's chances */
    pacesShots = false;
    plantsFeet = false;
    /** visible enemies minus nearby allies, > 0 means outnumbered */
    pressure = 0;
    coverPos?: Vec2;
    coverTimer = 0;
    fleeDir?: Vec2;
    fleeTimer = 0;

    // teamwork
    lastCallId = 0;
    huntPos?: Vec2;
    huntUntil = 0;
    rallyPos?: Vec2;
    rallyUntil = 0;
    supportPlayer?: Player;
    supportUntil = 0;
    giftTo?: Player;
    giftItem = "";
    giftUntil = 0;
    pingedRevive = false;
    nextRequest = 0;

    /** nearby obstacles that block movement, refreshed on think */
    nearObstacles: Obstacle[] = [];

    /** inputs queued for the next InputMsg */
    inputs: number[] = [];
    useItem = "";
    goalDir = v2.create(0, 0);
    moveDir = v2.create(0, 0);
    aimDir = v2.create(1, 0);
    desiredAim = v2.create(1, 0);
    shoot = false;
    shootStart = false;

    constructor(
        readonly player: Player,
        level: number,
        readonly claims: LootClaims,
        readonly comms: SquadComms,
    ) {
        this.skill = makeSkill(level);
        this.lastPos = v2.copy(player.pos);
    }

    get game(): Game {
        return this.player.game;
    }

    update(dt: number) {
        const p = this.player;
        if (p.dead || p.disconnected) return;

        this.thinkTimer -= dt;
        if (this.thinkTimer <= 0) {
            this.thinkTimer = this.skill.thinkInterval * util.random(0.8, 1.2);
            this.think();
        }

        this.act(dt);
        this.sendInputs();
    }

    // ------------------------------------------------------------------
    // Perception / decisions (runs a few times per second)
    // ------------------------------------------------------------------

    think() {
        const p = this.player;
        const sk = this.skill;
        const dt = sk.thinkInterval;

        this.updateStuck(dt);
        this.scanObstacles();
        this.pickTarget();
        this.comms.targets.set(p, this.target);
        this.pacesShots = Math.random() < sk.pacing;
        this.plantsFeet = Math.random() < sk.plantToShoot;
        this.readCalls();
        this.pickAssist();
        this.pickWeapon();
        this.pickHeal();
        this.checkBullets();
        this.checkGrenades();
        this.sendPings();

        // find somewhere the enemy can't see us while we back off and heal
        this.coverTimer -= dt;
        if (this.retreating && this.target) {
            if (this.coverTimer <= 0 || !this.coverPos) {
                this.coverTimer = 1;
                this.coverPos = this.findCover(this.target.pos);
            }
            // nowhere to hide and they're right on us: turning our back is worse than fighting
            if (!this.coverPos && this.targetVisible && v2.distance(p.pos, this.target.pos) < 12) {
                this.retreating = false;
            }
        } else {
            this.coverPos = undefined;
        }

        this.urgentLoot = false;
        if (!this.target || this.retreating) {
            this.pickReviveTarget();
            if (!this.reviveTarget) this.pickLoot();
        } else if (!this.hasUsableGun() && v2.distance(p.pos, this.target.pos) > 7) {
            // unarmed in a fight: run for the nearest gun instead of punching
            this.pickLoot(true);
            this.urgentLoot = !!this.lootTarget
                && GameObjectDefs.typeToDefSafe(this.lootTarget.type)?.type === "gun";
        } else {
            this.crateTarget = undefined;
        }
        this.pickClearTarget();
        this.useDoors();
        this.skipPathPoints();

        // aim error drifts instead of jittering every tick, like a human hand
        const dist = this.target ? v2.distance(p.pos, this.target.pos) : 10;
        const err = sk.aimError * math.clamp(dist / 10, 0.5, 3) * (p.moveVel && v2.length(p.moveVel) > 1 ? 1.3 : 1);
        this.aimOffsetGoal = v2.mul(v2.randomUnit(), util.random(0, err));
    }

    updateStuck(dt: number) {
        const p = this.player;
        const moved = v2.distance(p.pos, this.lastPos);
        if (v2.length(this.moveDir) > 0.1 && moved < 0.25 * (dt / 0.25)) {
            this.stuckTimer += dt;
            if (this.stuckTimer > 0.8) {
                this.stuckTimer = 0;
                this.path = undefined;
                const blocker = this.breakableAhead(this.moveDir, 2.5);
                if (blocker && !this.target) {
                    this.setClearTarget(blocker);
                    this.lastPos = v2.copy(p.pos);
                    return;
                }
                // back off in a random sideways direction for a moment
                this.unstuckDir = v2.normalizeSafe(
                    v2.add(v2.mul(this.moveDir, -0.5), v2.mul(v2.perp(this.moveDir), Math.random() < 0.5 ? 1 : -1)),
                    v2.randomUnit(),
                );
                this.unstuckTimer = util.random(0.4, 0.9);
                this.wanderDir = v2.randomUnit();
                if (this.lootTarget) this.ignored.add(this.lootTarget.__id);
                this.lootTarget = undefined;
                if (this.crateTarget && !this.breakableAhead(this.moveDir, 2.5)) {
                    this.ignored.add(this.crateTarget.__id);
                    this.crateTarget = undefined;
                }
                // try opening doors in the way
                this.inputs.push(Input.Use);
            }
        } else {
            this.stuckTimer = 0;
        }
        this.lastPos = v2.copy(p.pos);
    }

    scanObstacles() {
        const p = this.player;
        const objs = this.game.grid.intersectCollider(collider.createCircle(p.pos, 7));
        this.nearObstacles.length = 0;
        for (const o of objs) {
            if (o.__type !== ObjectType.Obstacle) continue;
            if (o.dead || !o.collidable || !util.sameLayer(o.layer, p.layer)) continue;
            this.nearObstacles.push(o);
        }
    }

    isHostile(other: Player) {
        const p = this.player;
        if (other === p || other.dead) return false;
        if (this.game.isTeamMode && other.teamId === p.teamId) return false;
        return true;
    }

    /** True if no bullet-blocking obstacle is between the bot and `pos`. */
    hasLineOfSight(pos: Vec2) {
        const p = this.player;
        const objs = this.game.grid.intersectLineSegment(p.pos, pos);
        for (const o of objs) {
            if (o.__type !== ObjectType.Obstacle) continue;
            if (o.dead || !o.collidable || !util.sameLayer(o.layer, p.layer)) continue;
            if (o.height < GameConfig.bullet.height) continue;
            if (collider.intersectSegment(o.collider, p.pos, pos)) return false;
        }
        return true;
    }

    pickTarget() {
        const p = this.player;
        const sk = this.skill;
        let best: Player | undefined;
        let bestScore = Infinity;
        let bestVisible = false;
        let visibleCount = 0;
        for (const other of this.game.playerBarn.livingPlayers) {
            if (!this.isHostile(other)) continue;
            if (!util.sameLayer(other.layer, p.layer) && !(other.layer & 2) && !(p.layer & 2)) continue;
            const d = v2.distance(p.pos, other.pos);
            if (d > sk.sight) continue;
            const visible = this.hasLineOfSight(other.pos);
            if (visible) {
                this.comms.report(p, other);
                // only enemies actually facing us count as a threat
                const facing = v2.dot(other.dir, v2.normalizeSafe(v2.sub(p.pos, other.pos), other.dir)) > 0.7;
                if (d < 30 && !other.downed && facing) visibleCount++;
            }
            // hidden enemies are only "felt" when very close
            if (!visible && d > 12 && other !== this.target) continue;
            let score = d;
            // focus fire: help teammates finish whoever they're already shooting
            score -= this.comms.focusOn(p, other) * sk.focusFire;
            if (!visible) score += 20;
            // smart bots finish off weak / downed enemies, but don't fixate on downed ones when others are around
            score -= sk.finisher * (100 - other.health);
            if (other.downed) score += sk.downedPenalty;
            if (other === this.target) score -= 5; // target stickiness
            if (score < bestScore) {
                bestScore = score;
                best = other;
                bestVisible = visible;
            }
        }
        if (best !== this.target) {
            this.reactionTimer = sk.reaction * util.random(0.7, 1.3);
            if (best && !this.target) this.aimOffset = v2.mul(v2.randomUnit(), sk.aimError * 2);
        }
        this.target = best;
        this.targetVisible = bestVisible;
        if (best && bestVisible) this.lastSeenPos = v2.copy(best.pos);

        // decide whether to disengage: hurt and able to heal, or outnumbered
        let allies = 1;
        for (const mate of this.groupmates()) {
            if (!mate.downed && v2.distance(mate.pos, p.pos) < 20) allies++;
        }
        this.pressure = visibleCount - allies;
        const lowHp = p.health < sk.retreatAt;
        const canHeal = p.invManager.has("healthkit") || p.invManager.has("bandage");
        const outnumbered = (this.pressure >= 1 && p.health < sk.outnumberedAt)
            || (this.pressure >= 2 && p.health < sk.swarmedAt);
        // no point running from a fight we're clearly winning
        const winning = !!best && best.health + 15 < p.health && this.pressure <= 0;
        this.retreating = !!best && !p.downed && !winning && ((lowHp && canHeal) || outnumbered);
        if (this.retreating && best && best.health < 25 && sk.finishesKills && this.pressure <= 0) {
            this.retreating = false; // go for the kill
        }
    }

    gunScore(slot: number, dist: number) {
        const p = this.player;
        const w = p.weapons[slot];
        const def = gunDef(w.type);
        if (!def) return -Infinity;
        const reserve = p.invManager.isValid(def.ammo) ? p.invManager.get(def.ammo) : 0;
        if (w.ammo <= 0 && reserve <= 0) return -Infinity;
        const range = (bulletDef(def)?.distance ?? 100) * (def.bulletCount > 1 ? 0.5 : 1);
        let score = 10;
        if (w.ammo <= 0) score -= 6; // needs a reload first
        if (def.bulletCount > 1) score += dist < 10 ? 8 : dist > 20 ? -8 : 0; // shotguns
        if (dist > range * 0.8) score -= 10;
        if (def.fireMode === "auto" && dist < 25) score += 2;
        if (def.fireMode === "single" && def.bulletCount === 1 && dist > 25) score += 3; // snipers / dmrs
        return score;
    }

    pickWeapon() {
        const p = this.player;
        const sk = this.skill;
        if (p.downed || p.actionType === GameConfig.Action.UseItem) return;
        const cur = p.curWeapIdx;
        const dist = this.target ? v2.distance(p.pos, this.target.pos) : 20;

        let bestSlot: number | undefined;
        let bestScore = -Infinity;
        for (const slot of GUN_SLOTS) {
            const score = this.gunScore(slot, dist);
            if (score > bestScore) {
                bestScore = score;
                bestSlot = slot;
            }
        }

        const curWeap = p.weapons[cur];
        const curGun = gunDef(curWeap.type);

        if (bestSlot === undefined) {
            if (cur !== WeaponSlot.Melee) this.inputs.push(Input.EquipMelee);
            return;
        }

        if (this.target) {
            // mid fight: if the current gun is empty, either swap to a loaded one or reload
            if (curGun && curWeap.ammo <= 0) {
                const other = GUN_SLOTS.find((s) => s !== cur && p.weapons[s].ammo > 0 && gunDef(p.weapons[s].type));
                if (sk.quickSwap && other !== undefined) {
                    this.inputs.push(other === WeaponSlot.Primary ? Input.EquipPrimary : Input.EquipSecondary);
                } else if (!p.isReloading()) {
                    this.inputs.push(Input.Reload);
                }
                return;
            }
            const curScore = curGun ? this.gunScore(cur, dist) : -Infinity;
            // avoid flicking between guns: only switch for a clear improvement (or a lower level bot's whim)
            if (bestSlot !== cur && bestScore > curScore + 3 && !p.isReloading()) {
                this.inputs.push(bestSlot === WeaponSlot.Primary ? Input.EquipPrimary : Input.EquipSecondary);
            }
        } else {
            if (cur !== bestSlot && (!curGun || this.gunScore(cur, dist) < bestScore)) {
                this.inputs.push(bestSlot === WeaponSlot.Primary ? Input.EquipPrimary : Input.EquipSecondary);
            } else if (curGun && !p.isReloading()) {
                // top off magazines when nothing is happening
                const reserve = p.invManager.isValid(curGun.ammo) ? p.invManager.get(curGun.ammo) : 0;
                if (reserve > 0 && curWeap.ammo < curGun.maxClip * (sk.topOffReload ? 0.9 : 0.01)) {
                    this.inputs.push(Input.Reload);
                }
            }
        }
    }

    pickHeal() {
        const p = this.player;
        const sk = this.skill;
        if (p.downed || p.actionType !== GameConfig.Action.None) return;
        const inv = p.invManager;

        const enemyDist = this.target ? v2.distance(p.pos, this.target.pos) : Infinity;
        const safe = !this.target
            || (!this.targetVisible && enemyDist > 15)
            || enemyDist > 35
            || (this.retreating && !this.targetVisible);
        const inGas = this.game.gas.isInGas(p.pos);

        if (safe) {
            if (p.health < sk.healAt) {
                if ((p.health < 50 || !inv.has("bandage")) && inv.has("healthkit")) {
                    this.useItem = "healthkit";
                    return;
                }
                if (p.health < 75 && inv.has("bandage")) {
                    this.useItem = "bandage";
                    return;
                }
            }
            const boostTarget = sk.boostTarget;
            if (boostTarget > 0 && !inGas) {
                if (p.boost < boostTarget) {
                    if (inv.has("painkiller") && p.boost < boostTarget - 30) {
                        this.useItem = "painkiller";
                        return;
                    }
                    if (inv.has("soda")) {
                        this.useItem = "soda";
                        return;
                    }
                }
            }
        } else if (inGas && p.health < 30 && inv.has("healthkit") && enemyDist > 25) {
            this.useItem = "healthkit";
        }
    }

    /** Looks for bullets about to hit us and picks a sidestep direction. */
    checkBullets() {
        const p = this.player;
        const sk = this.skill;
        if (sk.dodge <= 0 || p.downed || this.dodgeTimer > 0) return;
        if (Math.random() > sk.dodge) return;

        for (const b of this.game.bulletBarn.bullets) {
            if (!b.alive || b.playerId === p.__id) continue;
            if (this.game.isTeamMode && b.player && b.player.teamId === p.teamId) continue;
            if (!util.sameLayer(b.layer, p.layer)) continue;
            const toMe = v2.sub(p.pos, b.pos);
            const along = v2.dot(toMe, b.dir);
            // behind the bullet or too far ahead to matter this think cycle
            if (along < 0 || along > 30) continue;
            const closest = v2.add(b.pos, v2.mul(b.dir, along));
            const off = v2.sub(p.pos, closest);
            const miss = v2.length(off);
            if (miss > p.rad + 1.5) continue;
            // move perpendicular to the bullet, away from its line
            const side = miss > 0.05 ? v2.normalize(off) : v2.mul(v2.perp(b.dir), this.strafeSign);
            this.dodgeDir = side;
            this.dodgeTimer = util.random(0.25, 0.5);
            return;
        }
    }

    pickReviveTarget() {
        const p = this.player;
        this.reviveTarget = undefined;
        if (!this.skill.revives || !this.game.isTeamMode || p.downed) return;
        let best: Player | undefined;
        let bestDist = 25;
        for (const other of this.game.playerBarn.livingPlayers) {
            if (other === p || !other.downed || other.teamId !== p.teamId) continue;
            if (other.groupId !== p.groupId && !this.game.map.factionMode) continue;
            const d = v2.distance(p.pos, other.pos);
            if (d < bestDist) {
                bestDist = d;
                best = other;
            }
        }
        this.reviveTarget = best;
    }

    /** How much the bot wants a piece of loot (0 = not at all). */
    lootValue(loot: Loot): number {
        const p = this.player;
        const def = GameObjectDefs.typeToDefSafe(loot.type);
        if (!def) return 0;
        const inv = p.invManager;
        const hasRoom = (item: string) => inv.isValid(item) && inv.get(item) < inv.getMaxCapacity(item);

        switch (def.type) {
            case "gun": {
                const hasGun = GUN_SLOTS.some((s) => gunDef(p.weapons[s].type));
                const freeSlot = GUN_SLOTS.some((s) => !p.weapons[s].type);
                const dual = GUN_SLOTS.some((s) => p.weapons[s].type === loot.type && (def as GunDef).dualWieldType);
                if (GUN_SLOTS.some((s) => p.weapons[s].type === loot.type) && !dual) return 0;
                if (!hasGun) return 100;
                if (freeSlot || dual) return 55;
                return 0;
            }
            case "ammo": {
                if (!hasRoom(loot.type)) return 0;
                const usesIt = GUN_SLOTS.some((s) => gunDef(p.weapons[s].type)?.ammo === loot.type);
                return usesIt ? 45 : 3;
            }
            case "helmet":
            case "chest":
            case "backpack": {
                const cur = p.getGearLevel(p[def.type]);
                const lvl = (def as { level: number }).level;
                return lvl > cur ? 40 + (lvl - cur) * 10 : 0;
            }
            case "heal":
                if (!hasRoom(loot.type)) return 0;
                return loot.type === "healthkit" ? 35 : 25;
            case "boost":
                if (!hasRoom(loot.type)) return 0;
                return loot.type === "painkiller" ? 28 : 20;
            case "scope": {
                const idx = SCOPES.indexOf(loot.type);
                const best = Math.max(...SCOPES.map((s, i) => (inv.isValid(s) && inv.has(s) ? i : -1)));
                return idx > best ? 15 + idx * 3 : 0;
            }
            case "throwable":
                return hasRoom(loot.type) ? 10 : 0;
            case "melee":
                return p.weapons[WeaponSlot.Melee].type === "fists" ? 8 : 0;
            case "perk":
                return 12;
            default:
                return 0;
        }
    }

    hasUsableGun() {
        const p = this.player;
        return GUN_SLOTS.some((slot) => {
            const def = gunDef(p.weapons[slot].type);
            if (!def) return false;
            return p.weapons[slot].ammo > 0 || (p.invManager.isValid(def.ammo) && p.invManager.get(def.ammo) > 0);
        });
    }

    /** True if this loot is someone else's: they dropped it, earned it, or are about to pick it up. */
    isOthersLoot(loot: Loot) {
        const p = this.player;
        if (loot.ownerId !== 0 && loot.ownerId !== p.__id) return true;
        const owner = this.claims.ownerOf(loot);
        if (owner && owner !== p) return true;
        const myDist = v2.distance(p.pos, loot.pos);
        for (const other of this.game.playerBarn.livingPlayers) {
            if (other === p || other.downed || !util.sameLayer(other.layer, loot.layer)) continue;
            const d = v2.distance(other.pos, loot.pos);
            // someone is standing on it
            if (d < 3 && d < myDist) return true;
            // humans and teammates get dibs on anything they're clearly closer to
            if (d < 8 && d + 2 < myDist && (!other.bot || (this.game.isTeamMode && other.teamId === p.teamId))) {
                return true;
            }
        }
        return false;
    }

    /** True if another player is already breaking this crate. */
    isOthersCrate(o: Obstacle) {
        const p = this.player;
        const myDist = v2.distance(p.pos, o.pos);
        for (const other of this.game.playerBarn.livingPlayers) {
            if (other === p || !util.sameLayer(other.layer, o.layer)) continue;
            const d = v2.distance(other.pos, o.pos);
            if (d < 4 && d < myDist) return true;
        }
        return false;
    }

    pickLoot(gunsOnly = false) {
        const p = this.player;
        const sk = this.skill;
        if (
            this.lootTarget
            && (this.lootTarget.destroyed || this.lootValue(this.lootTarget) <= 0 || this.isOthersLoot(this.lootTarget))
        ) {
            this.lootTarget = undefined;
        }

        let range = gunsOnly ? 15 : sk.lootRange;
        // don't wander off looting when the squad leader is getting far away
        const leader = this.comms.leaderOf(p);
        if (!gunsOnly && leader && leader !== p && v2.distance(leader.pos, p.pos) > 28) range = 10;
        // ...and only go for things near the leader, so the squad moves as one
        // (tight with a human leader, looser in all-bot squads so they still gear up)
        const anchor = !gunsOnly && leader && leader !== p && !leader.bot ? leader.pos : undefined;
        let best: Loot | undefined;
        let bestScore = this.lootTarget ? this.scoreLoot(this.lootTarget) + 5 : 0;
        const objs = this.game.grid.intersectCollider(collider.createCircle(p.pos, range));
        for (const o of objs) {
            if (o.__type !== ObjectType.Loot) continue;
            if (o.destroyed || !util.sameLayer(o.layer, p.layer) || this.ignored.has(o.__id)) continue;
            if (gunsOnly && GameObjectDefs.typeToDefSafe(o.type)?.type !== "gun") continue;
            if (anchor && v2.distance(anchor, o.pos) > 22) continue;
            const score = this.scoreLoot(o);
            if (score <= bestScore) continue;
            if (this.isOthersLoot(o)) continue;
            bestScore = score;
            best = o;
        }
        if (best && best !== this.lootTarget) {
            this.lootTarget = best;
            this.lootTimer = 0;
        }
        if (gunsOnly) return;

        // break open loot containers (crates, lockers, cabinets...) when there's nothing better to grab
        const crateRange = sk.crateRange;
        if (
            this.crateTarget
            && (this.crateTarget.dead
                || this.isOthersCrate(this.crateTarget)
                || v2.distance(p.pos, this.crateTarget.pos) > crateRange + 8)
        ) {
            this.crateTarget = undefined;
        }
        const noGun = !this.hasUsableGun();
        let bestCrate: Obstacle | undefined;
        let bestCrateScore = this.crateTarget ? this.scoreCrate(this.crateTarget, noGun) + 5 : -Infinity;
        for (const o of objs) {
            if (o.__type !== ObjectType.Obstacle || o === this.crateTarget) continue;
            if (!util.sameLayer(o.layer, p.layer) || this.ignored.has(o.__id)) continue;
            if (v2.distance(p.pos, o.pos) > crateRange || !isLootContainer(o)) continue;
            if (anchor && v2.distance(anchor, o.pos) > 22) continue;
            const score = this.scoreCrate(o, noGun);
            if (score <= bestCrateScore || this.isOthersCrate(o)) continue;
            bestCrateScore = score;
            bestCrate = o;
        }
        if (bestCrate) {
            this.crateTarget = bestCrate;
            this.crateTimer = 0;
        }
        // loose loot beats smashing a crate unless the crate is a lot more promising
        if (
            this.crateTarget
            && this.lootTarget
            && this.scoreLoot(this.lootTarget) >= this.scoreCrate(this.crateTarget, noGun)
        ) {
            this.crateTarget = undefined;
        }
    }

    scoreCrate(o: Obstacle, noGun: boolean) {
        const dist = v2.distance(this.player.pos, o.pos);
        // tougher containers take longer to open
        return (noGun ? 60 : 28) - dist * 1.5 - o.health / 25;
    }

    scoreLoot(loot: Loot) {
        const value = this.lootValue(loot);
        if (value <= 0) return 0;
        const dist = v2.distance(this.player.pos, loot.pos);
        if (!this.skill.smartLoot) return 50 - dist; // dumb bots: closest useful thing
        return value - dist * 1.2;
    }

    // ------------------------------------------------------------------
    // Per-tick behaviour
    // ------------------------------------------------------------------

    act(dt: number) {
        const p = this.player;
        const sk = this.skill;
        const game = this.game;
        this.reactionTimer -= dt;
        this.tapTimer -= dt;
        this.dodgeTimer -= dt;
        this.unstuckTimer -= dt;
        this.fleeTimer -= dt;
        this.shoot = false;
        this.shootStart = false;
        const now = this.comms.time;

        this.aimOffset = v2.lerp(Math.min(dt * 4, 1), this.aimOffset, this.aimOffsetGoal);

        const gas = game.gas;
        const outsideZone = gas.isInGas(p.pos)
            || (gas.isOutSideSafeZone(p.pos) && (sk.zoneAware || gas.mode === GasMode.Moving))
            || this.zoneUrgent();
        const toZone = v2.normalizeSafe(v2.sub(gas.posNew, p.pos), v2.create(1, 0));

        let move = v2.create(0, 0);
        let aim: Vec2 | undefined;
        const healing = p.actionType === GameConfig.Action.UseItem;
        const reviving = p.actionType === GameConfig.Action.Revive;

        const target = this.target && !this.target.dead ? this.target : undefined;

        const gift = this.giftTo ? this.deliverGift() : undefined;
        const leader = this.comms.leaderOf(p);
        const leaderFar = !!leader && leader !== p && v2.distance(leader.pos, p.pos) > (leader.bot ? 40 : 25);
        if (this.huntPos && (now > this.huntUntil || v2.distance(p.pos, this.huntPos) < 5)) this.huntPos = undefined;
        // hold the rally point until the caller shows up (or the call expires)
        if (
            this.rallyPos
            && (now > this.rallyUntil || (leader && leader !== p && v2.distance(leader.pos, this.rallyPos) < 10))
        ) {
            this.rallyPos = undefined;
        }
        if (this.supportPlayer && (now > this.supportUntil || this.supportPlayer.dead)) this.supportPlayer = undefined;

        if (p.downed) {
            move = this.crawl();
            if (target && this.targetVisible) aim = v2.normalizeSafe(v2.sub(target.pos, p.pos), this.aimDir);
        } else if (this.urgentLoot && this.lootTarget && !this.lootTarget.destroyed) {
            move = this.goToLoot(dt);
        } else if (target && !this.retreating) {
            const toTarget = v2.sub(target.pos, p.pos);
            const dist = v2.length(toTarget);
            const dir = v2.normalizeSafe(toTarget, v2.create(1, 0));
            const weapDef = gunDef(p.weapons[p.curWeapIdx].type);
            const usingGun = !!weapDef && p.weapons[p.curWeapIdx].ammo > 0;

            // lead the target based on its movement and our bullet speed
            let aimPoint = target.pos;
            if (usingGun && sk.lead > 0) {
                const speed = bulletDef(weapDef)?.speed ?? 100;
                const t = dist / speed;
                aimPoint = v2.add(aimPoint, v2.mul(target.moveVel, t * sk.lead));
            }
            aimPoint = v2.add(aimPoint, this.aimOffset);
            aim = v2.normalizeSafe(v2.sub(aimPoint, p.pos), dir);

            if (!this.targetVisible) {
                // chase towards where we last saw them, finding a way around walls
                const goal = this.lastSeenPos ?? target.pos;
                move = this.moveTo(goal, dt);
            } else if (usingGun) {
                const range = bulletDef(weapDef)?.distance ?? 100;
                const isShotgun = weapDef.bulletCount > 1;
                const ideal = isShotgun ? 6 : math.lerp(sk.spacing, 14, weapDef.fireMode === "single" ? 24 : 16);
                this.strafeTimer -= dt;
                if (this.strafeTimer <= 0) {
                    this.strafeTimer = util.random(0.4, 1.4) * sk.strafePeriod;
                    this.strafeSign = -this.strafeSign;
                }
                let strafe = v2.mul(v2.perp(dir), this.strafeSign * sk.strafe);
                // squads spread out around a shared target instead of standing in a line
                if (sk.flanks && this.comms.focusOn(p, target) > 0) {
                    const flank = ((p.__id % 3) - 1) * 0.8;
                    strafe = v2.add(strafe, v2.mul(v2.perp(dir), flank));
                }
                const approach = dist > ideal + 4 ? 1 : dist < ideal - 4 ? -0.8 : 0;
                move = v2.add(strafe, v2.mul(dir, approach));
                if (healing) move = v2.mul(move, 0.5);

                const aimedWell = v2.dot(this.aimDir, aim) > Math.cos(0.25);
                if (dist < range * 0.9 && this.reactionTimer <= 0 && aimedWell && !healing) {
                    // at range, skilled bots wait for the recoil to reset so the shot has no spread
                    const atRange = dist > 12 && !isShotgun;
                    const recoilTime = weapDef.recoilTime;
                    const recoilReady = !this.pacesShots || !atRange || !Number.isFinite(recoilTime)
                        || recoilTime > 1 || p.recoilTicker >= recoilTime;
                    if (recoilReady) {
                        const tapping = weapDef.fireMode !== "auto" || (this.pacesShots && atRange);
                        if (tapping) {
                            // one press per shot; holding an auto gun would keep spraying
                            if (this.tapTimer <= 0) {
                                this.shoot = weapDef.fireMode !== "auto";
                                this.shootStart = true;
                                this.tapTimer = weapDef.fireDelay + util.random(0, sk.tapDelay);
                            }
                        } else {
                            this.shoot = true;
                            this.shootStart = true;
                        }
                        // ...and stand still for the instant of the shot, since moving adds spread
                        if (this.plantsFeet && atRange && this.shootStart && this.dodgeTimer <= 0) move = v2.create(0, 0);
                    }
                }
            } else {
                // melee: rush, zigzagging a bit at higher levels
                const zig = v2.mul(v2.perp(dir), Math.sin(this.comms.time * 4 + p.__id) * sk.meleeZig);
                move = v2.add(dir, zig);
                aim = dir;
                if (dist < 3.5 + p.rad && this.reactionTimer <= 0) {
                    this.shoot = true;
                    this.shootStart = true;
                }
            }

            // don't fight from inside the gas if we can avoid it
            if (outsideZone) move = v2.add(v2.mul(move, 0.5), toZone);
        } else if (this.retreating && target) {
            // break line of sight (cover if there is any, otherwise run, towards teammates/zone), heal once hidden
            const away = v2.normalizeSafe(v2.sub(p.pos, target.pos), toZone);
            const mate = this.nearestTeammate();
            const toMate = mate && v2.distance(mate.pos, p.pos) > 6
                ? v2.normalizeSafe(v2.sub(mate.pos, p.pos), away)
                : v2.create(0, 0);
            if (this.coverPos && !outsideZone) {
                move = v2.distance(p.pos, this.coverPos) > 1 ? this.moveTo(this.coverPos, dt) : v2.create(0, 0);
            } else {
                move = v2.normalizeSafe(
                    v2.add(v2.add(away, v2.mul(toMate, 0.6)), v2.mul(toZone, outsideZone ? 1.5 : 0.3)),
                    away,
                );
            }
            aim = this.targetVisible ? v2.normalizeSafe(v2.sub(target.pos, p.pos), move) : move;
            // still shoot back if cornered
            if (this.targetVisible && v2.distance(p.pos, target.pos) < 10 && this.reactionTimer <= 0) {
                aim = v2.normalizeSafe(v2.add(v2.sub(target.pos, p.pos), this.aimOffset), move);
                this.shoot = true;
                this.shootStart = this.tapTimer <= 0;
                if (this.shootStart) this.tapTimer = 0.15;
            }
        } else if (outsideZone) {
            move = this.moveTo(v2.add(p.pos, v2.mul(toZone, 20)), dt);
        } else if (gift) {
            if (gift.goal) move = this.moveTo(gift.goal, dt);
            aim = gift.aim;
        } else if (this.supportPlayer && v2.distance(p.pos, this.supportPlayer.pos) > 6) {
            // a teammate called for help
            move = this.moveTo(this.supportPlayer.pos, dt);
        } else if (this.clearTarget && !this.clearTarget.dead) {
            // smash through whatever is blocking the way
            aim = this.smash(this.clearTarget);
            if (!aim) move = v2.normalizeSafe(v2.sub(this.clearTarget.pos, p.pos), v2.create(1, 0));
        } else if (this.reviveTarget && !this.reviveTarget.dead && this.reviveTarget.downed) {
            const to = v2.sub(this.reviveTarget.pos, p.pos);
            if (v2.length(to) > 1.5) {
                move = this.moveTo(this.reviveTarget.pos, dt);
            } else if (!reviving) {
                this.inputs.push(Input.Interact);
            }
        } else if (this.rallyPos) {
            move = v2.distance(p.pos, this.rallyPos) > 4 ? this.moveTo(this.rallyPos, dt) : v2.create(0, 0);
        } else if (leaderFar) {
            // fell behind the squad: catch up first
            move = this.moveTo(leader!.pos, dt);
        } else if (this.huntPos && this.hasUsableGun()) {
            // go where a teammate spotted an enemy
            move = this.moveTo(this.huntPos, dt);
        } else if (this.lootTarget && !this.lootTarget.destroyed) {
            move = this.goToLoot(dt);
        } else if (this.crateTarget && !this.crateTarget.dead) {
            this.crateTimer += dt;
            aim = this.smash(this.crateTarget);
            if (!aim) move = this.moveTo(this.crateTarget.pos, dt);
            if (this.crateTimer > 15) {
                this.ignored.add(this.crateTarget.__id);
                this.crateTarget = undefined;
            }
        } else {
            this.wanderTimer -= dt;
            if (this.wanderTimer <= 0) {
                this.wanderTimer = util.random(2, 5);
                // drift towards the safe zone while wandering
                this.wanderDir = v2.normalizeSafe(
                    v2.add(v2.randomUnit(), v2.mul(toZone, sk.zoneAware ? 1 : 0.5)),
                    v2.create(1, 0),
                );
            }
            // squads follow their leader (the human player if they're in the squad)
            const leader = this.comms.leaderOf(p);
            if (leader && leader !== p && v2.distance(leader.pos, p.pos) > 12) {
                move = this.moveTo(leader.pos, dt);
            } else if (leader && leader !== p) {
                // close to the leader: mill around nearby, roughly where they're heading
                const ahead = v2.add(leader.pos, v2.mul(leader.moveVel, 0.5));
                const spot = v2.add(ahead, v2.mul(this.wanderDir, 6));
                move = v2.distance(spot, p.pos) > 2 ? this.moveTo(spot, dt) : v2.create(0, 0);
            } else {
                move = this.moveTo(v2.add(p.pos, v2.mul(this.wanderDir, 15)), dt);
            }
        }

        if (reviving) move = v2.create(0, 0);

        // run from grenades about to go off
        if (this.fleeTimer > 0 && this.fleeDir && !reviving) {
            move = v2.add(v2.mul(this.fleeDir, 2), v2.mul(move, 0.3));
        }

        // bullet dodge overrides the planned movement for a moment
        if (this.dodgeTimer > 0 && this.dodgeDir && !reviving) {
            move = v2.add(v2.mul(this.dodgeDir, 1.5), v2.mul(move, 0.4));
        }

        if (this.unstuckTimer > 0) {
            move = this.unstuckDir;
        }

        this.goalDir = v2.normalizeSafe(move, v2.create(0, 0));
        this.moveDir = this.steer(this.goalDir);

        // aim: look where we're going when not fighting; turn speed is limited by skill
        this.desiredAim = aim ?? (v2.length(this.moveDir) > 0 ? this.moveDir : this.aimDir);
        const turn = (aim ? sk.turnSpeed : 8) * dt;
        this.aimDir = rotateTowards(this.aimDir, this.desiredAim, turn);
    }

    // ------------------------------------------------------------------
    // Teamwork: pings, calls, sightings, following, gifting
    // ------------------------------------------------------------------

    groupmates(): Player[] {
        const p = this.player;
        if (!this.game.isTeamMode) return [];
        return this.game.playerBarn.livingPlayers.filter((o) => o !== p && o.groupId === p.groupId);
    }

    /** Reacts to pings and emotes from the squad (human or bot). */
    readCalls() {
        const p = this.player;
        const sk = this.skill;
        if (!this.game.isTeamMode) return;
        for (const call of this.comms.callsFor(p.groupId, this.lastCallId)) {
            this.lastCallId = Math.max(this.lastCallId, call.id);
            if (call.from === p || call.from.dead) continue;
            const dist = v2.distance(p.pos, call.pos);
            switch (call.type) {
                case "danger":
                    // a teammate spotted something: go check it out
                    if (dist < 70 && sk.pings) this.setHunt(call.pos, 10);
                    break;
                case "help":
                    if (dist < 80) {
                        this.supportPlayer = call.from;
                        this.supportUntil = this.comms.time + 12;
                        // the closest bot acknowledges
                        if (!call.handledBy) {
                            call.handledBy = p;
                            this.comms.ping(p, "ping_coming", call.from.pos, 4);
                        }
                    }
                    break;
                case "coming":
                    // "I'm heading there": regroup at that spot
                    if (dist < 90 && !call.from.bot) {
                        this.rallyPos = v2.copy(call.pos);
                        this.rallyUntil = this.comms.time + 15;
                    }
                    break;
                case "medical":
                case "ammo": {
                    if (call.handledBy || v2.distance(p.pos, call.from.pos) > 60) break;
                    const item = this.giftFor(call.type, call.from);
                    if (item) {
                        call.handledBy = p;
                        this.giftTo = call.from;
                        this.giftItem = item;
                        this.giftUntil = this.comms.time + 20;
                    }
                    break;
                }
            }
        }
    }

    /** What we can spare for a teammate asking for heals or ammo. */
    giftFor(type: CallType, to: Player): string | undefined {
        const inv = this.player.invManager;
        if (type === "medical") {
            if (inv.get("healthkit") >= 2) return "healthkit";
            if (inv.get("bandage") >= 10) return "bandage";
            if (inv.get("painkiller") >= 2) return "painkiller";
            return undefined;
        }
        const mine = new Set(GUN_SLOTS.map((s) => gunDef(this.player.weapons[s].type)?.ammo));
        for (const slot of GUN_SLOTS) {
            const ammo = gunDef(to.weapons[slot].type)?.ammo;
            if (!ammo || !inv.isValid(ammo)) continue;
            const have = inv.get(ammo);
            if (have >= (mine.has(ammo) ? 90 : 10)) return ammo;
        }
        return undefined;
    }

    setHunt(pos: Vec2, seconds: number) {
        this.huntPos = v2.copy(pos);
        this.huntUntil = this.comms.time + seconds;
    }

    /** Sends pings / emotes about what's going on. */
    sendPings() {
        const p = this.player;
        const sk = this.skill;
        if (!this.game.isTeamMode || !sk.pings || this.groupmates().length === 0) return;
        const inv = p.invManager;

        if (p.downed) {
            this.comms.ping(p, "ping_help", p.pos, 8);
            return;
        }
        // call out new enemies nobody on the team has spotted yet
        const t = this.target;
        if (t && this.targetVisible && !this.comms.knownByTeam(p, t, 6)) {
            this.comms.ping(p, "ping_danger", t.pos, 5);
        }
        if (t && this.targetVisible && p.health < 35) {
            this.comms.ping(p, "ping_help", p.pos, 15);
        }
        if (this.reviveTarget && !this.pingedRevive) {
            this.pingedRevive = this.comms.ping(p, "ping_coming", this.reviveTarget.pos, 3);
        }
        if (!this.reviveTarget) this.pingedRevive = false;

        const noHeals = !inv.has("healthkit") && !inv.has("bandage");
        if (noHeals && p.health < 55 && this.comms.time > this.nextRequest) {
            this.comms.ping(p, "emote_medical", p.pos, 20);
            this.nextRequest = this.comms.time + 30;
        }
        const hasGun = GUN_SLOTS.some((s) => gunDef(p.weapons[s].type));
        if (hasGun && !this.hasUsableGun() && this.comms.time > this.nextRequest) {
            this.comms.ping(p, "emote_ammo", p.pos, 20);
            this.nextRequest = this.comms.time + 30;
        }
    }

    /** Picks up hunting a target a teammate is fighting, when we have nothing else to shoot. */
    pickAssist() {
        const p = this.player;
        const sk = this.skill;
        if (this.target || this.retreating || p.downed || sk.assistRange <= 0) return;
        if (!this.hasUsableGun() || p.health < 45) return;
        const range = sk.assistRange;
        let best: Sighting | undefined;
        let bestDist = range;
        for (const s of this.comms.sightingsFor(p.teamId)) {
            if (s.by === p || s.enemy.dead || this.comms.time - s.time > 4) continue;
            // in big faction modes only help your own squad, otherwise everyone piles onto one fight
            if (this.game.map.factionMode && s.by.groupId !== p.groupId) continue;
            const d = v2.distance(p.pos, s.pos);
            if (d < bestDist) {
                bestDist = d;
                best = s;
            }
        }
        if (best) this.setHunt(best.pos, 5);
    }

    /**
     * Walks to the teammate who asked for something and drops it at their feet.
     * Dropped items fly out behind the player, so we turn our back to them first.
     */
    deliverGift(): { goal?: Vec2; aim?: Vec2 } | undefined {
        const p = this.player;
        const to = this.giftTo;
        if (
            !to
            || to.dead
            || this.comms.time > this.giftUntil
            || !p.invManager.isValid(this.giftItem)
            || !p.invManager.has(this.giftItem)
        ) {
            this.giftTo = undefined;
            return undefined;
        }
        if (v2.distance(p.pos, to.pos) > 3.5) return { goal: v2.copy(to.pos) };
        const away = v2.normalizeSafe(v2.sub(p.pos, to.pos), v2.create(1, 0));
        if (v2.dot(p.dir, away) > 0.85) {
            // make sure the dropped stack counts as theirs, not ours
            this.claims.reserve(p.pos, p.layer, to);
            const msg = new net.DropItemMsg();
            msg.item = this.giftItem;
            msg.weapIdx = 0;
            p.dropItem(msg);
            this.giftTo = undefined;
        }
        return { aim: away };
    }

    // ------------------------------------------------------------------
    // Survival
    // ------------------------------------------------------------------

    /** True if nothing solid is between two points. */
    lineClear(a: Vec2, b: Vec2) {
        const layer = this.player.layer;
        for (const o of this.game.grid.intersectLineSegment(a, b)) {
            if (o.__type !== ObjectType.Obstacle) continue;
            if (o.dead || !o.collidable || !util.sameLayer(o.layer, layer)) continue;
            if (o.height < GameConfig.bullet.height) continue;
            if (collider.intersectSegment(o.collider, a, b)) return false;
        }
        return true;
    }

    /** Nearby reachable spot the threat can't see. */
    findCover(threat: Vec2): Vec2 | undefined {
        const p = this.player;
        const gas = this.game.gas;
        const away = v2.normalizeSafe(v2.sub(p.pos, threat), v2.create(1, 0));
        let best: Vec2 | undefined;
        let bestScore = Infinity;
        for (let i = 0; i < 12; i++) {
            const ang = (i / 12) * Math.PI * 2;
            const dir = v2.create(Math.cos(ang), Math.sin(ang));
            for (const r of [3, 6, 9, 12]) {
                const c = v2.add(p.pos, v2.mul(dir, r));
                if (gas.isInGas(c)) break;
                if (!this.isPathClear(p.pos, c)) break;
                if (this.lineClear(threat, c)) continue;
                // prefer close spots that don't take us towards the enemy
                const score = r + (v2.dot(dir, away) < -0.2 ? 8 : 0);
                if (score < bestScore) {
                    bestScore = score;
                    best = c;
                }
                break;
            }
        }
        return best;
    }

    /** Looks for enemy grenades about to go off near us. */
    checkGrenades() {
        const p = this.player;
        const sk = this.skill;
        if (sk.grenadeSense <= 0 || this.fleeTimer > 0) return;
        for (const proj of this.game.projectileBarn.projectiles) {
            if (proj.dead || proj.playerId === p.__id || !util.sameLayer(proj.layer, p.layer)) continue;
            const thrower = this.game.objectRegister.getById(proj.playerId);
            if (thrower?.__type === ObjectType.Player && this.game.isTeamMode && thrower.teamId === p.teamId) continue;
            const def = GameObjectDefs.typeToDefSafe(proj.type) as { explosionType?: string } | undefined;
            const expl = def?.explosionType
                ? (GameObjectDefs.typeToDefSafe(def.explosionType) as { rad?: { max: number } } | undefined)
                : undefined;
            const rad = (expl?.rad?.max ?? 8) + 2;
            const d = v2.distance(p.pos, proj.pos);
            if (d > rad) continue;
            if (Math.random() > sk.grenadeSense) continue;
            this.fleeDir = v2.normalizeSafe(v2.sub(p.pos, proj.pos), v2.randomUnit());
            this.fleeTimer = Math.min(proj.fuseTime + 0.3, 2);
            return;
        }
    }

    /** Should we start heading into the next safe zone already? */
    zoneUrgent(): boolean {
        const p = this.player;
        const gas = this.game.gas;
        if (!this.skill.zoneAware || gas.mode !== GasMode.Waiting) return false;
        const outside = v2.distance(p.pos, gas.posNew) - gas.radNew * 0.85;
        if (outside <= 0) return false;
        const left = gas.duration - (gas["_gasTicker"] as number);
        // walk speed is roughly 10 units/s; leave with time to spare
        return left < outside / 9 + 8;
    }

    /** Downed: crawl to the nearest standing teammate, away from enemies. */
    crawl(): Vec2 {
        const p = this.player;
        let mate: Player | undefined;
        let mateDist = Infinity;
        for (const o of this.groupmates()) {
            if (o.downed) continue;
            const d = v2.distance(o.pos, p.pos);
            if (d < mateDist) {
                mateDist = d;
                mate = o;
            }
        }
        let dir = mate && mateDist > 2 ? v2.normalize(v2.sub(mate.pos, p.pos)) : v2.create(0, 0);
        if (this.target) {
            const away = v2.normalizeSafe(v2.sub(p.pos, this.target.pos), v2.create(0, 0));
            dir = v2.add(dir, v2.mul(away, mate ? 0.6 : 1));
        }
        return v2.normalizeSafe(dir, v2.create(0, 0));
    }

    nearestTeammate(): Player | undefined {
        const p = this.player;
        if (!this.game.isTeamMode) return undefined;
        let best: Player | undefined;
        let bestDist = Infinity;
        for (const other of this.game.playerBarn.livingPlayers) {
            if (other === p || other.groupId !== p.groupId || other.downed) continue;
            const d = v2.distance(other.pos, p.pos);
            if (d < bestDist) {
                bestDist = d;
                best = other;
            }
        }
        return best;
    }

    goToLoot(dt: number): Vec2 {
        const p = this.player;
        const loot = this.lootTarget!;
        this.lootTimer += dt;
        const dist = v2.distance(p.pos, loot.pos);
        if (dist < p.rad + loot.rad - 0.1) {
            // only press pickup when our item is the closest one, so we never grab something else by accident
            if (p.getClosestLoot() === loot) {
                this.inputs.push(Input.Loot);
            }
            // if it's still there a while later, we probably can't pick it up
            if (this.lootTimer > 4) this.ignoreLoot();
            return v2.normalizeSafe(v2.sub(loot.pos, p.pos), v2.create(0, 0));
        }
        if (this.lootTimer > 12) this.ignoreLoot();
        return this.moveTo(loot.pos, dt);
    }

    /** Swings melee at an obstacle if it's in reach; returns the aim direction, or undefined if too far. */
    smash(o: Obstacle): Vec2 | undefined {
        const p = this.player;
        const meleeDef = GameObjectDefs.typeToDefSafe(p.weapons[WeaponSlot.Melee].type) as MeleeDef | undefined;
        const reach = meleeDef?.attack ? meleeDef.attack.offset.x + meleeDef.attack.rad : 2;
        const res = collider.intersectCircle(o.collider, p.pos, p.rad + reach * 0.85);
        if (!res) return undefined;
        // aim at the closest point of the obstacle rather than its center
        const fallback = v2.normalizeSafe(v2.sub(o.pos, p.pos), v2.create(1, 0));
        const dir = v2.normalizeSafe(v2.neg(res.dir), fallback);
        if (p.curWeapIdx !== WeaponSlot.Melee) {
            this.inputs.push(Input.EquipMelee);
        } else if (v2.dot(this.aimDir, dir) > 0.9) {
            this.shoot = true;
            this.shootStart = true;
        }
        return dir;
    }

    /** First breakable obstacle directly in front of us. */
    breakableAhead(dir: Vec2, dist: number): Obstacle | undefined {
        const p = this.player;
        if (v2.length(dir) < 0.01) return undefined;
        const probe = v2.add(p.pos, v2.mul(v2.normalize(dir), dist));
        for (const o of this.nearObstacles) {
            if (!isBreakable(o)) continue;
            if (
                collider.intersectSegment(o.collider, p.pos, probe)
                || collider.intersectCircle(o.collider, probe, p.rad)
            ) {
                return o;
            }
        }
        return undefined;
    }

    /** Forgets the obstacle we were smashing once it's gone or a fight starts. */
    setClearTarget(o: Obstacle) {
        this.clearTarget = o;
        this.clearSince = this.comms.time;
        this.path = undefined;
    }

    pickClearTarget() {
        const o = this.clearTarget;
        if (!o) return;
        // give up when it's gone, a fight starts, it takes too long, or we've drifted away from it
        const tooLong = this.comms.time - this.clearSince > 5;
        const away = !collider.intersectCircle(o.collider, this.player.pos, this.player.rad + 3);
        if (o.dead || this.target || tooLong || away) {
            if (tooLong) this.ignored.add(o.__id);
            this.clearTarget = undefined;
        }
    }

    /** Opens closed doors we're walking into. */
    useDoors() {
        const p = this.player;
        if (this.doorTimer > this.comms.time || v2.length(this.moveDir) < 0.1) return;
        for (const o of this.nearObstacles) {
            if (!o.isDoor || !o.door || o.door.open || o.door.locked || !o.door.canUse) continue;
            // same reach check the server uses for interacting
            const res = collider.intersectCircle(o.collider, p.pos, o.interactionRad + p.rad);
            if (!res) continue;
            const toDoor = v2.normalizeSafe(v2.neg(res.dir), this.moveDir);
            if (v2.dot(toDoor, this.moveDir) < -0.2) continue;
            this.inputs.push(Input.Use);
            this.doorTimer = this.comms.time + 0.8;
            return;
        }
    }

    isBlocking(o: Obstacle) {
        if (o.dead || !o.collidable || !util.sameLayer(o.layer, this.player.layer)) return false;
        // closed doors are fine (we open them); an open door sticks out beside the doorway like a wall
        if (o.isDoor && o.door?.canUse && !o.door.locked) return o.door.open;
        return true;
    }

    /** True if a player-sized circle can travel in a straight line from a to b. */
    isPathClear(a: Vec2, b: Vec2) {
        const p = this.player;
        const dir = v2.normalizeSafe(v2.sub(b, a), v2.create(1, 0));
        const side = v2.mul(v2.perp(dir), p.rad * 0.9);
        for (const off of [v2.create(0, 0), side, v2.neg(side)]) {
            const a2 = v2.add(a, off);
            const b2 = v2.add(b, off);
            for (const o of this.game.grid.intersectLineSegment(a2, b2)) {
                if (o.__type !== ObjectType.Obstacle || !this.isBlocking(o)) continue;
                if (collider.intersectSegment(o.collider, a2, b2)) return false;
            }
        }
        return true;
    }

    /** Direction to walk to reach `goal`: straight if the way is clear, otherwise along an A* path. */
    moveTo(goal: Vec2, dt: number): Vec2 {
        const p = this.player;
        this.pathTimer -= dt;
        this.planCooldown -= dt;
        this.directCheckTimer -= dt;
        const to = v2.sub(goal, p.pos);
        const dist = v2.length(to);
        if (dist < 0.2) return v2.create(0, 0);
        const direct = v2.div(to, dist);

        const goalMoved = !this.pathGoal || v2.distance(this.pathGoal, goal) > 3;
        if (this.directCheckTimer <= 0 || goalMoved) {
            this.directCheckTimer = 0.25;
            const probe = dist > 12 ? v2.add(p.pos, v2.mul(direct, 12)) : goal;
            this.directClear = this.isPathClear(p.pos, probe);
        }
        if (this.directClear) {
            this.path = undefined;
            this.pathGoal = v2.copy(goal);
            return direct;
        }

        if ((!this.path || goalMoved || this.pathTimer <= 0) && this.planCooldown <= 0) {
            this.path = this.planPath(goal);
            this.pathGoal = v2.copy(goal);
            this.pathTimer = 2;
            this.planCooldown = 0.4;
        }

        const path = this.path;
        if (path?.length) {
            while (path.length > 1 && v2.distance(p.pos, path[0]) < 0.8) path.shift();
            if (path.length === 1 && v2.distance(p.pos, path[0]) < 0.5) {
                this.path = undefined;
                return direct;
            }
            return v2.normalizeSafe(v2.sub(path[0], p.pos), direct);
        }
        return direct;
    }

    /** On think: skip ahead along the path when a later point is directly reachable. */
    skipPathPoints() {
        const path = this.path;
        if (!path || path.length < 2) return;
        const p = this.player;
        for (let i = Math.min(path.length - 1, 4); i >= 1; i--) {
            if (this.isPathClear(p.pos, path[i])) {
                path.splice(0, i);
                return;
            }
        }
    }

    /** A* over a small grid centered on the bot. Breakable obstacles are passable at a cost (we smash them). */
    planPath(goal: Vec2): Vec2[] | undefined {
        const p = this.player;
        const origin = v2.copy(p.pos);
        const range = NAV_HALF * NAV_CELL;
        const obstacles: Obstacle[] = [];
        const ext = range + 4;
        for (const o of this.game.grid.intersectCollider(collider.createAabbExtents(origin, v2.create(ext, ext)))) {
            if (o.__type === ObjectType.Obstacle && this.isBlocking(o)) obstacles.push(o);
        }

        // clamp the goal into the grid
        let rel = v2.sub(goal, origin);
        const m = Math.max(Math.abs(rel.x), Math.abs(rel.y));
        if (m > range) rel = v2.mul(rel, range / m);
        const gx = math.clamp(Math.round(rel.x / NAV_CELL) + NAV_HALF, 0, NAV_SIZE - 1);
        const gy = math.clamp(Math.round(rel.y / NAV_CELL) + NAV_HALF, 0, NAV_SIZE - 1);
        const goalIdx = gy * NAV_SIZE + gx;
        const startIdx = NAV_HALF * NAV_SIZE + NAV_HALF;

        navState.fill(0);
        navClosed.fill(0);
        navG.fill(Infinity);
        heapIds.length = 0;
        heapKeys.length = 0;

        const rad = p.rad * 0.95;
        const cellState = (idx: number) => {
            let st = navState[idx];
            if (st) return st;
            st = 1;
            const pos = this.cellPos(origin, idx);
            for (const o of obstacles) {
                if (collider.intersectCircle(o.collider, pos, rad)) {
                    if (!isBreakable(o)) {
                        st = 2;
                        break;
                    }
                    st = 3;
                }
            }
            navState[idx] = st;
            return st;
        };
        navState[startIdx] = 1;
        // the goal may sit right next to an obstacle (e.g. loot against a wall), never treat it as solid
        if (cellState(goalIdx) === 2) navState[goalIdx] = 1;

        const h = (idx: number) => {
            const x = idx % NAV_SIZE;
            const y = (idx - x) / NAV_SIZE;
            const dx = Math.abs(x - gx);
            const dy = Math.abs(y - gy);
            return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
        };

        navG[startIdx] = 0;
        navFrom[startIdx] = -1;
        heapPush(startIdx, h(startIdx));
        let bestIdx = startIdx;
        let bestH = h(startIdx);
        let expansions = 0;

        while (heapIds.length && expansions < NAV_MAX_EXPANSIONS) {
            const cur = heapPop();
            if (navClosed[cur]) continue;
            navClosed[cur] = 1;
            expansions++;
            const hc = h(cur);
            if (hc < bestH) {
                bestH = hc;
                bestIdx = cur;
            }
            if (cur === goalIdx) break;
            const cx = cur % NAV_SIZE;
            const cy = (cur - cx) / NAV_SIZE;
            for (const [dx, dy, cost] of NAV_DIRS) {
                const nx = cx + dx;
                const ny = cy + dy;
                if (nx < 0 || ny < 0 || nx >= NAV_SIZE || ny >= NAV_SIZE) continue;
                const n = ny * NAV_SIZE + nx;
                if (navClosed[n]) continue;
                const st = cellState(n);
                if (st === 2) continue;
                // no cutting corners past solid cells
                if (dx && dy && (cellState(cy * NAV_SIZE + nx) === 2 || cellState(ny * NAV_SIZE + cx) === 2)) continue;
                const g = navG[cur] + cost + (st === 3 ? NAV_BREAK_COST : 0);
                if (g < navG[n]) {
                    navG[n] = g;
                    navFrom[n] = cur;
                    heapPush(n, g + h(n));
                }
            }
        }

        // if the goal can't be reached, head for the closest point we found
        const end = navClosed[goalIdx] ? goalIdx : bestIdx;
        if (end === startIdx) return undefined;
        const cells: number[] = [];
        for (let c = end; c !== -1 && c !== startIdx; c = navFrom[c]) cells.push(c);
        cells.reverse();

        // keep only the corners of the path
        const points: Vec2[] = [];
        let lastDx = 0;
        let lastDy = 0;
        let prev = startIdx;
        for (let i = 0; i < cells.length; i++) {
            const c = cells[i];
            const dx = (c % NAV_SIZE) - (prev % NAV_SIZE);
            const dy = Math.floor(c / NAV_SIZE) - Math.floor(prev / NAV_SIZE);
            if (i > 0 && (dx !== lastDx || dy !== lastDy)) points.push(this.cellPos(origin, prev));
            lastDx = dx;
            lastDy = dy;
            prev = c;
        }
        points.push(end === goalIdx && m <= range ? v2.copy(goal) : this.cellPos(origin, end));
        return points;
    }

    cellPos(origin: Vec2, idx: number): Vec2 {
        const x = idx % NAV_SIZE;
        const y = (idx - x) / NAV_SIZE;
        return v2.create(origin.x + (x - NAV_HALF) * NAV_CELL, origin.y + (y - NAV_HALF) * NAV_CELL);
    }

    ignoreLoot() {
        if (this.lootTarget) this.ignored.add(this.lootTarget.__id);
        this.lootTarget = undefined;
    }

    /** Picks the closest unblocked direction to `goal` using short feelers against nearby obstacles. */
    steer(goal: Vec2): Vec2 {
        const p = this.player;
        if (v2.length(goal) < 0.01) return goal;
        const look = 2.2;
        const blocked = (dir: Vec2) => {
            const probe = v2.add(p.pos, v2.mul(dir, look));
            const mid = v2.add(p.pos, v2.mul(dir, look * 0.5));
            for (const o of this.nearObstacles) {
                if (o.dead) continue;
                if (!this.isBlocking(o)) continue;
                if (
                    collider.intersectCircle(o.collider, probe, p.rad)
                    || collider.intersectCircle(o.collider, mid, p.rad)
                ) {
                    return true;
                }
            }
            return false;
        };
        if (!blocked(goal)) return goal;

        // something breakable right in the way and no easy way around: smash it (when not fighting)
        if (!this.target && !this.clearTarget) {
            const blocker = this.breakableAhead(goal, look);
            if (
                blocker
                && blocked(rotateTowards(goal, v2.perp(goal), 0.5))
                && blocked(rotateTowards(goal, v2.neg(v2.perp(goal)), 0.5))
            ) {
                this.setClearTarget(blocker);
                return goal;
            }
        }

        const baseAng = Math.atan2(goal.y, goal.x);
        // prefer turning to the same side we turned last time so we slide along walls instead of jittering
        for (const step of [0.4, 0.8, 1.2, 1.6, 2.0, 2.5]) {
            for (const sign of [this.strafeSign, -this.strafeSign]) {
                const a = baseAng + step * sign;
                const d = v2.create(Math.cos(a), Math.sin(a));
                if (!blocked(d)) return d;
            }
        }
        return goal;
    }

    sendInputs() {
        const p = this.player;
        const msg = new net.InputMsg();

        // analog movement, the same thing the touch joystick uses
        const m = this.moveDir;
        if (v2.length(m) > 0.01) {
            msg.touchMoveActive = true;
            msg.touchMoveDir = v2.normalize(m);
            msg.touchMoveLen = 255;
        }

        msg.toMouseDir = v2.copy(this.aimDir);
        msg.toMouseLen = 20;
        // switching weapons or swinging melee cancels heals and revives: don't, unless an enemy is in our face
        const busy = p.actionType === GameConfig.Action.UseItem || p.actionType === GameConfig.Action.Revive;
        const danger = !!this.target && this.targetVisible && v2.distance(p.pos, this.target.pos) < 12;
        if (busy && !danger) {
            this.shoot = false;
            this.shootStart = false;
            this.inputs = this.inputs.filter((i) =>
                i !== Input.Reload && (i < Input.EquipPrimary || i > Input.EquipOtherGun)
            );
        }

        msg.shootHold = this.shoot;
        msg.shootStart = this.shootStart;

        for (const input of this.inputs) {
            msg.addInput(input);
        }
        this.inputs.length = 0;

        msg.useItem = this.useItem;
        this.useItem = "";

        p.handleInput(msg);
    }
}

export class OfflineBotManager {
    bots: OfflineBot[] = [];
    claims: LootClaims;
    comms: SquadComms;

    /** `shareWith` lets several managers (e.g. different bot levels) share loot claims and squad comms. */
    constructor(
        readonly game: Game,
        readonly level = 5,
        shareWith?: OfflineBotManager,
    ) {
        this.claims = shareWith?.claims ?? new LootClaims(game);
        this.comms = shareWith?.comms ?? new SquadComms(game);
    }

    addBots(count: number) {
        const names = [...BOT_NAMES];
        util.shuffleArray(names);
        for (let i = 0; i < count; i++) {
            if (!this.game.canJoin) break;
            const base = names[i % names.length];
            this.addBot(i < names.length ? base : `${base}${Math.floor(i / names.length) + 1}`);
        }
    }

    addBot(name: string) {
        const joinMsg = new net.JoinMsg();
        joinMsg.protocol = GameConfig.protocolVersion;
        joinMsg.name = name;
        joinMsg.bot = true;
        joinMsg.isMobile = false;
        joinMsg.loadout = {
            outfit: util.randomItem(outfits),
            melee: util.randomItem(melees),
            heal: "heal_basic",
            boost: "boost_basic",
            emotes: [],
        };

        const client = this.game.clientBarn.addClientWithPlayer(
            new NoOpSocket<Client>(),
            {
                userId: null,
                findGameIp: "",
                groupData: { autoFill: true, playerCount: 1, groupHashToJoin: "" },
            },
            joinMsg,
        );
        if (!client?.player) return;

        // nobody is listening on the other end, so skip serializing network updates for bots
        client.sendMsgs = () => {
            client.msgsToSend.length = 0;
        };

        this.bots.push(
            new OfflineBot(client.player, this.level, this.claims, this.comms),
        );
    }

    update(dt: number, updateShared = true) {
        if (updateShared) {
            this.claims.update(dt);
            this.comms.update(dt);
        }
        for (const bot of this.bots) {
            bot.update(dt);
        }
    }
}
