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
import { MeleeDefs } from "../../../shared/defs/gameObjects/meleeDefs.ts";
import { OutfitDefs } from "../../../shared/defs/gameObjects/outfitDefs.ts";
import { UnlockDefs } from "../../../shared/defs/gameObjects/unlockDefs.ts";
import { GameObjectDefs } from "../../../shared/defs/register.ts";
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

export const MIN_BOT_LEVEL = 1;
export const MAX_BOT_LEVEL = 10;

/** Every tunable that depends on bot level. `s` goes from 0 (level 1) to 1 (level 10). */
class BotSkill {
    readonly s: number;
    /** seconds before reacting to a newly spotted enemy */
    reaction: number;
    /** seconds between decisions */
    thinkInterval: number;
    /** aim error radius (world units) at 10 units of distance */
    aimError: number;
    /** 0..1, how well the bot leads moving targets */
    lead: number;
    /** max aim rotation speed (radians/sec) */
    turnSpeed: number;
    /** how far the bot notices enemies */
    sight: number;
    /** 0..1 chance per threat check of noticing and dodging a bullet */
    dodge: number;
    /** extra random delay between taps with semi-auto guns */
    tapDelay: number;
    /** health below which the bot heals when safe */
    healAt: number;
    /** health below which the bot disengages to heal */
    retreatAt: number;
    /** bots at higher levels value loot by usefulness instead of just picking the closest item */
    smartLoot: boolean;
    /** uses boost items (soda/pills) */
    useBoosts: boolean;
    /** swaps to the other gun instead of reloading mid fight */
    quickSwap: boolean;
    /** moves into the next safe zone before the gas starts closing */
    zoneAware: boolean;
    /** revives downed teammates */
    revives: boolean;

    constructor(level: number) {
        const s = (math.clamp(level, MIN_BOT_LEVEL, MAX_BOT_LEVEL) - 1) / (MAX_BOT_LEVEL - 1);
        this.s = s;
        this.reaction = math.lerp(s, 0.75, 0.08);
        this.thinkInterval = math.lerp(s, 0.4, 0.1);
        this.aimError = math.lerp(s, 3.2, 0.25);
        this.lead = math.lerp(s, 0, 1);
        this.turnSpeed = math.lerp(s, 3, 25);
        this.sight = math.lerp(s, 30, 55);
        this.dodge = s < 0.15 ? 0 : math.lerp(s, 0.1, 0.95);
        this.tapDelay = math.lerp(s, 0.45, 0);
        this.healAt = math.lerp(s, 35, 85);
        this.retreatAt = s < 0.3 ? 0 : math.lerp(s, 20, 45);
        this.smartLoot = s >= 0.2;
        this.useBoosts = s >= 0.3;
        this.quickSwap = s >= 0.5;
        this.zoneAware = s >= 0.25;
        this.revives = s >= 0.2;
    }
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

class OfflineBot {
    skill: BotSkill;

    target?: Player;
    targetVisible = false;
    lastSeenPos?: Vec2;
    lootTarget?: Loot;
    crateTarget?: Obstacle;
    reviveTarget?: Player;
    ignored = new Set<number>();
    lootTimer = 0;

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
    ) {
        this.skill = new BotSkill(level);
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
        this.pickWeapon();
        this.pickHeal();
        this.checkBullets();

        if (!this.target || this.retreating) {
            this.pickReviveTarget();
            if (!this.reviveTarget) this.pickLoot();
        }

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
                // back off in a random sideways direction for a moment
                this.unstuckDir = v2.normalizeSafe(
                    v2.add(v2.mul(this.moveDir, -0.5), v2.mul(v2.perp(this.moveDir), Math.random() < 0.5 ? 1 : -1)),
                    v2.randomUnit(),
                );
                this.unstuckTimer = util.random(0.4, 0.9);
                this.wanderDir = v2.randomUnit();
                if (this.lootTarget) this.ignored.add(this.lootTarget.__id);
                this.lootTarget = undefined;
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
        for (const other of this.game.playerBarn.livingPlayers) {
            if (!this.isHostile(other)) continue;
            if (!util.sameLayer(other.layer, p.layer) && !(other.layer & 2) && !(p.layer & 2)) continue;
            const d = v2.distance(p.pos, other.pos);
            if (d > sk.sight) continue;
            const visible = this.hasLineOfSight(other.pos);
            // hidden enemies are only "felt" when very close
            if (!visible && d > 12 && other !== this.target) continue;
            let score = d;
            if (!visible) score += 20;
            // smart bots finish off weak / downed enemies, but don't fixate on downed ones when others are around
            score -= sk.s * (100 - other.health) * 0.12;
            if (other.downed) score += 10 * (1 - sk.s) + 6;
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

        // decide whether to disengage
        const lowHp = p.health < sk.retreatAt;
        const canHeal = p.invManager.has("healthkit") || p.invManager.has("bandage");
        this.retreating = !!best && lowHp && canHeal && !p.downed;
        if (this.retreating && best && best.health < 25 && sk.s > 0.6) this.retreating = false; // go for the kill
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
                if (reserve > 0 && curWeap.ammo < curGun.maxClip * (sk.s > 0.4 ? 0.9 : 0.01)) {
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
            if (sk.useBoosts && !inGas) {
                const boostTarget = math.lerp(sk.s, 25, 80);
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

    pickLoot() {
        const p = this.player;
        const sk = this.skill;
        if (this.lootTarget && (this.lootTarget.destroyed || this.lootValue(this.lootTarget) <= 0)) {
            this.lootTarget = undefined;
        }

        const range = math.lerp(sk.s, 22, 40);
        let best: Loot | undefined;
        let bestScore = this.lootTarget ? this.scoreLoot(this.lootTarget) + 5 : 0;
        const objs = this.game.grid.intersectCollider(collider.createCircle(p.pos, range));
        for (const o of objs) {
            if (o.__type !== ObjectType.Loot) continue;
            if (o.destroyed || !util.sameLayer(o.layer, p.layer) || this.ignored.has(o.__id)) continue;
            if (o.ownerId !== 0 && o.ownerId !== p.__id) continue;
            const score = this.scoreLoot(o);
            if (score > bestScore) {
                bestScore = score;
                best = o;
            }
        }
        if (best && best !== this.lootTarget) {
            this.lootTarget = best;
            this.lootTimer = 0;
        }

        // nothing to grab and no gun: break open a nearby crate
        this.crateTarget = undefined;
        if (!this.lootTarget && sk.s >= 0.3 && !GUN_SLOTS.some((s) => gunDef(p.weapons[s].type))) {
            let bestDist = 20;
            for (const o of objs) {
                if (o.__type !== ObjectType.Obstacle || o.dead || !o.destructible) continue;
                if (!util.sameLayer(o.layer, p.layer) || this.ignored.has(o.__id)) continue;
                if (!o.type.includes("crate") || o.health > 200) continue;
                const d = v2.distance(p.pos, o.pos);
                if (d < bestDist) {
                    bestDist = d;
                    this.crateTarget = o;
                }
            }
        }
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
        this.shoot = false;
        this.shootStart = false;

        this.aimOffset = v2.lerp(Math.min(dt * 4, 1), this.aimOffset, this.aimOffsetGoal);

        const gas = game.gas;
        const outsideZone = gas.isInGas(p.pos)
            || (gas.isOutSideSafeZone(p.pos) && (sk.zoneAware || gas.mode === GasMode.Moving));
        const toZone = v2.normalizeSafe(v2.sub(gas.posNew, p.pos), v2.create(1, 0));

        let move = v2.create(0, 0);
        let aim: Vec2 | undefined;
        const healing = p.actionType === GameConfig.Action.UseItem;
        const reviving = p.actionType === GameConfig.Action.Revive;

        const target = this.target && !this.target.dead ? this.target : undefined;

        if (target && !this.retreating) {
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
                // chase towards where we last saw them
                const goal = this.lastSeenPos ?? target.pos;
                move = v2.normalizeSafe(v2.sub(goal, p.pos), dir);
            } else if (usingGun) {
                const range = bulletDef(weapDef)?.distance ?? 100;
                const isShotgun = weapDef.bulletCount > 1;
                const ideal = isShotgun ? 6 : math.lerp(sk.s, 14, weapDef.fireMode === "single" ? 24 : 16);
                this.strafeTimer -= dt;
                if (this.strafeTimer <= 0) {
                    this.strafeTimer = util.random(0.4, 1.4) * math.lerp(sk.s, 1.6, 0.8);
                    this.strafeSign = -this.strafeSign;
                }
                const strafe = v2.mul(v2.perp(dir), this.strafeSign * math.lerp(sk.s, 0.5, 1));
                const approach = dist > ideal + 4 ? 1 : dist < ideal - 4 ? -0.8 : 0;
                move = v2.add(strafe, v2.mul(dir, approach));
                if (healing) move = v2.mul(move, 0.5);

                const aimedWell = v2.dot(this.aimDir, aim) > Math.cos(0.25);
                if (dist < range * 0.9 && this.reactionTimer <= 0 && aimedWell && !healing) {
                    this.shoot = true;
                    if (weapDef.fireMode !== "auto") {
                        if (this.tapTimer <= 0) {
                            this.shootStart = true;
                            this.tapTimer = weapDef.fireDelay + util.random(0, sk.tapDelay);
                        }
                    } else {
                        this.shootStart = true;
                    }
                }
            } else {
                // melee: rush, zigzagging a bit at higher levels
                const zig = v2.mul(v2.perp(dir), Math.sin(game.now * 0.004 + p.__id) * 0.5 * sk.s);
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
            // run away from the enemy (towards the zone), heal once out of sight
            const away = v2.normalizeSafe(v2.sub(p.pos, target.pos), toZone);
            move = v2.normalizeSafe(v2.add(away, v2.mul(toZone, outsideZone ? 1.5 : 0.3)), away);
            aim = this.targetVisible ? v2.normalizeSafe(v2.sub(target.pos, p.pos), move) : move;
            // still shoot back if cornered
            if (this.targetVisible && v2.distance(p.pos, target.pos) < 10 && this.reactionTimer <= 0) {
                aim = v2.normalizeSafe(v2.add(v2.sub(target.pos, p.pos), this.aimOffset), move);
                this.shoot = true;
                this.shootStart = this.tapTimer <= 0;
                if (this.shootStart) this.tapTimer = 0.15;
            }
        } else if (outsideZone) {
            move = toZone;
        } else if (this.reviveTarget && !this.reviveTarget.dead && this.reviveTarget.downed) {
            const to = v2.sub(this.reviveTarget.pos, p.pos);
            if (v2.length(to) > 1.5) {
                move = v2.normalize(to);
            } else if (!reviving) {
                this.inputs.push(Input.Interact);
            }
        } else if (this.lootTarget && !this.lootTarget.destroyed) {
            const toLoot = v2.sub(this.lootTarget.pos, p.pos);
            const dist = v2.length(toLoot);
            this.lootTimer += dt;
            if (dist < p.rad + this.lootTarget.rad - 0.1) {
                this.inputs.push(Input.Loot);
                // if it's still there shortly after, we probably can't pick it up
                if (this.lootTimer > 3) this.ignoreLoot();
            } else {
                move = v2.normalizeSafe(toLoot, v2.create(1, 0));
                if (this.lootTimer > 10) this.ignoreLoot();
            }
        } else if (this.crateTarget && !this.crateTarget.dead) {
            const to = v2.sub(this.crateTarget.pos, p.pos);
            const dir = v2.normalizeSafe(to, v2.create(1, 0));
            aim = dir;
            const hit = collider.intersectCircle(this.crateTarget.collider, p.pos, p.rad + 1.5);
            if (hit) {
                if (p.curWeapIdx !== WeaponSlot.Melee) this.inputs.push(Input.EquipMelee);
                this.shoot = true;
                this.shootStart = true;
            } else {
                move = dir;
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
            move = this.wanderDir;
        }

        if (reviving) move = v2.create(0, 0);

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
                // doors are fine, bots open them
                if (o.isDoor) continue;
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

    constructor(
        readonly game: Game,
        readonly level = 5,
    ) {}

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

        // a little variety: bots are within +-1 of the chosen level
        const level = math.clamp(this.level + util.randomInt(-1, 1), MIN_BOT_LEVEL, MAX_BOT_LEVEL);
        this.bots.push(new OfflineBot(client.player, this.level >= MAX_BOT_LEVEL ? MAX_BOT_LEVEL : level));
    }

    update(dt: number) {
        for (const bot of this.bots) {
            bot.update(dt);
        }
    }
}
